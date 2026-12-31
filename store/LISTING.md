# Page2Models 0.3.2 for the Chrome Web Store

Use **Page2Models** as the extension name, **English** as the listing language and **Tools** as the category. The short description comes from the manifest.

## Short description

Ask your own AI about technical docs in a sidebar, compare tabs and check answers against saved sources.

## Detailed description

Reading a guide and wondering why a code example works? Select the lines and ask a question beside the page. Open a citation to see the saved excerpt. When the text still matches, choose Go to passage to highlight it on the page.

Bring your own API key and model. Choose OpenAI, Anthropic, Google Gemini or DeepSeek, or enter a compatible API address. Test the connection with a single short prompt before saving. Provider fees may apply.

• Ask about selected text, code, a screenshot or a file.
• Compare open tabs and check which shared pages an answer cites.
• Keep separate chats for different pages or continue a conversation across tabs.
• Export a handoff with questions, answers and sources in Markdown or JSON.

Fast answers from the material you share. Think lets a compatible Responses provider search the web when you enable that option. The provider may charge for searches. Page reading works with accessible HTML. Hidden or unloaded content may be missing.

What gets shared

Opening the sidebar allows local reading of the current document by default. You can change this in Settings under Page access. On the first send, check the materials and destination before confirming. Sending shares your question, selected page text, full URLs, titles, selections, files, screenshots and relevant history with your provider. Opening the sidebar alone sends no page content. Chats and drafts are encrypted locally. Keys last for the browser session unless you choose Remember this device.

## Assets and links

Run `npm run store:prepare` in the repository to collect all upload materials in `release/Page2Models-0.3.2-store/`. The plain-text description and reviewer instructions are separate files in that folder.

Upload only `release/Page2Models-0.3.2-chrome.zip` as the extension. The [128 × 128 icon](../extension/icons/page-128.png) is also in the package. Upload the following 1280 × 800 PNGs separately in this order.

1. [Locate a quoted passage](reading.png)
2. [Compare two tabs in dark mode](compare.png)
3. [Ask about selected code](selection.png)

The screenshots use the developer’s HTTP caching example, a local server with fixed answers and the actual extension sidebar. No external model or account is featured.

- [Project home](https://github.com/sirius0414/Page2Models)
- [Privacy policy](https://github.com/sirius0414/Page2Models/blob/main/PRIVACY.md)
- [Support and feedback](https://github.com/sirius0414/Page2Models/issues)

## Single purpose

Page2Models helps readers understand and check technical documents by asking their chosen model questions about selected material and returning to the original passages.

## Permission justifications

| Permission | Purpose |
| --- | --- |
| `sidePanel` | Show the chat, selected material and citations beside the page. |
| `favicon` | Display cached site icons so readers can identify tabs and sources. |
| `activeTab` | Access the current document when the reader invokes the extension. |
| `scripting` | Preview selections, capture a region, mark shared tabs and locate cited passages on authorized pages. |
| `contextMenus` | Add selected text to the draft from the context menu. |
| `tabs` | Show page titles and URLs in the tab picker, check the active tab and return to cited sources. |
| `webNavigation` | Identify documents and invalidate temporary access after a reload, navigation or route change. |
| `storage` | Keep settings, site permissions, session credentials and optional encrypted keys on this device. |
| Optional HTTP and HTTPS host permissions | Request access to the pages the reader selects and the API host they configure. The extension checks the document or origin and only allows HTTPS or loopback HTTP for provider requests. |

## Privacy practices

**Remote code** — No. All executable scripts, styles, extraction logic and reading tools ship in the ZIP. Model responses are treated as data. The provider can perform searches.

In the [Privacy practices form](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), account for the data sent directly to the selected provider, including when the developer operates no server. Check each applicable category against the current form and policy.

| Category | Data and use |
| --- | --- |
| Authentication information | API keys authenticate model discovery, the optional connection test and messages to the chosen endpoint. |
| Web history | URLs and titles identify selected pages, saved materials and sources. Full URLs can include query strings and fragments. |
| Website content | Page excerpts, selected text, code, user questions, files and screenshots provide context for answers. |
| User activity | Selections and the areas readers choose to capture identify the material they want to discuss. |
| Personal communications and personally identifiable information | Questions and user-selected pages, files or images can include private correspondence or identifying details. |

The provider can send generated search queries to search partners. No data is sold, used for unrelated purposes or used for lending decisions. The publisher must review and certify the disclosures in the dashboard.

## Reviewer walkthrough

Use the [test instructions](https://developer.chrome.com/docs/webstore/cws-dashboard-test-instructions) below with the demo from the matching release.

> No paid account is required. Download https://github.com/sirius0414/Page2Models/archive/refs/tags/v0.3.2.zip and unzip it. From that folder run `node scripts/review-demo.mjs` with Node.js 20 or later. No npm install is needed.
>
> Open http://127.0.0.1:4741/ and click the Page2Models toolbar icon. Choose Set up connection, Custom API and Responses API. Name it Local demo. Enter http://127.0.0.1:4741/v1 as the base URL and demo-only as the key. Use these credentials only at this local address. Click Load models, allow local access, choose reading-demo and click Test connection. Save as the default.
>
> Return to chat. Select the paragraph starting “An ETag identifies” and ask “How do ETags save data?” Review and confirm sharing. Open the first citation and choose Go to passage. Reopen the chat in history. The server returns sample answers without contacting a model. Stop it with Ctrl+C.

## Local release check

Open [Cache-Control in practice](http://127.0.0.1:4741/cache-control) in a separate tab. From that tab, add the original page with **+** and ask “Compare caching at 30s and 90s.” Check that the answer cites both pages. To test Think, enable hosted web search under **Tools and endpoint** when creating a Responses connection to the demo server. Select Think, confirm the disclosure and check the simulated search activity and MDN link.

The publisher manages the Chrome Web Store developer account, contact email, two-step verification, distribution and final submission in the [Developer Dashboard](https://chrome.google.com/webstore/devconsole).
