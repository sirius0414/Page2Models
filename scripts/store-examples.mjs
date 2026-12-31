// Fixed examples for the loopback reviewer demo. Use only page and selection labels delivered
// with the current request, so a citation exercises the actual source lookup.
export function demoAnswer(body) {
  if (!Array.isArray(body?.input)) return;
  const message = body.input.findLast(item => item?.role === "user");
  let reading;
  try { reading = JSON.parse(message?.content?.split("\n").at(-1)); } catch { return; }
  if (!Array.isArray(reading?.sources)) return;
  const passages = [...reading.sources].sort((a, b) => Number(b?.kind === "selection") - Number(a?.kind === "selection"));
  function cite(phrase) {
    const part = passages.find(item => typeof item?.content === "string" && item.content.includes(phrase)
      && /^S[1-9]\d*$/.test(item.label));
    return part && "[" + part.label + "]";
  }
  const tag = cite("browser can send its ETag back");
  const same = cite("If the tags match");
  const updated = cite("If the file has changed");
  const fresh = cite("The copy is still fresh");
  if (!tag || !same || !updated) return;
  if (fresh) return [
    "**Cache-Control** sets the freshness window. **ETag** identifies the version to check once that window closes.",
    "| Age of copy | What the browser does |\n| --- | --- |\n" +
      "| 30 seconds | Uses the saved page without a request. " + fresh + " |\n" +
      "| 90 seconds | Sends the ETag to check for changes. " + tag + " |",
    "**If the version matches**, the server replies with `304` and no body. " + (same === updated ? "" : same + " ") +
      "Otherwise it sends the new page with `200`. " + updated,
  ].join("\n\n");
  return [
    "The browser sends its saved **ETag** in the `If-None-Match` header. That lets the server check the version before sending any file data. " + tag,
    "**If the tags match**\n\nThe server replies with `304 Not Modified`. The browser keeps the saved file and skips the download. " + same,
    "**If the file changed**\n\nThe server returns `200 OK` with the updated file and a new ETag for the next check. " + updated,
  ].join("\n\n");
}
