/** MV3 worker bootstrap for side-panel entry points and document-scoped reading permissions. */
import { installPageWorker } from "./pages/worker";
// Worker owns entry points and document permissions only. No token, stream or keep-alive lives here.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
// Reapply installation-time behavior and keep extension storage inaccessible to content scripts.
chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
});
// Register page commands and message handlers on each worker start, including restarts after suspension.
installPageWorker();
