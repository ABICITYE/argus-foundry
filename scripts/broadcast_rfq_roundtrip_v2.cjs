'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  Connection, PublicKey, Keypair, Transaction,
  TransactionInstruction, ComputeBudgetProgram,
  VersionedTransaction
} = require('@solana/web3.js');

const config = require('../h100-market-v2.json');
const traders = require('../h100-portfolios-v2.json');
const { DOMAIN, signingMessage } = require('../matcher/types');
const { matchSignedOrders } = require('../matcher/match');
const { prepareNoCpiInstruction } =
  require('../execution/percolator_adapter');

const ORACLE_PROGRAM = new PublicKey('DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK');
const EXPECTED_MARKET =
  'Dktx9sQiypVBjz2w2cbomvGsCHTjiSw48TQj8mEA4RoD';

function wallet(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8')))
  );
}

function signQuote(kp, order) {
  const key = crypto.createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(kp.secretKey.subarray(0, 32))
    ]),
    format: 'der',
    type: 'pkcs8'
  });

  const derived = crypto.createPublicKey(key)
    .export({ format: 'der', type: 'spki' }).subarray(-32);

  if (!derived.equals(kp.publicKey.toBuffer())) {
    throw new Error('Quote signer mismatch');
  }

  return {
    order,
    signature: crypto.sign(
      null, signingMessage(order), key
    ).toString('base64')
  };
}

function inspectPortfolio(account, side) {
  const d = account?.data;

  if (!d || d.length !== 9563 ||
      !account.owner.equals(new PublicKey(config.programId)) ||
      d.readBigUInt64LE(0) !== 0x5045524356313600n ||
      d.readUInt16LE(8) !== 16 || d[10] !== 2) {
    throw new Error('Invalid ' + side + ' portfolio');
  }

  const owner = new PublicKey(
    d.subarray(116, 148)
  ).toBase58();

  if (owner !== traders.portfolios[side].owner) {
    throw new Error(side + ' portfolio owner mismatch');
  }

  const control = d.readBigUInt64LE(9531);
  const capital = d.readBigUInt64LE(148) |
    (d.readBigUInt64LE(156) << 64n);

  return {
    id: d.readBigUInt64LE(9539).toString(),
    sequence: d.readBigUInt64LE(9547).toString(),
    epoch: (
      (control >> 1n) & ((1n << 49n) - 1n)
    ).toString(),
    capital
  };
}

