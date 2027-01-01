import {
  createDefaultProject,
  parseProject,
  parseProjectText,
  serializeProject,
} from "./project";

describe("saved projects", () => {
  it("creates a usable map with a few placement pins", () => {
    const project = createDefaultProject();
    expect(project.version).toBe(1);
    expect(project.site.width).toBe(256);
    expect(project.site.height).toBe(192);
    expect(project.pins.length).toBeGreaterThan(0);
  });

  it("round-trips its own serialized project", () => {
    const original = createDefaultProject();
    original.site.name = "North quarry";
    original.pins[0].note = "Keep this entrance clear";
    const parsed = parseProjectText(serializeProject(original));

    expect(parsed.site.name).toBe("North quarry");
    expect(parsed.pins[0].note).toBe("Keep this entrance clear");
  });

  it("clamps site limits and rejects bad or unsafe pin records", () => {
    const parsed = parseProject({
      version: 1,
      site: {
        name: "  Big site  ",
        width: 9_000,
        height: 2,
        gridSize: -20,
        backgroundDataUrl: "javascript:alert(1)",
      },
      pins: [
        { id: "ok", label: "Pad", x: 10, z: 20, type: "job" },
        { id: "bad", label: "Bad", x: "10", z: 20 },
        { id: "bad-type", label: "Note", x: 5, z: 6, type: "anything" },
      ],
    });

    expect(parsed.site.name).toBe("Big site");
    expect(parsed.site.width).toBe(1024);
    expect(parsed.site.height).toBe(40);
    expect(parsed.site.gridSize).toBe(1);
    expect(parsed.site.backgroundDataUrl).toBeUndefined();
    expect(parsed.pins).toHaveLength(2);
    expect(parsed.pins[1].type).toBe("note");
  });

  it("explains invalid JSON and unsupported project versions", () => {
    expect(() => parseProjectText("{not json")).toThrow("not valid JSON");
    expect(() => parseProject({ version: 2, pins: [] })).toThrow(
      "newer version",
    );
  });
});
