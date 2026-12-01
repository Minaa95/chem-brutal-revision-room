import { addMinutes, recordNonCheckinAlerts } from "../lib/schedule.js";

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomId() {
  return crypto.randomUUID().replace(/-/g, "");
}

async function callAppsScriptBridge(env, payload, functionName) {
  const gasUrl = String(env.GAS_WEBAPP_URL || "").trim();
  const secret = String(env.GAS_BRIDGE_SECRET || "");
  if (!gasUrl || secret.length < 24) throw new Error("GAS_BRIDGE_NOT_CONFIGURED");

  const requestId = randomId();
  const callback = "sakmsCb" + requestId.slice(0, 10);
  const signal = AbortSignal.timeout(15000);
  const post = await fetch(gasUrl, {
    signal,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId,
      functionName: functionName || "cloudflareAttendanceBridgeV1",
      args: [payload, secret]
    }),
    redirect: "follow"
  });
  if (!post.ok) throw new Error("APPS_SCRIPT_POST_HTTP_" + post.status);

  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await sleep(500);
    const statusUrl = new URL(gasUrl);
    statusUrl.searchParams.set("api", "status");
    statusUrl.searchParams.set("requestId", requestId);
    statusUrl.searchParams.set("prefix", callback);
    const response = await fetch(statusUrl.toString(), { redirect: "follow", signal });
    if (!response.ok) continue;
    const raw = await response.text();
    const prefix = callback + "(";
    const start = raw.indexOf(prefix);
    if (start < 0) continue;
    const end = raw.lastIndexOf(");");
    if (end <= start) continue;
    let result;
    try {
      result = JSON.parse(raw.slice(start + prefix.length, end));
    } catch (_) {
      continue;
    }
    if (!result || result.ready !== true) continue;
    if (result.ok !== true) throw new Error(String(result.error || "APPS_SCRIPT_BRIDGE_FAILED"));
    return result.result || {};
  }
  throw new Error("APPS_SCRIPT_BRIDGE_TIMEOUT");
}

async function updateJob(db, job, lease, status, nextAttempt, errorText, completedAt, attendanceId, attendanceStatus) {
  const statements = [];
  if (attendanceId && attendanceStatus) {
    statements.push(db.prepare(
      "UPDATE attendance SET bkp_sync_status = ? WHERE id = ? AND EXISTS (" +
      "SELECT 1 FROM sync_outbox WHERE id = ? AND status = 'PROCESSING' AND locked_at = ?)"
    ).bind(attendanceStatus, attendanceId, job.id, lease));
  }
  statements.push(db.prepare(
    "UPDATE sync_outbox SET status = ?, next_attempt_at = ?, last_error = ?, " +
    "completed_at = ?, locked_at = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'PROCESSING' AND locked_at = ?"
  ).bind(status, nextAttempt, errorText || null, completedAt || null, job.id, lease));
  await db.batch(statements);
}

