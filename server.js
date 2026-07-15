require('dotenv').config();
const express = require('express');
const cors = require('cors');
const pool = require('./db');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 4000;

// ---------------------------------------------------------------------
// GET /api/accounts — every account, joined with the owning customer
// ---------------------------------------------------------------------
app.get('/api/accounts', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        accounts.id,
        accounts.account_number,
        accounts.account_type,
        accounts.balance,
        customers.name AS customer_name,
        branches.branch_name
      FROM accounts
      JOIN customers ON customers.id = accounts.customer_id
      JOIN branches ON branches.id = accounts.branch_id
      ORDER BY accounts.id;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load accounts.' });
  }
});

// ---------------------------------------------------------------------
// POST /api/transfer — the safe, lock-protected transfer
// body: { fromAccountNumber, toAccountNumber, amount }
// ---------------------------------------------------------------------
app.post('/api/transfer', async (req, res) => {
  const { fromAccountNumber, toAccountNumber, amount } = req.body;

  if (!fromAccountNumber || !toAccountNumber || !amount || amount <= 0) {
    return res.status(400).json({ error: 'fromAccountNumber, toAccountNumber and a positive amount are required.' });
  }
  if (fromAccountNumber === toAccountNumber) {
    return res.status(400).json({ error: 'Cannot transfer to the same account.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the sender's row first so a concurrent transfer can't read a stale balance.
    const senderResult = await client.query(
      'SELECT id, balance FROM accounts WHERE account_number = $1 FOR UPDATE',
      [fromAccountNumber]
    );
    if (senderResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Sender account ${fromAccountNumber} not found.` });
    }
    const sender = senderResult.rows[0];

    if (Number(sender.balance) < Number(amount)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Insufficient balance.' });
    }

    const receiverResult = await client.query(
      'SELECT id, balance FROM accounts WHERE account_number = $1 FOR UPDATE',
      [toAccountNumber]
    );
    if (receiverResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Receiver account ${toAccountNumber} not found.` });
    }
    const receiver = receiverResult.rows[0];

    const newSenderBalance = Number(sender.balance) - Number(amount);
    const newReceiverBalance = Number(receiver.balance) + Number(amount);

    await client.query('UPDATE accounts SET balance = $1 WHERE id = $2', [newSenderBalance, sender.id]);
    await client.query('UPDATE accounts SET balance = $1 WHERE id = $2', [newReceiverBalance, receiver.id]);

    const refResult = await client.query('SELECT gen_random_uuid() AS ref');
    const referenceId = refResult.rows[0].ref;

    await client.query(
      `INSERT INTO transactions (account_id, transaction_type, amount, balance_after, reference_id, status)
       VALUES ($1, 'transfer_out', $2, $3, $4, 'completed')`,
      [sender.id, amount, newSenderBalance, referenceId]
    );
    await client.query(
      `INSERT INTO transactions (account_id, transaction_type, amount, balance_after, reference_id, status)
       VALUES ($1, 'transfer_in', $2, $3, $4, 'completed')`,
      [receiver.id, amount, newReceiverBalance, referenceId]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      referenceId,
      fromAccount: { accountNumber: fromAccountNumber, newBalance: newSenderBalance },
      toAccount: { accountNumber: toAccountNumber, newBalance: newReceiverBalance },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    // A CHECK constraint violation (e.g. negative balance) lands here too.
    res.status(500).json({ error: err.message || 'Transfer failed.' });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------
// POST /api/withdraw — single-account withdrawal; large amounts trip
// the check_large_withdrawal() trigger automatically on INSERT.
// body: { accountNumber, amount }
// ---------------------------------------------------------------------
app.post('/api/withdraw', async (req, res) => {
  const { accountNumber, amount } = req.body;
  if (!accountNumber || !amount || amount <= 0) {
    return res.status(400).json({ error: 'accountNumber and a positive amount are required.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const acctResult = await client.query(
      'SELECT id, balance FROM accounts WHERE account_number = $1 FOR UPDATE',
      [accountNumber]
    );
    if (acctResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: `Account ${accountNumber} not found.` });
    }
    const acct = acctResult.rows[0];
    const newBalance = Number(acct.balance) - Number(amount);

    // CHECK (balance >= 0) on the accounts table is the real guard here;
    // this UPDATE will throw if the withdrawal would overdraw the account.
    await client.query('UPDATE accounts SET balance = $1 WHERE id = $2', [newBalance, acct.id]);

    await client.query(
      `INSERT INTO transactions (account_id, transaction_type, amount, balance_after, reference_id, status)
       VALUES ($1, 'withdrawal', $2, $3, NULL, 'completed')`,
      [acct.id, amount, newBalance]
    );

    await client.query('COMMIT');

    // Trigger runs synchronously inside the INSERT above, so by the time
    // we get here any fraud_alerts row already exists — check for it.
    const alertCheck = await pool.query(
      `SELECT id, reason, created_at FROM fraud_alerts
       WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [acct.id]
    );
    const justFlagged = alertCheck.rows[0] && (Date.now() - new Date(alertCheck.rows[0].created_at).getTime() < 5000);

    res.json({
      success: true,
      accountNumber,
      newBalance,
      flagged: !!justFlagged,
      fraudAlert: justFlagged ? alertCheck.rows[0] : null,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: err.message || 'Withdrawal failed.' });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------
// GET /api/transactions — recent ledger entries, most recent first
// ---------------------------------------------------------------------
app.get('/api/transactions', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
  try {
    const result = await pool.query(
      `SELECT
         transactions.id,
         accounts.account_number,
         transactions.transaction_type,
         transactions.amount,
         transactions.balance_after,
         transactions.reference_id,
         transactions.status,
         transactions.created_at
       FROM transactions
       JOIN accounts ON accounts.id = transactions.account_id
       ORDER BY transactions.created_at DESC
       LIMIT $1`,
      [limit]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load transactions.' });
  }
});

// ---------------------------------------------------------------------
// GET /api/fraud-alerts
// ---------------------------------------------------------------------
app.get('/api/fraud-alerts', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        fraud_alerts.id,
        accounts.account_number,
        fraud_alerts.reason,
        fraud_alerts.created_at
      FROM fraud_alerts
      JOIN accounts ON accounts.id = fraud_alerts.account_id
      ORDER BY fraud_alerts.created_at DESC
      LIMIT 50;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load fraud alerts.' });
  }
});

// ---------------------------------------------------------------------
// GET /api/branch-summary — refreshes the materialized view, then reads it
// ---------------------------------------------------------------------
app.get('/api/branch-summary', async (req, res) => {
  try {
    await pool.query('REFRESH MATERIALIZED VIEW branch_summary');
    const result = await pool.query('SELECT * FROM branch_summary ORDER BY branch_name');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load branch summary.' });
  }
});

// =======================================================================
// CUSTOMERS — full CRUD
// =======================================================================

app.get('/api/customers', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM customers ORDER BY id');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load customers.' });
  }
});

app.post('/api/customers', async (req, res) => {
  const { name, phone, email, nidNumber } = req.body;
  if (!name || !phone || !nidNumber) {
    return res.status(400).json({ error: 'name, phone and nidNumber are required.' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO customers (name, phone, email, nid_number)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [name, phone, email || null, nidNumber]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    // unique_violation on phone/email/nid lands here
    res.status(400).json({ error: err.detail || err.message });
  }
});

app.put('/api/customers/:id', async (req, res) => {
  const { name, phone, email, nidNumber } = req.body;
  try {
    const result = await pool.query(
      `UPDATE customers SET name = $1, phone = $2, email = $3, nid_number = $4
       WHERE id = $5 RETURNING *`,
      [name, phone, email || null, nidNumber, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Customer not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.detail || err.message });
  }
});

app.delete('/api/customers/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM customers WHERE id = $1', [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Customer not found.' });
    res.json({ success: true });
  } catch (err) {
    // ON DELETE RESTRICT from accounts.customer_id trips this if accounts still exist
    res.status(409).json({ error: 'Cannot delete: this customer still has accounts on record.' });
  }
});

// =======================================================================
// BRANCHES — full CRUD
// =======================================================================

app.get('/api/branches', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM branches ORDER BY id');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load branches.' });
  }
});

app.post('/api/branches', async (req, res) => {
  const { branchName, branchAddress, branchCode } = req.body;
  if (!branchName || !branchAddress || !branchCode) {
    return res.status(400).json({ error: 'branchName, branchAddress and branchCode are required.' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO branches (branch_name, branch_address, branch_code)
       VALUES ($1, $2, $3) RETURNING *`,
      [branchName, branchAddress, branchCode]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.detail || err.message });
  }
});

app.put('/api/branches/:id', async (req, res) => {
  const { branchName, branchAddress, branchCode } = req.body;
  try {
    const result = await pool.query(
      `UPDATE branches SET branch_name = $1, branch_address = $2, branch_code = $3
       WHERE id = $4 RETURNING *`,
      [branchName, branchAddress, branchCode, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Branch not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.detail || err.message });
  }
});

app.delete('/api/branches/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM branches WHERE id = $1', [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Branch not found.' });
    res.json({ success: true });
  } catch (err) {
    res.status(409).json({ error: 'Cannot delete: this branch still has accounts on record.' });
  }
});

// =======================================================================
// ACCOUNTS — create, update (type/branch), delete
// (GET /api/accounts already exists above)
// =======================================================================

app.post('/api/accounts', async (req, res) => {
  const { customerId, branchId, accountType, accountNumber, balance } = req.body;
  if (!customerId || !branchId || !accountType || !accountNumber) {
    return res.status(400).json({ error: 'customerId, branchId, accountType and accountNumber are required.' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO accounts (customer_id, branch_id, account_type, account_number, balance)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [customerId, branchId, accountType, accountNumber, balance || 0]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.detail || err.message });
  }
});

app.put('/api/accounts/:id', async (req, res) => {
  const { accountType, branchId } = req.body;
  try {
    const result = await pool.query(
      `UPDATE accounts SET account_type = $1, branch_id = $2 WHERE id = $3 RETURNING *`,
      [accountType, branchId, req.params.id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Account not found.' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.detail || err.message });
  }
});

app.delete('/api/accounts/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM accounts WHERE id = $1', [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Account not found.' });
    res.json({ success: true });
  } catch (err) {
    // ON DELETE RESTRICT from transactions.account_id — this is a feature, not a bug:
    // an account with transaction history can never be silently deleted.
    res.status(409).json({ error: 'Cannot delete: this account has transaction history on record.' });
  }
});

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => {
  console.log(`CoreBank API listening on port ${PORT}`);
});
