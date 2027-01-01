# Dirt Map

Dirt Map is a local browser map for Dirt Town crews. It can show player and
machine positions, grading-stick offsets, changed terrain cells, cut/fill
volumes, and planning pins. The browser opens automatically from the bundled
loader mod, waits while Dirt Town is on the title screen, switches to the map
when a site starts, and returns to the waiting screen when the site unloads.

## GitHub release

This project is distributed from GitHub, not Steam Workshop. The main download
is `DirtMap-Setup.zip`. Its installer:

- finds Dirt Town in the Steam library folders;
- verifies and installs Dirt Town Mod Loader 4.1.9 beside `dirttown.exe`;
- copies the self-contained Dirt Map mod into the game's `mods` folder;
- installs an uninstaller and records the previous `version.dll`, if any;
- refuses to change files while Dirt Town is running.

The player launches Dirt Town normally. They never start a server script or
open a development URL. The loader starts the bridge, and only then does the
bridge start its hidden local host and open the map page in the default
browser.

The self-install release contains:

- a 64-bit bridge DLL;
- the browser application;
- the local HTTP/SSE host;
- a portable Node runtime.

`dirt-map-live-loader.zip` remains a developer/manual-loader alternative for
people who already maintain their own Mod Loader installation.

On launch the bridge:

1. starts the local host on `127.0.0.1:8787`;
2. opens the browser once;
3. shows **Waiting for a Dirt Town map** while the title menu is active;
4. subscribes to the loader's supported `tick` event;
5. sends the local player and controlled machine through `PlayerPos`,
   `Controlled`, and `MachineName`;
6. stops the live session and returns the page to waiting when ticks stop;
7. exits the host when the Dirt Town process exits.

The bridge uses Plugin SDK API v5 and does not patch game code or read private
game structures. It will remain inactive when the loader API is absent.

### Native capture status

Player position and the currently controlled machine are implemented through
the supported SDK. The bridge also samples the game's own ground-height and
material queries into a 128 by 128 surface grid and streams it to the browser.
The browser colors each material, adds hill shading and contour bands, and
compares later samples with the session baseline to mark cut and fill cells.

The terrain sampler activates while the player is controlling a machine that
carries the game's ground queries. It stands down with a log message if the
executable signatures do not match rather than calling an unknown address.

Capturing every machine, grading-stick record, and the full material ledger
still needs additional supported loader hooks. Those fields remain accepted by
the server and visible in demo mode, but are not claimed as complete native
capture yet.

## Local development

Requirements: Node 24+ and Rust stable.

```powershell
npm install
npm run dev
```

Open `http://localhost:5173` in a normal browser. With no host connected, the
page uses the animated demo feed. The production server listens on port 8787.

Run checks:

```powershell
npm run typecheck
npm run lint
npm test
npm run build
cargo build --release --manifest-path native/dirt_map_bridge/Cargo.toml
```

Build the self-installing GitHub release:

```powershell
npm run package:release
```

The output is `release/DirtMap-Setup.zip`.

Build the manual loader-only ZIP:

```powershell
npm run package:mod
```

The output is `release/dirt-map-live-loader.zip`.

## Telemetry host

The host exposes:

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Server status and subscriber count |
| `GET /api/state` | Current full snapshot |
| `GET /api/events` | Server-sent snapshot events |
| `GET/POST /api/positions` | Compatibility endpoint for crew-only senders |
| `POST /api/telemetry` | Full session, crew, machine, grading, and terrain packet |

`POST /api/telemetry` accepts up to 64 players, 128 machines, 64 grading sticks,
and 5,000 terrain updates per request. See [docs/TELEMETRY.md](docs/TELEMETRY.md)
for the packet shape.

The host binds to localhost by default and has no authentication. Do not expose
it to an untrusted network. Setting `HOST=0.0.0.0` is intended only for a
trusted LAN.

## Map tools

- Pan and pointer-centered wheel zoom, with fit, zoom, and center-on-me controls
- Clickable crew markers with distance and compass bearing from your player
- Vehicle markers and controlled-machine label
- Grading-stick markers with visual tolerance bands
- Cut/fill terrain-cell overlay and volume totals
- Draggable stockpile, work, access, hazard, and note pins
- Two-point distance and bearing measurement
- Optional site-plan image and configurable site dimensions/grid
- Local autosave plus JSON project import/export
- Responsive stacked layout for smaller screens

Project data remains in browser local storage. No analytics or external
telemetry are used.

## Public references

The loader integration follows the public
[Dirt Town Mod Loader Plugin SDK](https://github.com/veilednet/dirttownmodloader).
Release builds download loader v4.1.9 from that repository and verify its
published SHA-256 before packaging.
Earlier reverse-engineering notes used as research came from the MIT-licensed
[Dirt Town Launcher](https://github.com/Componentopierce/dirttown-launcher);
none of that code is bundled into this project.
