import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanUrl(value) {
  return String(value || '').replace(/\/+$/, '');
}

function parseOrigins(value) {
  return new Set(String(value || '').split(',').map(origin => origin.trim()).filter(Boolean).map(origin => new URL(origin).origin));
}

async function readPayload(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new HttpError(response.status, payload.message || payload.error || 'Supabase request failed.');
  return payload;
}

export function createApp(options = {}) {
  const supabaseUrl = cleanUrl(options.supabaseUrl ?? process.env.SUPABASE_URL);
  const anonKey = options.anonKey ?? process.env.SUPABASE_ANON_KEY;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const allowedOrigins = options.allowedOrigins instanceof Set
    ? options.allowedOrigins
    : parseOrigins(options.corsOrigins ?? process.env.CORS_ORIGINS ?? 'https://nexus-multi-asset-invest.onrender.com');
  if (!supabaseUrl || !anonKey) throw new Error('Supabase URL and publishable key are required.');

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      return callback(new HttpError(403, 'Origin is not allowed.'));
    },
    methods: ['GET', 'PATCH'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    optionsSuccessStatus: 204
  }));
  app.use(express.json({ limit: '16kb' }));
  app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Request limit reached. Try again later.' }
  }));

  async function supabaseRequest(path, token, init = {}) {
    return readPayload(await fetchImpl(`${supabaseUrl}${path}`, {
      ...init,
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(init.headers || {})
      }
    }));
  }

  async function requireAdmin(request, response, next) {
    const token = request.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return response.status(401).json({ error: 'Sign in to continue.' });
    try {
      const user = await readPayload(await fetchImpl(`${supabaseUrl}/auth/v1/user`, {
        headers: { apikey: anonKey, Authorization: `Bearer ${token}` }
      }));
      if (user?.app_metadata?.role !== 'admin') return response.status(403).json({ error: 'Administrator access is required.' });
      request.accessToken = token;
      request.user = user;
      return next();
    } catch (error) {
      if (error.status === 401 || error.status === 403) return response.status(401).json({ error: 'Your session is invalid or expired.' });
      return next(error);
    }
  }

  app.get('/health', (_request, response) => response.json({ status: 'ok', service: 'nexus-admin-api' }));
  app.get('/api/admin/session', requireAdmin, (request, response) => {
    response.set('Cache-Control', 'no-store').json({ isAdmin: true, userId: request.user.id });
  });

  app.get('/api/admin/overview', requireAdmin, async (request, response, next) => {
    try {
      const [deposits, withdrawals, tickets, profiles, accounts, controls, networks] = await Promise.all([
        supabaseRequest('/rest/v1/deposit_proofs?select=*&order=created_at.asc', request.accessToken),
        supabaseRequest('/rest/v1/withdrawals?select=*&order=created_at.asc', request.accessToken),
        supabaseRequest('/rest/v1/support_tickets?select=*&order=created_at.asc', request.accessToken),
        supabaseRequest('/rest/v1/profiles?select=id,full_name,kyc_status', request.accessToken),
        supabaseRequest('/rest/v1/accounts?select=user_id,balance_usdt', request.accessToken),
        supabaseRequest('/rest/v1/trade_controls?select=*&id=eq.1', request.accessToken),
        supabaseRequest('/rest/v1/deposit_networks?select=*&order=network_id.asc', request.accessToken)
      ]);
      const profileById = new Map(profiles.map(profile => [profile.id, profile]));
      response.set('Cache-Control', 'no-store').json({
        deposits: deposits.map(item => ({ ...item, profile: profileById.get(item.user_id) || null })),
        withdrawals: withdrawals.map(item => ({ ...item, profile: profileById.get(item.user_id) || null })),
        tickets: tickets.map(item => ({ ...item, profile: profileById.get(item.user_id) || null })),
        accounts,
        tradeControls: controls[0] || null,
        networks
      });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/deposits/:id', requireAdmin, async (request, response, next) => {
    try {
      const decision = String(request.body?.decision || '').toUpperCase();
      const reason = String(request.body?.reason || '').trim();
      if (!['APPROVED', 'REJECTED'].includes(decision)) throw new HttpError(400, 'Choose APPROVED or REJECTED.');
      if (decision === 'REJECTED' && !reason) throw new HttpError(400, 'A rejection reason is required.');
      const result = await supabaseRequest('/rest/v1/rpc/review_deposit_proof', request.accessToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_deposit_proof_id: request.params.id, p_decision: decision, p_rejection_reason: reason || null })
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/withdrawals/:id', requireAdmin, async (request, response, next) => {
    try {
      const decision = String(request.body?.decision || '').toUpperCase();
      const txHash = String(request.body?.txHash || '').trim();
      const reason = String(request.body?.reason || '').trim();
      if (!['APPROVED', 'REJECTED', 'COMPLETED', 'FAILED'].includes(decision)) throw new HttpError(400, 'Choose a valid withdrawal decision.');
      if (decision === 'COMPLETED' && !txHash) throw new HttpError(400, 'A transaction hash is required.');
      if (['REJECTED', 'FAILED'].includes(decision) && !reason) throw new HttpError(400, 'A reason is required.');
      const result = await supabaseRequest('/rest/v1/rpc/review_withdrawal', request.accessToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          p_withdrawal_id: request.params.id,
          p_decision: decision,
          p_tx_hash: txHash || null,
          p_rejection_reason: reason || null
        })
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/support/:id', requireAdmin, async (request, response, next) => {
    try {
      const status = String(request.body?.status || '').toUpperCase();
      const reply = String(request.body?.reply || '').trim();
      if (!['IN_PROGRESS', 'RESOLVED', 'CLOSED'].includes(status)) throw new HttpError(400, 'Choose a valid support status.');
      if (!reply) throw new HttpError(400, 'A response is required.');
      const result = await supabaseRequest('/rest/v1/rpc/respond_to_support_ticket', request.accessToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_ticket_id: request.params.id, p_status: status, p_response: reply })
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/trade-controls', requireAdmin, async (request, response, next) => {
    try {
      const enabled = request.body?.enabled;
      const maximum = Number(request.body?.maximum);
      if (typeof enabled !== 'boolean') throw new HttpError(400, 'Trading enabled must be boolean.');
      if (!Number.isFinite(maximum) || maximum <= 0) throw new HttpError(400, 'Maximum trade amount must be positive.');
      const result = await supabaseRequest('/rest/v1/rpc/update_trade_controls', request.accessToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_trading_enabled: enabled, p_max_trade_amount_usdt: maximum })
      });
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/networks/:id', requireAdmin, async (request, response, next) => {
    try {
      const address = String(request.body?.address || '').trim();
      const minimum = Number(request.body?.minimum);
      const enabled = request.body?.enabled;
      if (typeof enabled !== 'boolean') throw new HttpError(400, 'Enabled must be boolean.');
      if (!Number.isFinite(minimum) || minimum <= 0) throw new HttpError(400, 'Minimum amount must be positive.');
      if (enabled && !address) throw new HttpError(400, 'A deposit address is required when enabling a network.');
      const result = await supabaseRequest(`/rest/v1/deposit_networks?network_id=eq.${encodeURIComponent(request.params.id)}`, request.accessToken, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({
          deposit_address: address || null,
          minimum_amount_usdt: minimum,
          enabled,
          verified_at: enabled ? new Date().toISOString() : null,
          updated_at: new Date().toISOString()
        })
      });
      response.json({ network: result[0] || null });
    } catch (error) {
      next(error);
    }
  });

  app.use((error, _request, response, _next) => {
    if (response.headersSent) return;
    if (error instanceof SyntaxError && 'body' in error) return response.status(400).json({ error: 'Request body must be valid JSON.' });
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) console.error('Admin API request failed:', error.name || 'Error');
    response.status(status).json({ error: status === 500 ? 'Admin service request failed.' : error.message });
  });

  return app;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const port = Number(process.env.PORT) || 3002;
  createApp().listen(port, '0.0.0.0', () => console.log(`Nexus Admin API listening on port ${port}.`));
}
