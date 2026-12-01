const photoStorage = require("./storage");

const MAX_ATTACHMENTS = 3;

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function attachmentCountForRow(row) {
  const fromTable = Number(row.attachment_count);
  if (Number.isFinite(fromTable) && fromTable > 0) return fromTable;
  if (row.payment_receipt_url || row.attachment_url) return 1;
  return 0;
}

function entryToPublic(row) {
  const attachmentCount = attachmentCountForRow(row);
  return {
    id: String(row.id),
    type: row.entry_type,
    source: row.source,
    amount: roundMoney(row.amount),
    description: row.description || "",
    occurredAt: row.occurred_at,
    hasAttachment: attachmentCount > 0,
    attachmentCount,
    registrationId: row.registration_number || "",
    paymentGateway: row.gateway || ""
  };
}

function entryToAdmin(row) {
  return {
    ...entryToPublic(row),
    registrationId: row.registration_number || "",
    attachmentUrl: row.attachment_url || "",
    createdAt: row.created_at,
    editable: row.source === "manual"
  };
}

async function fetchEntryWithContext(query, tournamentId, entryId) {
  const result = await query(
    `SELECT e.*, r.registration_number,
            pay.receipt_url AS payment_receipt_url, pay.gateway,
            (SELECT COUNT(*)::int FROM ledger_entry_attachments a WHERE a.ledger_entry_id = e.id) AS attachment_count
     FROM ledger_entries e
     LEFT JOIN registrations r ON r.id = e.registration_id
     LEFT JOIN payments pay ON pay.registration_id = r.id
     WHERE e.tournament_id = $1 AND e.id = $2`,
    [tournamentId, entryId]
  );
  return result.rows[0] || null;
}

async function listAttachmentUrls(query, entryId) {
  const result = await query(
    `SELECT url FROM ledger_entry_attachments
     WHERE ledger_entry_id = $1
     ORDER BY display_order ASC, id ASC`,
    [entryId]
  );
  return result.rows.map((row) => row.url);
}

async function resolveAttachmentUrl(query, row, index) {
  const idx = Number.isFinite(Number(index)) ? Number(index) : 0;
  if (!row) return "";
  if (row.source === "registration" || row.source === "registration_reversal") {
    if (idx !== 0) return "";
    return row.payment_receipt_url || row.attachment_url || "";
  }
  const urls = await listAttachmentUrls(query, row.id);
  if (urls[idx]) return urls[idx];
  if (idx === 0 && row.attachment_url) return row.attachment_url;
  return "";
}

async function saveEntryAttachments(query, tournamentId, entryId, files) {
  if (!files || !files.length) return;
  if (files.length > MAX_ATTACHMENTS) {
    throw new Error("At most " + MAX_ATTACHMENTS + " receipts allowed");
  }
  const existing = await query(
    "SELECT COUNT(*)::int AS c FROM ledger_entry_attachments WHERE ledger_entry_id = $1",
    [entryId]
  );
  const already = existing.rows[0] ? Number(existing.rows[0].c) : 0;
  if (already + files.length > MAX_ATTACHMENTS) {
    const left = MAX_ATTACHMENTS - already;
    throw new Error(
      left <= 0
        ? "This entry already has " + MAX_ATTACHMENTS + " receipts"
        : "You can add at most " + left + " more receipt(s)"
    );
  }
  let order = already;
  for (const file of files) {
    const url = await photoStorage.saveLedgerAttachment(tournamentId, entryId, file);
    await query(
      `INSERT INTO ledger_entry_attachments (ledger_entry_id, url, display_order) VALUES ($1, $2, $3)`,
      [entryId, url, order]
    );
    order += 1;
  }
  const first = await query(
    `SELECT url FROM ledger_entry_attachments
     WHERE ledger_entry_id = $1
     ORDER BY display_order ASC, id ASC
     LIMIT 1`,
    [entryId]
  );
  if (first.rows[0]) {
    await query("UPDATE ledger_entries SET attachment_url = $2 WHERE id = $1", [entryId, first.rows[0].url]);
  }
}

