import {
  Crosshair,
  LocateFixed,
  Minus,
  Plus,
  Scan,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent,
} from "react";
import { PIN_TYPES } from "../lib/project";
import {
  bearing,
  clamp,
  clampCamera,
  distance,
  fitCamera,
  formatCoordinates,
  formatDistance,
  MAX_ZOOM,
  pointerToCanvasPoint,
  rotatedHalfExtents,
  scaleBar,
  screenToWorld,
  snapPoint,
  worldToScreen,
  zoomAround,
} from "../lib/geometry";
import type {
  Camera,
  GradingStick,
  Machine,
  PinType,
  Player,
  Point,
  ScreenPoint,
  SiteTelemetry,
  SitePin,
  SiteSettings,
  SiteJob,
  TerrainSample,
  Tool,
  Viewport,
} from "../types";

type MapCanvasProps = {
  site: SiteSettings;
  players: Player[];
  selfPlayer?: Player;
  pins: SitePin[];
  selectedPlayerId: string | null;
  selectedPinId: string | null;
  tool: Tool;
  measurePoints: Point[];
  cursor: Point | null;
  telemetry: SiteTelemetry;
  showJobs: boolean;
  selectedJobId: string | null;
  focusJob: { id: string; nonce: number } | null;
  camera: Camera;
  onCameraChange: (camera: Camera) => void;
  onSelectPlayer: (id: string | null) => void;
  onSelectPin: (id: string | null) => void;
  onCreatePin: (point: Point, type: PinType) => void;
  onMovePin: (id: string, point: Point) => void;
  onMeasurePoint: (point: Point) => void;
  onPlaceSelf: (point: Point) => void;
  onCursorChange: (point: Point | null) => void;
  activePinType: PinType;
};

type DragState =
  | { mode: "pan"; lastX: number; lastY: number }
  | { mode: "pin"; id: string }
  | null;

const PIN_COLORS = Object.fromEntries(
  PIN_TYPES.map((type) => [type.id, type.color]),
) as Record<PinType, string>;

const TERRAIN_COLORS: Record<string, string> = {
  asphalt: "#535856",
  blue_ore_2: "#607e92",
  clay: "#b76e56",
  concrete: "#c4c2b8",
  dirt: "#b58c62",
  duff: "#697645",
  gravel: "#a5a69b",
  grass: "#9cbc68",
  ice: "#a8d2dc",
  moraine: "#9a8a6b",
  quartz: "#d9d4bf",
  quartz_gravel: "#cbc4b0",
  rock: "#817f7b",
  roadmix: "#77756c",
  rusty_ore: "#a26e59",
  rusty_ore_2: "#9c725e",
  sand: "#d9c28d",
  snow: "#edf1eb",
  stone: "#767873",
  topsoil: "#866d46",
  water: "#75b7dd",
};

function parseHexColor(value: string) {
  const result = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value);
  return result
    ? [
        Number.parseInt(result[1], 16),
        Number.parseInt(result[2], 16),
        Number.parseInt(result[3], 16),
      ]
    : [140, 138, 109];
}

function elevationColor(value: number) {
  const stops: Array<[number, [number, number, number]]> = [
    [0.0, [130, 181, 205]],
    [0.18, [112, 158, 116]],
    [0.38, [166, 168, 126]],
    [0.62, [206, 190, 151]],
    [0.82, [177, 148, 121]],
    [1.0, [137, 116, 105]],
  ];
  const normalized = Math.min(1, Math.max(0, value));
  for (let index = 1; index < stops.length; index += 1) {
    if (normalized > stops[index][0]) continue;
    const [leftAt, left] = stops[index - 1];
    const [rightAt, right] = stops[index];
    const amount = (normalized - leftAt) / (rightAt - leftAt);
    return left.map((channel, channelIndex) =>
      Math.round(channel + (right[channelIndex] - channel) * amount),
    );
  }
  return stops[stops.length - 1][1];
}

