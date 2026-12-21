/** Evidence rendering must reflect completed request manifests, including immutable historical sources. */
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IDBFactory } from "fake-indexeddb";
import { ToolEvidence, sourceReferences, usedExternalSources } from "../src/ui/tool-evidence";
import { MarkdownAnswer } from "../src/ui/markdown";
import type { AgentState } from "../src/execution/agent-state";
import type { ExternalSource } from "../src/tools/types";
import { externalManifest } from "../src/execution/context";
import { TurnRepository } from "../src/execution/repository";
import type { ProviderTranscript, UrlCitation } from "../src/providers/adapter";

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
  assert.match(html, /Text read/); assert.match(html, /From a previous turn/);
  assert.doesNotMatch(html, /Delivery to model unconfirmed|E3/);
  // Prepared requests are not proof that the model received their sources.
  const prepared: AgentState = { ...prior, requests: prior.requests.map(request => ({ ...request, status: "prepared" })) };
  assert.deepEqual(usedExternalSources(prepared, [prepared]), []);
  const pendingHtml = renderToStaticMarkup(React.createElement(ToolEvidence, { state: prepared, states: [prepared] }));
  assert.match(pendingHtml, /Delivery to model unconfirmed/);
});

for (const protocol of ["responses", "siwc"] as const) test(`${protocol} citations reopen inline from history with per-part offsets and no fabricated body evidence`, async () => {
  const options = { name: crypto.randomUUID(), indexedDB: new IDBFactory() };
  let repository = await TurnRepository.open(options);
  const { turn } = await repository.startTurn({ requestId: "request", sessionId: "session", prompt: "查材料", mode: "think",
    binding: { connectionRevisionId: protocol === "siwc" ? "siwc:account" : "api:fixture", accountRegistrationId: "account", modelId: "fixture" } });
  const identity = { protocolVersion: 1 as const, sessionId: turn.sessionId, turnId: turn.id, requestId: turn.requestId, at: Date.now() };
  await repository.appendEvent({ ...identity, type: "started", eventSeq: 1 });
  const intro = "先查一下。\n\n", prefix = "材料显示：", claim = "🌐规则已更新";
  const detail = claim + "，旧版仍可查。";
  const citation: UrlCitation = { type: "url_citation", title: "规则 <2026>", url: "https://docs.example.org/rules",
    start_index: 0, end_index: Array.from(claim).length };
  const transcript: ProviderTranscript = { protocol, pendingCalls: [], items: [
    { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: intro, annotations: [] }] },
    { type: "web_search_call", id: "ws", status: "completed", action: { type: "open_page", url: citation.url } },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: prefix, annotations: [] },
      { type: "output_text", text: detail, annotations: [citation, { ...citation, url: "javascript:alert(1)" }] }] },
  ] };
  await repository.saveAgentState({ sessionId: turn.sessionId, turnId: turn.id, tools: [], sources: [], requests: [], transcript });
  await repository.appendEvent({ ...identity, type: "delta", delta: intro + prefix + detail, eventSeq: 2 });
  await repository.appendEvent({ ...identity, type: "completed", eventSeq: 3 });
  repository.close();
  repository = await TurnRepository.open(options);
  const [restoredTurn] = await repository.listTurns(turn.sessionId);
  const [restoredState] = await repository.listAgentStates(turn.sessionId);
  repository.close();
  const html = renderToStaticMarkup(React.createElement(MarkdownAnswer, { text: restoredTurn.output, transcript: restoredState.transcript }));
  assert.match(html, /🌐规则已更新<a href="https:\/\/docs.example.org\/rules"[^>]*title="规则 &lt;2026&gt;"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>docs.example.org<\/a>，旧版仍可查/);
  assert.doesNotMatch(html, /javascript:/);
  const evidence = renderToStaticMarkup(React.createElement(ToolEvidence, { state: restoredState, states: [restoredState] }));
  assert.ok(evidence.includes(`${protocol === "siwc" ? "OpenAI" : "Provider"} · Open search result · Complete`));
  assert.ok(evidence.includes(citation.url));
  assert.doesNotMatch(evidence, /Text read|View saved excerpt/);
});
