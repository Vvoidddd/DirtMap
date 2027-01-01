import { useEffect, useMemo, useState } from "react";
import type {
  FeedStatus,
  GradingStick,
  Machine,
  Player,
  SiteTelemetry,
  TerrainChange,
} from "../types";

const DEMO_PLAYERS: Player[] = [
  {
    id: "demo-you",
    name: "You",
    x: 76,
    z: 132,
    heading: 28,
    color: "#f2a93b",
    isSelf: true,
    updatedAt: Date.now(),
  },
  {
    id: "demo-jules",
    name: "Jules",
    x: 166,
    z: 78,
    heading: 340,
    color: "#e26d4f",
    updatedAt: Date.now(),
  },
  {
    id: "demo-mika",
    name: "Mika",
    x: 205,
    z: 116,
    heading: 210,
    color: "#9ab779",
    updatedAt: Date.now(),
  },
  {
    id: "demo-deon",
    name: "Deon",
    x: 114,
    z: 56,
    heading: 112,
    color: "#91b5c4",
    updatedAt: Date.now(),
  },
];

const DEMO_TERRAIN_BASE: TerrainChange[] = [
  { id: "12:9", x: 122, z: 96, cutM3: 2.4, fillM3: 0, deltaHeight: -0.22, material: "topsoil", updatedAt: 0 },
  { id: "13:9", x: 132, z: 96, cutM3: 3.1, fillM3: 0, deltaHeight: -0.31, material: "dirt", updatedAt: 0 },
  { id: "14:9", x: 142, z: 96, cutM3: 1.8, fillM3: 0, deltaHeight: -0.18, material: "dirt", updatedAt: 0 },
  { id: "13:10", x: 132, z: 106, cutM3: 2.6, fillM3: 0, deltaHeight: -0.26, material: "dirt", updatedAt: 0 },
  { id: "16:6", x: 162, z: 66, cutM3: 0, fillM3: 2.2, deltaHeight: 0.22, material: "gravel", updatedAt: 0 },
  { id: "17:6", x: 172, z: 66, cutM3: 0, fillM3: 3.5, deltaHeight: 0.35, material: "gravel", updatedAt: 0 },
  { id: "18:6", x: 182, z: 66, cutM3: 0, fillM3: 2.8, deltaHeight: 0.28, material: "gravel", updatedAt: 0 },
  { id: "17:7", x: 172, z: 76, cutM3: 0, fillM3: 1.7, deltaHeight: 0.17, material: "gravel", updatedAt: 0 },
];

const DEMO_SURFACE_SAMPLES = (() => {
  const columns = 33;
  const rows = 25;
  return Array.from({ length: columns * rows }, (_, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = (column / (columns - 1)) * 256;
    const z = (row / (rows - 1)) * 192;
    const hill =
      Math.sin(column * 0.34) * 2.6 +
      Math.cos(row * 0.29) * 2.1 +
      Math.sin((column + row) * 0.16) * 1.2;
    let material = "dirt";
    if (x > 74 && x < 160 && z > 44 && z < 114) material = "grass";
    if (x > 165 && z < 78) material = "gravel";
    if (z > 140 && x > 110 && x < 218) material = "topsoil";
    if (x > 208 && z > 118) material = "clay";
    if (hill > 4.5) material = "rock";
    return {
      id: `${column}:${row}`,
      x,
      z,
      height: 18 + hill,
      material,
    };
  });
})();

function emptyTelemetry(): SiteTelemetry {
  return {
    session: null,
    machines: [],
    gradingSticks: [],
    jobs: [],
    terrain: {
      originX: 0,
      originZ: 0,
      cellSize: 10,
      width: 26,
      height: 20,
      revision: 0,
      changes: [],
      samples: [],
      ledger: {},
    },
  };
}

