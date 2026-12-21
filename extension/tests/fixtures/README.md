# Offline browser fixture

Run `node scripts/ui-fixture.mjs` from the repository root and open <http://127.0.0.1:4173>. To change the port, use `PAGE2MODELS_UI_PORT=4174 node scripts/ui-fixture.mjs`. After editing product code, rebuild with `node scripts/ui-fixture.mjs --build-only` and refresh the page. The server can keep running.

Look for **OFFLINE UI FIXTURE** in the page title. All pages, models, credentials and answers are synthetic.

## What runs

- esbuild bundles the real `extension/src/app.tsx`. It substitutes documents A, B and C for the page bridge. A local fetch stub serves Responses events for the test endpoint.
- The fixture exercises CredentialVault, ExecutionOwner and Web Locks, TaskRunner, prepareContext, TurnRepository and IndexedDB, and the Responses SSE parser.
- A separate loopback origin isolates the fixture from installed extension history. The localStorage entries `page2models-ui-fixture-local-v2` and `page2models-ui-fixture-session-v2` simulate extension local and session storage. Reloading or reopening keeps synthetic keys. Delete the session entry and reload to simulate a restart. This storage behavior belongs to the fixture only.
- There is no network fallback. The HTTP content security policy blocks connections and external images. The bundle lives under `page2models-ui-fixture` in the system temporary directory and leaves the production build untouched.
- A default answer streams for about five seconds. It exercises incremental updates within paragraphs, headings, lists, quotes, code, long lines and tables. You can add a model, start a chat and reopen history.

## Try a conversation

1. Under **Connections and models**, add a Responses connection at `https://models.fixture.test/v1`. Use a synthetic model ID and key. Compare session storage with **Remember this device**.
2. Fast streams sample text. For Think, enable **This provider supports hosted web search via Responses**. The fixture emits a hosted search event, requests a local material read and returns an answer with a citation.
3. Call `window.__page2modelsPagesFixture.openPlugin("A")` to simulate invoking the extension on document A. After confirming a single-page send, use `openPlugin("B")` to switch sites. A single-page message to the same provider in the same mode can reuse that approval. `usePage("B")` only switches tabs. Disable **Settings → Page access → Read the current page when I open the extension** to check per-document approval.
4. **Cancel** keeps the draft. **Allow and send** requests missing permissions, captures text and submits it to the synthetic provider. Inspect `window.__page2modelsFixture.requests` and `window.__page2modelsPagesFixture.captures`. Wait for draft transactions to finish before reloading.

## Response modes

Set the next mode in the browser console or automation, then send from the UI.

```js
window.__page2modelsFixture.nextResponse = "slow"       // First chunk at about 1.45 s, full answer in about 21 s
window.__page2modelsFixture.nextResponse = "rapid"      // Two characters every 55 ms across Markdown boundaries
window.__page2modelsFixture.nextResponse = "incomplete" // Deltas without a completed event
window.__page2modelsFixture.nextResponse = "http429"    // Rate limit
window.__page2modelsFixture.nextResponse = "http401"    // Authentication failure
window.__page2modelsFixture.nextResponse = "complete"   // Default stream
```

Each override applies once, then resets to `complete`. The fixture records request types, model IDs, synthetic input, completed and cancelled stream counts, and rejected unknown requests. It omits credentials. Use these records to verify the selected context, model binding, cancellation and the absence of duplicate sends when navigating settings. Refreshing resets the counters. IndexedDB keeps chat history and drafts.

## Page controls

`window.__page2modelsPagesFixture` exposes `usePage("A" | "B" | "C")`, `requestSelection(text)`, `navigate(url, title, text, options)`, `setContent(text)`, `closePage()` and `revokeBrowserPermission()`. Set `nextPermission = "deny"` to deny the next request or `nextCaptureError = "page_document_changed"` to simulate a failed capture.

The fixture checks how the app handles bridge results. Native MV3 senders, browser prompts, isolated-world injection and DOM relocation require separate tests. See the [browser validation notes](../../VALIDATION.md).
