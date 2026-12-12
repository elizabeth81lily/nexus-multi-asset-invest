import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server.js';

const origin = 'https://nexus-multi-asset-invest.onrender.com';
let server;
let baseUrl;

async function startServer(options = {}) {
  const app = createApp({
    allowedOrigins: new Set([origin]),
    ...options
  });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  return { listener, url: `http://127.0.0.1:${listener.address().port}` };
}

before(async () => {
  const started = await startServer();
  server = started.listener;
  baseUrl = started.url;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

test('health endpoint reports whether the EIA key is configured', async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).providers.eia, 'not_configured');
});

test('quotes cover requested stocks, commodities, and crypto without fabricating prices', async () => {
  const response = await fetch(`${baseUrl}/api/market/quotes`);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.quotes.length, 14);
  assert.deepEqual(
    payload.quotes.filter(quote => quote.category === 'stocks').map(quote => quote.symbol),
    ['AAPL', 'MSFT', 'NVDA', 'TSLA', 'AMZN']
  );
  assert.deepEqual(
    payload.quotes.filter(quote => quote.category === 'crypto').map(quote => quote.symbol),
    ['BTC', 'ETH', 'SOL', 'BNB', 'XRP']
  );
  assert.ok(payload.quotes.every(quote => quote.status === 'unavailable' && quote.price === null));
});

test('category filter and invalid-category responses are explicit', async () => {
  const response = await fetch(`${baseUrl}/api/market/quotes?category=commodities`);
  const payload = await response.json();
  assert.equal(payload.quotes.length, 4);
  assert.ok(payload.quotes.every(quote => quote.category === 'commodities'));

  const invalid = await fetch(`${baseUrl}/api/market/quotes?category=forex`);
  assert.equal(invalid.status, 400);
});

test('successful EIA observations include provider, timestamp, currency, and delay status', async () => {
  let calls = 0;
  const started = await startServer({
    apiKey: 'test-key',
    fetchImpl: async url => {
      calls += 1;
      assert.equal(new URL(url).searchParams.get('api_key'), 'test-key');
      return {
        ok: true,
        json: async () => ({ response: { data: [{ period: '2026-06-01', value: '72.5' }] } })
      };
    }
  });
  try {
    const response = await fetch(`${started.url}/api/market/quotes?category=commodities`);
    const { quotes } = await response.json();
    const wti = quotes.find(quote => quote.symbol === 'WTI');
    assert.equal(wti.price, 72.5);
    assert.equal(wti.provider, 'U.S. Energy Information Administration (EIA)');
    assert.equal(wti.timestamp, '2026-06-01');
    assert.equal(wti.currency, 'USD');
    assert.equal(wti.delayed, true);
    assert.equal(quotes.find(quote => quote.symbol === 'GOLD').price, null);
    assert.equal(calls, 2);
  } finally {
    await new Promise(resolve => started.listener.close(resolve));
  }
});

test('provider failures and timeouts return unavailable quotes without throwing prices', async () => {
  const limited = await startServer({
    apiKey: 'test-key',
    fetchImpl: async () => ({ ok: false, status: 429 })
  });
  try {
    const { quotes } = await (await fetch(`${limited.url}/api/market/quotes?category=commodities`)).json();
    assert.equal(quotes.find(quote => quote.symbol === 'WTI').reason, 'provider_rate_limited');
    assert.equal(quotes.find(quote => quote.symbol === 'WTI').price, null);
  } finally {
    await new Promise(resolve => limited.listener.close(resolve));
  }

  const timedOut = await startServer({
    apiKey: 'test-key',
    fetchImpl: async () => {
      const error = new Error('timeout');
      error.name = 'AbortError';
      throw error;
    }
  });
  try {
    const { quotes } = await (await fetch(`${timedOut.url}/api/market/quotes?category=commodities`)).json();
    assert.equal(quotes.find(quote => quote.symbol === 'NATGAS').reason, 'provider_timeout');
    assert.equal(quotes.find(quote => quote.symbol === 'NATGAS').price, null);
  } finally {
    await new Promise(resolve => timedOut.listener.close(resolve));
  }
});

test('CORS allows the configured site and rejects unrelated origins', async () => {
  const allowed = await fetch(`${baseUrl}/health`, { headers: { Origin: origin } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), origin);

  const denied = await fetch(`${baseUrl}/health`, { headers: { Origin: 'https://example.invalid' } });
  assert.equal(denied.status, 403);
});
