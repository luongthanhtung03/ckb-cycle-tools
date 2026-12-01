/**
 * The published types must not need @types/node: a strict consumer with
 * `types: []` and skipLibCheck false must type-check every entry point.
 * (1.7.0 shipped NodeJS.ProcessEnv / NodeJS.Platform in bench.d.ts and debugger.d.ts.)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error: a plain .mjs helper without types
import { checkConsumer, writeConsumer } from "../scripts/consumer-types.mjs";

// Inside node_modules, so @ckb-ccc/core resolves from the repository's own install.
mkdirSync("node_modules", { recursive: true });
const dir = mkdtempSync(join("node_modules", ".public-types-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("public types", () => {
  it("type-check for a strict consumer without @types/node", () => {
    // A declaration-only build into a scratch package that mirrors package.json
    // `exports`, so the real dist/ is left alone.
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkg.name, type: "module", exports: pkg.exports }));
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    const build = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--emitDeclarationOnly", "--outDir", join(dir, "dist")], { encoding: "utf8" });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    writeConsumer(dir);
    expect(checkConsumer(dir)).toEqual([]);
  }, 120_000);
});
