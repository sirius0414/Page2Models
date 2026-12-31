# Developing Page2Models

Local installations and the store ZIP use the same extension. Users configure an API protocol, endpoint, model ID and key. Run the commands below from the repository root after `npm ci`.

| Command | Result |
| --- | --- |
| `npm run build` | Build `extension/dist/` and package the same files as `release/Page2Models-0.3.2-chrome.zip`. |
| `npm run validate` | Type-check the project, run unit and integration tests, then build the extension and ZIP. |
| `npm run store:prepare` | Build and verify the extension ZIP, then collect the listing, privacy policy, review instructions and screenshots. |

The [main branch workflow](../.github/workflows/store.yml) runs these checks on each push to `main` and uploads the ZIP and store materials for that commit. Publishing a GitHub Release and submitting for store review are separate steps.

The older `npm run build:dev` and `npm run build:store` commands still work. Builds update an existing `extension/dist-store/`. The store command also creates that directory for installations that still load from it.

See [installation and usage](../README.md) and the [store listing and reviewer walkthrough](../store/LISTING.md). The package includes an offline privacy page, icons, the project license and the full license texts of dependencies in the bundle. The minimum target is Chrome 120. See [validation notes](VALIDATION.md) for tested environments.

## Providers and permissions

**Load models** sends `GET /models` to the configured endpoint. **Test connection** sends one fixed prompt with a 128-token output limit and no reading material. Fast supports Responses, Chat Completions, Anthropic Messages and Gemini. It declares no tools. Think requires Responses and declares hosted `web_search` and local `read_material`. The latter only accepts material already available in the current chat. Old account and Chat Completions connections are read-only. Previous search results remain in history. Each chat is bound to a connection revision with its model and endpoint.

By default, `activeTab` allows reading the document where the user invokes the extension. Set `chrome.storage.local.autoReadOnOpen` to `false` to restore per-page confirmation. Sending approvals in `chrome.storage.session` track page scope, recipient origin and hosted search. After disclosure, an approval can apply across sites for one active page where the user explicitly opened the extension. Multi-page requests still check each document or site. Missing host permissions are requested from the confirmation gesture. The extension verifies the tab, document and navigation state before and after capture. Adding a quote only updates the draft. Source navigation requires a matching document and an unambiguous passage.

## Local data and recovery

Session credentials are available only to trusted extension contexts. **Remember this device** enables encrypted local storage for all model keys. The history database uses AES-256-GCM with a fresh random IV per record and binds ciphertext to record identity. IndexedDB on the extension origin holds the non-exportable Web Crypto key. Upgrades migrate older records in batches. If interrupted, migration resumes when the sidebar opens again. This design still depends on device and browser profile access controls.

Reopening the extension restores saved history and drafts. Interrupted turns are never resent automatically. Diagnostic exports include only allowed stages, times and error categories. See [validation notes](VALIDATION.md) for earlier observations and their limits.

## Local verification

Run `node scripts/review-demo.mjs` for a loopback document and Responses stream. Load the extension to check reading, consent and history without a model account or external network. Run `node scripts/ui-fixture.mjs` for the [isolated UI fixture](tests/fixtures/README.md), or add `--build-only` to compile it without serving. The fixture replaces the page bridge, permissions and provider responses. Check native permission prompts and live providers separately.

## Source map

| Area | Entry points | Responsibility |
| --- | --- | --- |
| Sidebar | `src/app.tsx`, `src/app.css` | Chat, settings, sessions, drafts and diagnostics |
| Markdown | `src/ui/markdown.tsx`, `src/ui/markdown.css` | Safe rendering, code blocks, tables and copy feedback |
| Model APIs | `src/providers/adapter.ts`, `src/providers/fast.ts`, `src/providers/connections.ts` | Endpoints, connection revisions, streaming and transcript validation |
| Credentials | `src/auth/credential-vault.ts` | Session keys, encrypted local storage and upgrade cleanup |
| Execution | `src/execution/owner.ts`, `src/execution/runner.ts` | Exclusive execution, cancellation, terminal states and timeouts |
| History | `src/execution/repository.ts`, `src/execution/context.ts` | Transactions, recovery, bindings, material references and context isolation |
| Materials | `src/materials/types.ts` | Document identity, versions, quotes, sources and schema validation |
| Pages | `src/pages/bridge.ts`, `worker.ts`, `policy.ts`, `extract.ts` | Permission checks, message delivery, isolated capture and passage location |
| Worker | `src/worker.ts` | Sidebar entry points, permissions and local storage migration |
