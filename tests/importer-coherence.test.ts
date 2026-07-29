import { describe, expect, it } from "vitest";
import { lintedEdgeLabel, meaningfulAcceptanceCriteria } from "../src/main/importer/coherence";

describe("edge label lint", () => {
  it("rejects labels ending mid-thought", () => {
    expect(lintedEdgeLabel("accesses trusted device contacts through")).toBeNull();
    expect(lintedEdgeLabel("renders state from")).toBeNull();
    expect(lintedEdgeLabel("syncs backups to")).toBeNull();
    expect(lintedEdgeLabel("validates and")).toBeNull();
    expect(lintedEdgeLabel("  ")).toBeNull();
  });

  it("rejects generic plumbing labels even when they include counts", () => {
    expect(lintedEdgeLabel("dependency (143)")).toBeNull();
    expect(lintedEdgeLabel("imports")).toBeNull();
    expect(lintedEdgeLabel("depends on (4)")).toBeNull();
  });

  it("keeps complete phrases and trims punctuation", () => {
    expect(lintedEdgeLabel("requests report APIs over HTTP")).toBe("requests report APIs over HTTP");
    expect(lintedEdgeLabel("loads validated reports.")).toBe("loads validated reports");
    expect(lintedEdgeLabel("checks entitlement and reserves usage")).toBe("checks entitlement and reserves usage");
  });
});

describe("imported acceptance criteria", () => {
  it("keeps source-specific checks and removes architecture boilerplate", () => {
    expect(meaningfulAcceptanceCriteria([
      "Settings_write atomically replaces the configured htoprc file",
      "Settings responsibilities are represented by current source files",
      "Settings relationships and data flow are visible in the map",
      "Future changes to Settings can be verified against existing project commands"
    ])).toEqual(["Settings_write atomically replaces the configured htoprc file"]);
  });
});
