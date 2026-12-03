const fs = require("fs");
const { spawnSync } = require("child_process");
const { Connection, PublicKey } = require("@solana/web3.js");

const ORACLE_PROGRAM = new PublicKey(
  "DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK"
);

async function main() {
  const result = spawnSync(
    "python3",
    ["benchmark_adapter/uc_h100.py"],
    { cwd: process.cwd(), encoding: "utf8" }
  );

  if (result.status !== 0) {
    throw new Error(
      `Benchmark validation failed: ${result.stderr}`
    );
  }

  const benchmark = JSON.parse(result.stdout);

  if (benchmark.ticker !== "UC-H100") {
    throw new Error("Unexpected benchmark ticker");
  }

  if (benchmark.scale !== 1000000) {
    throw new Error("Unexpected price scale");
  }

  if (!Number.isSafeInteger(benchmark.price_scaled) ||
      benchmark.price_scaled <= 0) {
    throw new Error("Invalid scaled price");
  }

  const timestamp = Math.floor(
    Date.parse(benchmark.source_updated_at) / 1000
  );

  if (!Number.isSafeInteger(timestamp)) {
    throw new Error("Invalid source timestamp");
  }

  const connection = new Connection(
    process.env.SOLANA_RPC_URL ||
    "https://api.devnet.solana.com",
    "confirmed"
  );

  const [oraclePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("h100_cri")],
    ORACLE_PROGRAM
  );

  const account = await connection.getAccountInfo(oraclePda);

  if (!account ||
      !account.owner.equals(ORACLE_PROGRAM) ||
      account.data.length !== 69) {
    throw new Error("Invalid oracle account");
  }

  const lastPublished = Number(
    account.data.readBigInt64LE(60)
  );

  if (timestamp <= lastPublished) {
    throw new Error("Benchmark timestamp is not newer");
  }

  console.log("=== ARGUS PRICE UPDATE PREPARATION ===");
  console.log("Ticker:", benchmark.ticker);
  console.log("Price USD:", benchmark.price_usd);
  console.log("Price E6:", benchmark.price_scaled);
  console.log("Source time:", benchmark.source_updated_at);
  console.log("Oracle PDA:", oraclePda.toBase58());
  console.log("Previous publish time:", lastPublished);
  console.log("New publish time:", timestamp);
  console.log("Confidence: NOT YET DEFINED");
  console.log("Mode: DRY RUN");
  console.log("No transaction broadcast");
}

main().catch(error => {
  console.error("PREPARATION FAILED:", error.message);
  process.exitCode = 1;
});
