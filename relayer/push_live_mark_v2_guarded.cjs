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

const MARKET_CONFIG = require("../h100-market-v2.json");
const traders = require("../h100-portfolios-v2.json");

if (
  MARKET_CONFIG.market !==
    "Dktx9sQiypVBjz2w2cbomvGsCHTjiSw48TQj8mEA4RoD" ||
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


  if (traders.market !== MARKET_CONFIG.market ||
      marketInfo.data.readBigUInt64LE(614) !== 600n) {
    throw Error("Unexpected v2 configuration");
  }

  const d = marketInfo.data;
  const hits = [];

  for (let i = 512; i + 49 <= d.length; i++) {
    if (d.readBigUInt64LE(i) === 1n &&
        d.readBigUInt64LE(i + 8) === 0n &&
        d[i + 16] === 2 &&
        d[i - 512] === 3) {
      hits.push(i);
    }
  }

  if (hits.length !== 1) {
    throw Error("Authenticated asset not uniquely identified");
  }

  const i = hits[0];
  const sequenceBefore = d.readBigUInt64LE(i - 512 + 424);
  const authorityEpoch = d.readBigUInt64LE(i - 512 + 440);
  const effective = d.readBigUInt64LE(i + 25);
  const target = d.readBigUInt64LE(i + 17);
  const accrued = d.readBigUInt64LE(i + 41);

  if (sequenceBefore !== 2n ||
      authorityEpoch !== 0n ||
      effective !== 3075700n ||
      target !== 3075700n) {
    throw Error("Unexpected v2 AuthMark state");
  }

  for (const [side, expectedId, expectedSide] of [
    ["long", 1n, 0],
    ["short", 2n, 1]
  ]) {
    const info = await connection.getAccountInfo(
      new PublicKey(traders.portfolios[side].portfolio),
      "confirmed"
    );

    const p = info?.data;
    if (!p || p.length !== 9563 ||
        !info.owner.equals(PROGRAM_ID) ||
        new PublicKey(p.subarray(116, 148)).toBase58()
          !== traders.portfolios[side].owner ||
        p.readBigUInt64LE(9539) !== expectedId ||
        ((p.readBigUInt64LE(9531) >> 1n) &
          ((1n << 49n) - 1n)) !== 3n ||
        p.readBigUInt64LE(348) !== 1n ||
        p[356] !== 1 ||
        p[369] !== expectedSide ||
        p.readUInt32LE(357) !== 0 ||
        p.readBigUInt64LE(361) !== 1n) {
      throw Error(side + ": unexpected live position");
    }

    const raw = p.readBigUInt64LE(370) |
      (p.readBigUInt64LE(378) << 64n);
    const signed = BigInt.asIntN(128, raw);

    if ((signed < 0n ? -signed : signed) !== 200000n) {
      throw Error(side + ": unexpected position size");
    }
  }

  const current = BigInt(
    await connection.getSlot("confirmed")
  );

  if (accrued > current) {
    throw Error("Accrual slot exceeds current slot");
  }

  console.log("Both v2 positions verified: OPEN");
  console.log("Position epochs: 3 / 3");
  console.log("Existing AuthMark sequence: 2");
  console.log("Proposed AuthMark sequence: 3");
  console.log("Effective mark E6:", effective.toString());
  console.log("Accrual lag:", (current - accrued).toString());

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


  if (price !== 3430000n) {
    throw Error("Unexpected Oracle benchmark");
  }

  if (age > 1600n) {
    throw Error("Oracle freshness margin insufficient");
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

  const sequence = 3n;

  const epoch = 0n;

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
      commitment: "confirmed",
      accounts: {
        encoding: "base64",
        addresses: [MARKET.toBase58()]
      }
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


  const simulatedAccount = simulation.value.accounts?.[0];

  if (!simulatedAccount ||
      !Array.isArray(simulatedAccount.data)) {
    throw Error("No simulated market account returned");
  }

  const post = Buffer.from(
    simulatedAccount.data[0], "base64"
  );

  if (post.length !== 3083) {
    throw Error("Invalid simulated market size");
  }

  const postSequence =
    post.readBigUInt64LE(i - 512 + 424);
  const postTarget =
    post.readBigUInt64LE(i + 17);
  const postEffective =
    post.readBigUInt64LE(i + 25);

  function u128(buf, offset) {
    return buf.readBigUInt64LE(offset) |
      (buf.readBigUInt64LE(offset + 8) << 64n);
  }

  const postLongOI = u128(post, i + 289);
  const postShortOI = u128(post, i + 305);

  console.log("=== SIMULATED POST-MARK STATE ===");
  console.log("Sequence:", postSequence.toString());
  console.log("Target E6:", postTarget.toString());
  console.log("Effective E6:", postEffective.toString());
  console.log("Long effective OI:", postLongOI.toString());
  console.log("Short effective OI:", postShortOI.toString());

  if (postSequence !== 3n ||
      postTarget !== price ||
      postLongOI !== 200000n ||
      postShortOI !== 200000n) {
    throw Error("Unexpected post-update market state");
  }

  console.log("POST-MARK STATE VERIFIED");

  console.log("LIVE MARK SIMULATION PASSED");



  if (process.env.ARGUS_PUSH_MARK_V2 !== "YES") {
    console.log("Broadcast: NO");
    return;
  }

  const stateKeys = [
    MARKET,
    oracle,
    new PublicKey(traders.portfolios.long.portfolio),
    new PublicKey(traders.portfolios.short.portfolio)
  ];

  const states = await connection.getMultipleAccountsInfo(
    stateKeys, "confirmed"
  );

  const [marketNow, oracleNow, longNow, shortNow] = states;

  if (!marketNow || !oracleNow ||
      !marketNow.data.equals(marketInfo.data) ||
      !oracleNow.data.equals(oracleInfo.data)) {
    throw Error("Market or Oracle changed since simulation");
  }

  for (const [side, account, expectedId, expectedSide] of [
    ["long", longNow, 1n, 0],
    ["short", shortNow, 2n, 1]
  ]) {
    const p = account?.data;
    if (!p || p.length !== 9563 ||
        !account.owner.equals(PROGRAM_ID) ||
        new PublicKey(p.subarray(116, 148)).toBase58()
          !== traders.portfolios[side].owner ||
        p.readBigUInt64LE(9539) !== expectedId ||
        ((p.readBigUInt64LE(9531) >> 1n) &
          ((1n << 49n) - 1n)) !== 3n ||
        p.readBigUInt64LE(348) !== 1n ||
        p[369] !== expectedSide) {
      throw Error(side + ": live position changed");
    }

    const raw = p.readBigUInt64LE(370) |
      (p.readBigUInt64LE(378) << 64n);
    const signed = BigInt.asIntN(128, raw);

    if ((signed < 0n ? -signed : signed) !== 200000n) {
      throw Error(side + ": position size changed");
    }
  }

  const freshSlot = BigInt(
    await connection.getSlot("confirmed")
  );

  const freshAge = BigInt(Math.floor(Date.now() / 1000)) -
    oracleNow.data.readBigInt64LE(60);

  if (freshSlot < accrued ||
      freshSlot - accrued > 96n ||
      freshAge < -60n ||
      freshAge > 1600n) {
    throw Error(
      "Broadcast guard: lag=" +
      (freshSlot - accrued) +
      " oracleAge=" + freshAge
    );
  }

  console.log("Final accrual lag:",
    (freshSlot - accrued).toString());
  console.log("Final Oracle age:", freshAge.toString());

  const signature = await connection.sendRawTransaction(
    raw,
    {
      skipPreflight: false,
      preflightCommitment: "confirmed"
    }
  );

  console.log("Submitted signature:", signature);

  const confirmation = await connection.confirmTransaction(
    {signature, ...latest}, "confirmed"
  );

  if (confirmation.value.err) {
    throw Error(
      "Mark transaction failed: " +
      JSON.stringify(confirmation.value.err)
    );
  }

  const after = await connection.getAccountInfo(
    MARKET, "confirmed"
  );

  if (!after || !after.owner.equals(PROGRAM_ID) ||
      after.data.length !== 3083 ||
      after.data.readBigUInt64LE(i - 512 + 424) !== 3n ||
      after.data.readBigUInt64LE(i + 17) !== price ||
      after.data.readBigUInt64LE(i + 25) !== 3075700n ||
      u128(after.data, i + 289) !== 200000n ||
      u128(after.data, i + 305) !== 200000n) {
    throw Error(
      "Confirmed transaction requires state investigation"
    );
  }

  console.log("V2 LIVE MARK UPDATE VERIFIED");
  console.log("Sequence: 3");
  console.log("Target E6:", price.toString());
  console.log("Positions' effective OI unchanged");
  console.log("Signature:", signature);
  console.log(
    "Explorer: https://explorer.solana.com/tx/" +
    signature + "?cluster=devnet"
  );

}

main().catch(err => {
  console.error("V2 MARK SIMULATION ERROR:", err.message);
  process.exitCode = 1;
});
