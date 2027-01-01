import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const ROOT = resolve(fileURLToPath(new URL("../dist", import.meta.url)));
const OPEN_BROWSER = process.argv.includes("--open");
const PARENT_PID_INDEX = process.argv.indexOf("--parent-pid");
const PARENT_PID =
  PARENT_PID_INDEX >= 0 ? Number(process.argv[PARENT_PID_INDEX + 1]) : 0;
const MAX_BODY_BYTES = 2_000_000;
const MAX_PLAYERS = 64;
const MAX_MACHINES = 128;
const MAX_STICKS = 64;
const MAX_JOBS = 128;
const MAX_TERRAIN_CHANGES = 50_000;
const MAX_TERRAIN_UPDATES_PER_REQUEST = 5_000;
const MAX_TERRAIN_SAMPLES = 70_000;
const MAX_TERRAIN_SAMPLES_PER_REQUEST = 5_000;
const MAX_COORDINATE = 1_000_000;
const COLORS = [
  "#f2a93b",
  "#e26d4f",
  "#9ab779",
  "#91b5c4",
  "#d696b7",
  "#d6c36f",
  "#a9a0df",
  "#8fc7b1",
];
const MIME = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

/** @type {Map<string, any>} */
const players = new Map();
/** @type {Map<string, any>} */
const machines = new Map();
/** @type {Map<string, any>} */
const gradingSticks = new Map();
/** @type {Map<string, any>} */
const jobs = new Map();
/** @type {Map<string, any>} */
const terrainChanges = new Map();
const terrainSamples = new Map();
let session = null;
let lastTelemetryAt = 0;
let terrainMeta = {
  originX: 0,
  originZ: 0,
  cellSize: 1,
  width: 0,
  height: 0,
  revision: 0,
  ledger: {},
};
const subscribers = new Set();

function openMap() {
  const shownHost = HOST === "0.0.0.0" ? "localhost" : HOST;
  const url = `http://${shownHost}:${PORT}/?launch=game`;
  if (process.platform === "win32") {
    const command = `start "" "${url}"`;
    const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    // A fullscreen game often leaves the newly opened browser behind the
    // game. Ask Windows Shell to focus its visible Dirt Map tab after startup.
    const focus = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "$shell = New-Object -ComObject WScript.Shell; $deadline = (Get-Date).AddSeconds(12); do { $window = Get-Process | Where-Object { $_.MainWindowTitle -like 'Dirt Map*' } | Sort-Object StartTime -Descending | Select-Object -First 1; if ($window -and $shell.AppActivate($window.Id)) { Write-Output \"Focused browser PID $($window.Id)\"; exit 0 }; Start-Sleep -Milliseconds 300 } while ((Get-Date) -lt $deadline); Write-Output 'Dirt Map window was not ready to focus'; exit 1",
      ],
      {
        detached: false,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    focus.on("close", (code) => {
      if (code === 0) console.log("Dirt Map browser window focused.");
    });
    console.log("Default browser launch dispatched and focus requested.");
  } else {
    const command = process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(command, [url], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    console.log("Default browser launch dispatched.");
  }
}

function json(response, status, body) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function cors(response) {
  response.setHeader("access-control-allow-origin", "*");
  response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type");
}

function snapshot() {
  return {
    type: "snapshot",
    players: [...players.values()].sort((a, b) => {
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
      return a.name.localeCompare(b.name);
    }),
    telemetry: {
      session,
      machines: [...machines.values()].sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
      gradingSticks: [...gradingSticks.values()].sort((a, b) =>
        a.label.localeCompare(b.label),
      ),
      jobs: [...jobs.values()].sort((a, b) => a.sheet - b.sheet),
      terrain: {
        ...terrainMeta,
        changes: [...terrainChanges.values()],
        samples: [...terrainSamples.values()],
      },
    },
  };
}

function broadcast() {
  const message = `event: message\ndata: ${JSON.stringify(snapshot())}\n\n`;
  for (const response of subscribers) response.write(message);
}

function cleanPlayer(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id =
    typeof value.id === "string" ? value.id.trim().slice(0, 64) : "";
  if (!id || typeof value.x !== "number" || typeof value.z !== "number") {
    return null;
  }
  if (
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.z) ||
    Math.abs(value.x) > MAX_COORDINATE ||
    Math.abs(value.z) > MAX_COORDINATE
  ) {
    return null;
  }

  const existing = players.get(id);
  const color =
    typeof value.color === "string" && /^#[\da-f]{6}$/i.test(value.color)
      ? value.color
      : existing?.color || COLORS[index % COLORS.length];
  const heading =
    typeof value.heading === "number" && Number.isFinite(value.heading)
      ? ((value.heading % 360) + 360) % 360
      : 0;

  return {
    id,
    name:
      typeof value.name === "string"
        ? value.name.trim().slice(0, 40) || id
        : id,
    x: value.x,
    z: value.z,
    heading,
    color,
    isSelf: value.isSelf === true,
    updatedAt: Date.now(),
  };
}

