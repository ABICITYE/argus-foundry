const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  Connection,
  PublicKey,
  Keypair,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction
} = require("@solana/web3.js");

const config = require("../h100-market-v16.json");
const traders = require("../h100-portfolios-v16.json");

const connection = new Connection(
  "https://api.devnet.solana.com",
  "confirmed"
);

const TOKEN = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);

const ASSOCIATED = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);

const mint = new PublicKey(config.collateralMint);
const amount = 1000000n;

async function main() {
  const payer = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(
      process.env.SOLANA_KEYPAIR ||
      path.join(os.homedir(), ".config/solana/id.json")
    )))
  );

  const mintInfo = await connection.getAccountInfo(mint);

  if (!mintInfo ||
      !mintInfo.owner.equals(TOKEN) ||
      mintInfo.data.length !== 82 ||
      mintInfo.data.readUInt32LE(0) !== 1 ||
      !new PublicKey(mintInfo.data.subarray(4,36))
        .equals(payer.publicKey) ||
      mintInfo.data[44] !== 6 ||
      mintInfo.data[45] !== 1) {
    throw new Error("Mint verification failed");
  }

  const tx = new Transaction();
  const accounts = {};

  for (const [side, entry] of Object.entries(traders.portfolios)) {
    const owner = new PublicKey(entry.owner);

    const [ata] = PublicKey.findProgramAddressSync(
      [owner.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()],
      ASSOCIATED
    );

    accounts[side] = ata.toBase58();

    const existing = await connection.getAccountInfo(ata);
    let current = 0n;

    if (!existing) {
      tx.add(new TransactionInstruction({
        programId: ASSOCIATED,
        keys: [
          {pubkey:payer.publicKey,isSigner:true,isWritable:true},
          {pubkey:ata,isSigner:false,isWritable:true},
          {pubkey:owner,isSigner:false,isWritable:false},
          {pubkey:mint,isSigner:false,isWritable:false},
          {pubkey:SystemProgram.programId,isSigner:false,isWritable:false},
          {pubkey:TOKEN,isSigner:false,isWritable:false}
        ],
        data: Buffer.from([1])
      }));
    } else {
      if (!existing.owner.equals(TOKEN) ||
          existing.data.length !== 165 ||
          !new PublicKey(existing.data.subarray(0,32)).equals(mint) ||
          !new PublicKey(existing.data.subarray(32,64)).equals(owner)) {
        throw new Error("Invalid token account");
      }

      current = existing.data.readBigUInt64LE(64);
    }

    if (current >= amount) continue;

    const data = Buffer.alloc(9);
    data[0] = 7;
    data.writeBigUInt64LE(amount-current,1);

    tx.add(new TransactionInstruction({
      programId:TOKEN,
      keys:[
        {pubkey:mint,isSigner:false,isWritable:true},
        {pubkey:ata,isSigner:false,isWritable:true},
        {pubkey:payer.publicKey,isSigner:true,isWritable:false}
      ],
      data
    }));
  }

  console.log("Collateral accounts:", accounts);

  if (tx.instructions.length > 0) {
    const latest = await connection.getLatestBlockhash("confirmed");

    tx.feePayer = payer.publicKey;
    tx.recentBlockhash = latest.blockhash;
    tx.sign(payer);

    const raw = tx.serialize();

    const sim = await connection.simulateTransaction(
      VersionedTransaction.deserialize(raw),
      {sigVerify:true,commitment:"confirmed"}
    );

    console.log("Simulation error:",sim.value.err);
    console.log("Compute units:",sim.value.unitsConsumed);
    console.log((sim.value.logs || []).join("\n"));

    if (sim.value.err) {
      throw new Error("Simulation failed");
    }

    console.log("SIMULATION PASSED");

    if (process.env.EXECUTE_FUNDING !== "YES") {
      console.log("DRY RUN ONLY");
      return;
    }

    const signature = await connection.sendRawTransaction(
      raw,
      {skipPreflight:false,preflightCommitment:"confirmed"}
    );

    console.log("Signature:",signature);

    const result = await connection.confirmTransaction(
      {signature,...latest},
      "confirmed"
    );

    if (result.value.err) {
      throw new Error(JSON.stringify(result.value.err));
    }

    fs.writeFileSync(
      "h100-funding-v16.json",
      JSON.stringify({
        cluster:"devnet",
        mint:config.collateralMint,
        accounts,
        signature
      },null,2)+"\n"
    );
  }

  for (const [side,address] of Object.entries(accounts)) {
    const balance = await connection.getTokenAccountBalance(
      new PublicKey(address)
    );

    console.log(side,"balance:",balance.value.uiAmountString);

    if (BigInt(balance.value.amount) < amount) {
      throw new Error("Insufficient test collateral");
    }
  }

  console.log("BOTH TRADERS FUNDED");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
