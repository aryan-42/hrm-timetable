/**
 * XIM TIMETABLE — STAGING PUSH BRIDGE (v8)
 *
 * Reads the official class schedules, strips struck-through (cancelled) classes,
 * and pushes each term to its Supabase staging row. push_staging publishes it
 * straight away unless the sheet looks broken, in which case an approver decides.
 *
 * v8 fixes the repeated DEADLINE_EXCEEDED / drive.files.copy failures:
 *   - skips all work when a sheet hasn't been modified since the last push
 *   - retries the flaky Drive copy with backoff instead of dying
 *   - refuses to run twice at once (LockService)
 *   - always cleans up temp copies, including orphans left by earlier crashes
 *
 * SETUP
 * 1. script.google.com on the COLLEGE account -> paste this file
 * 2. Services (+) -> add "Drive API" (identifier: Drive)
 * 3. Project Settings -> Script Properties -> add PUSH_SECRET
 * 4. Run setupTrigger once -> checks the sheets every 5 minutes. Unchanged sheets are
 *    skipped after a quick modified-time lookup, so most runs do almost nothing.
 */

const TERMS = [
  { term: 4, row: 1, fileId: "1o766BFepifra3xqzfin-6neuo4HBNRy6" }, // Term IV
  { term: 5, row: 5, fileId: "1AepdHDxX9lCATxaQwrv9_Hv7v6nKYSzq" }, // Term V
  { term: 6, row: 6, fileId: "1wAbPuEjaYwuv_MsPW6e0Xf4tZn2qAp_6" }, // Term VI
];

const SUPABASE_RPC  = "https://atfkuxvjrypsdxxmsmnm.supabase.co/rest/v1/rpc/push_staging";
const SUPABASE_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImF0Zmt1eHZqcnlwc2R4eG1zbW5tIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODExMDExMDUsImV4cCI6MjA5NjY3NzEwNX0.SNFiiI3qKxxPiUwMh2Vb_ksMcdKp4x7GZEg-zUXctvk";
const PUSH_SECRET = PropertiesService.getScriptProperties().getProperty("PUSH_SECRET");

const TMP_PREFIX = "tt-tmp-";

// Wait until a sheet has been left alone this long before publishing. Moving a class
// is a delete and then an add; publishing in between would alert "Cancelled" by mistake.
const SETTLE_MS = 3 * 60 * 1000;

/* ---------------- entry points ---------------- */
/** Run by the timer. */
function pushStaging() { run_(false); }

/** Push every term now, changed or not (use after editing this script). */
function forcePush() { run_(true); }

/** Run once: replaces any existing pushStaging timer with a 5-minute one. */
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "pushStaging") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("pushStaging").timeBased().everyMinutes(5).create();
  Logger.log("pushStaging will run every 5 minutes");
}

function run_(force) {
  if (!PUSH_SECRET) throw new Error(
    'PUSH_SECRET not set. Project Settings -> Script Properties -> add key "PUSH_SECRET".');

  // never let two runs overlap — that was one source of the INTERNAL errors
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) {
    Logger.log("another run is in progress; skipping");
    return;
  }
  try {
    const props = PropertiesService.getScriptProperties();
    const errors = [];

    TERMS.forEach(function (t) {
      try {
        const modified = DriveApp.getFileById(t.fileId).getLastUpdated().getTime();
        const key = "lastMod_" + t.term;
        if (!force) {
          if (props.getProperty(key) === String(modified)) return;   // unchanged
          if (Date.now() - modified < SETTLE_MS) {
            Logger.log("Term " + t.term + ": still being edited, will retry");
            return;
          }
        }
        pushOneTerm_(t);
        props.setProperty(key, String(modified));
      } catch (e) {
        errors.push("Term " + t.term + ": " + e.message);
        Logger.log("Term " + t.term + " FAILED: " + e.message);
      }
    });

    if (errors.length) throw new Error(errors.join(" | "));
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- one term ---------------- */
function pushOneTerm_(t) {
  cleanupOrphans_();                         // remove temp copies left by crashed runs
  const tmpId = copyWithRetry_(t.fileId);
  let csv;
  try {
    const sheet = SpreadsheetApp.openById(tmpId).getSheets()[0];
    csv = toCSV_(cleanedDisplayValues_(sheet));
  } finally {
    try { Drive.Files.remove(tmpId); } catch (e) { Logger.log("temp cleanup failed: " + e.message); }
  }

  const res = UrlFetchApp.fetch(SUPABASE_RPC, {
    method: "post", contentType: "application/json",
    headers: { apikey: SUPABASE_ANON, Authorization: "Bearer " + SUPABASE_ANON },
    payload: JSON.stringify({ p_secret: PUSH_SECRET, p_csv: csv, p_row: t.row }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300)
    throw new Error("push failed (" + res.getResponseCode() + "): " + res.getContentText());

  Logger.log("Term " + t.term + " -> row " + t.row + ": " + csv.length + " chars");
}

/** drive.files.copy is intermittently flaky; retry rather than fail the whole run. */
function copyWithRetry_(fileId) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const tmp = Drive.Files.copy(
        { title: TMP_PREFIX + Date.now(), name: TMP_PREFIX + Date.now(),
          mimeType: "application/vnd.google-apps.spreadsheet" },
        fileId
      );
      return tmp.id;
    } catch (e) {
      lastErr = e;
      Logger.log("copy attempt " + attempt + " failed: " + e.message);
      Utilities.sleep(attempt * 3000);       // 3s, 6s backoff
    }
  }
  throw new Error("drive copy failed after 3 attempts: " + lastErr.message);
}

/** Delete temp copies left behind by runs that timed out. */
function cleanupOrphans_() {
  try {
    const files = DriveApp.searchFiles('title contains "' + TMP_PREFIX + '" and trashed = false');
    let n = 0;
    while (files.hasNext() && n < 25) { files.next().setTrashed(true); n++; }
    if (n) Logger.log("cleaned up " + n + " orphaned temp file(s)");
  } catch (e) { Logger.log("orphan cleanup skipped: " + e.message); }
}

/* ---------------- strikethrough-aware read ---------------- */
/** Only cells that actually contain struck-through text are rebuilt;
    everything else (dates, plain classes, notes) passes through untouched. */
function cleanedDisplayValues_(sheet) {
  const rng = sheet.getDataRange();
  const plain = rng.getDisplayValues();
  const rich  = rng.getRichTextValues();
  const out = [];
  for (let r = 0; r < plain.length; r++) {
    const row = [];
    for (let c = 0; c < plain[r].length; c++) {
      let text = plain[r][c];
      try {
        const cell = rich[r] && rich[r][c];
        const runs = cell && cell.getRuns ? cell.getRuns() : null;
        const hasStrike = runs && runs.some(function (run) {
          const st = run.getTextStyle();
          return st && st.isStrikethrough();
        });
        if (hasStrike) {
          text = runs
            .filter(function (run) {
              const st = run.getTextStyle();
              return !(st && st.isStrikethrough());
            })
            .map(function (run) { return run.getText(); })
            .join("")
            .replace(/\s*\/\s*\/\s*/g, " / ")
            .replace(/^\s*\/\s*/, "")
            .replace(/\s*\/\s*$/, "")
            .replace(/[ \t]+/g, " ")
            .trim();
        }
      } catch (e) { /* fall back to the plain value */ }
      row.push(text);
    }
    out.push(row);
  }
  return out;
}

function toCSV_(vals) {
  return vals.map(function (r) {
    return r.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(",");
  }).join("\n");
}
