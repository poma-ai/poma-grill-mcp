import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export interface JobProgressEvent {
  jobId: string;
  status: string;
  error?: string;
}

export interface ToolContext {
  // notifyProgress is set when the caller passed a progressToken in _meta.
  // Tools should call it with each meaningful event; failures are absorbed.
  notifyProgress?: (event: JobProgressEvent, seq: number) => Promise<void> | void;
  signal?: AbortSignal;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<CallToolResult>;

const DEFAULT_API_BASE_URL = "https://api.index4.ai";
const DEFAULT_VERSION_PREFIX = "/index4ai/v1";
const DEFAULT_STATUS_PREFIX = "/status/v1";

const VERSION_SUFFIX_RE = /\/v[0-9]+$/;

const DEFAULT_CONSOLE_URL = "https://console.poma-ai.com";

/**
 * The web console that user-facing messages send people to (API keys, usage,
 * project settings). POMA_CONSOLE_URL overrides it for another brand's
 * deployment; mirrors consoleURL() in the Go server.
 */
export function consoleUrl(): string {
  const v = (process.env.POMA_CONSOLE_URL ?? "").trim();
  return v !== "" ? v.replace(/\/+$/, "") : DEFAULT_CONSOLE_URL;
}

export function getToken(arg: unknown): string {
  if (typeof arg === "string" && arg !== "") return arg;
  return process.env.POMA_API_KEY ?? "";
}

export function getProjectID(arg: unknown): string {
  if (typeof arg === "string" && arg !== "") return arg;
  return process.env.POMA_PROJECT_ID ?? "";
}

/**
 * Wire prefix of project-bound API keys (poma_proj_gr_… grill, poma_proj_pc_…
 * PrimeCut). Account keys are poma_acc_…; login JWTs have no prefix. Mirrors
 * Go's projectKeyPrefix / isProjectKey.
 */
const PROJECT_KEY_PREFIX = "poma_proj_";

/** scope.source value when the project API key itself selects the project. */
export const SOURCE_PROJECT_KEY = "project API key";

/**
 * True for a project-bound API key. Such a key selects exactly one project on
 * the gateway: /projects refuses it (403), /projects/info returns the bound
 * project, and a divergent X-Project-ID is rejected with 409 project_id_conflict.
 */
export function isProjectKey(token: string): boolean {
  return token.startsWith(PROJECT_KEY_PREFIX);
}

/**
 * Resolves the project ID and reports where it came from, for the human-readable
 * scope hint. Mirrors Go's projectIDSource. A project API key with no explicit
 * selection reports SOURCE_PROJECT_KEY and an empty id: the gateway binds the
 * project from the key.
 */
export function projectIDSource(token: string, arg: unknown): { id: string; source: string } {
  if (typeof arg === "string" && arg !== "") return { id: arg, source: "project_id argument" };
  const env = process.env.POMA_PROJECT_ID;
  if (env && env !== "") return { id: env, source: "POMA_PROJECT_ID env var" };
  if (isProjectKey(token)) return { id: "", source: SOURCE_PROJECT_KEY };
  return { id: "", source: "account default (no project_id set)" };
}

/**
 * Recognises the gateway's 409 project_id_conflict: the request carried an
 * X-Project-ID (project_id argument or POMA_PROJECT_ID) that differs from the
 * project the presented project API key is bound to. A caller-side
 * configuration error — invalid_input (terminal), never a transient
 * upstream_error. Mirrors Go's interpretProjectConflict.
 */
export function interpretProjectConflict(
  status: number,
  body: Uint8Array,
  operation: string,
): { message: string } | undefined {
  if (status !== 409) return undefined;
  let reason = "";
  let code = "";
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8").decode(body)) as Record<string, unknown>;
    reason = typeof parsed.reason === "string" ? parsed.reason : "";
    code = typeof parsed.code === "string" ? parsed.code : "";
  } catch {
    return undefined;
  }
  if (reason !== "project_id_conflict" && code !== "project_id_conflict") return undefined;
  return {
    message:
      `${operation}: project_id conflict (HTTP 409). The project_id argument or POMA_PROJECT_ID env var names a different project ` +
      `than the one the project API key is bound to. A project key selects its project by itself: drop the project_id / ` +
      `POMA_PROJECT_ID, or use an account API key (POMA_API_KEY) to address other projects.`,
  };
}

