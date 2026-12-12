import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { pathToFileURL } from 'node:url';

const profileStatuses = new Set(['not_submitted', 'pending_approval', 'approved', 'rejected']);
const submissionStatuses = new Set(['pending_approval', 'approved', 'rejected']);
const documentTypes = new Set(['passport', 'drivers_license']);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertRecord(record, fields, label) {
  if (!record || typeof record !== 'object' || fields.some(field => record[field] === undefined)) {
    throw new Error(`${label} is missing one or more required fields.`);
  }
}

export async function importLegacyData(db, payload) {
  if (!Array.isArray(payload.profiles) || !Array.isArray(payload.submissions)) {
    throw new Error('Migration JSON must contain profiles and submissions arrays.');
  }
  const connection = await db.connect();
  let importedProfiles = 0;
  let importedSubmissions = 0;
  try {
    await connection.query('BEGIN');
    for (const profile of payload.profiles) {
      assertRecord(profile, ['user_id', 'kyc_status'], 'Profile');
      if (!profileStatuses.has(profile.kyc_status)) throw new Error('Profile has an unsupported KYC status.');
      await connection.query(
        `INSERT INTO user_profiles
          (user_id, email, full_name, country_code, phone, investment_goal, kyc_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE SET
           email = COALESCE(user_profiles.email, EXCLUDED.email),
           full_name = COALESCE(user_profiles.full_name, EXCLUDED.full_name),
           country_code = COALESCE(user_profiles.country_code, EXCLUDED.country_code),
           phone = COALESCE(user_profiles.phone, EXCLUDED.phone),
           investment_goal = COALESCE(user_profiles.investment_goal, EXCLUDED.investment_goal),
           kyc_status = CASE
             WHEN user_profiles.kyc_status = 'not_submitted' THEN EXCLUDED.kyc_status
             ELSE user_profiles.kyc_status
           END,
           updated_at = NOW()`,
        [
          profile.user_id,
          profile.email || null,
          profile.full_name || null,
          profile.country_code || null,
          profile.phone || null,
          profile.investment_goal || null,
          profile.kyc_status
        ]
      );
      importedProfiles += 1;
    }

    for (const submission of payload.submissions) {
      assertRecord(
        submission,
        ['id', 'user_id', 'document_type', 'front_path', 'selfie_path', 'status'],
        'KYC submission'
      );
      if (!uuidPattern.test(submission.id)) throw new Error('Submission id must be a UUID.');
      if (!documentTypes.has(submission.document_type) || !submissionStatuses.has(submission.status)) {
        throw new Error('Submission has an unsupported document type or status.');
      }
      if (!submission.front_path || !submission.selfie_path ||
          (submission.document_type === 'drivers_license' && !submission.back_path)) {
        throw new Error('Submission is missing a required private storage path.');
      }
      await connection.query(
        `INSERT INTO kyc_submissions
          (id, user_id, document_type, front_path, back_path, selfie_path, status,
           rejection_reason, submitted_at, reviewed_at, reviewed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, NOW()), $10, $11)
         ON CONFLICT (id) DO NOTHING`,
        [
          submission.id,
          submission.user_id,
          submission.document_type,
          submission.front_path,
          submission.back_path || null,
          submission.selfie_path,
          submission.status,
          submission.rejection_reason || null,
          submission.submitted_at || null,
          submission.reviewed_at || null,
          submission.reviewed_by || null
        ]
      );
      importedSubmissions += 1;
    }
    await connection.query('COMMIT');
    return { importedProfiles, importedSubmissions };
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inputPath = process.argv[2];
  if (!inputPath || !process.env.DATABASE_URL) {
    console.error('Usage: DATABASE_URL=... npm run db:import -- ./legacy-kyc-export.json');
    process.exitCode = 1;
  } else {
    const db = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const payload = JSON.parse(await readFile(inputPath, 'utf8'));
      const result = await importLegacyData(db, payload);
      console.log(`Imported ${result.importedProfiles} profiles and ${result.importedSubmissions} KYC submissions.`);
    } catch (error) {
      console.error(`Legacy import failed: ${error.message}`);
      process.exitCode = 1;
    } finally {
      await db.end();
    }
  }
}