async function processJob(env, job) {
  const db = env.DB;
  const lease = crypto.randomUUID();
  const now = new Date().toISOString();
  const claimed = await db.prepare(
    "UPDATE sync_outbox SET status = 'PROCESSING', attempts = attempts + 1, locked_at = ?, lease_expires_at = ? " +
    "WHERE id = ? AND status IN ('PENDING','RETRY') AND next_attempt_at <= ?"
  ).bind(lease, addMinutes(now, 2), job.id, now).run();
  if (Number(claimed.meta && claimed.meta.changes || 0) !== 1) return "SKIPPED";

  const current = await db.prepare("SELECT * FROM sync_outbox WHERE id = ?").bind(job.id).first();
  if (!current || current.status !== "PROCESSING" || current.locked_at !== lease) return "SKIPPED";
  const attempt = Number(current.attempts || 1);

  let payload;
  try {
    payload = JSON.parse(current.payload_json || "{}");
    const finished = new Date().toISOString();

    if (current.event_type === "SESSION_OPEN" || current.event_type === "SESSION_CLOSE") {
      const sessionResult = await callAppsScriptBridge(env, payload, "cloudflareSessionBridgeV1");
      if (sessionResult && sessionResult.ok === true) {
        await updateJob(db, current, lease, "SYNCED", finished, sessionResult.message || null, finished);
        return "SYNCED";
      }
      throw new Error("APPS_SCRIPT_SESSION_BRIDGE_FAILED");
    }

    if (current.event_type !== "BKP_MARK_PRESENT") {
      await updateJob(db, current, lease, "REVIEW", now, "Unsupported outbox event type.", null);
      return "REVIEW";
    }

    const result = await callAppsScriptBridge(env, payload);
    const bkpStatus = String(result.bkpStatus || "PENDING_AUTO_SYNC").toUpperCase();
    if (bkpStatus === "SYNCED_AUTO" || bkpStatus === "ALREADY_MATCHED") {
      await updateJob(db, current, lease, "SYNCED", finished, null, finished, payload.attendanceId, "SYNCED_AUTO");
      return "SYNCED";
    }

    if (bkpStatus === "CONFLICT" || bkpStatus === "QUARANTINED_V9" || bkpStatus === "DRY_RUN" || bkpStatus === "SKIPPED") {
      await updateJob(db, current, lease, "REVIEW", finished, result.message || bkpStatus, null,
        payload.attendanceId, bkpStatus === "CONFLICT" ? "CONFLICT" : "REVIEW");
      return "REVIEW";
    }

    const delayMinutes = Math.min(30, Math.max(1, Math.pow(2, Math.min(attempt, 5))));
    const retryAt = new Date(Date.now() + delayMinutes * 60000).toISOString();
    await updateJob(db, current, lease, attempt >= 12 ? "DEAD" : "RETRY", retryAt,
      result.message || "BKP sync is still pending.", null, payload.attendanceId, attempt >= 12 ? "SYNC_ERROR" : null);
    return attempt >= 12 ? "DEAD" : "RETRY";
  } catch (error) {
    const message = String(error && error.message ? error.message : "Unknown sync error").slice(0, 500);
    const delayMinutes = Math.min(30, Math.max(1, Math.pow(2, Math.min(attempt, 5))));
    const retryAt = new Date(Date.now() + delayMinutes * 60000).toISOString();
    const status = attempt >= 12 ? "DEAD" : "RETRY";
    await updateJob(db, current, lease, status, retryAt, message, null, payload?.attendanceId, status === "DEAD" ? "SYNC_ERROR" : null);
    return status;
  }
}

export async function processQueue(env) {
  const db = env.DB;
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE sync_outbox SET status = 'RETRY', locked_at = NULL, lease_expires_at = NULL, " +
    "last_error = 'Worker lease expired' WHERE status = 'PROCESSING' AND " +
    "(lease_expires_at IS NULL OR lease_expires_at <= ?)"
  ).bind(now).run();
  const ready = await db.prepare(
    "SELECT id, event_type FROM sync_outbox WHERE status IN ('PENDING','RETRY') " +
    "AND next_attempt_at <= ? ORDER BY created_at LIMIT 5"
  ).bind(now).all();

  const summary = { found: (ready.results || []).length, synced: 0, retry: 0, review: 0, dead: 0, skipped: 0 };
  for (const job of ready.results || []) {
    const result = await processJob(env, job);
    if (result === "SYNCED") summary.synced++;
    else if (result === "RETRY") summary.retry++;
    else if (result === "REVIEW") summary.review++;
    else if (result === "DEAD") summary.dead++;
    else summary.skipped++;
  }
  console.log("SMART ATTENDANCE BKP queue", JSON.stringify(summary));
  return summary;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({
        ok: !!env.DB,
        app: "SMART ATTENDANCE KMS BKP sync worker",
        configured: !!(env.GAS_WEBAPP_URL && env.GAS_BRIDGE_SECRET)
      }, { headers: { "cache-control": "no-store" } });
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(controller, env, ctx) {
    if (env.APP_ENV !== "production") return;
    ctx.waitUntil(processQueue(env));
    ctx.waitUntil(recordNonCheckinAlerts(env.DB, new Date(controller.scheduledTime)));
  }
};
