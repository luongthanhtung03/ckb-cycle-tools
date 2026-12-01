/**
 * Proves the npm package works for a stranger: packs it, installs the tarball
 * into an empty project, and uses it from there through the public entry point.
 *
 * Usage: npm run pack:check
 */
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkConsumer, writeConsumer } from "./consumer-types.mjs";

const dir = mkdtempSync(join(tmpdir(), "pack-check-"));
const app = join(dir, "app");
const sh = (cmd, cwd) => execSync(cmd, { cwd, stdio: ["ignore", "pipe", "inherit"] }).toString();
try {
  // Repository-only material (the mainnet atlas and its data, maintenance scripts) stays out of the package.
  const [listing] = JSON.parse(sh("npm pack --dry-run --json --ignore-scripts", process.cwd()));
  const stray = listing.files.map((f) => f.path).filter((p) => /^(atlas|scripts|test|benchmarks|demo|action)\//.test(p));
  if (stray.length) throw new Error(`the package would include repository-only files:\n  ${stray.join("\n  ")}`);
  sh(`npm pack --pack-destination "${dir}"`, process.cwd());
  const tgz = readdirSync(dir).find((f) => f.endsWith(".tgz"));
  mkdirSync(app);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  sh(`npm install --no-audit --no-fund "${join(dir, tgz)}"`, app);
  writeFileSync(
    join(app, "check.mjs"),
    `
import { profileTransaction, resolveDebugger } from "ckb-cycle-tools";
import { analyzeTransaction } from "ckb-cycle-tools/analyze";
import { execSync } from "node:child_process";
for (const f of [profileTransaction, resolveDebugger, analyzeTransaction]) {
  if (typeof f !== "function") throw new Error("missing export");
}
// The CLI as an installed bin, the way users run it.
const usage = execSync("npx --no-install ckb-cycles --help", { encoding: "utf8" });
if (!usage.startsWith("usage: ckb-cycles")) throw new Error("ckb-cycles bin");
console.log("ok: " + ${JSON.stringify(tgz)} + " installs, imports and runs ckb-cycles from a clean project");
`,
  );
  process.stdout.write(sh("node check.mjs", app));
  // The installed types, for a strict consumer without @types/node (types: [], skipLibCheck false).
  writeConsumer(app);
  const problems = checkConsumer(app);
  if (problems.length) throw new Error(`the published types do not check without @types/node:\n  ${problems.join("\n  ")}`);
  console.log("ok: every entry point type-checks with strict, skipLibCheck false and types: [] (no @types/node)");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
