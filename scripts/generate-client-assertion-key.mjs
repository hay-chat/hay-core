#!/usr/bin/env node
/**
 * Generate the signing key for application-only access (OAuth client assertion).
 * RSA with RS256: Shopify no longer accepts new ES256 public keys.
 *
 *   node scripts/generate-client-assertion-key.mjs <private-key-file>
 *
 * Writes the private JWK to <private-key-file> (owner-readable only; it must not
 * exist yet) and prints the public JWK. Register the public one with the
 * provider; put the file's single line in the server env var (e.g.
 * SHOPIFY_APP_PRIVATE_KEY), then delete the file.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node scripts/generate-client-assertion-key.mjs <private-key-file>");
  process.exit(1);
}

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
const identity = {
  kid: `hay-${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString("hex")}`,
  alg: "RS256",
  use: "sig",
};

writeFileSync(file, JSON.stringify({ ...privateKey.export({ format: "jwk" }), ...identity }), {
  mode: 0o600,
  flag: "wx",
});

console.log(JSON.stringify({ ...publicKey.export({ format: "jwk" }), ...identity }, null, 2));
console.error(`\nPrivate key written to ${file}. The public key above is safe to share.`);
