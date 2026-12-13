import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALG = "aes-256-gcm";

/** Encrypts a Plaid access token. Format: v{keyVersion}:{iv}:{tag}:{ciphertext} (base64 parts). */
export function encryptToken(plain: string, itemId: string, key: Buffer, keyVersion: number): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALG, key, iv);
  cipher.setAAD(Buffer.from(itemId, "utf8"));
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${keyVersion}:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

/** Decrypts a token blob. Throws a generic error that never includes the token or key. */
export function decryptToken(blob: string, itemId: string, keys: Record<number, Buffer>): string {
  const [ver, ivB64, tagB64, ctB64] = blob.split(":");
  const version = Number(ver?.slice(1));
  const key = keys[version];
  if (!key) throw new Error(`token decrypt failed: unknown key version ${version}`);
  if (!ivB64 || !tagB64 || !ctB64) throw new Error("token decrypt failed: malformed blob");
  try {
    const decipher = createDecipheriv(ALG, key, Buffer.from(ivB64, "base64"));
    decipher.setAAD(Buffer.from(itemId, "utf8"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("token decrypt failed: authentication failed");
  }
}
