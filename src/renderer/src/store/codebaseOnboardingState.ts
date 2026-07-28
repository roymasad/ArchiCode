import type { ProjectBundle } from "@shared/schema";
import { isInitialCodebaseOnboardingWorkspace } from "@shared/projectMaintenance";
import type {
  CodebaseOnboarding,
  CodebaseOnboardingDetail,
  CodebaseOnboardingGranularity,
  CodebaseImportResumeCandidate,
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
  codebaseHints: string[] = [],
  resume: CodebaseImportResumeCandidate | null = null
): CodebaseOnboarding | null {
  if (!shouldRestoreCodebaseOnboarding(bundle, codebaseOnboardingSkippedForSession(bundle.rootPath))) {
    return null;
  }
  if (resume?.settings) {
    saveCodebaseOnboardingSelections(bundle.rootPath, resume.settings);
  }
  const reviewProgress = resume
    && resume.completedReviewUnits !== undefined
    && resume.totalReviewUnits !== undefined
    ? `${resume.completedReviewUnits}/${resume.totalReviewUnits} review sections completed.`
    : null;
  const directResumeDetail = resume?.hasDirectAnalysisResume
    ? "Saved repository analysis will be reused; only unfinished AI work will run."
    : "This older checkpoint will reuse its AI work, but repository preparation must run once to upgrade it.";
  return {
    rootPath: bundle.rootPath,
    codebaseHints,
    mapping: resume
      ? {
          status: "Import paused — ready to resume",
          detail: [reviewProgress, directResumeDetail].filter(Boolean).join(" "),
          step: resume.stage === "analysis-ready" ? 5
            : resume.stage === "architecture-designed" ? 5
              : resume.stage === "hierarchy-refined" || resume.stage === "architecture-refined" ? 6
                : resume.stage === "review-ready" ? 7
                  : 9,
          totalSteps: 10,
          itemsDone: resume.completedReviewUnits,
          itemsTotal: resume.totalReviewUnits,
          resumable: true,
          paused: true,
          error: null
        }
      : null
  };
}
