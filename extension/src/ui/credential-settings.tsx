import React from "react";

/** One explicit retention choice applies to model API keys. */
export function CredentialSettings({ rememberDevice, busy, onChange }: {
  rememberDevice: boolean; busy: boolean; onChange: (value: boolean) => Promise<void>;
}) {
  return <section className="settings-card credential-settings" aria-labelledby="credential-settings-title">
    <h2 id="credential-settings-title">保持连接</h2>
    <p className="hint">模型 API Key 默认保留到本次浏览器会话结束，关闭侧栏后仍可继续使用。</p>
    <label className="check-label settings-switch"><input type="checkbox" checked={rememberDevice} disabled={busy}
      onChange={event => void onChange(event.target.checked)} aria-describedby="remember-device-hint" />记住这台设备</label>
    <p className="hint" id="remember-device-hint">勾选后，所有连接的 API Key 会加密保存在此浏览器的本机数据中，重启后可恢复，不同步到其他设备。取消勾选会移除本机保存，保留本次会话。</p>
  </section>;
}
