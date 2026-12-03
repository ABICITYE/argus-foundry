# Argus Foundry — RFQ Matcher (research prototype)

This module evaluates **signed, single-use, maker/taker RFQs** for the deployed Percolator v16 H100 market. It does not place orders, broadcast transactions, custody collateral, or grant delegated spending authority.

## Run

```bash
node --test tests/matcher.test.js
```

Requires Node.js 18+ and **no npm dependencies** for the matcher tests.

## Signed order schema

`domain`, `chain`, `programId`, `market`, `assetIndex`, `marketId`, `owner`, `portfolio`, `side`, `limitPriceE6`, `sizeQ`, `nonce`, `expirySlot`.

Numeric magnitudes except `assetIndex` are canonical decimal **strings** (no floating-point rounding). Sign `matcher/types.js:signingMessage(order)` with a Solana wallet's Ed25519 **message-signing** method, and include the Base64 signature in `{order,signature}`. The domain is `ARGUS_RFQ_V1`, chain is `solana-devnet`.

## Security limitations before any live users

- **TradeNoCpi requires both portfolio owners to sign the actual Solana transaction.** Signed RFQ messages alone do **not** authorize onchain fills. The adapter only produces a 77-byte instruction and signer/account plan; it never broadcasts.
- `usedNonces` is deliberately injected as a `Set` for offline testing. Production requires a transactional, persistent order ledger with reservations, consumed nonces, cancellation, partial-fill handling, and restart/reorg recovery. Do **not** use an in-memory Set as production replay prevention.
- `referencePriceE6` and `currentSlot` are inputs supplied by the caller. Production must independently verify the onchain market, fresh authenticated mark, oracle provenance, and onchain portfolio ownership, IDs, position epochs and balances.
- The price-band check limits the **RFQ quote**, not the complete risk-engine state. The matcher must also check slippage, notional and exposure, margin, current effective mark, stale accrual, inventory, and circuit breakers.
- The v16 `TradeNoCpi` engine under AuthMark may use its **effective mark** for accounting; `exec_price` is not automatically an independent economic PnL fill price. Verify the deployed program's accounting before promising limit-price PnL behavior.
- Do not use real assets. The deployed Percolator source is experimental and explicitly unaudited.

## Implementation status

- ✅ Canonical message and Ed25519 signature validation
- ✅ Market and expiry constraints, nonce lookup, bid/ask crossing, partial-sized RFQ, reference-band check
- ✅ Percolator v16 `TradeNoCpi` instruction encoding without broadcasting
- ❌ Server/API, durable state, wallet-coordinated onchain execution, CPI matcher, verified Devnet matched fill

Read upstream Percolator v16's matcher model before building `TradeCpi`: https://github.com/aeyakovenko/percolator-prog
