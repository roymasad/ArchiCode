import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { runSourceBaselineSchema, type Run } from "../../shared/schema";
import { getGitStatus, runGit } from "../projectTools";
import { projectStatePath, readJson, writeJson } from "./persistence";
import {
  SOURCE_DIFF_IGNORE_DIRS,
  SOURCE_DIFF_MAX_FILE_BYTES,
  collectSourceSnapshot,
  sourceSnapshotFingerprint,
  sourceSnapshotHashes
} from "./sourceSnapshot";

const IMPLEMENTATION_SOURCE_BASELINE_FILE = "implementation-source-baseline.json";

const implementationSourceBaselineFileSchema = z.object({
  version: z.literal(1),
  runId: z.string(),
  flowId: z.string(),
  capturedAt: z.string().datetime(),
  summary: runSourceBaselineSchema,
  fileHashes: z.record(z.string())
});

type ImplementationSourceBaselineFile = z.infer<typeof implementationSourceBaselineFileSchema>;

export type ImplementationSourceFreshness = {
  status: "unavailable" | "current" | "changed" | "uncertain";
  baselineRunId?: string;
  baselineCapturedAt?: string;
  changedFiles: Array<{ path: string; change: "added" | "modified" | "deleted" }>;
  git?: {
    baselineHead?: string;
    currentHead?: string;
    baselineTree?: string;
    currentTree?: string;
    branch?: string;
    lineage: "same" | "advanced" | "diverged" | "unknown" | "not-repository";
  };
  guidance: string;
};

function normalizedRelativePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function eligibleSnapshotPath(relativePath: string): boolean {
  const normalized = normalizedRelativePath(relativePath);
  if (!normalized) return false;
  const segments = normalized.split("/");
  if (segments.some((segment) => SOURCE_DIFF_IGNORE_DIRS.has(segment))) return false;
  if (segments.some((segment) => segment.startsWith(".") && segment !== ".gitignore")) return false;
  return true;
}

async function currentGitIdentity(projectRoot: string): Promise<{
  repoRoot?: string;
  headCommit?: string;
  treeHash?: string;
  branch?: string;
  changedPaths: string[];
}> {
  const status = await getGitStatus(projectRoot);
  if (!status.isRepo) return { changedPaths: [] };
  const [head, tree] = await Promise.all([
    runGit(projectRoot, ["rev-parse", "--verify", "HEAD"]),
    runGit(projectRoot, ["rev-parse", "--verify", "HEAD^{tree}"])
  ]);
  return {
    repoRoot: status.repoRoot,
    headCommit: head.ok ? head.stdout.trim() : undefined,
    treeHash: tree.ok ? tree.stdout.trim() : undefined,
    branch: status.currentBranch,
    changedPaths: [...new Set(status.changes.flatMap((change) => [
      normalizedRelativePath(change.path),
      ...(change.originalPath ? [normalizedRelativePath(change.originalPath)] : [])
    ]).filter(Boolean))]
  };
}