function trimRight(s: string, ch: string): string {
  let i = s.length;
  while (i > 0 && s[i - 1] === ch) i--;
  return s.slice(0, i);
}

// apiOrigin is the scheme://host of the API: POMA_API_BASE_URL with any path dropped,
// so "https://api.index4.ai" and "https://api.index4.ai/index4ai/v1" both work.
function apiOrigin(): string {
  const v = trimRight((process.env.POMA_API_BASE_URL ?? "").trim(), "/");
  if (v === "") return DEFAULT_API_BASE_URL;
  try {
    const u = new URL(v);
    if (u.protocol && u.host) return u.protocol + "//" + u.host;
  } catch {
    // Not an absolute URL: use it as given.
  }
  return v;
}

// apiBaseURL is the versioned API root, always <origin>/index4ai/v1. /index4ai/v1 serves
// the grill handlers at the root (/index4ai/v1/ingest is /v3/grill/ingest). Any path on
// POMA_API_BASE_URL is replaced rather than kept: a grill-era value such as
// https://api.poma-ai.com/v3 would otherwise send every call to /v3/ingest, which does
// not exist. Mirrors go/tools/common.go.
export function apiBaseURL(): string {
  return apiOrigin() + DEFAULT_VERSION_PREFIX;
}

// statusAPIBaseURL is the job-status SSE service. It is not under /index4ai/v1: the
// gateway serves it at /status/v1 on the API host, so it hangs off apiOrigin.
export function statusAPIBaseURL(): string {
  const v = trimRight((process.env.POMA_STATUS_API_BASE_URL ?? "").trim(), "/");
  if (v !== "") return VERSION_SUFFIX_RE.test(v) ? v : v + DEFAULT_STATUS_PREFIX;
  return apiOrigin() + DEFAULT_STATUS_PREFIX;
}

// Stable machine-readable error codes emitted alongside the human-readable
// error string on every grill tool error. Clients branch on these (and on
// retryable), never on the prose message. Mirrors go/tools/common.go.
export const ErrorCode = {
  MissingToken: "missing_token",
  InvalidInput: "invalid_input",
  AuthExpired: "auth_expired",
  PaymentRequired: "payment_required",
  ProjectProtected: "project_protected",
  Forbidden: "forbidden",
  TooManyJobs: "too_many_jobs",
  StorageCapExceeded: "storage_cap_exceeded",
  OrgaSubscriptionRequired: "orga_subscription_required",
  FairUseIngestStopped: "fair_use_ingest_stopped",
  FairUseSearchThrottled: "fair_use_search_throttled",
  UpstreamError: "upstream_error",
  TransportError: "transport_error",
  ParseError: "parse_error",
  JobFailed: "job_failed",
  StreamError: "stream_error",
} as const;

/**
 * Single source of truth for the taxonomy's retry contract: true only for
 * too_many_jobs, the fair_use_* codes, transport_error, stream_error, and
 * upstream_error when httpStatus is 5xx or 429 (an unrecognised 429 reason).
 * Pass httpStatus 0 for codes that don't depend on it.
 * Mirrors go/tools/common.go isRetryableCode.
 */
export function isRetryableCode(code: string, httpStatus = 0): boolean {
  switch (code) {
    case ErrorCode.TooManyJobs:
    case ErrorCode.TransportError:
    case ErrorCode.StreamError:
    case ErrorCode.FairUseIngestStopped:
    case ErrorCode.FairUseSearchThrottled:
      return true;
    case ErrorCode.UpstreamError:
      return httpStatus >= 500 || httpStatus === 429;
    default:
      return false;
  }
}

