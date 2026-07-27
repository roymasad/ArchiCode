import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ProjectControlStateViolationError,
  recoverInterruptedProjectStateProtection,
  withProtectedProjectControlState
} from "../src/main/storage/projectStateGuard";
import { readArtifactText } from "../src/main/storage/patches";
import { resolveProjectVisiblePath } from "../src/main/storage/persistence";

const temporaryRoots: string[] = [];

async function fixtureProject(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "archicode-state-guard-test-"));
  temporaryRoots.push(root);
  await mkdir(path.join(root, ".archicode", "flows"), { recursive: true });
  await mkdir(path.join(root, "src"), { recursive: true });
  await mkdir(path.join(root, ".git"), { recursive: true });
  await writeFile(path.join(root, ".archicode", "project.json"), JSON.stringify({ id: "project-original", name: "Original" }), "utf8");
  await writeFile(path.join(root, ".archicode", "local.json"), JSON.stringify({ selectedFlowId: "flow-original" }), "utf8");
  await writeFile(path.join(root, ".archicode", "flows", "flow-original.json"), JSON.stringify({ id: "flow-original", nodes: [] }), "utf8");
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "original-app" }), "utf8");
  await writeFile(path.join(root, "src", "app.ts"), "export const app = 'original';\n", "utf8");
  await writeFile(path.join(root, ".git", "config"), "[core]\nrepositoryformatversion = 0\n", "utf8");
  return root;
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("direct-write project control-state protection", () => {
  it("keeps normal provider source edits and restores .archicode as a real directory", async () => {
    const root = await fixtureProject();

    await withProtectedProjectControlState(root, async () => {
      await writeFile(path.join(root, "src", "app.ts"), "export const app = 'updated';\n", "utf8");
    });

    expect(await readFile(path.join(root, "src", "app.ts"), "utf8")).toContain("updated");
    expect((await lstat(path.join(root, ".archicode"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(root, ".archicode"))).isSymbolicLink()).toBe(false);
    expect(JSON.parse(await readFile(path.join(root, ".archicode", "project.json"), "utf8")).id).toBe("project-original");
  });

  it("resolves protected artifacts for preview and open consumers during coding", async () => {
    const root = await fixtureProject();
    await mkdir(path.join(root, ".archicode", "artifacts"), { recursive: true });
    await writeFile(
      path.join(root, ".archicode", "artifacts", "plan.json"),
      JSON.stringify({ type: "plan", text: "durable plan" }),
      "utf8"
    );

    await withProtectedProjectControlState(root, async () => {
      await expect(readArtifactText(root, ".archicode/artifacts/plan.json")).resolves.toContain("durable plan");
      await expect(resolveProjectVisiblePath(root, ".archicode/artifacts/plan.json")).resolves.toContain("control-live");
      await expect(resolveProjectVisiblePath(root, "../outside.txt")).rejects.toThrow("outside the project folder");
    });
  });

  it("lets an artifact preview finish while protected control state is being restored", async () => {
    const root = await fixtureProject();
    await mkdir(path.join(root, ".archicode", "artifacts"), { recursive: true });
    await writeFile(
      path.join(root, ".archicode", "artifacts", "plan.json"),
      JSON.stringify({ type: "plan", text: "stable transition preview" }),
      "utf8"
    );

    let pendingPreview: Promise<string> | undefined;
    await withProtectedProjectControlState(root, async () => {
      pendingPreview = readArtifactText(root, ".archicode/artifacts/plan.json");
    });

    await expect(pendingPreview).resolves.toContain("stable transition preview");
    expect((await lstat(path.join(root, ".archicode"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(root, ".archicode"))).isSymbolicLink()).toBe(false);
  });

  it("rolls back a root scaffold that removes .archicode", async () => {
    const root = await fixtureProject();

    await expect(withProtectedProjectControlState(root, async () => {
      for (const entry of await readdir(root)) {
        await rm(path.join(root, entry), { recursive: true, force: true });
      }
      await mkdir(path.join(root, "src"), { recursive: true });
      await mkdir(path.join(root, "node_modules", "new-package"), { recursive: true });
      await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "replacement-app" }), "utf8");
      await writeFile(path.join(root, "src", "main.ts"), "replacement\n", "utf8");
    })).rejects.toBeInstanceOf(ProjectControlStateViolationError);

    expect(JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).name).toBe("original-app");
    expect(await readFile(path.join(root, "src", "app.ts"), "utf8")).toContain("original");
    await expect(lstat(path.join(root, "src", "main.ts"))).rejects.toThrow();
    await expect(lstat(path.join(root, "node_modules"))).rejects.toThrow();
    expect(await readFile(path.join(root, ".git", "config"), "utf8")).toContain("repositoryformatversion");
    expect(JSON.parse(await readFile(path.join(root, ".archicode", "project.json"), "utf8")).id).toBe("project-original");
    expect(JSON.parse(await readFile(path.join(root, ".archicode", "flows", "flow-original.json"), "utf8")).id).toBe("flow-original");
  });

  it("rejects and restores direct mutations of the durable plan contract", async () => {
    const root = await fixtureProject();

    await expect(withProtectedProjectControlState(root, async () => {
      await writeFile(path.join(root, ".archicode", "project.json"), JSON.stringify({ id: "replacement" }), "utf8");
      await writeFile(path.join(root, "src", "app.ts"), "export const app = 'unsafe';\n", "utf8");
    })).rejects.toBeInstanceOf(ProjectControlStateViolationError);

    expect(JSON.parse(await readFile(path.join(root, ".archicode", "project.json"), "utf8")).id).toBe("project-original");
    expect(await readFile(path.join(root, "src", "app.ts"), "utf8")).toContain("original");
  });

  it("recovers both control state and source after an interrupted destructive transaction", async () => {
    const root = await fixtureProject();
    const recoverySuffix = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 20);
    const recoveryRoot = path.join(path.dirname(root), `.archicode-recovery-${recoverySuffix}`);
    temporaryRoots.push(recoveryRoot);
    const livePath = path.join(recoveryRoot, "control-live");
    const controlBackupPath = path.join(recoveryRoot, "control-backup");
    const workspaceBackupPath = path.join(recoveryRoot, "workspace-backup");
    await mkdir(recoveryRoot, { recursive: true });
    await rename(path.join(root, ".archicode"), livePath);
    await cp(livePath, controlBackupPath, { recursive: true });
    await mkdir(path.join(workspaceBackupPath, "src"), { recursive: true });
    await mkdir(path.join(workspaceBackupPath, ".git"), { recursive: true });
    await cp(path.join(root, "package.json"), path.join(workspaceBackupPath, "package.json"));
    await cp(path.join(root, "src", "app.ts"), path.join(workspaceBackupPath, "src", "app.ts"));
    await cp(path.join(root, ".git", "config"), path.join(workspaceBackupPath, ".git", "config"));
    await writeFile(path.join(recoveryRoot, "guard.json"), JSON.stringify({
      projectRoot: root,
      excludedEntriesPresent: [".archicode"]
    }), "utf8");

    for (const entry of await readdir(root)) {
      await rm(path.join(root, entry), { recursive: true, force: true });
    }
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "replacement-after-crash" }), "utf8");
    await writeFile(path.join(root, "src", "main.ts"), "replacement\n", "utf8");

    await expect(recoverInterruptedProjectStateProtection(root)).resolves.toBe(true);
    expect(JSON.parse(await readFile(path.join(root, ".archicode", "project.json"), "utf8")).id).toBe("project-original");
    expect(JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).name).toBe("original-app");
    expect(await readFile(path.join(root, "src", "app.ts"), "utf8")).toContain("original");
    await expect(lstat(path.join(root, "src", "main.ts"))).rejects.toThrow();
  });
});
