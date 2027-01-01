# Telemetry protocol

The browser host receives JSON from the bundled bridge or another trusted
sender. Coordinates are site meters.

## Full packet

```json
{
  "session": {
    "id": "map-session-id",
    "mapName": "North quarry",
    "gameBuild": 27535554,
    "modVersion": "0.6.3"
  },
  "players": [
    {
      "id": "player-1",
      "name": "You",
      "x": 142.5,
      "z": 88.2,
      "heading": 135,
      "isSelf": true
    }
  ],
  "machines": [
    {
      "id": "machine-1",
      "name": "D8 dozer",
      "kind": "dozer",
      "color": "#e5c168",
      "x": 135,
      "z": 92,
      "heading": 90,
      "speed": 1.8,
      "driverId": "player-1"
    }
  ],
  "jobs": [
    {
      "id": "job-1",
      "name": "Level the car park",
      "sheet": 1,
      "material": "dirt",
      "x": 610,
      "z": 420,
      "width": 60,
      "length": 26,
      "yaw": 18,
      "done": false,
      "progress": 0.35
    }
  ],
  "gradingSticks": [
    {
      "id": "stick-1",
      "label": "North grade",
      "x": 152,
      "z": 76,
      "heading": 345,
      "gradeOffset": 0.03
    }
  ],
  "terrain": {
    "originX": 0,
    "originZ": 0,
    "cellSize": 10,
    "width": 26,
    "height": 20,
    "revision": 12,
    "ledger": {
      "dirt": 18.4,
      "gravel": 11.6
    },
    "samples": [
      {
        "id": "64:63",
        "x": 516,
        "z": 508,
        "height": 31.7,
        "material": "dirt"
      }
    ],
    "changes": [
      {
        "id": "12:9",
        "x": 125,
        "z": 95,
        "material": "dirt",
        "cutM3": 2.7,
        "fillM3": 0,
        "deltaHeight": -0.27
      }
    ]
  }
}
```

All top-level collections except `session` are optional after the first packet.
The host merges records by `id`, so terrain senders should send changed cells
only.

## Lifecycle

- Send a session heartbeat at least every 2.5 seconds while a site is loaded.
- The host changes a session to waiting after 2.5 seconds without a heartbeat.
- Send `{"session": null}` to clear immediately.
- A changed `session.id` clears old players, machines, grading sticks, and
  terrain changes.

## Limits

- body: 2 MB
- players: 64
- machines: 128
- grading sticks: 64
- mission records: 128
- terrain changes: 5,000 per request, 50,000 retained
- surface samples: 5,000 per request, 70,000 retained
- terrain grid dimensions: 4,096 cells each

Invalid records reject the complete request with HTTP 400.
