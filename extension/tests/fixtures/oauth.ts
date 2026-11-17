// Browser UI fixture only. This module replaces OAuthClient in ui-fixture.mjs;
// it is never imported by the production extension entry point.
import { ProtocolError, AUTH_ORIGIN, AUTHORIZE, TOKEN } from "../../src/auth/protocol";
import type { AuthorizedSession, AuthStage } from "../../src/auth/oauth";

/** Stable synthetic identity allows UI assertions without opening an authorization window. */
export const fixtureIdentity = {
  clientId: "issued-ui-fixture-client",
  subject: "ui-fixture-subject",
  nonce: "ui-fixture-nonce",
};

/** Return a fresh token-shaped object containing clearly synthetic, nonfunctional values. */
export function fixtureTokens() {
  return {
    access_token: "synthetic-ui-fixture-access",
    refresh_token: "synthetic-ui-fixture-refresh",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "resource.invoke chatgpt.tokens.use.direct",
  };
}

/** Stand in for the production client while preserving its stage and cancellation lifecycle. */
export class OAuthClient {
  private reject?: (reason: Error) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly options: { onStage?: (stage: AuthStage) => void } = {}) {}

  /** Allow one active attempt and resolve after a short delay for observable waiting states. */
  signIn(): Promise<AuthorizedSession> {
    if (this.disposed) return Promise.reject(new ProtocolError("authorization_disposed"));
    if (this.reject) return Promise.reject(new ProtocolError("authorization_in_progress"));
    this.options.onStage?.("authorization_waiting");
    return new Promise((resolve, reject) => {
      this.reject = reject;
      this.timer = setTimeout(() => {
        this.reject = undefined;
        this.timer = undefined;
        // These stage transitions simulate verification; no token or identity is validated here.
        this.options.onStage?.("identity_verified");
        this.options.onStage?.("subscription_scope_verified");
        resolve({
          tokens: fixtureTokens(),
          identity: { ...fixtureIdentity },
          metadata: {
            issuer: AUTH_ORIGIN,
            token_endpoint: TOKEN,
            authorization_endpoint: AUTHORIZE,
            jwks_uri: `${AUTH_ORIGIN}/ui-fixture-jwks`,
            revocation_endpoint: `${AUTH_ORIGIN}/ui-fixture-revoke`,
          },
        });
      }, 500);
    });
  }

  /** Clear the timer before rejecting so cancellation cannot later produce a signed-in state. */
  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const reject = this.reject;
    this.reject = undefined;
    reject?.(new ProtocolError("authorization_cancelled"));
  }

  /** Make disposal permanent and reject any currently waiting authorization attempt. */
  dispose(): void { this.disposed = true; this.cancel(); }
}
