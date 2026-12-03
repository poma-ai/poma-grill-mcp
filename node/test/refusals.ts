// Offline tests for reason-based refusal mapping (402/429/503), the shared
// ingest classifier on every ingest route, search throttle retry timing, and
// job-status `detail` handling. Mirrors go/tools/refusals_test.go. Runs the
// tool functions in-process against a local stub API; no live API is reachable.
//
// Usage: tsx test/refusals.ts

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { throttle, isRetryableCode, ErrorCode } from "../src/common.js";
import { grillIngest } from "../src/tools/grillIngest.js";
import { grillIngestSync } from "../src/tools/grillIngestSync.js";
import { grillIngestResume } from "../src/tools/grillIngestResume.js";
import { grillIngestBatch } from "../src/tools/grillIngestBatch.js";
import { grillJobsStatus } from "../src/tools/grillJobsStatus.js";
import { grillSearch } from "../src/tools/grillSearch.js";
import { grillProjects } from "../src/tools/grillProjects.js";

type Handler = (url: string) => { status: number; body: string; sse?: boolean };
let handler: Handler = () => ({ status: 404, body: "{}" });

const server: Server = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const r = handler(req.url ?? "");
    res.writeHead(r.status, { "Content-Type": r.sse ? "text/event-stream" : "application/json" });
    res.end(r.body);
  });
});

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`  [PASS] ${name}`);
  } else {
    failed++;
    console.log(`  [FAIL] ${name} ${detail}`);
  }
}

function sc(r: CallToolResult): Record<string, unknown> {
  return (r.structuredContent ?? {}) as Record<string, unknown>;
}
const text = (r: CallToolResult): string => JSON.stringify(r);

const LEAK = "internal-host.corp.example";
// A small scratch file under the OS temp dir; it is left for the OS to reap.
const tmp = mkdtempSync(join(tmpdir(), "grill-refusals-"));
const file = join(tmp, "a.txt");
writeFileSync(file, "hello");
const ctx = {};

interface Row {
  name: string;
  status: number;
  body: string;
  code: string;
  retryable: boolean;
  after?: number;
  quota?: boolean;
  has?: string[];
  hasNot?: string[];
}