// The shared error envelope promoted to the top level of every grill tool
// output. `retryable`/`retry_after_seconds` are additive and omitted (matching
// Go's omitempty) unless set.
export interface GrillError {
  error: string;
  code: string;
  retryable?: boolean;
  retry_after_seconds?: number;
}

/**
 * Builds a GrillError, deriving `retryable` from the taxonomy (isRetryableCode)
 * so no call site can drift from the retry contract. Pass httpStatus for
 * upstream_error (retryable only at 5xx) and retryAfterSeconds for too_many_jobs.
 */
export function makeGrillError(
  code: string,
  message: string,
  opts: { httpStatus?: number; retryAfterSeconds?: number } = {},
): GrillError {
  const ge: GrillError = { error: message, code };
  if (isRetryableCode(code, opts.httpStatus ?? 0)) ge.retryable = true;
  if (opts.retryAfterSeconds && opts.retryAfterSeconds > 0) {
    ge.retry_after_seconds = opts.retryAfterSeconds;
  }
  return ge;
}

/**
 * Serializes a GrillError to plain fields with omitempty semantics (drop
 * retryable when false, retry_after_seconds when 0) for embedding into a
 * structuredContent object or a per-item result entry.
 */
export function grillErrorFields(ge: GrillError): Record<string, unknown> {
  const o: Record<string, unknown> = { error: ge.error, code: ge.code };
  if (ge.retryable) o.retryable = true;
  if (ge.retry_after_seconds && ge.retry_after_seconds > 0) {
    o.retry_after_seconds = ge.retry_after_seconds;
  }
  return o;
}

/**
 * Builds an error CallToolResult carrying the structured envelope. `extra`
 * merges additional top-level fields (e.g. job_id, events) into
 * structuredContent alongside the promoted error fields.
 */
export function toolError(
  ge: GrillError,
  extra: Record<string, unknown> = {},
): CallToolResult {
  return {
    content: [{ type: "text", text: ge.error }],
    structuredContent: { ...extra, ...grillErrorFields(ge) },
    isError: true,
  };
}

/**
 * Convenience for the common "code + message" error result. Equivalent to
 * toolError(makeGrillError(code, message, opts), extra).
 */
export function codedError(
  code: string,
  message: string,
  opts: { httpStatus?: number; retryAfterSeconds?: number; extra?: Record<string, unknown> } = {},
): CallToolResult {
  return toolError(makeGrillError(code, message, opts), opts.extra ?? {});
}

/** Describes which credential was used, for error messages. */
export function tokenSource(tokenArg: unknown): string {
  if (typeof tokenArg === "string" && tokenArg !== "") return "per-call token argument";
  if (process.env.POMA_API_KEY) return "POMA_API_KEY env var";
  return "unknown";
}

/**
 * Returns a user-friendly error string plus a stable error code for 401/402/403
 * API responses. Returns undefined if the status code is not an auth/billing
 * error (including capacity/quota 403s, handled by interpretTooManyJobs).
 * Mirrors go/tools/common.go interpretAuthError.
 */
