import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { codedError, ErrorCode, getToken, interpretAuthError, isProjectKey, successResult, upstreamHTTPMessage, type ToolContext } from "../common.js";
import { GrillClient } from "../client/grillClient.js";

interface ProjectInfo {
  id: string;
  name?: string;
  product?: string;
  protected?: boolean;
  org_id?: string;
}

export async function grillProjects(
  args: Record<string, unknown>,
  _ctx: ToolContext,
): Promise<CallToolResult> {
  const token = getToken(args.token);
  if (token === "") {
    return codedError(ErrorCode.MissingToken, "token is required (provide token or set POMA_API_KEY on the server)");
  }

  const product =
    typeof args.product === "string" && args.product !== "" ? args.product : undefined;

  // GrillClient with no projectID — listProjects doesn't send X-Project-ID.
  const client = new GrillClient(token);
  // A project API key cannot list the account's projects (the gateway answers
  // 403 "project API keys are not accepted on this endpoint"). It can ask
  // /projects/info for the one project it is bound to — answer with that
  // instead of a dead-end forbidden error.
  const projectKey = isProjectKey(token);
  let res;
  try {
    res = projectKey ? await client.projectInfo() : await client.listProjects(product);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return codedError(ErrorCode.TransportError, `grill projects: ${msg}`);
  }

  const authErr = interpretAuthError(args.token, res.status, res.body, "grill projects");
  if (authErr) return codedError(authErr.code, authErr.message);
  const text = new TextDecoder("utf-8").decode(res.body);
  if (res.status !== 200) {
    return codedError(ErrorCode.UpstreamError, upstreamHTTPMessage("grill projects", res.status, res.body), {
      httpStatus: res.status,
    });
  }

  let projects: ProjectInfo[];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (projectKey) {
      const info = parsed as ProjectInfo & { project_id?: string };
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || (typeof info.id !== "string" && typeof info.project_id !== "string")) {
        return codedError(ErrorCode.ParseError, `grill projects: parse /projects/info response: ${text}`);
      }
      if (typeof info.id !== "string") info.id = info.project_id ?? "";
      // The key binds one project; honour a product filter the same way the listing would.
      projects = product && info.product !== product ? [] : [info];
    } else if (Array.isArray(parsed)) {
      projects = parsed as ProjectInfo[];
    } else if (
      parsed !== null &&
      typeof parsed === "object" &&
      "projects" in (parsed as object) &&
      Array.isArray((parsed as Record<string, unknown>).projects)
    ) {
      projects = (parsed as Record<string, unknown>).projects as ProjectInfo[];
    } else {
      return codedError(ErrorCode.ParseError, `grill projects: unexpected response shape: ${text}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return codedError(ErrorCode.ParseError, `grill projects: parse response: ${msg}`);
  }

  if (projects.length === 0) {
    return successResult({ projects: "No accessible projects found." });
  }

  const lines = [
    projectKey
      ? "Project bound to this project API key (project keys cannot list an account's other projects; use an account API key or login token for the full list):"
      : "Projects:",
  ];
  for (const p of projects) {
    let line = `- ${p.name ?? p.id} (project_id: ${p.id}, product: ${p.product ?? "unknown"}, protected: ${p.protected ?? false}`;
    if (p.org_id) line += `, org: ${p.org_id}`;
    line += ")";
    lines.push(line);
  }

  return successResult({ projects: lines.join("\n") });
}
