# Pulse-path Backend

Local NestJS REST foundation for the Pulse-path PoC. The service binds to `127.0.0.1` and does not require a database, provider API, hosted service, or paid infrastructure.

## Setup

From the repository root, install the shared npm workspace lockfile:

```powershell
npm ci
```

Copy `backend/.env.example` to `backend/.env` if local overrides are needed. Configuration accepts `PORT`, `CORS_ORIGINS` (comma-separated explicit HTTP or HTTPS origins), `THROTTLE_LIMIT`, and `THROTTLE_TTL_MS`. Defaults are port `3001`, origin `http://localhost:3000`, and 60 requests per 60 seconds. Wildcard origins, paths, malformed ports, and non-positive limits are rejected.

## Commands

Run from the repository root:

```powershell
npm run backend:start:dev
npm run backend:typecheck
npm run backend:lint
npm run backend:test
npm run backend:test:e2e
npm run backend:build
npm run backend:openapi:check
```

## PostgreSQL integration tests

All database-backed tests, including future and ongoing integration tests, use the dedicated local `pulsepath_test` database on the local PostgreSQL instance. Set `PULSEPATH_TEST_DATABASE_URL` to that database for the test process; the authentication persistence tests reject any database URL whose database name is not `pulsepath_test`.

The integration suite recreates the `public` schema in `pulsepath_test` while applying migrations. Keep only disposable synthetic test data there. Never point `PULSEPATH_TEST_DATABASE_URL` at a development, shared, or production database. Do not create a separate test database for another database-backed test suite; use this same isolated database and coordinate schema setup within its tests.

Example PowerShell invocation (use the local test database credentials configured on your machine):

```powershell
$env:PULSEPATH_TEST_DATABASE_URL = 'postgres://<user>:<password>@127.0.0.1:5432/pulsepath_test'
npm run backend:test
Remove-Item Env:PULSEPATH_TEST_DATABASE_URL
```

Local Swagger UI is available at `http://127.0.0.1:3001/docs`; the OpenAPI JSON is at `http://127.0.0.1:3001/openapi.json`. `/api/v1` is the shared client API prefix. This foundation adds no product resource endpoints; the test-only controller and synthetic DTO are registered only in the local test module and do not ship in the production module.

Request validation rejects malformed and undeclared fields. Error responses use the shared safe body and omit rejected values and internal exception details. Throttling uses in-memory storage in this single process and is a local PoC policy, not a distributed or production rate limiter.
