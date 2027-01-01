import type { PinType, Project, SitePin, SiteSettings } from "../types";
import { MAX_SITE_SIZE, MIN_SITE_SIZE } from "./geometry";

export const PIN_TYPES: Array<{
  id: PinType;
  label: string;
  shortLabel: string;
  color: string;
}> = [
  { id: "stockpile", label: "Stockpile", shortLabel: "SP", color: "#f2a93b" },
  { id: "job", label: "Work area", shortLabel: "WA", color: "#e26d4f" },
  { id: "access", label: "Access route", shortLabel: "AR", color: "#a8c57a" },
  { id: "hazard", label: "Hazard", shortLabel: "!", color: "#ffda66" },
  { id: "note", label: "Note", shortLabel: "N", color: "#b8c8d0" },
];

const DEFAULT_BACKGROUND = undefined;

export function createId(prefix: string) {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${random}`;
}

export function createDefaultProject(): Project {
  return {
    version: 1,
    site: {
      name: "Template site",
      width: 256,
      height: 192,
      gridSize: 5,
      showGrid: true,
      snapToGrid: true,
      backgroundDataUrl: DEFAULT_BACKGROUND,
    },
    pins: [
      {
        id: "pin-start",
        label: "Site start",
        note: "Keep the entry clear for equipment delivery.",
        type: "access",
        x: 25,
        z: 160,
        createdAt: 0,
      },
      {
        id: "pin-staging",
        label: "Staging pad",
        note: "Level for tracks and trucks.",
        type: "stockpile",
        x: 102,
        z: 88,
        createdAt: 0,
      },
      {
        id: "pin-job",
        label: "North pad",
        note: "Main cut and fill.",
        type: "job",
        x: 190,
        z: 45,
        createdAt: 0,
      },
    ],
    updatedAt: Date.now(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteWithin(value: unknown, min: number, max: number, fallback: number) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function text(value: unknown, fallback: string, maxLength: number) {
  return typeof value === "string"
    ? value.trim().slice(0, maxLength) || fallback
    : fallback;
}

function isPinType(value: unknown): value is PinType {
  return PIN_TYPES.some((pinType) => pinType.id === value);
}

function parsePin(value: unknown, index: number): SitePin | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.x !== "number" ||
    !Number.isFinite(value.x) ||
    typeof value.z !== "number" ||
    !Number.isFinite(value.z)
  ) {
    return null;
  }

  return {
    id: text(value.id, `pin-${index}`, 80),
    label: text(value.label, "Untitled pin", 60),
    note:
      typeof value.note === "string" ? value.note.trim().slice(0, 400) : "",
    type: isPinType(value.type) ? value.type : "note",
    x: value.x,
    z: value.z,
    createdAt:
      typeof value.createdAt === "number" && Number.isFinite(value.createdAt)
        ? value.createdAt
        : Date.now(),
  };
}

function parseSite(value: unknown): SiteSettings {
  const defaults = createDefaultProject().site;
  if (!isRecord(value)) return defaults;

  const hasBackground =
    typeof value.backgroundDataUrl === "string" &&
    /^data:image\/(png|jpeg|webp);base64,/.test(value.backgroundDataUrl) &&
    value.backgroundDataUrl.length <= 8_000_000;

  return {
    name: text(value.name, defaults.name, 60),
    width: finiteWithin(value.width, MIN_SITE_SIZE, MAX_SITE_SIZE, defaults.width),
    height: finiteWithin(
      value.height,
      MIN_SITE_SIZE,
      MAX_SITE_SIZE,
      defaults.height,
    ),
    gridSize: finiteWithin(value.gridSize, 1, 100, defaults.gridSize),
    showGrid: typeof value.showGrid === "boolean" ? value.showGrid : true,
    snapToGrid: typeof value.snapToGrid === "boolean" ? value.snapToGrid : true,
    backgroundDataUrl: hasBackground
      ? (value.backgroundDataUrl as string)
      : undefined,
    backgroundName:
      hasBackground && typeof value.backgroundName === "string"
        ? text(value.backgroundName, "Site plan", 120)
        : undefined,
  };
}

export function parseProject(input: unknown): Project {
  if (!isRecord(input)) {
    throw new Error("This file does not contain a Dirt Map project.");
  }
  if (input.version !== 1) {
    throw new Error("This project was made by a newer version of Dirt Map.");
  }
  if (!Array.isArray(input.pins)) {
    throw new Error("The project is missing its map pins.");
  }

  const pins = input.pins
    .slice(0, 400)
    .map(parsePin)
    .filter((pin): pin is SitePin => pin !== null);

  return {
    version: 1,
    site: parseSite(input.site),
    pins,
    updatedAt:
      typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt)
        ? input.updatedAt
        : Date.now(),
  };
}

export function parseProjectText(source: string): Project {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error("That file is not valid JSON.");
  }
  return parseProject(parsed);
}

export function serializeProject(project: Project) {
  return JSON.stringify(
    { ...project, updatedAt: Date.now() },
    null,
    2,
  );
}

export function loadSavedProject(): Project {
  try {
    const saved = localStorage.getItem("dirt-map.project.v1");
    return saved ? parseProjectText(saved) : createDefaultProject();
  } catch {
    return createDefaultProject();
  }
}

export function saveProject(project: Project) {
  try {
    localStorage.setItem("dirt-map.project.v1", JSON.stringify(project));
  } catch {
    // The map still works when storage is unavailable or full.
  }
}
