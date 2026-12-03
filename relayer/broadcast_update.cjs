const fs = require("fs");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const anchor = require("@coral-xyz/anchor");
const { Connection, PublicKey, Keypair } = require("@solana/web3.js");

async function main() {
  const result = spawnSync(
    "python3",
    ["benchmark_adapter/uc_h100.py"],
    { encoding: "utf8", cwd: process.cwd() }
  );

  if (result.status !== 0) {
    throw new Error(result.stderr || "Benchmark failed");
  }

  const b = JSON.parse(result.stdout);
  const validE6 = x => Number.isSafeInteger(x) && x >= 0;

  if (b.ticker !== "UC-H100" ||
      b.gpu_id !== "h100-sxm-80gb" ||
      b.scale !== 1000000 ||
      !validE6(b.price_scaled) ||
      b.price_scaled === 0 ||
      !validE6(b.spread_scaled)) {
    throw new Error("Invalid benchmark output");
  }

  const publishTime = Math.floor(
    Date.parse(b.source_updated_at) / 1000
  );
  const now = Math.floor(Date.now() / 1000);

  if (!Number.isSafeInteger(publishTime) ||
      publishTime > now + 60 ||
      now - publishTime > 1800) {
    throw new Error("Benchmark timestamp outside freshness window");
  }

  const connection = new Connection(
    process.env.SOLANA_RPC_URL ||
    "https://api.devnet.solana.com",
    "confirmed"
  );

  const programId = new PublicKey(
    "DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK"
  );

  const [oraclePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("h100_cri")],
    programId
  );

  const account = await connection.getAccountInfo(oraclePda);
  if (!account || !account.owner.equals(programId) ||
      account.data.length !== 69) {
    throw new Error("Invalid oracle account");
  }

  const discriminator = crypto.createHash("sha256")
    .update("account:OracleFeed")
    .digest()
    .subarray(0, 8);

  if (!account.data.subarray(0, 8).equals(discriminator)) {
    throw new Error("Invalid account discriminator");
  }

  const lastPublished = Number(account.data.readBigInt64LE(60));
  if (publishTime <= lastPublished) {
    throw new Error("Source timestamp not newer than oracle");
  }

  const walletPath = process.env.HOME + "/.config/solana/id.json";
  const authority = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(walletPath, "utf8")))
  );

  const storedAuthority = new PublicKey(
    account.data.subarray(8, 40)
  );

  if (!storedAuthority.equals(authority.publicKey)) {
    throw new Error("Unauthorized signer");
  }

  const provider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(authority),
    { commitment: "confirmed" }
  );

  const idl = JSON.parse(
    fs.readFileSync(
      process.env.HOME + "/compute-hedge/idl/compute_oracle.json",
      "utf8"
    )
  );

  const program = new anchor.Program(
    { ...idl, address: programId.toBase58() },
    provider
  );

  const instruction = await program.methods
    .setPrice(
      new anchor.BN(b.price_scaled),
      new anchor.BN(b.spread_scaled),
      new anchor.BN(publishTime)
    )
    .accounts({
      oracleFeed: oraclePda,
      authority: authority.publicKey
    })
    .instruction();

  const tx = new anchor.web3.Transaction().add(instruction);
  tx.feePayer = authority.publicKey;
  const latestBlockhash =
    await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = latestBlockhash.blockhash;

  tx.sign(authority);

  const simulation = await connection.simulateTransaction(tx);

  console.log("=== ARGUS ORACLE SIMULATION ===");
  console.log("Price E6:", b.price_scaled);
  console.log("Spread E6:", b.spread_scaled);
  console.log("Source timestamp:", b.source_updated_at);
  console.log("Simulation error:", simulation.value.err);
  console.log("Compute units:", simulation.value.unitsConsumed);
  console.log("Logs:", simulation.value.logs);
  if (simulation.value.err) {
    throw new Error("Simulation failed; broadcast blocked");
  }

  if (process.env.ARGUS_BROADCAST !== "YES") {
    console.log("Broadcast: NO");
    return;
  }

  const signature = await connection.sendRawTransaction(
    tx.serialize(),
    { skipPreflight: false }
  );

  console.log("Submitted signature:", signature);

  const confirmation = await connection.confirmTransaction(
    {
      signature,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight
    },
    "confirmed"
  );

  if (confirmation.value.err) {
    throw new Error(
      "Confirmation failed: " +
      JSON.stringify(confirmation.value.err)
    );
  }

  const updated = await connection.getAccountInfo(
    oraclePda,
    "confirmed"
  );

  if (!updated) {
    throw new Error("Oracle account missing after confirmation");
  }

  const storedPrice = updated.data.readBigUInt64LE(40);
  const storedSpread = updated.data.readBigUInt64LE(52);
  const storedTime = updated.data.readBigInt64LE(60);

  if (
    storedPrice !== BigInt(b.price_scaled) ||
    storedSpread !== BigInt(b.spread_scaled) ||
    storedTime !== BigInt(publishTime)
  ) {
    throw new Error("Confirmed oracle values do not match");
  }

  console.log("=== ARGUS ORACLE UPDATE VERIFIED ===");
  console.log("Signature:", signature);
  console.log(
    "Explorer: https://explorer.solana.com/tx/" +
    signature + "?cluster=devnet"
  );
  console.log("Price E6:", storedPrice.toString());
  console.log("Spread E6:", storedSpread.toString());
  console.log("Publish time:", storedTime.toString());
}

main().catch(err => {
  console.error("SIMULATION FAILED:", err.message);
  process.exitCode = 1;
});
