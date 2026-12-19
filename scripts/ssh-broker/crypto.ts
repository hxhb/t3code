// oxlint-disable effecttsgo/node-builtin-import -- The broker is a standalone service that ships with no npm dependencies.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const MASTER_KEY_BYTES = 32;

const MASTER_KEY_FILE = "master.key";
const MASTER_KEY_HEX = /^[0-9a-f]{64}$/u;
const IV_BYTES = 12;

export interface EncryptedPayload {
  readonly version: 1;
  readonly iv: string;
  readonly authTag: string;
  readonly data: string;
}

export function ensureStateDir(stateDir: string): void {
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(stateDir, 0o700);
}

export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const directory = NodePath.dirname(filePath);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    const handle = NodeFS.openSync(temporary, "wx", mode);
    try {
      NodeFS.writeFileSync(handle, content);
      NodeFS.fsyncSync(handle);
    } finally {
      NodeFS.closeSync(handle);
    }
    NodeFS.chmodSync(temporary, mode);
    NodeFS.renameSync(temporary, filePath);
    NodeFS.chmodSync(filePath, mode);
  } catch (error) {
    NodeFS.rmSync(temporary, { force: true });
    throw error;
  }
}

export function loadOrCreateMasterKey(stateDir: string): Buffer {
  ensureStateDir(stateDir);
  const keyPath = NodePath.join(stateDir, MASTER_KEY_FILE);
  NodeFS.mkdirSync(NodePath.dirname(keyPath), { recursive: true, mode: 0o700 });
  try {
    NodeFS.writeFileSync(keyPath, `${NodeCrypto.randomBytes(MASTER_KEY_BYTES).toString("hex")}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  NodeFS.chmodSync(keyPath, 0o600);
  const hex = NodeFS.readFileSync(keyPath, "utf8").trim();
  if (!MASTER_KEY_HEX.test(hex)) {
    throw new Error(`Master key at ${keyPath} is not a 32 byte hex string`);
  }
  return Buffer.from(hex, "hex");
}

export function encryptJson(key: Buffer, value: unknown): EncryptedPayload {
  if (key.length !== MASTER_KEY_BYTES) {
    throw new Error("AES-256-GCM requires a 32 byte master key");
  }
  const iv = NodeCrypto.randomBytes(IV_BYTES);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

export function decryptJson<T>(key: Buffer, payload: EncryptedPayload): T {
  if (key.length !== MASTER_KEY_BYTES) {
    throw new Error("AES-256-GCM requires a 32 byte master key");
  }
  if (
    payload === null ||
    typeof payload !== "object" ||
    payload.version !== 1 ||
    typeof payload.iv !== "string" ||
    typeof payload.authTag !== "string" ||
    typeof payload.data !== "string"
  ) {
    throw new Error("Encrypted payload is malformed");
  }
  let plaintext: Buffer;
  try {
    const decipher = NodeCrypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(payload.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(payload.authTag, "base64"));
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(payload.data, "base64")),
      decipher.final(),
    ]);
  } catch (error) {
    throw new Error("Failed to decrypt broker state: payload or master key was modified", {
      cause: error,
    });
  }
  return JSON.parse(plaintext.toString("utf8")) as T;
}

export function encryptToFile(filePath: string, key: Buffer, value: unknown, mode = 0o600): void {
  const payload = encryptJson(key, value);
  writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`, mode);
}

export function decryptFromFile<T>(filePath: string, key: Buffer): T {
  const raw = NodeFS.readFileSync(filePath, "utf8");
  return decryptJson<T>(key, JSON.parse(raw) as EncryptedPayload);
}

export function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  if (leftBytes.length !== rightBytes.length) return false;
  return NodeCrypto.timingSafeEqual(leftBytes, rightBytes);
}