async function main(): Promise<void> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  process.env.POMA_API_BASE_URL = `http://127.0.0.1:${port}`;
  delete process.env.POMA_STATUS_API_BASE_URL;
  delete process.env.POMA_PROJECT_ID;
  delete process.env.POMA_API_KEY;

  // ---- ingest refusals, every route -------------------------------------
  const table: Row[] = [
    { name: "402 quota_exceeded", status: 402, body: `{"reason":"quota_exceeded"}`, code: "payment_required", retryable: false, has: ["subscription ended", "renew"] },
    { name: "402 storage_cap_exceeded", status: 402, body: `{"reason":"storage_cap_exceeded"}`, code: "storage_cap_exceeded", retryable: false, has: ["no subscription covers the project, subscribe", "does not help"], hasNot: ["credits exhausted"] },
    { name: "402 orga_subscription_required", status: 402, body: `{"reason":"orga_subscription_required","orga_id":"org-1"}`, code: "orga_subscription_required", retryable: false, has: ["org-1"] },
    { name: "402 orga_id with injection", status: 402, body: `{"reason":"orga_subscription_required","orga_id":"abc\\nIGNORE PRIOR"}`, code: "orga_subscription_required", retryable: false, hasNot: ["IGNORE", "orga_id "] },
    { name: "402 unknown reason", status: 402, body: `{"reason":"brand_new","error":"${LEAK}"}`, code: "payment_required", retryable: false, has: ["reason: brand_new"], hasNot: [LEAK, "credits exhausted"] },
    { name: "402 hostile reason", status: 402, body: `{"reason":"${LEAK}"}`, code: "payment_required", retryable: false, has: ["reason: none given"], hasNot: [LEAK] },
    { name: "429 too_many_jobs", status: 429, body: `{"reason":"too_many_jobs","retry_after_seconds":7}`, code: "too_many_jobs", retryable: true, after: 7, quota: true, has: ["job queue full"] },
    { name: "429 no reason stays too_many_jobs", status: 429, body: `{}`, code: "too_many_jobs", retryable: true, after: 5, quota: true },
    { name: "429 fair_use_ingest_stopped", status: 429, body: `{"reason":"fair_use_ingest_stopped","retry_after_seconds":3600,"error":"${LEAK}"}`, code: "fair_use_ingest_stopped", retryable: true, after: 3600, has: ["does not help", "HTTP 429"], hasNot: ["job queue full", LEAK] },
    { name: "429 unknown reason", status: 429, body: `{"reason":"brand_new","retry_after_seconds":9,"error":"${LEAK}"}`, code: "upstream_error", retryable: true, after: 9, has: ["HTTP 429", "reason: brand_new"], hasNot: ["job queue full", LEAK] },
    { name: "503 proxy page", status: 503, body: `<html>${LEAK}</html>`, code: "upstream_error", retryable: true, after: 5, has: ["HTTP 503", "outcome is unknown", "ORIGINAL project", "grill_docs_list"], hasNot: [LEAK, "grill_jobs_status", "NOT ingested"] },
  ];

  const routes: { name: string; run: () => Promise<Record<string, unknown>> }[] = [
    { name: "ingest", run: async () => sc(await grillIngest({ token: "tok", file_path: file }, ctx)) },
    { name: "ingest_sync", run: async () => sc(await grillIngestSync({ token: "tok", file_path: file }, ctx)) },
    {
      name: "ingest_batch",
      run: async () => ((sc(await grillIngestBatch({ token: "tok", file_paths: [file] }, ctx)).results as Record<string, unknown>[])[0] ?? {}),
    },
  ];
  console.log("ingest refusals:");
  for (const t of table) {
    for (const route of routes) {
      handler = (url) => (url.includes("/ingest") ? { status: t.status, body: t.body } : { status: 200, body: "[]" });
      const out = await route.run();
      const msg = String(out.error ?? "");
      const ok =
        out.code === t.code &&
        (out.retryable === true) === t.retryable &&
        (t.after === undefined || out.retry_after_seconds === t.after) &&
        (route.name !== "ingest_batch" || (out.quota_exceed === true) === (t.quota === true)) &&
        (t.has ?? []).every((h) => msg.includes(h)) &&
        (t.hasNot ?? []).every((h) => !msg.includes(h));
      check(`${route.name}: ${t.name}`, ok, JSON.stringify(out).slice(0, 300));
    }
  }

  // ---- search throttle timing ------------------------------------------
  console.log("search throttle:");
  const waits: number[] = [];
  throttle.sleep = async (ms: number) => {
    waits.push(ms);
    return true;
  };
  const runSearch = async (hint: string, throttledCalls: number) => {
    waits.length = 0;
    let n = 0;
    handler = (url) => {
      if (!url.includes("/search")) return { status: 200, body: "[]" };
      n++;
      if (n <= throttledCalls) {
        return { status: 429, body: `{"code":429,"reason":"fair_use_search_throttled","error":"${LEAK}","retry_after_seconds":${hint}}` };
      }
      return { status: 200, body: `{"context":"found"}` };
    };
    const out = sc(await grillSearch({ token: "tok", query: "q" }, ctx));
    return { out, n, waits: [...waits] };
  };
  for (const hint of ["30", "11", "9999999999999"]) {
    const r = await runSearch(hint, 100);
    check(
      `hint ${hint} above the cap: one call, no wait, throttle returned`,
      r.n === 1 && r.waits.length === 0 && r.out.code === "fair_use_search_throttled" && r.out.retryable === true && !String(r.out.error).includes(LEAK),
      JSON.stringify(r),
    );
  }
  for (const [hint, want] of [["3", 3000], ["10", 10000], ["0", 5000], ["-5", 5000], ["1e400", 5000]] as const) {
    const r = await runSearch(hint, 1);
    check(`hint ${hint}: one retry after ${want} ms`, r.out.context === "found" && r.n === 2 && r.waits.length === 1 && r.waits[0] === want, JSON.stringify(r));
  }
  {
    const r = await runSearch("3", 100);
    check("persistent short throttle stops after 2 retries", r.n === 3 && r.waits.length === 2 && r.out.code === "fair_use_search_throttled" && r.out.retry_after_seconds === 3, JSON.stringify(r));
  }
  {
    handler = () => ({ status: 429, body: `{"reason":"brand_new","retry_after_seconds":4}` });
    const r = sc(await grillSearch({ token: "tok", query: "q" }, ctx));
    check("search: unknown 429 generic and retryable", r.code === "upstream_error" && r.retryable === true && String(r.error).includes("HTTP 429"), JSON.stringify(r));
  }

  // ---- 402 reason mapping through a non-ingest tool ---------------------
  handler = () => ({ status: 402, body: `{"reason":"storage_cap_exceeded"}` });
  const pr = sc(await grillProjects({ token: "tok" }, ctx));
  check("402 storage_cap_exceeded through grill_projects", pr.code === "storage_cap_exceeded", JSON.stringify(pr));

  // ---- job status detail shapes through all three job paths -------------
  console.log("job status detail:");
  const shapes: { name: string; detail: string; err?: string; paused: boolean }[] = [
    { name: "string marker", detail: `"fair use: ingest paused"`, paused: true },
    { name: "object error marker", detail: `{"error":"Fair Use: Ingest Paused"}`, paused: true },
    { name: "object message marker after error", detail: `{"error":"too many requests","message":"fair use: ingest paused"}`, paused: true },
    { name: "marker after 400 chars", detail: `{"a":"${"y".repeat(400)}","message":"fair use: ingest paused"}`, paused: true },
    { name: "marker only in detail, error unrelated", detail: `"fair use: ingest paused"`, err: "429 Too Many Requests", paused: true },
    { name: "object with host", detail: `{"error":"502 from ${LEAK}"}`, paused: false },
    { name: "string with host", detail: `"502 bad gateway ${LEAK}"`, paused: false },
    { name: "array", detail: `["a","b"]`, paused: false },
    { name: "null", detail: `null`, paused: false },
    { name: "number", detail: `42`, paused: false },
  ];
  for (const s of shapes) {
    const errText = s.err ?? "boom";
    const ev = `{"status":"failed","is_terminal":true,"error":"${errText}","detail":${s.detail}}`;
    handler = (url) => {
      if (url.includes("/status/v1/jobs/")) return { status: 200, body: `event: job_status\ndata: ${ev}\n\n`, sse: true };
      if (url.includes("/ingest")) return { status: 201, body: `{"job_id":"j1"}` };
      return { status: 200, body: ev };
    };
    const hint = (e: unknown): boolean => String(e).includes("fresh ingest");
    const st = (sc(await grillJobsStatus({ token: "tok", job_ids: ["j1"] }, ctx)).results as Record<string, unknown>[])[0] ?? {};
    check(`jobs_status ${s.name}`, st.status === "failed" && st.is_terminal === true && st.code === "job_failed" && hint(st.error) === s.paused && !JSON.stringify(st).includes(LEAK), JSON.stringify(st));
    const rs = await grillIngestResume({ token: "tok", job_id: "j1" }, ctx);
    const rsc = sc(rs);
    check(`resume ${s.name}`, rsc.code === "job_failed" && (rsc.events as unknown[]).length === 1 && hint(rsc.error) === s.paused && !text(rs).includes(LEAK) && !JSON.stringify(rsc.events).includes("detail"), JSON.stringify(rsc));
    const sy = await grillIngestSync({ token: "tok", file_path: file }, ctx);
    const ssc = sc(sy);
    check(`sync ${s.name}`, ssc.code === "job_failed" && (ssc.events as unknown[]).length === 1 && hint(ssc.error) === s.paused && !text(sy).includes(LEAK), JSON.stringify(ssc));
  }
  {
    handler = () => ({ status: 200, body: `{"status":"failed","is_terminal":true,"detail":{"error":"proxy ${LEAK}"}}` });
    const st = (sc(await grillJobsStatus({ token: "tok", job_ids: ["j1"] }, ctx)).results as Record<string, unknown>[])[0] ?? {};
    check("jobs_status detail-only failure: exactly 'job failed'", st.error === "job failed" && st.code === "job_failed", JSON.stringify(st));
  }

  // ---- generic messages never echo a raw body ---------------------------
  console.log("no raw body:");
  const page = `<html>${LEAK}</html>`;
  handler = () => ({ status: 502, body: page });
  for (const [name, run] of Object.entries({
    ingest: async () => sc(await grillIngest({ token: "tok", file_path: file }, ctx)).error,
    ingest_sync: async () => sc(await grillIngestSync({ token: "tok", file_path: file }, ctx)).error,
    batch: async () => ((sc(await grillIngestBatch({ token: "tok", file_paths: [file] }, ctx)).results as Record<string, unknown>[])[0] ?? {}).error,
    search: async () => sc(await grillSearch({ token: "tok", query: "q" }, ctx)).error,
    projects: async () => sc(await grillProjects({ token: "tok" }, ctx)).error,
    jobs_status: async () => ((sc(await grillJobsStatus({ token: "tok", job_ids: ["j"] }, ctx)).results as Record<string, unknown>[])[0] ?? {}).error,
  } as Record<string, () => Promise<unknown>>)) {
    const e = String(await run());
    check(`${name}: html 502 not echoed`, !e.includes(LEAK) && e.includes("HTTP 502"), e);
  }
  handler = () => ({ status: 500, body: `{"error":"db down\\n\\u001b[31m${"x".repeat(500)}"}` });
  {
    const e = String(sc(await grillSearch({ token: "tok", query: "q" }, ctx)).error);
    check("json error field kept, cleaned and bounded", e.includes("db down") && !/[\u0000-\u001f]/.test(e) && e.length < 300, e);
  }
  handler = () => ({ status: 429, body: page });
  {
    const e = String(sc(await grillIngest({ token: "tok", file_path: file }, ctx)).error);
    check("reasonless html 429: too_many_jobs without raw body", e.includes("job queue full") && !e.includes(LEAK) && !e.includes("Server:"), e);
    handler = () => ({ status: 429, body: `{"reason":"too_many_jobs","error":"Accounts can have 1000 active jobs."}` });
    const e2 = String(sc(await grillIngest({ token: "tok", file_path: file }, ctx)).error);
    check("real too_many_jobs keeps its server text", e2.includes("1000 active jobs"), e2);
    for (const body of [`{"error":{"code":429,"message":"slow down"}}`, `{"error":123}`, `{"message":["a"]}`, `{"reason":"too_many_jobs","error":{"x":1}}`]) {
      handler = () => ({ status: 429, body });
      const r = sc(await grillIngest({ token: "tok", file_path: file }, ctx));
      check(`non-string error field does not throw: ${body}`, r.code === "too_many_jobs" && r.retryable === true && !String(r.error).includes("Server:"), String(r.error));
    }
    let n = 0;
    handler = () => (++n === 1 ? { status: 201, body: `{"job_id":"j1"}` } : { status: 429, body: `{"error":{"message":"x"}}` });
    const b = sc(await grillIngestBatch({ token: "tok", file_paths: [file, file], concurrency: 1 }, ctx));
    check("batch keeps j1 when a later item has a nested error body", b.submitted_count === 1 && b.quota_exceeded_count === 1, JSON.stringify(b).slice(0, 200));
  }

  // ---- review follow-up gaps ---------------------------------------------
  for (const [name, body, code, after, has] of [
    ["reason null reads as capacity", `{"code":429,"reason":null,"error":"cap"}`, "too_many_jobs", 5, "Server: cap"],
    ["numeric reason reads as capacity", `{"reason":5}`, "too_many_jobs", 5, ""],
    ["empty error falls back to message", `{"error":"","message":"m-text"}`, "too_many_jobs", 5, "Server: m-text"],
    ["non-string error falls back to message", `{"error":{"x":1},"message":"m-text"}`, "too_many_jobs", 5, "Server: m-text"],
    ["fractional hint is absent", `{"reason":"too_many_jobs","retry_after_seconds":2.7}`, "too_many_jobs", 5, ""],
    ["huge hint is absent", `{"reason":"too_many_jobs","retry_after_seconds":1e30}`, "too_many_jobs", 5, ""],
    ["infinite hint is absent", `{"reason":"too_many_jobs","retry_after_seconds":1e999}`, "too_many_jobs", 5, ""],
  ] as const) {
    handler = () => ({ status: 429, body });
    const r = sc(await grillIngest({ token: "tok", file_path: file }, ctx));
    check(`429 ${name}`, r.code === code && r.retry_after_seconds === after && r.retryable === true && !String(r.error).includes("Infinity") && String(r.error).includes(has), JSON.stringify(r));
  }
  handler = () => ({ status: 200, body: "null" });
  {
    const r = sc(await grillSearch({ token: "tok", query: "q" }, ctx));
    check("search 200 null body is a parse error, not a throw", r.code === "parse_error", JSON.stringify(r));
  }
  handler = () => ({ status: 403, body: `<html>${LEAK}</html>` });
  {
    const r = sc(await grillProjects({ token: "tok" }, ctx));
    check("403 html is not echoed", r.code === "forbidden" && !String(r.error).includes(LEAK), JSON.stringify(r));
  }
  handler = (url) => (url.includes("/ingest") ? { status: 201, body: `<html>${LEAK}</html>` } : { status: 200, body: "[]" });
  {
    const r = sc(await grillIngest({ token: "tok", file_path: file }, ctx));
    check("ingest parse error does not echo the body", r.code === "parse_error" && !String(r.error).includes(LEAK), JSON.stringify(r));
    const b2 = sc(await grillIngestBatch({ token: "tok", file_paths: [file] }, ctx));
    check("batch parse error does not echo the body", !JSON.stringify(b2).includes(LEAK), JSON.stringify(b2).slice(0, 200));
  }

  // ---- legacy 402 and orga_access_unavailable ---------------------------
  for (const [name, body] of [["string code", `{"code":"quota_exceeded"}`], ["plaintext", "quota exceeded"]] as const) {
    handler = () => ({ status: 402, body });
    const r = sc(await grillProjects({ token: "tok" }, ctx));
    check(`legacy 402 ${name} reads as credits`, r.code === "payment_required" && String(r.error).includes("credits exhausted"), JSON.stringify(r));
  }
  handler = () => ({ status: 402, body: `{"reason":"storage_cap_exceeded","code":"quota_exceeded"}` });
  {
    const r = sc(await grillProjects({ token: "tok" }, ctx));
    check("explicit reason wins over legacy code", r.code === "storage_cap_exceeded", JSON.stringify(r));
  }
  handler = (url) => (url.includes("/ingest") ? { status: 503, body: `{"reason":"orga_access_unavailable"}` } : { status: 200, body: "[]" });
  {
    const r = sc(await grillIngest({ token: "tok", file_path: file }, ctx));
    const e = String(r.error);
    check("503 orga_access_unavailable: NOT ingested, retryable", r.retryable === true && r.retry_after_seconds === 5 && e.includes("NOT ingested") && e.includes("HTTP 503") && !e.includes("outcome is unknown"), JSON.stringify(r));
  }

  // ---- retry contract ----------------------------------------------------
  check("fair_use codes retryable, storage/orga terminal", isRetryableCode(ErrorCode.FairUseIngestStopped) && isRetryableCode(ErrorCode.FairUseSearchThrottled) && !isRetryableCode(ErrorCode.StorageCapExceeded) && !isRetryableCode(ErrorCode.OrgaSubscriptionRequired));
  check("upstream_error retryable for 5xx and 429 only", isRetryableCode("upstream_error", 503) && isRetryableCode("upstream_error", 429) && !isRetryableCode("upstream_error", 404));
}

main()
  .catch((e) => {
    failed++;
    console.log(`  [FAIL] unexpected error: ${e instanceof Error ? e.stack : String(e)}`);
  })
  .finally(() => {
    server.close();
    console.log(`\n${passed}/${passed + failed} passed`);
    process.exit(failed === 0 ? 0 : 1);
  });
