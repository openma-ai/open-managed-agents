import type {
  AuthorizeMcpOAuthCommand,
  AuthorizeMcpOAuthResult,
} from "../ports/mcp-oauth";

/** Atomic operations; eventual-consistency KV get/delete cannot implement this port. */
export interface McpOAuthCliStore {
  create(id: string, value: string, expiresAtMs: number): Promise<void>;
  read(id: string): Promise<string | null>;
  compareAndSwap(id: string, expected: string, value: string): Promise<boolean>;
  consume(id: string, expected: string): Promise<boolean>;
}

export interface McpOAuthCliActor {
  workspaceId: string;
  userId: string | null;
  keyHash: string;
}

export interface McpOAuthCliSecrets {
  randomToken(): string;
  hash(value: string): Promise<string>;
}

export type McpOAuthCliStart = Omit<
  AuthorizeMcpOAuthCommand,
  "userId" | "returnTo"
> & { actor: McpOAuthCliActor };

export type McpOAuthCliStartResult =
  | Exclude<AuthorizeMcpOAuthResult, { type: "redirect" }>
  | {
      type: "started";
      flowId: string;
      claimToken: string;
      authorizationUrl: string;
      expiresAt: string;
    };

export type McpOAuthCliPollResult =
  | { type: "pending" | "invalid_flow" | "failed" }
  | { type: "ready"; credentialId: string };
