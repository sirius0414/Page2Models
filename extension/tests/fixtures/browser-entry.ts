// Offline-only browser harness. The production build never imports this file.
import { createExecutionWorker, executionErrorCode } from "../../src/execution/worker-engine";
/** One-shot response modes expose progress, interruption, and HTTP error states in the UI. */
type ResponseMode = "complete" | "slow" | "rapid" | "incomplete" | "http429" | "http401";
/** Browser automation can configure the next scenario and inspect synthetic request evidence. */
type FixtureState = {
  evidence: "offline_browser_fixture";
  nextResponse: ResponseMode;
  requests: { kind: "response"; model?: string; input?: unknown; tools?: unknown; protocol?: string }[];
  completedStreams: number;
  cancelledStreams: number;
  blockedRequests: number;
  externalPermission: boolean;
};
declare global { interface Window { __page2modelsFixture: FixtureState } }

const fixture: FixtureState = {
  evidence: "offline_browser_fixture",
  nextResponse: "complete", requests: [], completedStreams: 0, cancelledStreams: 0, blockedRequests: 0, externalPermission: false,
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
type FixtureListener = (message: unknown, sender: chrome.runtime.MessageSender) => void;
const messageListeners = new Set<FixtureListener>();
Object.defineProperty(globalThis, "chrome", { configurable: true, value: {
  windows: { getCurrent: async () => ({ id: 1 }) },
  runtime: {
    id: "page2models-offline-ui-fixture",
    onMessage: {
      addListener(listener: FixtureListener) { messageListeners.add(listener); },
      removeListener(listener: FixtureListener) { messageListeners.delete(listener); },
    },
    async sendMessage(message: Record<string, unknown>) {
      if (message.channel === "page2models.execution") {
        try { return { ok: true, value: await execution.handle(message) }; }
        catch (error) { return { ok: false, error: executionErrorCode(error) }; }
      }
      for (const listener of messageListeners) listener(message, { id: chrome.runtime.id });
    },
  },
  permissions: {
    async request() { fixture.externalPermission = true; return true; },
    async contains() { return fixture.externalPermission; },
  },
  storage: { local: fixtureArea("local"), session: fixtureArea("session") },
} });

const execution = createExecutionWorker(chrome);

/** Encode synthetic events in the same SSE framing consumed by provider adapters. */
function eventsResponse(events: unknown[]): Response {
  return new Response(events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** Model hosted search and a local material read in the same Responses request. */
function hostedSearchResponse(input: Record<string, unknown>[]): Response {
  const search = { type: "web_search_call", id: "ws_fixture", status: "completed", action: { type: "search", query: "React use API" } };
  const result = input.find(item => item.type === "function_call_output" && item.call_id === "fixture-material");
  if (!result) {
    const lastUser = input.filter(item => item.role === "user").at(-1);
    const content = Array.isArray(lastUser?.content) ? lastUser.content.find(part => part.type === "input_text")?.text : lastUser?.content;
    const context = JSON.parse(String(content).split("\n").at(-1)!) as { sources: { materialVersionId: string }[] };
    if (!context.sources?.length) return eventsResponse([{ type: "response.output_text.delta", delta: "已读取本轮附件。" }, { type: "response.completed", response: { status: "completed", output: [] } }]);
    const material = { type: "function_call", id: "fc_fixture", call_id: "fixture-material", name: "read_material",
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

// Exercise Markdown rendering, overflow, copying, and scroll behavior with varied synthetic content.
const answer = [
  "## 一份便于阅读的回答\n\n这是**离线合成数据**，用于验证聊天界面",
  "，并未调用真实模型。\n\n",
  "可以保留 `sessionId`，并在同一执行页中切换设置：\n\n```typescript\n",
  "const session = { id: 'reading-session', model: 'fixture-alpha' };\nfunction openSettings() {\n  return { view: 'settings', session };\n}\n",
  `const longLine = '${"long_code_segment_".repeat(16)}';\nconsole.log(openSettings());\n\n\n`,
  "```\n\n> 设置切换不应终止当前回答，也不应清除草稿。\n\n",
  "| 操作 | 会话 | 草稿 | 回答 |\n| --- | --- | --- | --- |\n| 打开设置 | 保留 | 保留 | 继续生成 |\n| 返回对话 | 原会话 | 原内容 | 展示新内容 |\n| 停止 | 保留 | 保留 | 保存部分内容 |\n\n",
  "1. 先阅读回答。\n2. 复制代码或整段回答。\n3. 在窄侧栏中查看横向代码和表格。\n\n",
  "- [x] 已收到合成文本\n- [ ] 真实服务验收另行执行\n\n普通链接：[示例文档](https://example.com/docs)。\n\n",
  "### 更长的正文\n\n" + Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 段：消息区域应独立滚动。阅读上方内容时，新到达的内容不应强行改变阅读位置；输入框仍固定在底部。\n\n`).join(""),
];

// Short deltas arrive faster than the worker's persistence interval. Split inside
// Markdown delimiters too, so transient formatting never corrupts the final text.
const rapidAnswer = [
  "这页的 `greet` 函数接收一个名字，返回一句问候语。\n\n",
  "比如，传入 `Luna` 时，函数会把名字放进模板字符串。\n\n",
  "```js\ngreet(\"Luna\")\n// 返回 \"Hello Luna\"\n```\n\n",
  "**返回值可以继续使用。** 你可以把它存进变量，也可以直接显示在页面上。",
].join("").match(/[\s\S]{1,2}/gu)!;

/** Emit delayed text chunks while supporting both AbortSignal and stream-reader cancellation. */
function responseStream(mode: ResponseMode, signal?: AbortSignal | null): ReadableStream<Uint8Array> {
  const chunks = mode === "rapid" ? rapidAnswer : answer;
  const interval = mode === "rapid" ? 55 : mode === "slow" ? 2000 : 450;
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
        if (index < chunks.length) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: chunks[index++] })}\n\n`));
          timer = setTimeout(next, interval);
          return;
        }
        // An incomplete stream closes normally but omits the completion event on purpose.
        if (mode !== "incomplete") {
          controller.enqueue(encoder.encode('data: {"type":"response.completed"}\n\n'));
          fixture.completedStreams++;
        }
        stopped = true; cleanup(); controller.close();
      };
      timer = setTimeout(next, mode === "slow" ? 1450 : mode === "rapid" ? 900 : 200);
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
  if (url === "https://models.fixture.test/v1/models" && init?.method === "GET") {
    if (!new Headers(init.headers).has("Authorization")) return new Response(null, { status: 401 });
    return Response.json({ data: [{ id: "fixture-model" }, { id: "fixture-alternate" }] });
  }
  if (url === "https://models.fixture.test/v1/responses") {
    const body = JSON.parse(String(init?.body)) as { model: string; input: unknown[]; tools?: unknown[] };
    // Synthetic UI data only. Never retain headers or credentials; there is no
    // real network fallback and this module is excluded from extension/dist.
    fixture.requests.push({ kind: "response", model: body.model, input: structuredClone(body.input), tools: body.tools, protocol: "responses" });
    // Consume the requested failure/latency mode once so later requests return to the default.
    const mode = fixture.nextResponse;
    fixture.nextResponse = "complete";
    if (mode === "http429" || mode === "http401") {
      return Response.json({ error: { code: mode === "http429" ? "rate_limit_exceeded" : "invalid_api_key" } }, { status: mode === "http429" ? 429 : 401 });
    }
    if (body.tools?.length) {
      return hostedSearchResponse(body.input as Record<string, unknown>[]);
    }
    return new Response(responseStream(mode, signal), { headers: { "content-type": "text/event-stream" } });
  }
  fixture.blockedRequests++;
  throw new TypeError("Offline UI fixture blocked unexpected request");
};

// Dynamic import ensures the fake browser and fetch exist before app singletons
// capture them. esbuild bundles this import into the fixture artifact.
await import("../../src/app");
