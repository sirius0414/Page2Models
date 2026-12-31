# Page2Models

**Ask questions about the page you’re reading, then check the answer against the source.**

Page2Models is a Chrome sidebar for reading technical documentation. Highlight a few lines of code, compare open tabs or ask for a guide to a long article. The extension connects directly to an API provider you choose. It runs in the browser without a local server.

[Install](#install) · [Connect a model](#connect-a-model) · [Try the local demo](store/LISTING.md#reviewer-walkthrough) · [Privacy](PRIVACY.md) · [Development](extension/README.md)

![Page2Models explaining how an ETag avoids a second download, beside the HTTP caching demo](store/reading.png)

## Install

Download the Chrome ZIP from [GitHub Releases](https://github.com/sirius0414/Page2Models/releases/latest), extract it to a permanent folder and load that folder in Chrome. Choose the folder containing `manifest.json`.

To build from source, use Node.js and npm at the repository root.

```sh
npm ci
npm run build
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and choose the extracted folder or `extension/dist/` for a source build.
3. Pin Page2Models to the toolbar. Open an HTML document and click the extension icon.

The same build creates `release/Page2Models-0.3.2-chrome.zip` for the Chrome Web Store. Node.js and npm are only needed for the build. The primary test environment is Chrome on macOS. Edge and Windows still need verification.

To update, replace the extracted files or rebuild and click **Reload** on the existing extension. Keep the same installation path to retain chats, connections and key storage preferences. The build also refreshes `extension/dist-store/` if that older directory exists. After a reload you may need to reenter session-only keys under **Settings → Connections and models**.

The bottom of **Settings** and the chat title tooltip show the version and first eight characters of the build hash. The terminal prints the full SHA-256. The hash covers the packaged files, including any uncommitted changes that affect the build.

## Connect a model

1. Click **Set up connection** in a new installation or open **⋯ → Settings → Connections and models → Add connection**.
2. Choose OpenAI, Anthropic, Google Gemini or DeepSeek. Check the API address and enter your key. For **Custom API**, choose a protocol and enter the full base URL, including a path such as `/v1`. Use HTTPS or a local HTTP service on `localhost` or `127.0.0.1`.
3. Enter a model ID or use **Load models**. Grant Chrome access to the API host when prompted.
4. Optionally select **Test connection**. This sends “Reply with OK.” once, with no pages, attachments or chat history. The provider may charge for this request.
5. Select **Use by default for new chats** and click **Save connection**. Saving does not send a test request.

Each chat keeps the connection and model used for its first message. To switch models, open a connection and choose **Edit as copy**. Leave the key blank to reuse an available key at the same API base URL. Choose or enter the new model, make it the default, select **Save as new connection** and start a new chat.

**API keys** last for the current browser session by default. Closing the sidebar keeps them available. Select **Remember this device** to encrypt all connection keys in this browser and restore them after a restart. Turning it off removes the persistent copies while keeping the session copies. Use a service that permits client access or an endpoint you control. Only give a key to its intended provider. See [API key safety](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety).

## Ask your first question

A new chat starts with the current page selected. Check the materials above the message box. A suggested question fills the draft so you can edit it before sending.

- **Focus on a passage.** Select text or code on an authorized page. The live preview follows your selection. Pin a quote, use the context menu or press the quote shortcut to keep multiple passages with their sources and indentation.
- **Compare tabs.** Use **+** to select other pages, or clear the page list to ask a standalone question.
- **Add a screenshot or file.** Choose **Capture area** to drag and resize a rectangle. Press Esc to save the selected area. **Upload files** accepts images, PDFs, UTF-8 text, code and CSV. Each file can be up to 8 MiB. The combined limit is 16 MiB, including files from history. Image and PDF support depends on the model.
- **Send and verify.** Press Enter or click **Send message**. On the first send, check the full URLs, quotes, attachments and recipient. Cancel to keep editing. After the answer arrives, open a source to see the saved excerpt. Page2Models highlights the passage when it can identify a unique match.

Try asking “Why does this function need that parameter?” or “Which steps do these two guides disagree on?”

### Fast and Think

All connections support Fast. Responses connections also support Think when the provider offers hosted search. Chat Completions, Anthropic Messages and Gemini use Fast only.

| Mode | When to use it | How it works |
| --- | --- | --- |
| **Fast** (default) | Explain a page, review code or follow up on a quote | Answers from your selected materials and completed chat history without calling tools. |
| **Think** | Look up background information or compare public sources | Lets the model use hosted web search and request excerpts from materials already saved in this chat. |

For Think, open **Tools and endpoint** in the connection form and enable **This provider supports hosted web search via Responses**. The endpoint and model must support `web_search` and tool calls. Confirm the search disclosure when prompted. The provider runs searches and may charge for them. Page2Models displays reported activity and citations without fetching the returned links itself. See [Responses web search](https://developers.openai.com/api/docs/guides/tools-web-search).

Use the reasoning control beside Fast and Think to choose **Default**, **Low**, **Medium** or **High**. Drag the slider or select a level. The chat remembers your choice across modes. Default uses the model’s own setting. If the provider rejects a level, restore your question and try Default.

## Continue reading

Open **Chat history** or choose a recent chat under **⋯** to restore its page list. Open, authorized tabs can show a colored dot on their icons. A closed or reloaded page uses its saved snapshot when available. Choose **Reopen and refresh** to read a newer version on the next turn. Reopen or remove pages that have no snapshot.

By default, each page has its own chat. Selecting another tab with **+** temporarily shares the current chat with that tab. Removing it restores the tab’s previous chat. To keep the same chat throughout a window, select **Settings → Help and advanced → Keep chat across tabs**.

On a new page, **Continue** or **Choose another chat** carries the page, question, quotes and attachments into the chosen chat. The original draft remains available in history. If both drafts contain questions, the new text follows the existing text. Bringing in a question, quote or file also carries over the new draft’s mode and reasoning effort. Check the combined draft and the destination provider before sending.

If generation stops, fails or is interrupted, choose **Restore question** when the draft is empty. This moves the question, quotes, attachments, mode and reasoning effort back into the draft and removes the incomplete turn from history. Edit and send when ready.

### Controls

| Action | Shortcut or location |
| --- | --- |
| Quote selected text | Right-click → **Quote in Page2Models**, or Alt + Shift + Q |
| Focus the message box | Alt + Shift + E |
| Send or insert a line break | Enter or Shift + Enter |
| Start or reopen a chat | **New chat**, **Chat history** or **⋯** in the header |
| Search history | Type a title or model, use ↑ and ↓, then Enter. Esc clears the search or goes back. |
| Reuse just the question text | Hover or focus beneath the question, then choose **Reuse question** with an empty draft |
| Review sources and files | **⋯ → Chat materials** |
| Prepare a handoff | **⋯ → Hand off to agent** or the action below a completed answer |
| Stop generation | **Stop generating** or Esc in chat. Open menus and dialogs handle Esc first. |
| Manage providers and permissions | **⋯ → Settings** |

On macOS, use Option in place of Alt. Customize shortcuts in the browser’s extension settings. You can visit settings or history while an answer streams. Scroll up to read at your own pace, then use the down arrow to return to the latest message. The sidebar respects the system theme and reduced motion setting.

**Hand off to agent** previews plain-text Markdown or JSON before copying or downloading it. Completed answers can include hosted search links. Text, code and CSV attachments from your draft and selected turns can include full file contents. Images, screenshots and PDFs contribute metadata only. Review the preview before sharing.

## What leaves your browser

Opening the extension grants temporary access to the current document by default. Switching tabs alone grants no new access. Reloading, navigating or closing the document ends that grant. In **Settings → Page access**, turn off **Read the current page when I open the extension** to confirm each page, or remember and revoke individual sites. Saved excerpts remain on your device.

The sidebar previews selections locally. It collects selected page text when you send a question or explicitly capture a page for a handoff. Opening the sidebar alone sends no page text. Sending shares the question, relevant history, selected materials, titles and full URLs with your provider.

After you confirm once, the same provider can receive questions about just the current page and its selections on other sites where you explicitly open the extension during that browser session. Multiple pages are checked individually. A new provider, first use of hosted search for a scope, local snapshots, standalone quotes and new files can require confirmation. Earlier attachments may travel with follow-ups without another prompt.

History, drafts and materials are encrypted locally. Clear a key from the corresponding connection. See the [privacy policy](PRIVACY.md) for storage, permissions and deletion.

## Limits

- Page extraction works best on public HTML documentation. Use **+ → Upload files** for a local PDF with a compatible model.
- Only loaded, readable content is captured. **Partial page** reports skipped embeds, collapsed sections and unrendered regions. If page text exceeds the limit and a quote is available, the sidebar reports which pages it skipped and keeps the quotes, other selected materials and relevant history. Without a quote, the draft stays available so you can select a shorter passage.
- Hosted citations contain links reported by the provider. Locally captured sources retain excerpts and reading ranges. If the original text cannot be located reliably, use the saved excerpt.
- Older account and Chat Completions connections remain available for read-only history, including earlier search evidence. Add a new connection and start a new chat to continue.

## Development and feedback

Run `npm run validate` from the repository root for type checking, offline tests and the production build.

- [Development and build guide](extension/README.md)
- [Validation notes and compatibility](extension/VALIDATION.md)
- [Store listing, privacy disclosures and reviewer instructions](store/LISTING.md)
- [Report a bug or request a feature](https://github.com/sirius0414/Page2Models/issues)

Include the browser, operating system, extension version, reproduction steps and error message. Remove API keys, tokens and private page content first.

[MIT license](LICENSE)