export function interpretAuthError(
  tokenArg: unknown,
  statusCode: number,
  body: Uint8Array,
  operation: string,
): { message: string; code: string } | undefined {
  if (statusCode !== 401 && statusCode !== 402 && statusCode !== 403) return undefined;

  const src = tokenSource(tokenArg);

  if (statusCode === 402) return interpretPaymentRequired(src, body, operation);

  if (statusCode === 401) {
    return {
      message:
        `${operation}: authentication failed (HTTP 401). The token provided via ${src} is invalid, expired, or malformed. ` +
        `Generate a valid API key at ${consoleUrl()} and set it as POMA_API_KEY or pass it as the token argument.`,
      code: ErrorCode.AuthExpired,
    };
  }

  // 403 — try to parse the JSON error envelope for a specific message.
  //
  // Two wire shapes: the migrated envelope carries a snake_case `reason`
  // discriminator (and `code` becomes the numeric HTTP status), while the
  // legacy envelope carries the discriminator as the string `code`. Switch on
  // `reason` when present; otherwise switch on `code` ONLY if it is a string —
  // never `switch (errResp.code)` unguarded, since post-migration `code` is the
  // numeric status and would fall through for every 403.
  const text = new TextDecoder("utf-8").decode(body).trim();
  const projectProtectedMsg =
    `${operation}: this project is protected (HTTP 403). The token provided via ${src} is an account-level key, ` +
    `but this project requires a project API key. Generate one at ${consoleUrl()} in the project settings, ` +
    `or set the project to unprotected.`;
  const forbiddenMsg =
    `${operation}: access denied (HTTP 403). The token provided via ${src} does not have access to this project — ` +
    `you may not own it or aren't a member of the organization. ` +
    `Use grill_projects to list projects accessible with your current key.`;
  try {
    const errResp = JSON.parse(text) as {
      code?: string | number;
      reason?: string;
      error?: string;
      message?: string;
    };
    if (errResp.reason) {
      switch (errResp.reason) {
        case "too_many_jobs":
        case "quota_exceeded":
          // Not an auth error — this is a capacity/quota limit.
          return undefined;
        case "project_protected":
          return { message: projectProtectedMsg, code: ErrorCode.ProjectProtected };
        case "forbidden":
          return { message: forbiddenMsg, code: ErrorCode.Forbidden };
      }
    } else if (typeof errResp.code === "string") {
      switch (errResp.code) {
        case "too_many_jobs":
        case "quota_exceeded":
          // Not an auth error — this is a capacity/quota limit.
          return undefined;
        case "project_protected":
          return { message: projectProtectedMsg, code: ErrorCode.ProjectProtected };
        case "forbidden":
          return { message: forbiddenMsg, code: ErrorCode.Forbidden };
      }
    }
  } catch {
    // fall through to generic
  }

  // Legacy: plain-text responses from older API versions.
  if (text === "too many jobs" || text === "quota exceeded") {
    return undefined;
  }

  return {
    message: `${operation}: forbidden (HTTP 403). The token provided via ${src} was rejected.${forbiddenDetail(text)}`,
    code: ErrorCode.Forbidden,
  };
}

/**
 * Recognises the job-capacity backpressure signal and returns an explicit
 * throttle instruction plus the suggested retry delay in seconds. `ok` is false
 * for any other response.
 *
 * The signal is HTTP 429 with code "too_many_jobs" (current API), a legacy 403
 * carrying the same code, or the legacy plaintext body "too many jobs". The API
 * also sets a Retry-After header; the JSON body's retry_after_seconds carries
 * the same hint.
 *
 * The message is written FOR the calling agent (e.g. langdock firing a
 * pipeline): the ingest did NOT happen, it is transient (retry the same ingest
 * after the delay), and it must stop sending new ingests until capacity frees.
 * This tool result is the only backpressure channel an LLM client sees.
 */
