const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Connection, PublicKey, Keypair } = require("@solana/web3.js");

const PROGRAM_ID = new PublicKey(
  "DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK"
);

const MAX_AGE_SECONDS = 1800;

async function main() {
  const rpc = process.env.SOLANA_RPC_URL ||
    "https://api.devnet.solana.com";

  const connection = new Connection(rpc, "confirmed");

  const [oraclePda] = PublicKey.findProgramAddressSync(
    [Buffer.from("h100_cri")],
    PROGRAM_ID
  );

  const account = await connection.getAccountInfo(oraclePda);

  if (!account) throw new Error("Oracle account missing");
  if (!account.owner.equals(PROGRAM_ID)) {
    throw new Error("Unexpected oracle owner");
  }
  if (account.data.length !== 69) {
    throw new Error("Unexpected oracle account size");
  }

  const expectedDiscriminator = crypto
    .createHash("sha256")
    .update("account:OracleFeed")
    .digest()
    .subarray(0, 8);

  if (!account.data.subarray(0, 8).equals(expectedDiscriminator)) {
    throw new Error("Invalid oracle discriminator");
  }

  const data = account.data;
  const authority = new PublicKey(data.subarray(8, 40));
  const price = data.readBigUInt64LE(40);
  const expo = data.readInt32LE(48);
  const confidence = data.readBigUInt64LE(52);
  const publishTime = data.readBigInt64LE(60);
  const status = data.readUInt8(68);

  if (expo !== -6) throw new Error("Unexpected price exponent");

  const walletPath = path.join(
    process.env.HOME,
    ".config/solana/id.json"
  );

  const wallet = Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(fs.readFileSync(walletPath, "utf8"))
    )
  );

  const authorized = authority.equals(wallet.publicKey);
  const age = publishTime > 0n
    ? Math.floor(Date.now() / 1000) - Number(publishTime)
    : null;

  console.log("=== ARGUS ORACLE PREFLIGHT ===");
  console.log("Oracle:", oraclePda.toBase58());
  console.log("Authority:", authority.toBase58());
  console.log("Wallet:", wallet.publicKey.toBase58());
  console.log("Authorized:", authorized);
  console.log("Price E6:", price.toString());
  console.log("Price USD:", Number(price) / 1e6);
  console.log("Confidence E6:", confidence.toString());
  console.log("Status:", status);
  console.log("Published:", publishTime.toString());
  console.log("Age seconds:", age);
  console.log(
    "Fresh:",
    age !== null && age >= 0 && age <= MAX_AGE_SECONDS
  );

  if (!authorized) {
    console.error("BLOCKED: Wallet is not oracle authority");
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error("PREFLIGHT FAILED:", err.message);
  process.exitCode = 1;
});