function cleanId(value) {
  return typeof value === "string" ? value.trim().slice(0, 80) : "";
}

function cleanText(value, fallback, max = 80) {
  return typeof value === "string"
    ? value.trim().slice(0, max) || fallback
    : fallback;
}

function finiteNumber(value, fallback = 0, min = -MAX_COORDINATE, max = MAX_COORDINATE) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function cleanHeading(value) {
  return ((finiteNumber(value) % 360) + 360) % 360;
}

function cleanSession(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = cleanId(value.id);
  if (!id) return null;
  return {
    id,
    mapName: cleanText(value.mapName, "Dirt Town site", 100),
    gameBuild:
      typeof value.gameBuild === "number" && Number.isFinite(value.gameBuild)
        ? Math.max(0, Math.trunc(value.gameBuild))
        : 0,
    modVersion: cleanText(value.modVersion, "unknown", 30),
    capturedAt: Date.now(),
  };
}

function cleanMachine(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = cleanId(value.id);
  if (!id || typeof value.x !== "number" || typeof value.z !== "number") {
    return null;
  }
  if (
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.z) ||
    Math.abs(value.x) > MAX_COORDINATE ||
    Math.abs(value.z) > MAX_COORDINATE
  ) {
    return null;
  }
  return {
    id,
    name: cleanText(value.name, `Machine ${index + 1}`, 60),
    kind: cleanText(value.kind, "machine", 40),
    color:
      typeof value.color === "string" && /^#[\da-f]{6}$/i.test(value.color)
        ? value.color
        : COLORS[(index + 3) % COLORS.length],
    x: value.x,
    z: value.z,
    heading: cleanHeading(value.heading),
    speed: finiteNumber(value.speed, 0, -200, 200),
    driverId: cleanId(value.driverId) || undefined,
    updatedAt: Date.now(),
  };
}

function cleanStick(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = cleanId(value.id);
  if (!id || typeof value.x !== "number" || typeof value.z !== "number") {
    return null;
  }
  if (
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.z) ||
    Math.abs(value.x) > MAX_COORDINATE ||
    Math.abs(value.z) > MAX_COORDINATE
  ) {
    return null;
  }
  return {
    id,
    label: cleanText(value.label, `Stick ${index + 1}`, 40),
    x: value.x,
    z: value.z,
    heading: cleanHeading(value.heading),
    gradeOffset: finiteNumber(value.gradeOffset, 0, -10, 10),
    updatedAt: Date.now(),
  };
}

function cleanTerrainChange(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id =
    cleanId(value.id) ||
    (typeof value.cx === "number" &&
    typeof value.cz === "number" &&
    Number.isInteger(value.cx) &&
    Number.isInteger(value.cz)
      ? `${value.cx}:${value.cz}`
      : "");
  if (!id || typeof value.x !== "number" || typeof value.z !== "number") {
    return null;
  }
  if (
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.z) ||
    Math.abs(value.x) > MAX_COORDINATE ||
    Math.abs(value.z) > MAX_COORDINATE
  ) {
    return null;
  }
  return {
    id,
    x: value.x,
    z: value.z,
    material: cleanText(value.material, "unknown", 40),
    cutM3: finiteNumber(value.cutM3, 0, 0, 100_000),
    fillM3: finiteNumber(value.fillM3, 0, 0, 100_000),
    deltaHeight: finiteNumber(value.deltaHeight, 0, -100, 100),
    updatedAt: Date.now(),
  };
}

