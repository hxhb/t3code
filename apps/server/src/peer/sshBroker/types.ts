export const BROKER_VERSION = "1.0.0";

export type SshPermissionMode = "read-only" | "standard" | "full";

export type SshAuthType = "password" | "private-key";

export type SshHostKeyPolicy = "no" | "accept-new" | "yes";

export interface SshHostRecord {
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly authType: SshAuthType;
  readonly password?: string;
  readonly privateKey?: string;
  readonly privateKeyPath?: string;
  readonly passphrase?: string;
  readonly jumpHostId?: string;
  readonly permissionMode: SshPermissionMode;
  readonly allowedCommands?: ReadonlyArray<string>;
  readonly blockedPatterns?: ReadonlyArray<string>;
  readonly defaultCwd?: string;
  readonly description?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly strictHostKeyChecking?: SshHostKeyPolicy;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SshHostInput {
  readonly id: string;
  readonly label?: string;
  readonly host: string;
  readonly port?: number;
  readonly username: string;
  readonly authType?: SshAuthType;
  readonly password?: string | null;
  readonly privateKey?: string | null;
  readonly privateKeyPath?: string | null;
  readonly passphrase?: string | null;
  readonly jumpHostId?: string | null;
  readonly permissionMode?: SshPermissionMode;
  readonly allowedCommands?: ReadonlyArray<string>;
  readonly blockedPatterns?: ReadonlyArray<string>;
  readonly defaultCwd?: string;
  readonly description?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly strictHostKeyChecking?: SshHostKeyPolicy;
}

export interface SanitizedAdminHost {
  readonly targetRef?: string;
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly authType: SshAuthType;
  readonly hasPassword: boolean;
  readonly hasPrivateKey: boolean;
  readonly hasPassphrase: boolean;
  readonly privateKeyPath?: string;
  readonly jumpHostId?: string;
  readonly permissionMode: SshPermissionMode;
  readonly allowedCommands?: ReadonlyArray<string>;
  readonly blockedPatterns?: ReadonlyArray<string>;
  readonly defaultCwd?: string;
  readonly description?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly strictHostKeyChecking: SshHostKeyPolicy;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SanitizedMcpHost {
  readonly targetRef?: string;
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly permissionMode: SshPermissionMode;
  readonly jumpHostId?: string;
  readonly defaultCwd?: string;
}

export interface AuditEntry {
  readonly timestamp: string;
  readonly action: string;
  readonly hostId: string | null;
  readonly summary: string;
  readonly allowed: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly error?: string;
}
