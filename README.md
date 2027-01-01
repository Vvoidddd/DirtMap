# DirtMap

[DirtMap website](https://vvoidddd.github.io/DirtMap/) ·
[Latest launcher](https://github.com/Vvoidddd/DirtMap/releases/latest/download/DirtMap-Launcher.exe) ·
[All releases](https://github.com/Vvoidddd/DirtMap/releases)

![DirtMap showing the crew, mission areas, terrain, and planning tools](site/assets/map-preview.png)

DirtMap is a zoomable local browser map for Dirt Town. It follows the player,
controlled machine, mission areas, and changing ground while the game is
running. Crews can fit a mission rectangle, zoom into its corners, place
grading-stick pins, measure routes, and watch cut/fill changes without leaving
the site.

The Windows launcher is also the installer and updater. Starting Dirt Town
opens the local map automatically. DirtMap runs on your machine at
`127.0.0.1`, needs no account, and does not upload game data.

## Install

1. Download `DirtMap-Launcher.exe`.
2. Run the launcher and approve Windows administrator permission.
3. Let it find Dirt Town through Steam and choose **Install DirtMap**.
4. Start Dirt Town normally.

There is no ZIP to extract and no command to run. The launcher:

- installs verified Dirt Town Mod Loader 4.1.9 beside `dirttown.exe`;
- installs the bridge, browser map, local host, and portable runtime;
- keeps an updater/remover under `DirtMapInstall`;
- backs up an existing `version.dll` before replacing it;
- refuses to change files while Dirt Town is running.

Future map releases update in user space at game startup and become active on
the next launch. The launcher also includes the project story and credits under
**About DirtMap**.

On launch the bridge:

1. starts the local host on `127.0.0.1:8787`;
2. opens the browser once;
3. shows **Waiting for a Dirt Town map** while the title menu is active;
4. subscribes to the loader's supported `tick` event;
5. sends the local player and controlled machine through `PlayerPos`,
   `Controlled`, and `MachineName`;
6. stops the live session and returns the page to waiting when ticks stop;
7. exits the host when the Dirt Town process exits.

### Automatic updates

The DLL loaded directly by Mod Loader is a stable bootstrap. At each game
start it loads the currently selected bridge and runtime from
`%LOCALAPPDATA%\DirtMap`. It then checks the latest GitHub release in the
background.

When a newer release exists, it verifies and extracts the installer's appended
runtime payload into a versioned user-space folder and switches `current.txt`.
The new version starts on the next Dirt Town launch. This requires no
administrator prompt and never attempts to replace a DLL Windows has already
loaded.

The bridge uses Plugin SDK API v5 and does not patch game code. It remains
inactive when the loader API is absent. On the supported Dirt Town build it
reads the loaded site's terrain cells directly, including pending edits and the
game's real grid dimensions, cell size, and origin.

### Native capture status

Player position and the currently controlled machine are implemented through
the supported SDK. The bridge samples the loaded site's terrain cells into a
256 by 256 surface grid and streams it to the browser. The browser uses Dirt
Town's material IDs, adds hill shading and contour bands, and compares later
samples with the session baseline to mark cut and fill cells.

The sampler uses the site's actual grid dimensions and cell size, so it is not
limited to the stock 1024 metre layout. It accepts the stock 4096 by 4096
terrain grid and samples smaller or larger modded grids across their real
extent. It reads base cells plus pending edit overrides, so moved dirt is
visible as soon as the next sampling pass reaches that cell. Uploads are split
into bounded chunks so slower frames do not cause the host to reject a large
terrain update.

Mission areas are read from the game's job-task and state records for Dirt
Town `d92831bb5c11`. The map draws each area at its exact width and length and
keeps labels attached to the rotated footprint. Selecting an area marks the
four exact corners for closer grading-stick placement. Mission areas have a
visibility toggle and a Fit button that centers and zooms the rectangle so its
corners can be inspected.

Capturing every machine, every grading-stick record, and the full material
ledger still needs additional supported loader hooks. Those fields remain
accepted by the server and visible in demo mode, but are not claimed as
complete native capture yet.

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
npm run package:exe
```

The output is the single file `release/DirtMap-Launcher.exe`.

The older script/zip builders remain available for development:

```powershell
npm run package:release
npm run package:mod
```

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
