const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  Connection,
  PublicKey,
  Keypair,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction
} = require("@solana/web3.js");

const config = require("../h100-market-v16.json");
const connection = new Connection(
  "https://api.devnet.solana.com",
  "confirmed"
);

const program = new PublicKey(config.programId);
const market = new PublicKey(config.market);
const directory = ".h100-v16-local";
const SPACE = 9563;

function loadKey(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file)))
  );
}

function persistentKey(name) {
  const file = path.join(directory, name + ".json");

  if (fs.existsSync(file)) return loadKey(file);

  const key = Keypair.generate();

  fs.writeFileSync(
    file,
    JSON.stringify(Array.from(key.secretKey)),
    { mode: 0o600, flag: "wx" }
  );

  return key;
}

async function main() {
  fs.mkdirSync(directory, {
    recursive: true,
    mode: 0o700
  });

  const payer = loadKey(
    process.env.SOLANA_KEYPAIR ||
    path.join(os.homedir(), ".config/solana/id.json")
  );

  const marketInfo = await connection.getAccountInfo(market);

  if (!marketInfo ||
      !marketInfo.owner.equals(program) ||
      marketInfo.data.length !== 3083) {
    throw new Error("Market verification failed");
  }

  const rent = await connection
    .getMinimumBalanceForRentExemption(SPACE);

  const balance = await connection
    .getBalance(payer.publicKey);

  console.log("Portfolio rent:", rent);
  console.log("Wallet balance:", balance);

  const tx = new Transaction();
  const signers = [payer];
  const portfolios = {};

  for (const side of ["long", "short"]) {
    const owner = persistentKey(side + "-owner");
    const portfolio = persistentKey(side + "-portfolio");

    portfolios[side] = {
      owner: owner.publicKey.toBase58(),
      portfolio: portfolio.publicKey.toBase58()
    };

    const existing = await connection
      .getAccountInfo(portfolio.publicKey);

    if (existing) {
      throw new Error(
        side + " portfolio already exists. Refusing duplicate initialization."
      );
    }

    const ownerBalance = await connection
      .getBalance(owner.publicKey);

    if (ownerBalance < 1000000) {
      tx.add(SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: owner.publicKey,
        lamports: 1000000 - ownerBalance
      }));
    }

    tx.add(SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: portfolio.publicKey,
      lamports: rent,
      space: SPACE,
      programId: program
    }));

    tx.add(new TransactionInstruction({
      programId: program,
      keys: [
        {
          pubkey: owner.publicKey,
          isSigner: true,
          isWritable: true
        },
        {
          pubkey: market,
          isSigner: false,
          isWritable: true
        },
        {
          pubkey: portfolio.publicKey,
          isSigner: false,
          isWritable: true
        }
      ],
      data: Buffer.from([1])
    }));

    signers.push(owner, portfolio);
  }

  if (balance < 2 * rent + 12000000) {
    throw new Error("Insufficient devnet SOL");
  }

  const latest = await connection
    .getLatestBlockhash("confirmed");

  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = latest.blockhash;
  tx.sign(...signers);

  const raw = tx.serialize();

  const simulation = await connection.simulateTransaction(
    VersionedTransaction.deserialize(raw),
    {
      sigVerify: true,
      commitment: "confirmed"
    }
  );

  console.log(JSON.stringify(portfolios, null, 2));
  console.log("Simulation error:", simulation.value.err);
  console.log("Compute units:", simulation.value.unitsConsumed);
  console.log((simulation.value.logs || []).join("\n"));

  if (simulation.value.err) {
    throw new Error("Simulation failed. Nothing broadcast.");
  }

  console.log("SIMULATION PASSED");

  if (process.env.EXECUTE_PORTFOLIOS !== "YES") {
    console.log("DRY RUN ONLY");
    return;
  }

  const signature = await connection.sendRawTransaction(
    raw,
    {
      skipPreflight: false,
      preflightCommitment: "confirmed"
    }
  );

  console.log("Signature:", signature);

  const confirmation = await connection.confirmTransaction(
    { signature, ...latest },
    "confirmed"
  );

  if (confirmation.value.err) {
    throw new Error(JSON.stringify(confirmation.value.err));
  }

  for (const entry of Object.values(portfolios)) {
    const account = await connection.getAccountInfo(
      new PublicKey(entry.portfolio)
    );

    if (!account ||
        !account.owner.equals(program) ||
        account.data.length !== SPACE) {
      throw new Error("Portfolio verification failed");
    }
  }

  fs.writeFileSync(
    "h100-portfolios-v16.json",
    JSON.stringify({
      cluster: "devnet",
      market: config.market,
      portfolios,
      signature
    }, null, 2) + "\n"
  );

  console.log("BOTH PORTFOLIOS VERIFIED");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
