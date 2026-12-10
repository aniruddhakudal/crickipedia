const { Writable } = require("stream");
const { finished } = require("stream/promises");
const ExcelJS = require("exceljs");
const { ZipArchive } = require("archiver");
const ledger = require("./ledger");
const photoStorage = require("./storage");

function safeFilePart(value, max) {
  const s = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (s || "file").slice(0, max || 48);
}

function entryTypeLabel(row) {
  if (row.source === "registration_reversal") return "Reversal";
  if (row.entry_type === "debit") return "Expense";
  return "Credit";
}

function extensionForFile(url, contentType) {
  const fromUrl = String(url || "").split("?")[0].toLowerCase();
  if (fromUrl.endsWith(".png")) return ".png";
  if (fromUrl.endsWith(".webp")) return ".webp";
  if (fromUrl.endsWith(".gif")) return ".gif";
  if (fromUrl.endsWith(".pdf")) return ".pdf";
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("png")) return ".png";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("pdf")) return ".pdf";
  return ".jpg";
}

async function allAttachmentUrls(query, row) {
  const count = Number(row.attachment_count);
  const hasCount = Number.isFinite(count) && count > 0;
  if (row.source === "registration" || row.source === "registration_reversal") {
    const url = row.payment_receipt_url || row.attachment_url || "";
    return url ? [url] : [];
  }
  const urls = await query(
    `SELECT url FROM ledger_entry_attachments
     WHERE ledger_entry_id = $1
     ORDER BY display_order ASC, id ASC`,
    [row.id]
  );
  if (urls.rows.length) return urls.rows.map((r) => r.url);
  if (row.attachment_url) return [row.attachment_url];
  if (!hasCount) return [];
  const out = [];
  for (let i = 0; i < Math.min(count, ledger.MAX_ATTACHMENTS); i += 1) {
    const url = await ledger.resolveAttachmentUrl(query, row, i);
    if (url) out.push(url);
  }
  return out;
}

async function buildTransactionsWorkbook(rows, summary, tournamentName) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Crickipedia";
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet("Summary");
  summarySheet.columns = [
    { header: "Item", key: "item", width: 28 },
    { header: "Amount (INR)", key: "amount", width: 16 }
  ];
  summarySheet.addRow({ item: "Tournament", amount: tournamentName || "" });
  summarySheet.addRow({ item: "Total credits", amount: summary.credits });
  summarySheet.addRow({ item: "Total expenses", amount: summary.debits });
  summarySheet.addRow({ item: "Balance", amount: summary.balance });
  summarySheet.getRow(1).font = { bold: true };

  const sheet = workbook.addWorksheet("Transactions");
  sheet.columns = [
    { header: "Date", key: "date", width: 14 },
    { header: "Description", key: "description", width: 42 },
    { header: "Type", key: "type", width: 14 },
    { header: "Amount (INR)", key: "amount", width: 14 },
    { header: "Entry ID", key: "entryId", width: 10 },
    { header: "Registration ID", key: "registrationId", width: 16 },
    { header: "Payment", key: "payment", width: 12 },
    { header: "Receipt file(s)", key: "receiptFiles", width: 36 }
  ];
  sheet.getRow(1).font = { bold: true };

  const sorted = rows.slice().sort((a, b) => {
    const ta = new Date(a.occurred_at).getTime();
    const tb = new Date(b.occurred_at).getTime();
    if (ta !== tb) return ta - tb;
    return Number(a.id) - Number(b.id);
  });

  sorted.forEach((row) => {
    const occurred = row.occurred_at ? new Date(row.occurred_at) : null;
    sheet.addRow({
      date: occurred && !Number.isNaN(occurred.getTime()) ? occurred : "",
      description: row.description || "",
      type: entryTypeLabel(row),
      amount: ledger.roundMoney(row.amount),
      entryId: row.id,
      registrationId: row.registration_number || "",
      payment: row.gateway === "RAZORPAY" ? "Online" : row.gateway || "",
      receiptFiles: row._exportReceiptPaths ? row._exportReceiptPaths.join("; ") : ""
    });
  });

  sheet.getColumn("date").numFmt = "dd-mmm-yyyy";
  sheet.getColumn("amount").numFmt = "#,##0.00";

  return workbook.xlsx.writeBuffer();
}

function toNodeBuffer(data) {
  if (!data) return Buffer.alloc(0);
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data);
}

async function buildZipBuffer(xlsxBuffer, rows) {
  const chunks = [];
  const sink = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk);
      callback();
    }
  });
  const archive = new ZipArchive({ zlib: { level: 6 } });
  archive.pipe(sink);
  archive.append(toNodeBuffer(xlsxBuffer), { name: "transactions.xlsx" });

  const seen = new Set();
  rows.forEach((row) => {
    (row._exportReceiptFile || []).forEach((item) => {
      if (seen.has(item.path)) return;
      seen.add(item.path);
      archive.append(toNodeBuffer(item.buffer), { name: item.path });
    });
  });

  await archive.finalize();
  await finished(sink);
  return Buffer.concat(chunks);
}

async function streamLedgerExport(res, query, tournamentId, meta) {
  const rows = await ledger.listEntries(query, tournamentId);
  const summary = await ledger.summarize(query, tournamentId);
  const slug = safeFilePart(meta.slug || "tournament", 48);
  const tournamentName = meta.name || slug;

  for (const row of rows) {
    const urls = await allAttachmentUrls(query, row);
    const receiptPaths = [];
    for (let i = 0; i < urls.length; i += 1) {
      const url = urls[i];
      const file = await photoStorage.streamPaymentQr(url);
      if (!file || !file.buffer) continue;
      const ext = extensionForFile(url, file.contentType);
      const base =
        "receipts/entry-" +
        row.id +
        (urls.length > 1 ? "-" + (i + 1) : "") +
        "-" +
        safeFilePart(row.description, 32) +
        ext;
      receiptPaths.push(base);
      row._exportReceiptFile = row._exportReceiptFile || [];
      row._exportReceiptFile.push({ path: base, buffer: file.buffer });
    }
    row._exportReceiptPaths = receiptPaths;
  }

  const xlsxBuffer = await buildTransactionsWorkbook(rows, summary, tournamentName);
  const zipBuffer = await buildZipBuffer(xlsxBuffer, rows);

  const zipName = slug + "-balance-sheet.zip";
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", 'attachment; filename="' + zipName + '"');
  res.setHeader("Content-Length", String(zipBuffer.length));
  res.send(zipBuffer);
}

module.exports = {
  streamLedgerExport
};