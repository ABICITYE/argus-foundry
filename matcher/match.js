'use strict';

const { verifySignedOrder } = require('./validate');
const { quoteFill } = require('./quote');
const { nonceKey, unsigned } = require('./types');

function matchSignedOrders(buyEnvelope, sellEnvelope, opts) {
  if (!opts || opts.currentSlot === undefined ||
      opts.referencePriceE6 === undefined || !opts.usedNonces) {
    throw new Error('currentSlot, verified referencePriceE6, and nonce ledger required');
  }
  if (!(opts.usedNonces instanceof Set)) throw new Error('usedNonces must be a Set');
  const buy = verifySignedOrder(buyEnvelope, opts);
  const sell = verifySignedOrder(sellEnvelope, opts);
  if (buy.side !== 'buy' || sell.side !== 'sell') {
    throw new Error('Expected a buy and a sell order');
  }
  for (const key of ['chain', 'programId', 'market', 'assetIndex', 'marketId']) {
    if (buy[key] !== sell[key]) throw new Error('Order market mismatch: ' + key);
  }
  if (buy.owner === sell.owner || buy.portfolio === sell.portfolio) {
    throw new Error('Self-matching or duplicate portfolio not allowed');
  }
  const buyNonce = nonceKey(buy);
  const sellNonce = nonceKey(sell);
  if (opts.usedNonces.has(buyNonce) || opts.usedNonces.has(sellNonce)) {
    throw new Error('RFQ nonce already consumed');
  }

  const fill = quoteFill(buy, sell, opts);
  const ref = unsigned(String(opts.referencePriceE6), 'referencePriceE6');
  const price = BigInt(fill.priceE6);
  const maxBps = unsigned(String(opts.maxDeviationBps ?? 500),
    'maxDeviationBps', 10000n, true);
  const distance = price >= ref ? price - ref : ref - price;
  if (distance * 10000n > ref * maxBps) {
    throw new Error('Matched price outside reference band');
  }
  return Object.freeze({
    route: 'TradeNoCpi',
    market: buy.market,
    programId: buy.programId,
    assetIndex: buy.assetIndex,
    marketId: buy.marketId,
    priceE6: fill.priceE6,
    sizeQ: fill.sizeQ,
    buy: Object.freeze({owner: buy.owner, portfolio: buy.portfolio, nonce: buy.nonce}),
    sell: Object.freeze({owner: sell.owner, portfolio: sell.portfolio, nonce: sell.nonce}),
    noncesToConsumeAfterConfirmation: Object.freeze([buyNonce, sellNonce]),
    requiredTransactionSigners: Object.freeze([buy.owner, sell.owner])
  });
}

module.exports = { matchSignedOrders };
