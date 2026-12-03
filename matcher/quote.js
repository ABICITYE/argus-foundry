'use strict';

const { unsigned } = require('./types');

function quoteFill(buy, sell, { makerSide = 'sell' } = {}) {
  if (makerSide !== 'buy' && makerSide !== 'sell') {
    throw new Error('makerSide must be buy or sell');
  }
  const bid = unsigned(buy.limitPriceE6, 'bid');
  const ask = unsigned(sell.limitPriceE6, 'ask');
  if (bid < ask) throw new Error('Quotes do not cross');
  const buyQ = unsigned(buy.sizeQ, 'buy size', (1n << 127n) - 1n);
  const sellQ = unsigned(sell.sizeQ, 'sell size', (1n << 127n) - 1n);
  return {
    priceE6: (makerSide === 'sell' ? ask : bid).toString(),
    sizeQ: (buyQ < sellQ ? buyQ : sellQ).toString()
  };
}

module.exports = { quoteFill };
