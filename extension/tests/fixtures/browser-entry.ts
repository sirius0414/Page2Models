// Offline-only browser harness. The production build never imports this file.
import { AUTH_ORIGIN, RESOURCE, TOKEN } from "../../src/auth/protocol";
import { fixtureTokens } from "./oauth";

/** One-shot response modes expose progress, interruption, and HTTP error states in the UI. */
type ResponseMode = "complete" | "slow" | "incomplete" | "http429" | "http401";
/** Browser automation can configure the next scenario and inspect synthetic request evidence. */
type FixtureState = {
  evidence: "offline_browser_fixture_not_real_authorization_or_inference";
  nextResponse: ResponseMode;
  requests: { kind: "models" | "response" | "revoke" | "refresh" | "search" | "read"; model?: string; input?: unknown; tools?: unknown; protocol?: string }[];
  completedStreams: number;
  cancelledStreams: number;
  blockedRequests: number;
  externalPermission: boolean;
  toolDelayMs: number;
};
declare global { interface Window { __page2modelsFixture: FixtureState } }

const fixture: FixtureState = {
  evidence: "offline_browser_fixture_not_real_authorization_or_inference",
  nextResponse: "complete", requests: [], completedStreams: 0, cancelledStreams: 0, blockedRequests: 0, externalPermission: false, toolDelayMs: 0,
};
window.__page2modelsFixture = fixture;
document.title = "Page2Models · OFFLINE UI FIXTURE";
document.documentElement.dataset.fixture = "offline-synthetic-data";

// Synthetic fixture storage only: separate areas model extension local/session retention.
// Tests explicitly clear the session area to simulate restarting the browser.
function fixtureArea(area: "local" | "session") {
  const key = `page2models-ui-fixture-${area}-v2`;
  return {
    async get(keys: string | string[]) {
      const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
      return Object.fromEntries((typeof keys === "string" ? [keys] : keys).filter(name => name in saved).map(name => [name, saved[name]]));
    },
    async set(values: Record<string, unknown>) {
      const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
      Object.assign(saved, values); localStorage.setItem(key, JSON.stringify(saved));
    },
    async remove(name: string) {
      const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
      delete saved[name]; localStorage.setItem(key, JSON.stringify(saved));
    },
    async setAccessLevel() {},
  };
}
Object.defineProperty(globalThis, "chrome", { configurable: true, value: {
  runtime: { id: "page2models-offline-ui-fixture", async sendMessage() { throw new Error("Offline page bridge must be aliased"); } },
  permissions: {
    async request() { fixture.externalPermission = true; return true; },
    async contains() { return fixture.externalPermission; },
  },
  storage: { local: fixtureArea("local"), session: fixtureArea("session") },
} });

/** Encode synthetic events in the same SSE framing consumed by provider adapters. */
function eventsResponse(events: unknown[]): Response {
  return new Response(events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** Model a server search and a namespaced local read in the same subscription round. */
function hostedSearchResponse(input: Record<string, unknown>[]): Response {
  const search = { type: "web_search_call", id: "ws_fixture", status: "completed", action: { type: "search", query: "React use API" } };
  const result = input.find(item => item.type === "function_call_output" && item.call_id === "fixture-material");
  if (!result) {
    const lastUser = input.filter(item => item.role === "user").at(-1);
    const context = JSON.parse(String(lastUser?.content).split("\n").at(-1)!) as { sources: { materialVersionId: string }[] };
    const material = { type: "function_call", id: "fc_fixture", call_id: "fixture-material", namespace: "page2models", name: "read_material",
      arguments: JSON.stringify({ materialVersionId: context.sources[0]!.materialVersionId, start: null, end: null }) };
    return eventsResponse([
      { type: "response.output_item.done", output_index: 0, item: search },
      { type: "response.completed", response: { status: "completed", output: [search, material] } },
    ]);
  }
  const evidence = JSON.parse(String(result.output)).source;
  if (!input.some(item => item.id === search.id && item.type === search.type) || evidence?.kind !== "material_excerpt") {
    throw new Error("Fixture continuation requires the hosted search and successful local material read");
  }
  const title = "React use 文档";
  const text = `本会话的材料已保存 [${evidence.label}]。托管搜索引用了 ${title}。`;
  const annotation = { type: "url_citation", url: "https://react.dev/reference/react/use", title, start_index: text.indexOf(title), end_index: text.indexOf(title) + title.length };
  const message = { type: "message", id: "msg_fixture", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [annotation] }] };
  fixture.completedStreams++;
  return eventsResponse([
    { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: text },
    { type: "response.output_text.annotation.added", item_id: message.id, output_index: 0, content_index: 0, annotation_index: 0, annotation },
    { type: "response.completed", response: { status: "completed", output: [message] } },
  ]);
}

