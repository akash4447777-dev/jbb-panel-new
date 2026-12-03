# JBB Panel

The panel is built from `src/panel.html`. The Node server provides authenticated data, audit and statement APIs. The earlier application is preserved in `previous-ui/`.

## Local demo

Node 18 or later is required. Run `npm start`, then open `http://localhost:3000`. The first registered account becomes the super administrator. Without Supabase credentials, the server uses demo data and stores its state and generated signing keys under `data/` (or `DATA_DIR`). Keep that directory private and back it up if needed; this mode is not suitable for an ephemeral production disk.

## Existing Supabase deployment

Set `SUPABASE_URL`, `SUPABASE_KEY` (service role), `AUTH_SECRET`, `AUDIT_SIGNING_KEY` and `OWNER` in the server environment. Never expose these values to the browser or commit them. When migrating an existing installation, retain its signing keys: changing the audit key prevents verification of existing records, and changing the auth key invalidates existing sessions. The database must already have the compatible `kv` and audit tables and `crm_secure_commit` function; this repository does not currently provide a migration for a fresh database. The live Supabase connection has not been tested end-to-end from this deployment. Back up and validate a separate environment before connecting production data.

`render.yaml` describes a Render deployment. Static GitHub Pages hosting provides the local-only panel, not the authenticated server APIs.

## Build and tests

- `npm run build` generates the ignored `public/` directory; `npm start` builds automatically.
- `npm test` runs build, CSS and server tests.
- `npm ci && npm run test:styles` compares computed styles of the source and built panel in headless Chromium. Chromium requires compatible Linux system libraries; configure `LD_LIBRARY_PATH` if necessary. This optional browser test is separate from `npm test`.
