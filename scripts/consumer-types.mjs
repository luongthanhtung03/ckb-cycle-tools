/**
 * Type-checks the published .d.ts files the way a strict consumer without
 * @types/node sees them: strict, skipLibCheck false, `types: []`, default libs
 * (ES2022 + DOM, which CCC's own types need for AbortSignal and WebAssembly).
 *
 * A Node-only name in a public type (NodeJS.*, Buffer, process, ...) fails it.
 * It also fails when @types/node is pulled in anyway (a `/// <reference
 * types="node" />` somewhere), since that would hide such a leak.
 *
 * Used by test/public-types.test.ts (against a fresh declaration build) and by
 * scripts/pack-check.mjs (against the installed tarball).
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Every entry point in package.json `exports`. */
export const ENTRY_POINTS = ["ckb-cycle-tools", "ckb-cycle-tools/analyze", "ckb-cycle-tools/children", "ckb-cycle-tools/flame", "ckb-cycle-tools/replay", "ckb-cycle-tools/wasm"];

/** Writes consumer.ts and tsconfig.json into `dir`, where `ckb-cycle-tools` must resolve. */
export function writeConsumer(dir) {
  const lines = ENTRY_POINTS.map((p, i) => `import * as m${i} from "${p}";`);
  lines.push(`export const all = [${ENTRY_POINTS.map((_, i) => `m${i}`).join(", ")}];`, "");
  writeFileSync(join(dir, "consumer.ts"), lines.join("\n"));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, skipLibCheck: false, types: [], noEmit: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
      files: ["consumer.ts"],
    }),
  );
}

/** Runs this repository's tsc on `dir`; returns the problems found (empty when clean). */
export function checkConsumer(dir) {
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const r = spawnSync(process.execPath, [tsc, "-p", dir, "--listFiles"], { encoding: "utf8" });
  const out = `${r.stdout}${r.stderr}`;
  const problems = out.split(/\r?\n/).filter((l) => /error TS\d+/.test(l));
  const nodeTypes = out.split(/\r?\n/).filter((l) => /[\\/]@types[\\/]node[\\/]/.test(l));
  if (nodeTypes.length) problems.push(`@types/node was loaded (${nodeTypes[0].trim()}), which would hide Node-only names`);
  if (r.status !== 0 && !problems.length) problems.push(`tsc exited ${r.status}:\n${out}`);
  return problems;
}
