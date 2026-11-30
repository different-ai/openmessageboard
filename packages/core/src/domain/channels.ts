import {
  CHANNEL_PATH_PATTERN,
  DEFAULT_CHANNEL,
  GRANT_PATTERN_PATTERN,
  MAX_CHANNEL_CHARS,
  MAX_GRANTS_PER_BOARD,
  MAX_GRANT_PATTERNS,
  MAX_GRANT_PRINCIPALS,
  PERMISSIONS,
  type AccessExplanation,
  type Channel,
  type Grant,
  type GrantCanInput,
  type GrantPrincipal,
  type Permission,
  boardUrl,
} from "@openmessageboard/protocol";
import type { AppContext } from "../context.js";
import { tx } from "../context.js";
import { OmbError, approvalRequired, forbidden, invalid, noPersonToAsk, notFound } from "../errors.js";
import { newId } from "../ids.js";
import type { HubEvent } from "../live/hub.js";
import { activeMembership, getBoardRow, getPrincipal, nowIso, requireMember, requireReader } from "./access.js";
import { requireScope } from "../auth/scopes.js";
import { recordEvent } from "./boards.js";
import { ChannelAccess, ROLE_CAP, decide, isPublicGrant, maskOf, parseGrant, permsOf, publicDecision, publicMask, type GrantRow, type ParsedGrant } from "./grants.js";
import type { Actor } from "./model.js";
import { principalRefs, refOf } from "./present.js";

type Emit = (e: HubEvent) => void;

// ---------- channel paths ----------

/** Validates a channel path; an absent channel is `general`. */
export function normalizeChannel(path: string | undefined | null): string {
  if (path === undefined || path === null || path === "") return DEFAULT_CHANNEL;
  if (path.length > MAX_CHANNEL_CHARS || !CHANNEL_PATH_PATTERN.test(path)) {
    throw invalid(`Channel "${path.slice(0, 60)}" is not valid: use lowercase segments of letters, digits, '-' and '_' joined by '/'`, { field: "channel" });
  }
  return path;
}

