/**
 * x402 Full Demo — Server + Client in one process
 * Implements the real x402 protocol with actual EIP-712 signing
 */

const express = require('express');
const { ethers } = require('ethers');

// ═══════════════════════════════════════════════════════════
//  SERVER SIDE
// ═══════════════════════════════════════════════════════════

const app = express();
app.use(express.json());

const MERCHANT_WALLET  = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const USDC_CONTRACT    = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

const settledPayments  = new Set();
let   serverEarned     = 0;

function paymentRequired(priceUSDC, description) {
  return async (req, res, next) => {
    const paymentHeader = req.headers['x-payment'];

    if (!paymentHeader) {
      log('SERVER', `← 402  ${req.method} ${req.path} (no payment header)`);
      return res.status(402).json({
        x402Version: 1,
        error: 'Payment Required',
        accepts: [{
          scheme:            'exact',
          network:           'base-mainnet',
          maxAmountRequired: String(Math.round(priceUSDC * 1_000_000)),
          resource:          `http://localhost:${PORT}${req.path}`,
          description,
          mimeType:          'application/json',
          payTo:             MERCHANT_WALLET.address,
          maxTimeoutSeconds: 60,
          asset:             USDC_CONTRACT,
          extra: { name: 'USD Coin', version: '2' }
        }]
      });
    }

    try {
      const payment   = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf8'));
      const auth      = payment.payload.authorization;
      const signature = payment.payload.signature;
      const isValid   = await verifyEIP712({ ...auth, signature }, priceUSDC);

      if (!isValid.ok) {
        log('SERVER', `✗ Payment rejected: ${isValid.reason}`);
        return res.status(402).json({ error: isValid.reason });
      }

      if (settledPayments.has(auth.nonce)) {
        return res.status(402).json({ error: 'Replay attack: nonce already used' });
      }

      settledPayments.add(auth.nonce);
      serverEarned += priceUSDC;
      req.payment   = { from: auth.from, amount: priceUSDC };

      log('SERVER', `✓ Payment valid  $${priceUSDC} USDC from ${auth.from.slice(0,12)}...`);
      next();
    } catch (e) {
      return res.status(402).json({ error: 'Malformed payment: ' + e.message });
    }
  };
}

async function verifyEIP712(auth, expectedAmount) {
  const { from, to, value, validAfter, validBefore, nonce, signature } = auth;

  const paid = Number(value) / 1_000_000;
  if (paid < expectedAmount)
    return { ok: false, reason: `Underpayment: $${paid} < $${expectedAmount}` };

  const now = Math.floor(Date.now() / 1000);
  if (now < Number(validAfter))  return { ok: false, reason: 'Payment not yet valid' };
  if (now > Number(validBefore)) return { ok: false, reason: 'Payment expired' };

  const domain = { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC_CONTRACT };
  const types  = {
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
    from, to,
    value:       BigInt(value),
    validAfter:  BigInt(validAfter),
    validBefore: BigInt(validBefore),
    nonce
  };

  const recovered = ethers.verifyTypedData(domain, types, message, signature);
  if (recovered.toLowerCase() !== from.toLowerCase())
    return { ok: false, reason: `Sig mismatch: signed by ${recovered.slice(0,12)}, claimed ${from.slice(0,12)}` };

  return { ok: true };
}

app.get('/api/free', (req, res) => {
  log('SERVER', `← 200  GET /api/free`);
  res.json({ message: 'Free endpoint — no payment needed', timestamp: new Date().toISOString() });
});

app.get('/api/weather', paymentRequired(0.001, 'Real-time SF weather'), (req, res) => {
  res.json({
    city:      'San Francisco',
    temp:      Math.floor(64 + Math.random() * 12) + '°F',
    condition: ['Sunny', 'Partly Cloudy', 'Foggy'][Math.floor(Math.random() * 3)],
    humidity:  Math.floor(60 + Math.random() * 25) + '%',
    wind:      Math.floor(8 + Math.random() * 15) + ' mph',
    cost:      '$0.001 USDC'
  });
});

app.get('/api/stock/:ticker', paymentRequired(0.005, 'Stock quote'), (req, res) => {
  const bases = { AAPL: 189, GOOGL: 175, MSFT: 420, TSLA: 248, COIN: 205 };
  const t     = req.params.ticker.toUpperCase();
  const base  = bases[t] || 100;
  res.json({
    ticker: t,
    price:  '$' + (base + (Math.random() - 0.5) * 10).toFixed(2),
    change: ((Math.random() - 0.5) * 4).toFixed(2) + '%',
    cost:   '$0.005 USDC'
  });
});

app.get('/api/stats', (req, res) => {
  res.json({
    merchant:       MERCHANT_WALLET.address,
    totalEarned:    `$${serverEarned.toFixed(4)} USDC`,
    paymentsSettled: settledPayments.size
  });
});

// ═══════════════════════════════════════════════════════════
//  CLIENT SIDE
// ═══════════════════════════════════════════════════════════

const CLIENT_WALLET = new ethers.Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
let   clientBalance = 10.0000;
let   clientSpent   = 0;
let   reqCount      = 0;

