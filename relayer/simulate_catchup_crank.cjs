const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  Connection, PublicKey, Keypair, Transaction,
  TransactionInstruction, VersionedTransaction
} = require("@solana/web3.js");

const legacy = path.join(os.homedir(), "compute-hedge");

const config = JSON.parse(
  fs.readFileSync(path.join(legacy, "h100-market-v16.json"))
);

const portfolios = JSON.parse(
  fs.readFileSync(path.join(legacy, "h100-portfolios-v16.json"))
);

async function main() {
  const connection = new Connection(
    process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com",
    "confirmed"
  );

  const programId = new PublicKey(config.programId);
  const market = new PublicKey(config.market);

  const payer = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(
      process.env.SOLANA_KEYPAIR ||
      path.join(os.homedir(), ".config/solana/id.json"),
      "utf8"
    )))
  );

  const marketInfo = await connection.getAccountInfo(market);

  if (!marketInfo ||
      !marketInfo.owner.equals(programId) ||
      marketInfo.data.length !== 3083) {
    throw new Error("Unexpected market");
  }

  const slot = await connection.getSlot("confirmed");

  console.log("=== PERCOLATOR CATCH-UP TEST ===");
  console.log("Market:", market.toBase58());
  console.log("Current slot:", slot);

  for (const side of ["long", "short"]) {
    const portfolio = new PublicKey(
      portfolios.portfolios[side].portfolio
    );

    const info = await connection.getAccountInfo(portfolio);

    if (!info ||
        !info.owner.equals(programId) ||
        info.data.length !== 9563) {
      throw new Error("Invalid " + side + " portfolio");
    }

    for (const withHint of [true, false]) {
      // v16 PermissionlessCrank:
      // tag 5 | now_slot u64 | count u8 |
      // optional asset_index u16 | oracle_accounts u8
      const data = Buffer.alloc(withHint ? 13 : 10);
      data.writeUInt8(5, 0);
      data.writeBigUInt64LE(BigInt(slot), 1);
      data.writeUInt8(withHint ? 1 : 0, 9);

      if (withHint) {
        data.writeUInt16LE(0, 10);
        data.writeUInt8(0, 12);
      }

      const ix = new TransactionInstruction({
        programId,
        keys: [
          {pubkey: payer.publicKey, isSigner: true, isWritable: false},
          {pubkey: market, isSigner: false, isWritable: true},
          {pubkey: portfolio, isSigner: false, isWritable: true}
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
        {sigVerify: true, commitment: "confirmed"}
      );

      console.log(
        "\nPortfolio:", side,
        "| Asset observation:", withHint ? "YES" : "NO"
      );
      console.log("Error:", JSON.stringify(simulation.value.err));
      console.log("Compute units:", simulation.value.unitsConsumed);
      console.log((simulation.value.logs || []).join("\n"));
    }
  }

  console.log("\nSIMULATION ONLY — NO TRANSACTIONS BROADCAST");
}

main().catch(e => {
  console.error("ERROR:", e.message);
  process.exitCode = 1;
});
