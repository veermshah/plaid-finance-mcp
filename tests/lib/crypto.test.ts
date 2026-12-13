import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptToken, encryptToken } from "@/lib/crypto";

const key = randomBytes(32);
const keys = { 1: key };
const token = "access-production-abc123";

describe("token encryption", () => {
  it("round-trips", () => {
    expect(decryptToken(encryptToken(token, "item-1", key, 1), "item-1", keys)).toBe(token);
  });

  it("fails when the item id (AAD) differs", () => {
    expect(() => decryptToken(encryptToken(token, "item-1", key, 1), "item-2", keys)).toThrow();
  });

  it("fails on tampered ciphertext", () => {
    const blob = encryptToken(token, "item-1", key, 1);
    const parts = blob.split(":");
    const ct = Buffer.from(parts[3]!, "base64");
    ct[0] = ct[0]! ^ 0xff;
    parts[3] = ct.toString("base64");
    expect(() => decryptToken(parts.join(":"), "item-1", keys)).toThrow();
  });

  it("uses a fresh IV each time", () => {
    expect(encryptToken(token, "item-1", key, 1)).not.toBe(encryptToken(token, "item-1", key, 1));
  });

  it("records the key version and fails for an unknown version", () => {
    const blob = encryptToken(token, "item-1", key, 2);
    expect(blob.startsWith("v2:")).toBe(true);
    expect(() => decryptToken(blob, "item-1", keys)).toThrow(/key version/);
  });

  it("never puts the plaintext or key in error messages", () => {
    let msg = "";
    try {
      decryptToken(encryptToken(token, "item-1", key, 1), "item-2", keys);
    } catch (e) {
      msg = String(e) + String((e as Error).stack);
    }
    expect(msg).not.toContain(token);
    expect(msg).not.toContain(key.toString("base64"));
  });
});