function cleanTerrainSample(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = cleanId(value.id);
  if (
    !id ||
    typeof value.x !== "number" ||
    typeof value.z !== "number" ||
    typeof value.height !== "number" ||
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.z) ||
    !Number.isFinite(value.height)
  ) {
    return null;
  }
  return {
    id,
    x: Math.min(MAX_COORDINATE, Math.max(-MAX_COORDINATE, value.x)),
    z: Math.min(MAX_COORDINATE, Math.max(-MAX_COORDINATE, value.z)),
    height: Math.min(10_000, Math.max(-10_000, value.height)),
    material: cleanText(value.material, "unknown", 40),
  };
}

function cleanLedger(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  for (const [name, volume] of Object.entries(value).slice(0, 32)) {
    if (
      /^[a-z0-9_ -]{1,40}$/i.test(name) &&
      typeof volume === "number" &&
      Number.isFinite(volume)
    ) {
      result[name] = Math.min(100_000_000, Math.max(0, volume));
    }
  }
  return result;
}

function cleanJob(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = cleanId(value.id) || `job-${index}`;
  const required = ["x", "z", "width", "length"];
  if (required.some((key) => typeof value[key] !== "number" || !Number.isFinite(value[key]))) {
    return null;
  }
  return {
    id,
    name: cleanText(value.name, `Job ${index + 1}`, 120),
    sheet: Math.max(1, Math.trunc(finiteNumber(value.sheet, index + 1, 1, MAX_JOBS))),
    material: cleanText(value.material, "", 40),
    x: value.x,
    z: value.z,
    width: finiteNumber(value.width, 0, 0.1, 10_000),
    length: finiteNumber(value.length, 0, 0.1, 10_000),
    yaw: cleanHeading(value.yaw),
    done: value.done === true,
    progress: finiteNumber(value.progress, 0, 0, 1),
    updatedAt: Date.now(),
  };
}

function resetTelemetry(nextSession) {
  players.clear();
  machines.clear();
  gradingSticks.clear();
  jobs.clear();
  terrainChanges.clear();
  terrainSamples.clear();
  terrainMeta = {
    originX: 0,
    originZ: 0,
    cellSize: 1,
    width: 0,
    height: 0,
    revision: 0,
    ledger: {},
  };
  session = nextSession;
  lastTelemetryAt = nextSession ? Date.now() : 0;
}

function readJson(request) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body is too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Request body must be valid JSON."));
      }
    });
    request.on("error", reject);
  });
}

function serveStatic(request, response, pathname) {
  if (!existsSync(ROOT)) {
    json(response, 503, {
      error: "The map is not built yet. Run npm run build, then restart the server.",
    });
    return;
  }

  const requested = pathname === "/" ? "/index.html" : pathname;
  let filePath = resolve(ROOT, `.${decodeURIComponent(requested)}`);
  const rootPrefix = ROOT.endsWith(sep) ? ROOT : `${ROOT}${sep}`;
  if (filePath !== ROOT && !filePath.startsWith(rootPrefix)) {
    json(response, 403, { error: "Forbidden" });
    return;
  }

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    filePath = resolve(ROOT, "index.html");
  }
  if (!existsSync(filePath)) {
    json(response, 404, { error: "Not found" });
    return;
  }

  response.writeHead(200, {
    "content-type": MIME[extname(filePath)] || "application/octet-stream",
    "cache-control": filePath.endsWith("index.html")
      ? "no-cache"
      : "public, max-age=31536000, immutable",
  });
  createReadStream(filePath).pipe(response);
}

