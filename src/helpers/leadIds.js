const db = require('../config/db');

/**
 * Lead ID, client code and the one way to mark a lead as Won.
 * Shared by the leads controller, the live Google Sheet importer and the legacy sheet sync.
 */

// ─── Financial year key (Apr–Mar), e.g. "2627" for FY 2026-27 ────────────────
function getFinancialYearKey(date) {
  const month = date.getMonth() + 1;
  const year = date.getFullYear();
  const fyStart = month >= 4 ? year : year - 1;
  const fyEnd = fyStart + 1;
  return `${String(fyStart).slice(-2)}${String(fyEnd).slice(-2)}`;
}

/** Increment and read the counter on ONE connection. The row stays locked until that transaction ends. */
async function nextLeadSeq(conn, fyKey) {
  await conn.query(
    `INSERT INTO lead_id_sequence (ym_key, last_seq) VALUES (?, 1)
     ON DUPLICATE KEY UPDATE last_seq = last_seq + 1`,
    [fyKey]
  );
  const [rows] = await conn.query('SELECT last_seq FROM lead_id_sequence WHERE ym_key = ?', [fyKey]);
  return rows[0].last_seq;
}

/**
 * LD-YYMMDD-###. Two leads created at the same moment can no longer get the same number:
 * the increment and the read run in one transaction on one connection, so the counter row is
 * locked between them. (Before, the read ran on a different pool connection and could see
 * another request's increment.)
 * Pass `connection` only when the caller already holds a transaction; otherwise leave it null.
 */
async function generateLeadId(connection, customDate) {
  const now = customDate ? new Date(customDate) : new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const fyKey = getFinancialYearKey(now);
  const prefix = `LD-${yy}${mm}${dd}`;

  if (connection) {
    const seq = await nextLeadSeq(connection, fyKey);
    return `${prefix}-${String(seq).padStart(3, '0')}`;
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const seq = await nextLeadSeq(conn, fyKey);
    await conn.commit();
    return `${prefix}-${String(seq).padStart(3, '0')}`;
  } catch (err) {
    try { await conn.rollback(); } catch (e) { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
}

/** Next AFXCL### code. Call only while holding the client-code lock (see markLeadWon). */
async function nextClientCode(conn) {
  const [rows] = await conn.query(
    `SELECT MAX(CAST(SUBSTRING(client_code, 6) AS UNSIGNED)) AS max_seq
       FROM leads WHERE client_code IS NOT NULL AND client_code LIKE 'AFXCL%'`
  );
  return `AFXCL${String((rows[0]?.max_seq || 0) + 1).padStart(3, '0')}`;
}

/**
 * The single way a lead becomes Won (client).
 * Sets stage and status to Won, hot, score 5, gives it a client code if it has none, and records
 * the conversion date the first time. A named database lock makes the code unique when two
 * leads are converted at once. Returns the client code, or null when the lead does not exist.
 */
async function markLeadWon(leadId) {
  const conn = await db.getConnection();
  let locked = false;
  try {
    const [[lock]] = await conn.query("SELECT GET_LOCK('afx_client_code', 10) AS ok");
    if (Number(lock.ok) !== 1) throw new Error('Could not reserve a client code. Please try again.');
    locked = true;

    const [rows] = await conn.query('SELECT client_code FROM leads WHERE id = ? AND deleted = 0', [leadId]);
    if (!rows.length) return null;

    const code = rows[0].client_code || (await nextClientCode(conn));
    await conn.query(
      `UPDATE leads
          SET lead_stage = 'Won', status = 'Won', temperature = 'hot', lead_score = 5,
              client_code = ?, converted_at = COALESCE(converted_at, NOW())
        WHERE id = ?`,
      [code, leadId]
    );
    return code;
  } finally {
    if (locked) {
      try { await conn.query("SELECT RELEASE_LOCK('afx_client_code')"); } catch (e) { /* lock ends with the connection anyway */ }
    }
    conn.release();
  }
}

module.exports = { generateLeadId, markLeadWon, getFinancialYearKey };
