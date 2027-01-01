import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(
  root,
  "native",
  "dirt_map_setup",
  "target",
  "release",
  "dirt-map-setup.exe",
);
const destination = resolve(root, "release", "DirtMap-Setup.exe");

if (!existsSync(source)) {
  throw new Error(`Installer build did not produce ${source}`);
}
mkdirSync(resolve(root, "release"), { recursive: true });
copyFileSync(source, destination);
console.log(`Built single-file installer at ${destination}`);
