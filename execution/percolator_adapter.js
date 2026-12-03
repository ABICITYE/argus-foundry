'use strict';

const { unsigned, validateAddress } = require('../matcher/types');

function writeU128(buf, offset, value) {
  buf.writeBigUInt64LE(value & ((1n << 64n) - 1n), offset);
  buf.writeBigUInt64LE(value >> 64n, offset + 8);
}

// Constructs the 77-byte TradeNoCpi instruction, without submitting or signing.
// Both the buyer and seller MUST sign the final Solana transaction.
function prepareNoCpiInstruction(match, state) {
  if (!match || match.route !== 'TradeNoCpi' || !state) {
    throw new Error('TradeNoCpi match and fresh portfolio states required');
  }
  const aId = unsigned(String(state.buyPortfolioId), 'buyPortfolioId');
  const bId = unsigned(String(state.sellPortfolioId), 'sellPortfolioId');
  const aEpoch = unsigned(String(state.buyPositionEpoch), 'buyPositionEpoch',
    (1n << 64n) - 1n, true);
  const bEpoch = unsigned(String(state.sellPositionEpoch), 'sellPositionEpoch',
    (1n << 64n) - 1n, true);
  const marketId = unsigned(String(match.marketId), 'marketId');
  const sizeQ = unsigned(String(match.sizeQ), 'sizeQ', (1n << 127n) - 1n);
  const priceE6 = unsigned(String(match.priceE6), 'priceE6');
  const feeBps = unsigned(String(state.feeBps ?? 0), 'feeBps', 10000n, true);
  const backingFeeCapBps = unsigned(String(state.backingFeeCapBps ?? 0),
    'backingFeeCapBps', 10000n, true);
  if (!Number.isInteger(match.assetIndex) || match.assetIndex < 0 ||
      match.assetIndex > 65535) throw new Error('Invalid asset index');
  for (const key of [match.market, match.programId, match.buy.owner,
    match.buy.portfolio, match.sell.owner, match.sell.portfolio]) {
    validateAddress(key, 'instruction account');
  }
  const data = Buffer.alloc(77);
  data[0] = 6; // TradeNoCpi
  data.writeBigUInt64LE(aId, 1);
  data.writeBigUInt64LE(aEpoch, 9);
  data.writeBigUInt64LE(bId, 17);
  data.writeBigUInt64LE(bEpoch, 25);
  data.writeUInt16LE(match.assetIndex, 33);
  data.writeBigUInt64LE(marketId, 35);
  writeU128(data, 43, sizeQ);
  data.writeBigUInt64LE(priceE6, 59);
  data.writeBigUInt64LE(feeBps, 67);
  data.writeUInt16LE(Number(backingFeeCapBps), 75);
  return {
    programId: match.programId,
    data,
    keys: [
      {pubkey: match.buy.owner, isSigner: true, isWritable: true},
      {pubkey: match.sell.owner, isSigner: true, isWritable: true},
      {pubkey: match.market, isSigner: false, isWritable: true},
      {pubkey: match.buy.portfolio, isSigner: false, isWritable: true},
      {pubkey: match.sell.portfolio, isSigner: false, isWritable: true}
    ]
  };
}

module.exports = { prepareNoCpiInstruction };
