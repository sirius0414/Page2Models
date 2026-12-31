# Page2Models privacy policy

This policy covers Page2Models 0.3.2. Last updated January 1, 2027. [Online copy](https://github.com/sirius0414/Page2Models/blob/main/PRIVACY.md) · [Earlier version 0.3.1](https://github.com/sirius0414/Page2Models/blob/df7c426b1789e2868e5727ca66ac165d9de3ec0c/PRIVACY.md) · [Development build 0.4.0](https://github.com/sirius0414/Page2Models/blob/41c397992a04668c3ffcffb785ca921943c88e5b/PRIVACY.md)

## Who receives your questions

Page2Models connects directly to the API provider you choose. The developer does not operate a relay server. Presets fill in a protocol and address for OpenAI, Anthropic, Google Gemini or DeepSeek. You can also configure a custom endpoint. Selecting a preset makes no request. Check the destination before entering a key.

You can enter a model ID manually. **Load models** requests the model list from your configured provider. **Test connection** sends the prompt “Reply with OK.” once to your selected model with an output limit of 128 tokens. Neither action includes page content, files or chat history. The test is optional and may incur a charge. Saving a connection does not run a test.

The extension requests access to the API host and authenticates model discovery, tests and messages with your API key in the request headers. The provider can see your requests and network address. Its own terms, fees, logging and retention policies apply.

## Pages, selections and files

The sidebar lists the titles and URLs of eligible tabs in the current window and saves your selections with the chat. Authorized tabs can show a chat marker on the site icon. Selecting text on an authorized active page previews it locally. Pinning a selection adds it to the draft. When you capture an area, the extension briefly holds an image of the visible tab in memory and adds the selected crop to your draft. The file picker imports only files you select.

When confirmation is needed, the sidebar lists the pages, quotes, files and recipient. Sending shares your question, readable text from selected pages, full URLs (including any query strings and fragments), titles, selections, screenshots, attached files and relevant history with that provider. Reopening a chat can reuse local snapshots. Deselecting a page changes what is read now. Materials already sent can still be included as history. Switching tabs, previewing a selection, cropping and adding files keep the content in the browser.

By default, the toolbar icon, an extension shortcut or the context menu action to quote text grants access to the current document. Reloading, navigating away or closing the page ends this temporary access. Switching tabs alone grants no new access. Opening the sidebar sends no page text to the provider.

## When confirmation is reused

The extension stores sending approvals in `chrome.storage.session` for the current browser session. Each approval is tied to the receiving service’s origin (scheme, host and port). After confirming a page where you opened the extension, you can send to that same provider on other sites without another prompt if you open the extension there and share only the current page and its selections. Turn off **Settings → Page access → Read the current page when I open the extension** to clear this cross-site approval. The setting is stored locally.

You can ask follow-up questions about individually approved documents during the session. If you had selected **Remember this site** when confirming, pages from the same origin can reuse that approval. Multi-page requests check each document or site separately. You will still see a review when using an unapproved provider, using hosted search for the first time for that provider and scope, sharing local snapshots or quotes from other pages, or adding new attachments. Previous attachments can be sent again with follow-ups without triggering a new prompt by themselves.

Fast uses the materials supplied with the request. Think is available on Responses connections with hosted search explicitly enabled. It can ask the provider to run hosted web searches. The provider may share generated queries with its search partners. It can also request excerpts of materials already saved in this chat. Opening a source link visits the corresponding website in your browser.

## Handoffs and exports

**Hand off to agent** prepares a local bundle. Choose the task, quotes, page context and completed questions and answers, then review the preview. When you include answers, the bundle lists their hosted search links. Full URLs may contain query strings and fragments.

Opening the handoff from the chat menu includes draft attachments. Including completed turns can also include their attachments. Metadata includes the label, file name, type, size and content hash. Readable UTF-8 text, code and CSV files include **the file contents** even if **Full page text** is off. Images, cropped screenshots and PDFs include metadata only. Check the preview for credentials and private information.

Only **Copy handoff** or **Export file** writes the preview to the clipboard or a local download as plain-text Markdown or JSON. Exporting makes no model API request.

## Local storage and deletion

Your browser profile’s extension database stores chats, drafts, page choices, snapshots, selections, screenshots, attachments, tool activity and answers. Record contents are encrypted with AES-GCM. The local database holds a non-exportable key. This protects data at rest. Someone using the same browser profile and unlocked extension can still read history. Connection settings and site access preferences are also encrypted on the device. Random index identifiers, sequence numbers and settings such as switches are stored locally. Upgrades migrate older records and resume interrupted migrations the next time the sidebar opens. Page2Models does not sync this data through your browser account.

By default, API keys are kept in session storage accessible only to trusted extension contexts. Closing the sidebar preserves them. Restarting the browser, disabling the extension or reloading it can require reentry. Under **Settings → Connections and models**, selecting **Remember this device** stores encrypted keys for all connections in this browser so they can be restored after a restart. Turning it off removes persistent copies and keeps the current session’s copies. Updates to the same installation preserve your previous choice. Persistent storage requires opt-in.

You can clear an API key in connection settings and revoke site access under **Page access**. Revocation leaves saved excerpts on the device. Removing the extension from Chrome deletes its local data. Clearing local data cannot recall information already sent to a provider. That provider’s policies govern those copies.

## How data is used

Page2Models uses this data only to answer your questions, locate sources, authenticate connections, maintain local history and prepare local handoffs. The developer collects no telemetry, does not sell information or use it for targeted advertising or credit assessments, and does not receive chats for human review. Please keep keys, private pages and chat contents out of public feedback.

Page2Models’ use and transfer of information received from Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including the Limited Use requirements.

## Contact

Contact the maintainer through [Page2Models issues](https://github.com/sirius0414/Page2Models/issues). For a public report, describe the issue and include the version you used.
