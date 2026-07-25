import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Download, FileText, Loader2, RefreshCw, Search } from "lucide-react";
import type { Run, RunReport } from "@shared/schema";
import { t, formatDateTime } from "@renderer/i18n";
import { MARKDOWN_SEARCH_HIT_CLASS, ResearchMarkdown } from "./ResearchMarkdown";
import { Button, DialogContent, DialogRoot, EmptyState, StatusPill, TextInput } from "./ui";

const ACTIVE_HIT_CLASS = "is-active-search-hit";

function statusTone(status: Run["status"]): "success" | "danger" | "neutral" {
  if (status === "succeeded") return "success";
  if (status === "failed") return "danger";
  return "neutral";
}

// Full-width reading surface for a finished job's statement of work. The report
// itself is authored in the main process and persisted as a `run-report`
// artifact; this page only reads, searches, copies, and exports it.
export function RunReportDialog({ open, onOpenChange, rootPath, run, subject }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rootPath: string;
  run: Run | null;
  subject: string;
}) {
  const [report, setReport] = useState<RunReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchCount, setMatchCount] = useState(0);
  const [activeMatch, setActiveMatch] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const runId = run?.id ?? "";

  const loadReport = useCallback(async (force: boolean) => {
    if (!rootPath || !runId) return;
    setError(null);
    if (force) setRegenerating(true); else setLoading(true);
    try {
      // Finalization leaves a report written from the run's own record; this
      // call returns it once a model has narrated it, writing that narrative
      // on the first open.
      setReport(await window.archicode.generateRunReport(rootPath, runId, force));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
      setRegenerating(false);
    }
  }, [rootPath, runId]);

  useEffect(() => {
    if (!open || !runId) return;
    setReport(null);
    setSearchQuery("");
    setActiveMatch(0);
    void loadReport(false);
  }, [open, runId, loadReport]);

  // Match bookkeeping runs against the rendered DOM, so the count stays honest
  // about what the reader can actually scroll to.
  useEffect(() => {
    const hits = bodyRef.current?.querySelectorAll(`mark.${MARKDOWN_SEARCH_HIT_CLASS}`) ?? [];
    setMatchCount(hits.length);
    setActiveMatch((current) => (hits.length ? Math.min(current, hits.length - 1) : 0));
  }, [searchQuery, report]);

  useEffect(() => {
    const hits = bodyRef.current?.querySelectorAll(`mark.${MARKDOWN_SEARCH_HIT_CLASS}`);
    if (!hits?.length) return;
    hits.forEach((hit, index) => hit.classList.toggle(ACTIVE_HIT_CLASS, index === activeMatch));
    hits[Math.min(activeMatch, hits.length - 1)]?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeMatch, matchCount, searchQuery, report]);

  const stepMatch = (delta: number) => {
    if (!matchCount) return;
    setActiveMatch((current) => (current + delta + matchCount) % matchCount);
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    stepMatch(event.shiftKey ? -1 : 1);
  };

  const copyReport = async () => {
    if (!report) return;
    await navigator.clipboard.writeText(report.text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const downloadReport = async () => {
    if (!rootPath || !runId) return;
    setExporting(true);
    try {
      await window.archicode.exportRunReport(rootPath, runId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setExporting(false);
    }
  };

  const description = useMemo(() => {
    if (!run) return "";
    const completed = run.completedAt ? formatDateTime(run.completedAt) : t("Not recorded");
    return t("Run {{runId}} · finished {{completed}}", { runId: run.id, completed });
  }, [run]);

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      {run ? (
        <DialogContent className="run-report-page" title={t("Job report")} description={description}>
          <div className="run-report-toolbar">
            <div className="run-report-identity">
              <StatusPill tone={statusTone(run.status)}>{t(run.status)}</StatusPill>
              <strong title={subject}>{subject}</strong>
            </div>
            <div className="run-report-tools">
              <div className="run-report-search">
                <Search size={14} />
                <TextInput
                  value={searchQuery}
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setActiveMatch(0);
                  }}
                  onKeyDown={onSearchKeyDown}
                  placeholder={t("Search in report")}
                  aria-label={t("Search in report")}
                />
                <small>{matchCount ? t("{{value1}}/{{length}}", { value1: activeMatch + 1, length: matchCount }) : t("0 matches")}</small>
                <Button type="button" size="sm" disabled={!matchCount} onClick={() => stepMatch(-1)}>
                  <ChevronRight size={14} style={{ transform: "rotate(-90deg)" }} />
                  <span>{t("Prev")}</span>
                </Button>
                <Button type="button" size="sm" disabled={!matchCount} onClick={() => stepMatch(1)}>
                  <ChevronDown size={14} />
                  <span>{t("Next")}</span>
                </Button>
              </div>
              <div className="run-report-actions">
                <Button type="button" size="sm" onClick={() => void copyReport()} disabled={!report}>
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  <span>{copied ? t("Copied") : t("Copy")}</span>
                </Button>
                <Button type="button" size="sm" onClick={() => void downloadReport()} disabled={!report || exporting}>
                  {exporting ? <Loader2 className="spin" size={14} /> : <Download size={14} />}
                  <span>{t("Download")}</span>
                </Button>
                <Button type="button" size="sm" onClick={() => void loadReport(true)} disabled={loading || regenerating}>
                  {regenerating ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}
                  <span>{t("Regenerate")}</span>
                </Button>
              </div>
            </div>
          </div>

          <div className="run-report-body" ref={bodyRef}>
            {loading || regenerating ? (
              <EmptyState icon={<Loader2 className="spin" size={24} />} title={t("Writing the job report")}>
                {t("The agent is reviewing what this run did. This takes a few seconds.")}
              </EmptyState>
            ) : error ? (
              <EmptyState icon={<AlertTriangle size={24} />} title={t("The job report could not be prepared")}>
                {error}
              </EmptyState>
            ) : report ? (
              <ResearchMarkdown content={report.text} searchQuery={searchQuery} />
            ) : (
              <EmptyState icon={<FileText size={24} />} title={t("No job report yet")}>
                {t("Use Regenerate to write a report for this run.")}
              </EmptyState>
            )}
          </div>
        </DialogContent>
      ) : null}
    </DialogRoot>
  );
}
