import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { onRequest } from "../functions/api/v1/[[path]].js";
import { malaysiaDate, malaysiaWeekday, recordNonCheckinAlerts } from "../lib/schedule.js";
import { processQueue } from "../worker/index.js";

function database() {
  const sqlite = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir).sort()) sqlite.exec(readFileSync(new URL(file, dir), "utf8"));
  function prepare(sql, params = []) {
    const stmt = sqlite.prepare(sql);
    const all = () => ({ results: stmt.all(...params) });
    const run = () => ({ meta: { changes: Number(stmt.run(...params).changes) } });
    return {
      bind: (...values) => prepare(sql, values),
      first: () => stmt.get(...params) ?? null,
      all, run,
      execute: () => stmt.columns().length ? all() : run()
    };
  }
  return {
    prepare,
    batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(statement => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

test("synthetic roster, OTP, device, check-in, BKP retry, alerts, history and lecturer reports", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T02:00:00.000Z") });
  let db;
  if (process.env.SAKMS_TEST_D1 === "1") {
    const { getPlatformProxy } = await import("wrangler");
    const proxy = await getPlatformProxy({ persist: false });
    t.after(() => proxy.dispose());
    db = proxy.env.DB;
    const dir = new URL("../migrations/", import.meta.url);
    for (const file of readdirSync(dir).sort()) {
      const sql = readFileSync(new URL(file, dir), "utf8");
      const statements = sql.replace(/^--.*$/gm, "").split(";").map(text => text.trim()).filter(Boolean);
      await db.batch(statements.map(statement => db.prepare(statement)));
    }
  } else {
    db = database();
  }
  const secret = "synthetic-test-secret-only-12345";
  const env = {
    DB: db, APP_ENV: "production", DEMO_MODE: "false", OTP_PEPPER: secret,
    TOKEN_PEPPER: secret, ROSTER_SYNC_SECRET: secret, RATE_LIMIT_PEPPER: secret,
    GAS_WEBAPP_URL: "https://bridge.example.test/exec", GAS_BRIDGE_SECRET: secret,
    CF_ACCESS_TEAM_DOMAIN: "access.example.test", CF_ACCESS_AUD: "synthetic",
    ADMIN_EMAILS: "lecturer@example.test"
  };
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]
  );
  const jwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "synthetic" };
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { iss: "https://access.example.test", aud: ["synthetic"], exp: Date.now() / 1000 + 3600, email: env.ADMIN_EMAILS };
  const jwt = encode({ alg: "RS256", kid: jwk.kid }) + "." + encode(claims);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, Buffer.from(jwt));
  const admin = { "cf-access-jwt-assertion": jwt + "." + Buffer.from(signature).toString("base64url") };
  const dispatch = new Map();
  let otp;
  let syncFails = true;
  let bkpStatus = "SYNCED_AUTO";
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.origin === "https://access.example.test") return Response.json({ keys: [jwk] });
    assert.equal(url.origin, "https://bridge.example.test");
    if (options?.method === "POST") {
      const packet = JSON.parse(options.body);
      dispatch.set(packet.requestId, packet);
      if (packet.functionName === "cloudflareSendOtpV1") otp = packet.args[2];
      if (packet.functionName === "cloudflareAttendanceBridgeV1" && syncFails) return new Response("", { status: 503 });
      return Response.json({});
    }
    const packet = dispatch.get(url.searchParams.get("requestId"));
    const prefix = url.searchParams.get("prefix");
    const result = packet.functionName === "cloudflareAttendanceBridgeV1"
      ? { bkpStatus } : { ok: true, dates: ["2026-11-30"] };
    return new Response(prefix + "(" + JSON.stringify({ ready: true, ok: true, result }) + ");");
  });
  async function call(path, body, headers = {}) {
    const response = await onRequest({
      env, request: new Request("https://attendance.example.test/api/v1" + path, {
        method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined
      })
    });
    return { http: response.status, ...await response.json() };
  }

  const first = "MK900001";
  const second = "MS900002";
  const third = "MS900003";
  const now = new Date();
  const date = malaysiaDate(now);
  const sessionId = "SYNTHETIC|DEMO|"+date;
  const legacyHash = Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from("s".repeat(50)))).toString("base64");
  const legacy = { authorization: "Bearer " + "s".repeat(50) };
  const roster = {
    students: [
      { matric: first, fullName: "Synthetic MK" },
      { matric: second, fullName: "Synthetic MS", email: "ms@example.test" },
      { matric: third, fullName: "Synthetic MS in second tutorial group" }
    ],
    enrolments: [
      ...[first, second].map(matric => ({ matric, classCode: "DEMO", sessionType: "PRACTICAL" })),
      { matric: second, classCode: "DEMO", sessionType: "TUTORIAL" },
      { matric: first, classCode: "DEMO", sessionType: "LECTURE" },
      { matric: third, classCode: "DEMO2", sessionType: "LECTURE" }
    ],
    sessionRules: [{
      ruleId: "SYNTHETIC", classCode: "DEMO", sessionType: "PRACTICAL",
      weekday: malaysiaWeekday(now), startTime: "10:00", endTime: "11:00", openMinBefore: 0
    }, {
      ruleId: "LECTURE", classCode: "DEMO", sessionType: "LECTURE",
      weekday: malaysiaWeekday(now), startTime: "09:00", endTime: "11:00"
    }, {
      ruleId: "LECTURE-2", classCode: "DEMO2", sessionType: "LECTURE",
      weekday: malaysiaWeekday(now), startTime: "09:00", endTime: "11:00"
    }],
    bkpMappings: [{ classCode: "DEMO", workbookId: "synthetic", sourceTab: "demo" }],
    devices: [{ tokenHash: legacyHash, matric: second, email: "ms@example.test", active: true }],
    appConfig: { LAB_LAT: "1", LAB_LNG: "2" }
  };
  const importHeaders = { "x-roster-sync-secret": secret };
  assert.equal((await call("/integrations/roster-sync", roster)).http, 403);
  assert.equal((await call("/integrations/roster-sync", roster, importHeaders)).http, 200);
  const request = { matric: first, email: "mk@example.test" };
  const issued = await Promise.all([call("/auth/request-otp", request), call("/auth/request-otp", request)]);
  assert.deepEqual(issued.map(x => x.http).sort(), [200, 429]);
  const redeemed = await Promise.all([call("/auth/verify-otp", { ...request, otp }), call("/auth/verify-otp", { ...request, otp })]);
  assert.equal(redeemed.filter(x => x.ok).length, 1);
  const student = { authorization: "Bearer " + redeemed.find(x => x.ok).deviceToken };
  assert.deepEqual((await call("/sessions", null, student)).sessions.map(s => s.sessionType), ["LECTURE", "PRACTICAL"]);
  const checkIn = { sessionId, lat: 1, lng: 2, accuracy: 10 };
  const marks = await Promise.all([call("/attendance/check-in", checkIn, student), call("/attendance/check-in", checkIn, student)]);
  assert.deepEqual(marks.map(x => x.status).sort(), ["ALREADY_RECORDED", "RECORDED"]);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM sync_outbox").first()).n, 1);
  const lectureSummary = await call("/admin/attendance-summary?type=LECTURE&date=" + date, null, admin);
  assert.equal(lectureSummary.totals.total, 2);
  assert.equal(lectureSummary.classes.length, 2);
  assert.equal(lectureSummary.classes[0].classCode, "DEMO");
  assert.equal(lectureSummary.classes[0].notRecorded, 1);
  assert.equal(lectureSummary.classes[1].classCode, "DEMO2");
  const lectureClassSummary = await call("/admin/attendance-summary?type=LECTURE&date=" + date + "&classCode=DEMO2", null, admin);
  assert.equal(lectureClassSummary.totals.total, 1);
  assert.equal(lectureClassSummary.classes[0].students[0].matric, third);
  const practicalSummary = await call("/admin/attendance-summary?type=PRACTICAL&date=" + date + "&classCode=DEMO", null, admin);
  assert.equal(practicalSummary.totals.present, 1);
  assert.equal(practicalSummary.classes[0].students[0].status, "PRESENT");
  assert.equal((await processQueue(env)).retry, 1);
  assert.equal((await call("/admin/report?report=sync", null, admin)).records[0].attempts, 1);
  await db.prepare("UPDATE sync_outbox SET status='PROCESSING', lease_expires_at='2000-01-01', next_attempt_at='2000-01-01'").run();
  syncFails = false;
  assert.equal((await processQueue(env)).synced, 1);
  assert.equal((await call("/attendance/history", null, student)).records[0].bkp_sync_status, "SYNCED_AUTO");
  await recordNonCheckinAlerts(db, new Date(now.getTime() + 29 * 60000));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM non_checkin_alerts WHERE matric = ?").bind(second).first()).n, 0);
  await recordNonCheckinAlerts(db, new Date(now.getTime() + 30 * 60000));
  await recordNonCheckinAlerts(db, new Date(now.getTime() + 31 * 60000));
  assert.ok((await call("/admin/report?report=alerts", null, admin)).records.some(x => x.matric === second));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM non_checkin_alerts WHERE matric = ?").bind(second).first()).n, 1);
  assert.equal((await call("/admin/attendance/mark-present", { sessionId, matric: second, note: "Synthetic check" }, admin)).status, "RECORDED");
  assert.ok((await call("/admin/report?report=audit", null, admin)).records.some(row => row.action === "ADMIN_MARK_PRESENT"));
  bkpStatus = "CONFLICT";
  assert.equal((await processQueue(env)).review, 1);
  assert.equal((await call("/admin/report?report=sync", null, admin)).records[0].status, "REVIEW");
  bkpStatus = "SYNCED_AUTO";
  const manual = { classCode: "DEMO", sessionType: "TUTORIAL", replacementForDates: ["2026-11-30"] };
  const opens = await Promise.all([call("/admin/sessions/manual", manual, admin), call("/admin/sessions/manual", manual, admin)]);
  assert.deepEqual(opens.map(x => x.http).sort(), [201, 409]);
  const tutorialId = opens.find(x => x.ok).sessionId;
  const review = await call("/attendance/manual-request", { sessionId: tutorialId }, legacy);
  assert.equal(review.status, "PENDING_MANUAL");
  const decision = await call("/admin/manual-review/decision", { requestId: review.requestId, decision: "APPROVED" }, admin);
  assert.equal(decision.ok, true);
  const tutorialSummary = await call("/admin/attendance-summary?type=TUTORIAL&date=" + date + "&classCode=DEMO", null, admin);
  assert.equal(tutorialSummary.totals.total, 1);
  assert.equal(tutorialSummary.totals.present, 1);
  assert.equal(tutorialSummary.classes[0].students[0].status, "PRESENT");
  assert.equal((await call("/admin/sessions/close", { sessionId: tutorialId }, admin)).ok, true);
  assert.equal((await call("/attendance/check-in", { sessionId: tutorialId }, legacy)).status, "ALREADY_RECORDED");
  assert.equal((await call("/admin/sessions/open", null, admin)).sessions.length, 0);
  assert.equal((await call("/me", null, legacy)).http, 200);
  assert.equal((await call("/auth/revoke-device", {}, legacy)).http, 200);
  assert.equal((await call("/integrations/roster-sync", roster, importHeaders)).http, 200);
  assert.equal((await call("/me", null, legacy)).http, 401);
  assert.equal((await call("/admin/report?report=roster")).http, 403);
  assert.equal((await call("/integrations/roster-sync", { ...roster, appConfig: { PUBLIC_HOLIDAY_DATES: date } }, importHeaders)).http, 200);
  assert.deepEqual((await call("/sessions", null, student)).sessions, []);
  const bulk = Array.from({ length: 600 }, (_, index) => ({
    matric: "MS" + (910000 + index),
    fullName: "Synthetic roster fixture for validating large imports " + index
  }));
  const imported = await call("/integrations/roster-sync", { students: bulk, devices: [] }, importHeaders);
  assert.equal(imported.writes, bulk.length);
});
