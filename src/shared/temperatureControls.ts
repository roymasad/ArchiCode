import type { PhaseModelPolicy, ProjectSettings } from "./schema";

type Provider = ProjectSettings["providers"][number];
type ProviderKind = Provider["kind"];

export const PROVIDER_DEFAULT_TEMPERATURE_VALUE = "__provider_default_temperature__";

export type TemperatureControl =
  | {
      mode: "configurable";
      min: number;
      max: number;
      step: number;
      hint: string;
    }
  | {
      mode: "default";
      hint: string;
    }
  | {
      mode: "unsupported";
      hint: string;
    };

const localProviderKinds = new Set<ProviderKind>([
  "codex-local",
  "claude-local",
  "opencode-local",
  "antigravity-local",
  "grok-local",
  "kimi-local"
]);

function normalizedModel(model: string | undefined): string {
  return (model ?? "").trim().toLowerCase();
}

export function isAnthropicModel(model: string | undefined): boolean {
  return normalizedModel(model).includes("claude");
}

export function anthropicModelSupportsThinking(model: string | undefined): boolean {
  const normalized = normalizedModel(model);
  return normalized.includes("claude") && (
    normalized.includes("sonnet-5") ||
    normalized.includes("opus-5") ||
    normalized.includes("fable-5") ||
    normalized.includes("mythos") ||
    normalized.includes("sonnet-4") ||
    normalized.includes("opus-4") ||
    normalized.includes("haiku-4") ||
    normalized.includes("3.7")
  );
}

/**
 * Anthropic's newer model generations reject non-default sampling parameters,
 * even when thinking is disabled. Keep this deliberately model-specific so
 * older Claude-compatible endpoints retain their supported 0..1 control.
 */
export function anthropicTemperatureIsFixed(model: string | undefined): boolean {
  const normalized = normalizedModel(model);
  if (!normalized.includes("claude")) return false;
  if (normalized.includes("mythos")) return true;
  if (/(?:sonnet|opus|haiku)-5(?:\b|-)/.test(normalized) || normalized.includes("fable-5")) return true;
  return /(?:sonnet|opus|haiku)-4-(?:[7-9]|\d{2,})(?:\b|-)/.test(normalized);
}

export function isOpenAiReasoningModel(model: string | undefined): boolean {
  const normalized = normalizedModel(model);
  return /(?:^|[/_-])(?:o1|o3|o4)(?:\b|[-_])/.test(normalized)
    || /(?:^|[/_-])gpt-5(?:\b|[-_.])/.test(normalized)
    || normalized.includes("codex")
    || normalized.includes("reasoner")
    || normalized.includes("reasoning");
}

export function temperatureControlFor(
  providerKind: ProviderKind,
  model: string | undefined,
  reasoningMode: PhaseModelPolicy["reasoningMode"]
): TemperatureControl {
  if (localProviderKinds.has(providerKind)) {
    return {
      mode: "unsupported",
      hint: "This local CLI does not expose a temperature option."
    };
  }

  // Kept only for parsing/migrating legacy projects; it is no longer offered
  // as a provider mode.
  if (providerKind === "offline-manual") {
    return {
      mode: "unsupported",
      hint: "No model request is made."
    };
  }

  if (providerKind === "anthropic-compatible" || isAnthropicModel(model)) {
    if (anthropicTemperatureIsFixed(model)) {
      return {
        mode: "default",
        hint: "This Claude model accepts only its provider-default sampling behavior."
      };
    }
    if (reasoningMode !== "off" && anthropicModelSupportsThinking(model)) {
      return {
        mode: "default",
        hint: "Anthropic thinking requires provider-default temperature."
      };
    }
    return {
      mode: "configurable",
      min: 0,
      max: 1,
      step: 0.1,
      hint: "Optional Anthropic sampling temperature. Provider default omits the field."
    };
  }

  if (isOpenAiReasoningModel(model)) {
    return {
      mode: "default",
      hint: "This reasoning model uses provider-default sampling; temperature is not sent."
    };
  }

  return {
    mode: "configurable",
    min: 0,
    max: 2,
    step: 0.1,
    hint: "Optional sampling temperature. Provider default omits the field."
  };
}

export function temperatureControlForProvider(provider: Provider, policy: PhaseModelPolicy): TemperatureControl {
  return temperatureControlFor(
    provider.kind,
    policy.modelOverride?.trim() || provider.model,
    policy.reasoningMode
  );
}

export function requestTemperatureFor(
  providerKind: ProviderKind,
  model: string | undefined,
  policy: PhaseModelPolicy
): number | undefined {
  const control = temperatureControlFor(providerKind, model, policy.reasoningMode);
  const temperature = policy.temperature;
  if (control.mode !== "configurable" || temperature === undefined) return undefined;
  if (temperature < control.min || temperature > control.max) return undefined;
  return temperature;
}

export function requestTemperature(provider: Provider, policy: PhaseModelPolicy): number | undefined {
  return requestTemperatureFor(
    provider.kind,
    policy.modelOverride?.trim() || provider.model,
    policy
  );
}

export function temperatureValues(control: Extract<TemperatureControl, { mode: "configurable" }>): number[] {
  const count = Math.round((control.max - control.min) / control.step);
  return Array.from({ length: count + 1 }, (_, index) =>
    Number((control.min + (index * control.step)).toFixed(10))
  );
}
