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
  session("A new question", 0), session("New reading outline", 0), session("Code", 1),
  session("Across years", 2), session("Weekly report", 6), session("Last week’s outline", 7),
  { id: "internal-draft-id", title: "Work in progress" },
];

test("history uses local calendar days across the year boundary, and separates unsent drafts", () => {
  const grouped = groupConversations(items, "", now);
  assert.deepEqual(grouped.map(([name, rows]) => [name, rows.map(row => row.id)]), [
    ["Unsent draft", ["internal-draft-id"]], ["Today", ["A new question", "New reading outline"]], ["Yesterday", ["Code"]],
    ["Last 7 days", ["Across years", "Weekly report"]], ["Earlier", ["Last week’s outline"]],
  ]);
});

test("history filters title and model together, never matching internal identifiers", () => {
  const search = (query: string) => groupConversations(items, query, now).flatMap(([, rows]) => rows.map(item => item.id));
  assert.deepEqual(search("  outline SWIFT-2 "), ["New reading outline", "Last week’s outline"]);
  assert.deepEqual(search("Unsent"), ["internal-draft-id"]);
  assert.deepEqual(search("draft"), ["internal-draft-id"]);
  assert.deepEqual(search("internal-draft-id"), []);
  assert.deepEqual(search("account"), []);
  assert.deepEqual(search("connection"), []);
});
