/** Verify the single local Responses tool and its per-turn evidence boundaries. */
import test from "node:test";
import assert from "node:assert/strict";
import { ToolRunner } from "../src/tools/runner";
import { snapshotExternalSource } from "../src/tools/types";
import { createMaterialSnapshot, hashText } from "../src/materials/types";

const signal = () => new AbortController().signal;
const call = (name: string, args: Record<string, unknown>, id: string = crypto.randomUUID()) => ({ id, name, arguments: JSON.stringify(args) });
const material = () => createMaterialSnapshot({ kind: "page", source: { url: "https://private.example.com/doc", title: "Authorized local material", tabId: 1, frameId: 0, documentId: "doc", navigationEpoch: 0, documentKey: "key" },
    text: "Authorized local page text that is already stored.", capturedAt: 123, scope: { kind: "main", complete: true, description: "saved visible page" } });

test("only this turn's authorized local materials can be read", async () => {
  const page = await material();
  const runner = new ToolRunner({ turnId: "turn", materials: [page] });
  const read = call("read_material", { materialVersionId: page.id, start: 0, end: 10 });
  const result = await runner.execute(read, signal());
  const [source] = result.sources;
  assert.equal(source!.kind, "material_excerpt");
  assert.equal(source!.text, page.text.slice(0, 10));
  assert.equal(source!.contentHash, await hashText(page.text.slice(0, 10)));
  assert.equal(source!.capturedAt, page.capturedAt);
  assert.deepEqual((await runner.execute(read, signal())).sources, [source]);
  assert.equal(runner.usage.calls, 1);
  assert.equal((await runner.execute(call("read_material", { materialVersionId: "other" }), signal())).errorCode, "material_not_found");
  for (const name of ["web_search", "read_source", "fetch"]) {
    assert.equal((await runner.execute(call(name, {url: "https://example.org"}), signal())).errorCode, "unknown_tool");
  }
  await assert.rejects(runner.execute({...read, arguments: "{}"}, signal()), /tool_call_id_conflict/);
});

test("evidence honors UTF-8 byte and cumulative call budgets", async () => {
  const template = await material();
  const page = await createMaterialSnapshot({ ...template, text: "中😀文" });
  const runner = new ToolRunner({ turnId: "turn", materials: [page] });
  runner.restrictRemainingText(6);
  const first = await runner.execute(call("read_material", {materialVersionId: page.id}), signal());
  assert.equal(first.sources[0]!.text, "中");
  assert.deepEqual(first.sources[0]!.range, {start: 0, end: 1, total: 4});
  assert.equal(first.sources[0]!.truncated, true);
  assert.equal((await runner.execute(call("read_material", {materialVersionId: page.id, start: 2}), signal())).errorCode, "source_range_invalid");
  const cannotFit = await runner.execute(call("read_material", {materialVersionId: page.id, start: 1}), signal());
  assert.equal(cannotFit.errorCode, "tool_text_budget_exceeded");
  for (let i = 0; i < 9; i++) await runner.execute(call("unknown", {}), signal());
  assert.equal((await runner.execute(call("read_material", {materialVersionId: page.id}), signal())).errorCode, "tool_budget_exceeded");
});

test("aborted and malformed reads cannot introduce raw provider fields into evidence", async () => {
  const page = await material();
  const runner = new ToolRunner({ turnId: "turn", materials: [page] });
  assert.throws(() => runner.execute(call("read_material", {}), AbortSignal.abort()), /tool_cancelled/);
  assert.equal((await runner.execute(call("read_material", {materialVersionId: page.id, url: page.source.url}), signal())).errorCode, "invalid_tool_arguments");
  const result = await runner.execute(call("read_material", {materialVersionId: page.id}), signal());
  const source = result.sources[0]!;
  const clean = snapshotExternalSource(Object.assign({}, source, { secret: "SECRET" }));
  assert.ok(!JSON.stringify(clean).includes("SECRET"));
  assert.throws(() => snapshotExternalSource({ ...source, range: { ...source.range, end: 1 } }), /invalid_external_source/);
});
