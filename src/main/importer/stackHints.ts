import path from "node:path";
import type { RepoScan, ScannedFile } from "./types";
import { scanRepository } from "./scanner";

const ONBOARDING_SCAN_TIMEOUT_MS = 2_000;
const ONBOARDING_SCAN_MAX_FILES = 5_000;
const MAX_LANGUAGE_HINTS = 3;
const MAX_STACK_HINTS = 6;

const LANGUAGE_LABELS: Record<string, string> = {
  javascript: "JavaScript",
  typescript: "TypeScript",
  tsx: "TypeScript",
  cpp: "C++",
  c_sharp: "C#",
  csharp: "C#",
  fsharp: "F#",
  visualbasic: "Visual Basic",
  objectivec: "Objective-C",
  objc: "Objective-C",
  commonlisp: "Common Lisp",
  emacslisp: "Emacs Lisp",
  webassembly: "WebAssembly",
  systemverilog: "SystemVerilog",
  capnproto: "Cap'n Proto",
  protobuf: "Protocol Buffers",
  powershell: "PowerShell",
  bash: "Shell",
  shell: "Shell",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  sass: "Sass",
  sql: "SQL",
  graphql: "GraphQL",
  hcl: "HCL",
  qml: "QML",
  glsl: "GLSL",
  hlsl: "HLSL",
  wgsl: "WGSL",
  cuda: "CUDA",
  opencl: "OpenCL",
  llvm: "LLVM IR"
};

const BUILD_LANGUAGE_IDS = new Set(["make", "cmake", "meson", "bazel", "dockerfile"]);
const IGNORED_LANGUAGE_ROLES = new Set(["generated", "docs", "asset"]);

type MarkerRule = {
  label: string;
  matches: (paths: string[], names: Set<string>) => boolean;
};

const hasPathSuffix = (paths: string[], suffix: string): boolean =>
  paths.some((candidate) => candidate === suffix || candidate.endsWith(`/${suffix}`));

const hasNamePrefix = (names: Set<string>, prefix: string): boolean =>
  [...names].some((name) => name.startsWith(prefix));

const hasNameSuffix = (names: Set<string>, suffix: string): boolean =>
  [...names].some((name) => name.endsWith(suffix));

const MARKER_RULES: MarkerRule[] = [
  { label: "Node.js", matches: (_paths, names) => names.has("package.json") },
  { label: "Vite", matches: (_paths, names) => hasNamePrefix(names, "vite.config.") },
  { label: "Next.js", matches: (_paths, names) => hasNamePrefix(names, "next.config.") },
  { label: "Python packaging", matches: (_paths, names) => names.has("pyproject.toml") || names.has("setup.py") || names.has("pipfile") || hasNamePrefix(names, "requirements") },
  { label: "Cargo", matches: (_paths, names) => names.has("cargo.toml") },
  { label: "Go modules", matches: (_paths, names) => names.has("go.mod") },
  { label: "Maven", matches: (_paths, names) => names.has("pom.xml") },
  { label: "Gradle", matches: (_paths, names) => names.has("build.gradle") || names.has("build.gradle.kts") || names.has("settings.gradle") || names.has("settings.gradle.kts") },
  { label: ".NET", matches: (_paths, names) => hasNameSuffix(names, ".csproj") || hasNameSuffix(names, ".fsproj") || hasNameSuffix(names, ".vbproj") || hasNameSuffix(names, ".sln") },
  { label: "Swift Package Manager", matches: (_paths, names) => names.has("package.swift") },
  { label: "Dart package", matches: (_paths, names) => names.has("pubspec.yaml") },
  { label: "Composer", matches: (_paths, names) => names.has("composer.json") },
  { label: "Bundler", matches: (_paths, names) => names.has("gemfile") },
  { label: "Mix", matches: (_paths, names) => names.has("mix.exs") },
  { label: "CMake", matches: (_paths, names) => names.has("cmakelists.txt") },
  { label: "Meson", matches: (_paths, names) => names.has("meson.build") },
  { label: "Autotools", matches: (_paths, names) => names.has("configure.ac") || names.has("configure.in") || names.has("makefile.am") },
  { label: "Make", matches: (_paths, names) => names.has("makefile") || names.has("gnumakefile") || hasNameSuffix(names, ".mk") },
  { label: "Bazel", matches: (_paths, names) => names.has("workspace") || names.has("workspace.bazel") || names.has("module.bazel") || names.has("build") || names.has("build.bazel") },
  { label: "Docker", matches: (_paths, names) => names.has("dockerfile") || names.has("containerfile") || names.has("compose.yaml") || names.has("compose.yml") || names.has("docker-compose.yaml") || names.has("docker-compose.yml") },
  { label: "Terraform", matches: (_paths, names) => hasNameSuffix(names, ".tf") },
  { label: "Zig build", matches: (paths) => hasPathSuffix(paths, "build.zig") }
];

function languageLabel(language: string): string {
  const normalized = language.toLowerCase();
  return LANGUAGE_LABELS[normalized]
    ?? normalized.split(/[_-]+/).filter(Boolean).map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`).join(" ");
}

function languageForHint(file: ScannedFile, hasCppImplementation: boolean, hasCImplementation: boolean): string | null {
  if (IGNORED_LANGUAGE_ROLES.has(file.role ?? "production")) return null;
  const language = file.detectedLanguage ?? file.language;
  if (!language || BUILD_LANGUAGE_IDS.has(language)) return null;
  if (language === "c" && file.ext === ".h" && hasCppImplementation && !hasCImplementation) return "cpp";
  return language;
}

export function codebaseHintsFromScan(scan: RepoScan): string[] {
  const hasCppImplementation = scan.files.some((file) => file.language === "cpp" && ![".h", ".hh", ".hpp", ".hxx", ".h++"].includes(file.ext));
  const hasCImplementation = scan.files.some((file) => file.language === "c" && file.ext === ".c");
  const counts = new Map<string, number>();
  for (const file of scan.files) {
    const language = languageForHint(file, hasCppImplementation, hasCImplementation);
    if (!language) continue;
    const label = languageLabel(language);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  const ranked = [...counts.entries()].sort((left, right) =>
    right[1] - left[1] || left[0].localeCompare(right[0])
  );
  const total = ranked.reduce((sum, [, count]) => sum + count, 0);
  const languages = ranked
    .filter(([, count], index) => index === 0 || (count >= 2 && count / Math.max(1, total) >= 0.05))
    .slice(0, MAX_LANGUAGE_HINTS)
    .map(([label]) => label);

  const paths = scan.files.map((file) => file.relPath.toLowerCase());
  const names = new Set(paths.map((candidate) => path.posix.basename(candidate)));
  const markers = MARKER_RULES
    .filter((rule) => rule.matches(paths, names))
    .map((rule) => rule.label);

  return [...new Set([...languages, ...markers])].slice(0, MAX_STACK_HINTS);
}

export async function detectCodebaseHints(projectRoot: string): Promise<string[]> {
  const scan = await scanRepository(projectRoot, {
    deadlineMs: Date.now() + ONBOARDING_SCAN_TIMEOUT_MS,
    maxFiles: ONBOARDING_SCAN_MAX_FILES,
    includeSizes: false
  });
  return codebaseHintsFromScan(scan);
}
