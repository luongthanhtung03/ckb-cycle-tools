/**
 * The docs against the code: every relative link and #anchor in the tracked
 * .md files resolves, docs/API.md names every public export, the version
 * mentions match package.json, and the TypeScript examples type-check against
 * src/ (through the package's `exports`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const mdFiles = execFileSync("git", ["ls-files", "*.md"], { encoding: "utf8" }).split("\n").filter(Boolean);
const read = (f: string) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
/** Text outside fenced code blocks: links and headings there are not markdown. */
const prose = (text: string) => text.replace(/^(```|~~~)[\s\S]*?^\1/gm, "");

/** GitHub's heading anchors: lowercase, punctuation dropped, spaces to "-", repeats numbered. */
function anchorsOf(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const m of prose(text).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const slug = m[1]
      .replace(/<[^>]+>/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  for (const m of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) out.add(m[1]);
  return out;
}

/** Every link target in a file's prose (inline code left out). */
function linksOf(text: string): string[] {
  const body = prose(text).replace(/`[^`\n]*`/g, "");
  return [...body.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|^\[[^\]]+\]:\s*(\S+)/gm)].map((m) => m[1] ?? m[2]);
}

describe("relative links and anchors", () => {
  it("finds the docs", () => {
    expect(mdFiles).toContain("README.md");
    expect(mdFiles).toContain("docs/API.md");
  });

  it.each(mdFiles)("%s", (file) => {
    const broken: string[] = [];
    for (const url of linksOf(read(file))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(url)) continue; // https:, mailto:, ...
      const [path, anchor] = url.split("#");
      const target = path ? resolve(dirname(file), decodeURIComponent(path)) : resolve(file);
      if (!existsSync(target)) broken.push(`${url}: no such file`);
      else if (anchor && statSync(target).isFile() && target.endsWith(".md") && !anchorsOf(read(target)).has(anchor.toLowerCase()))
        broken.push(`${url}: no such heading`);
    }
    expect(broken).toEqual([]);
  });

  it("reads GitHub's anchors", () => {
    const a = anchorsOf("# Per-script cycles: the `ckb-cycles` CLI\n## Limits\n## Limits\n```\n# not a heading\n```\n");
    expect([...a]).toEqual(["per-script-cycles-the-ckb-cycles-cli", "limits", "limits-1"]);
  });
});

// Every name a package entry point exports, from the source behind package.json `exports`.
const entries = Object.values(pkg.exports as Record<string, string>).map((p) => p.replace("./dist/", "src/").replace(/\.js$/, ".ts"));
const program = ts.createProgram(entries, {
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ES2022,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
});
const checker = program.getTypeChecker();
const publicNames = new Set(
  entries.flatMap((e) => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(e)!)!).map((s) => s.name)),
);

describe("docs/API.md", () => {
  const api = read("docs/API.md");

  it("finds the exports", () => {
    expect(entries).toContain("src/replay.ts");
    expect(publicNames.size).toBeGreaterThan(100);
    expect(publicNames).toContain("PUBLIC_RPC_NODES");
  });

  it.each([...publicNames])("documents %s", (name) => {
    expect(api).toMatch(new RegExp("`" + name + "[`(\\s<[]"));
  });

  it("documents every entry point", () => {
    for (const key of Object.keys(pkg.exports)) expect(api).toContain("`" + key.replace(/^\./, pkg.name) + "`");
  });

  it("says the current version", () => {
    expect(api).toContain(`ckb-cycle-tools ${pkg.version}.`);
  });
});

describe("README", () => {
  const readme = read("README.md");

  it("states the current version", () => {
    expect(readme).toMatch(new RegExp(`\\*\\*Status: v${pkg.version.replace(/\./g, "\\.")} on npm\\*\\*`));
    expect(readme).toContain(`(v${pkg.version}, ESM`);
  });

  it("links the API page", () => {
    expect(readme).toContain("(docs/API.md)");
  });

  // `name(` in backticks reads as a call into the library; it must be one.
  it("calls only public functions", () => {
    const notLibrary = new Set(["equal"]); // ckb-js-vm code quoted in a benchmark note
    const called = [...[readme, read("docs/API.md")].join("\n").matchAll(/`([A-Za-z_]\w*)\(/g)].map((m) => m[1]);
    expect(called.filter((n) => !publicNames.has(n) && !notLibrary.has(n))).toEqual([]);
  });
});

describe("CHANGELOG", () => {
  it("has the current version as its latest release", () => {
    expect(read("CHANGELOG.md").match(/^## (\d+\.\d+\.\d+) \((?!unreleased\))/m)?.[1]).toBe(pkg.version);
  });

  it("has at most one unreleased version, above the latest release and after it", () => {
    const headings = [...read("CHANGELOG.md").matchAll(/^## (\d+)\.(\d+)\.(\d+) \((unreleased|[^)]*)\)/gm)];
    const unreleased = headings.filter((h) => h[4] === "unreleased");
    expect(unreleased.length).toBeLessThanOrEqual(1);
    if (unreleased.length) {
      expect(headings[0]).toBe(unreleased[0]);
      const [a, b] = [headings[0], headings[1]].map((h) => [1, 2, 3].map((i) => Number(h[i])));
      expect(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).toBeGreaterThan(0);
    }
  });
});

describe("TypeScript examples", () => {
  // ```ts blocks, compiled as the package's users would import it.
  const blocks = mdFiles.flatMap((file) =>
    [...read(file).matchAll(/^```ts\n([\s\S]*?)^```/gm)].map((m, i) => ({ name: `${file.replace(/\W/g, "_")}_${i}.ts`, code: m[1] + "\nexport {};\n" })),
  );
  const paths: Record<string, string[]> = {};
  for (const [key, target] of Object.entries(pkg.exports as Record<string, string>))
    paths[key.replace(/^\./, pkg.name)] = [target.replace("./dist/", "./src/").replace(/\.js$/, ".ts")];

  it("finds them", () => {
    expect(blocks.length).toBeGreaterThan(0);
  });

  it("type-check against src/", () => {
    const dir = resolve("docs-examples");
    const files = new Map(blocks.map((b) => [join(dir, b.name).replace(/\\/g, "/"), b.code]));
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types: [],
      baseUrl: resolve("."),
      paths,
    };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (name, lang, ...rest) =>
      files.has(name) ? ts.createSourceFile(name, files.get(name)!, lang) : getSourceFile(name, lang, ...rest);
    const fileExists = host.fileExists;
    host.fileExists = (name) => files.has(name) || fileExists(name);
    const p = ts.createProgram([...files.keys()], options, host);
    const errors = ts
      .getPreEmitDiagnostics(p)
      .filter((d) => d.file && files.has(d.file.fileName))
      .map((d) => `${d.file!.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
    expect(errors).toEqual([]);
  }, 60_000);
});
