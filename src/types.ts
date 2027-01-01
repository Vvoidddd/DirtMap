export type Point = {
  x: number;
  z: number;
};

export type ScreenPoint = {
  x: number;
  y: number;
};

export type Player = Point & {
  id: string;
  name: string;
  color: string;
  heading: number;
  isSelf?: boolean;
  updatedAt: number;
};

export type Machine = Point & {
  id: string;
  name: string;
  kind: string;
  color: string;
  heading: number;
  speed: number;
  driverId?: string;
  updatedAt: number;
};

export type GradingStick = Point & {
  id: string;
  label: string;
  heading: number;
  gradeOffset: number;
  updatedAt: number;
};

export type TerrainChange = Point & {
  id: string;
  material: string;
  cutM3: number;
  fillM3: number;
  deltaHeight: number;
  updatedAt: number;
};

export type TerrainSample = Point & {
  id: string;
  material: string;
  height: number;
};

export type SiteJob = Point & {
  id: string;
  name: string;
  sheet: number;
  material: string;
  width: number;
  length: number;
  yaw: number;
  done: boolean;
  progress: number;
  updatedAt: number;
};

export type SiteTelemetry = {
  session: {
    id: string;
    mapName: string;
    gameBuild: number;
    modVersion: string;
    capturedAt: number;
  } | null;
  machines: Machine[];
  gradingSticks: GradingStick[];
  jobs: SiteJob[];
  terrain: {
    originX: number;
    originZ: number;
    cellSize: number;
    width: number;
    height: number;
    revision: number;
    changes: TerrainChange[];
    samples: TerrainSample[];
    ledger: Record<string, number>;
  };
};

export type PinType = "stockpile" | "job" | "access" | "hazard" | "note";

export type SitePin = Point & {
  id: string;
  label: string;
  note: string;
  type: PinType;
  createdAt: number;
};

export type SiteSettings = {
  name: string;
  width: number;
  height: number;
  gridSize: number;
  showGrid: boolean;
  snapToGrid: boolean;
  backgroundDataUrl?: string;
  backgroundName?: string;
};

export type Project = {
  version: 1;
  site: SiteSettings;
  pins: SitePin[];
  updatedAt: number;
};

export type Viewport = {
  width: number;
  height: number;
};

export type Camera = Point & {
  zoom: number;
};

export type Tool = "select" | "pin" | "measure" | "self";

export type FeedStatus = "connecting" | "live" | "demo";
