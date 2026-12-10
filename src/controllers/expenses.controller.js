const db = require('../config/db');
const { uploadToCloudinary, deleteFromCloudinary, extractPublicId } = require('../config/cloudinary');

// ─── GET /api/expenses ────────────────────────────────────────────────────────
exports.list = async (req, res) => {
  try {
    const { expense_type, category, search } = req.query;
    let where = 'e.deleted = 0';
    const params = [];

    if (expense_type) { where += ' AND e.expense_type = ?'; params.push(expense_type); }
    if (category) { where += ' AND e.category = ?'; params.push(category); }
    if (search) {
      where += ' AND (e.title LIKE ? OR e.vendor_name LIKE ? OR l.name LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s);
    }

    const [rows] = await db.query(
      `SELECT e.*,
              l.name AS client_name,
              l.business_name AS client_business,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM expenses e
       LEFT JOIN leads l ON l.id = e.client_id
       LEFT JOIN users u ON u.id = e.created_by
       WHERE ${where}
       ORDER BY e.expense_date DESC, e.created_at DESC`,
      params
    );

    // Summary
    const summary = {
      total_count: rows.length,
      total_amount: rows.reduce((sum, r) => sum + parseFloat(r.amount || 0), 0),
      client_count: rows.filter(r => r.expense_type === 'client').length,
      team_member_count: rows.filter(r => r.expense_type === 'team_member').length,
      company_count: rows.filter(r => r.expense_type === 'company').length,
    };

    return res.json({ expenses: rows, summary });
  } catch (err) {
    console.error('Expenses list error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/expenses/:id ────────────────────────────────────────────────────
exports.getOne = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT e.*,
              l.name AS client_name,
              l.business_name AS client_business,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM expenses e
       LEFT JOIN leads l ON l.id = e.client_id
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.id = ? AND e.deleted = 0`,
      [req.params.id]
    );

    if (rows.length === 0) return res.status(404).json({ message: 'Expense not found' });
    return res.json(rows[0]);
  } catch (err) {
    console.error('Expense getOne error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/expenses ───────────────────────────────────────────────────────
exports.create = async (req, res) => {
  try {
    const {
      title, expense_date, expense_type, client_id, project_id,
      category, other_category, vendor_name, amount, payment_mode, transaction_id, bank_name, remarks, quantity
    } = req.body;

    if (!title || !vendor_name) {
      return res.status(400).json({ message: 'Title and vendor name are required' });
    }

    // Handle file upload
    let bill_copy = null;
    if (req.file) {
      // Use 'raw' for PDFs/documents so they can be directly downloaded, 'image' for images
      const isImage = /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(req.file.originalname);
      const resourceType = isImage ? 'image' : 'raw';
      const { url } = await uploadToCloudinary(req.file.buffer, 'crm/expenses', resourceType);
      bill_copy = url;
    }

    // Generate expense_id_code: EXP-YYMM-###
    // Prefix uses the expense date for reference, but sequence never resets (global across all months)
    const expDate = expense_date ? new Date(expense_date) : new Date();
    const eyy = String(expDate.getFullYear()).slice(-2);
    const emm = String(expDate.getMonth() + 1).padStart(2, '0');
    const expPrefix = `EXP-${eyy}${emm}`;
    const [lastExp] = await db.query(
      `SELECT expense_id_code FROM expenses WHERE expense_id_code LIKE 'EXP-%' ORDER BY id DESC LIMIT 1`
    );
    let expSeq = 1;
    if (lastExp.length > 0 && lastExp[0].expense_id_code) {
      const parts = lastExp[0].expense_id_code.split('-');
      expSeq = parseInt(parts[parts.length - 1], 10) + 1;
    }
    const expense_id_code = `${expPrefix}-${String(expSeq).padStart(3, '0')}`;

    const [result] = await db.query(
      `INSERT INTO expenses (expense_id_code, title, expense_date, expense_type, client_id, project_id, category, other_category, vendor_name, amount, quantity, payment_mode, transaction_id, bank_name, remarks, bill_copy, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        expense_id_code,
        title,
        expense_date || new Date().toISOString().split('T')[0],
        expense_type || 'company',
        client_id || null,
        project_id || null,
        category || 'Miscellaneous expense',
        other_category || null,
        vendor_name,
        parseFloat(amount || 0),
        quantity ? parseInt(quantity, 10) : null,
        payment_mode || 'Cash',
        transaction_id || null,
        payment_mode === 'Bank' || payment_mode === 'UPI' ? (bank_name || null) : null,
        remarks || null,
        bill_copy,
        req.user.id
      ]
    );

    const [created] = await db.query(
      `SELECT e.*, l.name AS client_name, l.business_name AS client_business,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM expenses e
       LEFT JOIN leads l ON l.id = e.client_id
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.id = ?`,
      [result.insertId]
    );
    res.emitSocket('expenses:created', created[0]);
    return res.status(201).json(created[0]);
  } catch (err) {
    console.error('Expense create error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── PUT /api/expenses/:id ────────────────────────────────────────────────────
exports.update = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM expenses WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Expense not found' });

    const existing = rows[0];
    const {
      title, expense_date, expense_type, client_id, project_id,
      category, other_category, vendor_name, amount, payment_mode, transaction_id, bank_name, remarks, quantity
    } = req.body;

    // Handle file upload — delete old from Cloudinary, upload new
    let bill_copy = existing.bill_copy;
    if (req.file) {
      if (existing.bill_copy) {
        const oldPublicId = extractPublicId(existing.bill_copy);
        // Try deleting from both resource types since old files may be 'image' or 'raw'
        if (oldPublicId) {
          await deleteFromCloudinary(oldPublicId, 'raw');
          await deleteFromCloudinary(oldPublicId, 'image');
        }
      }
      const isImage = /\.(jpg|jpeg|png|gif|webp|svg)$/i.test(req.file.originalname);
      const resourceType = isImage ? 'image' : 'raw';
      const { url } = await uploadToCloudinary(req.file.buffer, 'crm/expenses', resourceType);
      bill_copy = url;
    }

    await db.query(
      `UPDATE expenses SET
        title = ?, expense_date = ?, expense_type = ?, client_id = ?, project_id = ?,
        category = ?, other_category = ?, vendor_name = ?, amount = ?, quantity = ?, payment_mode = ?, transaction_id = ?, bank_name = ?, remarks = ?, bill_copy = ?
       WHERE id = ?`,
      [
        title !== undefined ? title : existing.title,
        expense_date || existing.expense_date,
        expense_type || existing.expense_type,
        expense_type === 'client' ? (client_id || existing.client_id) : null,
        expense_type === 'client' ? (project_id || existing.project_id) : null,
        category || existing.category,
        other_category !== undefined ? (other_category || null) : existing.other_category,
        vendor_name !== undefined ? vendor_name : existing.vendor_name,
        amount !== undefined ? parseFloat(amount) : existing.amount,
        quantity !== undefined ? (quantity ? parseInt(quantity, 10) : null) : existing.quantity,
        payment_mode || existing.payment_mode,
        transaction_id !== undefined ? (transaction_id || null) : existing.transaction_id,
        (payment_mode || existing.payment_mode) === 'Bank' || (payment_mode || existing.payment_mode) === 'UPI'
          ? (bank_name !== undefined ? (bank_name || null) : existing.bank_name)
          : null,
        remarks !== undefined ? (remarks || null) : existing.remarks,
        bill_copy,
        req.params.id
      ]
    );

    const [updated] = await db.query(
      `SELECT e.*, l.name AS client_name, l.business_name AS client_business,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM expenses e
       LEFT JOIN leads l ON l.id = e.client_id
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.id = ?`,
      [req.params.id]
    );
    res.emitSocket('expenses:updated', updated[0]);
    return res.json(updated[0]);
  } catch (err) {
    console.error('Expense update error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── DELETE /api/expenses/:id (soft delete) ───────────────────────────────────
exports.remove = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM expenses WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Expense not found' });

    await db.query('UPDATE expenses SET deleted = 1 WHERE id = ?', [req.params.id]);
    res.emitSocket('expenses:deleted', { id: req.params.id });
    return res.json({ message: 'Expense deleted' });
  } catch (err) {
    console.error('Expense delete error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/expenses/custom-categories ──────────────────────────────────────
exports.getCustomCategories = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT DISTINCT other_category FROM expenses WHERE other_category IS NOT NULL AND other_category != '' AND deleted = 0 ORDER BY other_category ASC`
    );
    const categories = rows.map(r => r.other_category);
    return res.json({ categories });
  } catch (err) {
    console.error('Custom categories error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── GET /api/expenses/vendors ────────────────────────────────────────────────
exports.getVendors = async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT vendor_name, COUNT(*) as usage_count,
              MAX(category) as last_category,
              MAX(payment_mode) as last_payment_mode
       FROM expenses
       WHERE vendor_name IS NOT NULL AND vendor_name != '' AND deleted = 0
       GROUP BY vendor_name
       ORDER BY usage_count DESC, vendor_name ASC`
    );
    return res.json({ vendors: rows });
  } catch (err) {
    console.error('Expenses vendors error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};

// ─── POST /api/expenses/export-zip ────────────────────────────────────────────
// Body: { ids: number[] } — builds a ZIP containing Expenses.xlsx and a files/
// folder with every attached bill. Excel attachment cells link to files/<name>.
exports.exportZip = async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const JSZip = require('jszip');

    const ids = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.map(n => parseInt(n, 10)).filter(Number.isInteger))]
      : [];
    if (ids.length === 0) return res.status(400).json({ message: 'No expenses selected' });
    if (ids.length > 2000) return res.status(400).json({ message: 'Too many expenses (max 2000)' });

    const [found] = await db.query(
      `SELECT e.*, l.name AS client_name, l.business_name AS client_business,
              CONCAT(u.first_name, ' ', u.last_name) AS created_by_name
       FROM expenses e
       LEFT JOIN leads l ON l.id = e.client_id
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.deleted = 0 AND e.id IN (?)`,
      [ids]
    );
    const byId = new Map(found.map(r => [r.id, r]));
    const expenses = ids.map(id => byId.get(id)).filter(Boolean); // keep on-screen order
    if (expenses.length === 0) return res.status(404).json({ message: 'No expenses found' });

    // Download attachments (limited concurrency)
    const safe = (s) => String(s || '').replace(/[^\w.\- ]+/g, '_').trim().slice(0, 60) || 'bill';
    const usedNames = new Set();
    const zip = new JSZip();
    const fileInfo = new Map(); // expense id -> { name } | { failed: true }

    const withBill = expenses.filter(e => e.bill_copy);
    let cursor = 0;
    const worker = async () => {
      while (cursor < withBill.length) {
        const exp = withBill[cursor++];
        try {
          const urlPath = new URL(exp.bill_copy).pathname;
          const ext = (urlPath.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
          let name = `${safe(exp.expense_id_code || `EXP-${exp.id}`)}_${safe(exp.title)}.${ext}`;
          let n = 1;
          while (usedNames.has(name.toLowerCase())) name = name.replace(/(\.\w+)$/, `_${n++}$1`);
          usedNames.add(name.toLowerCase());

          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 30000);
          const r = await fetch(exp.bill_copy, { signal: ctrl.signal });
          clearTimeout(timer);
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          zip.file(`files/${name}`, Buffer.from(await r.arrayBuffer()));
          fileInfo.set(exp.id, { name });
        } catch (e) {
          console.error(`Export: failed to fetch bill for expense ${exp.id}:`, e.message);
          fileInfo.set(exp.id, { failed: true });
        }
      }
    };
    await Promise.all(Array.from({ length: 5 }, worker));

    // Build the Excel sheet
    const typeLabel = { client: 'Client', team_member: 'Team Member', company: 'Company' };
    const fmtDate = (d) => {
      if (!d) return '';
      const s = d instanceof Date ? d.toISOString().split('T')[0] : String(d).split('T')[0];
      const [y, m, day] = s.split('-');
      return `${day}-${m}-${y}`;
    };
    const headers = [
      'Expense ID', 'Title', 'Date', 'Type', 'Category', 'Vendor', 'Client',
      'Amount (INR)', 'Payment Mode', 'Transaction ID', 'Bank', 'Remarks',
      'Created By', 'Attachment',
    ];
    const rows = expenses.map(exp => {
      const info = fileInfo.get(exp.id);
      let attachment = 'No Attachment';
      if (exp.bill_copy) attachment = info?.name ? info.name : 'Download failed (see online link)';
      return [
        exp.expense_id_code || '', exp.title || '', fmtDate(exp.expense_date),
        typeLabel[exp.expense_type] || exp.expense_type || '',
        exp.category === 'Other' && exp.other_category ? exp.other_category : (exp.category || ''),
        exp.vendor_name || '', exp.client_business || exp.client_name || '',
        parseFloat(exp.amount || 0), exp.payment_mode || '', exp.transaction_id || '',
        exp.bank_name || '', exp.remarks || '', exp.created_by_name || '', attachment,
      ];
    });
    const total = expenses.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
    rows.push([]);
    rows.push(['', '', '', '', '', '', 'Total', total]);

    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    const attachCol = headers.length - 1;
    expenses.forEach((exp, i) => {
      const info = fileInfo.get(exp.id);
      if (!exp.bill_copy) return;
      const addr = XLSX.utils.encode_cell({ r: i + 1, c: attachCol });
      if (!ws[addr]) return;
      ws[addr].l = info?.name
        ? { Target: `files/${info.name}`, Tooltip: 'Open attached file' }
        : { Target: exp.bill_copy, Tooltip: 'Open online' };
    });
    ws['!cols'] = [14, 30, 12, 14, 20, 22, 22, 14, 14, 20, 16, 30, 20, 40].map(wch => ({ wch }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Expenses');
    zip.file('Expenses.xlsx', XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' }));

    const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const stamp = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="Expenses_${stamp}.zip"`);
    res.setHeader('Content-Length', out.length);
    return res.end(out);
  } catch (err) {
    console.error('Expenses export-zip error:', err);
    return res.status(500).json({ message: 'Failed to build export' });
  }
};

// ─── GET /api/expenses/:id/download — proxy download bill ─────────────────────
exports.downloadBill = async (req, res) => {
  try {
    const [rows] = await db.query('SELECT bill_copy, title FROM expenses WHERE id = ? AND deleted = 0', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ message: 'Expense not found' });

    const { bill_copy, title } = rows[0];
    if (!bill_copy) return res.status(404).json({ message: 'No bill attached' });

    // Fetch the file from Cloudinary
    const https = require('https');
    const url = new URL(bill_copy);
    
    https.get(url, (fileRes) => {
      if (fileRes.statusCode !== 200) {
        return res.status(502).json({ message: 'Failed to fetch file from storage' });
      }

      // Determine filename and content type
      const ext = bill_copy.split('.').pop().toLowerCase();
      const mimeTypes = {
        pdf: 'application/pdf',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        gif: 'image/gif',
        webp: 'image/webp',
      };
      const contentType = mimeTypes[ext] || 'application/octet-stream';
      const filename = `${title || 'bill'}.${ext}`;

      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      
      fileRes.pipe(res);
    }).on('error', (err) => {
      console.error('Bill download error:', err);
      return res.status(500).json({ message: 'Failed to download file' });
    });
  } catch (err) {
    console.error('Bill download error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
};
