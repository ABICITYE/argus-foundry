'use strict';

const fs = require('fs');
const {Connection, PublicKey} = require('@solana/web3.js');

const cfg = require('../h100-market-v16.json');
const traders = require('../h100-portfolios-v16.json');

const SIG =
  '2AAo9D8JtDFJaprbGuyWzUfvrMC5VLHCgPSKGUDUr17Mo5dJtf6g7omjX3nvdqasvbJMtmmXH174UbLVkA8wSU4Z';

function u128(d, offset) {
  return d.readBigUInt64LE(offset) |
    (d.readBigUInt64LE(offset + 8) << 64n);
}

function inspect(account, name, expectedSide, expectedId) {
  const d = account?.data;
  const expected = traders.portfolios[name];

  if (!d || d.length !== 9563 ||
      !account.owner.equals(new PublicKey(cfg.programId)) ||
      d.readBigUInt64LE(0) !== 0x5045524356313600n ||
      d.readUInt16LE(8) !== 16 || d[10] !== 2) {
    throw new Error(name + ': invalid portfolio layout');
  }

  const owner = new PublicKey(
    d.subarray(116, 148)
  ).toBase58();

  const id = d.readBigUInt64LE(9539);
  const bitmap = d.readBigUInt64LE(348);
  const active = d[356];
  const assetIndex = d.readUInt32LE(357);
  const marketId = d.readBigUInt64LE(361);
  const side = d[369];
  const basis = BigInt.asIntN(128, u128(d, 370));
  const size = basis < 0n ? -basis : basis;
  const epoch = (d.readBigUInt64LE(9531) >> 1n) &
    ((1n << 49n) - 1n);

  if (owner !== expected.owner ||
      id !== BigInt(expectedId) ||
      bitmap !== 1n || active !== 1 ||
      assetIndex !== 0 || marketId !== 1n ||
      side !== expectedSide ||
      size !== 200000n || epoch !== 3n) {
    throw new Error(name + ': unexpected position state');
  }

  return {
    owner,
    portfolio: expected.portfolio,
    portfolioId: id.toString(),
    side: side === 0 ? 'LONG' : 'SHORT',
    sizeQ: size.toString(),
    positionEpoch: epoch.toString(),
    capitalRaw: u128(d, 148).toString(),
    pnlRaw: BigInt.asIntN(128, u128(d, 164)).toString()
  };
}

async function main() {
  if (cfg.market !== traders.market) {
    throw new Error('Market configuration mismatch');
  }

  const rpc = new Connection(
    process.env.SOLANA_RPC_URL ||
      'https://api.devnet.solana.com',
    'confirmed'
  );

  const tx = await rpc.getTransaction(SIG, {
    commitment: 'confirmed',
    maxSupportedTransactionVersion: 0
  });

  if (!tx || tx.meta?.err !== null) {
    throw new Error('Successful transaction receipt unavailable');
  }

  const [longInfo, shortInfo] =
    await rpc.getMultipleAccountsInfo([
      new PublicKey(traders.portfolios.long.portfolio),
      new PublicKey(traders.portfolios.short.portfolio)
    ]);

  const long = inspect(longInfo, 'long', 0, 1);
  const short = inspect(shortInfo, 'short', 1, 2);

  const evidence = {
    cluster: 'devnet',
    market: cfg.market,
    programId: cfg.programId,
    signature: SIG,
    transactionSlot: tx.slot,
    blockTime: tx.blockTime,
    execution: 'RFQ + PermissionlessCrank + TradeNoCpi',
    priceE6: '3260000',
    matchedSizeQ: '200000',
    confirmedCurrentState: {long, short},
    note: 'Current state snapshot, not a historical account proof'
  };

  fs.mkdirSync('evidence', {recursive: true});

  fs.writeFileSync(
    'evidence/rfq-trade-001.json',
    JSON.stringify(evidence, null, 2) + '\n',
    {flag: 'wx'}
  );

  console.log('=== RFQ POSITION VERIFICATION PASSED ===');
  console.log('Transaction slot:', tx.slot);
  console.log('LONG:', long);
  console.log('SHORT:', short);
  console.log('Evidence: evidence/rfq-trade-001.json');
  console.log('Broadcast: NO');
}

main().catch(e => {
  console.error('VERIFICATION FAILED:', e.message);
  process.exitCode = 1;
});
