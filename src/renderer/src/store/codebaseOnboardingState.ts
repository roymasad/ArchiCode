import type { ProjectBundle } from "@shared/schema";
import { isInitialCodebaseOnboardingWorkspace } from "@shared/projectMaintenance";
import type {
  CodebaseOnboarding,
  CodebaseOnboardingDetail,
  CodebaseOnboardingGranularity,
  CodebaseOnboardingLevel,
  CodebaseOnboardingReviewEffort
} from "./types";

export type CodebaseOnboardingSelections = {
  levels: CodebaseOnboardingLevel;
  detail: CodebaseOnboardingDetail;
  reviewEffort: CodebaseOnboardingReviewEffort;
  granularity: CodebaseOnboardingGranularity;
};

export const defaultCodebaseOnboardingSelections: CodebaseOnboardingSelections = {
  levels: "2",
  detail: "balanced",
  reviewEffort: "balanced",
  granularity: "module"
};

function skippedSessionKey(rootPath: string): string {
  return `archicode-initial-codebase-onboarding-skipped:${rootPath}`;
}

function selectionsSessionKey(rootPath: string): string {
  return `archicode-initial-codebase-onboarding-selections:${rootPath}`;
}

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function codebaseOnboardingSkippedForSession(rootPath: string): boolean {
  return sessionStore()?.getItem(skippedSessionKey(rootPath)) === "true";
}

export function skipCodebaseOnboardingForSession(rootPath: string): void {
  try {
    sessionStore()?.setItem(skippedSessionKey(rootPath), "true");
  } catch {
    // Session persistence is a convenience. The empty workspace remains safe
    // to rediscover if storage is unavailable.
  }
}

export function readCodebaseOnboardingSelections(rootPath: string): CodebaseOnboardingSelections {
  try {
    const parsed = JSON.parse(sessionStore()?.getItem(selectionsSessionKey(rootPath)) ?? "null") as Partial<CodebaseOnboardingSelections> | null;
    return {
      levels: parsed?.levels === "1" || parsed?.levels === "2" || parsed?.levels === "3" || parsed?.levels === "4"
        ? parsed.levels
        : defaultCodebaseOnboardingSelections.levels,
      detail: parsed?.detail === "light" || parsed?.detail === "balanced" || parsed?.detail === "deep"
        ? parsed.detail
        : defaultCodebaseOnboardingSelections.detail,
      reviewEffort: parsed?.reviewEffort === "light" || parsed?.reviewEffort === "balanced" || parsed?.reviewEffort === "deep" || parsed?.reviewEffort === "ultra"
        ? parsed.reviewEffort
        : defaultCodebaseOnboardingSelections.reviewEffort,
      granularity: parsed?.granularity === "system" || parsed?.granularity === "module" || parsed?.granularity === "component" || parsed?.granularity === "file"
        ? parsed.granularity
        : defaultCodebaseOnboardingSelections.granularity
    };
  } catch {
    return defaultCodebaseOnboardingSelections;
  }
}

export function saveCodebaseOnboardingSelections(rootPath: string, selections: CodebaseOnboardingSelections): void {
  try {
    sessionStore()?.setItem(selectionsSessionKey(rootPath), JSON.stringify(selections));
  } catch {
    // Reload resilience is best-effort when session storage is unavailable.
  }
}

export function shouldRestoreCodebaseOnboarding(
  bundle: ProjectBundle,
  skippedForSession: boolean
): boolean {
  return !skippedForSession && isInitialCodebaseOnboardingWorkspace(bundle);
}

export function restoreCodebaseOnboarding(
  bundle: ProjectBundle,
  codebaseHints: string[] = []
): CodebaseOnboarding | null {
  if (!shouldRestoreCodebaseOnboarding(bundle, codebaseOnboardingSkippedForSession(bundle.rootPath))) {
    return null;
  }
  return {
    rootPath: bundle.rootPath,
    codebaseHints,
    mapping: null
  };
}
