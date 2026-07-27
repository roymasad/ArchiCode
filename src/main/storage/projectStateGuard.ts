import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { copyFile, cp, lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

const CONTROL_STATE_DIR = ".archicode";
const RECOVERY_DIR_PREFIX = ".archicode-recovery-";
const WORKSPACE_BACKUP_EXCLUSIONS = new Set([
  CONTROL_STATE_DIR,
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".cache",
  ".vite",
  ".next",
  ".nuxt",
  ".output",
  "target"
]);
const CONTROL_CONTRACT_PATHS = [
  "project.json",
  "local.json",
  "flows",
  "notes.jsonl",
  "graph-changes.jsonl",
  "graph-changes-archive.jsonl"
];
const activeProtections = new Set<string>();
const protectedControlRoots = new Map<string, string>();
const recoveryPromises = new Map<string, Promise<boolean>>();
type ProjectStateGate = {
  readers: number;
  transition?: Promise<void>;
  finishTransition?: () => void;
  readersDrained?: Promise<void>;
  finishReadersDrained?: () => void;
};
const projectStateGates = new Map<string, ProjectStateGate>();

function projectStateGate(projectRoot: string): ProjectStateGate {
  const normalized = normalizedProjectRoot(projectRoot);
  let gate = projectStateGates.get(normalized);
  if (!gate) {
    gate = { readers: 0 };
    projectStateGates.set(normalized, gate);
  }
  return gate;
}

async function beginProjectStateTransition(projectRoot: string): Promise<() => void> {
  const gate = projectStateGate(projectRoot);
  while (gate.transition) await gate.transition;
  gate.transition = new Promise<void>((resolve) => {
    gate.finishTransition = resolve;
  });
  if (gate.readers > 0) {
    gate.readersDrained = new Promise<void>((resolve) => {
      gate.finishReadersDrained = resolve;
    });
    await gate.readersDrained;
  }
  return () => {
    const finish = gate.finishTransition;
    gate.transition = undefined;
    gate.finishTransition = undefined;
    finish?.();
  };
}

/**
 * Keeps project-bundle reads on one stable `.archicode` view while a provider
 * transaction atomically swaps between the real directory and protected link.
 */
export async function withProjectControlStateRead<T>(
  projectRoot: string,
  operation: () => Promise<T>
): Promise<T> {
  const gate = projectStateGate(projectRoot);
  while (gate.transition) await gate.transition;
  gate.readers += 1;
  try {
    return await operation();
  } finally {
    gate.readers = Math.max(0, gate.readers - 1);
    if (gate.readers === 0 && gate.finishReadersDrained) {
      const finish = gate.finishReadersDrained;
      gate.readersDrained = undefined;
      gate.finishReadersDrained = undefined;
      finish();
    }
  }
}

export class ProjectControlStateViolationError extends Error {
  readonly projectRoot: string;

  constructor(projectRoot: string, reason: string) {
    super(
      `Coding attempted an unsafe project-root or ArchiCode control-state rewrite. ` +
      `${reason} The source workspace and the last valid plan/checkpoint were restored.`
    );
    this.name = "ProjectControlStateViolationError";
    this.projectRoot = path.resolve(projectRoot);
  }
}

function normalizedProjectRoot(projectRoot: string): string {
  return path.resolve(projectRoot);
}

function recoveryRootForProject(projectRoot: string): string {
  const normalized = normalizedProjectRoot(projectRoot);
  const suffix = createHash("sha256").update(normalized).digest("hex").slice(0, 20);
  return path.join(path.dirname(normalized), `${RECOVERY_DIR_PREFIX}${suffix}`);
}

async function pathKind(targetPath: string): Promise<"missing" | "directory" | "symlink" | "other"> {
  try {
    const entry = await lstat(targetPath);
    if (entry.isSymbolicLink()) return "symlink";
    if (entry.isDirectory()) return "directory";
    return "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "missing";
  }
}

async function removePathWithoutFollowingSymlink(targetPath: string): Promise<void> {
  if (await pathKind(targetPath) === "missing") return;
  await rm(targetPath, { recursive: true, force: true });
}

async function moveDirectory(sourcePath: string, destinationPath: string): Promise<void> {
  await mkdir(path.dirname(destinationPath), { recursive: true });
  try {
    await rename(sourcePath, destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(sourcePath, destinationPath, {
      recursive: true,
      force: true,
      preserveTimestamps: true,
      verbatimSymlinks: true
    });
    await rm(sourcePath, { recursive: true, force: true });
  }
}

async function cloneFile(sourcePath: string, destinationPath: string): Promise<void> {
  await mkdir(path.dirname(destinationPath), { recursive: true });
  try {
    await copyFile(sourcePath, destinationPath, constants.COPYFILE_FICLONE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    try {
      await copyFile(sourcePath, destinationPath);
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code === "ENOENT") return;
      throw fallbackError;
    }
  }
}

async function cloneTree(sourcePath: string, destinationPath: string): Promise<void> {
  let sourceStat;
  try {
    sourceStat = await lstat(sourcePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (sourceStat.isSymbolicLink()) {
    const target = await readlink(sourcePath);
    await mkdir(path.dirname(destinationPath), { recursive: true });
    await symlink(target, destinationPath, process.platform === "win32" ? "junction" : undefined);
    return;
  }
  if (sourceStat.isFile()) {
    await cloneFile(sourcePath, destinationPath);
    return;
  }
  if (!sourceStat.isDirectory()) return;
  await mkdir(destinationPath, { recursive: true });
  let entries: Dirent[];
  try {
    entries = await readdir(sourcePath, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    await cloneTree(path.join(sourcePath, entry.name), path.join(destinationPath, entry.name));
  }
}

async function cloneWorkspace(
  projectRoot: string,
  backupRoot: string
): Promise<{ excludedEntriesPresent: string[] }> {
  await mkdir(backupRoot, { recursive: true });
  const entries = await readdir(projectRoot, { withFileTypes: true });
  const excludedEntriesPresent: string[] = [];
  for (const entry of entries) {
    if (WORKSPACE_BACKUP_EXCLUSIONS.has(entry.name)) {
      excludedEntriesPresent.push(entry.name);
      continue;
    }
    await cloneTree(path.join(projectRoot, entry.name), path.join(backupRoot, entry.name));
  }
  return { excludedEntriesPresent };
}

async function restoreWorkspace(
  projectRoot: string,
  backupRoot: string,
  excludedEntriesPresent: string[]
): Promise<void> {
  await mkdir(projectRoot, { recursive: true });
  const preservedExcluded = new Set(excludedEntriesPresent);
  const currentEntries = await readdir(projectRoot, { withFileTypes: true }).catch(() => [] as Dirent[]);
  for (const entry of currentEntries) {
    if (entry.name === CONTROL_STATE_DIR) continue;
    if (WORKSPACE_BACKUP_EXCLUSIONS.has(entry.name) && preservedExcluded.has(entry.name)) continue;
    await removePathWithoutFollowingSymlink(path.join(projectRoot, entry.name));
  }

  const backupEntries = await readdir(backupRoot, { withFileTypes: true }).catch(() => [] as Dirent[]);
  for (const entry of backupEntries) {
    const destination = path.join(projectRoot, entry.name);
    await removePathWithoutFollowingSymlink(destination);
    await cloneTree(path.join(backupRoot, entry.name), destination);
  }
}

async function contractFingerprint(controlRoot: string): Promise<string> {
  const hash = createHash("sha256");

  const visit = async (absolutePath: string, relativePath: string): Promise<void> => {
    const kind = await pathKind(absolutePath);
    hash.update(`${relativePath}:${kind}\n`);
    if (kind === "missing") return;
    if (kind === "symlink") {
      hash.update(await readlink(absolutePath));
      return;
    }
    if (kind !== "directory") {
      hash.update(await readFile(absolutePath));
      return;
    }
    const entries = await readdir(absolutePath, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      await visit(path.join(absolutePath, entry.name), `${relativePath}/${entry.name}`);
    }
  };

  for (const relativePath of CONTROL_CONTRACT_PATHS) {
    await visit(path.join(controlRoot, relativePath), relativePath);
  }
  return hash.digest("hex");
}

async function expectedControlLink(controlPath: string, livePath: string): Promise<boolean> {
  if (await pathKind(controlPath) !== "symlink") return false;
  try {
    const target = await readlink(controlPath);
    return path.resolve(path.dirname(controlPath), target) === path.resolve(livePath);
  } catch {
    return false;
  }
}

async function restoreControlDirectory(
  projectRoot: string,
  livePath: string,
  backupPath: string,
  restoreBackup: boolean
): Promise<void> {
  const controlPath = path.join(projectRoot, CONTROL_STATE_DIR);
  await mkdir(projectRoot, { recursive: true });
  await removePathWithoutFollowingSymlink(controlPath);
  if (restoreBackup) {
    await removePathWithoutFollowingSymlink(livePath);
    await cloneTree(backupPath, livePath);
  }
  try {
    await moveDirectory(livePath, controlPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await removePathWithoutFollowingSymlink(controlPath);
    await moveDirectory(livePath, controlPath);
  }
}

/**
 * Rolls back only the durable run contract after a provider touches it.
 * Runtime logs, prompt captures, counters, and other harness-owned progress
 * are intentionally preserved so the same todo can be retried with evidence.
 */
async function restoreControlContractPaths(livePath: string, backupPath: string): Promise<void> {
  for (const relativePath of CONTROL_CONTRACT_PATHS) {
    const destination = path.join(livePath, relativePath);
    await removePathWithoutFollowingSymlink(destination);
    await cloneTree(path.join(backupPath, relativePath), destination);
  }
}

export function isProjectStateProtectionActive(projectRoot: string): boolean {
  return activeProtections.has(normalizedProjectRoot(projectRoot));
}

/**
 * Harness persistence bypasses the provider-visible symlink while protection
 * is active, so UI polling and run logs remain available even if the provider
 * removes that link before its process returns and rollback begins.
 */
export function protectedProjectControlStateRoot(projectRoot: string): string | undefined {
  return protectedControlRoots.get(normalizedProjectRoot(projectRoot));
}

/**
 * Restores an interrupted provider transaction before a project is opened.
 * Active calls are never recovered here: their `.archicode` symlink is the
 * intentional live view used by the harness while the provider is running.
 */
async function recoverInterruptedProjectStateProtectionUnlocked(projectRoot: string): Promise<boolean> {
  const normalized = normalizedProjectRoot(projectRoot);
  if (activeProtections.has(normalized)) return false;

  const recoveryRoot = recoveryRootForProject(normalized);
  const livePath = path.join(recoveryRoot, "control-live");
  const backupPath = path.join(recoveryRoot, "control-backup");
  const liveKind = await pathKind(livePath);
  const backupKind = await pathKind(backupPath);
  if (liveKind !== "directory" && backupKind !== "directory") return false;
  if (liveKind !== "directory") await cloneTree(backupPath, livePath);

  const workspaceBackupPath = path.join(recoveryRoot, "workspace-backup");
  const controlPath = path.join(normalized, CONTROL_STATE_DIR);
  let controlLinkIntact = false;
  let contractViolated = liveKind !== "directory";
  const finishTransition = await beginProjectStateTransition(normalized);
  try {
    controlLinkIntact = await expectedControlLink(controlPath, livePath);
    const liveFingerprint = await contractFingerprint(livePath).catch(() => "");
    const backupFingerprint = await contractFingerprint(backupPath).catch(() => "");
    contractViolated = contractViolated || Boolean(backupFingerprint && liveFingerprint !== backupFingerprint);
    await restoreControlDirectory(
      normalized,
      livePath,
      backupPath,
      contractViolated
    );
  } finally {
    finishTransition();
  }
  if ((!controlLinkIntact || contractViolated) && await pathKind(workspaceBackupPath) === "directory") {
    let excludedEntriesPresent: string[] = [];
    try {
      const manifest = JSON.parse(await readFile(path.join(recoveryRoot, "guard.json"), "utf8")) as {
        excludedEntriesPresent?: unknown;
      };
      if (Array.isArray(manifest.excludedEntriesPresent)) {
        excludedEntriesPresent = manifest.excludedEntriesPresent.filter((entry): entry is string => typeof entry === "string");
      }
    } catch {
      // A crash may happen just before the manifest is written. Restoring the
      // durable source snapshot is still safer than accepting a root rewrite.
    }
    await restoreWorkspace(normalized, workspaceBackupPath, excludedEntriesPresent);
  }
  await rm(recoveryRoot, { recursive: true, force: true });
  return true;
}

export async function recoverInterruptedProjectStateProtection(projectRoot: string): Promise<boolean> {
  const normalized = normalizedProjectRoot(projectRoot);
  const existing = recoveryPromises.get(normalized);
  if (existing) return existing;
  const recovery = recoverInterruptedProjectStateProtectionUnlocked(normalized)
    .finally(() => {
      if (recoveryPromises.get(normalized) === recovery) recoveryPromises.delete(normalized);
    });
  recoveryPromises.set(normalized, recovery);
  return recovery;
}

/**
 * Gives a direct-write provider an ordinary project view while keeping the
 * harness-owned control plane outside the writable root. If the provider
 * removes/replaces that view or mutates durable plan/graph state, the complete
 * source workspace is restored to its pre-call checkpoint.
 */
export async function withProtectedProjectControlState<T>(
  projectRoot: string,
  operation: () => Promise<T>
): Promise<T> {
  const normalized = normalizedProjectRoot(projectRoot);
  await recoverInterruptedProjectStateProtection(normalized);
  if (activeProtections.has(normalized)) {
    throw new Error("Project control-state protection is already active for this project.");
  }
  activeProtections.add(normalized);
  const controlPath = path.join(normalized, CONTROL_STATE_DIR);
  if (await pathKind(controlPath) !== "directory") {
    activeProtections.delete(normalized);
    throw new ProjectControlStateViolationError(normalized, "The project metadata directory was missing before coding started.");
  }

  const recoveryRoot = recoveryRootForProject(normalized);
  const livePath = path.join(recoveryRoot, "control-live");
  const controlBackupPath = path.join(recoveryRoot, "control-backup");
  const workspaceBackupPath = path.join(recoveryRoot, "workspace-backup");
  let contractBefore = "";
  let excludedEntriesPresent: string[] = [];
  try {
    await rm(recoveryRoot, { recursive: true, force: true });
    await mkdir(recoveryRoot, { recursive: true });
    const finishTransition = await beginProjectStateTransition(normalized);
    try {
      await moveDirectory(controlPath, livePath);
      protectedControlRoots.set(normalized, livePath);
      try {
        await symlink(livePath, controlPath, process.platform === "win32" ? "junction" : "dir");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await removePathWithoutFollowingSymlink(controlPath);
        await symlink(livePath, controlPath, process.platform === "win32" ? "junction" : "dir");
      }
    } catch (error) {
      protectedControlRoots.delete(normalized);
      if (await pathKind(livePath) === "directory") {
        await restoreControlDirectory(normalized, livePath, controlBackupPath, false).catch(() => undefined);
      }
      throw error;
    } finally {
      finishTransition();
    }
    await cloneTree(livePath, controlBackupPath);
    contractBefore = await contractFingerprint(livePath);
    ({ excludedEntriesPresent } = await cloneWorkspace(normalized, workspaceBackupPath));
    await writeFile(
      path.join(recoveryRoot, "guard.json"),
      JSON.stringify({ projectRoot: normalized, excludedEntriesPresent }),
      "utf8"
    );
  } catch (error) {
    if (await pathKind(livePath) === "directory") {
      const finishTransition = await beginProjectStateTransition(normalized);
      try {
        await restoreControlDirectory(normalized, livePath, controlBackupPath, false).catch(() => undefined);
        protectedControlRoots.delete(normalized);
      } finally {
        finishTransition();
      }
    }
    await rm(recoveryRoot, { recursive: true, force: true }).catch(() => undefined);
    activeProtections.delete(normalized);
    throw error;
  }

  let result!: T;
  let operationError: unknown;
  try {
    result = await operation();
  } catch (error) {
    operationError = error;
  }

  let violationReason = "";
  try {
    if (!await expectedControlLink(controlPath, livePath)) {
      violationReason = "The provider removed or replaced the protected .archicode directory.";
    }
    const contractAfter = await contractFingerprint(livePath).catch(() => "");
    if (!contractAfter || contractAfter !== contractBefore) {
      violationReason = violationReason ||
        "The provider modified the durable project graph, plan, or settings during coding.";
    }

    const finishTransition = await beginProjectStateTransition(normalized);
    try {
      const liveAvailable = await pathKind(livePath) === "directory";
      if (liveAvailable && contractAfter !== contractBefore) {
        await restoreControlContractPaths(livePath, controlBackupPath);
      }
      await restoreControlDirectory(
        normalized,
        livePath,
        controlBackupPath,
        !liveAvailable
      );
      protectedControlRoots.delete(normalized);
    } finally {
      finishTransition();
    }
    if (violationReason) {
      await restoreWorkspace(normalized, workspaceBackupPath, excludedEntriesPresent);
    }
  } catch (recoveryError) {
    violationReason = violationReason ||
      `Recovery encountered an error: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}.`;
  } finally {
    await rm(recoveryRoot, { recursive: true, force: true }).catch(() => undefined);
    protectedControlRoots.delete(normalized);
    activeProtections.delete(normalized);
  }

  if (violationReason) {
    throw new ProjectControlStateViolationError(normalized, violationReason);
  }
  if (operationError) throw operationError;
  return result;
}