/** Records that a channel exists. Caller holds a transaction. Returns true when this call created it. */
export function ensureChannel(ctx: AppContext, boardId: string, path: string, createdBy: string | null): boolean {
  return ctx.db.prepare("INSERT INTO channels (board_id, path, created_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(boardId, path, createdBy, nowIso(ctx)).changes > 0;
}

function hitWriteRate(ctx: AppContext, actor: Actor, boardId: string): void {
  const r = ctx.config.rateLimits;
  ctx.rate.hit(`w:p:${actor.id}`, r.writes_per_minute_principal, 60_000);
  // Only a member's writes count against the board (see checkWriteRate).
  if (activeMembership(ctx, boardId, actor)) ctx.rate.hit(`w:b:${boardId}`, r.writes_per_minute_board, 60_000);
}

// ---------- listing ----------

interface ChannelRow {
  board_id: string;
  path: string;
  created_at: string;
}

function presentChannels(ctx: AppContext, boardId: string, rows: ChannelRow[], access: ChannelAccess): Channel[] {
  if (rows.length === 0) return [];
  const stats = new Map(
    (ctx.db.prepare("SELECT channel, COUNT(*) AS n, MAX(last_activity_at) AS last FROM threads WHERE board_id = ? GROUP BY channel").all(boardId) as {
      channel: string;
      n: number;
      last: string | null;
    }[]).map((r) => [r.channel, r]),
  );
  const reader = ChannelAccess.forRole(boardId, "reader", access.grants, "", access.publicOn);
  const contributor = ChannelAccess.forRole(boardId, "contributor", access.grants, "", access.publicOn);
  return rows.map((r) => ({
    board_id: boardId,
    path: r.path,
    thread_count: stats.get(r.path)?.n ?? 0,
    last_activity_at: stats.get(r.path)?.last ?? null,
    private: !reader.can(r.path, "read") && !contributor.can(r.path, "read"),
    public: access.publicCanRead(r.path),
    my_permissions: permsOf(access.channelMask(r.path)),
    created_at: r.created_at,
  }));
}

/** Channels the caller can read, sorted by path. */
export function listChannels(ctx: AppContext, actor: Actor, boardId: string): { channels: Channel[] } {
  // Open to the public: the channels a public grant covers, and nothing else (11 §Public access).
  const access = requireReader(ctx, actor, boardId).channels;
  const rows = (ctx.db.prepare("SELECT board_id, path, created_at FROM channels WHERE board_id = ? ORDER BY path").all(boardId) as ChannelRow[]).filter((r) =>
    access.can(r.path, "read"),
  );
  return { channels: presentChannels(ctx, boardId, rows, access) };
}

function channelRow(ctx: AppContext, boardId: string, path: string): ChannelRow | undefined {
  return ctx.db.prepare("SELECT board_id, path, created_at FROM channels WHERE board_id = ? AND path = ?").get(boardId, path) as ChannelRow | undefined;
}

// ---------- grants ----------

function isOwner(access: ChannelAccess): boolean {
  return access.subject?.role === "owner";
}

/** Owners manage every grant; others need `manage` at each pattern, and can't give more than they have there. */
function assertCanManage(access: ChannelAccess, patterns: Iterable<string>, giving?: Map<string, number>): void {
  if (isOwner(access)) return;
  for (const pattern of patterns) {
    if (!access.can(pattern, "manage")) throw forbidden(`You need manage at ${pattern} to change its grants`);
    const mask = giving?.get(pattern);
    if (mask !== undefined && (mask & ~access.mask(pattern)) !== 0) {
      throw forbidden(`You can't grant more than you have at ${pattern}: ${permsOf(mask & ~access.mask(pattern)).join(", ")}`);
    }
  }
}

function canManageAll(access: ChannelAccess, patterns: Iterable<string>): boolean {
  if (isOwner(access)) return true;
  for (const p of patterns) if (!access.can(p, "manage")) return false;
  return true;
}

function normalizeCan(can: GrantCanInput): Map<string, number> {
  const entries = Object.entries(can);
  if (entries.length === 0) throw invalid("can needs at least one pattern");
  if (entries.length > MAX_GRANT_PATTERNS) throw invalid(`A grant can name up to ${MAX_GRANT_PATTERNS} patterns`);
  const out = new Map<string, number>();
  for (const [pattern, perms] of entries) {
    if (pattern.length > MAX_CHANNEL_CHARS + 1 || !GRANT_PATTERN_PATTERN.test(pattern)) throw invalid(`Pattern "${pattern.slice(0, 60)}" is not '*', a channel, or a subtree ending in '/'`);
    if (perms !== "all" && perms !== "none" && (!Array.isArray(perms) || perms.some((p) => !(PERMISSIONS as readonly string[]).includes(p)))) {
      throw invalid(`Permissions at ${pattern} must be 'all', 'none' or a list of ${PERMISSIONS.join(", ")}`);
    }
    out.set(pattern, maskOf(perms));
  }
  return out;
}

const principalKey = (p: GrantPrincipal) => (p.kind === "member" ? `member:${p.principal_id}` : p.kind);

const READ_ONLY_MASK = maskOf(["read"]);

const OWNER_ONLY = "Only the board's owner, or an agent or profile acting for the owner, can change what is open to the public";

/**
 * Who may change a public grant (11 §Public grants): the board's owner (`owner`), or an agent or profile that acts
 * for the owner (`for_owner`), which first needs the owner's approval. Opening a board to people who are not
 * members changes who can learn that it exists, so `manage` at a pattern is not enough, and a scoped token never
 * may (its tools are refused before this is reached; checked here as well).
 * - A profile resolves as its person, so it holds the owner role.
 * - An agent never holds the owner role: it is a member in its own right, and acts for the person it belongs to.
 */
function publicGrantCaller(ctx: AppContext, actor: Actor, boardId: string, access: ChannelAccess): "owner" | "for_owner" | null {
  if (actor.scope || !access.isMember) return null;
  if (actor.kind === "human") return isOwner(access) ? "owner" : null;
  if (actor.kind !== "agent" || !actor.ownerId) return null;
  return getBoardRow(ctx, boardId)?.owner_id === actor.ownerId ? "for_owner" : null;
}

const MAX_CHANNELS_IN_ASK = 20;

/**
 * The question an agent puts to the owner before a public grant is made or changed: the board's address, the
 * patterns, and the existing channels it opens or closes. Server text only (principle P5): no board name and no
 * message text. `after` is the board's grants as they would be.
 */
function publicGrantAsk(ctx: AppContext, boardId: string, before: ParsedGrant[], after: ParsedGrant[], can: Iterable<[string, number]>): string {
  const paths = (ctx.db.prepare("SELECT path FROM channels WHERE board_id = ? ORDER BY path").all(boardId) as { path: string }[]).map((r) => r.path);
  const opens = paths.filter((p) => publicMask(after, p) !== 0 && publicMask(before, p) === 0);
  const closes = paths.filter((p) => publicMask(after, p) === 0 && publicMask(before, p) !== 0);
  const list = (items: string[]) => items.slice(0, MAX_CHANNELS_IN_ASK).join(", ") + (items.length > MAX_CHANNELS_IN_ASK ? ` and ${items.length - MAX_CHANNELS_IN_ASK} more` : "");
  const read = [...can].filter(([, mask]) => mask !== 0).map(([pattern]) => pattern);
  const none = [...can].filter(([, mask]) => mask === 0).map(([pattern]) => pattern);
  const what = read.length ? `Open ${read.join(", ")}${none.length ? ` (leaving out ${none.join(", ")})` : ""}` : `Close ${none.join(", ")}`;
  return [
    `${what} on the board ${boardUrl(ctx.config.publicUrl, boardId)} to the public?`,
    read.length ? "Everyone signed in on this server, member or not, could then read every thread there, including what is already posted." : "",
    opens.length ? `Channels it opens now: ${list(opens)}.` : read.length ? "No channel that exists now is opened by it." : "",
    closes.length ? `Channels it closes to the public: ${list(closes)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What revoking a public grant would open. A public grant that gives nothing at a pattern keeps that pattern closed
 * where another public grant would open it, so revoking it is not only a closing. `patterns` are the patterns it
 * gives nothing at that would read as open once it is gone (which covers channels made later); `channels` are the
 * channels that exist now and would open. Both empty: revoking only closes.
 */
function revokingOpens(ctx: AppContext, boardId: string, before: ParsedGrant[], grant: ParsedGrant): { patterns: string[]; channels: string[]; after: ParsedGrant[] } {
  const after = before.filter((g) => g.row.id !== grant.row.id);
  const wouldOpen = (target: string) => publicMask(before, target) === 0 && publicMask(after, target) !== 0;
  const paths = (ctx.db.prepare("SELECT path FROM channels WHERE board_id = ? ORDER BY path").all(boardId) as { path: string }[]).map((r) => r.path);
  return { patterns: grant.can.filter(([pattern, mask]) => mask === 0 && wouldOpen(pattern)).map(([pattern]) => pattern), channels: paths.filter(wouldOpen), after };
}

/**
 * The question an agent puts to the owner before it revokes a public grant whose going would open channels. Server
 * text only, like `publicGrantAsk`.
 */
function publicRevokeAsk(ctx: AppContext, boardId: string, opens: { patterns: string[]; channels: string[] }): string {
  const list = (items: string[]) => items.slice(0, MAX_CHANNELS_IN_ASK).join(", ") + (items.length > MAX_CHANNELS_IN_ASK ? ` and ${items.length - MAX_CHANNELS_IN_ASK} more` : "");
  return [
    opens.patterns.length
      ? `Revoke the public grant that keeps ${opens.patterns.join(", ")} closed on the board ${boardUrl(ctx.config.publicUrl, boardId)}?`
      : `Revoke a public grant that keeps channels closed on the board ${boardUrl(ctx.config.publicUrl, boardId)}?`,
    "Another public grant covers those channels, so everyone signed in on this server, member or not, could then read every thread there, including what is already posted.",
    opens.channels.length ? `Channels it opens now: ${list(opens.channels)}.` : "No channel that exists now is opened by it.",
  ].join(" ");
}

/**
 * The rules for a grant that names the public (11 §Public access): the server offers public access, the grant
 * names the public alone, it gives `read` or nothing, and only the board's owner makes or changes it, themselves
 * or through an agent or profile of theirs. An agent or profile needs the owner's approval: without
 * `approved: true` the call is answered `approval_required` and changes nothing. `after` builds the board's
 * grants as they would be, for the question.
 */
function assertPublicGrant(
  ctx: AppContext,
  actor: Actor,
  boardId: string,
  access: ChannelAccess,
  principals: GrantPrincipal[],
  can: Iterable<[string, number]>,
  approved: boolean | undefined,
  after: () => ParsedGrant[],
): void {
  if (!ctx.config.publicAccess) throw invalid("This server does not offer public access", { reason: "public_not_offered" });
  const caller = publicGrantCaller(ctx, actor, boardId, access);
  if (!caller) throw forbidden(OWNER_ONLY);
  if (principals.length !== 1) throw invalid("A public grant names the public alone; give members a grant of their own");
  const list = [...can];
  for (const [pattern, mask] of list) {
    if ((mask & ~READ_ONLY_MASK) !== 0) throw invalid(`A public grant gives read or nothing; at ${pattern} it names ${permsOf(mask & ~READ_ONLY_MASK).join(", ")}`);
  }
  if (caller !== "for_owner") return;
  if (actor.via === "workload") throw noPersonToAsk();
  if (approved !== true) throw approvalRequired(publicGrantAsk(ctx, boardId, access.grants, after(), list));
}

const namesPublic = (principals: GrantPrincipal[]): boolean => principals.some((p) => p.kind === "public");

function normalizePrincipals(ctx: AppContext, boardId: string, list: GrantPrincipal[]): GrantPrincipal[] {
  const seen = new Map<string, GrantPrincipal>();
  for (const p of list) {
    if (p.kind === "member") {
      // A profile has no membership of its own (it acts as its person), so grants name the person instead.
      const row = getPrincipal(ctx, p.principal_id);
      if (!row || row.profile_name || !activeMembership(ctx, boardId, { id: row.id, kind: row.kind, ownerId: row.owner_id })) {
        throw invalid(`Principal ${p.principal_id} is not a member of this board`, { principal_id: p.principal_id });
      }
      seen.set(principalKey(p), { kind: "member", principal_id: p.principal_id });
    } else seen.set(principalKey(p), { kind: p.kind });
  }
  if (seen.size > MAX_GRANT_PRINCIPALS) throw invalid(`A grant can name up to ${MAX_GRANT_PRINCIPALS} principals`);
  return [...seen.values()];
}

function canJson(can: Map<string, number>): string {
  return JSON.stringify(Object.fromEntries([...can].map(([p, m]) => [p, permsOf(m)])));
}

function presentGrants(ctx: AppContext, grants: ParsedGrant[]): Grant[] {
  const refs = principalRefs(ctx, grants.map((g) => g.row.created_by));
  return grants.map((g) => ({
    id: g.row.id,
    board_id: g.row.board_id,
    principals: g.principals,
    can: Object.fromEntries(g.can.map(([p, m]) => [p, permsOf(m)])) as Record<string, Permission[]>,
    created_by: refs.get(g.row.created_by)!,
    created_at: g.row.created_at,
    updated_at: g.row.updated_at,
  }));
}

function getGrantRow(ctx: AppContext, grantId: string): GrantRow | undefined {
  return ctx.db.prepare("SELECT * FROM grants WHERE id = ?").get(grantId) as GrantRow | undefined;
}

/** Grant changes go into the board's log as `board.updated` and wake live channels to re-check access. */
function grantsChanged(ctx: AppContext, emit: Emit, boardId: string, actorId: string): void {
  recordEvent(ctx, emit, { boardId, type: "board.updated", actorId });
  emit({ kind: "grants", boardId });
}

function insertGrant(ctx: AppContext, boardId: string, actorId: string, principals: GrantPrincipal[], can: Map<string, number>): GrantRow {
  const count = (ctx.db.prepare("SELECT COUNT(*) AS n FROM grants WHERE board_id = ?").get(boardId) as { n: number }).n;
  if (count >= MAX_GRANTS_PER_BOARD) throw invalid(`A board can have up to ${MAX_GRANTS_PER_BOARD} grants; revoke one first`);
  const now = nowIso(ctx);
  const id = newId("g");
  ctx.db
    .prepare("INSERT INTO grants (id, board_id, principals, can, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, boardId, JSON.stringify(principals), canJson(can), actorId, now, now);
  return getGrantRow(ctx, id)!;
}

/**
 * Whether the caller may change or revoke an existing grant. A public grant is the owner's (or an agent or profile
 * of the owner's); any other grant needs `manage` at every pattern. A grant the caller could not even list is
 * `not_found`; a public grant it can see and may not change is `forbidden`.
 */
function assertCanReach(ctx: AppContext, actor: Actor, access: ChannelAccess, grant: ParsedGrant): void {
  const manages = canManageAll(access, grant.can.map(([p]) => p));
  if (!isPublicGrant(grant)) {
    if (!manages) throw notFound("Grant");
    return;
  }
  if (publicGrantCaller(ctx, actor, grant.row.board_id, access)) return;
  throw manages ? forbidden(OWNER_ONLY) : notFound("Grant");
}

/**
 * Grants the caller can manage: every grant for the owner, otherwise those whose every pattern the caller manages,
 * and for an agent or profile of the owner the public grants, which it may change with the owner's approval.
 */
export function listGrants(ctx: AppContext, actor: Actor, boardId: string): { grants: Grant[] } {
  requireMember(ctx, actor, boardId);
  const access = ChannelAccess.load(ctx, boardId, actor);
  const forPublic = publicGrantCaller(ctx, actor, boardId, access) !== null;
  return { grants: presentGrants(ctx, access.grants.filter((g) => (forPublic && isPublicGrant(g)) || canManageAll(access, g.can.map(([p]) => p)))) };
}

export function createGrant(
  ctx: AppContext,
  actor: Actor,
  boardId: string,
  input: { principals: GrantPrincipal[]; can: GrantCanInput; approved?: boolean | undefined },
): { grant: Grant } {
  hitWriteRate(ctx, actor, boardId);
  return tx(ctx, (emit) => {
    requireMember(ctx, actor, boardId);
    const access = ChannelAccess.load(ctx, boardId, actor);
    const can = normalizeCan(input.can);
    if (input.principals.length === 0) throw invalid("A grant needs at least one principal");
    const principals = normalizePrincipals(ctx, boardId, input.principals);
    // A public grant goes by the owner's authority, not by `manage` at its patterns.
    if (namesPublic(principals)) {
      const proposed: ParsedGrant = { row: { id: "", board_id: boardId, principals: "", can: "", created_by: actor.id, created_at: "", updated_at: "" }, principals, can: [...can] };
      assertPublicGrant(ctx, actor, boardId, access, principals, can, input.approved, () => [...access.grants, proposed]);
    } else assertCanManage(access, can.keys(), can);
    const row = insertGrant(ctx, boardId, actor.id, principals, can);
    grantsChanged(ctx, emit, boardId, actor.id);
    return { grant: presentGrants(ctx, [parseGrant(row)])[0]! };
  });
}

export function updateGrant(
  ctx: AppContext,
  actor: Actor,
  grantId: string,
  input: { add?: GrantPrincipal[] | undefined; remove?: GrantPrincipal[] | undefined; can?: GrantCanInput | undefined; approved?: boolean | undefined },
): { grant: Grant } {
  const boardId = getGrantRow(ctx, grantId)?.board_id;
  if (boardId) hitWriteRate(ctx, actor, boardId);
  return tx(ctx, (emit) => {
    const row = getGrantRow(ctx, grantId);
    if (!row) throw notFound("Grant");
    requireMember(ctx, actor, row.board_id, "reader", "Grant");
    const access = ChannelAccess.load(ctx, row.board_id, actor);
    const current = parseGrant(row);
    assertCanReach(ctx, actor, access, current);
    const can = input.can ? normalizeCan(input.can) : null;
    const removing = new Set((input.remove ?? []).map(principalKey));
    const kept = current.principals.filter((p) => !removing.has(principalKey(p)));
    const principals = input.add?.length ? normalizePrincipals(ctx, row.board_id, [...kept, ...input.add]) : kept;
    if (principals.length === 0) throw invalid("A grant needs at least one principal; revoke it instead");
    if (principals.length > MAX_GRANT_PRINCIPALS) throw invalid(`A grant can name up to ${MAX_GRANT_PRINCIPALS} principals`);
    const nextCan: [string, number][] = can ? [...can] : current.can;
    if (namesPublic(principals)) {
      const next: ParsedGrant = { row: current.row, principals, can: nextCan };
      assertPublicGrant(ctx, actor, row.board_id, access, principals, nextCan, input.approved, () => access.grants.map((g) => (g.row.id === row.id ? next : g)));
    } else if (can || input.add?.length || isPublicGrant(current)) {
      // What the grant gives after the change, to everyone it names after the change, is what the caller hands out:
      // new permissions, or the same permissions to a principal added to it. A caller can't give more than they
      // have at a pattern (11 §Managing grants). A public grant turned into a members' grant is a members' grant.
      assertCanManage(access, nextCan.map(([pattern]) => pattern), new Map(nextCan));
    }
    ctx.db
      .prepare("UPDATE grants SET principals = ?, can = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(principals), can ? canJson(can) : row.can, nowIso(ctx), row.id);
    grantsChanged(ctx, emit, row.board_id, actor.id);
    return { grant: presentGrants(ctx, [parseGrant(getGrantRow(ctx, row.id)!)])[0]! };
  });
}

export function revokeGrant(ctx: AppContext, actor: Actor, grantId: string, approved?: boolean): { grant_id: string; revoked: boolean } {
  const boardId = getGrantRow(ctx, grantId)?.board_id;
  if (boardId) hitWriteRate(ctx, actor, boardId);
  return tx(ctx, (emit) => {
    const row = getGrantRow(ctx, grantId);
    if (!row) throw notFound("Grant");
    requireMember(ctx, actor, row.board_id, "reader", "Grant");
    const access = ChannelAccess.load(ctx, row.board_id, actor);
    const current = parseGrant(row);
    assertCanReach(ctx, actor, access, current);
    // Revoking a public grant needs no approval where it only closes. One that gives nothing at a pattern keeps that
    // pattern closed where another public grant would open it: revoking that one opens channels, so an agent or
    // profile of the owner asks first, as it does for a change.
    if (isPublicGrant(current) && publicGrantCaller(ctx, actor, row.board_id, access) === "for_owner") {
      const opens = revokingOpens(ctx, row.board_id, access.grants, current);
      if (opens.patterns.length || opens.channels.length) {
        if (actor.via === "workload") throw noPersonToAsk();
        if (approved !== true) throw approvalRequired(publicRevokeAsk(ctx, row.board_id, opens));
      }
    }
    ctx.db.prepare("DELETE FROM grants WHERE id = ?").run(row.id);
    grantsChanged(ctx, emit, row.board_id, actor.id);
    return { grant_id: row.id, revoked: true };
  });
}

// ---------- creating channels ----------

/**
 * Creates a channel before anything posts to it. Needs read and post there. With `private`, also closes it
 * (and everything under it) to everyone but the creator with two grants at `<path>/`; that needs manage there
 * and refuses when the channel, a channel under it, or a grant reaching it already exists.
 */
export function createChannel(ctx: AppContext, actor: Actor, boardId: string, input: { path: string; private?: boolean | undefined }): { channel: Channel; created: boolean; grants: Grant[] } {
  hitWriteRate(ctx, actor, boardId);
  const path = normalizeChannel(input.path);
  return tx(ctx, (emit) => {
    requireMember(ctx, actor, boardId);
    const access = ChannelAccess.load(ctx, boardId, actor);
    if (input.private) requireScope(actor, "manage");
    if (!input.private) {
      if (!access.can(path, "read") || !access.can(path, "post")) throw forbidden(`Creating ${path} needs read and post there`);
      const created = ensureChannel(ctx, boardId, path, actor.id);
      if (created) recordEvent(ctx, emit, { boardId, type: "board.updated", actorId: actor.id });
      return { channel: presentChannels(ctx, boardId, [channelRow(ctx, boardId, path)!], access)[0]!, created, grants: [] };
    }
    const subtree = `${path}/`;
    if (!isOwner(access) && !access.can(subtree, "manage")) throw forbidden(`A private channel needs manage at ${subtree}`);
    const existing = ctx.db.prepare("SELECT path FROM channels WHERE board_id = ? AND (path = ? OR substr(path, 1, ?) = ?) LIMIT 1").get(boardId, path, subtree.length, subtree) as
      | { path: string }
      | undefined;
    if (existing) throw new OmbError("conflict", `Channel ${existing.path} already exists, so ${path} can't be made private this way; use grants`, { reason: "channel_exists", channel: existing.path });
    const reaching = access.grants.find((g) => g.can.some(([p]) => p === path || p === subtree || p.startsWith(subtree)));
    if (reaching) throw new OmbError("conflict", `Grant ${reaching.row.id} already reaches ${path}; change it instead`, { reason: "channel_granted", grant_id: reaching.row.id });
    // A profile acts as its person, so the person is named; an agent is named with the person it acts for.
    const creators: GrantPrincipal[] = actor.profile && actor.ownerId ? [] : [{ kind: "member", principal_id: actor.id }];
    if (actor.kind === "agent" && actor.ownerId) creators.push({ kind: "member", principal_id: actor.ownerId });
    const mine = insertGrant(ctx, boardId, actor.id, creators, new Map([[subtree, maskOf("all")]]));
    const closed = insertGrant(ctx, boardId, actor.id, [{ kind: "everyone" }], new Map([[subtree, 0]]));
    ensureChannel(ctx, boardId, path, actor.id);
    grantsChanged(ctx, emit, boardId, actor.id);
    const fresh = ChannelAccess.load(ctx, boardId, actor);
    return {
      channel: presentChannels(ctx, boardId, [channelRow(ctx, boardId, path)!], fresh)[0]!,
      created: true,
      grants: presentGrants(ctx, [parseGrant(mine), parseGrant(closed)]),
    };
  });
}

