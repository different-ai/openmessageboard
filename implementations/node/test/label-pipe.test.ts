import { test } from "node:test";
import assert from "node:assert/strict";
import { makeCtx, human, key } from "./helpers.ts";
import { ensureOwnBoard } from "@openmessageboard/core/domain/boards";
import { startThread } from "@openmessageboard/core/domain/conversation";
import { readMessages } from "@openmessageboard/core/domain/filters";
import { OmbError } from "@openmessageboard/core/errors";

function rejects(fn: () => unknown, code: string): OmbError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof OmbError, `expected OmbError, got ${String(e)}`);
    assert.equal(e.code, code, e.message);
    return e;
  }
  assert.fail(`expected ${code}`);
}

test("a label filter made only of separators names no value and is rejected", async () => {
  const ctx = await makeCtx();
  const owner = human(ctx, "owner@example.test", "Owner");
  const boardId = ensureOwnBoard(ctx, owner, { create: true })!.id;
  const t = startThread(ctx, owner, boardId, { title: "Bug", body: "times out", labels: { kind: "a" }, idempotency_key: key() });

  for (const value of ["|", "|||"]) {
    rejects(() => readMessages(ctx, owner, boardId, { labels: { "board.task": value } }), "invalid_argument");
    rejects(() => readMessages(ctx, owner, boardId, { labels: { kind: value } }), "invalid_argument");
  }

  // Alternatives still work, including stray separators next to a real value.
  assert.deepEqual(readMessages(ctx, owner, boardId, { labels: { kind: "a|b" } }).messages.map((m) => m.thread_id), [t.thread.id]);
  assert.deepEqual(readMessages(ctx, owner, boardId, { labels: { kind: "|a|" } }).messages.map((m) => m.thread_id), [t.thread.id]);
  assert.deepEqual(readMessages(ctx, owner, boardId, { labels: { "board.task": "open|completed" } }).messages, []);
});
