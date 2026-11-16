// Offline-only browser harness. The production build never imports this file.
import { AUTH_ORIGIN, RESOURCE, TOKEN } from "../../src/auth/protocol";
import { fixtureTokens } from "./oauth";

type ResponseMode = "complete" | "slow" | "incomplete" | "http429" | "http401";
type FixtureState = {
  evidence: "offline_browser_fixture_not_real_authorization_or_inference";
  nextResponse: ResponseMode;
  requests: { kind: "models" | "response" | "revoke" | "refresh"; model?: string; input?: unknown }[];
  completedStreams: number;
  cancelledStreams: number;
  blockedRequests: number;
};
declare global { interface Window { __page2modelsFixture: FixtureState } }

const fixture: FixtureState = {
  evidence: "offline_browser_fixture_not_real_authorization_or_inference",
  nextResponse: "complete", requests: [], completedStreams: 0, cancelledStreams: 0, blockedRequests: 0,
};
window.__page2modelsFixture = fixture;
document.title = "Page2Models · OFFLINE UI FIXTURE";
document.documentElement.dataset.fixture = "offline-synthetic-data";

// Persist only nonsecret UI selection. Native IndexedDB and Web Locks remain real.
// Same localhost origin survives a reload; no production extension data is used.
const storageKey = "page2models-ui-fixture-nonsecret-selection";
Object.defineProperty(globalThis, "chrome", { configurable: true, value: {
  runtime: { id: "page2models-offline-ui-fixture", async sendMessage() { throw new Error("Offline page bridge must be aliased"); } },
  storage: { local: {
    async get(keys: string | string[]) {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "{}") as Record<string, unknown>;
      return Object.fromEntries((typeof keys === "string" ? [keys] : keys).filter(key => key in saved).map(key => [key, saved[key]]));
    },
    async set(values: Record<string, unknown>) {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "{}") as Record<string, unknown>;
      for (const [key, value] of Object.entries(values)) {
        if (key !== "activeSessionId" || typeof value !== "string") throw new Error("fixture_unexpected_storage_field");
        saved[key] = value;
      }
      sessionStorage.setItem(storageKey, JSON.stringify(saved));
    },
    async setAccessLevel() {},
  } },
} });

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
  if (url === `${RESOURCE}/responses`) {
    const body = JSON.parse(String(init?.body)) as { model: string; input: unknown };
    // Synthetic UI data only. Never retain headers or credentials; there is no
    // real network fallback and this module is excluded from extension/dist.
    fixture.requests.push({ kind: "response", model: body.model, input: structuredClone(body.input) });
    const mode = fixture.nextResponse;
    fixture.nextResponse = "complete";
    if (mode === "http429" || mode === "http401") {
      return Response.json({ error: { code: mode === "http429" ? "subscription_sharing_usage_limit_exceeded" : "invalid_token" } }, { status: mode === "http429" ? 429 : 401 });
    }
    return new Response(responseStream(mode, signal), { headers: { "content-type": "text/event-stream" } });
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