export function interpretTooManyJobs(
  statusCode: number,
  body: Uint8Array,
): { ok: boolean; message: string; retryAfterSeconds: number } {
  const text = new TextDecoder("utf-8").decode(body).trim();
  // code is numeric (429) on the current API and a string ("too_many_jobs") on
  // legacy 403 responses; reason carries the discriminator on the current API.
  let code: string | number | undefined;
  let reason: string | undefined;
  let serverMessage: string | undefined;
  let retryAfterSeconds = 0;
  try {
    const parsed = JSON.parse(text) as {
      code?: string | number;
      reason?: string;
      error?: string;
      message?: string;
      retry_after_seconds?: number;
    };
    code = parsed.code;
    // A non-string reason (null, number) counts as absent, as in the Go variant.
    reason = typeof parsed.reason === "string" ? parsed.reason : undefined;
    // The migrated envelope renames the human field message→error; prefer a
    // non-empty string error, else message, so the detail survives the rename.
    serverMessage = [parsed.error, parsed.message].find((v): v is string => typeof v === "string" && v !== "");
    // Whole seconds only (Go decodes an int and treats anything else as absent).
    if (typeof parsed.retry_after_seconds === "number" && Number.isSafeInteger(parsed.retry_after_seconds)) {
      retryAfterSeconds = parsed.retry_after_seconds;
    }
  } catch {
    // non-JSON body (e.g. legacy plaintext) — handled below
  }

  // A 429 whose reason names something else (fair use, or a reason added later)
  // is not job capacity; interpretFairUse and interpretUnknownTooManyRequests
  // handle it.
  if (statusCode === 429 && reason !== undefined && reason !== "" && reason !== "too_many_jobs") {
    return { ok: false, message: "", retryAfterSeconds: 0 };
  }
  const isCapacity =
    statusCode === 429 || reason === "too_many_jobs" || code === "too_many_jobs" || text === "too many jobs";
  if (!isCapacity) {
    return { ok: false, message: "", retryAfterSeconds: 0 };
  }

  if (retryAfterSeconds <= 0) retryAfterSeconds = 5;
  // Server text only from the body's own error/message field: a proxy page or
  // plaintext body is not echoed.
  const detail = typeof serverMessage === "string" ? sanitizeEcho(serverMessage) : "";
  const server = detail !== "" ? ` Server: ${detail}` : "";

  const message =
    `grill ingest: job queue full — the account is at its concurrent-job capacity (too_many_jobs). ` +
    `This is a TRANSIENT backpressure signal, NOT a failure: the document was NOT ingested and no credits were spent. ` +
    `Wait ~${retryAfterSeconds}s, then retry this same ingest. Do NOT send more ingests until capacity frees — ` +
    `poll grill_jobs_status and resume only once active jobs drop below the account limit.${server}`;

  return { ok: true, message, retryAfterSeconds };
}

// ---- Reason-based refusals (402 / 429 / 503) ------------------------------
// Mirrors go/tools/common.go. The `reason` field is the discriminator; the
// status code alone never is, because one status carries several remedies.
// The new messages echo no upstream text: fixed wording, the HTTP status, a
// reason only when it is a plain identifier, and the retry delay.

interface Refusal {
  reason: string;
  orgaId: string;
  retryAfterSeconds: number;
}

function parseRefusal(body: Uint8Array): Refusal {
  const out: Refusal = { reason: "", orgaId: "", retryAfterSeconds: 0 };
  try {
    const p = JSON.parse(new TextDecoder("utf-8").decode(body)) as Record<string, unknown>;
    if (p && typeof p === "object" && !Array.isArray(p)) {
      if (typeof p.reason === "string") out.reason = p.reason;
      if (typeof p.orga_id === "string") out.orgaId = p.orga_id;
      if (typeof p.retry_after_seconds === "number" && Number.isSafeInteger(p.retry_after_seconds)) {
        out.retryAfterSeconds = p.retry_after_seconds;
      }
    }
  } catch {
    // non-JSON body: no reason
  }
  return out;
}

const REASON_RE = /^[a-z0-9_]{1,64}$/;
const ORGA_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/** The reason only when it is a plain identifier, else "none given". */
export function publicReason(r: string): string {
  return REASON_RE.test(r) ? r : "none given";
}

export const DEFAULT_RETRY_AFTER = 5;

function retryHint(r: Refusal): number {
  return r.retryAfterSeconds > 0 ? Math.floor(r.retryAfterSeconds) : DEFAULT_RETRY_AFTER;
}

