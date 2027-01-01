import {
  Check,
  CircleHelp,
  Copy,
  Download,
  Eye,
  EyeOff,
  ImagePlus,
  LocateFixed,
  MapPinPlus,
  MousePointer2,
  Navigation,
  Ruler,
  Trash2,
  Upload,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { MapCanvas } from "./components/MapCanvas";
import { usePositionFeed } from "./hooks/usePositionFeed";
import {
  bearing,
  clamp,
  compassDirection,
  distance,
  formatDistance,
  MAX_SITE_SIZE,
  MIN_SITE_SIZE,
} from "./lib/geometry";
import {
  createDefaultProject,
  createId,
  loadSavedProject,
  parseProjectText,
  PIN_TYPES,
  saveProject,
  serializeProject,
} from "./lib/project";
import type {
  Camera,
  PinType,
  Player,
  Point,
  Project,
  SitePin,
  Tool,
} from "./types";

const PIN_COLOR = Object.fromEntries(
  PIN_TYPES.map((type) => [type.id, type.color]),
) as Record<PinType, string>;

const FEED_COMMAND = `curl.exe -X POST http://localhost:8787/api/telemetry ^
  -H "Content-Type: application/json" ^
  -d "{\\"session\\":{\\"id\\":\\"site-1\\",\\"mapName\\":\\"North quarry\\",\\"gameBuild\\":27535554},\\"players\\":[{\\"id\\":\\"p1\\",\\"name\\":\\"Jules\\",\\"x\\":142.5,\\"z\\":88.2,\\"isSelf\\":true}],\\"machines\\":[{\\"id\\":\\"m1\\",\\"name\\":\\"D8\\",\\"kind\\":\\"dozer\\",\\"x\\":135,\\"z\\":92,\\"speed\\":1.8}],\\"gradingSticks\\":[{\\"id\\":\\"s1\\",\\"label\\":\\"North\\",\\"x\\":152,\\"z\\":76,\\"gradeOffset\\":0.03}],\\"terrain\\":{\\"cellSize\\":10,\\"changes\\":[{\\"id\\":\\"12:9\\",\\"x\\":125,\\"z\\":95,\\"material\\":\\"dirt\\",\\"cutM3\\":2.7,\\"fillM3\\":0}]}}"`;

type Toast = {
  id: number;
  message: string;
  tone?: "error" | "success";
};

type NumberSettingProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  onCommit: (value: number) => void;
};

function NumberSetting({
  label,
  value,
  min,
  max,
  step = 1,
  suffix,
  onCommit,
}: NumberSettingProps) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => setDraft(String(value)), [value]);

  function commit() {
    const parsed = Number(draft);
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const next = clamp(parsed, min, max);
    setDraft(String(next));
    onCommit(next);
  }

  return (
    <label className="number-setting">
      <span>{label}</span>
      <span className="input-with-suffix">
        <input
          type="number"
          value={draft}
          min={min}
          max={max}
          step={step}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        {suffix && <small>{suffix}</small>}
      </span>
    </label>
  );
}