function demoTelemetry(elapsed: number): SiteTelemetry {
  const phase = elapsed / 8000;
  const machines: Machine[] = [
    {
      id: "demo-d8",
      name: "D8 dozer",
      kind: "dozer",
      color: "#e5c168",
      x: 128 + Math.cos(phase) * 12,
      z: 98 + Math.sin(phase) * 7,
      heading: ((phase * 180) / Math.PI + 90) % 360,
      speed: 2.4,
      driverId: "demo-jules",
      updatedAt: Date.now(),
    },
    {
      id: "demo-kx",
      name: "KX080 excavator",
      kind: "excavator",
      color: "#d98348",
      x: 177 + Math.sin(phase * 0.7) * 4,
      z: 69 + Math.cos(phase * 0.7) * 3,
      heading: 312,
      speed: 0.2,
      driverId: "demo-mika",
      updatedAt: Date.now(),
    },
  ];
  const gradingSticks: GradingStick[] = [
    {
      id: "demo-stick-a",
      label: "North grade",
      x: 167,
      z: 72,
      heading: 345,
      gradeOffset: Math.sin(phase) * 0.025,
      updatedAt: Date.now(),
    },
    {
      id: "demo-stick-b",
      label: "Pad control",
      x: 94,
      z: 104,
      heading: 92,
      gradeOffset: -0.04,
      updatedAt: Date.now(),
    },
  ];

  return {
    session: {
      id: "demo",
      mapName: "Template site",
      gameBuild: 27535554,
      modVersion: "demo",
      capturedAt: Date.now(),
    },
    machines,
    gradingSticks,
    jobs: [
      {
        id: "demo-job-1",
        name: "Level the car park",
        sheet: 1,
        material: "dirt",
        x: 100,
        z: 96,
        width: 60,
        length: 26,
        yaw: 18,
        done: false,
        progress: 0.35,
        updatedAt: Date.now(),
      },
      {
        id: "demo-job-2",
        name: "Firebreak",
        sheet: 2,
        material: "duff",
        x: 172,
        z: 62,
        width: 80,
        length: 12,
        yaw: 335,
        done: true,
        progress: 1,
        updatedAt: Date.now(),
      },
      {
        id: "demo-job-3",
        name: "North ramp",
        sheet: 3,
        material: "gravel",
        x: 194,
        z: 122,
        width: 30,
        length: 44,
        yaw: 48,
        done: false,
        progress: 0.1,
        updatedAt: Date.now(),
      },
    ],
    terrain: {
      originX: 0,
      originZ: 0,
      cellSize: 10,
      width: 26,
      height: 20,
      revision: Math.floor(elapsed / 1000),
      changes: DEMO_TERRAIN_BASE.map((change, index) => ({
        ...change,
        cutM3:
          change.cutM3 > 0
            ? change.cutM3 + Math.sin(phase + index) * 0.18
            : 0,
        updatedAt: Date.now(),
      })),
      samples: DEMO_SURFACE_SAMPLES,
      ledger: {
        dirt: 18.4,
        gravel: 11.6,
        topsoil: 6.2,
      },
    },
  };
}

function isPlayerArray(value: unknown): value is Player[] {
  return (
    Array.isArray(value) &&
    value.every(
      (player) =>
        typeof player === "object" &&
        player !== null &&
        typeof (player as Player).id === "string" &&
        typeof (player as Player).x === "number" &&
        typeof (player as Player).z === "number",
    )
  );
}

function moveDemoPlayers(players: Player[], elapsed: number): Player[] {
  return players.map((player, index) => {
    const phase = elapsed / (18_000 + index * 2_500) + index * 1.7;
    const radius = 21 + index * 5;
    const baseX = [76, 166, 205, 114][index] ?? 100;
    const baseZ = [132, 78, 116, 56][index] ?? 100;
    const x = baseX + Math.sin(phase) * radius;
    const z = baseZ + Math.cos(phase * 1.3) * radius * 0.55;
    const heading =
      ((Math.atan2(
        Math.cos(phase) * radius,
        Math.sin(phase * 1.3) * radius * 0.55,
      ) *
        180) /
        Math.PI +
        360) %
      360;
    return { ...player, x, z, heading: (heading + 90) % 360 };
  });
}

export function usePositionFeed() {
  const [status, setStatus] = useState<FeedStatus>("connecting");
  const [livePlayers, setLivePlayers] = useState<Player[]>([]);
  const [liveTelemetry, setLiveTelemetry] =
    useState<SiteTelemetry>(emptyTelemetry);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const events = new EventSource("/api/events");

    events.onopen = () => setStatus("live");
    events.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data) as {
          type?: string;
          players?: unknown;
        };
        if (payload.type === "snapshot" && isPlayerArray(payload.players)) {
          setLivePlayers(payload.players);
          const telemetry = (payload as { telemetry?: SiteTelemetry }).telemetry;
          if (telemetry && typeof telemetry === "object") {
            setLiveTelemetry({
              ...emptyTelemetry(),
              ...telemetry,
              terrain: {
                ...emptyTelemetry().terrain,
                ...telemetry.terrain,
                samples: Array.isArray(telemetry.terrain?.samples)
                  ? telemetry.terrain.samples
                  : [],
              },
            });
          }
          setStatus("live");
        }
      } catch {
        // Ignore malformed events and wait for the next valid snapshot.
      }
    };
    events.onerror = () => {
      if (events.readyState !== EventSource.CLOSED) {
        setStatus("demo");
      } else {
        setStatus("demo");
      }
    };

    return () => events.close();
  }, []);

  useEffect(() => {
    if (status === "live") return;
    const startedAt = Date.now();
    const timer = window.setInterval(
      () => setElapsed(Date.now() - startedAt),
      80,
    );
    return () => window.clearInterval(timer);
  }, [status]);

  const players = useMemo(() => {
    if (status === "live") return livePlayers;
    return moveDemoPlayers(DEMO_PLAYERS, elapsed);
  }, [elapsed, livePlayers, status]);

  const telemetry = useMemo(
    () => (status === "live" ? liveTelemetry : demoTelemetry(elapsed)),
    [elapsed, liveTelemetry, status],
  );

  return { players, status, telemetry };
}
