import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "..");

describe("graph history UI", () => {
  it("does not rearm the history sentinel whenever loading state changes", () => {
    const source = readFileSync(resolve(repoRoot, "src/renderer/src/components/GraphHistoryBar.tsx"), "utf8");

    expect(source).toContain("[graphHistoryHasMore, graphHistoryOpen, loadMoreGraphHistory]");
    expect(source).not.toContain("[graphHistoryHasMore, graphHistoryLoading, graphHistoryOpen, loadMoreGraphHistory]");
  });
});
