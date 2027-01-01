import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(
  root,
  "native",
  "dirt_map_setup",
  "target",
  "release",
  "dirt-map-launcher.exe",
);
const destination = resolve(root, "release", "DirtMap-Launcher.exe");
const payload = resolve(root, "native", "dirt_map_setup", "payload.zip");

if (!existsSync(source)) {
  throw new Error(`Installer build did not produce ${source}`);
}
if (!existsSync(payload)) {
  throw new Error(`Installer build did not prepare ${payload}`);
}
mkdirSync(resolve(root, "release"), { recursive: true });
copyFileSync(source, destination);
const payloadBytes = readFileSync(payload);
const size = Buffer.alloc(8);
size.writeBigUInt64LE(BigInt(payloadBytes.length));
writeFileSync(
  destination,
  Buffer.concat([readFileSync(destination), Buffer.from("DMAPZIP1"), size, payloadBytes]),
);
console.log(`Built single-file installer at ${destination}`);