async function ensureRegistrationCredit(query, slug, registrationId) {
  if (!registrationId) return null;
  const loaded = await query(
    `SELECT r.id, r.tournament_id, r.registration_number, r.category,
            pay.amount, pay.receipt_url, pay.paid_at, pay.payment_status, pay.gateway,
            r.participant_name, p.full_name
     FROM registrations r
     JOIN tournaments t ON t.id = r.tournament_id
     JOIN players p ON p.id = r.player_id
     LEFT JOIN payments pay ON pay.registration_id = r.id
     WHERE r.id = $1 AND t.slug = $2`,
    [registrationId, slug]
  );
  const row = loaded.rows[0];
  if (!row || row.payment_status !== "PAID") return null;

  const existing = await query(
    `SELECT id FROM ledger_entries
     WHERE tournament_id = $1 AND registration_id = $2 AND source = 'registration'`,
    [row.tournament_id, row.id]
  );
  if (existing.rows[0]) {
    if (row.receipt_url) {
      await query(
        `UPDATE ledger_entries
         SET attachment_url = $2
         WHERE id = $1 AND (attachment_url IS NULL OR attachment_url = '')`,
        [existing.rows[0].id, row.receipt_url]
      );
    }
    return existing.rows[0].id;
  }

  const category = row.category ? ` (${row.category})` : "";
  const displayName = String(row.participant_name || "").trim() || row.full_name || "Player";
  const description = `Registration — ${displayName}${category}`;
  const amount = roundMoney(row.amount);
  const occurredAt = row.paid_at || new Date();
  const attachmentUrl = row.receipt_url || "";

  const inserted = await query(
    `INSERT INTO ledger_entries (
       tournament_id, entry_type, source, registration_id, amount, description,
       occurred_at, attachment_url
     ) VALUES ($1, 'credit', 'registration', $2, $3, $4, $5, $6)
     RETURNING id`,
    [row.tournament_id, row.id, amount, description, occurredAt, attachmentUrl || null]
  );
  return inserted.rows[0].id;
}

async function syncPaidRegistrations(query, tournamentId) {
  const result = await query(
    `SELECT r.id AS registration_id, t.slug
     FROM registrations r
     JOIN tournaments t ON t.id = r.tournament_id
     JOIN payments pay ON pay.registration_id = r.id
     WHERE r.tournament_id = $1 AND pay.payment_status = 'PAID'`,
    [tournamentId]
  );
  let added = 0;
  for (const row of result.rows) {
    const before = await query(
      `SELECT id FROM ledger_entries
       WHERE tournament_id = $1 AND registration_id = $2 AND source = 'registration'`,
      [tournamentId, row.registration_id]
    );
    if (before.rows[0]) continue;
    await ensureRegistrationCredit(query, row.slug, row.registration_id);
    added += 1;
  }
  return added;
}

async function reverseRegistrationCredit(query, tournamentId, registrationId) {
  if (!registrationId) return null;

  const existingReversal = await query(
    `SELECT id FROM ledger_entries
     WHERE tournament_id = $1 AND registration_id = $2 AND source = 'registration_reversal'`,
    [tournamentId, registrationId]
  );
  if (existingReversal.rows[0]) return existingReversal.rows[0].id;

  const reg = await query(
    `SELECT r.registration_number, r.category, r.participant_name, p.full_name,
            pay.payment_status, pay.amount
     FROM registrations r
     JOIN players p ON p.id = r.player_id
     LEFT JOIN payments pay ON pay.registration_id = r.id
     WHERE r.id = $1 AND r.tournament_id = $2`,
    [registrationId, tournamentId]
  );
  const regRow = reg.rows[0];
  if (!regRow || regRow.payment_status !== "PAID") return null;

  const credit = await query(
    `SELECT amount, description FROM ledger_entries
     WHERE tournament_id = $1 AND registration_id = $2 AND source = 'registration'`,
    [tournamentId, registrationId]
  );
  const creditRow = credit.rows[0];
  const amount = roundMoney(creditRow ? creditRow.amount : regRow.amount);
  if (amount <= 0) return null;

  let description;
  if (creditRow && creditRow.description) {
    description = `Reversal — ${creditRow.description}`;
  } else {
    const category = regRow.category ? ` (${regRow.category})` : "";
    const displayName = String(regRow.participant_name || "").trim() || regRow.full_name || "Player";
    description = `Reversal — Registration removed — ${displayName}${category} · ${regRow.registration_number}`;
  }

  const inserted = await query(
    `INSERT INTO ledger_entries (
       tournament_id, entry_type, source, registration_id, amount, description, occurred_at
     ) VALUES ($1, 'debit', 'registration_reversal', $2, $3, $4, NOW())
     RETURNING id`,
    [tournamentId, registrationId, amount, description]
  );
  return inserted.rows[0].id;
}

async function reverseAllPaidRegistrations(query, tournamentId) {
  const result = await query(
    `SELECT r.id
     FROM registrations r
     JOIN payments pay ON pay.registration_id = r.id
     WHERE r.tournament_id = $1 AND pay.payment_status = 'PAID'`,
    [tournamentId]
  );
  let count = 0;
  for (const row of result.rows) {
    const id = await reverseRegistrationCredit(query, tournamentId, row.id);
    if (id) count += 1;
  }
  return count;
}

