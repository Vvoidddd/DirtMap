import type { Camera, Point, ScreenPoint, SiteJob, Viewport } from "../types";

export const MIN_SITE_SIZE = 40;
export const MAX_SITE_SIZE = 4096;
export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 24;

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function distance(a: Point, b: Point) {
  return Math.hypot(b.x - a.x, b.z - a.z);
}

/** Degrees clockwise from north, where north is the top of the site (-Z). */
export function bearing(a: Point, b: Point) {
  const degrees = (Math.atan2(b.x - a.x, -(b.z - a.z)) * 180) / Math.PI;
  return (degrees + 360) % 360;
}

const COMPASS_POINTS = [
  "N",
  "NE",
  "E",
  "SE",
  "S",
  "SW",
  "W",
  "NW",
] as const;

export function compassDirection(degrees: number) {
  return COMPASS_POINTS[Math.round(((degrees % 360) + 360) % 360 / 45) % 8];
}

export function formatDistance(meters: number) {
  if (meters < 1) return `${Math.round(meters * 100)} cm`;
  if (meters < 1000) return `${meters.toFixed(meters < 10 ? 1 : 0)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

export function formatCoordinates(point: Point) {
  return `${point.x.toFixed(1)}, ${point.z.toFixed(1)}`;
}

export function fitCamera(
  siteWidth: number,
  siteHeight: number,
  viewport: Viewport,
  padding = 56,
): Camera {
  const usableWidth = Math.max(1, viewport.width - padding * 2);
  const usableHeight = Math.max(1, viewport.height - padding * 2);
  const zoom = clamp(
    Math.min(usableWidth / siteWidth, usableHeight / siteHeight),
    MIN_ZOOM,
    MAX_ZOOM,
  );

  return { x: siteWidth / 2, z: siteHeight / 2, zoom };
}

export function clampCamera(
  camera: Camera,
  siteWidth: number,
  siteHeight: number,
): Camera {
  return {
    ...camera,
    x: clamp(camera.x, -siteWidth * 0.15, siteWidth * 1.15),
    z: clamp(camera.z, -siteHeight * 0.15, siteHeight * 1.15),
    zoom: clamp(camera.zoom, MIN_ZOOM, MAX_ZOOM),
  };
}

export function worldToScreen(
  point: Point,
  camera: Camera,
  viewport: Viewport,
): ScreenPoint {
  return {
    x: viewport.width / 2 + (point.x - camera.x) * camera.zoom,
    y: viewport.height / 2 + (point.z - camera.z) * camera.zoom,
  };
}

export function screenToWorld(
  screen: ScreenPoint,
  camera: Camera,
  viewport: Viewport,
): Point {
  return {
    x: camera.x + (screen.x - viewport.width / 2) / camera.zoom,
    z: camera.z + (screen.y - viewport.height / 2) / camera.zoom,
  };
}

export function zoomAround(
  camera: Camera,
  screen: ScreenPoint,
  viewport: Viewport,
  nextZoom: number,
): Camera {
  const worldUnderPointer = screenToWorld(screen, camera, viewport);
  const zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
  return {
    x: worldUnderPointer.x - (screen.x - viewport.width / 2) / zoom,
    z: worldUnderPointer.z - (screen.y - viewport.height / 2) / zoom,
    zoom,
  };
}

export function snapPoint(point: Point, gridSize: number, enabled: boolean): Point {
  if (!enabled || gridSize <= 0) return point;
  return {
    x: Math.round(point.x / gridSize) * gridSize,
    z: Math.round(point.z / gridSize) * gridSize,
  };
}

export function scaleBar(camera: Camera, maxPixels = 130) {
  const targetMeters = maxPixels / camera.zoom;
  const power = 10 ** Math.floor(Math.log10(targetMeters));
  const normalized = targetMeters / power;
  const niceFactor = normalized >= 5 ? 5 : normalized >= 2 ? 2 : 1;
  const meters = niceFactor * power;

  return { meters, pixels: meters * camera.zoom };
}

export function rotatedHalfExtents(
  job: Pick<SiteJob, "width" | "length" | "yaw">,
  zoom: number,
) {
  const angle = (job.yaw * Math.PI) / 180;
  const rawCosine = Math.abs(Math.cos(angle));
  const rawSine = Math.abs(Math.sin(angle));
  const cosine = rawCosine < 1e-12 ? 0 : rawCosine;
  const sine = rawSine < 1e-12 ? 0 : rawSine;
  const halfWidth = job.width * 0.5;
  const halfLength = job.length * 0.5;
  return {
    x: (halfWidth * cosine + halfLength * sine) * zoom,
    y: (halfWidth * sine + halfLength * cosine) * zoom,
  };
}

export function pointerToCanvasPoint(
  event: { clientX: number; clientY: number },
  canvas: HTMLCanvasElement,
): ScreenPoint {
  const rect = canvas.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
  };
}
