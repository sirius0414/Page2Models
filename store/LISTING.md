# Page2Models Chrome Web Store listing

Use **Page2Models** as the name, English as the listing language and Productivity as the category.

## Short description

Read pages, explain selected text and check sources in a sidebar with your own Responses API provider.

## Detailed description

Read a document, select the passage you want to understand and ask a question beside it. Return to the source to check the answer. Use **+** to compare tabs, capture a region of the screen or add files.

By default, opening Page2Models lets it read the current document. The first time you share a page, review the materials and provider before sending. Your configured Responses API receives your question, readable page text, full URLs, selections, files, screenshots and relevant chat history.

During the same browser session, you can share just the current page and its selections with an approved provider on other sites where you open Page2Models. To confirm each page, change **Settings → Page access**. Multiple pages are checked separately. New attachments, local snapshots, standalone quotes, new providers and first use of hosted search require review.

Fast answers from your pages and chat materials. Think can add sources through a provider that supports hosted web search. Chats, drafts and excerpts are encrypted on your device. Reopen the sidebar to continue reading.

You need a compatible provider you are authorized to use, a model ID and an API key. The provider determines available models, search support and fees. Keys last for the current browser session by default. Select **Remember this device** to store encrypted keys for all connections in this browser across restarts. Turn it off to remove persistent copies. Page reading supports accessible HTML documents.

## Assets and links

- Run `npm run build` to create `release/Page2Models-0.3.1-chrome.zip` from the same files as `extension/dist/`.
- The package includes the [128 × 128 PNG icon](../extension/icons/page-128.png).
- The [1280 × 800 screenshot](reading.png) uses the local reading demo.
- [Project home](https://github.com/sirius0414/Page2Models)
- [Privacy policy](https://github.com/sirius0414/Page2Models/blob/main/PRIVACY.md)
- [Support and feedback](https://github.com/sirius0414/Page2Models/issues)

## Single purpose and permissions

Page2Models lets readers ask their chosen provider about a page and verify answers against materials they select for the conversation.

| Permission | Purpose |
| --- | --- |
| `sidePanel` | Show the chat and its materials beside the page. |
| `favicon` | Use Chrome’s cached site icons in menus and mark selected tabs with a chat color. |
| `activeTab` | Identify and access the current document when the user invokes the extension. |
| `scripting` | Preview selections, capture an area, mark context and locate passages on authorized pages. |
| `contextMenus` | Add selected text to the draft from the context menu. |
| `tabs` | Show page titles and URLs, check the active tab and return to sources. |
| `webNavigation` | Identify documents and invalidate temporary access after a reload, navigation or route change. |
| `storage` | Store connections, site permissions and session keys. Persist encrypted keys only when the user opts in. |
| Optional HTTP and HTTPS host permissions | Request the relevant scheme and host when reading a page or contacting the chosen provider. The extension also checks the exact document or origin. |

**Data disclosures.** Declare authentication information (user-supplied API keys), website content (text, selections, screenshots and titles), browsing activity (target URLs), user questions and files. Pages and questions may contain personal information or private communications. Match the submission form to the actual behavior and public policy. The user’s provider receives requests and may use search partners. The privacy policy describes local storage of credentials, settings, materials and history.

**Remote code.** The extension ships its scripts, styles, page extractor and local tools in the package. It treats model output as data. The selected provider performs web searches.

## Reviewer walkthrough

1. From the repository root, run `node scripts/review-demo.mjs` and open <http://127.0.0.1:4741/>. The local server supplies an original document and a fixed Responses stream without an external account or charges.
2. Open the sidebar and choose **Settings → Connections and models → Add connection**. Name it **Local demo**. Use `http://127.0.0.1:4741/v1` as the base URL, `reading-demo` as the model ID and `demo-only` as the demo key. Enter the ID manually. Select **Use by default for new chats**. Enable hosted search under **Tools and endpoint** if you plan to test Think, then save.
3. Return to the document. In Fast, ask “How do ETags save data?” Cancel the first review and verify that the draft remains. Send again, check the document and recipient, then confirm. Reopen the answer from history or inspect the excerpt and source under **Chat materials**.
4. Select Think and confirm the request. Check the reported search activity and MDN citation. The demo returns sample events without accessing the internet. Use a compatible endpoint separately to verify live inference or search.
5. Stop the demo with Ctrl+C. The publisher handles their Chrome developer account, two-step verification, contact email, privacy form and final submission in the store dashboard.
