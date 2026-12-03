const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  Connection,
  PublicKey,
  Keypair,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  ComputeBudgetProgram
} = require("@solana/web3.js");

const config = require("../h100-market-v16.json");
const traders = require("../h100-portfolios-v16.json");
const deposits = require("../h100-deposits-v16.json");

const connection = new Connection(
  "https://api.devnet.solana.com",
  "confirmed"
);

const program = new PublicKey(config.programId);
const market = new PublicKey(config.market);

const SIZE_Q = -1000000n;
const PRICE_E6 = BigInt(config.initialPriceE6);
const MARKET_ID = 1n;

function loadKey(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file)))
  );
}

async function readPortfolio(address) {
  const account = await connection.getAccountInfo(address);

  if (!account ||
      !account.owner.equals(program) ||
      account.data.length !== 9563 ||
      account.data.readBigUInt64LE(0) !== 0x5045524356313600n ||
      account.data.readUInt16LE(8) !== 16 ||
      account.data[10] !== 2) {
    throw new Error("Invalid portfolio");
  }

  return {
    id: account.data.readBigUInt64LE(9539),
    sequence: account.data.readBigUInt64LE(9547),
    control: account.data.readBigUInt64LE(9531),
    data: account.data
  };
}

async function main() {
  if (fs.existsSync("h100-close-trade-v16.json")) {
    throw new Error("Closing trade evidence already exists");
  }

  const payer = loadKey(
    process.env.SOLANA_KEYPAIR ||
    path.join(os.homedir(), ".config/solana/id.json")
  );

  if (traders.market !== config.market ||
      deposits.market !== config.market) {
    throw new Error("Market configuration mismatch");
  }

  const longOwner = loadKey(
    ".h100-v16-local/long-owner.json"
  );

  const shortOwner = loadKey(
    ".h100-v16-local/short-owner.json"
  );

  if (longOwner.publicKey.toBase58() !==
      traders.portfolios.long.owner ||
      shortOwner.publicKey.toBase58() !==
      traders.portfolios.short.owner) {
    throw new Error("Trader key mismatch");
  }

  const longPortfolio = new PublicKey(
    traders.portfolios.long.portfolio
  );

  const shortPortfolio = new PublicKey(
    traders.portfolios.short.portfolio
  );

  const long = await readPortfolio(longPortfolio);
  const short = await readPortfolio(shortPortfolio);

  if (long.id !== BigInt(deposits.after.long.id) ||
      short.id !== BigInt(deposits.after.short.id) ||
      long.sequence !== 1n ||
      short.sequence !== 1n ||
      long.control !== 2n ||
      short.control !== 2n) {
    throw new Error("Unexpected initial trading state");
  }

  // TradeNoCpi: discriminator 6.
  // Both position epochs are zero because
  // both matcher control words are zero.

  const data = Buffer.alloc(77);

  data.writeUInt8(6, 0);

  data.writeBigUInt64LE(long.id, 1);
  data.writeBigUInt64LE(1n, 9);

  data.writeBigUInt64LE(short.id, 17);
  data.writeBigUInt64LE(1n, 25);

  data.writeUInt16LE(0, 33);
  data.writeBigUInt64LE(MARKET_ID, 35);

  // Signed i128 position size.
  data.writeBigUInt64LE(BigInt.asUintN(64, SIZE_Q), 43);
  data.writeBigUInt64LE((1n << 64n) - 1n, 51);

  data.writeBigUInt64LE(PRICE_E6, 59);
  data.writeBigUInt64LE(0n, 67);
  data.writeUInt16LE(0, 75);

  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: 1400000
    }),
    new TransactionInstruction({
      programId: program,
      keys: [
        {pubkey:longOwner.publicKey,isSigner:true,isWritable:true},
        {pubkey:shortOwner.publicKey,isSigner:true,isWritable:true},
        {pubkey:market,isSigner:false,isWritable:true},
        {pubkey:longPortfolio,isSigner:false,isWritable:true},
        {pubkey:shortPortfolio,isSigner:false,isWritable:true}
      ],
      data
    })
  );

  const latest = await connection.getLatestBlockhash(
    "confirmed"
  );

  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = latest.blockhash;

  tx.sign(payer, longOwner, shortOwner);

  const raw = tx.serialize();

  const simulation = await connection.simulateTransaction(
    VersionedTransaction.deserialize(raw),
    {
      sigVerify:true,
      commitment:"confirmed"
    }
  );

  console.log("Long portfolio ID:",long.id.toString());
  console.log("Short portfolio ID:",short.id.toString());
  console.log("Position size:",SIZE_Q.toString());
  console.log("Execution price E6:",PRICE_E6.toString());
  console.log("Instruction bytes:",data.length);
  console.log("Simulation error:",simulation.value.err);
  console.log("Compute units:",simulation.value.unitsConsumed);
  console.log((simulation.value.logs || []).join("\n"));

  if (simulation.value.err) {
    throw new Error("Trade simulation failed");
  }

  console.log("CLOSE TRADE SIMULATION PASSED");

  if (process.env.EXECUTE_CLOSE !== "YES") {
    console.log("DRY RUN ONLY");
    return;
  }

  // Preserve pre-trade account state.
  const evidence = {
    cluster:"devnet",
    market:config.market,
    scenario:"ARGUS_FLAT_PRICE_DEVNET_CLOSE_TEST",
    priceE6:PRICE_E6.toString(),
    sizeQ:SIZE_Q.toString(),
    before:{
      long:long.data.toString("base64"),
      short:short.data.toString("base64")
    }
  };

  fs.writeFileSync(
    ".h100-v16-local/close-trade-pending.json",
    JSON.stringify(evidence,null,2)
  );

  const signature = await connection.sendRawTransaction(
    raw,
    {
      skipPreflight:false,
      preflightCommitment:"confirmed"
    }
  );

  console.log("Signature:",signature);

  evidence.signature = signature;

  fs.writeFileSync(
    "h100-close-trade-v16.json",
    JSON.stringify(evidence,null,2)+"\n"
  );

  const confirmation = await connection.confirmTransaction(
    {signature,...latest},
    "confirmed"
  );

  if (confirmation.value.err) {
    throw new Error(JSON.stringify(confirmation.value.err));
  }

  const longAfter = await readPortfolio(longPortfolio);
  const shortAfter = await readPortfolio(shortPortfolio);

  if (longAfter.data.equals(long.data) ||
      shortAfter.data.equals(short.data)) {
    throw new Error("Expected portfolio state changes missing");
  }

  evidence.confirmed = true;
  evidence.after = {
    long:longAfter.data.toString("base64"),
    short:shortAfter.data.toString("base64")
  };

  fs.writeFileSync(
    "h100-close-trade-v16.json",
    JSON.stringify(evidence,null,2)+"\n"
  );

  console.log("Long control:",longAfter.control.toString());
  console.log("Short control:",shortAfter.control.toString());
  console.log("CLOSE TRADE CONFIRMED");
  console.log("BOTH PORTFOLIO STATES CHANGED");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
