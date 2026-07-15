// db.js — single shared connection pool to Neon Postgres.
// DATABASE_URL comes from an environment variable, never hardcoded,
// so the real password never lives in source control.

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // Neon requires SSL
});

module.exports = pool;
