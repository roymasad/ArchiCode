import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { researchChatSessionSchema, storedResearchChatSessionSchema, strictResearchGraphChangeSetSchema } from "../src/shared/schema";
import { applyResearchOperation, collectResearchChangeSetValidationErrors } from "../src/main/research/graphOps";
import { listResearchChats, setResearchStorageRoot, storagePath } from "../src/main/research/chatStore";
import { ensureFixtureProject } from "../src/main/storage/projectStore";

// A saved chat must survive content this build cannot read. Before the tolerant
// parse boundary, one unknown operation kind failed its message, which failed
// the session, which silently dropped the whole conversation on load — and the
// next save made that permanent.

function savedSession(messages: unknown[]): Record<string, unknown> {
  return {
    id: "chat-legacy",
    projectRoot: "/will/be/overwritten",
    scope: { type: "project", projectId: "project-archicode" },
    title: "Legacy conversation",
    summary: "",
    memory: {},
    orchestration: {},
    archived: false,
    messages,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString()
  };
}

function assistantMessage(id: string, content: string, operations: unknown[]): Record<string, unknown> {
  return {
    id,
    role: "assistant",
    content,
    createdAt: new Date(0).toISOString(),
    changeSet: { id: `cs-${id}`, summary: "Legacy proposal", operations, createdAt: new Date(0).toISOString() }
  };
}

// Writes the raw on-disk JSON, so the real loader does the parsing rather than
// the test handing it pre-validated objects.
async function writeChats(projectRoot: string, sessions: unknown[]): Promise<void> {
  const filePath = storagePath(projectRoot);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify({ projectRoot, sessions }, null, 2), "utf8");
}

describe("saved chats survive content this build cannot read", () => {
  it("keeps the conversation when a review card holds an unknown operation kind", () => {
    const parsed = storedResearchChatSessionSchema.parse(savedSession([
      { id: "m1", role: "user", content: "Please set things up.", createdAt: new Date(0).toISOString() },
      assistantMessage("m2", "Here is the plan.", [
        { kind: "delete-node", flowId: "flow-main", nodeId: "node-orchestrator" },
        { kind: "summon-kraken", krakenId: "from-a-future-version" }
      ])
    ]));

    // Nothing is lost: both messages and both cards are still there.
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[1]!.content).toBe("Here is the plan.");
    const operations = parsed.messages[1]!.changeSet!.operations;
    expect(operations).toHaveLength(2);
    expect(operations[0]!.kind).toBe("delete-node");

    const unreadable = operations[1]!;
    expect(unreadable.kind).toBe("unsupported-operation");
    if (unreadable.kind !== "unsupported-operation") throw new Error("expected the placeholder");
    expect(unreadable.originalKind).toBe("summon-kraken");
    // The original JSON is carried through, so re-saving cannot destroy it.
    expect(unreadable.raw).toContain("from-a-future-version");
  });

  it("keeps the conversation when a whole message cannot be read", () => {
    const parsed = storedResearchChatSessionSchema.parse(savedSession([
      { id: "m1", role: "user", content: "First.", createdAt: new Date(0).toISOString() },
      { id: "m2", role: "assistant", createdAt: 12345 },
      { id: "m3", role: "user", content: "Third.", createdAt: new Date(0).toISOString() }
    ]));

    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[0]!.content).toBe("First.");
    expect(parsed.messages[2]!.content).toBe("Third.");
    expect(parsed.messages[1]!.unreadable).toBe(true);
    expect(parsed.messages[1]!.unreadableRaw).toContain("12345");
  });

  it("loads such a chat from disk instead of dropping it", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-chat-compat-"));
    setResearchStorageRoot(await mkdtemp(path.join(tmpdir(), "archicode-chat-store-")));
    await ensureFixtureProject(projectRoot);
    await writeChats(projectRoot, [savedSession([
      assistantMessage("m1", "Legacy card.", [{ kind: "summon-kraken", krakenId: "x" }])
    ])]);

    const sessions = await listResearchChats(projectRoot);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.messages[0]!.changeSet!.operations[0]!.kind).toBe("unsupported-operation");
  });

  it("refuses to apply an unreadable card rather than reporting success", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-chat-apply-"));
    await ensureFixtureProject(projectRoot);

    // applyResearchOperation is an if/else chain: without an explicit guard an
    // unknown kind falls through, returns undefined, and the caller records
    // "Applied successfully."
    await expect(applyResearchOperation(projectRoot, {
      kind: "unsupported-operation",
      originalKind: "summon-kraken",
      reason: "This card was written by a different version of ArchiCode."
    })).rejects.toThrow(/summon-kraken/);
  });

  it("does not degrade what this build writes — only what it reads", () => {
    // The producer schema must still throw, so a bug in our own code can never
    // quietly overwrite a real message with a placeholder.
    expect(() => researchChatSessionSchema.parse(savedSession([
      { id: "m1", role: "assistant", createdAt: 12345 }
    ]))).toThrow();
  });

  it("lets the readable cards in the same proposal still apply", async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), "archicode-chat-validate-"));
    const bundle = await ensureFixtureProject(projectRoot);

    // Pre-apply validation must not flag the placeholder: a validation failure
    // aborts the whole card transactionally, which would mean one unreadable
    // row blocked every real change beside it.
    const errors = collectResearchChangeSetValidationErrors(
      bundle,
      { type: "project", projectId: bundle.project.id },
      [
        { kind: "unsupported-operation", originalKind: "summon-kraken", reason: "unreadable" },
        { kind: "delete-node", flowId: "flow-main", nodeId: "node-orchestrator" }
      ]
    );
    expect(errors).toEqual([]);
  });

  it("still rejects malformed output from a producer instead of degrading it", () => {
    // Tolerance is a read-only concession. A live agent proposing a bad
    // operation must be told to fix it, not have it silently accepted.
    const result = strictResearchGraphChangeSetSchema.omit({ id: true, createdAt: true }).safeParse({
      summary: "Fresh proposal",
      operations: [{ kind: "summon-kraken", krakenId: "x" }]
    });
    expect(result.success).toBe(false);
  });
});
