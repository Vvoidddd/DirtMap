import {
  bearing,
  compassDirection,
  distance,
  fitCamera,
  formatDistance,
  rotatedHalfExtents,
  snapPoint,
  worldToScreen,
  zoomAround,
} from "./geometry";

describe("site geometry", () => {
  it("calculates distance and bearing with north at the top of the map", () => {
    expect(distance({ x: 10, z: 10 }, { x: 13, z: 14 })).toBe(5);
    expect(bearing({ x: 0, z: 0 }, { x: 0, z: -10 })).toBe(0);
    expect(bearing({ x: 0, z: 0 }, { x: 10, z: 0 })).toBe(90);
    expect(bearing({ x: 0, z: 0 }, { x: 0, z: 10 })).toBe(180);
    expect(bearing({ x: 0, z: 0 }, { x: -10, z: 0 })).toBe(270);
  });

  it("turns a bearing into an understandable compass direction", () => {
    expect(compassDirection(0)).toBe("N");
    expect(compassDirection(44)).toBe("NE");
    expect(compassDirection(179)).toBe("S");
    expect(compassDirection(359)).toBe("N");
  });

  it("fits a 256 by 192 meter site into the viewport", () => {
    const camera = fitCamera(256, 192, { width: 1000, height: 700 }, 50);
    expect(camera.x).toBe(128);
    expect(camera.z).toBe(96);
    expect(camera.zoom).toBeCloseTo(3.125);
    expect(worldToScreen({ x: 128, z: 96 }, camera, {
      width: 1000,
      height: 700,
    })).toEqual({ x: 500, y: 350 });
  });

  it("keeps the world point under the pointer fixed while zooming", () => {
    const viewport = { width: 800, height: 600 };
    const camera = { x: 128, z: 96, zoom: 2 };
    const pointer = { x: 270, y: 185 };
    const before = {
      x: camera.x + (pointer.x - viewport.width / 2) / camera.zoom,
      z: camera.z + (pointer.y - viewport.height / 2) / camera.zoom,
    };
    const zoomed = zoomAround(camera, pointer, viewport, 4);
    const after = {
      x: zoomed.x + (pointer.x - viewport.width / 2) / zoomed.zoom,
      z: zoomed.z + (pointer.y - viewport.height / 2) / zoomed.zoom,
    };

    expect(after.x).toBeCloseTo(before.x);
    expect(after.z).toBeCloseTo(before.z);
  });

  it("snaps placement points to the configured site grid", () => {
    expect(snapPoint({ x: 13.2, z: 18.9 }, 5, true)).toEqual({
      x: 15,
      z: 20,
    });
    expect(snapPoint({ x: 13.2, z: 18.9 }, 5, false)).toEqual({
      x: 13.2,
      z: 18.9,
    });
  });

  it("formats useful distances at every map scale", () => {
    expect(formatDistance(0.42)).toBe("42 cm");
    expect(formatDistance(5.24)).toBe("5.2 m");
    expect(formatDistance(52.4)).toBe("52 m");
    expect(formatDistance(1240)).toBe("1.24 km");
  });

  it("keeps mission labels attached to the rotated mission footprint", () => {
    expect(
      rotatedHalfExtents({ width: 8, length: 60, yaw: 90 }, 1),
    ).toEqual({ x: 30, y: 4 });
    expect(
      rotatedHalfExtents({ width: 8, length: 60, yaw: 0 }, 2),
    ).toEqual({ x: 8, y: 60 });
  });
});
