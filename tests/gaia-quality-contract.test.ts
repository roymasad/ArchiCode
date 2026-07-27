import { describe, expect, it } from "vitest";
import {
  directWriteSourceAttributionInstructions,
  gaiaImplementationQualityInstructions,
  implementationStepReviewInstructions,
  orchestratorSystemInstructions,
  planningInstructions,
  projectScaffoldSafetyInstructions
} from "../src/main/providers";

describe("Gaia implementation quality contract", () => {
  it("sets the same product and engineering quality bar during planning and coding", () => {
    const planning = `${orchestratorSystemInstructions("planning")} ${planningInstructions(false)}`;
    const coding = orchestratorSystemInstructions("coding");

    for (const prompt of [planning, coding, gaiaImplementationQualityInstructions]) {
      expect(prompt).toContain("pragmatic senior software engineer");
      expect(prompt).toContain("polished by default");
      expect(prompt).toContain("accessible semantics and interaction states");
      expect(prompt).toContain("Avoid lazy shortcuts");
      expect(prompt).toContain("Avoid over-engineering");
    }
  });

  it("makes checkpoint review enforce UI/UX and proportionate architecture", () => {
    const review = `${orchestratorSystemInstructions("review", "Review implementation todo \"Landing page\"")} ${implementationStepReviewInstructions}`;

    expect(review).toContain("do not accept a merely compiling bare scaffold");
    expect(review).toContain("responsive, and accessible experience");
    expect(review).toContain("no lazy shortcuts or unfinished stubs");
    expect(review).toContain("no speculative abstractions or dependencies");
    expect(review).toContain("Verify integration, not only file existence");
    expect(review).toContain("broad ignore rules");
    expect(review).toContain("portable, runnable setup proportionate to the task");
    expect(review).toContain("contradictory active/navigation states");
    expect(review).toContain("product copy that exposes implementation/scaffold/template internals");
  });

  it("keeps planning and coding stack-neutral and cross-platform", () => {
    const planning = planningInstructions(false);

    expect(planning).toContain("Prefer the project's existing test stack");
    expect(planning).toContain("same self-contained task packet");
    expect(planning).toContain("portable across the project's supported host platforms");
    expect(gaiaImplementationQualityInstructions).toContain("tool-native commands");
    expect(gaiaImplementationQualityInstructions).toContain("Wire every added style");
  });

  it("states the direct-write summary location unambiguously", () => {
    expect(directWriteSourceAttributionInstructions).toContain("top-level summary");
    expect(directWriteSourceAttributionInstructions).toContain("archicodePatch.summary");
    expect(directWriteSourceAttributionInstructions).toContain("do not nest it inside runSummary");
  });

  it("uses one non-destructive scaffold contract during planning and coding", () => {
    const planning = `${orchestratorSystemInstructions("planning")} ${planningInstructions(false)}`;
    const coding = orchestratorSystemInstructions("coding");

    for (const prompt of [planning, coding, projectScaffoldSafetyInstructions]) {
      expect(prompt).toContain(".archicode as harness-owned control state");
      expect(prompt).toContain("Never plan or execute a framework generator");
      expect(prompt).toContain("exact harness-allocated staging directory");
      expect(prompt).toContain("archicode_project_merge_scaffold");
      expect(prompt).toContain("nested generated root");
      expect(prompt).toContain("Do not shell-copy, shell-move, or shell-delete");
      expect(prompt).toContain("removes the fresh top-level staging ancestor itself");
    }
  });
});
