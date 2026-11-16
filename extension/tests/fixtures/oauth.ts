// Browser UI fixture only. This module replaces OAuthClient in ui-fixture.mjs;
// it is never imported by the production extension entry point.
import { ProtocolError, AUTH_ORIGIN, AUTHORIZE, TOKEN } from "../../src/auth/protocol";
import type { AuthorizedSession, AuthStage } from "../../src/auth/oauth";

export const fixtureIdentity = {
  clientId: "issued-ui-fixture-client",
  subject: "ui-fixture-subject",
  nonce: "ui-fixture-nonce",
};

export function fixtureTokens() {
  return {
    access_token: "synthetic-ui-fixture-access",
    refresh_token: "synthetic-ui-fixture-refresh",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "resource.invoke chatgpt.tokens.use.direct",
  };
}

export class OAuthClient {
  private reject?: (reason: Error) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly options: { onStage?: (stage: AuthStage) => void } = {}) {}

  signIn(): Promise<AuthorizedSession> {
    if (this.disposed) return Promise.reject(new ProtocolError("authorization_disposed"));
    if (this.reject) return Promise.reject(new ProtocolError("authorization_in_progress"));
    this.options.onStage?.("authorization_waiting");
    return new Promise((resolve, reject) => {
      this.reject = reject;
      this.timer = setTimeout(() => {
        this.reject = undefined;
        this.timer = undefined;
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

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const reject = this.reject;
    this.reject = undefined;
    reject?.(new ProtocolError("authorization_cancelled"));
  }

  dispose(): void { this.disposed = true; this.cancel(); }
}
