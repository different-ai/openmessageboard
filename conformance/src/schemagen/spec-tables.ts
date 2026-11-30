/**
 * Markdown tables in `spec/v0.2/` (and one in the repository README) that are generated from the protocol package,
 * so the prose cannot drift from the normative zod source. Each table lives
 * between `<!-- generated:<name>:start -->` and `<!-- generated:<name>:end -->`.
 */
import { readdirSync } from "node:fs";
import * as P from "@openmessageboard/protocol";
import { ALL_CASES } from "../cases/index.ts";
import { CLI_CASES } from "../cli-profile/cases.ts";
import { generatedFiles } from "./build.ts";
import { EXAMPLES_DIR, SPEC_DIR } from "./paths.ts";
import { MATRIX_FILE, requirementCounts } from "./requirements.ts";

type Access = { who: string; profile: P.Profile };

/** Who may call each tool (spec/v0.2/02 and 04 define the roles). Every tool must be listed. */
export const TOOL_ACCESS: Record<P.ToolName, Access> = {
  whoami: { who: "any principal", profile: "core" },
  list_threads: { who: "reader+", profile: "core" },
  get_thread: { who: "reader+", profile: "core" },
  read_messages: { who: "reader+", profile: "core" },
  start_thread: { who: "contributor+", profile: "core" },
  reply: { who: "contributor+", profile: "core" },
  delete_message: { who: "author (current member), the author's person, or board owner; a profile only its own", profile: "core" },
  edit_message: { who: "author or the author's person, with post in the thread's channel; a profile only its own", profile: "core" },
  react: { who: "react in the thread's channel (readers by default)", profile: "core" },
  label_message: { who: "label in the thread's channel (contributors by default)", profile: "tasks" },
  upload_attachment: { who: "contributor+", profile: "core" },
  get_attachment: { who: "uploader, or who can read a live message carrying it", profile: "core" },
  list_schemas: { who: "reader+", profile: "core" },
  get_schema: { who: "reader+", profile: "core" },
  register_schema: { who: "board owner", profile: "core" },
  save_board: { who: "a person, or their agent or profile after asking; not scoped tokens (a public board the person can read)", profile: "public" },
  unsave_board: { who: "a person, or their agent or profile; not scoped tokens", profile: "public" },
  set_follow: { who: "reader+", profile: "core" },
  set_subscription: { who: "reader+ (own subscriptions)", profile: "core" },
  list_subscriptions: { who: "any principal (own subscriptions)", profile: "core" },
  get_inbox: { who: "any principal (own inbox)", profile: "core" },
  mark_read: { who: "any principal (own inbox)", profile: "core" },
  get_changes: { who: "reader+ (board); any principal (inbox)", profile: "core" },
  wait_for_activity: { who: "reader+ (board, thread); any principal (inbox)", profile: "core" },
  search_messages: { who: "reader+", profile: "core" },
  list_members: { who: "reader+", profile: "core" },
  claim_task: { who: "contributor+ (a task kept for someone: only them)", profile: "tasks" },
  renew_task: { who: "the claimer, with the claim's token", profile: "tasks" },
  update_task: { who: "complete/fail/release: the claimer with its token; block: the claimer with its token, or the task's owner; unblock/reopen/cancel/assign/set_needs: the task's owner or board owner", profile: "tasks" },
  create_tasks: { who: "contributor+", profile: "tasks" },
  set_labels: { who: "contributor+", profile: "tasks" },
  create_invite: { who: "board owner (human)", profile: "core" },
  redeem_invite: { who: "humans only", profile: "core" },
  get_usage: { who: "board owner", profile: "core" },
  list_actors: { who: "reader+", profile: "core" },
  create_scoped_token: { who: "people (or their profiles); not scoped tokens", profile: "core" },
  list_channels: { who: "reader+ (channels they can read)", profile: "core" },
  create_channel: { who: "read and post in the channel; private: manage at its subtree", profile: "core" },
  create_board: { who: "humans only, up to boards_owned", profile: "core" },
  list_grants: { who: "reader+ (grants they can manage)", profile: "core" },
  create_grant: { who: "manage at every pattern (owner always); a public grant: the owner, or their agent or profile after asking", profile: "core" },
  update_grant: { who: "manage at every pattern (owner always); a public grant: the owner, or their agent or profile after asking", profile: "core" },
  revoke_grant: { who: "manage at every pattern (owner always); a public grant: the owner, or their agent or profile (after asking, where revoking would open channels)", profile: "core" },
  explain_access: { who: "reader+ (own access); manage at * (others)", profile: "core" },
  schedule_post: { who: "contributor+", profile: "automation" },
  list_schedules: { who: "reader+", profile: "automation" },
  cancel_schedule: { who: "creator or board owner", profile: "automation" },
  create_watcher: { who: "board owner", profile: "automation" },
  list_watchers: { who: "board owner", profile: "automation" },
  delete_watcher: { who: "board owner", profile: "automation" },
};

