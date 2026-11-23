import type { Diagnostics } from "../diagnostics";
import { credentialVault } from "./credential-vault";
import { OAuthClient, type AuthStage } from "./oauth";
import { listModels, ProtocolError, revokeUnclaimedSession, validateMetadata, verifyRefreshedIdToken, type OidcMetadata } from "./protocol";
import { RefreshScheduler } from "./refresh-scheduler";
import { TokenSession, TokenSessionError } from "./token-session";

/** The development edition alone owns OAuth, token rotation, and account discovery. */
export function createSubscription(diagnostics: Diagnostics, notify: () => void) {
  let metadata: OidcMetadata | undefined;
  let oauth: OAuthClient | undefined;
  const tokens = new TokenSession({
    verifyRefreshedIdToken: async (jwt, identity) => {
      if (!metadata) throw new ProtocolError("metadata_unavailable");
      await verifyRefreshedIdToken(jwt, identity, metadata);
    },
    storage: {
      async load() {
        const saved = credentialVault.get<{ metadata: unknown; tokens: unknown }>("subscription");
        if (!saved) return undefined;
        try { metadata = validateMetadata(saved.metadata); }
        catch { await credentialVault.remove("subscription"); throw new TokenSessionError("credential_restore_invalid"); }
        return saved.tokens;
      },
      async save(value) {
        if (!metadata) throw new TokenSessionError("credential_storage_failed");
        await credentialVault.set("subscription", { metadata: validateMetadata(metadata), tokens: value });
      },
      clear: () => credentialVault.remove("subscription"),
    },
  });
  const scheduler = new RefreshScheduler(tokens, {
    onChange: notify,
    onEvent(event) {
      if (event.type === "refreshed") diagnostics.record("refresh", "pass", "replacement_tokens_installed");
      else if (event.type === "failed") diagnostics.record("refresh", "fail", event.code);
    },
  });
  return {
    tokens, scheduler,
    tokenErrorCode(error: unknown) { return error instanceof TokenSessionError ? error.code : undefined; },
    initialize(onStage: (stage: AuthStage) => void) { oauth = new OAuthClient({ onStage }); },
    async models() { return listModels(await tokens.accessToken()); },
    cancel() { oauth?.cancel(); },
    async signIn(ownsSession: () => boolean) {
      if (!oauth) throw new ProtocolError("extension_context_required");
      const result = await oauth.signIn();
      let installed = false;
      let attempted = false;
      try {
        if (!ownsSession()) return;
        metadata = result.metadata;
        tokens.install(result.tokens, result.identity);
        attempted = true;
        await tokens.save();
        installed = true;
        if (!ownsSession()) return;
        scheduler.manualReset(); scheduler.start();
      } finally {
        if (!installed) {
          let cleanupFailed = false;
          if (attempted) { try { await tokens.forget(); } catch { cleanupFailed = true; } }
          const revoked = await revokeUnclaimedSession(result.tokens, result.identity, result.metadata);
          diagnostics.record("revocation", revoked.remoteRevoked ? "pass" : "fail", revoked.remoteRevoked ? "unclaimed_session_revoked" : "remote_revocation_unconfirmed");
          if (!revoked.remoteRevoked) throw new ProtocolError("authorization_cleanup_unconfirmed");
          if (cleanupFailed) throw new TokenSessionError("credential_storage_failed");
        }
      }
      diagnostics.record("authorization", "pass", "identity_and_grant_validated");
    },
    async revoke() {
      if (!metadata) throw new ProtocolError("metadata_unavailable");
      scheduler.clear();
      return tokens.revoke(metadata.revocation_endpoint);
    },
    dispose() { scheduler.dispose(); oauth?.dispose(); tokens.clear(); },
  };
}
