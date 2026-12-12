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

## Sign-in, Neon profiles, and KYC review

Supabase Auth remains the account/password and email-verification provider. The new
`kyc-backend/` service creates a Neon profile when a verified Supabase session first
signs in, so a missing `profiles` row no longer blocks login. Supabase email
confirmation remains controlled by the Supabase project: if confirmation is enabled,
users must verify their email before their first login.

The KYC API stores profile fields, KYC status, document references, and review audit
events in Neon. Identity images remain in the private Supabase Storage bucket
`kyc-documents`; only the KYC API's service-role credential can create short-lived
admin review links. The admin page is `admin.html`, and the API checks the trusted
Supabase `app_metadata.role` claim on every admin request. Set that claim to `admin`
through a trusted Supabase admin mechanism; never accept an admin role from
`user_metadata` or a browser form. Individual users can see only their own status in
the app; KYC status and documents are not published as a public directory.
For a one-time grant, an owner can set the trusted claim in the Supabase SQL editor:

```sql
UPDATE auth.users
SET raw_app_meta_data = COALESCE(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
WHERE id = 'the-admin-supabase-user-uuid';
```

Only run that for the intended administrator account. The admin must sign out and
back in to receive a token containing the updated claim.

### Deploy the separate Render API

Create the `nexus-kyc-api` Web Service from `render.yaml` (or create a Node Web
Service with root directory `kyc-backend`, build command `npm ci`, and start command
`npm start`). Add these secrets/environment values in Render:

- `DATABASE_URL`: Neon pooled connection string with TLS enabled.
- `SUPABASE_SERVICE_ROLE_KEY`: the Supabase service-role key. Keep it only in Render;
  never put it in `api-config.js` or any browser code.
- `SUPABASE_URL` and `SUPABASE_ANON_KEY`: the public Supabase project URL/key, already
  set in the blueprint for this repository.
- `CORS_ORIGINS`: the exact deployed static-site origin, plus local origins if needed.

The service creates its Neon tables/indexes on startup. After Render assigns the
service URL, set `window.NEXUS_KYC_API_URL` in `api-config.js` to that exact HTTPS
URL, and ensure the same site origin is included in `CORS_ORIGINS`. The admin page
requires an authenticated Supabase account whose trusted `app_metadata.role` is
`admin`; the existing admin routing uses the same claim.

Run the SQL in `kyc-backend/supabase-storage-policies.sql` in the Supabase SQL
editor. Confirm the bucket is private and remove any broader/public `storage.objects`
policies that would grant access to KYC documents. The owner policies allow a signed-in
user to upload/read/delete only objects under their own Supabase user ID folder. The
server can issue review links because it uses the service-role key.

### Preserve existing Supabase KYC data

Before switching the static site to the new API, export existing profiles and KYC
submissions, then normalize the export to the structure in
`kyc-backend/legacy-export.example.json`. The adapter is deliberately separate from
the live API because this repository does not contain the deployed Supabase table or
`submit_kyc_verification` definitions. Map the existing submission's document paths
to the existing private `kyc-documents` object paths; do not export image bytes or
credentials. Keep user IDs unchanged. Run the import only after Neon is configured:

```sh
cd kyc-backend
npm ci
DATABASE_URL='your-neon-connection-string' npm run db:import -- ./legacy-kyc-export.json
```

The importer preserves existing non-empty Neon profile values and does not replace a
non-`not_submitted` Neon status. Back up the Neon database and verify the imported
pending queue before enabling the new app. Existing submissions must include their
private storage paths to appear in the admin review queue. Remove temporary exports
after migration because they contain personal information.

Run API tests with `npm test` from `kyc-backend/`.
