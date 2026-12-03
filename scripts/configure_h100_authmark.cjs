const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  Connection, PublicKey, Keypair, Transaction,
  TransactionInstruction, VersionedTransaction
} = require("@solana/web3.js");
const { PROGRAM_ID, encodeAuthMark } = require("./auth_mark_v16.cjs");

async function main() {
  const connection = new Connection(
    process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
    "confirmed"
  );

  const config = JSON.parse(fs.readFileSync("h100-market-v16.json", "utf8"));

  if (
    config.market !== "6dW6m8KvUfZ3GpkUdddKFrbXCKVfLMEYyn1g9cevrJQV" ||
    config.initialPriceE6 !== 3430000
  ) {
    throw new Error("Unexpected Argus market configuration");
  }

  const payer = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(
      process.env.SOLANA_KEYPAIR ||
      path.join(os.homedir(), ".config/solana/id.json"),
      "utf8"
    )))
  );
  const market = new PublicKey(config.market);
  const slot = await connection.getSlot("confirmed");

  // Initial values are hypotheses for simulation, not verified state.
  const data = encodeAuthMark(62, {
    assetIndex: 0,
    marketId: 1,
    nowSlot: slot,
    markE6: config.initialPriceE6,
    observationSequence: 1,
    authorityEpoch: 0
  });

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      { pubkey: market, isSigner: false, isWritable: true }
    ],
    data
  });

  const tx = new Transaction().add(ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash =
    (await connection.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(payer);

  const simulation = await connection.simulateTransaction(
    VersionedTransaction.deserialize(tx.serialize()),
    { sigVerify: true, commitment: "confirmed" }
  );

  console.log("Market:", market.toBase58());
  console.log("Signer:", payer.publicKey.toBase58());
  console.log("Slot:", slot);
  console.log("Simulation error:", JSON.stringify(simulation.value.err));
  console.log("Compute units:", simulation.value.unitsConsumed);
  console.log("=== LOGS ===");
  console.log((simulation.value.logs || []).join("\n"));

  if (simulation.value.err) {
    process.exitCode = 1;
    return;
  }

  console.log("AUTHMARK CONFIGURATION SIMULATION PASSED");

  if (process.env.EXECUTE_AUTHMARK !== "YES") {
    console.log("Simulation only. Set EXECUTE_AUTHMARK=YES to broadcast.");
    return;
  }

  const signature = await connection.sendRawTransaction(
    tx.serialize(),
    { skipPreflight: false, preflightCommitment: "confirmed" }
  );

  console.log("Transaction signature:", signature);

  const confirmation = await connection.confirmTransaction(
    {
      signature,
      blockhash: tx.recentBlockhash,
      lastValidBlockHeight: (
        await connection.getLatestBlockhash("confirmed")
      ).lastValidBlockHeight
    },
    "confirmed"
  );

  if (confirmation.value.err) {
    throw new Error(
      "Transaction failed: " + JSON.stringify(confirmation.value.err)
    );
  }

  console.log("AUTHMARK CONFIGURATION CONFIRMED");
  console.log(
    "Explorer:",
    "https://explorer.solana.com/tx/" + signature + "?cluster=devnet"
  );
}

main().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
