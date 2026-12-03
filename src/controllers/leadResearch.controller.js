const db = require('../config/db');
const A = require('../helpers/leadAccess');

// Research points are free-text findings about a lead. They are separate from the Talk (SWOT) points.

const SELECT_POINT = `
  SELECT r.*, CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
    FROM lead_research_points r
    LEFT JOIN users u ON u.id = r.created_by`;

async function loadLead(req, res) {
  const [rows] = await db.query('SELECT * FROM leads WHERE id = ? AND deleted = 0', [req.params.id]);
  if (!rows.length) { res.status(404).json({ message: 'Lead not found' }); return null; }
  if (!(await A.canViewLead(req.user, rows[0]))) { res.status(403).json({ message: 'Access denied' }); return null; }
  return rows[0];
}

/** GET /api/leads/:id/research-points */
exports.list = async (req, res) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    const [points] = await db.query(`${SELECT_POINT} WHERE r.lead_id = ? ORDER BY r.created_at ASC, r.id ASC`, [lead.id]);
    return res.json({
      points,
      needed: A.RESEARCH_POINTS_REQUIRED,
      required: A.isResearchRequired(lead, await A.getResearchGateFrom()),
    });
  } catch (err) {
    console.error('Lead research list error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** POST /api/leads/:id/research-points  Body: { point } */
exports.add = async (req, res) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    const point = String(req.body.point || '').trim();
    if (!point) return res.status(400).json({ message: 'Point is required' });

    const [result] = await db.query(
      'INSERT INTO lead_research_points (lead_id, point, created_by) VALUES (?, ?, ?)',
      [lead.id, point, req.user.id]
    );
    const [rows] = await db.query(`${SELECT_POINT} WHERE r.id = ?`, [result.insertId]);
    return res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Lead research add error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** PUT /api/leads/:id/research-points/:pointId  Body: { point } */
exports.update = async (req, res) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    const point = String(req.body.point || '').trim();
    if (!point) return res.status(400).json({ message: 'Point text is required' });

    const [result] = await db.query(
      'UPDATE lead_research_points SET point = ? WHERE id = ? AND lead_id = ?',
      [point, req.params.pointId, lead.id]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Research point not found' });
    const [rows] = await db.query(`${SELECT_POINT} WHERE r.id = ?`, [req.params.pointId]);
    return res.json(rows[0]);
  } catch (err) {
    console.error('Lead research update error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

/** DELETE /api/leads/:id/research-points/:pointId */
exports.remove = async (req, res) => {
  try {
    const lead = await loadLead(req, res);
    if (!lead) return;
    const [result] = await db.query(
      'DELETE FROM lead_research_points WHERE id = ? AND lead_id = ?',
      [req.params.pointId, lead.id]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Research point not found' });
    return res.json({ message: 'Research point deleted' });
  } catch (err) {
    console.error('Lead research delete error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
