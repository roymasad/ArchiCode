import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectCodebaseHints } from "../src/main/importer/stackHints";

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "archicode-stack-hints-"));
  await Promise.all(Object.entries(files).map(async ([relPath, content]) => {
    const absolute = path.join(root, relPath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }));
  return root;
}

const STACK_CASES: Array<{
  name: string;
  files: Record<string, string>;
  expected: string[];
}> = [
  {
    name: "TypeScript and Vite",
    files: {
      "package.json": "{}",
      "vite.config.ts": "export default {}",
      "src/App.tsx": "export const App = () => null;"
    },
    expected: ["TypeScript", "Node.js", "Vite"]
  },
  {
    name: "Python packaging",
    files: {
      "pyproject.toml": "[project]\nname = \"demo\"\n",
      "app/main.py": "def main(): pass\n"
    },
    expected: ["Python", "Python packaging"]
  },
  {
    name: "Rust and Cargo",
    files: {
      "Cargo.toml": "[package]\nname = \"demo\"\n",
      "src/main.rs": "fn main() {}\n"
    },
    expected: ["Rust", "Cargo"]
  },
  {
    name: "Go modules",
    files: {
      "go.mod": "module example.com/demo\n",
      "cmd/demo/main.go": "package main\nfunc main() {}\n"
    },
    expected: ["Go", "Go modules"]
  },
  {
    name: "Java and Maven",
    files: {
      "pom.xml": "<project />\n",
      "src/main/java/App.java": "class App {}\n"
    },
    expected: ["Java", "Maven"]
  },
  {
    name: ".NET",
    files: {
      "Demo.sln": "",
      "src/Demo.csproj": "<Project />\n",
      "src/Program.cs": "class Program {}\n"
    },
    expected: ["C#", ".NET"]
  },
  {
    name: "Elixir and Mix",
    files: {
      "mix.exs": "defmodule Demo.MixProject do\nend\n",
      "lib/demo.ex": "defmodule Demo do\nend\n"
    },
    expected: ["Elixir", "Mix"]
  }
];

describe("codebase onboarding stack hints", () => {
  it("recognizes an htop-style C and Autotools repository", async () => {
    const root = await makeRepo({
      "configure.ac": "AC_INIT([demo], [1.0])\n",
      "Makefile.am": "bin_PROGRAMS = demo\n",
      "main.c": "#include \"screen.h\"\nint main(void) { return 0; }\n",
      "screen.c": "#include \"screen.h\"\nvoid draw(void) {}\n",
      "screen.h": "void draw(void);\n"
    });

    expect(await detectCodebaseHints(root)).toEqual(["C", "Autotools"]);
  });

  it("treats shared .h headers as C++ when the implementation is C++", async () => {
    const root = await makeRepo({
      "CMakeLists.txt": "project(demo LANGUAGES CXX)\n",
      "src/main.cpp": "#include \"engine.h\"\nint main() { return 0; }\n",
      "src/engine.cpp": "#include \"engine.h\"\n",
      "src/engine.h": "class Engine {};\n"
    });

    expect(await detectCodebaseHints(root)).toEqual(["C++", "CMake"]);
  });

  it.each(STACK_CASES)("recognizes $name without a framework-specific detector", async ({ files, expected }) => {
    expect(await detectCodebaseHints(await makeRepo(files))).toEqual(expected);
  });

  it("reports the dominant languages in a mixed repository", async () => {
    const root = await makeRepo({
      "web/app.ts": "export const app = true;\n",
      "web/view.ts": "export const view = true;\n",
      "service/app.py": "def app(): pass\n",
      "service/store.py": "def store(): pass\n",
      "native/main.rs": "fn main() {}\n",
      "native/lib.rs": "pub fn run() {}\n"
    });

    expect(await detectCodebaseHints(root)).toEqual(["Python", "Rust", "TypeScript"]);
  });
});