async function currentCandidateHash(projectRoot: string, relativePath: string): Promise<string | undefined> {
  const normalized = normalizedRelativePath(relativePath);
  if (!eligibleSnapshotPath(normalized)) return undefined;
  const absolute = path.resolve(projectRoot, normalized);
  const relative = path.relative(path.resolve(projectRoot), absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  try {
    const fileStats = await stat(absolute);
    if (!fileStats.isFile() || fileStats.size > SOURCE_DIFF_MAX_FILE_BYTES) return undefined;
    const content = await readFile(absolute);
    if (content.includes(0)) return undefined;
    return createHash("sha256").update(content).digest("hex");
  } catch {
    return undefined;
  }
}

function changedFilesFromHashes(
  baselineHashes: Record<string, string>,
  currentHashes: Record<string, string>,
  candidatePaths?: Iterable<string>
): ImplementationSourceFreshness["changedFiles"] {
  const paths = candidatePaths
    ? [...new Set([...candidatePaths].map(normalizedRelativePath))]
    : [...new Set([...Object.keys(baselineHashes), ...Object.keys(currentHashes)])];
  return paths.flatMap((filePath) => {
    const before = baselineHashes[filePath];
    const after = currentHashes[filePath];
    if (before === after) return [];
    return [{
      path: filePath,
      change: before === undefined ? "added" as const : after === undefined ? "deleted" as const : "modified" as const
    }];
  }).sort((left, right) => left.path.localeCompare(right.path));
}

export async function captureImplementationSourceBaseline(
  projectRoot: string,
  run: Pick<Run, "id" | "flowId">
): Promise<NonNullable<Run["sourceBaseline"]>> {
  const [snapshot, git] = await Promise.all([
    collectSourceSnapshot(projectRoot),
    currentGitIdentity(projectRoot)
  ]);
  const capturedAt = new Date().toISOString();
  const summary = runSourceBaselineSchema.parse({
    version: 1,
    capturedAt,
    fingerprint: sourceSnapshotFingerprint(snapshot),
    fileCount: snapshot.size,
    git: git.repoRoot && git.headCommit
      ? {
          repoRoot: git.repoRoot,
          headCommit: git.headCommit,
          treeHash: git.treeHash,
          branch: git.branch
        }
      : undefined
  });
  const stored = implementationSourceBaselineFileSchema.parse({
    version: 1,
    runId: run.id,
    flowId: run.flowId,
    capturedAt,
    summary,
    fileHashes: sourceSnapshotHashes(snapshot)
  });
  await writeJson(projectStatePath(projectRoot, "runtime", IMPLEMENTATION_SOURCE_BASELINE_FILE), stored);
  return summary;
}

export async function readImplementationSourceBaseline(projectRoot: string): Promise<ImplementationSourceBaselineFile | null> {
  const raw = await readJson<unknown>(
    projectStatePath(projectRoot, "runtime", IMPLEMENTATION_SOURCE_BASELINE_FILE),
    null
  );
  const parsed = implementationSourceBaselineFileSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function implementationSourceFreshness(
  projectRoot: string
): Promise<ImplementationSourceFreshness> {
  const [baseline, currentGit] = await Promise.all([
    readImplementationSourceBaseline(projectRoot),
    currentGitIdentity(projectRoot)
  ]);
  if (!baseline) {
    return {
      status: "unavailable",
      changedFiles: [],
      git: currentGit.headCommit ? {
        currentHead: currentGit.headCommit,
        currentTree: currentGit.treeHash,
        branch: currentGit.branch,
        lineage: "unknown"
      } : undefined,
      guidance: "No completed implementation source baseline exists yet. Use current source as authoritative and expand from direct evidence."
    };
  }

  const baselineGit = baseline.summary.git;
  const gitComparable = Boolean(baselineGit?.headCommit && currentGit.headCommit);
  let candidatePaths = new Set(currentGit.changedPaths);
  let lineage: NonNullable<ImplementationSourceFreshness["git"]>["lineage"] = currentGit.headCommit
    ? "unknown"
    : "not-repository";
  let requiresFullHashComparison = !gitComparable;

  if (gitComparable) {
    if (baselineGit!.headCommit === currentGit.headCommit) {
      lineage = "same";
    } else {
      const [diff, ancestor] = await Promise.all([
        runGit(projectRoot, ["diff", "--name-only", "-z", baselineGit!.headCommit, currentGit.headCommit!, "--"]),
        runGit(projectRoot, ["merge-base", "--is-ancestor", baselineGit!.headCommit, currentGit.headCommit!])
      ]);
      if (diff.ok) {
        for (const filePath of diff.stdout.split("\0").map(normalizedRelativePath).filter(Boolean)) {
          candidatePaths.add(filePath);
        }
        lineage = ancestor.ok ? "advanced" : "diverged";
      } else {
        requiresFullHashComparison = true;
        lineage = "unknown";
      }
    }
  }

  let changedFiles: ImplementationSourceFreshness["changedFiles"];
  if (requiresFullHashComparison) {
    const currentSnapshot = await collectSourceSnapshot(projectRoot);
    changedFiles = changedFilesFromHashes(baseline.fileHashes, sourceSnapshotHashes(currentSnapshot));
  } else {
    const currentHashes: Record<string, string> = {};
    for (const filePath of candidatePaths) {
      const hash = await currentCandidateHash(projectRoot, filePath);
      if (hash) currentHashes[filePath] = hash;
    }
    changedFiles = changedFilesFromHashes(baseline.fileHashes, currentHashes, candidatePaths);
  }

  const uncertain = lineage === "diverged" || lineage === "unknown" || lineage === "not-repository";
  return {
    status: changedFiles.length ? uncertain ? "uncertain" : "changed" : uncertain ? "uncertain" : "current",
    baselineRunId: baseline.runId,
    baselineCapturedAt: baseline.capturedAt,
    changedFiles,
    git: {
      baselineHead: baselineGit?.headCommit,
      currentHead: currentGit.headCommit,
      baselineTree: baselineGit?.treeHash,
      currentTree: currentGit.treeHash,
      branch: currentGit.branch,
      lineage
    },
    guidance: changedFiles.length
      ? uncertain
        ? "Source differs from the last successful implementation and Git lineage is uncertain. Treat every changed path as current evidence and widen when contracts or dependencies cross the requested scope."
        : "These files changed after the last successful implementation, including committed, staged, unstaged, or untracked work. Read their current contents before relying on prior knowledge."
      : uncertain
        ? "Git lineage changed but the current source hashes match the last successful implementation baseline."
        : "Current source matches the last successful implementation baseline."
  };
}
