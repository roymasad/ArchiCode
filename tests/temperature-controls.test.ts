import { describe, expect, it } from "vitest";
import {
  inferModelCapabilityProfile,
  phasePolicyText,
  resolvePhaseModelPolicy
} from "../src/main/providers";
import { buildAnthropicCompatibleBody } from "../src/main/providers/anthropic";
import {
  buildOpenAICompatibleBody,
  buildOpenAIResearchChatCompletionsBody,
  buildOpenAIResearchResponsesBody,
  buildOpenAIResponsesBody
} from "../src/main/providers/openai";
import { createSeedProject } from "../src/shared/fixtures";
import { defaultPhaseModelPolicies, defaultSubagentModelPolicies } from "../src/shared/schema";
import { requestTemperature, temperatureControlForProvider } from "../src/shared/temperatureControls";

describe("provider-aware temperature controls", () => {
  it("defaults new phase and subagent policies to an omitted provider temperature", () => {
    expect(defaultPhaseModelPolicies.planning.temperature).toBeUndefined();
    expect(defaultPhaseModelPolicies.coding.temperature).toBeUndefined();
    expect(defaultSubagentModelPolicies.sherlock.temperature).toBeUndefined();
  });

  it("marks local CLIs unsupported without placing a fake temperature in their policy prompt", () => {
    const provider = createSeedProject("/tmp/archicode").project.settings.providers.find((item) => item.kind === "codex-local")!;
    const policy = { ...resolvePhaseModelPolicy(provider, "coding"), temperature: 0.4 };
    const profile = inferModelCapabilityProfile(provider, policy.modelOverride);

    expect(temperatureControlForProvider(provider, policy).mode).toBe("unsupported");
    expect(requestTemperature(provider, policy)).toBeUndefined();
    expect(phasePolicyText("coding", policy, profile)).not.toContain("- temperature:");
  });

  it("sends an explicit temperature through every OpenAI-compatible API request shape", async () => {
    const seed = createSeedProject("/tmp/archicode").project.settings.providers.find((item) => item.kind === "openai-compatible")!;
    const provider = { ...seed, model: "gpt-4.1" };
    const policy = {
      ...resolvePhaseModelPolicy(provider, "brainstorming"),
      reasoningMode: "off" as const,
      temperature: 0.4
    };
    const researchOptions = {
      scopeContext: "{}",
      messages: [],
      webSearchEnabled: false
    };

    expect(buildOpenAICompatibleBody(provider, "{}", "Explain", false, "brainstorming", policy).temperature).toBe(0.4);
    expect(buildOpenAIResponsesBody(provider, "{}", "Explain", false, "brainstorming", policy).temperature).toBe(0.4);
    expect((await buildOpenAIResearchChatCompletionsBody(provider, "Explain", researchOptions, policy)).temperature).toBe(0.4);
    expect((await buildOpenAIResearchResponsesBody(provider, "Explain", researchOptions, policy)).temperature).toBe(0.4);
  });

  it("keeps OpenAI reasoning models on provider-default sampling", () => {
    const provider = createSeedProject("/tmp/archicode").project.settings.providers.find((item) => item.kind === "openai-compatible")!;
    const policy = {
      ...resolvePhaseModelPolicy(provider, "coding"),
      temperature: 0.4
    };

    expect(temperatureControlForProvider(provider, policy).mode).toBe("default");
    expect(buildOpenAICompatibleBody(provider, "{}", "Code", false, "coding", policy).temperature).toBeUndefined();
    expect(buildOpenAIResponsesBody(provider, "{}", "Code", false, "coding", policy).temperature).toBeUndefined();
  });

  it("allows older Claude sampling only with thinking off and locks newer Claude models", () => {
    const seed = createSeedProject("/tmp/archicode").project.settings.providers.find((item) => item.kind === "anthropic-compatible")!;
    const olderProvider = { ...seed, model: "claude-sonnet-4-6" };
    const thinkingPolicy = {
      ...resolvePhaseModelPolicy(olderProvider, "planning"),
      temperature: 0.4
    };
    const samplingPolicy = {
      ...thinkingPolicy,
      reasoningMode: "off" as const
    };
    const newerProvider = { ...seed, model: "claude-sonnet-5" };

    expect(temperatureControlForProvider(olderProvider, thinkingPolicy).mode).toBe("default");
    expect(buildAnthropicCompatibleBody(olderProvider, "{}", "Plan", false, "planning", thinkingPolicy).temperature).toBeUndefined();
    expect(temperatureControlForProvider(olderProvider, samplingPolicy).mode).toBe("configurable");
    expect(buildAnthropicCompatibleBody(olderProvider, "{}", "Plan", false, "planning", samplingPolicy).temperature).toBe(0.4);
    expect(temperatureControlForProvider(newerProvider, samplingPolicy).mode).toBe("default");
    expect(buildAnthropicCompatibleBody(newerProvider, "{}", "Plan", false, "planning", samplingPolicy).temperature).toBeUndefined();
  });
});
