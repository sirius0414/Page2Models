/** Opens or focuses the full-page experiment when the extension toolbar action is clicked. */

// The full extension page owns the attempt and credentials in memory.
// No native messaging, local HTTP server or background token persistence.
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("poc.html");
  const tabs = await chrome.tabs.query({});
  // Reuse the existing page so a second toolbar click does not create another credential owner.
  const existing = tabs.find((tab) => tab.url === url);
  if (existing) await chrome.tabs.update(existing.id, { active: true });
  else await chrome.tabs.create({ url });
});
