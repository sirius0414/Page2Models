import type { CredentialStorageArea } from "../../src/auth/credential-vault";

/** Synthetic extension storage with restart and write-failure controls. */
export class MemoryCredentialStorage implements CredentialStorageArea {
  values: Record<string, unknown> = {};
  trusted = false;
  failWrites = false;
  async setAccessLevel({ accessLevel }: { accessLevel: "TRUSTED_CONTEXTS" }) { this.trusted = accessLevel === "TRUSTED_CONTEXTS"; }
  async get(key: string) { return structuredClone({ [key]: this.values[key] }); }
  async set(values: Record<string, unknown>) {
    if (this.failWrites) throw new Error("synthetic storage failure");
    Object.assign(this.values, structuredClone(values));
  }
  async remove(key: string) {
    if (this.failWrites) throw new Error("synthetic storage failure");
    delete this.values[key];
  }
}