async function main() {
  if (config.market !== EXPECTED_MARKET ||
      traders.market !== config.market) {
    throw new Error('Unexpected Argus market');
  }

  const rpc = new Connection(
    process.env.SOLANA_RPC_URL ||
      'https://api.devnet.solana.com',
    'confirmed'
  );

  const program = new PublicKey(config.programId);
  const market = new PublicKey(config.market);
  const [oracle] = PublicKey.findProgramAddressSync(
    [Buffer.from('h100_cri')], ORACLE_PROGRAM
  );

  const [marketInfo, longInfo, shortInfo, oracleInfo] =
    await rpc.getMultipleAccountsInfo([
      market,
      new PublicKey(traders.portfolios.long.portfolio),
      new PublicKey(traders.portfolios.short.portfolio),
      oracle
    ]);

  if (!marketInfo ||
      !marketInfo.owner.equals(program) ||
      marketInfo.data.length !== 3083) {
    throw new Error('Invalid market account');
  }

  const long = inspectPortfolio(longInfo, 'long');
  const short = inspectPortfolio(shortInfo, 'short');

  // One-time demonstration: require two untouched, flat portfolios.
  if (long.id !== '1' || short.id !== '2' ||
      long.epoch !== '0' || short.epoch !== '0' ||
      longInfo.data.readBigUInt64LE(348) !== 0n ||
      shortInfo.data.readBigUInt64LE(348) !== 0n) {
    throw new Error(
      'One-time v2 trade guard failed: portfolios not pristine'
    );
  }


  if (!oracleInfo ||
      !oracleInfo.owner.equals(ORACLE_PROGRAM) ||
      oracleInfo.data.length !== 69) {
    throw new Error('Invalid Oracle account');
  }

  const od = oracleInfo.data;
  const markE6 = od.readBigUInt64LE(40);
  const age = BigInt(Math.floor(Date.now() / 1000)) -
    od.readBigInt64LE(60);

  if (od[68] !== 1 ||
      od.readInt32LE(48) !== -6 ||
      markE6 <= 0n ||
      age < -60n || age > 1800n) {
    throw new Error(
      'Oracle stale or invalid. Age: ' + age + ' seconds'
    );
  }

  if (long.capital <= 0n || short.capital <= 0n) {
    throw new Error('Insufficient trader collateral');
  }

  const longOwner = wallet(
    '.h100-v16-v2-local/long-owner.json'
  );
  const shortOwner = wallet(
    '.h100-v16-v2-local/short-owner.json'
  );
  const payer = wallet(
    process.env.SOLANA_KEYPAIR ||
    path.join(os.homedir(), '.config/solana/id.json')
  );

  if (longOwner.publicKey.toBase58() !==
        traders.portfolios.long.owner ||
      shortOwner.publicKey.toBase58() !==
        traders.portfolios.short.owner) {
    throw new Error('Test-wallet identity mismatch');
  }

  const slot = BigInt(await rpc.getSlot('confirmed'));
  const expirySlot = (slot + 300n).toString();

  function order(side, owner, portfolio, limit, size) {
    return {
      domain: DOMAIN,
      chain: 'solana-devnet',
      programId: config.programId,
      market: config.market,
      assetIndex: 0,
      marketId: '1',
      owner: owner.publicKey.toBase58(),
      portfolio,
      side,
      limitPriceE6: limit.toString(),
      sizeQ: size.toString(),
      nonce: crypto.randomBytes(8)
        .readBigUInt64LE(0).toString(),
      expirySlot
    };
  }

  const buy = signQuote(
    longOwner,
    order('buy', longOwner,
      traders.portfolios.long.portfolio,
      markE6 + 10000n, 250000n)
  );

  const sell = signQuote(
    shortOwner,
    order('sell', shortOwner,
      traders.portfolios.short.portfolio,
      markE6, 200000n)
  );

  const match = matchSignedOrders(buy, sell, {
    currentSlot: slot.toString(),
    referencePriceE6: markE6.toString(),
    maxDeviationBps: 500,
    usedNonces: new Set()
  });

  const prepared = prepareNoCpiInstruction(match, {
    buyPortfolioId: long.id,
    sellPortfolioId: short.id,
    buyPositionEpoch: long.epoch,
    sellPositionEpoch: short.epoch,
    feeBps: '0',
    backingFeeCapBps: '0'
  });

  const ix = new TransactionInstruction({
    programId: new PublicKey(prepared.programId),
    keys: prepared.keys.map(k => ({
      ...k,
      pubkey: new PublicKey(k.pubkey)
    })),
    data: prepared.data
  });


  // Reverse the first fill: short buys, long sells.
  const closeBuy = signQuote(
    shortOwner,
    order('buy', shortOwner,
      traders.portfolios.short.portfolio,
      markE6 + 10000n, 200000n)
  );

  const closeSell = signQuote(
    longOwner,
    order('sell', longOwner,
      traders.portfolios.long.portfolio,
      markE6, 200000n)
  );

  const closeMatch = matchSignedOrders(
    closeBuy, closeSell, {
      currentSlot: slot.toString(),
      referencePriceE6: markE6.toString(),
      maxDeviationBps: 500,
      usedNonces: new Set()
    }
  );

  const closePrepared = prepareNoCpiInstruction(
    closeMatch, {
      buyPortfolioId: short.id,
      sellPortfolioId: long.id,
      buyPositionEpoch:
        (BigInt(short.epoch) + 1n).toString(),
      sellPositionEpoch:
        (BigInt(long.epoch) + 1n).toString(),
      feeBps: '0',
      backingFeeCapBps: '0'
    }
  );

  const closeIx = new TransactionInstruction({
    programId: new PublicKey(closePrepared.programId),
    keys: closePrepared.keys.map(k => ({
      ...k,
      pubkey: new PublicKey(k.pubkey)
    })),
    data: closePrepared.data
  });

  const latest = await rpc.getLatestBlockhash('confirmed');

  // PermissionlessCrank: tag 5, current slot, one asset-0 hint.
  const crankData = Buffer.alloc(13);
  crankData.writeUInt8(5, 0);
  crankData.writeBigUInt64LE(slot, 1);
  crankData.writeUInt8(1, 9);
  crankData.writeUInt16LE(0, 10);
  crankData.writeUInt8(0, 12);

  const crankIx = new TransactionInstruction({
    programId: program,
    keys: [
      {pubkey: payer.publicKey, isSigner: true, isWritable: false},
      {pubkey: market, isSigner: false, isWritable: true},
      {
        pubkey: new PublicKey(traders.portfolios.long.portfolio),
        isSigner: false,
        isWritable: true
      }
    ],
    data: crankData
  });

  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({
      units: 1400000
    }),
    crankIx,
    ix,
    closeIx
  );

  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.sign(payer, longOwner, shortOwner);

  const sim = await rpc.simulateTransaction(
    VersionedTransaction.deserialize(tx.serialize()),
    {
      sigVerify: true,
      commitment: 'confirmed',
      accounts: {
        encoding: 'base64',
        addresses: [
          traders.portfolios.long.portfolio,
          traders.portfolios.short.portfolio
        ]
      }
    }
  );

  console.log('=== ARGUS RFQ MATCHED DEVNET SIMULATION ===');
  console.log('Oracle age:', age.toString(), 'seconds');
  console.log('Reference E6:', markE6.toString());
  console.log('Matched execution E6:', match.priceE6);
  console.log('Matched sizeQ:', match.sizeQ);
  console.log('Long ID/epoch/capital:',
    long.id, long.epoch, long.capital.toString());
  console.log('Short ID/epoch/capital:',
    short.id, short.epoch, short.capital.toString());
  console.log('Both test owners signed:', true);
  console.log('Simulation error:', JSON.stringify(sim.value.err));
  console.log('Compute units:', sim.value.unitsConsumed);

  if (sim.value.err) {
    console.log((sim.value.logs || []).slice(-35).join('\n'));
    process.exitCode = 1;
  } else {
    const accounts = sim.value.accounts;

    if (!accounts || accounts.length !== 2) {
      throw new Error('Missing simulated portfolio states');
    }

    for (const [i, side] of ['long', 'short'].entries()) {
      const result = accounts[i];
      if (!result || !Array.isArray(result.data)) {
        throw new Error(side + ': missing simulated account');
      }

      const d = Buffer.from(result.data[0], 'base64');
      const beforeEpoch = BigInt(
        side === 'long' ? long.epoch : short.epoch
      );
      const afterEpoch =
        (d.readBigUInt64LE(9531) >> 1n) &
        ((1n << 49n) - 1n);

      if (
        d.length !== 9563 ||
        d.readBigUInt64LE(348) !== 0n ||
        afterEpoch !== beforeEpoch + 2n
      ) {
        throw new Error(
          side + ': round-trip position not flat'
        );
      }

      console.log(
        side.toUpperCase(),
        'FLAT; epoch:',
        beforeEpoch.toString(),
        '->',
        afterEpoch.toString()
      );
    }

    console.log('RFQ ATOMIC OPEN-CLOSE SIMULATION PASSED');
  }


  if (process.env.ARGUS_BROADCAST_ROUNDTRIP !== 'YES') {
    console.log('Broadcast: NO');
    return;
  }

  if (sim.value.err || !tx.verifySignatures()) {
    throw new Error('Broadcast blocked: simulation or signatures');
  }

  const signature = await rpc.sendRawTransaction(
    tx.serialize(),
    {
      skipPreflight: false,
      preflightCommitment: 'confirmed'
    }
  );

  console.log('Submitted signature:', signature);

  const confirmation = await rpc.confirmTransaction(
    {
      signature,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight
    },
    'confirmed'
  );

  if (confirmation.value.err) {
    throw new Error(
      'Transaction failed: ' + JSON.stringify(confirmation.value.err)
    );
  }

  console.log('TRANSACTION CONFIRMED:', signature);

  const addresses = [
    new PublicKey(traders.portfolios.long.portfolio),
    new PublicKey(traders.portfolios.short.portfolio)
  ];

  const accounts = await rpc.getMultipleAccountsInfo(
    addresses, 'confirmed'
  );

  const evidence = {
    cluster: 'devnet',
    market: config.market,
    transactionSignature: signature,
    matchedPriceE6: match.priceE6,
    matchedSizeQ: match.sizeQ,
    portfolios: {}
  };

  for (const [i, side] of ['long', 'short'].entries()) {
    const account = accounts[i];
    const state = inspectPortfolio(account, side);
    const before = side === 'long' ? long : short;

    if (
      state.id !== before.id ||
      BigInt(state.epoch) !== BigInt(before.epoch) + 2n ||
      account.data.readBigUInt64LE(348) !== 0n
    ) {
      throw new Error(
        side + ': confirmed transaction but position not flat'
      );
    }

    evidence.portfolios[side] = {
      portfolio: traders.portfolios[side].portfolio,
      id: state.id,
      epochBefore: before.epoch,
      epochAfter: state.epoch,
      finalPositionQ: '0',
      finalCapitalRaw: state.capital.toString()
    };

    console.log(
      side.toUpperCase(),
      'ONCHAIN FLAT; epoch:',
      before.epoch, '->', state.epoch
    );
  }

  fs.mkdirSync('evidence', {recursive: true});
  fs.writeFileSync(
    'evidence/rfq-roundtrip-v2.json',
    JSON.stringify(evidence, null, 2) + '\n'
  );

  console.log('ONCHAIN RFQ ROUND TRIP VERIFIED');
  console.log(
    'Explorer: https://explorer.solana.com/tx/' +
    signature + '?cluster=devnet'
  );

}

main().catch(e => {
  console.error('RFQ SIMULATION BLOCKED:', e.message);
  process.exitCode = 1;
});