export default function App() {
  const launchedFromGame =
    new URLSearchParams(window.location.search).get("launch") === "game";
  const [project, setProject] = useState<Project>(loadSavedProject);
  const { players, status, telemetry } = usePositionFeed();
  const [manualSelf, setManualSelf] = useState<Player | null>(null);
  const [camera, setCamera] = useState<Camera>({ x: 128, z: 96, zoom: 3 });
  const [tool, setTool] = useState<Tool>("select");
  const [activePinType, setActivePinType] = useState<PinType>("stockpile");
  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [showJobAreas, setShowJobAreas] = useState(true);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [focusJob, setFocusJob] = useState<{ id: string; nonce: number } | null>(
    null,
  );
  const [measurePoints, setMeasurePoints] = useState<Point[]>([]);
  const [cursor, setCursor] = useState<Point | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saveLabel, setSaveLabel] = useState("Saved locally");
  const importInputRef = useRef<HTMLInputElement>(null);
  const backgroundInputRef = useRef<HTMLInputElement>(null);
  const appliedSessionRef = useRef<string | null>(null);

  const feedSelf = players.find((player) => player.isSelf);
  const selfPlayer = useMemo<Player | undefined>(() => {
    if (manualSelf) return manualSelf;
    if (feedSelf) return feedSelf;
    return players[0];
  }, [feedSelf, manualSelf, players]);

  useEffect(() => {
    if (status === "live" && feedSelf) setManualSelf(null);
  }, [feedSelf, status]);

  useEffect(() => {
    const activeSession = telemetry.session;
    if (
      status !== "live" ||
      !activeSession ||
      appliedSessionRef.current === activeSession.id
    ) {
      return;
    }
    appliedSessionRef.current = activeSession.id;
    const terrain = telemetry.terrain;
    const width = terrain.width * terrain.cellSize;
    const height = terrain.height * terrain.cellSize;
    setProject((current) => ({
      ...current,
      site: {
        ...current.site,
        name: activeSession.mapName || current.site.name,
        width:
          width >= MIN_SITE_SIZE && width <= MAX_SITE_SIZE
            ? width
            : current.site.width,
        height:
          height >= MIN_SITE_SIZE && height <= MAX_SITE_SIZE
            ? height
            : current.site.height,
      },
      pins: current.pins.filter(
        (pin) => !["pin-start", "pin-staging", "pin-job"].includes(pin.id),
      ),
      updatedAt: Date.now(),
    }));
  }, [status, telemetry.session, telemetry.terrain]);

  useEffect(() => {
    if (status !== "live" || telemetry.session) return;
    appliedSessionRef.current = null;
  }, [status, telemetry.session]);

  const displayPlayers = useMemo(() => {
    if (!selfPlayer || players.some((player) => player.id === selfPlayer.id)) {
      return players;
    }
    return [selfPlayer, ...players];
  }, [players, selfPlayer]);

  const otherPlayers = useMemo(() => {
    if (!selfPlayer) return displayPlayers;
    return displayPlayers
      .filter((player) => player.id !== selfPlayer.id)
      .sort(
        (left, right) =>
          distance(selfPlayer, left) - distance(selfPlayer, right),
      );
  }, [displayPlayers, selfPlayer]);

  const selectedPlayer = displayPlayers.find(
    (player) => player.id === selectedPlayerId,
  );
  const selectedPin = project.pins.find((pin) => pin.id === selectedPinId);
  const measurement =
    measurePoints.length === 2
      ? {
          meters: distance(measurePoints[0], measurePoints[1]),
          degrees: bearing(measurePoints[0], measurePoints[1]),
        }
      : null;
  const terrainCut = telemetry.terrain.changes.reduce(
    (total, change) => total + change.cutM3,
    0,
  );
  const terrainFill = telemetry.terrain.changes.reduce(
    (total, change) => total + change.fillM3,
    0,
  );
  const terrainMaterials = useMemo(() => {
    const counts = new Map<string, number>();
    telemetry.terrain.samples.forEach((sample) => {
      const material =
        sample.material.toLowerCase() === "unknown"
          ? "elevation"
          : sample.material;
      counts.set(material, (counts.get(material) ?? 0) + 1);
    });
    return [...counts.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 4);
  }, [telemetry.terrain.samples]);

  useEffect(() => {
    setSaveLabel("Saving...");
    const timer = window.setTimeout(() => {
      saveProject(project);
      setSaveLabel("Saved locally");
    }, 250);
    return () => window.clearTimeout(timer);
  }, [project]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  function showToast(message: string, tone: Toast["tone"] = "success") {
    setToast({ id: Date.now(), message, tone });
  }

  function updateSite(patch: Partial<Project["site"]>) {
    setProject((current) => ({
      ...current,
      site: { ...current.site, ...patch },
      updatedAt: Date.now(),
    }));
  }

  function updatePin(id: string, patch: Partial<SitePin>) {
    setProject((current) => ({
      ...current,
      pins: current.pins.map((pin) =>
        pin.id === id ? { ...pin, ...patch } : pin,
      ),
      updatedAt: Date.now(),
    }));
  }

  function createPin(point: Point, type: PinType) {
    const id = createId("pin");
    const typeLabel = PIN_TYPES.find((candidate) => candidate.id === type)?.label;
    const pin: SitePin = {
      id,
      type,
      label: typeLabel ?? "New pin",
      note: "",
      ...point,
      createdAt: Date.now(),
    };
    setProject((current) => ({
      ...current,
      pins: [...current.pins, pin],
      updatedAt: Date.now(),
    }));
    setSelectedPinId(id);
    setSelectedPlayerId(null);
    setTool("select");
    showToast(`${pin.label} placed`);
  }

  function movePin(id: string, point: Point) {
    updatePin(id, point);
  }

  function deletePin(id: string) {
    setProject((current) => ({
      ...current,
      pins: current.pins.filter((pin) => pin.id !== id),
      updatedAt: Date.now(),
    }));
    if (selectedPinId === id) setSelectedPinId(null);
    showToast("Pin removed");
  }

  function addMeasurePoint(point: Point) {
    setMeasurePoints((current) => {
      if (current.length !== 1) return [point];
      return [current[0], point];
    });
  }

  function placeSelf(point: Point) {
    const player: Player = {
      id: "manual-self",
      name: "You",
      color: "#f2a93b",
      heading: 0,
      isSelf: true,
      updatedAt: Date.now(),
      ...point,
    };
    setManualSelf(player);
    setSelectedPlayerId(player.id);
    setSelectedPinId(null);
    setTool("select");
    showToast("Your position was placed");
  }

  function cancelTool() {
    setTool("select");
    if (tool === "measure") setMeasurePoints([]);
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (helpOpen) setHelpOpen(false);
        else cancelTool();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.toLowerCase() === "v") setTool("select");
      if (event.key.toLowerCase() === "p") {
        setTool("pin");
        setSelectedPinId(null);
        setSelectedPlayerId(null);
      }
      if (event.key.toLowerCase() === "m") setTool("measure");
      if (event.key.toLowerCase() === "c") setTool("self");
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  function exportProject() {
    const blob = new Blob([serializeProject(project)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const safeName =
      project.site.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "site-plan";
    anchor.href = url;
    anchor.download = `${safeName}.dirtmap.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    showToast("Project exported");
  }

  async function importProject(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 10_000_000) {
      showToast("That project file is larger than 10 MB.", "error");
      return;
    }
    try {
      const imported = parseProjectText(await file.text());
      setProject(imported);
      setSelectedPinId(null);
      setSelectedPlayerId(null);
      setMeasurePoints([]);
      setTool("select");
      showToast(`Opened ${imported.site.name}`);
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : "Could not open that project.",
        "error",
      );
    }
  }

  function startFreshProject() {
    setProject(createDefaultProject());
    setManualSelf(null);
    setSelectedPinId(null);
    setSelectedPlayerId(null);
    setMeasurePoints([]);
    setTool("select");
    showToast("Started a new site");
  }

  function openBackgroundPicker() {
    backgroundInputRef.current?.click();
  }

  function importBackground(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      showToast("Use a PNG, JPEG, or WebP image.", "error");
      return;
    }
    if (file.size > 5_000_000) {
      showToast("Keep the background image under 5 MB.", "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") return;
      updateSite({
        backgroundDataUrl: reader.result,
        backgroundName: file.name.slice(0, 120),
      });
      showToast("Site plan background added");
    };
    reader.onerror = () => showToast("That image could not be read.", "error");
    reader.readAsDataURL(file);
  }

  async function copyFeedCommand() {
    try {
      await navigator.clipboard.writeText(FEED_COMMAND);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      showToast("Clipboard access is blocked. Select and copy the command.", "error");
    }
  }

  function selectTool(nextTool: Tool) {
    setTool(nextTool);
    if (nextTool !== "measure") setMeasurePoints([]);
    if (nextTool !== "select") {
      setSelectedPinId(null);
      if (nextTool !== "self") setSelectedPlayerId(null);
    }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand" aria-label="Dirt Map">
          <span className="brand-mark" aria-hidden="true">
            DM
          </span>
          <span className="brand-copy">
            <strong>Dirt Map</strong>
            <small>Crew site planner</small>
          </span>
        </div>

        <label className="site-name-field">
          <span>Site</span>
          <input
            value={project.site.name}
            maxLength={60}
            aria-label="Site name"
            onChange={(event) => updateSite({ name: event.target.value })}
          />
        </label>

        <div className="topbar-spacer" />

        <div
          className={`feed-pill feed-${
            status === "live" && !telemetry.session
              ? "waiting"
              : launchedFromGame && status === "connecting"
                ? "waiting"
                : status
          }`}
          title={
            status === "live" && telemetry.session
              ? "The in-game bridge is sending live site data"
              : status === "live"
                ? "The bridge is ready and waiting for a map to finish loading"
              : "Showing sample players; no position feed is connected"
          }
        >
          {status === "live" ? (
            <Wifi size={15} aria-hidden="true" />
          ) : (
            <WifiOff size={15} aria-hidden="true" />
          )}
          <span>
            {status === "live" && telemetry.session
              ? "Live site"
              : status === "live"
                ? "Waiting for map"
                : launchedFromGame && status === "connecting"
                  ? "Waiting for map"
                : status === "connecting"
                  ? "Starting bridge"
                  : "Demo feed"}
          </span>
        </div>

        <span className="save-label">
          <Check size={14} aria-hidden="true" />
          {saveLabel}
        </span>

        <div className="top-actions">
          <button
            className="icon-action"
            type="button"
            onClick={() => setHelpOpen(true)}
            aria-label="How to connect live positions"
            title="Connect live positions"
          >
            <CircleHelp size={18} aria-hidden="true" />
          </button>
          <button
            className="text-action secondary-action"
            type="button"
            onClick={startFreshProject}
          >
            New
          </button>
          <button
            className="text-action secondary-action"
            type="button"
            onClick={() => importInputRef.current?.click()}
          >
            <Upload size={16} aria-hidden="true" />
            Import
          </button>
          <button className="text-action primary-action" type="button" onClick={exportProject}>
            <Download size={16} aria-hidden="true" />
            Export
          </button>
        </div>
        <input
          ref={importInputRef}
          className="visually-hidden"
          type="file"
          accept=".json,.dirtmap.json,application/json"
          onChange={importProject}
          tabIndex={-1}
        />
      </header>

      <main className="workspace">
        <section className="map-stage" aria-label="Interactive site map">
          <div className="tool-rail" role="toolbar" aria-label="Map tools">
            <button
              className={tool === "select" ? "active" : ""}
              type="button"
              onClick={() => selectTool("select")}
              aria-pressed={tool === "select"}
              title="Select and drag pins (V)"
            >
              <MousePointer2 size={18} aria-hidden="true" />
              <span>Select</span>
              <kbd>V</kbd>
            </button>
            <button
              className={tool === "pin" ? "active" : ""}
              type="button"
              onClick={() => selectTool("pin")}
              aria-pressed={tool === "pin"}
              title="Place a new map pin (P)"
            >
              <MapPinPlus size={18} aria-hidden="true" />
              <span>Pin</span>
              <kbd>P</kbd>
            </button>
            <button
              className={tool === "measure" ? "active" : ""}
              type="button"
              onClick={() => selectTool("measure")}
              aria-pressed={tool === "measure"}
              title="Measure between two points (M)"
            >
              <Ruler size={18} aria-hidden="true" />
              <span>Measure</span>
              <kbd>M</kbd>
            </button>
            <button
              className={tool === "self" ? "active" : ""}
              type="button"
              onClick={() => selectTool("self")}
              aria-pressed={tool === "self"}
              title="Place your position manually (C)"
            >
              <LocateFixed size={18} aria-hidden="true" />
              <span>Set me</span>
              <kbd>C</kbd>
            </button>
          </div>

          {tool === "pin" && (
            <div className="pin-palette" aria-label="Pin type">
              {PIN_TYPES.map((pinType) => (
                <button
                  key={pinType.id}
                  className={activePinType === pinType.id ? "active" : ""}
                  type="button"
                  onClick={() => setActivePinType(pinType.id)}
                  aria-pressed={activePinType === pinType.id}
                  title={pinType.label}
                >
                  <span style={{ background: pinType.color }} />
                  {pinType.label}
                </button>
              ))}
            </div>
          )}

          <MapCanvas
            site={project.site}
            players={displayPlayers}
            selfPlayer={selfPlayer}
            pins={project.pins}
            selectedPlayerId={selectedPlayerId}
            selectedPinId={selectedPinId}
            tool={tool}
            measurePoints={measurePoints}
            cursor={cursor}
            telemetry={telemetry}
            camera={camera}
            onCameraChange={setCamera}
            onSelectPlayer={(id) => {
              setSelectedPlayerId(id);
              if (id) setSelectedPinId(null);
            }}
            onSelectPin={(id) => {
              setSelectedPinId(id);
              if (id) setSelectedPlayerId(null);
            }}
            onCreatePin={createPin}
            onMovePin={movePin}
            onMeasurePoint={addMeasurePoint}
            onPlaceSelf={placeSelf}
            onCursorChange={setCursor}
            activePinType={activePinType}
            showJobs={showJobAreas}
            selectedJobId={selectedJobId}
            focusJob={focusJob}
          />

          {measurement && (
            <div className="measure-readout" role="status">
              <span>Measured line</span>
              <strong>{formatDistance(measurement.meters)}</strong>
              <small>
                {Math.round(measurement.degrees)}°{" "}
                {compassDirection(measurement.degrees)}
              </small>
              <button type="button" onClick={() => setMeasurePoints([])} aria-label="Clear measurement">
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          )}
          {(telemetry.terrain.changes.length > 0 ||
            terrainMaterials.length > 0) && (
            <div className="terrain-legend" aria-label="Terrain movement legend">
              {terrainMaterials.length > 0 ? (
                terrainMaterials.map(([material]) => (
                  <span key={material}>
                    <i
                      style={{
                        background:
                          {
                            asphalt: "#535856",
                            clay: "#b76e56",
                            concrete: "#c4c2b8",
                            dirt: "#b58c62",
                            duff: "#697645",
                            gravel: "#a5a69b",
                            grass: "#9cbc68",
                            ice: "#a8d2dc",
                            quartz: "#d9d4bf",
                            rock: "#817f7b",
                            sand: "#d9c28d",
                            snow: "#edf1eb",
                            stone: "#767873",
                            topsoil: "#866d46",
                            water: "#75b7dd",
                          }[material.toLowerCase()] ?? "#8e8b70",
                      }}
                    />
                    {material}
                  </span>
                ))
              ) : (
                <>
                  <span><i className="cut-swatch" />Cut</span>
                  <span><i className="fill-swatch" />Fill</span>
                </>
              )}
            </div>
          )}
          {(status === "live" && !telemetry.session) ||
          (launchedFromGame && status === "connecting") ? (
            <div className="waiting-screen" role="status" aria-live="polite">
              <div className="waiting-rig" aria-hidden="true">
                <span />
                <span />
                <span />
                <i>DM</i>
              </div>
              <span className="waiting-label">Bridge connected</span>
              <h1>Waiting for a Dirt Town map</h1>
              <p>
                Start or load a site. The map, crew, machines, grading sticks,
                and terrain changes will appear here automatically.
              </p>
              <div className="waiting-steps">
                <span><i className="complete" />Dirt Town started</span>
                <span><i className="active" />Waiting for site world</span>
                <span><i />Receiving live telemetry</span>
              </div>
            </div>
          ) : null}
        </section>

        <aside className="inspector" aria-label="Map details">
          <div className="inspector-scroll">
            <section className="panel-section crew-section">
              <div className="section-heading">
                <div>
                  <h2>Crew</h2>
                  <p>{status === "live" ? "Live from the site" : "Sample movement"}</p>
                </div>
                <span className="count-badge">{displayPlayers.length}</span>
              </div>

              {selfPlayer && (
                <div className="self-card">
                  <span
                    className="player-swatch self-swatch"
                    style={{ background: selfPlayer.color }}
                  />
                  <div>
                    <small>Your position</small>
                    <strong>
                      X {selfPlayer.x.toFixed(1)} / Z {selfPlayer.z.toFixed(1)}
                    </strong>
                  </div>
                  <button
                    type="button"
                    onClick={() => selectTool("self")}
                    aria-label="Place your position manually"
                    title="Place your position"
                  >
                    <LocateFixed size={17} aria-hidden="true" />
                  </button>
                </div>
              )}

              <div className="crew-list">
                {otherPlayers.map((player) => {
                  const meters = selfPlayer ? distance(selfPlayer, player) : null;
                  const degrees = selfPlayer ? bearing(selfPlayer, player) : null;
                  const active = selectedPlayerId === player.id;
                  return (
                    <button
                      key={player.id}
                      className={`crew-row ${active ? "active" : ""}`}
                      type="button"
                      onClick={() => {
                        setSelectedPlayerId(player.id);
                        setSelectedPinId(null);
                        if (tool !== "select") setTool("select");
                      }}
                      aria-pressed={active}
                    >
                      <span
                        className="player-swatch"
                        style={{ background: player.color }}
                      />
                      <span className="crew-identity">
                        <strong>{player.name}</strong>
                        <small>X {player.x.toFixed(1)} / Z {player.z.toFixed(1)}</small>
                      </span>
                      <span className="crew-distance">
                        <strong>{meters === null ? "—" : formatDistance(meters)}</strong>
                        <small>
                          {degrees === null
                            ? "No origin"
                            : `${Math.round(degrees)}° ${compassDirection(degrees)}`}
                        </small>
                      </span>
                    </button>
                  );
                })}
              </div>

              {selectedPlayer && selfPlayer && (
                <div className="crew-readout">
                  <div
                    className="bearing-dial"
                    style={{
                      transform: `rotate(${
                        selectedPlayer.id === selfPlayer.id
                          ? 0
                          : bearing(selfPlayer, selectedPlayer)
                      }deg)`,
                    }}
                    aria-hidden="true"
                  >
                    <Navigation size={24} fill="currentColor" />
                  </div>
                  <div>
                    <small>
                      {selectedPlayer.id === selfPlayer.id
                        ? "You are here"
                        : `${selectedPlayer.name} from you`}
                    </small>
                    <strong>
                      {selectedPlayer.id === selfPlayer.id
                        ? "Starting point"
                        : formatDistance(distance(selfPlayer, selectedPlayer))}
                    </strong>
                    {selectedPlayer.id !== selfPlayer.id && (
                      <span>
                        {Math.round(bearing(selfPlayer, selectedPlayer))}°{" "}
                        {compassDirection(bearing(selfPlayer, selectedPlayer))}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {status === "live" && otherPlayers.length === 0 && (
                <div className="empty-state">
                  <strong>Waiting for the crew</strong>
                  <p>
                    Send positions to <code>/api/positions</code>, or place your own spot
                    on the map.
                  </p>
                  <button type="button" onClick={() => setHelpOpen(true)}>
                    View the position feed
                  </button>
                </div>
              )}
            </section>

            <section className="panel-section jobs-section">
              <div className="section-heading">
                <div>
                  <h2>Mission areas</h2>
                  <p>Fit a work area, then zoom into its corners</p>
                </div>
                <button
                  className={`jobs-visibility ${showJobAreas ? "active" : ""}`}
                  type="button"
                  onClick={() => setShowJobAreas((visible) => !visible)}
                  aria-pressed={showJobAreas}
                  aria-label={showJobAreas ? "Hide mission areas" : "Show mission areas"}
                  title={showJobAreas ? "Hide mission areas" : "Show mission areas"}
                >
                  {showJobAreas ? (
                    <Eye size={17} aria-hidden="true" />
                  ) : (
                    <EyeOff size={17} aria-hidden="true" />
                  )}
                  <span>{showJobAreas ? "Showing" : "Hidden"}</span>
                </button>
              </div>

              {telemetry.jobs.length === 0 ? (
                <div className="empty-state compact">
                  <strong>No mission records yet</strong>
                  <p>
                    Job areas will appear when the game supplies its active site
                    mission list.
                  </p>
                </div>
              ) : (
                <div className="job-list">
                  {telemetry.jobs.map((job) => {
                    const active = selectedJobId === job.id;
                    return (
                      <button
                        key={job.id}
                        type="button"
                        className={`${active ? "active" : ""} ${
                          job.done ? "done" : ""
                        }`}
                        onClick={() => {
                          setSelectedJobId(job.id);
                          setShowJobAreas(true);
                          setTool("select");
                          setFocusJob({ id: job.id, nonce: Date.now() });
                        }}
                        aria-pressed={active}
                      >
                        <span className="job-sheet">{job.sheet}</span>
                        <span className="job-copy">
                          <strong>{job.name}</strong>
                          <small>
                            {job.material || "work area"} ·{" "}
                            {job.width.toFixed(0)} × {job.length.toFixed(0)} m
                          </small>
                          <i>
                            <b style={{ width: `${Math.round(job.progress * 100)}%` }} />
                          </i>
                        </span>
                        <span className="job-focus">
                          <LocateFixed size={16} aria-hidden="true" />
                          Fit
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="panel-section pins-section">
              <div className="section-heading">
                <div>
                  <h2>Map pins</h2>
                  <p>Drop zones, jobs, routes</p>
                </div>
                <button
                  className="round-add"
                  type="button"
                  onClick={() => selectTool("pin")}
                  aria-label="Place a map pin"
                  title="Place a pin"
                >
                  <MapPinPlus size={17} aria-hidden="true" />
                </button>
              </div>

              {selectedPin && (
                <div className="pin-editor">
                  <div className="pin-editor-title">
                    <span style={{ background: PIN_COLOR[selectedPin.type] }} />
                    <strong>Edit pin</strong>
                    <button
                      type="button"
                      onClick={() => deletePin(selectedPin.id)}
                      aria-label={`Delete ${selectedPin.label}`}
                      title="Delete pin"
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                  <label>
                    <span>Name</span>
                    <input
                      value={selectedPin.label}
                      maxLength={60}
                      onChange={(event) =>
                        updatePin(selectedPin.id, { label: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    <span>Note</span>
                    <textarea
                      value={selectedPin.note}
                      maxLength={400}
                      rows={2}
                      placeholder="Placement details..."
                      onChange={(event) =>
                        updatePin(selectedPin.id, { note: event.target.value })
                      }
                    />
                  </label>
                  <div className="coordinate-chip">
                    X {selectedPin.x.toFixed(1)} / Z {selectedPin.z.toFixed(1)}
                  </div>
                </div>
              )}

              {project.pins.length === 0 ? (
                <div className="empty-state compact">
                  <strong>No pins yet</strong>
                  <p>Place one to mark where equipment or work belongs.</p>
                </div>
              ) : (
                <div className="pin-list">
                  {project.pins.map((pin) => (
                    <button
                      key={pin.id}
                      type="button"
                      className={selectedPinId === pin.id ? "active" : ""}
                      onClick={() => {
                        setSelectedPinId(pin.id);
                        setSelectedPlayerId(null);
                        setTool("select");
                      }}
                      aria-pressed={selectedPinId === pin.id}
                    >
                      <span
                        className="pin-key"
                        style={{ background: PIN_COLOR[pin.type] }}
                      >
                        {PIN_TYPES.find((type) => type.id === pin.type)?.shortLabel}
                      </span>
                      <span>
                        <strong>{pin.label}</strong>
                        <small>
                          X {pin.x.toFixed(1)} / Z {pin.z.toFixed(1)}
                        </small>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>

            <section className="panel-section telemetry-section">
              <div className="section-heading">
                <div>
                  <h2>Site telemetry</h2>
                  <p>{status === "live" ? "From the in-game mod" : "Sample game data"}</p>
                </div>
                <span className="telemetry-status">
                  {status === "live" ? "LIVE" : "DEMO"}
                </span>
              </div>

              <div className="volume-strip">
                <div>
                  <small>Cut</small>
                  <strong>{terrainCut.toFixed(1)}</strong>
                  <span>m³</span>
                </div>
                <div>
                  <small>Fill</small>
                  <strong>{terrainFill.toFixed(1)}</strong>
                  <span>m³</span>
                </div>
                <div>
                  <small>Net</small>
                  <strong>
                    {Math.abs(terrainFill - terrainCut).toFixed(1)}
                  </strong>
                  <span>{terrainFill >= terrainCut ? "fill" : "cut"}</span>
                </div>
              </div>

              <div className="telemetry-counts">
                <span><strong>{telemetry.machines.length}</strong> machines</span>
                <span><strong>{telemetry.gradingSticks.length}</strong> grading sticks</span>
                <span>
                  <strong>
                    {telemetry.terrain.samples.length >
                    telemetry.terrain.changes.length
                      ? telemetry.terrain.samples.length
                      : telemetry.terrain.changes.length}
                  </strong>{" "}
                  {telemetry.terrain.samples.length >
                  telemetry.terrain.changes.length
                    ? "surface points"
                    : "changed cells"}
                </span>
              </div>

              {telemetry.machines.length > 0 && (
                <div className="telemetry-list">
                  {telemetry.machines.slice(0, 4).map((machine) => (
                    <div key={machine.id}>
                      <span style={{ background: machine.color }} />
                      <strong>{machine.name}</strong>
                      <small>
                        {Math.abs(machine.speed) < 0.05
                          ? "parked"
                          : `${machine.speed.toFixed(1)} m/s`}
                      </small>
                    </div>
                  ))}
                </div>
              )}

              {telemetry.gradingSticks.length > 0 && (
                <div className="stick-list">
                  {telemetry.gradingSticks.slice(0, 4).map((stick) => {
                    const deviation = Math.abs(stick.gradeOffset);
                    const level =
                      deviation <= 0.03
                        ? "good"
                        : deviation <= 0.08
                          ? "near"
                          : "off";
                    return (
                      <div key={stick.id} className={`stick-${level}`}>
                        <i />
                        <span>{stick.label}</span>
                        <strong>
                          {stick.gradeOffset >= 0 ? "+" : "−"}
                          {Math.abs(stick.gradeOffset).toFixed(2)} m
                        </strong>
                      </div>
                    );
                  })}
                </div>
              )}

              {status === "live" && telemetry.machines.length === 0 && (
                <p className="telemetry-empty">
                  The server is connected. Full site telemetry will appear when
                  the Dirt Map in-game bridge sends its first snapshot.
                </p>
              )}
            </section>

            <section className="panel-section site-section">
              <div className="section-heading">
                <div>
                  <h2>Site setup</h2>
                  <p>Scale and background</p>
                </div>
              </div>

              <button
                className="background-button"
                type="button"
                onClick={openBackgroundPicker}
              >
                <span className="background-icon">
                  <ImagePlus size={19} aria-hidden="true" />
                </span>
                <span>
                  <strong>
                    {project.site.backgroundName ?? "Add a site-plan image"}
                  </strong>
                  <small>PNG, JPEG, or WebP · up to 5 MB</small>
                </span>
              </button>
              <input
                ref={backgroundInputRef}
                className="visually-hidden"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={importBackground}
                tabIndex={-1}
              />
              {project.site.backgroundDataUrl && (
                <button
                  className="remove-background"
                  type="button"
                  onClick={() =>
                    updateSite({
                      backgroundDataUrl: undefined,
                      backgroundName: undefined,
                    })
                  }
                >
                  Remove background
                </button>
              )}

              <div className="site-number-grid">
                <NumberSetting
                  label="Site width"
                  value={project.site.width}
                  min={MIN_SITE_SIZE}
                  max={MAX_SITE_SIZE}
                  suffix="m"
                  onCommit={(width) => updateSite({ width })}
                />
                <NumberSetting
                  label="Site depth"
                  value={project.site.height}
                  min={MIN_SITE_SIZE}
                  max={MAX_SITE_SIZE}
                  suffix="m"
                  onCommit={(height) => updateSite({ height })}
                />
                <NumberSetting
                  label="Grid"
                  value={project.site.gridSize}
                  min={1}
                  max={100}
                  suffix="m"
                  onCommit={(gridSize) => updateSite({ gridSize })}
                />
              </div>

              <div className="toggle-row">
                <label>
                  <input
                    type="checkbox"
                    checked={project.site.showGrid}
                    onChange={(event) =>
                      updateSite({ showGrid: event.target.checked })
                    }
                  />
                  <span>Show grid</span>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={project.site.snapToGrid}
                    onChange={(event) =>
                      updateSite({ snapToGrid: event.target.checked })
                    }
                  />
                  <span>Snap pins</span>
                </label>
              </div>
            </section>
          </div>
        </aside>
      </main>

      {helpOpen && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.currentTarget === event.target) setHelpOpen(false);
          }}
        >
          <section
            className="connect-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="connect-title"
          >
            <button
              className="modal-close"
              type="button"
              onClick={() => setHelpOpen(false)}
              aria-label="Close"
            >
              <X size={20} aria-hidden="true" />
            </button>
            <span className="modal-kicker">Live map feed</span>
            <h2 id="connect-title">Put the crew on the map</h2>
            <p>
              Dirt Map listens to an in-game bridge or a small script. Send crew,
              machines, grading-stick poses, and changed terrain cells in site
              meters; every open map updates immediately.
            </p>
            <div className="contract-row">
              <span>Full telemetry</span>
              <code>POST /api/telemetry</code>
            </div>
            <div className="contract-row">
              <span>Crew only</span>
              <code>POST /api/positions</code>
            </div>
            <div className="contract-row">
              <span>Site packet</span>
              <code>session, players, machines, gradingSticks, terrain</code>
            </div>
            <div className="command-block">
              <div>
                <span>Try it from a terminal</span>
                <button type="button" onClick={copyFeedCommand}>
                  {copied ? <Check size={15} /> : <Copy size={15} />}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              <pre>{FEED_COMMAND}</pre>
            </div>
            <p className="fine-print">
              The development server is local-only by default. To let another PC
              reach it, start it with <code>HOST=0.0.0.0</code> and use the host
              machine’s address. Restarting the server clears its current players.
            </p>
          </section>
        </div>
      )}

      {toast && (
        <div className={`toast toast-${toast.tone ?? "success"}`} role="status">
          <span>{toast.message}</span>
          <button type="button" onClick={() => setToast(null)} aria-label="Dismiss">
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
