import { ProtocolError } from "../auth/protocol";
import { createProviderAdapter } from "./adapter";
import type { ConnectionRevision } from "./connections";

export type TestTarget = Pick<ConnectionRevision, "baseUrl" | "modelId" | "protocol" | "stream" | "chatVersion">;
export const TEST_PROMPT = "Reply with OK.";

/** One direct request on the selected route. No chat, tools, context, retries or persisted transcript. */
export async function testConnection(target: TestTarget, apiKey: string, signal: AbortSignal) {
  const adapter = createProviderAdapter({
    protocol: target.protocol, baseUrl: target.baseUrl, stream: target.stream, chatVersion: target.chatVersion, getCredential: () => apiKey,
  });
  let refused = false;
  const { transcript } = await adapter.request({
    model: target.modelId.trim(), messages: [{ role: "user", content: TEST_PROMPT }], maxOutputTokens: 128,
    signal, onDelta() {}, onRefusal() { refused = true; },
  });
  if (refused || transcript.items.some(item => item.type === "message" && item.content.some(part => part.type === "refusal"))) {
    throw new ProtocolError("test_refused");
  }
}
