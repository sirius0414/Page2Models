import assert from "node:assert/strict";
import test from "node:test";
import { groupConversations, type Conversation } from "../src/ui/history";

const now = new Date(2026, 0, 2, 9);
const session = (title: string, ago: number): Conversation => ({
  id: title, title,
  updatedAt: new Date(2026, 0, 2 - ago).getTime(),
  binding: { modelId: "Swift-2", accountRegistrationId: "account", connectionRevisionId: "connection" },
});
const items = [
  session("一个新问题", 0), session("新的阅读提纲", 0), session("代码", 1),
  session("跨年对比", 2), session("周报", 6), session("上周的提纲", 7),
  { id: "draft", title: "还没写完" },
];

test("history uses local calendar days across the year boundary, and separates unsent drafts", () => {
  const grouped = groupConversations(items, "", now);
  assert.deepEqual(grouped.map(([name, rows]) => [name, rows.map(row => row.id)]), [
    ["未发送草稿", ["draft"]], ["今天", ["一个新问题", "新的阅读提纲"]], ["昨天", ["代码"]],
    ["近 7 天", ["跨年对比", "周报"]], ["更早", ["上周的提纲"]],
  ]);
});

test("history filters title and model together, never matching internal identifiers", () => {
  const search = (query: string) => groupConversations(items, query, now).flatMap(([, rows]) => rows.map(item => item.id));
  assert.deepEqual(search("  提纲 SWIFT-2 "), ["新的阅读提纲", "上周的提纲"]);
  assert.deepEqual(search("未发送"), ["draft"]);
  assert.deepEqual(search("draft"), []);
  assert.deepEqual(search("account"), []);
  assert.deepEqual(search("connection"), []);
});