/** Advance a deterministic search, read, and final-answer cycle from the submitted transcript. */
function agentResponse(body: { input?: unknown[]; messages?: unknown[] }, chat: boolean): Response {
  const transcript = (body.input ?? body.messages ?? []) as Record<string, unknown>[];
  const results = transcript.filter(item => item.type === "function_call_output" || item.role === "tool").map(item => JSON.parse(String(item.output ?? item.content)) as Record<string, unknown>);
  const summary = results.find(item => Array.isArray(item.sources));
  const read = results.find(item => item.source);
  // A completed read or explicit tool failure ends the cycle instead of issuing more tools.
  if (read || results.some(item => item.ok === false)) {
    const source = read?.source as { label?: string } | undefined;
    const text = source ? `已完成搜索并读取公开资料。保存的正文说明了 React 19 use API [${source.label}]。这是离线工具闭环测试。` : "本轮工具受限，依据已有材料回答；没有读取新的正文。";
    fixture.completedStreams++;
    return chat ? eventsResponse([{ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] }, "[DONE]"])
      : eventsResponse([{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } }]);
  }
  const source = (summary?.sources as { sourceId: string }[] | undefined)?.[0];
  const name = source ? "read_source" : "web_search";
  const args = source ? { sourceId: source.sourceId, start: null, end: null } : { query: "React use API behavior", product: "React", version: "19", domains: ["react.dev"] };
  const id = source ? "fixture-read" : "fixture-search";
  const argumentsText = JSON.stringify(args);
  return chat ? eventsResponse([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: argumentsText } }] }, finish_reason: "tool_calls" }] }, "[DONE]"])
    : eventsResponse([{ type: "response.completed", response: { status: "completed", output: [{ type: "function_call", call_id: id, name, arguments: argumentsText }] } }]);
}

// Exercise Markdown rendering, overflow, copying, and scroll behavior with varied synthetic content.
const answer = [
  "## 一份便于阅读的回答\n\n这是**离线合成数据**，用于验证聊天界面，并未调用真实模型。\n\n",
  "可以保留 `sessionId`，并在同一执行页中切换设置：\n\n```typescript\n",
  "const session = { id: 'reading-session', model: 'fixture-alpha' };\nfunction openSettings() {\n  return { view: 'settings', session };\n}\n",
  `const longLine = '${"long_code_segment_".repeat(16)}';\nconsole.log(openSettings());\n\n\n`,
  "```\n\n> 设置切换不应终止当前回答，也不应清除草稿。\n\n",
  "| 操作 | 会话 | 草稿 | 回答 |\n| --- | --- | --- | --- |\n| 打开设置 | 保留 | 保留 | 继续生成 |\n| 返回对话 | 原会话 | 原内容 | 展示新内容 |\n| 停止 | 保留 | 保留 | 保存部分内容 |\n\n",
  "1. 先阅读回答。\n2. 复制代码或整段回答。\n3. 在窄侧栏中查看横向代码和表格。\n\n",
  "- [x] 已收到合成文本\n- [ ] 真实服务验收另行执行\n\n普通链接：[示例文档](https://example.com/docs)。\n\n",
  "### 更长的正文\n\n" + Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 段：消息区域应独立滚动。阅读上方内容时，新到达的内容不应强行改变阅读位置；输入框仍固定在底部。\n\n`).join(""),
];

/** Emit delayed text chunks while supporting both AbortSignal and stream-reader cancellation. */
function responseStream(mode: ResponseMode, signal?: AbortSignal | null): ReadableStream<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let removeAbort = () => {};
  const encoder = new TextEncoder();
  const cleanup = () => { clearTimeout(timer); removeAbort(); };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let index = 0;
      const abort = () => {
        if (stopped) return;
        stopped = true; fixture.cancelledStreams++; cleanup();
        controller.error(new DOMException("Fixture stream aborted", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      removeAbort = () => signal?.removeEventListener("abort", abort);
      if (signal?.aborted) { abort(); return; }
      const next = () => {
        if (stopped) return;
        if (index < answer.length) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: answer[index++] })}\n\n`));
          timer = setTimeout(next, mode === "slow" ? 2000 : 450);
          return;
        }
        // An incomplete stream closes normally but omits the completion event on purpose.
        if (mode !== "incomplete") {
          controller.enqueue(encoder.encode('data: {"type":"response.completed"}\n\n'));
          fixture.completedStreams++;
        }
        stopped = true; cleanup(); controller.close();
      };
      timer = setTimeout(next, 200);
    },
    cancel() {
      if (!stopped) fixture.cancelledStreams++;
      stopped = true; cleanup();
    },
  });
}

