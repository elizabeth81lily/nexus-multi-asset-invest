# nexus-multi-asset-invest
Nexus Multi-Asset Invest — A modern investment platform for stocks, commodities, and cryptocurrencies.

## Market data API

The Express service is isolated in `market-backend/` so it can deploy separately from the existing Render Static Site.

- Render service type: Web Service (Free)
- Root directory: `market-backend`
- Build command: `npm ci`
- Start command: `npm start`
- Required secret: `EIA_API_KEY` (free key from the [EIA Open Data portal](https://www.eia.gov/opendata/))
- `CORS_ORIGINS`: `https://nexus-multi-asset-invest.onrender.com`
- `MARKET_CACHE_TTL_MS`: `900000` (15 minutes)
- `MARKET_REQUEST_TIMEOUT_MS`: `6000`

Set secrets and environment values in Render's service settings. Never commit `.env` files.
The Free Web Service may spin down while idle; its first request after inactivity can be delayed.

Endpoints:

- `GET /health`
- `GET /api/market/quotes`
- `GET /api/market/quotes?category=stocks|commodities|crypto`

The API always returns the requested catalog with provider, currency, source timestamp, delay flag, and status fields. EIA can supply U.S. WTI crude and Henry Hub natural-gas observations once an API key is configured. EIA does not supply the requested gold or silver prices. The remaining stocks and crypto instruments are explicitly unavailable until a free source with verified public-display rights is selected; they are never assigned sample prices. EIA data is delayed government energy data, not an executable market quote.

The EIA key is required for every EIA request. The service caches results for 15 minutes and only requests the two EIA series when refreshing; its request cadence is deliberately conservative because EIA documents per-second and per-hour throttling without publishing a fixed universal quota in its [API documentation](https://www.eia.gov/opendata/documentation.php). EIA's public reuse information is at [Copyrights and Reuse](https://www.eia.gov/about/copyrights_reuse.php).

Run backend tests with `npm test` from `market-backend/`.
