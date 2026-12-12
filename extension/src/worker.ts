/** MV3 worker bootstrap for side-panel entry points and document-scoped reading permissions. */
import { upgradeExistingHistory } from "./storage/history-store";
import { providerSettingFields, readSettings } from "./storage/local-value";
import { credentialVault } from "./auth/credential-vault";
import { installPageWorker } from "./pages/worker";
// The action listener opens the panel synchronously and binds activeTab to the clicked document.
const configureAction = () => chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false })?.catch?.(() => {});
void configureAction();
chrome.runtime.onStartup.addListener(configureAction);
// Reapply installation-time behavior and keep extension storage inaccessible to content scripts.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "update") {
    // The next panel open retries an upgrade interrupted by worker suspension.
    void upgradeExistingHistory().catch(() => {});
    void chrome.storage.local.remove(["hostId", "registration", "defaultSubscriptionModel"]).catch(() => {});
    void readSettings(chrome.storage.local, providerSettingFields).catch(() => {});
    void credentialVault.open(true).catch(() => {}).finally(() => credentialVault.dispose());
  }
  void configureAction();
  void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
});
// Register page commands and message handlers on each worker start, including restarts after suspension.
installPageWorker();