// Intentionally no captured native fetch and no fallback: every app request is
// synthetic or rejected. The HTTP server also sends CSP connect-src 'none'.
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  signal?.throwIfAborted();
  if (url === `${RESOURCE}/models`) {
    fixture.requests.push({ kind: "models" });
    return Response.json({ models: [
      { slug: "fixture-alpha", display_name: "UI Fixture · Alpha", visibility: "list" },
      { slug: "fixture-beta", display_name: "UI Fixture · Beta", visibility: "list" },
    ] });
  }
  if (url === `${RESOURCE}/responses` || url === "https://models.fixture.test/v1/responses" || url === "https://models.fixture.test/v1/chat/completions") {
    const body = JSON.parse(String(init?.body)) as { model: string; input?: unknown[]; messages?: unknown[]; tools?: unknown[] };
    // Synthetic UI data only. Never retain headers or credentials; there is no
    // real network fallback and this module is excluded from extension/dist.
    const chat = url.endsWith("chat/completions");
    fixture.requests.push({ kind: "response", model: body.model, input: structuredClone(body.input ?? body.messages), tools: body.tools, protocol: chat ? "chat-completions" : "responses" });
    // Consume the requested failure/latency mode once so later requests return to the default.
    const mode = fixture.nextResponse;
    fixture.nextResponse = "complete";
    if (mode === "http429" || mode === "http401") {
      return Response.json({ error: { code: mode === "http429" ? "subscription_sharing_usage_limit_exceeded" : "invalid_token" } }, { status: mode === "http429" ? 429 : 401 });
    }
    if (body.tools?.length && url === `${RESOURCE}/responses`) {
      return hostedSearchResponse(body.input as Record<string, unknown>[]);
    }
    if (body.tools?.length) return agentResponse(body, chat);
    if (chat) return eventsResponse([{ choices: [{ index: 0, delta: { content: "Fast 离线合成回答：仅使用已保存上下文。" }, finish_reason: "stop" }] }, "[DONE]"]);
    return new Response(responseStream(mode, signal), { headers: { "content-type": "text/event-stream" } });
  }
  if (url.startsWith("https://api.search.brave.com/res/v1/web/search?")) {
    fixture.requests.push({ kind: "search" });
    // A configurable delay makes pending-tool cancellation observable without real network work.
    if (fixture.toolDelayMs) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, fixture.toolDelayMs);
      signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    });
    signal?.throwIfAborted();
    return Response.json({ web: { results: [{ title: "React 19 use API · fixture", url: "https://react.dev/reference/react/use", description: "React 19 public API reference. Read the document for behavior details." }] } });
  }
  if (url === "https://react.dev/reference/react/use") {
    fixture.requests.push({ kind: "read" });
    return new Response("<html><head><title>React 19 use API</title></head><body><main><h1>React 19</h1><p>The use API reads a resource such as a Promise or context. This is synthetic public documentation for offline testing only.</p><pre><code>const value = use(resource);</code></pre></main></body></html>", { headers: { "content-type": "text/html" } });
  }
  if (url === `${AUTH_ORIGIN}/ui-fixture-revoke`) {
    fixture.requests.push({ kind: "revoke" });
    return new Response(null, { status: 200 });
  }
  if (url === TOKEN) {
    fixture.requests.push({ kind: "refresh" });
    return Response.json(fixtureTokens());
  }
  fixture.blockedRequests++;
  throw new TypeError("Offline UI fixture blocked unexpected request");
};

// Dynamic import ensures the fake browser and fetch exist before app singletons
// capture them. esbuild bundles this import into the fixture artifact.
await import("../../src/app");
