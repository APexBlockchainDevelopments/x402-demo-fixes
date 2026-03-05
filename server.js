/**
 * x402 Demo Server
 *
 * Run with: node server.js
 *
 * Endpoints:
 *   GET /api/free            — no payment required
 *   GET /api/weather         — $0.001 USDC
 *   GET /api/stock/:ticker   — $0.005 USDC
 *   GET /api/stats           — no payment required
 */

const express = require('express');
const { ethers } = require('ethers');

const app  = express();
app.use(express.json());

// ─── Config ──────────────────────────────────────────────────────────────────

const PORT           = 3402;
const USDC_CONTRACT  = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

// Merchant wallet — receives payments
const MERCHANT_WALLET = new ethers.Wallet(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
);

// In-memory ledger (simulates on-chain settlement)
const settledPayments = new Set();
let   totalEarned     = 0;

// ─── Logging ─────────────────────────────────────────────────────────────────

const RESET   = '\x1b[0m';
const MAGENTA = '\x1b[35m';

function log(msg) {
  console.log(`${MAGENTA}[SERVER]${RESET} ${msg}`);
}

// ─── EIP-712 Verification ────────────────────────────────────────────────────

async function verifyEIP712(auth, expectedAmountUSDC) {
  const { from, to, value, validAfter, validBefore, nonce, signature } = auth;

  // Check amount
  const paid = Number(value) / 1_000_000; // USDC has 6 decimals
  if (paid < expectedAmountUSDC)
    return { ok: false, reason: `Underpayment: $${paid} < $${expectedAmountUSDC}` };

  // Check time window
  const now = Math.floor(Date.now() / 1000);
  if (now < Number(validAfter))  return { ok: false, reason: 'Payment not yet valid' };
  if (now > Number(validBefore)) return { ok: false, reason: 'Payment expired' };

  // Recover signer from EIP-712 signature
  const domain = {
    name:              'USD Coin',
    version:           '2',
    chainId:           8453, // Base mainnet
    verifyingContract: USDC_CONTRACT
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
    from,
    to,
    value:       BigInt(value),
    validAfter:  BigInt(validAfter),
    validBefore: BigInt(validBefore),
    nonce
  };

  const recovered = ethers.verifyTypedData(domain, types, message, signature);

  if (recovered.toLowerCase() !== from.toLowerCase())
    return { ok: false, reason: `Signature mismatch: signed by ${recovered.slice(0, 12)}, claimed ${from.slice(0, 12)}` };

  return { ok: true };
}

// ─── Payment Middleware ───────────────────────────────────────────────────────

function paymentRequired(priceUSDC, description) {
  return async (req, res, next) => {
    const paymentHeader = req.headers['x-payment'];

    // No payment header → return 402 with requirements
    if (!paymentHeader) {
      log(`← 402  ${req.method} ${req.path}  (no payment)`);
      return res.status(402).json({
        x402Version: 1,
        error:       'Payment Required',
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

    // Decode and verify the payment header
    try {
      const payment   = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf8'));
      const auth      = payment.payload.authorization;
      const signature = payment.payload.signature;
      const isValid   = await verifyEIP712({ ...auth, signature }, priceUSDC);

      if (!isValid.ok) {
        log(`✗ Payment rejected: ${isValid.reason}`);
        return res.status(402).json({ error: isValid.reason });
      }

      // Replay attack prevention
      if (settledPayments.has(auth.nonce)) {
        log(`✗ Replay attack detected: nonce already used`);
        return res.status(402).json({ error: 'Replay attack: nonce already used' });
      }

      settledPayments.add(auth.nonce);
      totalEarned   += priceUSDC;
      req.payment    = { from: auth.from, amount: priceUSDC };

      log(`✓ Payment valid  $${priceUSDC} USDC from ${auth.from.slice(0, 12)}...`);
      next();

    } catch (e) {
      log(`✗ Malformed payment header: ${e.message}`);
      return res.status(402).json({ error: 'Malformed payment: ' + e.message });
    }
  };
}

// ─── Routes ───────────────────────────────────────────────────────────────────

app.get('/api/free', (req, res) => {
  log(`← 200  GET /api/free`);
  res.json({ message: 'Free endpoint — no payment needed', timestamp: new Date().toISOString() });
});

app.get('/api/weather', paymentRequired(0.001, 'Real-time SF weather'), (req, res) => {
  log(`← 200  GET /api/weather`);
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
  const bases  = { AAPL: 189, GOOGL: 175, MSFT: 420, TSLA: 248, COIN: 205 };
  const ticker = req.params.ticker.toUpperCase();
  const base   = bases[ticker] || 100;
  log(`← 200  GET /api/stock/${ticker}`);
  res.json({
    ticker,
    price:  '$' + (base + (Math.random() - 0.5) * 10).toFixed(2),
    change: ((Math.random() - 0.5) * 4).toFixed(2) + '%',
    cost:   '$0.005 USDC'
  });
});

app.get('/api/stats', (req, res) => {
  res.json({
    merchant:        MERCHANT_WALLET.address,
    totalEarned:     `$${totalEarned.toFixed(4)} USDC`,
    paymentsSettled: settledPayments.size
  });
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n${'═'.repeat(50)}`);
  console.log(`  x402 Server`);
  console.log(`${'═'.repeat(50)}`);
  console.log(`  Listening on  http://localhost:${PORT}`);
  console.log(`  Merchant:     ${MERCHANT_WALLET.address.slice(0, 20)}...`);
  console.log(`  Endpoints:`);
  console.log(`    GET /api/free            free`);
  console.log(`    GET /api/weather         $0.001 USDC`);
  console.log(`    GET /api/stock/:ticker   $0.005 USDC`);
  console.log(`    GET /api/stats           free`);
  console.log(`${'═'.repeat(50)}\n`);
});