async function listEntries(query, tournamentId) {
  const result = await query(
    `SELECT e.*, r.registration_number, pay.gateway, pay.receipt_url AS payment_receipt_url,
            (SELECT COUNT(*)::int FROM ledger_entry_attachments a WHERE a.ledger_entry_id = e.id) AS attachment_count
     FROM ledger_entries e
     LEFT JOIN registrations r ON r.id = e.registration_id
     LEFT JOIN payments pay ON pay.registration_id = r.id
     WHERE e.tournament_id = $1
     ORDER BY e.occurred_at DESC, e.id DESC`,
    [tournamentId]
  );
  return result.rows;
}

async function summarize(query, tournamentId) {
  const result = await query(
    `SELECT entry_type, COALESCE(SUM(amount), 0) AS total
     FROM ledger_entries
     WHERE tournament_id = $1
     GROUP BY entry_type`,
    [tournamentId]
  );
  let credits = 0;
  let debits = 0;
  result.rows.forEach((row) => {
    if (row.entry_type === "credit") credits = roundMoney(row.total);
    if (row.entry_type === "debit") debits = roundMoney(row.total);
  });
  return {
    credits,
    debits,
    balance: roundMoney(credits - debits)
  };
}

async function addManualEntry(query, tournamentId, adminId, fields, files) {
  const entryType = fields.entryType === "debit" ? "debit" : "credit";
  const amount = roundMoney(fields.amount);
  if (amount <= 0) throw new Error("Amount must be greater than zero");
  const description = String(fields.description || "").trim();
  if (description.length < 2) throw new Error("Description is required");
  const occurredAt = fields.occurredAt ? new Date(fields.occurredAt) : new Date();
  if (Number.isNaN(occurredAt.getTime())) throw new Error("Invalid date");

  const inserted = await query(
    `INSERT INTO ledger_entries (
       tournament_id, entry_type, source, amount, description, occurred_at, created_by_admin_id
     ) VALUES ($1, $2, 'manual', $3, $4, $5, $6)
     RETURNING id`,
    [tournamentId, entryType, amount, description, occurredAt, adminId || null]
  );
  const entryId = inserted.rows[0].id;
  const fileList = Array.isArray(files) ? files.filter(Boolean) : files ? [files] : [];
  if (fileList.length) {
    await saveEntryAttachments(query, tournamentId, entryId, fileList);
  }
  return entryId;
}

async function updateManualEntry(query, tournamentId, entryId, fields, files) {
  const row = await query(
    "SELECT id, source FROM ledger_entries WHERE id = $1 AND tournament_id = $2",
    [entryId, tournamentId]
  );
  if (!row.rows[0]) throw new Error("Entry not found");
  if (row.rows[0].source !== "manual") throw new Error("Only manual entries can be edited");

  const entryType = fields.entryType === "debit" ? "debit" : fields.entryType === "credit" ? "credit" : null;
  const amount = fields.amount != null ? roundMoney(fields.amount) : null;
  const description = fields.description != null ? String(fields.description).trim() : null;
  const occurredAt = fields.occurredAt ? new Date(fields.occurredAt) : null;

  if (amount != null && amount <= 0) throw new Error("Amount must be greater than zero");
  if (description != null && description.length < 2) throw new Error("Description is required");
  if (occurredAt && Number.isNaN(occurredAt.getTime())) throw new Error("Invalid date");

  await query(
    `UPDATE ledger_entries SET
       entry_type = COALESCE($3, entry_type),
       amount = COALESCE($4, amount),
       description = COALESCE($5, description),
       occurred_at = COALESCE($6, occurred_at)
     WHERE id = $1 AND tournament_id = $2`,
    [entryId, tournamentId, entryType, amount, description, occurredAt]
  );

  const fileList = Array.isArray(files) ? files.filter(Boolean) : files ? [files] : [];
  if (fileList.length) {
    await saveEntryAttachments(query, tournamentId, entryId, fileList);
  }
}

async function deleteManualEntry(query, tournamentId, entryId) {
  const row = await query(
    "SELECT source FROM ledger_entries WHERE id = $1 AND tournament_id = $2",
    [entryId, tournamentId]
  );
  if (!row.rows[0]) throw new Error("Entry not found");
  if (row.rows[0].source !== "manual") {
    throw new Error("Only manual entries can be deleted");
  }
  await query("DELETE FROM ledger_entries WHERE id = $1 AND tournament_id = $2", [entryId, tournamentId]);
}

module.exports = {
  MAX_ATTACHMENTS,
  entryToPublic,
  entryToAdmin,
  fetchEntryWithContext,
  resolveAttachmentUrl,
  ensureRegistrationCredit,
  reverseRegistrationCredit,
  reverseAllPaidRegistrations,
  syncPaidRegistrations,
  listEntries,
  summarize,
  addManualEntry,
  updateManualEntry,
  deleteManualEntry,
  roundMoney
};