import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  codedError,
  ErrorCode,
  getProjectID,
  getToken,
  interpretAuthError,
  interpretFairUse,
  interpretUnknownTooManyRequests,
  SEARCH_THROTTLE_MAX_WAIT_SECONDS,
  SEARCH_THROTTLE_RETRIES,
  throttle,
  toolError,
  interpretProjectConflict,
  projectIDSource,
  successResult,
  type ToolContext,
  upstreamHTTPMessage,
} from "../common.js";
import { GrillClient } from "../client/grillClient.js";
import { resolveScope, scopeFields } from "../scope.js";

interface AttributeFilter {
  attr: string;
  op: string;
  value?: unknown;
}

interface SearchRequest {
  query: string;
  doc_filter?: string;
  exclude_doc_ids?: string[];
  attribute_filters?: AttributeFilter[];
  return_assets?: boolean;
  return_page_images?: boolean;
}

function buildBody(args: Record<string, unknown>, withDocFilter: boolean): SearchRequest {
  const body: SearchRequest = { query: String(args.query ?? "") };
  if (withDocFilter) body.doc_filter = String(args.doc_filter);
  if (Array.isArray(args.exclude_doc_ids) && args.exclude_doc_ids.length > 0) {
    body.exclude_doc_ids = args.exclude_doc_ids.map(String);
  }
  // Typed-attribute filters, passed through verbatim: the operator set and the
  // per-type rules are grill's contract, and a copy here would go stale. An
  // EMPTY array is dropped rather than sent — the server would read it as
  // "filter by nothing", which is the silent-widening shape this replaces.
  if (Array.isArray(args.attribute_filters) && args.attribute_filters.length > 0) {
    body.attribute_filters = args.attribute_filters as AttributeFilter[];
  }
  if (args.return_assets === true) body.return_assets = true;
  if (args.return_page_images === true) body.return_page_images = true;
  return body;
}

export async function grillSearch(
  args: Record<string, unknown>,
  _ctx: ToolContext,
): Promise<CallToolResult> {
  const token = getToken(args.token);
  if (token === "") {
    return codedError(ErrorCode.MissingToken, "token is required (provide token or set POMA_API_KEY on the server)");
  }
  const query = typeof args.query === "string" ? args.query : "";
  if (query === "") {
    return codedError(ErrorCode.InvalidInput, "query is required");
  }

  const projectID = getProjectID(args.project_id);
  const client = new GrillClient(token, projectID);
  const docFilter = typeof args.doc_filter === "string" && args.doc_filter !== "" ? args.doc_filter : "";
  const path = docFilter !== "" ? "/searchInDoc" : "/search";
  const body = buildBody(args, docFilter !== "");

  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await client.doJSON("POST", path, body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return codedError(ErrorCode.TransportError, msg);
    }
    // Retry a fair-use throttle inline only when the server's hint fits the
    // inline cap, waiting exactly that long: a retry inside the hinted window is
    // wasted. A longer hint is returned at once with the full delay. Seconds are
    // checked as finite numbers before any conversion to milliseconds.
    const fair = interpretFairUse(res.status, res.body, "grill search");
    if (
      fair &&
      attempt < SEARCH_THROTTLE_RETRIES &&
      typeof fair.retry_after_seconds === "number" &&
      Number.isFinite(fair.retry_after_seconds) &&
      fair.retry_after_seconds > 0 &&
      fair.retry_after_seconds <= SEARCH_THROTTLE_MAX_WAIT_SECONDS
    ) {
      if (await throttle.sleep(fair.retry_after_seconds * 1000, _ctx.signal)) continue;
    }
    break;
  }
  const authErr = interpretAuthError(args.token, res.status, res.body, "grill search");
  if (authErr) return codedError(authErr.code, authErr.message);
  const fairUse = interpretFairUse(res.status, res.body, "grill search");
  if (fairUse) return toolError(fairUse);
  const unknown429 = interpretUnknownTooManyRequests(res.status, res.body, "grill search");
  if (unknown429) return toolError(unknown429);
  const conflict = interpretProjectConflict(res.status, res.body, "grill search");
  if (conflict) return codedError(ErrorCode.InvalidInput, conflict.message);
  if (res.status !== 200) {
    return codedError(ErrorCode.UpstreamError, upstreamHTTPMessage("grill search", res.status, res.body), { httpStatus: res.status });
  }

  let parsed: { context?: string; assets?: Record<string, unknown> | null };
  try {
    parsed = JSON.parse(new TextDecoder("utf-8").decode(res.body)) as {
      context?: string;
      assets?: Record<string, unknown> | null;
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return codedError(ErrorCode.ParseError, `grill search: parse response: ${msg}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return codedError(ErrorCode.ParseError, "grill search: parse response: not a JSON object");
  }

  // Surface return_assets figures/tables (keyed by doc_id; images are base64
  // data URIs) when present. Treat null and absent identically (omit), so the
  // structured output matches the Go variant's `omitzero` map byte-for-byte on
  // every upstream shape: grill emits `assets: null` when there are no figures,
  // which api/go's `omitempty` then collapses to absent — either way we drop it.
  const out: { context: string; assets?: Record<string, unknown>; scope?: Record<string, unknown> } = {
    context: parsed.context ?? "",
  };
  if (parsed.assets !== undefined && parsed.assets !== null) {
    out.assets = parsed.assets;
  }
  const { source } = projectIDSource(token, args.project_id);
  const scope = await resolveScope(client, token, projectID, "", source);
  const scopeOut = scopeFields(scope);
  if (scopeOut) out.scope = scopeOut;
  // Use the context string (the prompt-ready RAG block) as the text content so
  // the assets payload — which can carry large base64 image data URIs — isn't
  // duplicated into the text block alongside structuredContent.
  return successResult(out, out.context);
}
