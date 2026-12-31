# Page2Models privacy policy

This policy covers Page2Models 0.4.0, whether installed from the Chrome Web Store or loaded locally. Last updated December 31, 2026.

[Online copy](https://github.com/sirius0414/Page2Models/blob/main/PRIVACY.md) · [Earlier 0.3.1 release with Fast and Think](https://github.com/sirius0414/Page2Models/blob/df7c426b1789e2868e5727ca66ac165d9de3ec0c/PRIVACY.md)

## Who receives your questions

Page2Models connects directly to the provider you choose. The OpenAI, Anthropic, Google Gemini and DeepSeek presets fill in connection details locally. You can also enter a custom API address. The developer does not operate a relay server. Check the destination before you enter or use a key. Your provider receives your API key in the request headers and can see your requests and network address. Its own terms, fees, logging and retention policies apply.

- **Load models** requests the model list from `/models` at that address. You can enter a model ID manually instead.
- **Test connection** sends the fixed prompt “Reply with OK.” once to the selected model. This can incur a fee. The test excludes pages, files, chat history, tools and web search. The reply is not saved in your chat history.
- **Save connection** stores your settings locally. It does not test the model. Chrome can request permission to access the provider during setup.

## Pages, selections and files

The sidebar lists the titles and URLs of eligible tabs in the current window and saves your selections with the chat. Authorized tabs can show a chat marker on the site icon. Selecting text on an authorized active page previews it locally. Pinning a selection adds it to the draft. When you capture an area, the extension briefly holds an image of the visible tab in memory and adds the selected crop to your draft. The file picker imports only files you select.

The message box shows the materials and the recipient. **Clicking Send or pressing Enter submits your question directly without a separate extension prompt.** Sending shares your question, readable text or relevant excerpts from selected pages, the approximate reading position on the active page at send time, full URLs (including any query strings and fragments), titles, selections, screenshots, attached files and relevant history with that provider. Reopening a chat can reuse local snapshots. Deselecting a page changes what is read now. Materials and attachments already sent can still be included as history. Switching tabs, previewing a selection, cropping and adding files keep the content in the browser.

By default, the toolbar icon, an extension shortcut or the context menu action to quote text grants access to the current document. Reloading, navigating away or closing the page ends this temporary access. Switching tabs alone grants no new access. Opening the sidebar sends no page text to the provider.

## Page access at send time

Turn off **Settings → Page access → Read the current page when I open the extension** to disable automatic access. The setting is stored locally. You can also grant access to a single document or remember a site. The extension checks each selected page and the receiving service. Chrome may request missing host permissions. Declining stops this send.

To detect changes in authorization during a send, the extension records the page scope, recipient origin (scheme, host and port) and web search setting in `chrome.storage.session` for this browser session. Opening a chat or switching pages sends no question.

## Reading and search

When you request a full summary, the extension can send all captured text from the targeted pages, selections, pasted articles or text attachments in successive requests. It sends the resulting notes back to the same provider to combine them. Text pasted beyond the message box limit can become a local text attachment. Pasting alone makes no model request.

When a chat grows beyond the available history space, sending another question can automatically send earlier completed questions and answers to the same provider for summarization. The extension stores the chat summary with encrypted local history and reuses it only in that chat. Preparing summaries uses no web search or local tools. The answer uses the chat’s selected settings.

**Settings → Summary request limit** controls extra model requests for document parts, combining notes and summarizing chat history. The default is 12 per message. Choose a whole number from 0 to 256 on this device. Zero disables these extra requests. The limit applies to future messages in all chats. Your provider can bill for requests already sent, even if a task stops. Answers, tool follow-ups, connection tests and hosted searches fall outside this limit and may incur charges.

Page2Models estimates your position from text visible on the active page when you send a question. It does not continuously track scrolling. The reading path and version comparisons use shared snapshots and completed exchanges in this chat without reading your browsing history. With function calls enabled, the provider can request searches and excerpts from materials already available in the chat. These calls cannot read unshared tabs.

New Responses connections enable hosted search by default. In a new chat on a compatible connection, the provider can search public pages as needed. It may share generated queries with search partners and charge for searches. Turn off **Web search** beside the message box before sending to opt out. The chat remembers this setting. The extension matches source paths to GitHub file links locally. Opening a link in an answer visits that site in your browser.

## Reading tasks and exports

Reading goals and notes stay on this device. Only notes explicitly added to **Memory** are searchable across chats. Forgetting a note keeps the original. Deleting a note also removes its memory. Adding a note to a question or preparing a research question updates the draft. Sending the draft shares its text with the selected provider. Deleting a note leaves existing copies in drafts, chats and files intact.

Depending on your choices, reports include the reading goal, completed exchanges, citation URLs, source locations, coverage and notes you select. Earlier exchanges may already contain notes. The local run log for a chat includes timings, protocols, request limits, request and tool counts and error categories. It excludes keys, URLs, questions, answers, original passages and tool arguments. Review plain-text copies and downloads before sharing.

**Export context** prepares a local bundle. Choose the task, quotes, page context and completed questions and answers, then review the preview. When you include answers, the bundle lists their hosted search links. Full URLs may contain query strings and fragments.

Opening the handoff from the chat menu includes draft attachments. Including completed turns can also include their attachments. Metadata includes the label, file name, type, size and content hash. Readable UTF-8 text, code and CSV files include **the file contents** even if **Full page text** is off. Images, cropped screenshots and PDFs include metadata only. Check the preview for credentials and private information.

Only **Copy handoff** or **Export file** writes the preview to the clipboard or a local download as plain-text Markdown or JSON. Exporting makes no model API request.

## Local storage and deletion

Your browser profile’s extension database stores chats, drafts, page choices, snapshots, selections, screenshots, attachments, tool activity, reading positions, goals, notes and answers. Record contents are encrypted with AES-GCM. The local database holds a non-exportable key. This protects data at rest. Someone using the same browser profile and unlocked extension can still read history. Connection settings and site access preferences are also encrypted on the device. Random index identifiers, sequence numbers and settings such as switches are stored locally. Upgrades migrate older records and resume interrupted migrations the next time the sidebar opens. Page2Models does not sync this data through your browser account.

By default, API keys are kept in session storage accessible only to trusted extension contexts. Closing the sidebar preserves them. Restarting the browser, disabling the extension or reloading it can require reentry. Under **Settings → Connections and models**, selecting **Remember this device** stores encrypted keys for all connections in this browser so they can be restored after a restart. Turning it off removes persistent copies and keeps the current session’s copies. Updates to the same installation preserve your previous choice. Persistent storage requires opt-in.

You can clear an API key in connection settings and revoke site access under **Page access**. Revocation leaves saved excerpts on the device. Removing the extension from Chrome deletes its local data. Clearing local data cannot recall information already sent to a provider. That provider’s policies govern those copies.

## How data is used

Page2Models uses this data only to answer your questions, locate sources, authenticate and test connections, manage reading notes, maintain local history, diagnose problems and prepare local exports. The developer collects no telemetry, does not sell information or use it for targeted advertising or credit assessments, and does not receive chats for human review. Please keep keys, private pages and chat contents out of public feedback.

Page2Models’ use and transfer of information received from Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including the Limited Use requirements.

## Contact

Contact the maintainer through [Page2Models issues](https://github.com/sirius0414/Page2Models/issues). For a public report, describe the issue and include the version you used.
