import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server.js';

const origin = 'https://nexus-multi-asset-invest.onrender.com';
let server;
let baseUrl;

async function startServer() {
  const app = createApp({
    supabaseUrl: 'https://project.supabase.co',
    anonKey: 'publishable-key',
    allowedOrigins: new Set([origin]),
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/auth/v1/user')) {
        const admin = init.headers.Authorization === 'Bearer admin-token';
        return new Response(JSON.stringify({ id: admin ? 'admin-id' : 'user-id', app_metadata: { role: admin ? 'admin' : 'user' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('/rest/v1/rpc/review_deposit_proof')) {
        return new Response(JSON.stringify({ id: 'proof-id', status: 'APPROVED' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('/rest/v1/trade_controls')) {
        return new Response('[{"id":1,"trading_enabled":true,"max_trade_amount_usdt":100000}]', {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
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

test('admin endpoints reject non-admin sessions', async () => {
  const response = await fetch(`${baseUrl}/api/admin/session`, {
    headers: { Authorization: 'Bearer user-token' }
  });
  assert.equal(response.status, 403);
});

test('admin can review deposits', async () => {
  const response = await fetch(`${baseUrl}/api/admin/deposits/proof-id`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'APPROVED' })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 'proof-id', status: 'APPROVED' });
});

test('admin actions validate required fields', async () => {
  const response = await fetch(`${baseUrl}/api/admin/withdrawals/withdrawal-id`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'COMPLETED' })
  });
  assert.equal(response.status, 400);
});