function interpretPaymentRequired(src: string, body: Uint8Array, operation: string): { message: string; code: string } {
  const e = parseRefusal(body);
  if (e.reason === "" && legacyQuotaExceeded(body)) e.reason = "quota_exceeded";
  switch (e.reason) {
    case "quota_exceeded":
      return {
        message:
          `${operation}: credits exhausted or subscription ended (HTTP 402, quota_exceeded). The payer of this project (the account behind the token provided via ${src}, or the organisation that owns the project) ` +
          `has no credits left, or its subscription has ended. Check the payer's subscription at ${consoleUrl()} first and renew it if it ended; add credits only if an active plan uses credits and the balance is exhausted.`,
        code: ErrorCode.PaymentRequired,
      };
    case "storage_cap_exceeded":
      return {
        message:
          `${operation}: storage or file allowance reached (HTTP 402, storage_cap_exceeded). The plan covering this project cannot hold more documents or pages ` +
          `(this also applies when no subscription covers the project). Adding credits does not help. ` +
          `Delete documents you no longer need, move to a larger plan, or, if no subscription covers the project, subscribe, at ${consoleUrl()}.`,
        code: ErrorCode.StorageCapExceeded,
      };
    case "orga_subscription_required": {
      const who =
        "The organisation that owns this project" + (ORGA_ID_RE.test(e.orgaId) ? ` (orga_id ${e.orgaId})` : "");
      return {
        message:
          `${operation}: organisation subscription required (HTTP 402, orga_subscription_required). ${who} has no active subscription of its own. ` +
          `Buying credits does not help. An organisation admin needs to subscribe the organisation at ${consoleUrl()}.`,
        code: ErrorCode.OrgaSubscriptionRequired,
      };
    }
  }
  return {
    message:
      `${operation}: payment required (HTTP 402, reason: ${publicReason(e.reason)}). The request was refused for billing reasons. ` +
      `Check usage and plan at ${consoleUrl()}.`,
    code: ErrorCode.PaymentRequired,
  };
}

const ECHO_MAX = 200;

/** Strips control characters and bounds a server-provided text. */
export function sanitizeEcho(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  const chars = Array.from(clean);
  return chars.length > ECHO_MAX ? chars.slice(0, ECHO_MAX).join("") + "..." : clean;
}

/** " Server: <error or message>" from a JSON body, else "": a proxy page or plaintext is never echoed. */
function forbiddenDetail(text: string): string {
  const m = upstreamHTTPMessage("", 0, text);
  const i = m.indexOf("HTTP 0: ");
  return i >= 0 ? ` Server: ${m.slice(i + 8)}` : "";
}

/**
 * The text of a generic non-success answer: the status plus the body's own
 * `error` (or `message`) field when the body is JSON that carries one, bounded
 * and cleaned. Any other body (a proxy page, plaintext) is never echoed.
 */
export function upstreamHTTPMessage(operation: string, status: number, body: Uint8Array | string): string {
  const raw = typeof body === "string" ? body : new TextDecoder("utf-8").decode(body);
  let detail = "";
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (p && typeof p === "object" && !Array.isArray(p)) {
      const t = [p.error, p.message].find((v): v is string => typeof v === "string" && v !== "") ?? "";
      detail = sanitizeEcho(t);
    }
  } catch {
    // not JSON: nothing to echo
  }
  return detail !== "" ? `${operation}: HTTP ${status}: ${detail}` : `${operation}: HTTP ${status}`;
}

/** Pre-reason shapes of a credit shortfall: string code "quota_exceeded" or plaintext "quota exceeded". */
function legacyQuotaExceeded(body: Uint8Array): boolean {
  const raw = new TextDecoder("utf-8").decode(body).trim();
  if (raw === "quota exceeded") return true;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    return p !== null && typeof p === "object" && p.code === "quota_exceeded";
  } catch {
    return false;
  }
}

/** A 429 with a fair-use reason, or undefined for any other response. */
export function interpretFairUse(statusCode: number, body: Uint8Array, operation: string): GrillError | undefined {
  if (statusCode !== 429) return undefined;
  const e = parseRefusal(body);
  const retry = retryHint(e);
  switch (e.reason) {
    case "fair_use_ingest_stopped":
      return makeGrillError(
        ErrorCode.FairUseIngestStopped,
        `${operation}: ingest paused by fair use (HTTP 429, fair_use_ingest_stopped). The document was NOT ingested. ` +
          `This is not a job-capacity problem: polling grill_jobs_status does not help. ` +
          `Ingest resumes when the account's fair-use level recovers, at the latest when the plan's period refills. ` +
          `Tell the user, do not retry in a loop, and retry the same ingest no sooner than ~${retry}s. Searching still works.`,
        { retryAfterSeconds: retry },
      );
    case "fair_use_search_throttled":
      return makeGrillError(
        ErrorCode.FairUseSearchThrottled,
        `${operation}: search throttled by fair use (HTTP 429, fair_use_search_throttled). The search did NOT fail permanently: ` +
          `the account exceeded the search pace of its fair-use level. Tell the user it was throttled, wait ~${retry}s, then retry the same search.`,
        { retryAfterSeconds: retry },
      );
  }
  return undefined;
}