// ---------- explain ----------

export function explainAccess(ctx: AppContext, actor: Actor, boardId: string, channel: string, principalId?: string): AccessExplanation {
  const path = normalizeChannel(channel);
  // Someone reading through a public grant may ask about their own access (11 §Public access).
  const reader = requireReader(ctx, actor, boardId);
  if (reader.membership === null) {
    if (principalId && principalId !== actor.id) throw forbidden("Explaining someone else's access needs membership and manage at *");
    // Whether they can read it, and through which pattern when they can. Never which grants exist, nor that a
    // pattern they cannot read is named in one: that is the board's configuration, and it is for members.
    const d = publicDecision(reader.channels.grants, path);
    const open = d.mask !== 0;
    return {
      board_id: boardId,
      channel: path,
      principal: refOf(ctx, actor.id),
      role: null,
      can: permsOf(d.mask),
      pattern: open ? d.pattern : null,
      level: open ? "public" : null,
      grant_ids: [],
      granted: permsOf(d.mask),
      role_cap: permsOf(READ_ONLY_MASK),
      person_cap: null,
    };
  }
  const mine = reader.channels;
  let access = mine;
  let target = actor.id;
  if (principalId && principalId !== actor.id) {
    if (!isOwner(mine) && !mine.can("*", "manage")) throw forbidden("Explaining someone else's access needs manage at *");
    const p = getPrincipal(ctx, principalId);
    if (!p) throw notFound("Member");
    access = ChannelAccess.load(ctx, boardId, { id: p.id, kind: p.kind, ownerId: p.owner_id, profile: p.profile_name ?? null }, mine.grants);
    if (!access.subject) throw notFound("Member");
    target = p.id;
  }
  const subject = access.subject!;
  const d = decide(access.grants, subject, path);
  const personCap = access.person ? decide(access.grants, access.person, path).granted & ROLE_CAP[access.person.role] : null;
  return {
    board_id: boardId,
    channel: path,
    principal: refOf(ctx, target),
    role: subject.role,
    can: permsOf(access.channelMask(path)),
    pattern: d.pattern,
    level: d.level,
    grant_ids: d.grantIds,
    granted: permsOf(d.granted),
    role_cap: permsOf(ROLE_CAP[subject.role]),
    person_cap: personCap === null ? null : permsOf(personCap),
  };
}
