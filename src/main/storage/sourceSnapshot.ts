import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export type SourceSnapshot = Map<string, string>;

export const SOURCE_DIFF_MAX_FILE_BYTES = 400_000;

export const SOURCE_DIFF_IGNORE_DIRS = new Set([
  ".git",
  ".archicode",
  "node_modules",
  "out",
  "release",
  "dist",
  "build",
  "coverage",
  ".cache",
  ".vite"
]);

export const RUN_SCAFFOLD_STAGING_DIRECTORY = /^gaia-staging-[0-9a-f]{12}$/i;

export function isRunScaffoldStagingPath(value: string | undefined): boolean {
  if (!value) return false;
  return value
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .some((segment) => RUN_SCAFFOLD_STAGING_DIRECTORY.test(segment));
}

export async function collectSourceSnapshot(projectRoot: string): Promise<SourceSnapshot> {
  const snapshot: SourceSnapshot = new Map();
  async function walk(dirPath: string): Promise<void> {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (dirPath === projectRoot && entry.isDirectory() && isRunScaffoldStagingPath(entry.name)) {
        continue;
      }
      if (entry.name.startsWith(".") && entry.name !== ".gitignore" && !SOURCE_DIFF_IGNORE_DIRS.has(entry.name)) {
        continue;
      }
      if (SOURCE_DIFF_IGNORE_DIRS.has(entry.name)) continue;
      const absolute = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const fileStats = await stat(absolute);
      if (fileStats.size > SOURCE_DIFF_MAX_FILE_BYTES) continue;
      const bytes = await readFile(absolute);
      if (bytes.includes(0)) continue;
      const relative = path.relative(projectRoot, absolute).replace(/\\/g, "/");
      snapshot.set(relative, bytes.toString("utf8"));
    }
  }
  await walk(projectRoot);
  return snapshot;
}

export function sourceSnapshotFingerprint(snapshot: SourceSnapshot): string {
  const hash = createHash("sha256");
  for (const [filePath, content] of [...snapshot].sort(([left], [right]) => left.localeCompare(right))) {
    hash.update(filePath);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function sourceSnapshotHashes(snapshot: SourceSnapshot): Record<string, string> {
  return Object.fromEntries([...snapshot].map(([filePath, content]) => [
    filePath,
    createHash("sha256").update(content).digest("hex")
  ]));
}