/** A 429 with a reason this server does not know: generic, retryable. */
export function interpretUnknownTooManyRequests(
  statusCode: number,
  body: Uint8Array,
  operation: string,
): GrillError | undefined {
  if (statusCode !== 429) return undefined;
  const e = parseRefusal(body);
  const retry = retryHint(e);
  return makeGrillError(
    ErrorCode.UpstreamError,
    `${operation}: too many requests (HTTP 429, reason: ${publicReason(e.reason)}). Wait ~${retry}s, then retry.`,
    { httpStatus: 429, retryAfterSeconds: retry },
  );
}

/** A 503 on ingest: retryable, outcome unknown. */
export function ingestUnavailable(statusCode: number, body: Uint8Array, operation: string): GrillError | undefined {
  if (statusCode !== 503) return undefined;
  const refusal = parseRefusal(body);
  const retry = retryHint(refusal);
  if (refusal.reason === "orga_access_unavailable") {
    // The API refused before changing anything: nothing was ingested.
    return makeGrillError(
      ErrorCode.UpstreamError,
      `${operation}: organisation access could not be checked (HTTP 503, orga_access_unavailable). The request was refused without changing anything: the document was NOT ingested. Retry the same call after ~${retry}s.`,
      { httpStatus: 503, retryAfterSeconds: retry },
    );
  }
  return makeGrillError(
    ErrorCode.UpstreamError,
    `${operation}: temporarily unavailable (HTTP 503). The request was not accepted or its outcome is unknown. This is transient: ` +
      `the document may already be indexed if the response was lost after acceptance. Check the ORIGINAL project with the same credentials via grill_docs_list (a refused ingest has no job_id); if you can confirm a matching document there, use it and do not ingest again. Only if it is absent, or you cannot tell, retry after the full ~${retry}s. Re-ingesting is safe because identical content is deduplicated, but a dedup hit can still use conversion credits.`,
    { httpStatus: 503, retryAfterSeconds: retry },
  );
}

/**
 * The one place that turns a non-success ingest answer into a classified error,
 * shared by every ingest route (single, sync, batch). Order matters: fair-use
 * reasons before the job-capacity check (which treats a reasonless 429 as
 * capacity), the unknown-reason 429 after it.
 */
export function classifyIngestRefusal(status: number, body: Uint8Array, operation: string): GrillError | undefined {
  const fair = interpretFairUse(status, body, operation);
  if (fair) return fair;
  const jobs = interpretTooManyJobs(status, body);
  if (jobs.ok) {
    return makeGrillError(ErrorCode.TooManyJobs, jobs.message, { retryAfterSeconds: jobs.retryAfterSeconds });
  }
  return interpretUnknownTooManyRequests(status, body, operation) ?? ingestUnavailable(status, body, operation);
}

// Search throttling is retried inside the tool, bounded, and only when the
// server's hint fits the inline cap.
export const SEARCH_THROTTLE_RETRIES = 2;
export const SEARCH_THROTTLE_MAX_WAIT_SECONDS = 10;

/** Waits ms or until the signal aborts; false when aborted. Replaceable in tests. */
export const throttle = {
  sleep: (ms: number, signal?: AbortSignal): Promise<boolean> =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve(false);
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      const onAbort = (): void => {
        clearTimeout(t);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    }),
};

// Optional `text` override: callers whose structuredContent contains large
// payloads (e.g. base64 image data URIs) can supply a slim text view rather
// than restating the whole structure as JSON in the text content block.
export function successResult(
  structuredContent: Record<string, unknown>,
  text?: string,
): CallToolResult {
  return {
    content: [{ type: "text", text: text ?? JSON.stringify(structuredContent) }],
    structuredContent,
  };
}
