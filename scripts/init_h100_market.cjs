const fs = require("fs");
const path = require("path");
const os = require("os");
const {
  Connection, PublicKey, Keypair, SystemProgram,
  Transaction, TransactionInstruction, VersionedTransaction,
  sendAndConfirmTransaction
} = require("@solana/web3.js");

const RPC = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const PROGRAM = new PublicKey(
  "2nomyceMkpk3J734BMnNkPEEhrexfxfbGfzwJTEohQ7T"
);
const TOKEN = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
const ASSOCIATED = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);
const MARKET_BYTES = 3083;
const MINT_BYTES = 82;
const execute = process.argv.includes("--execute");

function loadKey(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
}

function persistentKey(file) {
  if (fs.existsSync(file)) return loadKey(file);
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), {
    mode: 0o600, flag: "wx"
  });
  return kp;
}

function encodeInitMarket(initialPriceE6) {
  const chunks = [Buffer.from([0])];

  function uint(value, bytes) {
    const buf = Buffer.alloc(bytes);
    let n = BigInt(value);
    for (let i = 0; i < bytes; i++) {
      buf[i] = Number(n & 255n);
      n >>= 8n;
    }
    if (n !== 0n) throw new Error("Integer overflow");
    chunks.push(buf);
  }

  const u16 = n => uint(n, 2);
  const u64 = n => uint(n, 8);
  const u128 = n => uint(n, 16);

  u16(1);          // max_portfolio_assets
  u64(0);          // h_min
  u64(10);         // h_max
  u64(initialPriceE6);    // initial_price
  u128(1);         // min_nonzero_mm_req
  u128(2);         // min_nonzero_im_req
  u64(1000);       // maintenance_margin_bps
  u64(1000);       // initial_margin_bps
  u64(10000);      // max_trading_fee_bps
  u64(0);          // trade_fee_base_bps
  u64(0);          // liquidation_fee_bps
  u128(0);         // liquidation_fee_cap
  u128(0);         // min_liquidation_abs
  u64(500);        // max_price_move_bps_per_slot
  u64(1);          // max_accrual_dt_slots
  u64(1000);       // max_abs_funding_e9_per_slot
  u64(1);          // min_funding_lifetime_slots
  u64(1);          // max_account_b_settlement_chunks
  u64(1);          // max_bankrupt_close_chunks
  u64(100);        // max_bankrupt_close_lifetime_slots
  u128(0);         // maintenance_fee_per_slot

  return Buffer.concat(chunks);
}

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const oracleProgram = new PublicKey(
    "DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK"
  );

  const [oraclePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("h100_cri")], oracleProgram
  );

  const oracle = await connection.getAccountInfo(oraclePda);

  if (!oracle ||
      !oracle.owner.equals(oracleProgram) ||
      oracle.data.length !== 69) {
    throw new Error("Invalid Argus Oracle account");
  }

  const { createHash } = require("crypto");
  const discriminator = createHash("sha256")
    .update("account:OracleFeed")
    .digest()
    .subarray(0, 8);

  if (!oracle.data.subarray(0, 8).equals(discriminator)) {
    throw new Error("Oracle discriminator mismatch");
  }

  const price = oracle.data.readBigUInt64LE(40);
  const exponent = oracle.data.readInt32LE(48);
  const published = oracle.data.readBigInt64LE(60);
  const status = oracle.data.readUInt8(68);

  const age = BigInt(Math.floor(Date.now() / 1000)) - published;

  if (exponent !== -6 ||
      status !== 1 ||
      price === 0n ||
      price > BigInt(Number.MAX_SAFE_INTEGER) ||
      age < -60n) {
    throw new Error("Invalid oracle price or timestamp");
  }

  const initialPriceE6 = Number(price);

  console.log("=== ARGUS ORACLE ===");
  console.log("Initial price E6:", initialPriceE6);
  console.log("Source age (seconds):", age.toString());

  if (execute && age > 1800n) {
    throw new Error(
      "Oracle is stale. Refresh before deploying a new market."
    );
  }

  const walletFile = process.env.SOLANA_KEYPAIR ||
    path.join(os.homedir(), ".config/solana/id.json");
  const payer = loadKey(walletFile);

  const dir = path.resolve(".h100-v16-local");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const market = persistentKey(path.join(dir, "market.json"));
  const mint = persistentKey(path.join(dir, "mint.json"));

  const [vaultAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), market.publicKey.toBuffer()],
    PROGRAM
  );

  const [vault] = PublicKey.findProgramAddressSync(
    [vaultAuthority.toBuffer(), TOKEN.toBuffer(), mint.publicKey.toBuffer()],
    ASSOCIATED
  );

  const [marketRent, mintRent, vaultRent, balance] = await Promise.all([
    connection.getMinimumBalanceForRentExemption(MARKET_BYTES),
    connection.getMinimumBalanceForRentExemption(MINT_BYTES),
    connection.getMinimumBalanceForRentExemption(165),
    connection.getBalance(payer.publicKey)
  ]);

  const existingMarket = await connection.getAccountInfo(market.publicKey);
  const existingMint = await connection.getAccountInfo(mint.publicKey);
  const existingVault = await connection.getAccountInfo(vault);

  console.log("RPC:", RPC);
  console.log("Program:", PROGRAM.toBase58());
  console.log("Payer:", payer.publicKey.toBase58());
  console.log("Market:", market.publicKey.toBase58());
  console.log("Mint:", mint.publicKey.toBase58());
  console.log("Vault authority:", vaultAuthority.toBase58());
  console.log("Vault ATA:", vault.toBase58());
  console.log("Market bytes:", MARKET_BYTES);
  console.log("InitMarket instruction bytes:", encodeInitMarket(initialPriceE6).length);
  console.log("Market rent:", marketRent);
  console.log("Mint rent:", mintRent);
  console.log("Vault rent:", vaultRent);
  console.log("Balance:", balance);

  if (existingMarket || existingMint || existingVault) {
    throw new Error(
      "One or more initialization accounts already exist. " +
      "Refusing to recreate or overwrite them."
    );
  }

  const instructions = [
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: market.publicKey,
      lamports: marketRent,
      space: MARKET_BYTES,
      programId: PROGRAM
    }),
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: mint.publicKey,
      lamports: mintRent,
      space: MINT_BYTES,
      programId: TOKEN
    }),
    // SPL Token InitializeMint2: decimals=6, payer is mint authority,
    // freeze authority=None.
    new TransactionInstruction({
      programId: TOKEN,
      keys: [{pubkey: mint.publicKey, isSigner: false, isWritable: true}],
      data: Buffer.concat([
        Buffer.from([20, 6]),
        payer.publicKey.toBuffer(),
        Buffer.alloc(4)
      ])
    }),
    // Create canonical associated token account for vault authority.
    new TransactionInstruction({
      programId: ASSOCIATED,
      keys: [
        {pubkey: payer.publicKey, isSigner: true, isWritable: true},
        {pubkey: vault, isSigner: false, isWritable: true},
        {pubkey: vaultAuthority, isSigner: false, isWritable: false},
        {pubkey: mint.publicKey, isSigner: false, isWritable: false},
        {pubkey: SystemProgram.programId, isSigner: false, isWritable: false},
        {pubkey: TOKEN, isSigner: false, isWritable: false}
      ],
      data: Buffer.alloc(0)
    }),
    new TransactionInstruction({
      programId: PROGRAM,
      keys: [
        {pubkey: payer.publicKey, isSigner: true, isWritable: true},
        {pubkey: market.publicKey, isSigner: false, isWritable: true},
        {pubkey: mint.publicKey, isSigner: false, isWritable: false}
      ],
      data: encodeInitMarket(initialPriceE6)
    })
  ];

  const rentTotal = marketRent + mintRent + vaultRent;
  const reserve = 10000000;
  console.log("Total account rent:", rentTotal);
  console.log("Budget incl. 0.01 SOL reserve:", rentTotal + reserve);

  if (balance < rentTotal + reserve) {
    throw new Error("Insufficient devnet SOL");
  }

  const tx = new Transaction().add(...instructions);
  tx.feePayer = payer.publicKey;
  const latestBlockhash = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = latestBlockhash.blockhash;
  tx.sign(payer, market, mint);

  console.log("Serialized transaction bytes:", tx.serialize().length);

  const signedTransaction = VersionedTransaction.deserialize(
    tx.serialize()
  );

  const simulation = await connection.simulateTransaction(
    signedTransaction,
    {
      sigVerify: true,
      commitment: "confirmed"
    }
  );

  console.log("Simulation error:", JSON.stringify(simulation.value.err));
  console.log("Compute units:", simulation.value.unitsConsumed);
  console.log("=== SIMULATION LOGS ===");
  console.log((simulation.value.logs || []).join("\n"));

  if (simulation.value.err) {
    throw new Error("Simulation failed. No transaction broadcast.");
  }

  console.log("SIMULATION PASSED");

  if (!execute) {
    console.log("DRY RUN ONLY — NO TRANSACTION BROADCAST");
    return;
  }

  if (process.env.CONFIRM_H100_INIT !== "YES") {
    throw new Error(
      "Execution requires CONFIRM_H100_INIT=YES. No transaction broadcast."
    );
  }

  const signature = await connection.sendRawTransaction(
    tx.serialize(),
    {skipPreflight: false, preflightCommitment: "confirmed"}
  );

  await connection.confirmTransaction(
    {
      signature,
      blockhash: tx.recentBlockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight
    },
    "confirmed"
  );

  console.log("Transaction signature:", signature);

  const account = await connection.getAccountInfo(market.publicKey);
  if (!account ||
      !account.owner.equals(PROGRAM) ||
      account.data.length !== MARKET_BYTES) {
    throw new Error("Market verification failed");
  }

  const config = {
    cluster: "devnet",
    programId: PROGRAM.toBase58(),
    market: market.publicKey.toBase58(),
    collateralMint: mint.publicKey.toBase58(),
    vaultAuthority: vaultAuthority.toBase58(),
    vault: vault.toBase58(),
    initialPriceE6,
    initializationSignature: signature
  };

  fs.writeFileSync(
    "h100-market-v16.json",
    JSON.stringify(config, null, 2) + "\n",
    {flag: "wx"}
  );
  console.log("VERIFIED: h100-market-v16.json created");
}

main().catch(err => {
  console.error("ERROR:", err.message);
  process.exitCode = 1;
});
