/**
 * Provider edge labels must read as complete verb phrases. Labels that end mid-thought
 * ("accesses trusted device contacts through") are rejected so the deterministic
 * evidence label takes over.
 */
const DANGLING_LABEL_ENDING = /(?:\b(?:through|with|via|to|from|and|or|but|over|into|onto|for|by|on|at|of|the|a|an|that|which|as|per|its|their)|[,&\-–—:;(])$/i;
const GENERIC_EDGE_LABEL = /^(?:imports?|dependency|depends? on|uses?|connects? to|relates? to|calls?)(?:\s*\(\d+\))?$/i;

export function isGenericEdgeLabel(label: string | null | undefined): boolean {
  return GENERIC_EDGE_LABEL.test((label ?? "").replace(/\s+/g, " ").trim());
}

const GENERIC_ACCEPTANCE_CRITERION = [
  /\bresponsibilit(?:y|ies) (?:is|are|remain) represented by (?:the )?(?:current )?source files\b/i,
  /\brelationships? and (?:the )?data flow (?:is|are|remain) (?:visible|clear)\b/i,
  /\bfuture changes? (?:preserve|maintain|keep) (?:the )?(?:current )?(?:architecture|boundaries|separation|responsibilities|data flow)\b/i,
  /\bfuture changes? to .+ can be verified against existing project commands\b/i,
  /\bcovers? (?:the )?files currently under\b/i,
  /\bdependency edges?.*match (?:the )?import statements\b/i,
  /\bmap reflects (?:the )?current repository structure\b/i,
  /\bevery top-level area node corresponds to real directories and files\b/i
];

export function meaningfulAcceptanceCriteria(criteria: string[] | null | undefined): string[] {
  return [...new Set((criteria ?? [])
    .map((criterion) => criterion.replace(/\s+/g, " ").trim())
    .filter((criterion) => criterion && !GENERIC_ACCEPTANCE_CRITERION.some((pattern) => pattern.test(criterion))))];
}

export function lintedEdgeLabel(label: string | null | undefined): string | null {
  const trimmed = (label ?? "").replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "").trim();
  if (!trimmed) return null;
  if (DANGLING_LABEL_ENDING.test(trimmed) || isGenericEdgeLabel(trimmed)) return null;
  return trimmed;
}