function buildTerrainRaster(samples: TerrainSample[]) {
  if (samples.length === 0) return null;
  let columns = 0;
  let rows = 0;
  const indexed = samples.flatMap((sample) => {
    const match = /^(\d+):(\d+)$/.exec(sample.id);
    if (!match) return [];
    const column = Number(match[1]);
    const row = Number(match[2]);
    columns = Math.max(columns, column + 1);
    rows = Math.max(rows, row + 1);
    return [{ ...sample, column, row }];
  });
  if (columns === 0 || rows === 0 || columns * rows > 300_000) return null;

  const heights = new Float32Array(columns * rows);
  heights.fill(Number.NaN);
  const materials = new Array<string>(columns * rows).fill("unknown");
  indexed.forEach((sample) => {
    const index = sample.row * columns + sample.column;
    heights[index] = sample.height;
    materials[index] = sample.material.toLowerCase();
  });
  let minimumHeight = Number.POSITIVE_INFINITY;
  let maximumHeight = Number.NEGATIVE_INFINITY;
  for (const height of heights) {
    if (!Number.isFinite(height)) continue;
    minimumHeight = Math.min(minimumHeight, height);
    maximumHeight = Math.max(maximumHeight, height);
  }
  if (!Number.isFinite(minimumHeight) || !Number.isFinite(maximumHeight)) {
    return null;
  }
  const heightRange = Math.max(1, maximumHeight - minimumHeight);

  const canvas = document.createElement("canvas");
  canvas.width = columns;
  canvas.height = rows;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const image = context.createImageData(columns, rows);

  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const index = row * columns + column;
      const height = heights[index];
      if (!Number.isFinite(height)) continue;
      const left = heights[row * columns + Math.max(0, column - 1)];
      const right = heights[row * columns + Math.min(columns - 1, column + 1)];
      const up = heights[Math.max(0, row - 1) * columns + column];
      const down = heights[Math.min(rows - 1, row + 1) * columns + column];
      const gradientX = Number.isFinite(left) && Number.isFinite(right)
        ? (right - left) / 2
        : 0;
      const gradientZ = Number.isFinite(up) && Number.isFinite(down)
        ? (down - up) / 2
        : 0;
      const shade = Math.min(1.2, Math.max(0.62, 0.93 - gradientX * 0.08 - gradientZ * 0.055));
      const materialColor = TERRAIN_COLORS[materials[index]];
      const [red, green, blue] = materialColor
        ? parseHexColor(materialColor)
        : elevationColor((height - minimumHeight) / heightRange);
      const contourDifference =
        Math.abs((Math.floor(height / 5) - Math.floor(right / 5)) || 0) +
        Math.abs((Math.floor(height / 5) - Math.floor(down / 5)) || 0);
      const isIndexContour =
        Number.isFinite(right) &&
        Math.floor(height / 25) !== Math.floor(right / 25);
      const contourShade = isIndexContour
        ? 0.55
        : contourDifference > 0
          ? 0.78
          : 1;
      const pixel = index * 4;
      image.data[pixel] = Math.min(255, red * shade * contourShade);
      image.data[pixel + 1] = Math.min(255, green * shade * contourShade);
      image.data[pixel + 2] = Math.min(255, blue * shade * contourShade);
      image.data[pixel + 3] = 238;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  context.beginPath();
  context.roundRect(x, y, width, height, radius);
}

function drawSchematic(
  context: CanvasRenderingContext2D,
  camera: Camera,
  viewport: Viewport,
  site: SiteSettings,
) {
  const topLeft = worldToScreen({ x: 0, z: 0 }, camera, viewport);
  const bottomRight = worldToScreen(
    { x: site.width, z: site.height },
    camera,
    viewport,
  );
  const width = bottomRight.x - topLeft.x;
  const height = bottomRight.y - topLeft.y;

  context.save();
  context.beginPath();
  context.rect(topLeft.x, topLeft.y, width, height);
  context.clip();
  context.fillStyle = "#31362d";
  context.fillRect(topLeft.x, topLeft.y, width, height);

  // A faint survey hatch makes an empty site feel like drafting paper.
  context.strokeStyle = "rgba(228, 224, 207, 0.035)";
  context.lineWidth = 1;
  const hatchStep = 24;
  for (let x = -height; x < width + height; x += hatchStep) {
    context.beginPath();
    context.moveTo(topLeft.x + x, topLeft.y + height);
    context.lineTo(topLeft.x + x + height, topLeft.y);
    context.stroke();
  }

  // Broad material fields. These are schematic, not height or soil data.
  const fillZone = worldToScreen(
    { x: site.width * 0.58, z: site.height * 0.25 },
    camera,
    viewport,
  );
  context.fillStyle = "rgba(185, 142, 79, 0.13)";
  context.beginPath();
  context.ellipse(
    fillZone.x,
    fillZone.y,
    site.width * 0.29 * camera.zoom,
    site.height * 0.31 * camera.zoom,
    -0.22,
    0,
    Math.PI * 2,
  );
  context.fill();

  const cutZone = worldToScreen(
    { x: site.width * 0.25, z: site.height * 0.68 },
    camera,
    viewport,
  );
  context.fillStyle = "rgba(119, 147, 118, 0.13)";
  context.beginPath();
  context.ellipse(
    cutZone.x,
    cutZone.y,
    site.width * 0.25 * camera.zoom,
    site.height * 0.25 * camera.zoom,
    0.18,
    0,
    Math.PI * 2,
  );
  context.fill();

  // Draft contour rings.
  context.strokeStyle = "rgba(223, 220, 202, 0.11)";
  context.lineWidth = 1;
  for (let ring = 1; ring <= 7; ring += 1) {
    const ringPoint = worldToScreen(
      {
        x: site.width * 0.7 + Math.sin(ring * 0.9) * 2,
        z: site.height * 0.34 + Math.cos(ring * 0.6) * 1.5,
      },
      camera,
      viewport,
    );
    context.beginPath();
    context.ellipse(
      ringPoint.x,
      ringPoint.y,
      (site.width * (0.055 + ring * 0.037)) * camera.zoom,
      (site.height * (0.06 + ring * 0.04)) * camera.zoom,
      -0.18 + ring * 0.012,
      0,
      Math.PI * 2,
    );
    context.stroke();
  }

  // Suggested haul route between the three common work areas.
  const route: Point[] = [
    { x: site.width * 0.1, z: site.height * 0.83 },
    { x: site.width * 0.25, z: site.height * 0.72 },
    { x: site.width * 0.41, z: site.height * 0.48 },
    { x: site.width * 0.65, z: site.height * 0.39 },
    { x: site.width * 0.8, z: site.height * 0.22 },
  ];
  context.lineCap = "round";
  context.lineJoin = "round";
  context.strokeStyle = "#4a493d";
  context.lineWidth = Math.max(10, 10 * camera.zoom);
  context.beginPath();
  route.forEach((point, index) => {
    const screen = worldToScreen(point, camera, viewport);
    if (index === 0) context.moveTo(screen.x, screen.y);
    else context.lineTo(screen.x, screen.y);
  });
  context.stroke();
  context.setLineDash([Math.max(7, 5 * camera.zoom), Math.max(7, 5 * camera.zoom)]);
  context.strokeStyle = "rgba(226, 221, 201, 0.3)";
  context.lineWidth = Math.max(1, camera.zoom * 0.55);
  context.stroke();
  context.setLineDash([]);

  // Compass/north indicator inside the drawing.
  const north = worldToScreen(
    { x: site.width - 14, z: 18 },
    camera,
    viewport,
  );
  context.fillStyle = "rgba(238, 234, 216, 0.54)";
  context.font = `600 ${Math.max(11, Math.min(18, camera.zoom * 5))}px "Barlow Condensed", sans-serif`;
  context.textAlign = "center";
  context.fillText("N", north.x, north.y);
  context.strokeStyle = "rgba(238, 234, 216, 0.42)";
  context.lineWidth = 1.5;
  context.beginPath();
  context.moveTo(north.x, north.y + 4);
  context.lineTo(north.x, north.y + Math.max(15, camera.zoom * 8));
  context.stroke();
  context.beginPath();
  context.moveTo(north.x - 4, north.y + 11);
  context.lineTo(north.x, north.y + 4);
  context.lineTo(north.x + 4, north.y + 11);
  context.stroke();
  context.restore();
}