const server = createServer(async (request, response) => {
  cors(response);
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  const url = new URL(request.url || "/", `http://${request.headers.host}`);
  if (url.pathname === "/api/health") {
    json(response, 200, {
      ok: true,
      players: players.size,
      subscribers: subscribers.size,
    });
    return;
  }

  if (url.pathname === "/api/positions" && request.method === "GET") {
    json(response, 200, { players: snapshot().players });
    return;
  }

  if (url.pathname === "/api/positions" && request.method === "POST") {
    try {
      const body = await readJson(request);
      const incoming = Array.isArray(body)
        ? body
        : Array.isArray(body?.players)
          ? body.players
          : [body];
      if (incoming.length === 0 || incoming.length > MAX_PLAYERS) {
        json(response, 400, {
          error: `Send between 1 and ${MAX_PLAYERS} players.`,
        });
        return;
      }

      const cleaned = incoming
        .map((player, index) => cleanPlayer(player, index))
        .filter(Boolean);
      if (cleaned.length !== incoming.length) {
        json(response, 400, {
          error:
            "Each player needs an id and finite x and z coordinates. Coordinates can be at most 1,000,000.",
        });
        return;
      }
      for (const player of cleaned) players.set(player.id, player);
      while (players.size > MAX_PLAYERS) {
        players.delete(players.keys().next().value);
      }
      broadcast();
      json(response, 202, {
        accepted: cleaned.length,
        players: snapshot().players,
      });
    } catch (error) {
      json(response, 400, {
        error: error instanceof Error ? error.message : "Invalid request.",
      });
    }
    return;
  }

  if (url.pathname === "/api/state" && request.method === "GET") {
    json(response, 200, snapshot());
    return;
  }

  if (url.pathname === "/api/telemetry" && request.method === "POST") {
    try {
      const body = await readJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        json(response, 400, {
          error: "Telemetry must be a JSON object.",
        });
        return;
      }

      let nextSession = null;
      if (body.session !== undefined) {
        if (body.session === null) {
          resetTelemetry(null);
        } else {
        nextSession = cleanSession(body.session);
        if (!nextSession) {
          json(response, 400, {
            error: "session.id is required when a session is sent.",
          });
          return;
        }
        if (!session || session.id !== nextSession.id) {
          resetTelemetry(nextSession);
        } else {
          session = { ...session, ...nextSession, capturedAt: Date.now() };
        }
        }
      }

      const collections = [
        ["players", players, cleanPlayer, MAX_PLAYERS],
        ["machines", machines, cleanMachine, MAX_MACHINES],
        ["gradingSticks", gradingSticks, cleanStick, MAX_STICKS],
        ["jobs", jobs, cleanJob, MAX_JOBS],
      ];
      for (const [key, target, cleaner, limit] of collections) {
        if (body[key] === undefined) continue;
        if (!Array.isArray(body[key]) || body[key].length > limit) {
          json(response, 400, {
            error: `${key} must be an array with at most ${limit} records.`,
          });
          return;
        }
        const cleaned = body[key]
          .map((item, index) => cleaner(item, index))
          .filter(Boolean);
        if (cleaned.length !== body[key].length) {
          json(response, 400, {
            error: `One or more ${key} records are invalid.`,
          });
          return;
        }
        if (key === "jobs") target.clear();
        for (const item of cleaned) target.set(item.id, item);
        while (target.size > limit) target.delete(target.keys().next().value);
      }

      if (body.terrain !== undefined) {
        if (
          !body.terrain ||
          typeof body.terrain !== "object" ||
          Array.isArray(body.terrain)
        ) {
          json(response, 400, { error: "terrain must be an object." });
          return;
        }
        const terrain = body.terrain;
        terrainMeta.originX = finiteNumber(terrain.originX, terrainMeta.originX, -100_000, 100_000);
        terrainMeta.originZ = finiteNumber(terrain.originZ, terrainMeta.originZ, -100_000, 100_000);
        terrainMeta.cellSize = finiteNumber(terrain.cellSize, terrainMeta.cellSize, 0.05, 50);
        terrainMeta.width = Math.trunc(finiteNumber(terrain.width, terrainMeta.width, 0, 4096));
        terrainMeta.height = Math.trunc(finiteNumber(terrain.height, terrainMeta.height, 0, 4096));
        terrainMeta.revision = Math.trunc(
          finiteNumber(terrain.revision, terrainMeta.revision, 0, Number.MAX_SAFE_INTEGER),
        );
        if (terrain.ledger !== undefined) {
          terrainMeta.ledger = {
            ...terrainMeta.ledger,
            ...cleanLedger(terrain.ledger),
          };
        }
        if (terrain.changes !== undefined) {
          if (
            !Array.isArray(terrain.changes) ||
            terrain.changes.length > MAX_TERRAIN_UPDATES_PER_REQUEST
          ) {
            json(response, 400, {
              error: `terrain.changes must contain at most ${MAX_TERRAIN_UPDATES_PER_REQUEST} cells per request.`,
            });
            return;
          }
          const cleaned = terrain.changes
            .map((item, index) => cleanTerrainChange(item, index))
            .filter(Boolean);
          if (cleaned.length !== terrain.changes.length) {
            json(response, 400, {
              error: "One or more terrain.changes records are invalid.",
            });
            return;
          }
          for (const change of cleaned) terrainChanges.set(change.id, change);
          while (terrainChanges.size > MAX_TERRAIN_CHANGES) {
            terrainChanges.delete(terrainChanges.keys().next().value);
          }
        }
        if (terrain.samples !== undefined) {
          if (
            !Array.isArray(terrain.samples) ||
            terrain.samples.length > MAX_TERRAIN_SAMPLES_PER_REQUEST
          ) {
            json(response, 400, {
              error: `terrain.samples must contain at most ${MAX_TERRAIN_SAMPLES_PER_REQUEST} points per request.`,
            });
            return;
          }
          const cleaned = terrain.samples.map(cleanTerrainSample);
          if (cleaned.some((sample) => sample === null)) {
            json(response, 400, {
              error: "One or more terrain.samples records are invalid.",
            });
            return;
          }
          for (const sample of cleaned) terrainSamples.set(sample.id, sample);
          while (terrainSamples.size > MAX_TERRAIN_SAMPLES) {
            terrainSamples.delete(terrainSamples.keys().next().value);
          }
        }
      }

      if (session) lastTelemetryAt = Date.now();
      broadcast();
      json(response, 202, {
        accepted: true,
        session: session?.id ?? null,
        counts: {
          players: players.size,
          machines: machines.size,
          gradingSticks: gradingSticks.size,
          jobs: jobs.size,
          terrainChanges: terrainChanges.size,
          terrainSamples: terrainSamples.size,
        },
      });
    } catch (error) {
      json(response, 400, {
        error: error instanceof Error ? error.message : "Invalid telemetry.",
      });
    }
    return;
  }

  if (url.pathname === "/api/events" && request.method === "GET") {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    response.write(
      `data: ${JSON.stringify(snapshot())}\n\n`,
    );
    subscribers.add(response);
    const heartbeat = setInterval(() => response.write(": keep-alive\n\n"), 20_000);
    request.on("close", () => {
      clearInterval(heartbeat);
      subscribers.delete(response);
    });
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    json(response, 404, { error: "API route not found." });
    return;
  }

  serveStatic(request, response, url.pathname);
});

server.listen(PORT, HOST, () => {
  const shownHost = HOST === "0.0.0.0" ? "localhost" : HOST;
  console.log(`Dirt Map is running at http://${shownHost}:${PORT}`);
  if (OPEN_BROWSER) openMap();
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    if (OPEN_BROWSER) openMap();
    console.log(`Dirt Map is already running on port ${PORT}; opened the existing map.`);
    setTimeout(() => process.exit(0), 500);
    return;
  }
  console.error(error);
  process.exit(1);
});

const sessionExpiry = setInterval(() => {
  if (session && Date.now() - lastTelemetryAt > 2_500) {
    resetTelemetry(null);
    broadcast();
  }
}, 500);
sessionExpiry.unref();

if (Number.isInteger(PARENT_PID) && PARENT_PID > 0) {
  let misses = 0;
  const timer = setInterval(() => {
    try {
      process.kill(PARENT_PID, 0);
      misses = 0;
    } catch {
      misses += 1;
      if (misses >= 2) {
        clearInterval(timer);
        server.close();
        process.exit(0);
      }
    }
  }, 1_000);
  timer.unref();
}
