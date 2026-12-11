const db = require('../config/db');

let schemaChecked = false;
async function ensureSchema() {
  if (schemaChecked) return;
  try {
    await db.query(`ALTER TABLE capital MODIFY COLUMN source VARCHAR(100) NOT NULL DEFAULT 'Founder'`);
    schemaChecked = true;
  } catch (err) {
    schemaChecked = true;
  }
}

// ─── GET /api/capital ─────────────────────────────────────────────────────────
exports.list = async (req, res) => {
  try {
    await ensureSchema();
    const { source, not_source, search, from, to, payment_mode } = req.query;
    let where = 'c.deleted = 0';
    const params = [];

    if (source) {
      if (source.includes(',')) {
        const sources = source.split(',').map(s => s.trim()).filter(Boolean);
        where += ` AND c.source IN (${sources.map(() => '?').join(',')})`;
        params.push(...sources);
      } else {
        where += ' AND c.source = ?';
        params.push(source);
      }
    }
    if (not_source) {
      if (not_source.includes(',')) {
        const notSources = not_source.split(',').map(s => s.trim()).filter(Boolean);
        where += ` AND c.source NOT IN (${notSources.map(() => '?').join(',')})`;
        params.push(...notSources);
      } else {
        where += ' AND c.source != ?';
        params.push(not_source);
      }
    }
    if (from) {
      where += ' AND c.capital_date >= ?';
      params.push(from);
    }
    if (to) {
      where += ' AND c.capital_date <= ?';
      params.push(to);
    }
    if (payment_mode && payment_mode !== 'all') {
      where += ' AND c.payment_mode = ?';
      params.push(payment_mode);
    }
    if (search) {
      where += ' AND (c.title LIKE ? OR c.note LIKE ? OR c.source LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }

    const [rows] = await db.query(
      `SELECT c.*,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM capital c
       LEFT JOIN users u ON u.id = c.created_by
       WHERE ${where}
       ORDER BY c.capital_date DESC, c.created_at DESC`,
      params
    );

    const summary = {
      total_count: rows.length,
      total_amount: rows.reduce((sum, r) => sum + parseFloat(r.amount || 0), 0),
    };

    return res.json({ capital: rows, summary });
  } catch (err) {
    console.error('Capital list error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/capital/:id ─────────────────────────────────────────────────────
exports.getOne = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT c.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM capital c
       LEFT JOIN users u ON u.id = c.created_by
       WHERE c.id = ? AND c.deleted = 0`,
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ message: 'Capital entry not found' });
    return res.json(rows[0]);
  } catch (err) {
    console.error('Capital getOne error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/capital ────────────────────────────────────────────────────────
exports.create = async (req, res) => {
  try {
    await ensureSchema();
    let { title, amount, capital_date, source, payment_mode, transaction_id, note } = req.body;

    if (!title || !amount) {
      return res.status(400).json({ message: 'Title and amount are required' });
    }

    let insertSource = source || 'Founder';
    let result;
    try {
      [result] = await db.query(
        `INSERT INTO capital (title, amount, capital_date, source, payment_mode, transaction_id, note, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          title,
          parseFloat(amount),
          capital_date || new Date().toISOString().split('T')[0],
          insertSource,
          payment_mode || 'Bank',
          transaction_id || null,
          note || null,
          req.user.id
        ]
      );
    } catch (insertErr) {
      // Fallback if source column is restricted ENUM
      if (insertSource === 'Other Credits') {
        [result] = await db.query(
          `INSERT INTO capital (title, amount, capital_date, source, payment_mode, transaction_id, note, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            title,
            parseFloat(amount),
            capital_date || new Date().toISOString().split('T')[0],
            'Other',
            payment_mode || 'Bank',
            transaction_id || null,
            note ? `[Other Credits] ${note}` : '[Other Credits]',
            req.user.id
          ]
        );
      } else {
        throw insertErr;
      }
    }

    const [created] = await db.query(
      `SELECT c.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM capital c LEFT JOIN users u ON u.id = c.created_by WHERE c.id = ?`,
      [result.insertId]
    );
    return res.status(201).json(created[0]);
  } catch (err) {
    console.error('Capital create error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── PUT /api/capital/:id ─────────────────────────────────────────────────────
exports.update = async (req, res) => {
  try {
    await ensureSchema();
    const [rows] = await db.query('SELECT * FROM capital WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Capital entry not found' });

    const existing = rows[0];
    const { title, amount, capital_date, source, payment_mode, transaction_id, note } = req.body;

    let updateSource = source || existing.source;
    try {
      await db.query(
        `UPDATE capital SET title = ?, amount = ?, capital_date = ?, source = ?, payment_mode = ?, transaction_id = ?, note = ?
         WHERE id = ?`,
        [
          title !== undefined ? title : existing.title,
          amount !== undefined ? parseFloat(amount) : existing.amount,
          capital_date || existing.capital_date,
          updateSource,
          payment_mode || existing.payment_mode,
          transaction_id !== undefined ? transaction_id : existing.transaction_id,
          note !== undefined ? note : existing.note,
          req.params.id
        ]
      );
    } catch (updateErr) {
      if (updateSource === 'Other Credits') {
        await db.query(
          `UPDATE capital SET title = ?, amount = ?, capital_date = ?, source = ?, payment_mode = ?, transaction_id = ?, note = ?
           WHERE id = ?`,
          [
            title !== undefined ? title : existing.title,
            amount !== undefined ? parseFloat(amount) : existing.amount,
            capital_date || existing.capital_date,
            'Other',
            payment_mode || existing.payment_mode,
            transaction_id !== undefined ? transaction_id : existing.transaction_id,
            note !== undefined ? note : existing.note,
            req.params.id
          ]
        );
      } else {
        throw updateErr;
      }
    }

    const [updated] = await db.query(
      `SELECT c.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM capital c LEFT JOIN users u ON u.id = c.created_by WHERE c.id = ?`,
      [req.params.id]
    );
    return res.json(updated[0]);
  } catch (err) {
    console.error('Capital update error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── DELETE /api/capital/:id (soft delete) ────────────────────────────────────
exports.remove = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM capital WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Capital entry not found' });

    await db.query('UPDATE capital SET deleted = 1 WHERE id = ?', [req.params.id]);
    return res.json({ message: 'Capital entry deleted' });
  } catch (err) {
    console.error('Capital delete error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/capital/summary/totals — For P&L ───────────────────────────────
// Query: month=YYYY-MM|all, date_from=YYYY-MM-DD, date_to=YYYY-MM-DD
// The effective period is the intersection of month and date_from/date_to.
// Opening balance = everything before the period start (0 when there is no start).
exports.totals = async (req, res) => {
  try {
    const { month, date_from, date_to } = req.query;
    const excludeCash = req.query.exclude_cash === '1' || req.query.exclude_cash === 'true';
    const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

    let start = null;
    let end = null;
    if (month && month !== 'all' && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      start = `${month}-01`;
      end = `${month}-${String(lastDay).padStart(2, '0')}`;
    }
    if (isDate(date_from) && (!start || date_from > start)) start = date_from;
    if (isDate(date_to) && (!end || date_to < end)) end = date_to;

    const isAll = !start && !end;
    const emptyRange = start && end && start > end; // e.g. month and dates do not overlap

    // Sum a table's amount column within the period, or before the period start.
    const cashSql = (payCol) => (excludeCash && payCol ? ` AND ${payCol} <> 'Cash'` : '');
    const sumIn = async (table, col, amountCol = 'amount', payCol = 'payment_mode') => {
      if (emptyRange) return 0;
      let sql = `SELECT COALESCE(SUM(${amountCol}), 0) AS total FROM ${table} WHERE deleted = 0${cashSql(payCol)}`;
      const params = [];
      if (start) { sql += ` AND ${col} >= ?`; params.push(start); }
      if (end)   { sql += ` AND ${col} <= ?`; params.push(end); }
      const [rows] = await db.query(sql, params);
      return parseFloat(rows[0].total || 0);
    };
    const sumBefore = async (table, col, amountCol = 'amount', payCol = 'payment_mode') => {
      if (!start) return 0;
      const [rows] = await db.query(
        `SELECT COALESCE(SUM(${amountCol}), 0) AS total FROM ${table} WHERE deleted = 0${cashSql(payCol)} AND ${col} < ?`,
        [start]
      );
      return parseFloat(rows[0].total || 0);
    };
    const safe = async (fn) => { try { return await fn(); } catch (_) { return 0; } };

    // Income: all-time uses invoices.paid_amount; a period uses invoice_payments (fallback invoices.bill_date)
    let total_income;
    if (isAll && !excludeCash) {
      const [r] = await db.query(`SELECT COALESCE(SUM(paid_amount), 0) AS t FROM invoices WHERE deleted = 0 AND paid_amount > 0`);
      total_income = parseFloat(r[0].t || 0);
    } else {
      try { total_income = await sumIn('invoice_payments', 'payment_date', 'amount', 'payment_method'); }
      catch (_) { total_income = await sumIn('invoices', 'bill_date', 'paid_amount', null); }
    }
    let prevIncome = 0;
    if (start) {
      try { prevIncome = await sumBefore('invoice_payments', 'payment_date', 'amount', 'payment_method'); }
      catch (_) { prevIncome = await sumBefore('invoices', 'bill_date', 'paid_amount', null); }
    }

    const total_capital = await sumIn('capital', 'capital_date');
    const total_expenses = await sumIn('expenses', 'expense_date');
    const total_withdrawals = await sumIn('withdrawals', 'withdrawal_date');
    const total_loans = await safe(() => sumIn('loans', 'loan_date'));
    const total_other_credits = await safe(() => sumIn('other_credits', 'credit_date'));
    const total_withdrawal_returns = await safe(() => sumIn('withdrawal_returns', 'return_date'));

    const total_credit = total_capital + total_income + total_loans + total_other_credits + total_withdrawal_returns;
    const total_debit = total_expenses;
    const month_net = total_credit - total_debit;

    let opening_balance = 0;
    if (start) {
      const prevCap = await sumBefore('capital', 'capital_date');
      const prevExp = await sumBefore('expenses', 'expense_date');
      const prevLoan = await safe(() => sumBefore('loans', 'loan_date'));
      const prevCred = await safe(() => sumBefore('other_credits', 'credit_date'));
      const prevRet = await safe(() => sumBefore('withdrawal_returns', 'return_date'));
      opening_balance = (prevCap + prevIncome + prevLoan + prevCred + prevRet) - prevExp;
    }
    const closing_balance = opening_balance + total_credit - total_debit;

    return res.json({
      selected_month: month || 'all',
      period_start: start,
      period_end: end,
      opening_balance,
      total_credit,
      total_debit,
      closing_balance,
      net_balance: closing_balance,
      total_capital,
      total_income,
      total_loans,
      total_other_credits,
      total_withdrawal_returns,
      total_expenses,
      total_withdrawals,
      month_net
    });
  } catch (err) {
    console.error('Capital totals error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