function drawPin(
  context: CanvasRenderingContext2D,
  pin: SitePin,
  screen: ScreenPoint,
  selected: boolean,
  zoom: number,
) {
  const color = PIN_COLORS[pin.type];
  const type = PIN_TYPES.find((candidate) => candidate.id === pin.type);
  const size = selected ? 31 : 27;
  const x = screen.x - size / 2;
  const y = screen.y - size / 2;

  context.save();
  context.shadowColor = "rgba(0, 0, 0, 0.35)";
  context.shadowBlur = selected ? 12 : 6;
  context.shadowOffsetY = 4;
  context.fillStyle = selected ? "#f7f3e5" : "#1a1e1a";
  roundedRect(context, x - 2, y - 2, size + 4, size + 4, 5);
  context.fill();
  context.shadowColor = "transparent";
  context.fillStyle = color;
  roundedRect(context, x, y, size, size, 3);
  context.fill();
  context.fillStyle = pin.type === "hazard" ? "#241c0a" : "#141914";
  context.font = `700 ${selected ? 12 : 11}px "IBM Plex Sans", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(type?.shortLabel ?? "•", screen.x, screen.y + 0.5);
  context.restore();

  if (selected || zoom >= 1.25) {
    context.save();
    context.font = `600 ${selected ? 13 : 12}px "IBM Plex Sans", sans-serif`;
    const labelWidth = context.measureText(pin.label).width + 16;
    const labelX = screen.x + size / 2 + 7;
    const labelY = screen.y - 13;
    context.fillStyle = selected
      ? "rgba(247, 243, 229, 0.96)"
      : "rgba(22, 27, 22, 0.87)";
    roundedRect(context, labelX, labelY, labelWidth, 25, 3);
    context.fill();
    context.fillStyle = selected ? "#171b17" : "#ece9dc";
    context.textAlign = "left";
    context.textBaseline = "middle";
    context.fillText(pin.label, labelX + 8, labelY + 12.5);
    context.restore();
  }
}

function drawPlayer(
  context: CanvasRenderingContext2D,
  player: Player,
  screen: ScreenPoint,
  selected: boolean,
  isSelf: boolean,
  zoom: number,
) {
  const radius = isSelf ? 10 : 8.5;
  context.save();
  context.translate(screen.x, screen.y);
  context.rotate((player.heading * Math.PI) / 180);

  if (selected || isSelf) {
    context.beginPath();
    context.arc(0, 0, radius + (selected ? 7 : 4), 0, Math.PI * 2);
    context.fillStyle = isSelf
      ? "rgba(242, 169, 59, 0.16)"
      : "rgba(247, 243, 229, 0.15)";
    context.fill();
    context.strokeStyle = selected ? "#f7f3e5" : player.color;
    context.lineWidth = selected ? 2 : 1.5;
    context.stroke();
  }

  // A small nose points in the player's reported heading.
  context.beginPath();
  context.moveTo(0, -(radius + 7));
  context.lineTo(-5, -radius + 1);
  context.lineTo(5, -radius + 1);
  context.closePath();
  context.fillStyle = player.color;
  context.fill();

  context.beginPath();
  context.arc(0, 0, radius, 0, Math.PI * 2);
  context.fillStyle = player.color;
  context.fill();
  context.strokeStyle = "#171b17";
  context.lineWidth = 2.5;
  context.stroke();

  context.rotate((-player.heading * Math.PI) / 180);
  context.beginPath();
  context.arc(-2, -2, radius * 0.25, 0, Math.PI * 2);
  context.fillStyle = "rgba(255,255,255,0.32)";
  context.fill();
  context.restore();

  if (isSelf || selected || zoom >= 1.1) {
    const label = isSelf ? `${player.name} · YOU` : player.name;
    context.save();
    context.font = `700 ${selected || isSelf ? 12 : 11}px "IBM Plex Sans", sans-serif`;
    const width = context.measureText(label).width + 16;
    const labelX = screen.x - width / 2;
    const labelY = screen.y + radius + 12;
    context.fillStyle = selected ? "#f7f3e5" : "rgba(18, 22, 18, 0.9)";
    roundedRect(context, labelX, labelY, width, 24, 3);
    context.fill();
    context.fillStyle = selected ? "#171b17" : "#f3f0e2";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(label, screen.x, labelY + 12);
    context.restore();
  }
}

function drawMachine(
  context: CanvasRenderingContext2D,
  machine: Machine,
  screen: ScreenPoint,
  zoom: number,
) {
  const heavy = ["dozer", "excavator", "loader", "roller", "truck", "hauler"].includes(
    machine.kind.toLowerCase(),
  );
  const length = Math.min(52, Math.max(21, (heavy ? 4.6 : 3.2) * zoom));
  const width = length * 0.48;

  context.save();
  context.translate(screen.x, screen.y);
  context.rotate((machine.heading * Math.PI) / 180);
  context.shadowColor = "rgba(0, 0, 0, 0.36)";
  context.shadowBlur = 7;
  context.shadowOffsetY = 3;
  context.fillStyle = "#181d18";
  roundedRect(context, -length / 2, -width * 0.65, length, width * 1.3, 3);
  context.fill();
  context.shadowColor = "transparent";
  context.fillStyle = machine.color;
  roundedRect(
    context,
    -length / 2 + 3,
    -width * 0.42,
    length - 7,
    width * 0.84,
    2,
  );
  context.fill();
  context.fillStyle = "rgba(19, 23, 18, 0.72)";
  roundedRect(context, -length * 0.05, -width * 0.29, length * 0.27, width * 0.58, 1);
  context.fill();
  context.fillStyle = "#171b17";
  context.beginPath();
  context.moveTo(length / 2 + 5, 0);
  context.lineTo(length / 2 - 2, -4);
  context.lineTo(length / 2 - 2, 4);
  context.closePath();
  context.fill();
  context.restore();

  if (zoom >= 1.1) {
    context.save();
    context.font = '600 11px "IBM Plex Sans", sans-serif';
    const labelWidth = context.measureText(machine.name).width + 15;
    context.fillStyle = "rgba(20, 24, 20, 0.9)";
    roundedRect(
      context,
      screen.x - labelWidth / 2,
      screen.y - length * 0.32,
      labelWidth,
      22,
      3,
    );
    context.fill();
    context.fillStyle = "#ece9dc";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(machine.name, screen.x, screen.y - length * 0.32 + 11);
    context.restore();
  }
}

function drawGradingStick(
  context: CanvasRenderingContext2D,
  stick: GradingStick,
  screen: ScreenPoint,
  zoom: number,
) {
  const deviation = Math.abs(stick.gradeOffset);
  const color =
    deviation <= 0.03 ? "#a8c57a" : deviation <= 0.08 ? "#f2a93b" : "#e26d4f";
  const height = 29;

  context.save();
  context.strokeStyle = "#f1ede0";
  context.lineWidth = 2;
  context.beginPath();
  context.moveTo(screen.x, screen.y + 3);
  context.lineTo(screen.x, screen.y - height);
  context.stroke();
  context.fillStyle = color;
  context.beginPath();
  context.moveTo(screen.x, screen.y - height - 7);
  context.lineTo(screen.x + 7, screen.y - height);
  context.lineTo(screen.x, screen.y - height + 7);
  context.lineTo(screen.x - 7, screen.y - height);
  context.closePath();
  context.fill();
  context.strokeStyle = "#161a16";
  context.lineWidth = 2;
  context.stroke();

  if (zoom >= 1.15) {
    const sign = stick.gradeOffset >= 0 ? "+" : "−";
    const label = `${stick.label} · ${sign}${Math.abs(stick.gradeOffset).toFixed(2)} m`;
    context.font = '600 11px "IBM Plex Sans", sans-serif';
    const width = context.measureText(label).width + 15;
    context.fillStyle = "rgba(20, 24, 20, 0.91)";
    roundedRect(context, screen.x + 10, screen.y - height - 11, width, 23, 3);
    context.fill();
    context.fillStyle = color;
    context.textAlign = "left";
    context.textBaseline = "middle";
    context.fillText(label, screen.x + 18, screen.y - height);
  }
  context.restore();
}

function drawJobArea(
  context: CanvasRenderingContext2D,
  job: SiteJob,
  screen: ScreenPoint,
  zoom: number,
  selected: boolean,
) {
  const width = job.width * zoom;
  const length = job.length * zoom;
  const extents = rotatedHalfExtents(job, zoom);
  const color = job.done ? "#8fb56d" : "#f2a93b";
  context.save();
  context.translate(screen.x, screen.y);
  context.rotate((job.yaw * Math.PI) / 180);
  context.fillStyle = job.done
    ? selected
      ? "rgba(143, 181, 109, 0.25)"
      : "rgba(143, 181, 109, 0.13)"
    : selected
      ? "rgba(242, 169, 59, 0.28)"
      : "rgba(242, 169, 59, 0.14)";
  roundedRect(context, -width / 2, -length / 2, width, length, 2);
  context.fill();
  context.setLineDash(selected ? [] : [7, 5]);
  context.strokeStyle = color;
  context.lineWidth = selected ? 2.5 : 1.5;
  context.stroke();
  context.setLineDash([]);
  if (selected) {
    context.fillStyle = color;
    for (const [x, y] of [
      [-width / 2, -length / 2],
      [width / 2, -length / 2],
      [width / 2, length / 2],
      [-width / 2, length / 2],
    ]) {
      context.beginPath();
      context.arc(x, y, 3.5, 0, Math.PI * 2);
      context.fill();
    }
  }
  context.restore();

  const label = `${job.sheet}. ${job.name}`;
  context.save();
  context.font = `700 ${selected ? 12 : 11}px "IBM Plex Sans", sans-serif`;
  const labelWidth = Math.min(240, context.measureText(label).width + 28);
  const labelX = screen.x - labelWidth / 2;
  const labelY = screen.y - Math.max(extents.y, 4) - 27;
  context.fillStyle = selected ? "#f7f3e5" : "rgba(22, 27, 22, 0.9)";
  roundedRect(context, labelX, labelY, labelWidth, 23, 3);
  context.fill();
  context.fillStyle = selected ? "#171b17" : color;
  context.beginPath();
  context.arc(labelX + 11, labelY + 11.5, 4, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = selected ? "#171b17" : "#f1eedf";
  context.textAlign = "left";
  context.textBaseline = "middle";
  context.fillText(label, labelX + 20, labelY + 11.5);
  context.restore();
}

export function MapCanvas({
  site,
  players,
  selfPlayer,
  pins,
  selectedPlayerId,
  selectedPinId,
  tool,
  measurePoints,
  cursor,
  telemetry,
  showJobs,
  selectedJobId,
  focusJob,
  camera,
  onCameraChange,
  onSelectPlayer,
  onSelectPin,
  onCreatePin,
  onMovePin,
  onMeasurePoint,
  onPlaceSelf,
  onCursorChange,
  activePinType,
}: MapCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<DragState>(null);
  const movementRef = useRef(false);
  const didInitialFitRef = useRef(false);
  const lastSiteSizeRef = useRef(`${site.width}:${site.height}`);
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 });
  const [background, setBackground] = useState<HTMLImageElement | null>(null);
  const [backgroundRevision, setBackgroundRevision] = useState(0);
  const terrainRasterRef = useRef<HTMLCanvasElement | null>(null);
  const [terrainRasterRevision, setTerrainRasterRevision] = useState(0);

  useEffect(() => {
    if (!hostRef.current) return;
    const host = hostRef.current;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.floor(entry.contentRect.width);
      const height = Math.floor(entry.contentRect.height);
      if (width > 0 && height > 0) setViewport({ width, height });
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!viewport.width || !viewport.height) return;
    const siteKey = `${site.width}:${site.height}`;
    if (!didInitialFitRef.current || lastSiteSizeRef.current !== siteKey) {
      didInitialFitRef.current = true;
      lastSiteSizeRef.current = siteKey;
      onCameraChange(fitCamera(site.width, site.height, viewport, 60));
    }
  }, [onCameraChange, site.height, site.width, viewport]);

  useEffect(() => {
    if (!focusJob || !viewport.width || !viewport.height) return;
    const job = telemetry.jobs.find((candidate) => candidate.id === focusJob.id);
    if (!job) return;
    const zoom = clamp(
      Math.min(
        (viewport.width - 190) / Math.max(job.width, 8),
        (viewport.height - 190) / Math.max(job.length, 8),
      ) * 0.72,
      2,
      MAX_ZOOM,
    );
    onCameraChange({ x: job.x, z: job.z, zoom });
  }, [focusJob, onCameraChange, telemetry.jobs, viewport]);

  useEffect(() => {
    if (!site.backgroundDataUrl) {
      setBackground(null);
      setBackgroundRevision((value) => value + 1);
      return;
    }
    const image = new Image();
    image.onload = () => {
      setBackground(image);
      setBackgroundRevision((value) => value + 1);
    };
    image.onerror = () => {
      setBackground(null);
      setBackgroundRevision((value) => value + 1);
    };
    image.src = site.backgroundDataUrl;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [site.backgroundDataUrl]);

  useEffect(() => {
    terrainRasterRef.current = buildTerrainRaster(telemetry.terrain.samples);
    setTerrainRasterRevision((value) => value + 1);
  }, [telemetry.terrain.samples]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || viewport.width === 0 || viewport.height === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, viewport.width, viewport.height);
    context.fillStyle = "#1c211c";
    context.fillRect(0, 0, viewport.width, viewport.height);

    const mapTopLeft = worldToScreen({ x: 0, z: 0 }, camera, viewport);
    const mapBottomRight = worldToScreen(
      { x: site.width, z: site.height },
      camera,
      viewport,
    );
    const mapWidth = mapBottomRight.x - mapTopLeft.x;
    const mapHeight = mapBottomRight.y - mapTopLeft.y;

    if (background) {
      context.save();
      context.fillStyle = "#292e28";
      context.fillRect(mapTopLeft.x, mapTopLeft.y, mapWidth, mapHeight);
      context.drawImage(
        background,
        mapTopLeft.x,
        mapTopLeft.y,
        mapWidth,
        mapHeight,
      );
      context.fillStyle = "rgba(17, 22, 17, 0.18)";
      context.fillRect(mapTopLeft.x, mapTopLeft.y, mapWidth, mapHeight);
      context.restore();
    } else {
      drawSchematic(context, camera, viewport, site);
    }

    if (
      terrainRasterRef.current &&
      telemetry.terrain.samples.length > 0 &&
      mapWidth > 0 &&
      mapHeight > 0
    ) {
      context.save();
      context.beginPath();
      context.rect(mapTopLeft.x, mapTopLeft.y, mapWidth, mapHeight);
      context.clip();
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.globalAlpha = 0.94;
      context.drawImage(
        terrainRasterRef.current,
        mapTopLeft.x,
        mapTopLeft.y,
        mapWidth,
        mapHeight,
      );
      context.restore();
    }

    // Net terrain movement from the live game: amber is cut, green is fill.
    const terrain = telemetry.terrain;
    if (terrain.changes.length > 0 && terrain.cellSize > 0) {
      context.save();
      context.beginPath();
      context.rect(mapTopLeft.x, mapTopLeft.y, mapWidth, mapHeight);
      context.clip();
      terrain.changes.forEach((change) => {
        const half = terrain.cellSize / 2;
        const topLeft = worldToScreen(
          { x: change.x - half, z: change.z - half },
          camera,
          viewport,
        );
        const bottomRight = worldToScreen(
          { x: change.x + half, z: change.z + half },
          camera,
          viewport,
        );
        const cellWidth = bottomRight.x - topLeft.x;
        const cellHeight = bottomRight.y - topLeft.y;
        if (
          topLeft.x > viewport.width ||
          topLeft.y > viewport.height ||
          bottomRight.x < 0 ||
          bottomRight.y < 0
        ) {
          return;
        }
        const moved = change.cutM3 + change.fillM3;
        const alpha = Math.min(0.58, 0.16 + Math.sqrt(Math.max(0, moved)) * 0.08);
        context.fillStyle =
          change.fillM3 >= change.cutM3
            ? `rgba(168, 197, 122, ${alpha})`
            : `rgba(242, 151, 59, ${alpha})`;
        context.fillRect(topLeft.x, topLeft.y, cellWidth, cellHeight);
        context.strokeStyle =
          change.fillM3 >= change.cutM3
            ? "rgba(204, 226, 166, 0.5)"
            : "rgba(255, 188, 91, 0.55)";
        context.lineWidth = 1;
        context.strokeRect(topLeft.x + 0.5, topLeft.y + 0.5, cellWidth - 1, cellHeight - 1);
      });
      context.restore();
    }

    // Adaptive grid: the user grid is always the minor line; every fifth line is major.
    if (site.showGrid) {
      const baseStepPixels = site.gridSize * camera.zoom;
      const multiplier = Math.max(1, 2 ** Math.ceil(Math.log2(12 / baseStepPixels)));
      const gridStep = site.gridSize * multiplier;
      context.save();
      context.beginPath();
      context.rect(mapTopLeft.x, mapTopLeft.y, mapWidth, mapHeight);
      context.clip();

      for (let x = 0, index = 0; x <= site.width + 0.001; x += gridStep, index += 1) {
        const screenX = worldToScreen({ x, z: 0 }, camera, viewport).x;
        context.strokeStyle =
          index % 5 === 0
            ? "rgba(239, 235, 216, 0.2)"
            : "rgba(239, 235, 216, 0.085)";
        context.lineWidth = index % 5 === 0 ? 1 : 0.7;
        context.beginPath();
        context.moveTo(screenX, mapTopLeft.y);
        context.lineTo(screenX, mapBottomRight.y);
        context.stroke();
      }
      for (let z = 0, index = 0; z <= site.height + 0.001; z += gridStep, index += 1) {
        const screenY = worldToScreen({ x: 0, z }, camera, viewport).y;
        context.strokeStyle =
          index % 5 === 0
            ? "rgba(239, 235, 216, 0.2)"
            : "rgba(239, 235, 216, 0.085)";
        context.lineWidth = index % 5 === 0 ? 1 : 0.7;
        context.beginPath();
        context.moveTo(mapTopLeft.x, screenY);
        context.lineTo(mapBottomRight.x, screenY);
        context.stroke();
      }

      context.restore();

      if (gridStep * camera.zoom >= 46) {
        context.save();
        context.fillStyle = "rgba(238, 234, 216, 0.45)";
        context.font = '10px "IBM Plex Sans", sans-serif';
        context.textAlign = "center";
        context.textBaseline = "top";
        for (let x = 0; x <= site.width + 0.001; x += gridStep) {
          if (x === 0) continue;
          const screenX = worldToScreen({ x, z: 0 }, camera, viewport).x;
          if (screenX < mapTopLeft.x + 12 || screenX > mapBottomRight.x - 12) continue;
          const label = `${Number(x.toFixed(1))}`;
          const labelWidth = context.measureText(label).width + 8;
          context.fillStyle = "rgba(22, 27, 22, 0.82)";
          roundedRect(context, screenX - labelWidth / 2, mapTopLeft.y + 5, labelWidth, 18, 2);
          context.fill();
          context.fillStyle = "rgba(238, 234, 216, 0.7)";
          context.fillText(label, screenX, mapTopLeft.y + 8);
        }
        context.restore();
      }
    }

    // Site edge and survey corner marks.
    context.save();
    context.strokeStyle = "#f2a93b";
    context.lineWidth = 2;
    context.strokeRect(mapTopLeft.x, mapTopLeft.y, mapWidth, mapHeight);
    context.fillStyle = "#f2a93b";
    const corner = 10;
    [
      [mapTopLeft.x, mapTopLeft.y, 1, 1],
      [mapBottomRight.x, mapTopLeft.y, -1, 1],
      [mapTopLeft.x, mapBottomRight.y, 1, -1],
      [mapBottomRight.x, mapBottomRight.y, -1, -1],
    ].forEach(([x, y, sx, sy]) => {
      context.beginPath();
      context.moveTo(x + sx * corner, y);
      context.lineTo(x, y);
      context.lineTo(x, y + sy * corner);
      context.stroke();
    });
    context.restore();

    if (showJobs) {
      telemetry.jobs.forEach((job) => {
        const screen = worldToScreen(job, camera, viewport);
        const extent =
          Math.hypot(job.width, job.length) * camera.zoom * 0.65 + 280;
        if (
          screen.x < -extent ||
          screen.y < -extent ||
          screen.x > viewport.width + extent ||
          screen.y > viewport.height + extent
        ) {
          return;
        }
        drawJobArea(
          context,
          job,
          screen,
          camera.zoom,
          job.id === selectedJobId,
        );
      });
    }

    // Drive line from the current player to a selected crew member.
    const selectedPlayer = players.find((player) => player.id === selectedPlayerId);
    if (selfPlayer && selectedPlayer && selectedPlayer.id !== selfPlayer.id) {
      const start = worldToScreen(selfPlayer, camera, viewport);
      const end = worldToScreen(selectedPlayer, camera, viewport);
      context.save();
      context.setLineDash([7, 7]);
      context.strokeStyle = "rgba(247, 243, 229, 0.74)";
      context.lineWidth = 1.5;
      context.beginPath();
      context.moveTo(start.x, start.y);
      context.lineTo(end.x, end.y);
      context.stroke();
      context.setLineDash([]);
      const meters = distance(selfPlayer, selectedPlayer);
      const label = formatDistance(meters);
      context.font = '600 12px "IBM Plex Sans", sans-serif';
      const width = context.measureText(label).width + 18;
      const midX = (start.x + end.x) / 2;
      const midY = (start.y + end.y) / 2;
      context.fillStyle = "rgba(18, 22, 18, 0.92)";
      roundedRect(context, midX - width / 2, midY - 14, width, 27, 3);
      context.fill();
      context.fillStyle = "#f3f0e2";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(label, midX, midY);
      context.restore();
    }

    telemetry.machines.forEach((machine) => {
      const screen = worldToScreen(machine, camera, viewport);
      if (
        screen.x < -100 ||
        screen.y < -100 ||
        screen.x > viewport.width + 100 ||
        screen.y > viewport.height + 100
      ) {
        return;
      }
      drawMachine(context, machine, screen, camera.zoom);
    });

    telemetry.gradingSticks.forEach((stick) => {
      const screen = worldToScreen(stick, camera, viewport);
      if (
        screen.x < -140 ||
        screen.y < -80 ||
        screen.x > viewport.width + 200 ||
        screen.y > viewport.height + 80
      ) {
        return;
      }
      drawGradingStick(context, stick, screen, camera.zoom);
    });

    pins.forEach((pin) => {
      const screen = worldToScreen(pin, camera, viewport);
      if (
        screen.x < -100 ||
        screen.y < -100 ||
        screen.x > viewport.width + 250 ||
        screen.y > viewport.height + 100
      ) {
        return;
      }
      drawPin(context, pin, screen, pin.id === selectedPinId, camera.zoom);
    });

    players.forEach((player) => {
      const screen = worldToScreen(player, camera, viewport);
      if (
        screen.x < -100 ||
        screen.y < -100 ||
        screen.x > viewport.width + 100 ||
        screen.y > viewport.height + 100
      ) {
        return;
      }
      const isSelf = player.id === selfPlayer?.id;
      drawPlayer(
        context,
        player,
        screen,
        player.id === selectedPlayerId,
        isSelf,
        camera.zoom,
      );
    });

    if (measurePoints.length > 0) {
      const start = worldToScreen(measurePoints[0], camera, viewport);
      const end =
        measurePoints.length === 2
          ? worldToScreen(measurePoints[1], camera, viewport)
          : start;
      context.save();
      context.strokeStyle = "#f7f3e5";
      context.fillStyle = "#f2a93b";
      context.lineWidth = 2;
      context.setLineDash([8, 5]);
      context.beginPath();
      context.moveTo(start.x, start.y);
      context.lineTo(end.x, end.y);
      context.stroke();
      context.setLineDash([]);
      [start, end].forEach((point) => {
        context.beginPath();
        context.arc(point.x, point.y, 5, 0, Math.PI * 2);
        context.fill();
        context.strokeStyle = "#171b17";
        context.lineWidth = 2;
        context.stroke();
      });
      if (measurePoints.length === 2) {
        const meters = distance(measurePoints[0], measurePoints[1]);
        const degrees = bearing(measurePoints[0], measurePoints[1]);
        const label = `${formatDistance(meters)} · ${Math.round(degrees)}°`;
        context.font = '700 13px "IBM Plex Sans", sans-serif';
        const width = context.measureText(label).width + 22;
        const midX = (start.x + end.x) / 2;
        const midY = (start.y + end.y) / 2;
        context.fillStyle = "#f2a93b";
        roundedRect(context, midX - width / 2, midY - 17, width, 32, 3);
        context.fill();
        context.fillStyle = "#171b17";
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(label, midX, midY);
      }
      context.restore();
    }
  }, [
    background,
    backgroundRevision,
    camera,
    measurePoints,
    pins,
    players,
    selectedPinId,
    selectedPlayerId,
    selectedJobId,
    selfPlayer,
    showJobs,
    site,
    telemetry,
    terrainRasterRevision,
    viewport,
  ]);

  function hitAt(screen: ScreenPoint) {
    const player = [...players]
      .reverse()
      .find(
        (candidate) =>
          distance(candidate, screenToWorld(screen, camera, viewport)) <=
          Math.max(14 / camera.zoom, 1.8),
      );
    const pin = [...pins]
      .reverse()
      .find(
        (candidate) =>
          distance(candidate, screenToWorld(screen, camera, viewport)) <=
          Math.max(17 / camera.zoom, 2.1),
      );
    return { player, pin };
  }

  function updatePointer(screen: ScreenPoint) {
    const raw = screenToWorld(screen, camera, viewport);
    const snapped = snapPoint(raw, site.gridSize, site.snapToGrid);
    onCursorChange({
      x: Math.max(0, Math.min(site.width, snapped.x)),
      z: Math.max(0, Math.min(site.height, snapped.z)),
    });
    return snapped;
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = event.currentTarget;
    const screen = pointerToCanvasPoint(event, canvas);
    movementRef.current = false;
    canvas.setPointerCapture(event.pointerId);

    if (tool !== "select") {
      dragRef.current = null;
      return;
    }

    const hit = hitAt(screen);
    if (hit.pin) {
      onSelectPin(hit.pin.id);
      onSelectPlayer(null);
      dragRef.current = { mode: "pin", id: hit.pin.id };
      return;
    }
    if (hit.player) {
      onSelectPlayer(hit.player.id);
      onSelectPin(null);
      dragRef.current = null;
      return;
    }

    onSelectPlayer(null);
    onSelectPin(null);
    dragRef.current = { mode: "pan", lastX: screen.x, lastY: screen.y };
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = event.currentTarget;
    const screen = pointerToCanvasPoint(event, canvas);
    const snapped = updatePointer(screen);
    const drag = dragRef.current;
    if (!drag) return;
    movementRef.current = true;

    if (drag.mode === "pan") {
      const dx = screen.x - drag.lastX;
      const dy = screen.y - drag.lastY;
      drag.lastX = screen.x;
      drag.lastY = screen.y;
      onCameraChange(
        clampCamera(
          {
            ...camera,
            x: camera.x - dx / camera.zoom,
            z: camera.z - dy / camera.zoom,
          },
          site.width,
          site.height,
        ),
      );
      return;
    }

    if (drag.mode === "pin") {
      onMovePin(drag.id, {
        x: Math.max(0, Math.min(site.width, snapped.x)),
        z: Math.max(0, Math.min(site.height, snapped.z)),
      });
    }
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = event.currentTarget;
    const screen = pointerToCanvasPoint(event, canvas);
    const wasDragging = dragRef.current !== null;
    dragRef.current = null;
    if (canvas.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
    if (wasDragging || movementRef.current) return;

    const raw = screenToWorld(screen, camera, viewport);
    if (
      raw.x < 0 ||
      raw.z < 0 ||
      raw.x > site.width ||
      raw.z > site.height
    ) {
      return;
    }
    const point = updatePointer(screen);
    const bounded = {
      x: Math.max(0, Math.min(site.width, point.x)),
      z: Math.max(0, Math.min(site.height, point.z)),
    };
    if (tool === "pin") onCreatePin(bounded, activePinType);
    if (tool === "measure") onMeasurePoint(bounded);
    if (tool === "self") onPlaceSelf(bounded);
  }

  function handleWheel(event: WheelEvent<HTMLCanvasElement>) {
    event.preventDefault();
    const screen = pointerToCanvasPoint(event, event.currentTarget);
    const factor = Math.exp(-event.deltaY * 0.0014);
    onCameraChange(
      clampCamera(
        zoomAround(camera, screen, viewport, camera.zoom * factor),
        site.width,
        site.height,
      ),
    );
  }

  function zoomFromCenter(factor: number) {
    onCameraChange(
      clampCamera(
        { ...camera, zoom: camera.zoom * factor },
        site.width,
        site.height,
      ),
    );
  }

  function fitToSite() {
    onCameraChange(fitCamera(site.width, site.height, viewport, 60));
  }

  function centerOnSelf() {
    if (!selfPlayer) return;
    onCameraChange({
      x: selfPlayer.x,
      z: selfPlayer.z,
      zoom: Math.max(camera.zoom, 2.5),
    });
  }

  const bar = useMemo(() => scaleBar(camera), [camera]);
  const toolHint =
    tool === "pin"
      ? `Click to place a ${PIN_TYPES.find((type) => type.id === activePinType)?.label.toLowerCase()}`
      : tool === "measure"
        ? measurePoints.length
          ? "Click a second point to measure"
          : "Click the first point to measure"
        : tool === "self"
          ? "Click your position on the site"
          : null;

  return (
    <div
      ref={hostRef}
      className={`map-viewport tool-${tool}`}
      data-testid="map-viewport"
    >
      <canvas
        ref={canvasRef}
        className="map-canvas"
        aria-label="Interactive Dirt Town crew map"
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
        onPointerLeave={() => onCursorChange(null)}
        onWheel={handleWheel}
      />

      {toolHint && (
        <div className="tool-hint" role="status">
          <Crosshair size={15} aria-hidden="true" />
          {toolHint}
          <span>Esc to cancel</span>
        </div>
      )}

      <div className="map-controls" aria-label="Map controls">
        <button type="button" onClick={() => zoomFromCenter(1.25)} aria-label="Zoom in">
          <Plus size={19} aria-hidden="true" />
        </button>
        <button type="button" onClick={() => zoomFromCenter(0.8)} aria-label="Zoom out">
          <Minus size={19} aria-hidden="true" />
        </button>
        <button type="button" onClick={fitToSite} aria-label="Fit site to window">
          <Scan size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={centerOnSelf}
          disabled={!selfPlayer}
          aria-label="Center on my position"
          title="Center on me"
        >
          <LocateFixed size={18} aria-hidden="true" />
        </button>
      </div>

      <div className="scale-bar" aria-label={`Scale bar: ${formatDistance(bar.meters)}`}>
        <span style={{ width: Math.max(24, bar.pixels) }} />
        <strong>{formatDistance(bar.meters)}</strong>
      </div>

      <div className="map-coordinate-stamp">
        <span>X / Z</span>
        <strong>{formatCoordinates(cursor ?? { x: 0, z: 0 })}</strong>
      </div>
    </div>
  );
}
