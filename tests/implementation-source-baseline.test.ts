import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureImplementationSourceBaseline,
  implementationSourceFreshness
} from "../src/main/storage/implementationSourceBaseline";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function git(root: string, args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", root, ...args]);
}

describe("implementation source baseline", () => {
  it("finds committed and working-tree changes without re-reporting files already dirty at the baseline", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "archicode-source-baseline-git-"));
    roots.push(root);
    await git(root, ["init", "-q"]);
    await git(root, ["config", "user.email", "archicode@example.test"]);
    await git(root, ["config", "user.name", "ArchiCode Test"]);
    await writeFile(path.join(root, "app.txt"), "committed app\n", "utf8");
    await git(root, ["add", "app.txt"]);
    await git(root, ["commit", "-q", "-m", "initial"]);

    // Simulate source produced by the successful implementation but not
    // committed yet. A later Git commit must not make it look externally new.
    await writeFile(path.join(root, "app.txt"), "implementation result\n", "utf8");
    const baseline = await captureImplementationSourceBaseline(root, { id: "run-baseline", flowId: "flow-main" });
    expect(baseline.git?.headCommit).toBeTruthy();

    await writeFile(path.join(root, "pulled.txt"), "change from another developer\n", "utf8");
    await git(root, ["add", "pulled.txt"]);
    await git(root, ["commit", "-q", "-m", "upstream-style change"]);

    const afterCommit = await implementationSourceFreshness(root);
    expect(afterCommit.status).toBe("changed");
    expect(afterCommit.git?.lineage).toBe("advanced");
    expect(afterCommit.changedFiles).toEqual([
      { path: "pulled.txt", change: "added" }
    ]);

    await writeFile(path.join(root, "app.txt"), "new external working-tree edit\n", "utf8");
    const afterWorkingTreeEdit = await implementationSourceFreshness(root);
    expect(afterWorkingTreeEdit.changedFiles).toEqual(expect.arrayContaining([
      { path: "app.txt", change: "modified" },
      { path: "pulled.txt", change: "added" }
    ]));
  });

  it("falls back to a full hash comparison outside Git repositories", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "archicode-source-baseline-files-"));
    roots.push(root);
    await writeFile(path.join(root, "app.txt"), "before\n", "utf8");
    await captureImplementationSourceBaseline(root, { id: "run-files", flowId: "flow-main" });

    await writeFile(path.join(root, "app.txt"), "after\n", "utf8");
    await writeFile(path.join(root, "new.txt"), "new\n", "utf8");
    const freshness = await implementationSourceFreshness(root);

    expect(freshness.status).toBe("uncertain");
    expect(freshness.git?.lineage).toBe("not-repository");
    expect(freshness.changedFiles).toEqual([
      { path: "app.txt", change: "modified" },
      { path: "new.txt", change: "added" }
    ]);
  });
});
