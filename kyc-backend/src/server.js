import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { Pool } from 'pg';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const KYC_BUCKET = 'kyc-documents';
const SIGNED_URL_TTL_SECONDS = 300;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseAllowedOrigins(value) {
  return new Set(String(value || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
    .map(origin => new URL(origin).origin));
}

function cleanSupabaseUrl(value) {
  return String(value || '').replace(/\/+$/, '');
}

async function verifySupabaseToken(token, { supabaseUrl, anonKey, fetchImpl }) {
  const response = await fetchImpl(`${cleanSupabaseUrl(supabaseUrl)}/auth/v1/user`, {
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${token}`
    }
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new HttpError(503, 'Authentication service is unavailable.');
  const user = await response.json();
  return user?.id ? user : null;
}

function isOwnedStoragePath(path, userId, documentType, documentSide) {
  if (typeof path !== 'string' || path.length > 1024 || path.startsWith('/')) return false;
  const segments = path.split('/');
  const fileName = segments[2] || '';
  return segments.length === 3 &&
    segments[0] === userId &&
    segments[1] === documentType &&
    segments.every(segment => segment && segment !== '.' && segment !== '..') &&
    new RegExp(`^${documentSide}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(?:jpg|png|webp)$`, 'i')
      .test(fileName);
}

function requiredText(value, maxLength, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new HttpError(400, `${field} is required.`);
  }
  return value.trim();
}

async function ensureProfile(db, user) {
  const metadata = user.user_metadata || {};
  const result = await db.query(
    `INSERT INTO user_profiles (user_id, email, full_name, country_code, phone, investment_goal)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE SET
       email = COALESCE(EXCLUDED.email, user_profiles.email),
       full_name = COALESCE(NULLIF(user_profiles.full_name, ''), EXCLUDED.full_name),
       updated_at = NOW()
     RETURNING user_id, email, full_name, country_code, phone, investment_goal,
       kyc_status, kyc_updated_at`,
    [
      user.id,
      user.email || null,
      typeof metadata.full_name === 'string' ? metadata.full_name.trim() : null,
      typeof metadata.country_code === 'string' ? metadata.country_code.trim() : null,
      typeof metadata.phone === 'string' ? metadata.phone.trim() : null,
      typeof metadata.investment_goal === 'string' ? metadata.investment_goal : null
    ]
  );
  return result.rows[0];
}

async function createSignedStorageUrl(path, { supabaseUrl, serviceRoleKey, fetchImpl }) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const response = await fetchImpl(
    `${cleanSupabaseUrl(supabaseUrl)}/storage/v1/object/sign/${KYC_BUCKET}/${encodedPath}`,
    {
      method: 'POST',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ expiresIn: SIGNED_URL_TTL_SECONDS })
    }
  );
  if (!response.ok) throw new HttpError(502, 'Unable to create a secure document link.');
  const payload = await response.json();
  if (typeof payload.signedURL !== 'string') {
    throw new HttpError(502, 'Storage returned an invalid document link.');
  }
  if (/^https:\/\//i.test(payload.signedURL)) return payload.signedURL;
  const pathPart = payload.signedURL.startsWith('/storage/v1/')
    ? payload.signedURL
    : `/storage/v1${payload.signedURL.startsWith('/') ? '' : '/'}${payload.signedURL}`;
  return `${cleanSupabaseUrl(supabaseUrl)}${pathPart}`;
}

export async function initializeDatabase(db, schemaPath = new URL('./schema.sql', import.meta.url)) {
  const schema = await readFile(schemaPath, 'utf8');
  await db.query(schema);
}

export function createApp(options = {}) {
  const supabaseUrl = options.supabaseUrl ?? process.env.SUPABASE_URL ?? '';
  const anonKey = options.anonKey ?? process.env.SUPABASE_ANON_KEY ?? '';
  const serviceRoleKey = options.serviceRoleKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  const db = options.db;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const allowedOrigins = options.allowedOrigins instanceof Set
    ? options.allowedOrigins
    : parseAllowedOrigins(options.corsOrigins ?? process.env.CORS_ORIGINS ??
      'https://nexus-multi-asset-invest.onrender.com,http://localhost:3000,http://127.0.0.1:3000');
  const verifyToken = options.verifyToken ?? (token =>
    verifySupabaseToken(token, { supabaseUrl, anonKey, fetchImpl }));
  const signStorageObject = options.signStorageObject ?? (path =>
    createSignedStorageUrl(path, { supabaseUrl, serviceRoleKey, fetchImpl }));

  if (!db?.query) throw new Error('A Neon PostgreSQL database connection is required.');

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      return callback(Object.assign(new HttpError(403, 'Origin is not allowed.'), { status: 403 }));
    },
    methods: ['GET', 'POST', 'PATCH'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    optionsSuccessStatus: 204
  }));
  app.use(express.json({ limit: '16kb' }));
  app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 90,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Request limit reached. Try again later.' }
  }));

  async function requireUser(request, response, next) {
    const token = request.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return response.status(401).json({ error: 'Sign in to continue.' });
    try {
      const user = await verifyToken(token);
      if (!user) return response.status(401).json({ error: 'Your session is invalid or expired.' });
      request.user = user;
      return next();
    } catch (error) {
      return next(error);
    }
  }

  function requireAdmin(request, response, next) {
    if (request.user?.app_metadata?.role !== 'admin') {
      return response.status(403).json({ error: 'Administrator access is required.' });
    }
    return next();
  }

  app.get('/health', async (_request, response, next) => {
    try {
      await db.query('SELECT 1');
      response.json({ status: 'ok', service: 'nexus-kyc-api' });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/profile', requireUser, async (request, response, next) => {
    try {
      const profile = await ensureProfile(db, request.user);
      const latestSubmission = await db.query(
        `SELECT rejection_reason FROM kyc_submissions
         WHERE user_id = $1 ORDER BY submitted_at DESC LIMIT 1`,
        [request.user.id]
      );
      profile.rejection_reason = latestSubmission.rows[0]?.rejection_reason || null;
      response.set('Cache-Control', 'no-store').json({ profile });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/kyc', requireUser, async (request, response, next) => {
    const { documentType, frontPath, backPath, selfiePath } = request.body || {};
    if (!['passport', 'drivers_license'].includes(documentType)) {
      return response.status(400).json({ error: 'Choose a supported identity document.' });
    }
    if (!isOwnedStoragePath(frontPath, request.user.id, documentType, 'front') ||
        !isOwnedStoragePath(selfiePath, request.user.id, documentType, 'selfie') ||
        (documentType === 'passport'
          ? backPath !== null && backPath !== undefined
          : !isOwnedStoragePath(backPath, request.user.id, documentType, 'back'))) {
      return response.status(400).json({ error: 'The uploaded document references are invalid.' });
    }

    const connection = await db.connect();
    try {
      await connection.query('BEGIN');
      await ensureProfile(connection, request.user);
      const profileResult = await connection.query(
        'SELECT kyc_status FROM user_profiles WHERE user_id = $1 FOR UPDATE',
        [request.user.id]
      );
      if (['approved', 'pending_approval'].includes(profileResult.rows[0]?.kyc_status)) {
        throw new HttpError(409, 'Your KYC application is already being reviewed or approved.');
      }

      const submissionId = randomUUID();
      await connection.query(
        `INSERT INTO kyc_submissions
          (id, user_id, document_type, front_path, back_path, selfie_path)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [submissionId, request.user.id, documentType, frontPath, backPath || null, selfiePath]
      );
      await connection.query(
        `UPDATE user_profiles SET kyc_status = 'pending_approval',
          kyc_updated_at = NOW(), updated_at = NOW() WHERE user_id = $1`,
        [request.user.id]
      );
      await connection.query('COMMIT');
      response.status(201).json({ id: submissionId, status: 'pending_approval' });
    } catch (error) {
      await connection.query('ROLLBACK');
      next(error);
    } finally {
      connection.release();
    }
  });

  app.get('/api/admin/session', requireUser, requireAdmin, (_request, response) => {
    response.set('Cache-Control', 'no-store').json({ isAdmin: true });
  });

  app.get('/api/admin/kyc', requireUser, requireAdmin, async (request, response, next) => {
    const status = request.query.status || 'pending_approval';
    if (!['pending_approval', 'approved', 'rejected'].includes(status)) {
      return response.status(400).json({ error: 'Unsupported KYC status filter.' });
    }
    try {
      const result = await db.query(
        `SELECT s.id, s.user_id, p.email, p.full_name, s.document_type,
          s.front_path, s.back_path, s.selfie_path, s.status, s.rejection_reason,
          s.submitted_at, s.reviewed_at
         FROM kyc_submissions s
         JOIN user_profiles p ON p.user_id = s.user_id
         WHERE s.status = $1
         ORDER BY s.submitted_at ASC
         LIMIT 100`,
        [status]
      );
      const applications = await Promise.all(result.rows.map(async item => {
        if (!isOwnedStoragePath(item.front_path, item.user_id, item.document_type, 'front') ||
            !isOwnedStoragePath(item.selfie_path, item.user_id, item.document_type, 'selfie') ||
            (item.back_path && !isOwnedStoragePath(item.back_path, item.user_id, item.document_type, 'back'))) {
          throw new HttpError(500, 'A stored KYC document reference is invalid.');
        }
        return {
          id: item.id,
          userId: item.user_id,
          email: item.email,
          fullName: item.full_name,
          documentType: item.document_type,
          status: item.status,
          rejectionReason: item.rejection_reason,
          submittedAt: item.submitted_at,
          reviewedAt: item.reviewed_at,
          documents: {
            front: await signStorageObject(item.front_path),
            back: item.back_path ? await signStorageObject(item.back_path) : null,
            selfie: await signStorageObject(item.selfie_path)
          }
        };
      }));
      response.set('Cache-Control', 'no-store').json({ applications });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/kyc/:id', requireUser, requireAdmin, async (request, response, next) => {
    const { status, rejectionReason = '' } = request.body || {};
    if (!['approved', 'rejected'].includes(status)) {
      return response.status(400).json({ error: 'Choose approved or rejected.' });
    }
    if (status === 'rejected' && (typeof rejectionReason !== 'string' || !rejectionReason.trim())) {
      return response.status(400).json({ error: 'A reason is required when rejecting an application.' });
    }
    if (typeof rejectionReason !== 'string' || rejectionReason.length > 1000) {
      return response.status(400).json({ error: 'The review note is too long.' });
    }

    const connection = await db.connect();
    try {
      await connection.query('BEGIN');
      const result = await connection.query(
        `SELECT user_id, status FROM kyc_submissions WHERE id = $1 FOR UPDATE`,
        [request.params.id]
      );
      const submission = result.rows[0];
      if (!submission) throw new HttpError(404, 'KYC application not found.');
      if (submission.status !== 'pending_approval') {
        throw new HttpError(409, 'This application has already been reviewed.');
      }

      const reason = status === 'rejected' ? rejectionReason.trim() : null;
      await connection.query(
        `UPDATE kyc_submissions SET status = $2, rejection_reason = $3,
          reviewed_at = NOW(), reviewed_by = $4 WHERE id = $1`,
        [request.params.id, status, reason, request.user.id]
      );
      await connection.query(
        `UPDATE user_profiles SET kyc_status = $2, kyc_updated_at = NOW(), updated_at = NOW()
         WHERE user_id = $1`,
        [submission.user_id, status]
      );
      await connection.query(
        `INSERT INTO kyc_review_events
          (submission_id, user_id, admin_user_id, previous_status, new_status, reason)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [request.params.id, submission.user_id, request.user.id, submission.status, status, reason]
      );
      await connection.query('COMMIT');
      response.json({ id: request.params.id, status });
    } catch (error) {
      await connection.query('ROLLBACK');
      next(error);
    } finally {
      connection.release();
    }
  });

  app.use((error, _request, response, _next) => {
    if (response.headersSent) return;
    if (error instanceof SyntaxError && 'body' in error) {
      return response.status(400).json({ error: 'Request body must be valid JSON.' });
    }
    if (error.status === 403) return response.status(403).json({ error: error.message });
    if (error.status >= 400 && error.status < 500) {
      return response.status(error.status).json({ error: error.message });
    }
    console.error('KYC API request failed:', error.name || 'Error');
    return response.status(error.status === 503 || error.status === 502 ? error.status : 500)
      .json({ error: error.status === 503 || error.status === 502
        ? error.message
        : 'KYC service request failed.' });
  });

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 3001;
  const required = ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
  const missing = required.filter(name => !process.env[name]);
  if (missing.length) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exitCode = 1;
  } else {
    const db = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await initializeDatabase(db);
      createApp({ db }).listen(port, '0.0.0.0', () => {
        console.log(`Nexus KYC API listening on port ${port}.`);
      });
    } catch (error) {
      console.error('Unable to initialize the KYC service:', error.name || 'Error');
      process.exitCode = 1;
      await db.end();
    }
  }
}
