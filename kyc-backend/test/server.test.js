import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createApp } from '../src/server.js';

const origin = 'https://nexus-multi-asset-invest.onrender.com';
const userId = 'c0a80101-0000-4000-8000-000000000001';
const adminId = 'c0a80101-0000-4000-8000-000000000002';
let server;
let baseUrl;
let queries;

function createDb() {
  const query = async (sql, params = []) => {
    queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    if (sql.includes('INSERT INTO user_profiles')) {
      return { rows: [{
        user_id: userId,
        email: 'user@example.com',
        full_name: 'Example User',
        kyc_status: 'not_submitted'
      }] };
    }
    if (sql.includes('SELECT kyc_status FROM user_profiles')) {
      return { rows: [{ kyc_status: 'not_submitted' }] };
    }
    if (sql.includes('SELECT s.id, s.user_id')) {
      return { rows: [{
        id: '550e8400-e29b-41d4-a716-446655440000',
        user_id: userId,
        email: 'user@example.com',
        full_name: 'Example User',
        document_type: 'passport',
        front_path: `${userId}/passport/front-550e8400-e29b-41d4-a716-446655440000.jpg`,
        back_path: null,
        selfie_path: `${userId}/passport/selfie-550e8400-e29b-41d4-a716-446655440000.jpg`,
        status: 'pending_approval',
        submitted_at: '2026-01-01T00:00:00.000Z'
      }] };
    }
    if (sql.includes('SELECT user_id, status FROM kyc_submissions')) {
      return { rows: [{ user_id: userId, status: 'pending_approval' }] };
    }
    return { rows: [] };
  };
  return {
    query,
    connect: async () => ({ query, release() {} })
  };
}

async function startServer() {
  const app = createApp({
    db: createDb(),
    allowedOrigins: new Set([origin]),
    verifyToken: async token => {
      if (token === 'user-token') return { id: userId, email: 'user@example.com', user_metadata: { full_name: 'Example User' } };
      if (token === 'admin-token') return { id: adminId, app_metadata: { role: 'admin' } };
      return null;
    },
    signStorageObject: async path => `https://storage.example/${encodeURIComponent(path)}`
  });
  const listener = app.listen(0, '127.0.0.1');
  await new Promise(resolve => listener.once('listening', resolve));
  return { listener, url: `http://127.0.0.1:${listener.address().port}` };
}

before(async () => {
  queries = [];
  const started = await startServer();
  server = started.listener;
  baseUrl = started.url;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

test('profile endpoint requires a Supabase session and creates a missing Neon profile', async () => {
  const denied = await fetch(`${baseUrl}/api/profile`);
  assert.equal(denied.status, 401);

  const response = await fetch(`${baseUrl}/api/profile`, {
    headers: { Authorization: 'Bearer user-token' }
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.profile.user_id, userId);
  assert.equal(payload.profile.kyc_status, 'not_submitted');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('KYC queue and document links are restricted to admin sessions', async () => {
  const denied = await fetch(`${baseUrl}/api/admin/kyc`, {
    headers: { Authorization: 'Bearer user-token' }
  });
  assert.equal(denied.status, 403);

  const response = await fetch(`${baseUrl}/api/admin/kyc`, {
    headers: { Authorization: 'Bearer admin-token' }
  });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.applications.length, 1);
  assert.match(payload.applications[0].documents.front, /^https:\/\/storage\.example\//);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('KYC submission rejects storage paths belonging to another user', async () => {
  const response = await fetch(`${baseUrl}/api/kyc`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer user-token',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      documentType: 'passport',
      frontPath: `${adminId}/passport/front.jpg`,
      backPath: null,
      selfiePath: `${userId}/passport/selfie.jpg`
    })
  });
  assert.equal(response.status, 400);
});

test('KYC review requires a rejection reason and records an approval transaction', async () => {
  const missingReason = await fetch(`${baseUrl}/api/admin/kyc/550e8400-e29b-41d4-a716-446655440000`, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ status: 'rejected' })
  });
  assert.equal(missingReason.status, 400);

  const response = await fetch(`${baseUrl}/api/admin/kyc/550e8400-e29b-41d4-a716-446655440000`, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ status: 'approved' })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id: '550e8400-e29b-41d4-a716-446655440000',
    status: 'approved'
  });
  assert.ok(queries.some(({ sql }) => sql === 'COMMIT'));
  assert.ok(queries.some(({ sql }) => sql.includes('INSERT INTO kyc_review_events')));
});

test('CORS rejects unrelated website origins', async () => {
  const response = await fetch(`${baseUrl}/health`, {
    headers: { Origin: 'https://example.invalid' }
  });
  assert.equal(response.status, 403);
});
