import React from "react";

/** One explicit retention choice applies to model API keys. */
export function CredentialSettings({ rememberDevice, busy, onChange }: {
  rememberDevice: boolean; busy: boolean; onChange: (value: boolean) => Promise<void>;
}) {
  return <section className="settings-card credential-settings" aria-labelledby="credential-settings-title">
    <h2 id="credential-settings-title">API key storage</h2>
    <p className="hint">By default, API keys last until the browser session ends, even if you close the sidebar.</p>
    <label className="check-label settings-switch"><input type="checkbox" checked={rememberDevice} disabled={busy}
      onChange={event => void onChange(event.target.checked)} aria-describedby="remember-device-hint" />Remember this device</label>
    <p className="hint" id="remember-device-hint">Encrypt all connection keys in this browser and restore them after a restart. Keys never sync to other devices. Turn this off to remove saved keys and keep only the current session’s copies.</p>
  </section>;
}
