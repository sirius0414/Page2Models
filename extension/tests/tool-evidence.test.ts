/** Evidence rendering must reflect completed request manifests, including immutable historical sources. */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolEvidence, sourceReferences, usedExternalSources } from "../src/ui/tool-evidence";
import type { AgentState } from "../src/execution/agent-state";
import type { ExternalSource } from "../src/tools/types";
import { externalManifest } from "../src/execution/context";

test("body evidence resolves by immutable evidence ID, preserves historical label scope and excludes unsent sources", () => {
  const body: ExternalSource = {
    id: "prior:E2", sourceId: "prior:E1", turnId: "prior", label: "E2", url: "https://docs.example.com/v2", finalUrl: "https://docs.example.com/v2", title: "Saved document",
    kind: "external_body", text: "body", capturedAt: 100, contentHash: "a".repeat(64), range: { start: 0, end: 4, total: 4 }, truncated: false,
    version: { product: "SDK", requested: "2", detected: "2", match: "same", confidence: "url", evidence: "/v2" },
  };
  // A persisted sibling source is deliberately absent from the completed request manifest.
  const unsent = { ...body, id: "prior:E3", label: "E3" };
  const prior: AgentState = { turnId: "prior", sessionId: "s", tools: [], sources: [body, unsent], requests: [{ index: 0, status: "completed", at: 101, inputChars: 50, sources: [externalManifest(body)] }] };
  // A later Fast turn reuses prior body evidence while keeping the original citation namespace.
  const fast: AgentState = { turnId: "fast", sessionId: "s", tools: [], sources: [], requests: [{ index: 0, status: "completed", at: 102, inputChars: 80, sources: [externalManifest(body)] }] };
  assert.deepEqual(usedExternalSources(fast, [prior, fast]), [body]);
  assert.deepEqual(sourceReferences(fast, [prior, fast], [], []), [{ label: "prior:E2", url: body.finalUrl }]);
  const html = renderToStaticMarkup(React.createElement(ToolEvidence, { state: fast, states: [prior, fast] }));
  assert.match(html, /已读取正文范围/); assert.match(html, /来自已完成历史轮次/);
  assert.doesNotMatch(html, /尚未确认模型接收|E3/);
  // Prepared requests are not proof that the model received their sources.
  const prepared: AgentState = { ...prior, requests: prior.requests.map(request => ({ ...request, status: "prepared" })) };
  assert.deepEqual(usedExternalSources(prepared, [prepared]), []);
  const pendingHtml = renderToStaticMarkup(React.createElement(ToolEvidence, { state: prepared, states: [prepared] }));
  assert.match(pendingHtml, /尚未确认模型接收/);
});
