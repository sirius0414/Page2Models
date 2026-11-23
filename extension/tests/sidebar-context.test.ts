import assert from "node:assert/strict";
import test from "node:test";
import { createMaterialSnapshot, type DocumentIdentity } from "../src/materials/types";
import { resolvePages } from "../src/ui/composer-context";
import type { PageInfo } from "../src/pages/bridge";

function tab(id: number, url: string): PageInfo {
  const identity: DocumentIdentity = { url, documentKey: url, tabId: id, frameId: 0, documentId: "doc-" + id, navigationEpoch: 1 };
  return { identity, title: "Page " + id, origin: new URL(url).origin, permission: "document", browserPermission: true };
}

test("restoring A and B from C retains A live and B's saved version even if its URL also opened elsewhere", async () => {
  const a = tab(1, "https://example.test/a"), b = tab(2, "https://example.test/b"), c = tab(3, "https://example.test/c");
  const reopenedB = tab(4, b.identity.url);
  const snapshot = await createMaterialSnapshot({ kind: "page", source: { ...b.identity, title: b.title }, capturedAt: 123,
    text: "The text originally discussed", scope: { kind: "main", complete: true, description: "main" } });
  const pages = resolvePages([a, { ...b, snapshotId: snapshot.id }], [c, reopenedB, a], [snapshot]);
  assert.deepEqual(pages.map(item => item.live?.identity.tabId), [1, undefined]);
  assert.equal(pages[1]?.snapshot?.id, snapshot.id);
  assert.deepEqual(resolvePages([], [c], [snapshot]), []);
  assert.equal(resolvePages([{ ...reopenedB, snapshotId: snapshot.id }], [c], [snapshot])[0]?.snapshot?.id, snapshot.id);
  assert.equal(resolvePages([{ ...a, snapshotId: snapshot.id }], [], [snapshot])[0]?.snapshot, undefined);
  assert.equal(resolvePages([b], [], [snapshot])[0]?.snapshot?.id, snapshot.id);
  assert.equal(resolvePages([{ ...b, snapshotId: "missing" }], [], [snapshot])[0]?.snapshot, undefined);
});
