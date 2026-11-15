const fs = require("fs");
const path = require("path");

const uploadRoot = path.join(__dirname, "..", "uploads", "pending");

function pendingDir(registrationId) {
  return path.join(uploadRoot, String(registrationId));
}

function extFromFile(file) {
  const fromName = String(file.originalname || "").split(".").pop() || "";
  const cleaned = fromName.toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
  return cleaned;
}

function stageUpload(registrationId, kind, file) {
  if (!file) return null;
  const dir = pendingDir(registrationId);
  fs.mkdirSync(dir, { recursive: true });
  const ext = extFromFile(file);
  const absPath = path.join(dir, `${kind}.${ext}`);
  if (file.buffer && file.buffer.length) {
    fs.writeFileSync(absPath, file.buffer);
  } else if (file.path && fs.existsSync(file.path)) {
    fs.copyFileSync(file.path, absPath);
  } else {
    throw new Error("Upload payload missing");
  }
  const meta = {
    kind,
    path: absPath,
    originalname: file.originalname || `${kind}.${ext}`,
    mimetype: file.mimetype || "image/jpeg"
  };
  fs.writeFileSync(path.join(dir, `${kind}.meta.json`), JSON.stringify(meta));
  return meta;
}

function fileFromMeta(meta) {
  if (!meta || !meta.path || !fs.existsSync(meta.path)) return null;
  return {
    path: meta.path,
    originalname: meta.originalname,
    mimetype: meta.mimetype,
    filename: path.basename(meta.path)
  };
}