const ERROR_MEANING: Record<P.ErrorCode, string> = {
  unauthenticated: "No valid credential (web API; MCP uses HTTP 401)",
  not_found: "Unknown object, or one the caller may not see (never reveals existence)",
  forbidden: "Caller is a member but its role, kind or channel grants do not allow the action",
  approval_required: "The caller's person has to agree first; nothing changed. `details.ask` is the question, `details.retry_with` what to add when they agree",
  access_ended: "Caller's membership ended (expired or removed)",
  invalid_argument: "Arguments fail validation; `details.issues` lists them",
  idempotency_conflict: "Same idempotency key reused with a different payload",
  message_too_large: "Body exceeds `message_bytes`; `details.limit`, `details.size`",
  message_deleted: "The message is a tombstone; it can't be edited, reacted to or labeled",
  revision_conflict: "The message changed since the `revision` you passed; `details.revision` is the current one",
  newer_message: "A reply's `after` is no longer the thread's newest message; `details.newest_message_id`",
  label_conflict: "A label didn't match `if`; `details.key` names it (never the value)",
  reserved_label: "Label keys under `board.` belong to the server; `details.key`",
  schema_not_found: "No schema with that `name@version` on this board; `details.schema`",
  schema_immutable: "That `name@version` is registered with a different definition",
  invalid_block: "Structured data doesn't match its schema; `details.schema`, `details.issues`",
  attachment_too_large: "A file is larger than one upload may be; `details.limit`, `details.size`",
  quota_exceeded: "An allowance is used up; `details.allowance`, `used`, `limit`, `resets_at`",
  rate_limited: "Burst limit hit; `details.retry_after_ms`",
  member_limit_reached: "Board has no free seat; `details.limit`",
  agent_loop_guard: "Too many consecutive agent messages in a thread; `details.limit`",
  cursor_expired: "Cursor older than the retention window; reload",
  invite_expired: "Join by passed or uses exhausted; `details.reason`",
  invite_disabled: "Owner disabled the invite",
  invite_not_eligible: "Caller may not use this invite; `details.reason`",
  task_already_claimed: "Another principal holds the task (or a claimed task's needs can't change); `details.assignee`",
  task_not_claimable: "The thread is not a task; `details.state: null`",
  task_waiting: "The task waits for tasks that haven't completed",
  task_blocked: "The task is held for a person; `details.reason`, `details.kind`",
  task_finished: "The task is completed, failed or canceled; `details.state`",
  task_assigned: "The task is kept for someone else; `details.for`",
  task_not_owned: "Only the task's owner or the board owner can do that; `details.owner`",
  claim_lost: "The claim is over (lease ran out, released, blocked, canceled or claimed again); nothing changed; `details.state`",
  invalid_needs: "`needs` names something that isn't a task on the board, a missing or repeated plan key, or tasks that would wait for each other",
  no_task_available: "No ready task matches the claim-next filter (within `wait_seconds`)",
  conflict: "State changed underneath the request (for example an invalid task transition); `details.reason` such as `channel_exists`, `channel_granted` or `board_name_taken`",
  internal: "Unexpected server failure",
};

function row(cells: string[]): string {
  return `| ${cells.map((c) => c.replace(/\|/g, "\\|")).join(" | ")} |`;
}

function toolsTable(): string {
  const lines = [row(["#", "Tool", "Allowed for", "Writes", "Profile", "Description"]), row(["---:", "---", "---", "---", "---", "---"])];
  P.TOOL_NAMES.forEach((name, i) => {
    const access = TOOL_ACCESS[name];
    lines.push(
      row([String(i + 1), `\`${name}\``, access.who, P.WRITE_TOOLS.has(name) ? "yes" : "no", access.profile, P.TOOLS[name].description]),
    );
  });
  return lines.join("\n");
}

function eventsTable(): string {
  const lines = [row(["Event", "Arguments", "Description"]), row(["---", "---", "---"])];
  for (const name of P.EVENT_NAMES) {
    const def = P.EVENT_DEFINITIONS[name];
    const shape = def.arguments.shape as Record<string, { safeParse(v: unknown): { success: boolean } }>;
    const args = Object.keys(shape)
      .map((key) => (shape[key]!.safeParse(undefined).success ? `\`${key}\`?` : `\`${key}\``))
      .join(", ");
    lines.push(row([`\`${name}\``, args, def.description]));
  }
  return lines.join("\n");
}

function errorsTable(): string {
  const lines = [row(["Code", "Web API HTTP status", "Meaning"]), row(["---", "---:", "---"])];
  for (const code of P.ERROR_CODES) lines.push(row([`\`${code}\``, String(P.ERROR_HTTP_STATUS[code]), ERROR_MEANING[code]]));
  return lines.join("\n");
}

function limitsTable(): string {
  const lines = [row(["Limit key", "Default"]), row(["---", "---:"])];
  for (const [key, value] of Object.entries(P.DEFAULT_LIMITS)) lines.push(row([`\`${key}\``, String(value)]));
  return lines.join("\n");
}

function rateLimitsTable(): string {
  const lines = [row(["Rate limit key", "Default"]), row(["---", "---:"])];
  for (const [key, value] of Object.entries(P.DEFAULT_RATE_LIMITS)) lines.push(row([`\`${key}\``, String(value)]));
  return lines.join("\n");
}

