const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  Connection, PublicKey, Keypair, Transaction,
  TransactionInstruction, VersionedTransaction
} = require("@solana/web3.js");

const { encodeAuthMark, PROGRAM_ID } = require(
  path.join(__dirname, "../scripts/auth_mark_v16.cjs")
);

const ORACLE_PROGRAM = new PublicKey(
  "DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK"
);

const MARKET_CONFIG = require("../h100-market-v16.json");

if (
  MARKET_CONFIG.market !==
    "6dW6m8KvUfZ3GpkUdddKFrbXCKVfLMEYyn1g9cevrJQV" ||
  MARKET_CONFIG.programId !== PROGRAM_ID.toBase58()
) {
  throw new Error("Unexpected Argus market configuration");
}

const MARKET = new PublicKey(MARKET_CONFIG.market);

async function main() {
  const connection = new Connection(
    process.env.SOLANA_RPC_URL ||
    "https://api.devnet.solana.com",
    "confirmed"
  );

  const [oracle] = PublicKey.findProgramAddressSync(
    [Buffer.from("h100_cri")],
    ORACLE_PROGRAM
  );

  const oracleInfo = await connection.getAccountInfo(oracle);
  const marketInfo = await connection.getAccountInfo(MARKET);

  if (!oracleInfo ||
      !oracleInfo.owner.equals(ORACLE_PROGRAM) ||
      oracleInfo.data.length !== 69) {
    throw new Error("Invalid oracle account");
  }

  if (!marketInfo ||
      !marketInfo.owner.equals(PROGRAM_ID) ||
      marketInfo.data.length !== 3083) {
    throw new Error("Invalid v16 market account");
  }

  const price = oracleInfo.data.readBigUInt64LE(40);
  const exponent = oracleInfo.data.readInt32LE(48);
  const publishTime = oracleInfo.data.readBigInt64LE(60);
  const status = oracleInfo.data.readUInt8(68);

  const now = BigInt(Math.floor(Date.now() / 1000));
  const age = now - publishTime;

  if (exponent !== -6 ||
      status !== 1 ||
      price === 0n ||
      age < -60n ||
      age > 1800n) {
    throw new Error(
      "Oracle is stale or invalid. Age: " +
      age.toString() + " seconds"
    );
  }

  const payer = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(
      fs.readFileSync(
        process.env.SOLANA_KEYPAIR ||
        path.join(os.homedir(), ".config/solana/id.json"),
        "utf8"
      )
    ))
  );

  const sequence = BigInt(
    process.env.ARGUS_SEQUENCE || "2"
  );

  const epoch = BigInt(
    process.env.ARGUS_AUTHORITY_EPOCH || "0"
  );

  const slot = await connection.getSlot("confirmed");

  const data = encodeAuthMark(63, {
    assetIndex: 0,
    marketId: 1n,
    nowSlot: BigInt(slot),
    markE6: price,
    observationSequence: sequence,
    authorityEpoch: epoch
  });

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      {
        pubkey: payer.publicKey,
        isSigner: true,
        isWritable: false
      },
      {
        pubkey: MARKET,
        isSigner: false,
        isWritable: true
      }
    ],
    data
  });

  const latest = await connection.getLatestBlockhash(
    "confirmed"
  );

  const tx = new Transaction().add(ix);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.sign(payer);

  const raw = tx.serialize();

  const simulation = await connection.simulateTransaction(
    VersionedTransaction.deserialize(raw),
    {
      sigVerify: true,
      commitment: "confirmed"
    }
  );

  console.log("=== ARGUS LIVE MARKET MARK ===");
  console.log("Market:", MARKET.toBase58());
  console.log("Oracle:", oracle.toBase58());
  console.log("Mark E6:", price.toString());
  console.log("Oracle age (seconds):", age.toString());
  console.log("Observation sequence:", sequence.toString());
  console.log("Authority epoch:", epoch.toString());
  console.log("Simulation error:", simulation.value.err);
  console.log("Compute units:", simulation.value.unitsConsumed);
  console.log((simulation.value.logs || []).join("\n"));

  if (simulation.value.err) {
    throw new Error("Market mark simulation failed");
  }

  console.log("LIVE MARK SIMULATION PASSED");

  if (process.env.ARGUS_PUSH_MARK !== "YES") {
    console.log("Broadcast: NO");
    return;
  }

  const signature = await connection.sendRawTransaction(
    raw,
    {
      skipPreflight: false,
      preflightCommitment: "confirmed"
    }
  );

  console.log("Submitted signature:", signature);

  const confirmation = await connection.confirmTransaction(
    { signature, ...latest },
    "confirmed"
  );

  if (confirmation.value.err) {
    throw new Error(
      "Market mark confirmation failed: " +
      JSON.stringify(confirmation.value.err)
    );
  }

  const after = await connection.getAccountInfo(
    MARKET, "confirmed"
  );

  if (!after ||
      !after.owner.equals(PROGRAM_ID) ||
      after.data.length !== marketInfo.data.length ||
      after.data.equals(marketInfo.data)) {
    throw new Error(
      "Transaction confirmed but market state change not verified"
    );
  }

  console.log("MARKET STATE CHANGE VERIFIED");
  console.log("Signature:", signature);
  console.log(
    "Explorer: https://explorer.solana.com/tx/" +
    signature + "?cluster=devnet"
  );
}

main().catch(err => {
  console.error("ARGUS ERROR:", err.message);
  process.exitCode = 1;
});
