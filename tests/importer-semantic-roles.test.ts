import { describe, expect, it } from "vitest";
import {
  PROVIDER_SEMANTIC_LENS_IDS,
  SEMANTIC_LENS_ROLE_CONTRACTS,
  hasDirectedRolePath,
  isSemanticNodeType,
  semanticLensIdForPerspective,
  semanticRoleFamily
} from "../src/main/importer/semanticRoles";

describe("importer semantic role contracts", () => {
  it("keeps every provider lens role in one canonical, fully classified registry", () => {
    expect(Object.keys(SEMANTIC_LENS_ROLE_CONTRACTS)).toEqual(PROVIDER_SEMANTIC_LENS_IDS);
    for (const lensId of PROVIDER_SEMANTIC_LENS_IDS) {
      for (const type of Object.keys(SEMANTIC_LENS_ROLE_CONTRACTS[lensId].roleFamilies)) {
        expect(isSemanticNodeType(lensId, type)).toBe(true);
        expect(semanticRoleFamily(lensId, type)).toBeTruthy();
      }
    }
  });

  it("uses exact canonical meanings instead of overlapping keyword aliases", () => {
    expect(semanticRoleFamily("infrastructure", "hosting")).toBe("runtime");
    expect(semanticRoleFamily("infrastructure", "managed-resource")).toBe("runtime");
    expect(semanticRoleFamily("infrastructure", "host")).toBeUndefined();
    expect(semanticRoleFamily("data", "data-state")).toBe("state");
    expect(semanticRoleFamily("data", "data-store")).toBe("store");
    expect(semanticRoleFamily("data", "data-sync")).toBe("movement");
    expect(semanticRoleFamily("data", "migration")).toBe("movement");
    expect(semanticRoleFamily("user-journey", "actor")).toBe("actor");
    expect(semanticRoleFamily("user-journey", "trigger")).toBe("initiation");
  });

  it("maps emitted perspective kinds back to the same role contracts", () => {
    expect(semanticLensIdForPerspective("product-capabilities")).toBe("functional");
    expect(semanticLensIdForPerspective("user-journeys")).toBe("user-journey");
    expect(semanticLensIdForPerspective("runtime-integrations")).toBe("runtime");
    expect(semanticLensIdForPerspective("data-persistence")).toBe("data");
    expect(semanticLensIdForPerspective("cloud-infrastructure")).toBe("infrastructure");
    expect(semanticLensIdForPerspective("modules-components")).toBe("code");
  });

  it("accepts declared hosting targets only when a directed delivery path reaches them", () => {
    const nodes = [
      { id: "artifact", type: "build-artifact" },
      { id: "hosting", type: "hosting" },
      { id: "managed", type: "managed-resource" }
    ];
    expect(hasDirectedRolePath({
      lensId: "infrastructure",
      nodes,
      edges: [{ source: "artifact", target: "hosting" }],
      sourceFamilies: new Set(["artifact"]),
      targetFamilies: new Set(["runtime", "boundary"])
    })).toBe(true);
    expect(hasDirectedRolePath({
      lensId: "infrastructure",
      nodes,
      edges: [{ source: "hosting", target: "artifact" }],
      sourceFamilies: new Set(["artifact"]),
      targetFamilies: new Set(["runtime", "boundary"])
    })).toBe(false);
  });
});