async function fetch402(url) {
  reqCount++;
  log('CLIENT', `→ GET  ${url.replace('http://localhost:3402', '')}`);

  // Step 1: Initial request (no payment)
  let res  = await fetch(url);
  let body = await res.json();

  if (res.status !== 402) {
    log('CLIENT', `← ${res.status}  (free)`);
    return body;
  }

  // Step 2: Parse 402 requirements
  const req402 = body.accepts[0];
  const amount = Number(req402.maxAmountRequired) / 1_000_000;
  log('CLIENT', `← 402  need $${amount.toFixed(4)} USDC on ${req402.network}`);

  if (clientBalance < amount)
    throw new Error(`Insufficient USDC balance ($${clientBalance.toFixed(4)})`);

  // Step 3: Sign EIP-712 transferWithAuthorization
  const now    = Math.floor(Date.now() / 1000);
  const nonce  = ethers.hexlify(ethers.randomBytes(32));
  const domain = { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: req402.asset };
  const types  = {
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
  log('CLIENT', `   Signed EIP-712: ${signature.slice(0, 22)}...`);

  // Step 4: Encode as X-PAYMENT header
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

  // Step 5: Retry with payment
  log('CLIENT', `   Retrying with X-PAYMENT header...`);
  res  = await fetch(url, { headers: { 'X-Payment': paymentHeader } });
  body = await res.json();

  if (res.status === 200) {
    clientBalance = parseFloat((clientBalance - amount).toFixed(4));
    clientSpent   = parseFloat((clientSpent + amount).toFixed(4));
    log('CLIENT', `← 200  ✓  cost=$${amount.toFixed(4)}  balance=$${clientBalance.toFixed(4)}`);
    return body;
  }

  throw new Error(`Payment failed: ${body.error}`);
}

// ═══════════════════════════════════════════════════════════
//  LOGGING
// ═══════════════════════════════════════════════════════════

const RESET  = '\x1b[0m';
const colors = { SERVER: '\x1b[35m', CLIENT: '\x1b[36m', DEMO: '\x1b[33m', DIV: '\x1b[90m' };

function log(who, msg) {
  const c = colors[who] || RESET;
  console.log(`${c}[${who}]${RESET} ${msg}`);
}

function divider(title) {
  console.log(`\n${colors.DIV}${'─'.repeat(55)}${RESET}`);
  if (title) console.log(`${colors.DEMO}[DEMO]${RESET} ${title}`);
}

// ═══════════════════════════════════════════════════════════
//  RUN
// ═══════════════════════════════════════════════════════════

const PORT = 3402;

async function runDemo() {
  console.log(`\n${'═'.repeat(55)}`);
  console.log(`  x402 Protocol — Live End-to-End Demo`);
  console.log(`${'═'.repeat(55)}`);
  console.log(`  Server (merchant): ${MERCHANT_WALLET.address.slice(0,20)}...`);
  console.log(`  Client (payer):    ${CLIENT_WALLET.address.slice(0,20)}...`);
  console.log(`  Client balance:    $${clientBalance.toFixed(4)} USDC (simulated)`);
  console.log(`${'═'.repeat(55)}\n`);

  const BASE = `http://localhost:${PORT}`;

  // ── Scenario 1: Free endpoint ──────────────────────────
  divider('Scenario 1 — Free endpoint (no payment)');
  const free = await fetch402(`${BASE}/api/free`);
  log('DEMO', `Got: ${free.message}`);

  // ── Scenario 2: Weather ($0.001) ───────────────────────
  divider('Scenario 2 — Weather API  ($0.001 USDC)');
  const weather = await fetch402(`${BASE}/api/weather`);
  log('DEMO', `Got: ${weather.temp} ${weather.condition} in ${weather.city}`);

  // ── Scenario 3: Stock ($0.005) ─────────────────────────
  divider('Scenario 3 — Stock quote for COIN  ($0.005 USDC)');
  const stock = await fetch402(`${BASE}/api/stock/COIN`);
  log('DEMO', `Got: ${stock.ticker} @ ${stock.price}  (${stock.change})`);

  // ── Scenario 4: AI agent loop ─────────────────────────
  divider('Scenario 4 — AI agent: 5 rapid paid requests');
  for (let i = 1; i <= 5; i++) {
    const r = await fetch402(`${BASE}/api/weather`);
    log('DEMO', `  #${i} ${r.temp}  ${r.condition}`);
  }

  // ── Scenario 5: Server stats ──────────────────────────
  divider('Scenario 5 — Merchant earnings');
  const stats = await fetch402(`${BASE}/api/stats`);
  log('DEMO', `Server earned: ${stats.totalEarned}  (${stats.paymentsSettled} payments)`);

  // ── Summary ────────────────────────────────────────────
  divider();
  console.log(`${'═'.repeat(55)}`);
  console.log(`  SUMMARY`);
  console.log(`${'═'.repeat(55)}`);
  console.log(`  Client requests:   ${reqCount}`);
  console.log(`  Client spent:      $${clientSpent.toFixed(4)} USDC`);
  console.log(`  Client balance:    $${clientBalance.toFixed(4)} USDC`);
  console.log(`  Merchant earned:   $${serverEarned.toFixed(4)} USDC`);
  console.log(`${'═'.repeat(55)}\n`);
  process.exit(0);
}

// Start server then run demo
const server = app.listen(PORT, () => {
  runDemo().catch(e => { console.error(e); process.exit(1); });
});
