# Accessible Transit — MTA Server and Admin

Source snapshot of the Accessible Transit dispatch API and web administration panel.

## Included

- `artifacts/api-server`: Express API, broker adapters, driver dispatch, finance and recipient 1099-NEC PDF generation.
- `artifacts/at-mta-admin`: React/Vite administration panel.
- `lib`: shared API contracts, generated clients, validation and PostgreSQL schema.
- `docs`: integration specifications and examples.
- `scripts`: documentation utilities and workspace scripts.

The Flutter driver application is maintained separately and is not included.

## Requirements and development

Use Node.js 24 and pnpm. Install the workspace dependencies:

```sh
pnpm install --frozen-lockfile
pnpm --filter @workspace/api-server run typecheck
pnpm --filter @workspace/at-mta-admin run typecheck
```

Provide configuration through environment variables or your hosting platform's
secret manager. See `.env.example` for variable names; the application does not
automatically load that file.

With a separately provisioned PostgreSQL database, review the schema and
migrations under `lib/db` before applying any database changes. This repository
does not include database contents or automatically migrate an existing database.

Run the API and UI in separate terminals with the required environment:

```sh
PORT=8080 pnpm --filter @workspace/api-server run dev
PORT=5173 BASE_PATH=/ pnpm --filter @workspace/at-mta-admin run dev
```

The UI expects same-origin API routing. Configure a reverse proxy to send `/api`
requests to the API server and other requests to the UI. Production deployment
also requires HTTPS, environment configuration and persistent PostgreSQL.

## Integration boundaries

- Broker access requires separately configured credentials and authorization.
- Sentry v4 callback support is isolated sandbox functionality, not a claim of
  live broker certification. Keep callbacks disabled unless deliberately testing.
- Generated 1099-NEC recipient documents do not file returns with the IRS or states.
- Database contents, uploaded customer documents and production sessions are not included.

## Export safety

This repository starts with a sanitized source snapshot, not the original
workspace's Git history. Local history, `.replit` environment configuration,
MyLe session files, credentials, Android signing material, Flutter source,
private workspace notes, attachments, generated deliverables and dependencies
were intentionally excluded.

Future updates must follow the same snapshot-only approach and be checked for
secrets before publication. Never push the original workspace history here.
