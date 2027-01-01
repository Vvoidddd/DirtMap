import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stage = resolve(root, "release", "dirt_map_bridge");
const packageRoot = resolve(stage, "mods", "dirt_map_bridge");
const runtime = resolve(packageRoot, "docs", "runtime");
const seed = resolve(packageRoot, "docs", "seed");
const dll = resolve(
  root,
  "native",
  "dirt_map_bridge",
  "target",
  "release",
  "dirt_map_bridge.dll",
);
const bootstrapDll = resolve(
  root,
  "native",
  "dirt_map_bootstrap",
  "target",
  "release",
  "dirt_map_bootstrap.dll",
);
const dist = resolve(root, "dist");

for (const required of [
  dll,
  bootstrapDll,
  dist,
  resolve(root, "mod", "dirt_map_bridge", "mod.toml"),
  resolve(root, "server", "index.mjs"),
]) {
  if (!existsSync(required)) {
    throw new Error(`Cannot stage Dirt Map; missing ${required}`);
  }
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(resolve(runtime, "server"), { recursive: true });
mkdirSync(seed, { recursive: true });

cpSync(resolve(root, "mod", "dirt_map_bridge"), packageRoot, { recursive: true });
cpSync(bootstrapDll, resolve(packageRoot, "dirt_map_bootstrap.dll"));
cpSync(dll, resolve(seed, "dirt_map_bridge.dll"));
cpSync(process.execPath, resolve(runtime, "node.exe"));
cpSync(resolve(root, "server", "index.mjs"), resolve(runtime, "server", "index.mjs"));
cpSync(dist, resolve(runtime, "dist"), { recursive: true });

const manifestPath = resolve(packageRoot, "mod.toml");
const manifest = readFileSync(manifestPath, "utf8").trimEnd();
writeFileSync(
  manifestPath,
  `${manifest}\n\n# docs/runtime is excluded from game-file replacement by the loader.\n`,
);
writeFileSync(
  resolve(packageRoot, "README.txt"),
  [
    "Dirt Map Live",
    "",
    "Requires Dirt Town Mod Loader 4.1 or newer.",
    "Starting Dirt Town opens http://127.0.0.1:8787 in the default browser.",
    "The page waits on the title screen and goes live while a site is running.",
    "",
    "If the page does not open, read dirt_map_bridge.log beside this file.",
    "The bundled docs/runtime folder is the host and is not game replacement data.",
    "",
  ].join("\r\n"),
);

console.log(`Staged all-in-one mod at ${stage}`);
