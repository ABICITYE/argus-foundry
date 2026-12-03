'use strict';

const {Connection, PublicKey} = require('@solana/web3.js');
const config = require('../h100-market-v16.json');
const traders = require('../h100-portfolios-v16.json');

const ORACLE_PROGRAM = new PublicKey(
  'DxkS6s8Rpzcx3incewVU5mUy6FJsnyVuNyRiSz89R4hK'
);

async function main() {
  const rpc = new Connection(
    process.env.SOLANA_RPC_URL ||
      'https://api.devnet.solana.com',
    'confirmed'
  );

  const market = new PublicKey(config.market);
  const program = new PublicKey(config.programId);
  const [oracle] = PublicKey.findProgramAddressSync(
    [Buffer.from('h100_cri')], ORACLE_PROGRAM
  );

  const accounts = await rpc.getMultipleAccountsInfo([
    market,
    new PublicKey(traders.portfolios.long.portfolio),
    new PublicKey(traders.portfolios.short.portfolio),
    oracle
  ]);

  if (accounts.some(a => !a)) {
    throw new Error('Required Devnet account missing');
  }

  if (!accounts[0].owner.equals(program) ||
      accounts[0].data.length !== 3083) {
    throw new Error('Unexpected market account');
  }

  console.log('=== ARGUS RFQ DEVNET PREFLIGHT ===');
  console.log('Slot:', await rpc.getSlot('confirmed'));
  console.log('Market:', config.market);
  console.log('Program:', config.programId);

  for (const [i, side] of ['long', 'short'].entries()) {
    const account = accounts[i + 1];
    const d = account.data;

    if (!account.owner.equals(program) ||
        d.length !== 9563 ||
        d.readBigUInt64LE(0) !== 0x5045524356313600n ||
        d.readUInt16LE(8) !== 16 ||
        d[10] !== 2) {
      throw new Error('Invalid ' + side + ' portfolio');
    }

    const owner = new PublicKey(
      d.subarray(116, 148)
    ).toBase58();

    if (owner !== traders.portfolios[side].owner) {
      throw new Error(side + ' owner mismatch');
    }

    const capital =
      d.readBigUInt64LE(148) |
      (d.readBigUInt64LE(156) << 64n);

    const control = d.readBigUInt64LE(9531);
    const epoch = (control >> 1n) & ((1n << 49n) - 1n);

    console.log('\n' + side.toUpperCase());
    console.log('Owner:', owner);
    console.log('Portfolio ID:',
      d.readBigUInt64LE(9539).toString());
    console.log('Sequence:',
      d.readBigUInt64LE(9547).toString());
    console.log('Position epoch:', epoch.toString());
    console.log('Matcher enabled:', (control & 1n) === 1n);
    console.log('Capital (raw units):', capital.toString());
  }

  const o = accounts[3];
  if (!o.owner.equals(ORACLE_PROGRAM) ||
      o.data.length !== 69) {
    throw new Error('Invalid H100 Oracle');
  }

  const age = BigInt(Math.floor(Date.now() / 1000)) -
    o.data.readBigInt64LE(60);

  const healthy =
    o.data[68] === 1 &&
    o.data.readInt32LE(48) === -6 &&
    age >= -60n &&
    age <= 1800n;

  console.log('\nH100 ORACLE');
  console.log('Price E6:',
    o.data.readBigUInt64LE(40).toString());
  console.log('Age (seconds):', age.toString());
  console.log('Fresh for Devnet policy:', healthy);

  console.log('\nREAD-ONLY PREFLIGHT COMPLETE');
  console.log('No transaction submitted.');
}

main().catch(e => {
  console.error('PREFLIGHT ERROR:', e.message);
  process.exitCode = 1;
});
