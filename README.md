# CoreBank API

A small Express backend that sits between the CoreBank frontend and your real
Neon PostgreSQL database. It exists because a browser can never hold your
database password safely — this server holds it instead, as an environment
variable, and the frontend only ever talks to this API.

## Endpoints

| Method | Path                  | Does what |
|--------|-----------------------|-----------|
| GET    | /api/accounts         | List all accounts with owner name and branch |
| POST   | /api/transfer         | Locked, atomic transfer between two accounts |
| POST   | /api/withdraw         | Withdrawal; large amounts trip the fraud trigger |
| GET    | /api/transactions     | Recent ledger entries |
| GET    | /api/fraud-alerts     | Alerts written by the `check_large_withdrawal()` trigger |
| GET    | /api/branch-summary   | Refreshes and reads the `branch_summary` materialized view |

## Run it locally

```bash
npm install
cp .env.example .env
# edit .env and paste your real Neon connection string into DATABASE_URL
npm start
```

The API will listen on `http://localhost:4000`.

## Deploy to Render (free tier, gives you a live URL)

1. Push this folder to a GitHub repo (e.g. `corebank-api`).
2. Go to [render.com](https://render.com), sign in with GitHub.
3. **New +** → **Web Service** → pick your `corebank-api` repo.
4. Settings:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
5. Under **Environment**, add a variable:
   - `DATABASE_URL` = your real Neon connection string (the same one from `.env`)
6. Deploy. Render gives you a URL like `https://corebank-api.onrender.com`.
7. Open the frontend HTML file, find the `API_BASE` constant near the top of
   the `<script>` tag, and replace it with your Render URL.

Note: Render's free tier sleeps after inactivity, so the first request after
a while can take ~30 seconds to wake up — that's expected, not a bug.