function readMeta(registrationId, kind) {
  const metaPath = path.join(pendingDir(registrationId), `${kind}.meta.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch (e) {
    return null;
  }
}

function clearPending(registrationId) {
  const dir = pendingDir(registrationId);
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
}

async function withUploadRetry(fn, attempts) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 350 * (i + 1));
        });
      }
    }
  }
  throw lastErr;
}

function listPendingRegistrationIds() {
  if (!fs.existsSync(uploadRoot)) return [];
  return fs.readdirSync(uploadRoot).filter(function (name) {
    return /^\d+$/.test(name);
  });
}

function stageUpiRef(registrationId, upiRef) {
  const ref = String(upiRef || "").trim();
  if (!ref) return;
  const dir = pendingDir(registrationId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "receipt-upi.txt"), ref, "utf8");
}

function readStagedUpiRef(registrationId) {
  const metaPath = path.join(pendingDir(registrationId), "receipt-upi.txt");
  if (!fs.existsSync(metaPath)) return "";
  try {
    return fs.readFileSync(metaPath, "utf8").trim();
  } catch (e) {
    return "";
  }
}

async function runRegistrationMediaJob(db, photoStorage, opts) {
  const registrationId = opts.registrationId;
  const registrationNumber = opts.registrationNumber || "";
  const paymentSettings = opts.paymentSettings || {};
  const photoMeta = opts.photoMeta || readMeta(registrationId, "photo");
  const receiptMeta = opts.receiptMeta || readMeta(registrationId, "receipt");
  const upiRef = opts.upiRef != null ? String(opts.upiRef).trim() : readStagedUpiRef(registrationId);
  const allowImage = paymentSettings.receiptImage !== "hidden";
  const allowUpi = paymentSettings.receiptUpiRef !== "hidden";
  const tasks = [];

  if (photoMeta) {
    tasks.push(
      withUploadRetry(async function () {
        const file = fileFromMeta(photoMeta);
        if (!file) throw new Error("Staged profile photo missing");
        const photoUrl = await photoStorage.saveRegistrationPhoto(registrationId, file);
        await db.query(
          "UPDATE registrations SET participant_photo_url = $2 WHERE id = $1",
          [registrationId, photoUrl]
        );
        return photoUrl;
      }, 3)
    );
  }

  const hasReceiptWork = (receiptMeta && allowImage) || (upiRef && allowUpi);
  if (hasReceiptWork) {
    tasks.push(
      withUploadRetry(async function () {
        let receiptUrl = null;
        if (receiptMeta && allowImage) {
          const file = fileFromMeta(receiptMeta);
          if (file) receiptUrl = await photoStorage.saveReceipt(registrationId, file);
        }
        await db.query(
          `UPDATE payments
           SET receipt_url = COALESCE($2, receipt_url),
               receipt_upi_ref = CASE WHEN $3::text IS NOT NULL AND $3 <> '' THEN $3 ELSE receipt_upi_ref END,
               verification_status = 'SUBMITTED',
               reject_reason = NULL,
               gateway = COALESCE(NULLIF(gateway, ''), 'MANUAL_QR')
           WHERE registration_id = $1`,
          [registrationId, receiptUrl, allowUpi ? upiRef || null : null]
        );
        await db.query(
          "UPDATE registrations SET status = 'RECEIPT_SUBMITTED' WHERE id = $1",
          [registrationId]
        );
        return receiptUrl;
      }, 3)
    );
  }

  if (!tasks.length) {
    clearPending(registrationId);
    return;
  }

  try {
    await Promise.all(tasks);
    clearPending(registrationId);
  } catch (err) {
    console.error(
      "Registration media upload failed",
      registrationNumber || registrationId,
      err.message
    );
  }
}

async function enqueueRegistrationMedia(db, photoStorage, opts) {
  const registrationId = opts.registrationId;
  const registrationNumber = opts.registrationNumber || "";
  const paymentSettings = opts.paymentSettings || {};
  let photoMeta = null;
  let receiptMeta = null;
  try {
    if (opts.photoSnap) {
      photoMeta = stageUpload(registrationId, "photo", opts.photoSnap);
    }
    if (opts.receiptSnap) {
      receiptMeta = stageUpload(registrationId, "receipt", opts.receiptSnap);
    }
    if (opts.upiRef) {
      stageUpiRef(registrationId, opts.upiRef);
    }
  } catch (err) {
    console.error("Staging registration media failed", registrationNumber, err.message);
    return;
  }
  await runRegistrationMediaJob(db, photoStorage, {
    registrationId,
    registrationNumber,
    photoMeta,
    receiptMeta,
    upiRef: opts.upiRef,
    paymentSettings
  });
}

async function resumePendingUploads(db, photoStorage, settingsUtil) {
  const ids = listPendingRegistrationIds();
  if (!ids.length) return;
  for (let i = 0; i < ids.length; i += 1) {
    const registrationId = Number(ids[i]);
    if (!Number.isFinite(registrationId)) continue;
    const photoMeta = readMeta(registrationId, "photo");
    const receiptMeta = readMeta(registrationId, "receipt");
    const upiRef = readStagedUpiRef(registrationId);
    if (!photoMeta && !receiptMeta && !upiRef) {
      clearPending(registrationId);
      continue;
    }
    const reg = await db.query(
      `SELECT r.registration_number, t.settings
       FROM registrations r
       JOIN tournaments t ON t.id = r.tournament_id
       WHERE r.id = $1`,
      [registrationId]
    );
    if (!reg.rows[0]) {
      clearPending(registrationId);
      continue;
    }
    const row = reg.rows[0];
    const rawSettings = row.settings && typeof row.settings === "object"
      ? row.settings
      : {};
    const paymentSettings = settingsUtil.mergePaymentSettings({
      payment: rawSettings.payment
    });
    setImmediate(function () {
      runRegistrationMediaJob(db, photoStorage, {
        registrationId,
        registrationNumber: row.registration_number,
        photoMeta,
        receiptMeta,
        upiRef,
        paymentSettings
      }).catch(function (err) {
        console.error("Resume pending upload:", err.message);
      });
    });
  }
  if (ids.length) {
    console.log(`Resuming ${ids.length} pending registration media upload(s).`);
  }
}

module.exports = {
  stageUpload,
  stageUpiRef,
  fileFromMeta,
  readMeta,
  readStagedUpiRef,
  clearPending,
  withUploadRetry,
  pendingDir,
  listPendingRegistrationIds,
  runRegistrationMediaJob,
  enqueueRegistrationMedia,
  resumePendingUploads
};