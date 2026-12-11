export type Permission = "read" | "write" | "delete" | "lookups";

export const PERMISSIONS: readonly Permission[] = ["read", "write", "delete", "lookups"];

/** What a new connection gets until the user changes it. Delete is opt-in. */
export const DEFAULT_PERMISSIONS: Permission[] = ["read", "write", "lookups"];

export interface VerifiedToken {
  clerkUserId: string;
  clientId: string;
  issuedAt: Date;
}

/** Throws McpAuthError when the token is missing or not acceptable. */
export type McpTokenVerifier = (authorization: string | undefined) => Promise<VerifiedToken>;

export class McpAuthError extends Error {
  constructor(message: string, readonly reason: "missing" | "invalid" | "revoked" | "blocked" | "forbidden") {
    super(message);
    this.name = "McpAuthError";
  }
}

export interface ClientInfo {
  /** Self-reported by the client; display only, never used for a decision. */
  name: string | null;
  /** Hostname of a CIMD client id (https URL). Null for DCR clients: nothing is proven. */
  verifiedDomain: string | null;
  /** Hostname of the client's first registered redirect URI. */
  redirectDomain: string | null;
}
