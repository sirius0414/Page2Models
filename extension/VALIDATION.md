# Page2Models 0.3.2 validation notes

Use `npm run validate` to run TypeScript, offline regression tests and the production build. Load `extension/dist/` locally or inspect the identical files in `release/Page2Models-0.3.2-chrome.zip`. Each dated entry describes the build tested at that time.

## January 1, 2027 · API setup and store packaging

Build `0.3.2 · 12c6be77` passed TypeScript checks and 326 offline tests. The release check compared the packaged files with the production build and verified three 1280 × 800 RGB screenshots. The new integration tests cover Fast with all three additional protocols, read-only legacy Chat history, rejection of unsupported Think requests and checking the stored destination before releasing a key.

An isolated headless Chrome session used a temporary grant for the loopback host and a local Responses demo. First use opened the connection form. Model discovery and a single test prompt worked without sending reading material. The first question reached the demo only after confirmation. Selection highlighting and comparing two tabs also passed. The test did not exercise a native host prompt or any paid service.

## December 21, 2026 · English interface and documentation

Build `0.3.1 · 8bd30c09` passed type checking and 293 offline tests, including the English sidebar and shortcut descriptions. A separate offline install from the lockfile reproduced the same ZIP. Its 12 entries matched both installation directories, and CRC and build digest checks passed. The permissions and content security policy were unchanged.

The offline browser fixture covered the English connection form, a Fast answer, the first Think confirmation, tool activity and a hosted citation at 320 CSS pixels. The local reviewer endpoint returned the expected English Fast and Think streams, including the MDN citation range. The store screenshot pairs the demo document with the sidebar rendering the local demo response. No live model or store submission was involved.

## December 13, 2026 · Pre-merge checks on macOS

Build `0.3.1 · 037df326` passed type checking, 289 tests and both extension and offline fixture builds on Apple silicon with macOS 27.2.1 and Node.js 25.5.0. ZIP CRC checks passed. Extracted files matched `extension/dist` and `extension/dist-store`.

An isolated Chrome for Testing profile loaded the actual extension. Opening page A from the toolbar and confirming a Fast question produced an answer. Searching history by title and model and pressing Enter restored it. On page B at a different origin, invoking the extension allowed a second single-page Fast question to the same service without another prompt. Disabling automatic access restored per-page confirmation. Cancelling preserved the draft. The loopback server received exactly two requests, each containing only its own page text. No external model was used.

Automated Option + Shift + E occasionally did not fire on the first attempt. Retrying opened the sidebar, focused the message box and restored the draft. The cause was undetermined.

## December 13, 2026 · Access on invocation

Build `0.3.1 · 2037d4df` passed `npm run validate` with 289 tests and three additional full runs. The offline fixture built successfully. All 12 ZIP files matched both installation directories. Browser permissions were unchanged.

In an isolated Chrome for Testing profile, a shortcut on `127.0.0.1` and a toolbar click on `localhost` exercised two synthetic pages and a local Responses endpoint. The first Fast request required confirmation. The second went through directly. Each request included only the intended page. Revoking document access restored manual approval. Disabling automatic access still required confirmation after reopening. The switch and help text were adjusted after testing. No external provider was contacted.

## December 13, 2026 · Sidebar interactions and motion

Build `0.3.1 · 36b8e12a` passed type checking, 287 tests and the build. CRC and build digest checks passed. All 12 ZIP entries matched both installation directories byte for byte. Permissions were unchanged and the production package excluded the offline fixture.

An isolated Chrome for Testing profile used `node scripts/review-demo.mjs` to check the native sidebar shortcut, page confirmation, Fast responses and history. Completed chats reopened after an in-place reload. After restoring the session-only demo key, a 24-line request header example tested collapsing, expanding and reusing a question.

Offline tests with synthetic pages and responses covered the following behavior.

- Nine viewport sizes from 280 × 420 to 1024 × 800 covered the composer, dialogs, history, settings and handoff. Checks included light and dark themes and reduced motion.
- Streaming Chinese text, Markdown and code preserved the reading position. The wheel interrupted scrolling to the latest message. A trip to settings and back preserved the position.
- History supported combined title and model searches, keyboard selection and stepping back with Esc. Unsent drafts reopened independently. After a simulated rate limit, restoring a question did not resend it.

