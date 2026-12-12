import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { pathToFileURL } from 'node:url';
import { ASSETS, CATEGORIES, unavailableQuote } from './catalog.js';

const CACHE_MAX_STALE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 6000;

function parseAllowedOrigins(value) {
  return new Set(String(value || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
    .map(origin => new URL(origin).origin));
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getProviderFailure(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return { reason: 'provider_timeout', message: 'EIA did not respond before the request timed out.' };
  }
  if (error?.status === 429) {
    return { reason: 'provider_rate_limited', message: 'EIA temporarily rate-limited this request.' };
  }
  return { reason: 'provider_unavailable', message: 'EIA market data is temporarily unavailable.' };
}

async function fetchEiaSeries(asset, { apiKey, fetchImpl, timeoutMs }) {
  if (!apiKey) {
    return unavailableQuote(
      asset,
      'provider_not_configured',
      'EIA_API_KEY is not configured on the backend.'
    );
  }

  try {
    const url = new URL(`https://api.eia.gov/v2/seriesid/${asset.eiaSeries}`);
    url.searchParams.set('api_key', apiKey);
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      const error = new Error('EIA request failed.');
      error.status = response.status;
      throw error;
    }

    const payload = await response.json();
    const rows = payload?.response?.data;
    const latest = Array.isArray(rows)
      ? rows.find(row => row && Number.isFinite(Number(row.value)) && row.period)
      : null;
    const price = latest ? Number(latest.value) : NaN;
    if (!latest || !Number.isFinite(price) || price < 0) {
      throw new Error('EIA returned no valid observation.');
    }

    return {
      symbol: asset.symbol,
      name: asset.name,
      category: asset.category,
      price,
      currency: 'USD',
      timestamp: String(latest.period),
      delayed: true,
      provider: 'U.S. Energy Information Administration (EIA)',
      unit: asset.unit,
      status: 'available',
      reason: null,
      message: 'Government energy observation; not an executable quote.'
    };
  } catch (error) {
    const failure = getProviderFailure(error);
    return unavailableQuote(asset, failure.reason, failure.message);
  }
}

export function createApp(options = {}) {
  const apiKey = options.apiKey ?? process.env.EIA_API_KEY ?? '';
  const allowedOrigins = options.allowedOrigins instanceof Set
    ? options.allowedOrigins
    : parseAllowedOrigins(options.corsOrigins ?? process.env.CORS_ORIGINS ??
      'https://nexus-multi-asset-invest.onrender.com,http://localhost:3000,http://127.0.0.1:3000');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const cacheTtlMs = parsePositiveInteger(
    options.cacheTtlMs ?? process.env.MARKET_CACHE_TTL_MS,
    DEFAULT_CACHE_TTL_MS
  );
  const timeoutMs = parsePositiveInteger(
    options.timeoutMs ?? process.env.MARKET_REQUEST_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS
  );
  let cachedQuotes = null;
  let inFlight = null;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      return callback(Object.assign(new Error('Origin is not allowed.'), { status: 403 }));
    },
    methods: ['GET'],
    optionsSuccessStatus: 204
  }));
  app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Request limit reached. Try again later.' }
  }));

  app.get('/health', (_request, response) => {
    response.json({
      status: 'ok',
      service: 'nexus-market-data-api',
      providers: { eia: apiKey ? 'configured' : 'not_configured' }
    });
  });

  async function getQuotes() {
    const currentTime = now();
    if (cachedQuotes && currentTime - cachedQuotes.fetchedAt < cacheTtlMs) {
      return { quotes: cachedQuotes.quotes, updatedAt: cachedQuotes.updatedAt, cache: 'hit' };
    }
    if (inFlight) return inFlight;

    inFlight = (async () => {
      const quotesBySymbol = new Map(
        ASSETS.map(asset => [asset.symbol, unavailableQuote(
          asset,
          asset.eiaSeries ? 'provider_not_configured' : 'no_approved_provider',
          asset.eiaSeries
            ? 'EIA_API_KEY is not configured on the backend.'
            : 'No free provider with verified public-display rights is configured for this instrument.'
        )])
      );
      const eiaAssets = ASSETS.filter(asset => asset.eiaSeries);
      const eiaQuotes = await Promise.all(eiaAssets.map(asset => fetchEiaSeries(asset, {
        apiKey,
        fetchImpl,
        timeoutMs
      })));
      eiaQuotes.forEach(quote => quotesBySymbol.set(quote.symbol, quote));

      const quotes = ASSETS.map(asset => quotesBySymbol.get(asset.symbol));
      const updatedAt = new Date(now()).toISOString();
      cachedQuotes = { quotes, updatedAt, fetchedAt: now() };
      return { quotes, updatedAt, cache: 'miss' };
    })().finally(() => {
      inFlight = null;
    });

    return inFlight;
  }

  app.get('/api/market/quotes', async (request, response, next) => {
    const category = request.query.category ?? 'all';
    if (category !== 'all' && !CATEGORIES.includes(category)) {
      return response.status(400).json({
        error: 'Invalid category. Use stocks, commodities, crypto, or all.'
      });
    }

    try {
      const result = await getQuotes();
      const quotes = category === 'all'
        ? result.quotes
        : result.quotes.filter(quote => quote.category === category);
      const availableCount = quotes.filter(quote => quote.status === 'available').length;
      response.json({
        status: availableCount === quotes.length ? 'ok' : availableCount ? 'partial' : 'unavailable',
        updatedAt: result.updatedAt,
        cache: result.cache,
        quotes
      });
    } catch (error) {
      next(error);
    }
  });

  app.use((error, _request, response, _next) => {
    if (error.status === 403) {
      return response.status(403).json({ error: 'Origin is not allowed.' });
    }
    console.error('Market API request failed:', error.name || 'Error');
    return response.status(500).json({ error: 'Market data request failed.' });
  });

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = parsePositiveInteger(process.env.PORT, 3000);
  createApp().listen(port, '0.0.0.0', () => {
    console.log(`Nexus market-data API listening on port ${port}.`);
  });
}
