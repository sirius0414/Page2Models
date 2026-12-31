// A local, deterministic Responses endpoint for reviewers. It never calls an external service.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { demoAnswer } from "./store-examples.mjs";
const document = await readFile(new URL("../store/reading-demo.html", import.meta.url));
const comparison = await readFile(new URL("../store/cache-control.html", import.meta.url));
const styles = await readFile(new URL("../store/reading-demo.css", import.meta.url));
const address = "127.0.0.1";
const port = 4741;
const citation = "https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Caching";
const answer = "The `If-None-Match` header sends the cached ETag to the server. The server compares it with the current tag.\n\n- **Same tag.** The server returns `304 Not Modified`. The browser reuses the cached body without downloading it again.\n- **New tag.** The server returns `200 OK` with the new body. The browser updates its copy.";
function demoResponse(body) {
  const hosted = Array.isArray(body.tools) && body.tools.some(tool => tool?.type === "web_search");
  const output = [];
  if (hosted) output.push({ type: "web_search_call", id: "ws-demo", status: "completed", action: { type: "search", query: "HTTP cache validation", sources: [{ type: "url", url: citation }] } });
  const test = body.input?.length === 1 && body.input[0]?.content === "Reply with OK.";
  const text = (test ? "OK" : demoAnswer(body) ?? answer) + (hosted ? "\n\nFurther reading · MDN guide to HTTP caching" : "");
  const annotations = hosted ? [{ type: "url_citation", start_index: text.lastIndexOf("MDN"), end_index: Array.from(text).length, url: citation, title: "MDN guide to HTTP caching" }] : [];
  const message = { type: "message", id: "msg-demo", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations }] };
  const events = output.map((item, index) => ({ type: "response.output_item.done", output_index: index, item }));
  events.push({ type: "response.output_text.delta", output_index: output.length, content_index: 0, item_id: message.id, delta: text });
  output.push(message);
  const response = { id: "resp-demo", status: "completed", output };
  if (!body.stream) return JSON.stringify(response);
  events.push({ type: "response.completed", response });
  return events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
}
const server = createServer(async (request, response) => {
  const reply = (status, type, body) => { response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); response.end(body); };
  if (request.headers.host !== address + ":" + port) return reply(400, "text/plain", "Use the loopback address.");
  if (request.url === "/" && request.method === "GET") return reply(200, "text/html; charset=utf-8", document);
  if (request.url === "/cache-control" && request.method === "GET") return reply(200, "text/html; charset=utf-8", comparison);
  if (request.url === "/reading-demo.css" && request.method === "GET") return reply(200, "text/css; charset=utf-8", styles);
  const list = request.url === "/v1/models" && request.method === "GET";
  if (!list && (request.url !== "/v1/responses" || request.method !== "POST")) return reply(404, "text/plain", "Not found");
  if (request.headers.authorization !== "Bearer demo-only") return reply(401, "application/json", '{"error":{"code":"invalid_api_key"}}');
  if (list) return reply(200, "application/json", '{"object":"list","data":[{"id":"reading-demo","object":"model"}]}');
  try {
    let length = 0;
    const chunks = [];
    for await (const chunk of request) {
      length += chunk.length;
      if (length > 1_000_000) return reply(413, "text/plain", "Request too large");
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body?.model !== "reading-demo" || typeof body.stream !== "boolean") return reply(400, "application/json", '{"error":{"code":"invalid_request"}}');
    reply(200, body.stream ? "text/event-stream; charset=utf-8" : "application/json", demoResponse(body));
  } catch { reply(400, "application/json", '{"error":{"code":"invalid_request"}}'); }
});
server.on("error", error => { console.error("Local review demo: " + error.message); process.exitCode = 1; });
server.listen(port, address, () => console.log("Review document: http://127.0.0.1:4741/   Responses base: http://127.0.0.1:4741/v1   Model: reading-demo   Demo key: demo-only"));