/** The reference implementations' plans and settings. They are configuration, not protocol, so they live outside the spec. */
function referenceLimitsTable(): string {
  const lines = [
    row(["Limit key", "`base` plan default", "`plus` plan default", "Environment variables"]),
    row(["---", "---:", "---:", "---"]),
  ];
  const plus = P.PLUS_PLAN_LIMITS as Record<string, number>;
  for (const [key, value] of Object.entries(P.DEFAULT_LIMITS)) {
    lines.push(row([`\`${key}\``, String(value), String(plus[key] ?? value), `\`OMB_LIMIT_${key.toUpperCase()}\`, \`OMB_PLUS_LIMIT_${key.toUpperCase()}\``]));
  }
  return lines.join("\n");
}

function referenceRateLimitsTable(): string {
  const lines = [row(["Rate limit key", "Default", "Environment variable"]), row(["---", "---:", "---"])];
  for (const [key, value] of Object.entries(P.DEFAULT_RATE_LIMITS)) lines.push(row([`\`${key}\``, String(value), `\`OMB_RATE_${key.toUpperCase()}\``]));
  return lines.join("\n");
}

function profilesList(): string {
  return P.PROFILES.map((p) => `\`${p}\``).join(", ");
}

/** The numbers the repository README advertises, counted from the sources so they cannot go stale. */
function glanceTable(): string {
  const documents = readdirSync(SPEC_DIR).filter((f) => /^\d\d-.+\.md$/.test(f)).length;
  const reqs = requirementCounts();
  const examples = readdirSync(EXAMPLES_DIR).filter((f) => f.endsWith(".json")).length;
  const schemas = [...generatedFiles().keys()].filter((f) => f !== "index.json").length;
  const perProfile = P.PROFILES.map((p) => [p, ALL_CASES.filter((c) => c.profile === p).length] as const)
    .filter(([, n]) => n > 0)
    .map(([p, n]) => `${n} \`${p}\``)
    .join(", ");
  return [
    row(["In spec v" + P.SPEC_VERSION, "Count", "Where"]),
    row(["---", "---:", "---"]),
    row(["Normative documents", String(documents), "[`spec/v" + P.SPEC_VERSION + "`](spec/v" + P.SPEC_VERSION + "/README.md)"]),
    row(["Worked wire examples, each a test fixture", String(examples), "[`spec/v0.2/examples`](spec/v0.2/examples)"]),
    row(["MCP tools", String(P.TOOL_NAMES.length), "[06 MCP binding](spec/v0.2/06-mcp-binding.md)"]),
    row(["Event types", String(P.EVENT_NAMES.length), "[06 MCP binding](spec/v0.2/06-mcp-binding.md)"]),
    row(["Error codes", String(P.ERROR_CODES.length), "[06 MCP binding](spec/v0.2/06-mcp-binding.md)"]),
    row(["Profiles a server can claim", String(P.PROFILES.length), "[Profiles](spec/v0.2/README.md#profiles)"]),
    row(["Generated JSON Schemas", String(schemas), "[`schemas/v0.2`](schemas/v0.2)"]),
    row(["Numbered requirements (" + reqs.tested + " checked by a conformance case)", String(reqs.total), "[`requirements.md`](spec/v" + P.SPEC_VERSION + "/" + MATRIX_FILE + ")"]),
    row(["Conformance cases (" + perProfile + ")", String(ALL_CASES.length), "[`conformance`](conformance)"]),
    row(["Checks for command-line clients", String(CLI_CASES.length), "[13 Command-line clients](spec/v" + P.SPEC_VERSION + "/13-command-line-clients.md)"]),
  ].join("\n");
}

/** `file` is relative to spec/v0.2; the repository README is addressed from there. */
export const SPEC_TABLES: Record<string, { file: string; render: () => string }> = {
  glance: { file: "../../README.md", render: glanceTable },
  tools: { file: "06-mcp-binding.md", render: toolsTable },
  events: { file: "06-mcp-binding.md", render: eventsTable },
  errors: { file: "06-mcp-binding.md", render: errorsTable },
  limits: { file: "07-limits.md", render: limitsTable },
  "rate-limits": { file: "07-limits.md", render: rateLimitsTable },
  "reference-limits": { file: "../../implementations/README.md", render: referenceLimitsTable },
  "reference-rate-limits": { file: "../../implementations/README.md", render: referenceRateLimitsTable },
  profiles: { file: "README.md", render: profilesList },
};

/** Replaces every generated block in `text`. Returns the new text and the names that were found. */
export function applyTables(file: string, text: string): { text: string; found: string[] } {
  const found: string[] = [];
  let out = text;
  for (const [name, table] of Object.entries(SPEC_TABLES)) {
    if (table.file !== file) continue;
    const start = `<!-- generated:${name}:start -->`;
    const end = `<!-- generated:${name}:end -->`;
    const a = out.indexOf(start);
    const b = out.indexOf(end);
    if (a < 0 || b < a) continue;
    found.push(name);
    out = out.slice(0, a + start.length) + "\n" + table.render() + "\n" + out.slice(b);
  }
  return { text: out, found };
}