Live inference and store updates were outside this test.

## December 12, 2026 · Sidebar, continuation and handoff

Build `0.3.1 · 4bb33729` passed validation with 280 tests, five more full runs and 12 rounds of targeted selection, page limit and temporary sharing tests. The UI fixture built. An offline lockfile install in a separate directory passed validation and reproduced the ZIP byte for byte. All 12 files matched both installations. CRC and build digest checks passed.

Chrome for Testing 149 on macOS loaded the extension with synthetic local pages and Responses streams.

- Fast, first-use Think and a new attachment could confirm an unpinned selection. Clearing the selection or navigating invalidated earlier approval. A follow-up after clearing included only pages selected for that turn.
- Global mode shared the chat and draft across existing, new and duplicate-URL tabs. The mode survived worker suspension. In per-page mode, two chats could temporarily share one page and restore its original chat in either removal order.
- Both continuation actions retained questions, quotes and attachments. The original draft stayed in history. Merging preserved both questions and deduplicated files. Exceeding 16 MiB left both drafts intact.
- Markdown and JSON downloads matched the preview and retained hosted links. With full page text disabled, code and CSV contents were still included, while images and PDFs contributed metadata.

An in-place update from `0.3.1 · fbfb8fa6` retained history, drafts and attachments without automatic resubmission. Session-only keys needed reentry. Remembered keys restored automatically. Confirmation sent a PDF from an old draft and a new selection. No live inference, search service or automatic store update was tested.

## December 2, 2026 · Unified build

Type checking and 234 offline tests passed. Credential tests covered retaining the choice between session and encrypted local storage across upgrades, and removing persistent copies when **Remember this device** is turned off. The UI fixture built with `--build-only`.

Build `0.3.1 · f61a9e20` passed ZIP integrity checks. All 12 files matched both installation directories in name and content.

## December 1, 2026 · Merge checks

Type checking, 217 offline tests and both builds passed. The development and store fixtures built with `--build-only`. The store ZIP passed `unzip -t`. Toolbar and shortcut checks used Chrome API test doubles. Provider requests used synthetic Responses streams.

## November 23, 2026 · Sidebar browser checks

An isolated Chrome for Testing profile exercised Fast and Think with local pages and a streaming server. A chat initially shared A and B. After starting another chat on C and closing B, reopening the first chat restored A and its tab marker and displayed a snapshot of B. A follow-up included A and B. C stayed in its own chat. Reloading caused no duplicate submission.

A toolbar gesture started screenshot capture. Tests checked the live selection preview, moving and resizing the crop, saving with Esc and matching the resulting pixels to page colors. Changing the favicon reapplied the chat marker. Closing the sidebar restored the original icon. Separate fixture checks covered light and dark themes at 320 and 380 CSS pixels, tab search, successive selections, keyboard focus, image thumbnails and PDF and text previews. Model requests used a local server.

## Automated coverage

- Responses tests verify the configured endpoint and key header, Fast streaming, Think hosted search and local tool continuations. Recovery tests cover citations, connection bindings and interruption without resubmission.
- Upgrade tests cover read-only legacy account and Chat Completions history, cleanup of retired credentials and restoration of API keys. Session retention is the default. Existing installations keep the prior storage choice.
- Sidebar integration tests cover per-page approval reuse, file disclosures, partial or oversized pages, atomic transfer of attachments to a restored draft and attachment references in handoffs. Migration tests upgrade a v4 database containing encrypted drafts to v5.
- Manifest tests cover the project homepage, optional host permissions and loopback handling. The build checks the UI and worker bundles for retired transports.

## November 20, 2026 · Store build in Chrome

An isolated Chrome for Testing 149.0.7827.55 profile on macOS loaded the store build. The toolbar opened the native sidebar beside the local demo. Cancelling preserved the draft with zero saved materials. Fast completed after approval. Think displayed hosted search activity and an MDN citation. Both turns and the citation returned after reopening. Only the local demo site was authorized. The API key refactor used offline regression tests. See the [reviewer walkthrough](../store/LISTING.md#reviewer-walkthrough) to repeat the demo.

The [original browser reports and screenshots](results/) preserve the languages, output and interfaces of earlier builds. They are historical test evidence.
