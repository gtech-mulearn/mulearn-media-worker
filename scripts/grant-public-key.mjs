// Print the GRANT_PUBLIC_KEYS value for a backend grant key.
//
//   node scripts/grant-public-key.mjs <key.pem> <kid>
//
// <key.pem> is the backend's MEDIA_GRANT_PRIVATE_KEY (or its public key) and <kid>
// is the backend's MEDIA_GRANT_KEY_ID. Only the PUBLIC part is printed; it is
// safe to put in GitHub variables and .env. Nothing is written or sent anywhere.
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

const [file, kid] = process.argv.slice(2);
if (!file || !kid) {
  console.error("Usage: node scripts/grant-public-key.mjs <key.pem> <kid>");
  process.exit(1);
}
// Accept a one-line PEM with literal \n, as stored in .env files.
const pem = readFileSync(file, "utf8").replace(/\\n/g, "\n");
const jwk = createPublicKey(pem).export({ format: "jwk" });
if (jwk.kty !== "EC" || jwk.crv !== "P-256") {
  console.error("This is not an EC P-256 key");
  process.exit(1);
}
console.log(JSON.stringify([{ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, kid }]));
