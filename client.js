/**
 * x402 Demo Client
 *
 * Run with: node client.js
 * (Start server.js first in a separate terminal)
 *
 * Demonstrates the full x402 payment flow:
 *   1. Make a normal HTTP request
 *   2. Receive 402 with payment requirements
 *   3. Sign EIP-712 transferWithAuthorization
 *   4. Retry with X-PAYMENT header
 *   5. Receive 200 + data
 */

const { ethers } = require('ethers');

// ─── Config ──────────────────────────────────────────────────────────────────

const SERVER = 'http://localhost:3402';

// Client wallet — signs payments
const CLIENT_WALLET = new ethers.Wallet(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
);

// Simulated USDC balance (in production this would be an on-chain balance)
let clientBalance = 10.0000;
let clientSpent   = 0;
let reqCount      = 0;

// ─── Logging ─────────────────────────────────────────────────────────────────

const RESET  = '\x1b[0m';
const CYAN   = '\x1b[36m';
const YELLOW = '\x1b[33m';
const DIM    = '\x1b[90m';

function log(msg) {
  console.log(`${CYAN}[CLIENT]${RESET} ${msg}`);
}

function demo(msg) {
  console.log(`${YELLOW}[DEMO]${RESET}   ${msg}`);
}

function divider(title) {
  console.log(`\n${DIM}${'─'.repeat(50)}${RESET}`);
  if (title) demo(title);
}

// ─── x402 Fetch ───────────────────────────────────────────────────────────────

async function fetch402(url) {
  reqCount++;
  log(`→ GET  ${url.replace(SERVER, '')}`);

  // Step 1: Initial request (no payment header)
  let res  = await fetch(url);
  let body = await res.json();

  if (res.status !== 402) {
    log(`← ${res.status}  (free)`);
    return body;
  }

  // Step 2: Parse 402 payment requirements
  const req402 = body.accepts[0];
  const amount = Number(req402.maxAmountRequired) / 1_000_000; // USDC has 6 decimals
  log(`← 402  need $${amount.toFixed(4)} USDC on ${req402.network}`);

  if (clientBalance < amount)
    throw new Error(`Insufficient USDC: have $${clientBalance.toFixed(4)}, need $${amount.toFixed(4)}`);

  // Step 3: Sign EIP-712 transferWithAuthorization
  const now   = Math.floor(Date.now() / 1000);
  const nonce = ethers.hexlify(ethers.randomBytes(32));

  const domain = {
    name:              'USD Coin',
    version:           '2',
    chainId:           8453, // Base mainnet
    verifyingContract: req402.asset
  };

  const types = {
    TransferWithAuthorization: [
      { name: 'from',        type: 'address' },
      { name: 'to',          type: 'address' },
      { name: 'value',       type: 'uint256' },
      { name: 'validAfter',  type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce',       type: 'bytes32' }
    ]
  };

  const message = {
    from:        CLIENT_WALLET.address,
    to:          req402.payTo,
    value:       BigInt(req402.maxAmountRequired),
    validAfter:  BigInt(now - 10),
    validBefore: BigInt(now + req402.maxTimeoutSeconds),
    nonce
  };

  const signature = await CLIENT_WALLET.signTypedData(domain, types, message);
  log(`   Signed EIP-712: ${signature.slice(0, 22)}...`);

  // Step 4: Encode payment as base64 X-PAYMENT header
  const paymentHeader = Buffer.from(JSON.stringify({
    x402Version: 1,
    scheme:      'exact',
    network:     req402.network,
    payload: {
      signature,
      authorization: {
        from:        CLIENT_WALLET.address,
        to:          req402.payTo,
        value:       req402.maxAmountRequired,
        validAfter:  String(now - 10),
        validBefore: String(now + req402.maxTimeoutSeconds),
        nonce
      }
    }
  })).toString('base64');

  // Step 5: Retry with payment header
  log(`   Retrying with X-PAYMENT header...`);
  res  = await fetch(url, { headers: { 'X-Payment': paymentHeader } });
  body = await res.json();

  if (res.status === 200) {
    clientBalance = parseFloat((clientBalance - amount).toFixed(4));
    clientSpent   = parseFloat((clientSpent   + amount).toFixed(4));
    log(`← 200  ✓  cost=$${amount.toFixed(4)}  balance=$${clientBalance.toFixed(4)}`);
    return body;
  }

  throw new Error(`Payment failed: ${body.error}`);
}

// ─── Demo Scenarios ───────────────────────────────────────────────────────────

async function run() {
  console.log(`\n${'═'.repeat(50)}`);
  console.log(`  x402 Client`);
  console.log(`${'═'.repeat(50)}`);
  console.log(`  Wallet:   ${CLIENT_WALLET.address.slice(0, 20)}...`);
  console.log(`  Balance:  $${clientBalance.toFixed(4)} USDC (simulated)`);
  console.log(`  Server:   ${SERVER}`);
  console.log(`${'═'.repeat(50)}\n`);

  // Scenario 1: Free endpoint
  divider('Scenario 1 — Free endpoint (no payment)');
  const free = await fetch402(`${SERVER}/api/free`);
  demo(`Got: ${free.message}`);

  // Scenario 2: Weather ($0.001 USDC)
  divider('Scenario 2 — Weather API  ($0.001 USDC)');
  const weather = await fetch402(`${SERVER}/api/weather`);
  demo(`Got: ${weather.temp} ${weather.condition} in ${weather.city}`);

  // Scenario 3: Stock quote ($0.005 USDC)
  divider('Scenario 3 — Stock quote for COIN  ($0.005 USDC)');
  const stock = await fetch402(`${SERVER}/api/stock/COIN`);
  demo(`Got: ${stock.ticker} @ ${stock.price}  (${stock.change})`);

  // Scenario 4: AI agent making 5 rapid requests
  divider('Scenario 4 — AI agent: 5 rapid paid requests');
  for (let i = 1; i <= 5; i++) {
    const r = await fetch402(`${SERVER}/api/weather`);
    demo(`  #${i}  ${r.temp}  ${r.condition}`);
  }

  // Scenario 5: Check what the merchant earned
  divider('Scenario 5 — Merchant earnings');
  const stats = await fetch402(`${SERVER}/api/stats`);
  demo(`Server earned: ${stats.totalEarned}  (${stats.paymentsSettled} payments settled)`);

  // Summary
  divider();
  console.log(`${'═'.repeat(50)}`);
  console.log(`  SUMMARY`);
  console.log(`${'═'.repeat(50)}`);
  console.log(`  Requests made:  ${reqCount}`);
  console.log(`  Total spent:    $${clientSpent.toFixed(4)} USDC`);
  console.log(`  Balance left:   $${clientBalance.toFixed(4)} USDC`);
  console.log(`${'═'.repeat(50)}\n`);
}

run().catch(err => {
  console.error('\n[ERROR]', err.message);
  console.error('Is the server running? Start it with: node server.js\n');
  process.exit(1);
});