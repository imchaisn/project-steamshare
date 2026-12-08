import { test } from "node:test";
import assert from "node:assert/strict";
import { encrypt, decrypt } from "./encryption.ts";

// No .env.local (CI, a fresh clone): use a throwaway key made for this run so
// the round-trip still runs. encryption.ts reads the key at call time, so
// setting it after the import is enough. A key that is already set is kept.
if (!process.env.ACCOUNTS_ENCRYPTION_KEY) {
  process.env.ACCOUNTS_ENCRYPTION_KEY = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("base64");
}

test("encrypt then decrypt returns the original plaintext", async () => {
  const plaintext = "correct horse battery staple";
  const ciphertext = await encrypt(plaintext);
  const result = await decrypt(ciphertext);
  assert.equal(result, plaintext);
});

test("encrypting the same plaintext twice produces different ciphertext (random IV)", async () => {
  const a = await encrypt("same input");
  const b = await encrypt("same input");
  assert.notEqual(a, b);
});

test("decrypt throws on tampered ciphertext", async () => {
  const ciphertext = await encrypt("tamper test");
  const tampered = ciphertext.slice(0, -4) + "abcd";
  await assert.rejects(() => decrypt(tampered));
});
