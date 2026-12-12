import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importLegacyData } from '../src/import-legacy.js';

function createDb() {
  const statements = [];
  const connection = {
    async query(sql) {
      statements.push(sql.replace(/\s+/g, ' ').trim());
      return { rows: [] };
    },
    release() {}
  };
  return {
    statements,
    async connect() {
      return connection;
    }
  };
}

test('legacy import maps profiles and submissions in one transaction', async () => {
  const db = createDb();
  const result = await importLegacyData(db, {
    profiles: [{
      user_id: 'c0a80101-0000-4000-8000-000000000001',
      kyc_status: 'pending_approval'
    }],
    submissions: [{
      id: '550e8400-e29b-41d4-a716-446655440000',
      user_id: 'c0a80101-0000-4000-8000-000000000001',
      document_type: 'passport',
      front_path: 'c0a80101-0000-4000-8000-000000000001/passport/front-550e8400-e29b-41d4-a716-446655440000.jpg',
      selfie_path: 'c0a80101-0000-4000-8000-000000000001/passport/selfie-550e8400-e29b-41d4-a716-446655440000.jpg',
      status: 'pending_approval'
    }]
  });

  assert.deepEqual(result, { importedProfiles: 1, importedSubmissions: 1 });
  assert.equal(db.statements[0], 'BEGIN');
  assert.equal(db.statements.at(-1), 'COMMIT');
  assert.ok(db.statements.some(sql => sql.includes('INSERT INTO user_profiles')));
  assert.ok(db.statements.some(sql => sql.includes('INSERT INTO kyc_submissions')));
});

test('legacy import rolls back unsupported statuses', async () => {
  const db = createDb();
  await assert.rejects(() => importLegacyData(db, {
    profiles: [{ user_id: 'legacy-user', kyc_status: 'waiting' }],
    submissions: []
  }), /unsupported KYC status/);
  assert.equal(db.statements.at(-1), 'ROLLBACK');
});
