import { stripAnsiEscapes } from "./terminalText";

export const runtimeUrlPattern = /(https?:\/\/[^\s"'<>),]+)/g;

function cleanRuntimeUrl(value: string): string {
  return value.replace(/[.,;]+$/, "");
}

function parsedRuntimeUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const GENERIC_DIAGNOSTIC_ROUTE = /(?:^|\/)(?:__+)?(?:devtools?|inspect(?:or)?|debugger|profiler)(?:__+)?(?:\/|$)/i;

export function isDiagnosticRuntimeUrl(value: string, diagnosticPatterns: string[] = []): boolean {
  const parsed = parsedRuntimeUrl(value);
  if (!parsed) return false;
  if (GENERIC_DIAGNOSTIC_ROUTE.test(parsed.pathname)) return true;
  return diagnosticPatterns.some((pattern) => {
    try {
      return new RegExp(pattern, "i").test(parsed.href);
    } catch {
      return parsed.href.toLowerCase().includes(pattern.toLowerCase());
    }
  });
}

function runtimeUrlScore(value: string, preferredUrl?: string): number {
  const parsed = parsedRuntimeUrl(value);
  if (!parsed) return Number.NEGATIVE_INFINITY;
  const preferred = parsedRuntimeUrl(preferredUrl);
  let score = 0;
  if (preferred && parsed.href === preferred.href) score += 10_000;
  else if (preferred && parsed.origin === preferred.origin) score += 5_000;
  if (/^(?:localhost|127(?:\.\d+){3}|\[?::1\]?)$/i.test(parsed.hostname)) score += 500;
  if (parsed.pathname === "/" || parsed.pathname === "") score += 250;
  score -= parsed.pathname.split("/").filter(Boolean).length * 10;
  if (parsed.search) score -= 5;
  if (parsed.hash) score -= 5;
  return score;
}

export function runtimeUrlsFromText(text: string, preferredUrl?: string, diagnosticPatterns: string[] = []): string[] {
  const urls = Array.from(
    stripAnsiEscapes(text).matchAll(runtimeUrlPattern),
    (match) => match[1] ? cleanRuntimeUrl(match[1]) : ""
  ).filter((url) => url && !isDiagnosticRuntimeUrl(url, diagnosticPatterns));
  return [...new Set(urls)].sort((left, right) => runtimeUrlScore(right, preferredUrl) - runtimeUrlScore(left, preferredUrl));
}

export function runtimeUrlFromText(text: string, preferredUrl?: string, diagnosticPatterns: string[] = []): string | undefined {
  return runtimeUrlsFromText(text, preferredUrl, diagnosticPatterns)[0];
}

export function selectRuntimeServiceUrl(
  currentUrl: string | undefined,
  discoveredUrl: string | undefined,
  configuredUrl?: string,
  diagnosticPatterns: string[] = []
): string | undefined {
  if (!discoveredUrl || isDiagnosticRuntimeUrl(discoveredUrl, diagnosticPatterns)) return currentUrl ?? configuredUrl;
  const configured = parsedRuntimeUrl(configuredUrl);
  const discovered = parsedRuntimeUrl(discoveredUrl);
  if (configured && discovered && configured.origin === discovered.origin) {
    return configuredUrl;
  }
  if (!currentUrl) return discoveredUrl;
  const current = parsedRuntimeUrl(currentUrl);
  if (
    current
    && discovered
    && current.origin === discovered.origin
    && runtimeUrlScore(currentUrl, configuredUrl) >= runtimeUrlScore(discoveredUrl, configuredUrl)
  ) {
    return currentUrl;
  }
  return discoveredUrl;
}
