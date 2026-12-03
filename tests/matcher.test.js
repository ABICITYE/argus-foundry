'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { DOMAIN, signingMessage, nonceKey } = require('../matcher/types');
const { verifySignedOrder } = require('../matcher/validate');
const { matchSignedOrders } = require('../matcher/match');
const { prepareNoCpiInstruction } = require('../execution/percolator_adapter');

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function encode58(bytes) {
  let n = BigInt('0x' + bytes.toString('hex'));
  let s = '';
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = '1' + s;
  }
  return s;
}
function wallet() {
  const kp = crypto.generateKeyPairSync('ed25519');
  const raw = kp.publicKey.export({type:'spki', format:'der'}).subarray(-32);
  return { owner: encode58(raw), privateKey: kp.privateKey };
}
const a = wallet();
const b = wallet();
const market = encode58(crypto.randomBytes(32));
const programId = encode58(crypto.randomBytes(32));
const aPortfolio = encode58(crypto.randomBytes(32));
const bPortfolio = encode58(crypto.randomBytes(32));
function order(actor, side, price, qty, nonce, portfolio, overrides = {}) {
  return {
    domain: DOMAIN, chain: 'solana-devnet', programId, market,
    assetIndex: 0, marketId: '1', owner: actor.owner, portfolio, side,
    limitPriceE6: String(price), sizeQ: String(qty), nonce: String(nonce),
    expirySlot: '1000', ...overrides
  };
}
function signed(actor, o) {
  return {order: o,
    signature: crypto.sign(null, signingMessage(o), actor.privateKey).toString('base64')};
}
function pair(buyChanges = {}, sellChanges = {}) {
  return [
    signed(a, order(a, 'buy', 3480000, 100, 1, aPortfolio, buyChanges)),
    signed(b, order(b, 'sell', 3470000, 80, 2, bPortfolio, sellChanges))
  ];
}
function match(buy, sell, override = {}) {
  return matchSignedOrders(buy, sell, {
    currentSlot: '999', referencePriceE6: '3460000',
    maxDeviationBps: 500, usedNonces: new Set(), ...override
  });
}

test('valid signed quotes cross, maker ask determines price and partial size', () => {
  const [buy,sell] = pair();
  const m = match(buy,sell);
  assert.equal(m.priceE6, '3470000');
  assert.equal(m.sizeQ, '80');
  assert.equal(m.requiredTransactionSigners.length, 2);
});
test('noncrossing orders fail closed', () => {
  const [buy,sell] = pair({limitPriceE6:'3460000'});
  assert.throws(()=>match(buy,sell), /do not cross/);
});
test('unsigned field mutation invalidates the signature', () => {
  const [buy,sell] = pair();
  buy.order.sizeQ = '10000';
  assert.throws(()=>match(buy,sell), /Invalid RFQ signature/);
});
test('expired order rejected', () => {
  const [buy,sell] = pair();
  assert.throws(()=>match(buy,sell,{currentSlot: '1001'}), /expired/);
});
test('cross-market match rejected', () => {
  const [buy,sell] = pair({}, {market:encode58(crypto.randomBytes(32))});
  assert.throws(()=>match(buy,sell), /Order market mismatch/);
});
test('quotes outside reference price band rejected', () => {
  const [buy,sell] = pair({limitPriceE6:'5000000'}, {limitPriceE6:'4990000'});
  assert.throws(()=>match(buy,sell), /outside reference band/);
});
test('consumed nonce rejected', () => {
  const [buy,sell] = pair();
  const ledger = new Set([nonceKey(buy.order)]);
  assert.throws(()=>match(buy,sell,{usedNonces:ledger}), /nonce already consumed/);
});
test('invalid signature or wrong signer is rejected', () => {
  const [buy,sell] = pair();
  buy.signature = sell.signature;
  assert.throws(()=>verifySignedOrder(buy,{currentSlot:'999'}), /Invalid RFQ signature/);
});
test('reject unexpected order fields', () => {
  const [buy] = pair();
  buy.order.adminOverride = true;
  assert.throws(()=>match(buy,pair()[1]), /Unexpected\/missing/);
});
test('77-byte TradeNoCpi adapter preserves signed size and account binding', () => {
  const [buy,sell] = pair();
  const m = match(buy,sell);
  const ix = prepareNoCpiInstruction(m, {
    buyPortfolioId:'1', sellPortfolioId:'2',
    buyPositionEpoch:'3', sellPositionEpoch:'4', feeBps:'0'
  });
  assert.equal(ix.data.length,77);
  assert.equal(ix.data[0],6);
  assert.equal(ix.data.readBigUInt64LE(9),3n);
  assert.equal(ix.data.readBigUInt64LE(25),4n);
  assert.equal(ix.data.readBigUInt64LE(43),80n);
  assert.equal(ix.data.readBigUInt64LE(59),3470000n);
  assert.deepEqual(ix.keys.slice(0,2).map(k=>k.isSigner),[true,true]);
});
