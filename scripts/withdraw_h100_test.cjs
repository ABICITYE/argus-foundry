const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  Connection, PublicKey, Keypair, Transaction,
  TransactionInstruction, VersionedTransaction
} = require("@solana/web3.js");

const rpc = new Connection(
  "https://api.devnet.solana.com", "confirmed"
);
const config = require("../h100-market-v16.json");
const traders = require("../h100-portfolios-v16.json");
const funding = require("../h100-funding-v16.json");

const TOKEN = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
const AMOUNT = 100000n;
const evidenceFile = "h100-withdraw-test-v16.json";

function loadKey(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
}

function u128(data, offset) {
  return data.readBigUInt64LE(offset) |
    (data.readBigUInt64LE(offset + 8) << 64n);
}

async function main() {
  const market = new PublicKey(config.market);
  const program = new PublicKey(config.programId);
  const portfolio = new PublicKey(
    traders.portfolios.long.portfolio
  );
  const owner = loadKey(
    ".h100-v16-local/long-owner.json"
  );
  const payer = loadKey(
    process.env.SOLANA_KEYPAIR ||
    path.join(os.homedir(), ".config/solana/id.json")
  );
  const destination = new PublicKey(funding.accounts.long);
  const vault = new PublicKey(config.vault);
  const vaultAuthority = new PublicKey(config.vaultAuthority);

  if (
    config.market !==
      "6dW6m8KvUfZ3GpkUdddKFrbXCKVfLMEYyn1g9cevrJQV" ||
    traders.market !== config.market ||
    funding.mint !== config.collateralMint ||
    owner.publicKey.toBase58() !== traders.portfolios.long.owner
  ) {
    throw new Error("Argus configuration mismatch");
  }

  const [derivedAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), market.toBuffer()],
    program
  );
  if (!derivedAuthority.equals(vaultAuthority)) {
    throw new Error("Vault authority mismatch");
  }

  const [account, tokenAccount] = await Promise.all([
    rpc.getAccountInfo(portfolio),
    rpc.getAccountInfo(destination)
  ]);

  if (!account ||
      !account.owner.equals(program) ||
      account.data.length !== 9563 ||
      !new PublicKey(account.data.subarray(116, 148))
        .equals(owner.publicKey)) {
    throw new Error("Invalid trader portfolio");
  }

  if (!tokenAccount ||
      !tokenAccount.owner.equals(TOKEN) ||
      tokenAccount.data.length !== 165 ||
      !new PublicKey(tokenAccount.data.subarray(0, 32))
        .equals(new PublicKey(config.collateralMint)) ||
      !new PublicKey(tokenAccount.data.subarray(32, 64))
        .equals(owner.publicKey)) {
    throw new Error("Invalid withdrawal destination");
  }

  const id = account.data.readBigUInt64LE(9539);
  const sequence = account.data.readBigUInt64LE(9547);
  const capital = u128(account.data, 148);
  const activeLegs = account.data.readBigUInt64LE(348);
  const beforeTokens = tokenAccount.data.readBigUInt64LE(64);

  if (activeLegs !== 0n || capital < AMOUNT) {
    throw new Error("Portfolio not flat or collateral insufficient");
  }

  const data = Buffer.alloc(33);
  data[0] = 4;
  data.writeBigUInt64LE(id, 1);
  data.writeBigUInt64LE(sequence, 9);
  data.writeBigUInt64LE(AMOUNT, 17);

  const tx = new Transaction().add(
    new TransactionInstruction({
      programId: program,
      keys: [
        {pubkey: owner.publicKey, isSigner:true, isWritable:false},
        {pubkey: market, isSigner:false, isWritable:true},
        {pubkey: portfolio, isSigner:false, isWritable:true},
        {pubkey: destination, isSigner:false, isWritable:true},
        {pubkey: vault, isSigner:false, isWritable:true},
        {pubkey: vaultAuthority, isSigner:false, isWritable:false},
        {pubkey: TOKEN, isSigner:false, isWritable:false}
      ],
      data
    })
  );

  const latest = await rpc.getLatestBlockhash("confirmed");
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.sign(payer, owner);

  const raw = tx.serialize();
  const sim = await rpc.simulateTransaction(
    VersionedTransaction.deserialize(raw),
    {sigVerify:true, commitment:"confirmed"}
  );

  console.log("=== ARGUS WITHDRAWAL TEST ===");
  console.log("Market:", config.market);
  console.log("Portfolio ID:", id.toString());
  console.log("Sequence:", sequence.toString());
  console.log("Capital before:", capital.toString());
  console.log("Withdrawal amount:", AMOUNT.toString());
  console.log("Simulation error:", JSON.stringify(sim.value.err));
  console.log("Compute units:", sim.value.unitsConsumed);

  if (sim.value.err) {
    console.log((sim.value.logs || []).join("\n"));
    throw new Error("Withdrawal simulation failed");
  }

  console.log("WITHDRAWAL SIMULATION PASSED");

  if (process.env.ARGUS_WITHDRAW !== "YES") {
    console.log("DRY RUN ONLY — NO BROADCAST");
    return;
  }

  if (fs.existsSync(evidenceFile)) {
    throw new Error("Withdrawal evidence already exists; refusing replay");
  }

  const evidence = {
    market: config.market,
    portfolio: portfolio.toBase58(),
    amount: AMOUNT.toString(),
    status: "prepared"
  };
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2));

  const signature = await rpc.sendRawTransaction(
    raw, {skipPreflight:false, preflightCommitment:"confirmed"}
  );

  evidence.signature = signature;
  evidence.status = "submitted";
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2));

  const result = await rpc.confirmTransaction(
    {signature, ...latest}, "confirmed"
  );
  if (result.value.err) {
    throw new Error(JSON.stringify(result.value.err));
  }

  const [afterPortfolio, afterDestination] = await Promise.all([
    rpc.getAccountInfo(portfolio),
    rpc.getAccountInfo(destination)
  ]);

  if (!afterPortfolio || !afterDestination ||
      capital - u128(afterPortfolio.data, 148) !== AMOUNT ||
      afterDestination.data.readBigUInt64LE(64) - beforeTokens !== AMOUNT ||
      afterPortfolio.data.readBigUInt64LE(348) !== 0n) {
    throw new Error("Withdrawal accounting verification failed");
  }

  evidence.status = "verified";
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2));
  console.log("WITHDRAWAL VERIFIED");
  console.log("Signature:", signature);
}

main().catch(error => {
  console.error("ERROR:", error.message);
  process.exitCode = 1;
});
