# POMA Grill error codes

Every grill tool returns an error envelope alongside its normal output:

```json
{
  "error": "human-readable message",
  "code": "too_many_jobs",
  "retryable": true,
  "retry_after_seconds": 30
}
```

`isError` is `true` on the MCP response. Branch on `code`, never on the text of `error`.

## Retryable

Retry the identical call after `retry_after_seconds` (set for too_many_jobs, fair_use_* and 429/503 refusals, 5s when the API sent none; absent for other 5xx, transport_error and stream_error, where you back off yourself), except where a row below says otherwise: an ingest 503 can have been accepted, so check the project first.

| Code | Meaning | What to do |
|---|---|---|
| `too_many_jobs` | Account is at its concurrent-job ceiling. The document was **not** ingested. | Wait, retry the same call, and hold off on new ingests until running jobs finish. |
| `fair_use_ingest_stopped` | Ingest is paused by fair use. The document was **not** ingested. This is not job capacity: polling `grill_jobs_status` does not help. Search still works. | Tell the user. Retry the same ingest no sooner than `retry_after_seconds` (it can be long: it clears when the fair-use level recovers, at the latest at the next period refill). A job admitted earlier can fail with `429` and `fair use: ingest paused`: submit a fresh ingest after the pause clears. |
| `fair_use_search_throttled` | Search pace of the account's fair-use level exceeded. This is a throttle, not a failure. The tool retries inline only when `retry_after_seconds` is 10 or less; otherwise it returns the throttle at once. | Tell the user it was throttled, wait `retry_after_seconds`, retry the same search. |
| `transport_error` | Network failure reaching the API. | Retry with backoff. |
| `stream_error` | The status (SSE) stream dropped mid-job. | The job may still be running — prefer `grill_ingest_resume` with the known `job_id` over re-uploading. |
| `upstream_error` | An unexpected answer from the API: 5xx, or a 429 with an unrecognised reason. An ingest 503 carries `retry_after_seconds` and its outcome is unknown: check the original project with the same credentials via `grill_docs_list` first and use a matching document if there is one (re-ingesting is safe, it dedups, though a dedup hit can still use conversion credits). | `retryable` is authoritative: retry with backoff only when it is true (5xx, unrecognised 429, 503). Any other 4xx `upstream_error` is terminal. |

## Terminal

Do not retry. Fix the cause or abort and tell the user.

| Code | Meaning | What to do |
|---|---|---|
| `missing_token` | No credential resolved. | Set `POMA_API_KEY` on the server process, use the hosted endpoint's OAuth flow, or pass `token` on the call. |
| `auth_expired` | Credential rejected or expired. | Re-authenticate at [console.poma-ai.com](https://console.poma-ai.com). Say explicitly which key was rejected and which one is needed. |
| `payment_required` | Credits are exhausted or the payer's subscription ended (HTTP 402, `quota_exceeded`), or an unrecognised billing refusal: read the message. | Check the payer's subscription first and renew it if it ended. Add credits only if an active plan uses credits and the balance is exhausted. |
| `storage_cap_exceeded` | The plan's storage or file allowance is reached, or no subscription covers the project (HTTP 402). Credits do not help. | Delete documents you no longer need, move to a larger plan, or subscribe if no subscription covers the project. |
| `orga_subscription_required` | The organisation that owns the project has no subscription of its own (HTTP 402). Credits do not help. | An organisation admin needs to subscribe the organisation. |
| `forbidden` | Credential is valid but not authorized for this project or action. | Check the project with `grill_projects`; the key may be scoped to a different one. |
| `project_protected` | The target project blocks this operation. | Choose another project or lift the protection in the console. |
| `invalid_input` | Bad arguments — e.g. zero or two of `file_path`/`file_base64`/`url`, a path outside `GRILL_INGEST_ALLOWED_PREFIX`, `file_path` on the hosted HTTP server (refused unless the operator set `GRILL_INGEST_ALLOWED_PREFIX` to a dedicated directory), a payload over `GRILL_INGEST_MAX_BYTES`, or a `project_id`/`POMA_PROJECT_ID` that differs from the project the project API key is bound to (API `409 project_id_conflict`). | Fix the arguments. Never retry unchanged. |
| `parse_error` | The API response could not be decoded. | Report it; likely a server-side or version-skew bug. |
| `job_failed` | Ingestion ran and failed — usually an unsupported or corrupt file. | Report the message to the user. Re-uploading the same bytes will fail the same way. |

## Server-side limits

| Env var | Effect |
|---|---|
| `GRILL_INGEST_ALLOWED_PREFIX` | If set, `file_path` must resolve (after symlink evaluation) under this directory. Non-regular files are rejected. |
| `GRILL_INGEST_MAX_BYTES` | Max payload size. Unset means 512 MiB; `0` disables the limit. |
| `POMA_PROJECT_ID` | Default project for account-level API keys. |
| `POMA_API_BASE_URL` / `POMA_STATUS_API_BASE_URL` | Override the API and status-stream endpoints. |
