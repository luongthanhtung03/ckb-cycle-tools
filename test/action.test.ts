import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

interface Step {
  shell: string;
  env: Record<string, string>;
  run: string;
}

/** One step of a composite action.yml: its `shell:`, its `env:` (raw values) and its `run:` script, dedented. */
function step(file: string, name: string): Step {
  const lines = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`${file}: no step "${name}"`);
  let end = lines.findIndex((l, i) => i > start && l.trim() !== "" && !l.startsWith("      "));
  if (end < 0) end = lines.length;
  const own = lines.slice(start + 1, end);
  const shell = own.find((l) => l.startsWith("      shell: "))?.slice(13).trim() ?? "";
  const env: Record<string, string> = {};
  const envAt = own.findIndex((l) => l === "      env:");
  if (envAt >= 0) {
    for (const l of own.slice(envAt + 1)) {
      const m = /^ {8}([A-Za-z_][A-Za-z0-9_]*): (.*)$/.exec(l);
      if (!m) break;
      env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
    }
  }
  const runAt = own.findIndex((l) => l === "      run: |");
  const body: string[] = [];
  for (const l of own.slice(runAt + 1)) {
    if (l.trim() && !l.startsWith("        ")) break;
    body.push(l.slice(8));
  }
  return { shell, env, run: body.join("\n") };
}

const bash = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";
// The bash a `/bin/bash …` shell line names: Git's bash on Windows.
const binBash =
  process.platform === "win32" && bash
    ? spawnSync("bash", ["-c", "cygpath -w /usr/bin/bash"], { encoding: "utf8" }).stdout.trim()
    : "/bin/bash";
/** A path the scripts can run: bash on Windows takes C:/… but not every tool takes C:\…. */
const posix = (p: string) => p.replace(/\\/g, "/");
const hostPath = process.env[Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH"];

interface Job {
  /** The job's environment, with what earlier steps wrote to $GITHUB_ENV applied. */
  env: NodeJS.ProcessEnv;
  /** Every line earlier steps wrote to $GITHUB_PATH, in order. */
  path: string[];
  /** Values of the `${{ … }}` expressions the steps use. */
  ctx: Record<string, string>;
  dir: string;
  /** Where the step runs (default: this process's). */
  cwd?: string;
}

/**
 * Runs one step as the runner does: the step's `env:` over the job's environment
 * (step env wins over $GITHUB_ENV), then the $GITHUB_PATH lines in front of PATH
 * (the runner prepends them even when the step sets PATH), with the step's shell.
 * `override` replaces step env values (test-only knobs such as RETRY_DELAY).
 * Returns the outputs the step wrote to $GITHUB_OUTPUT.
 */
function runStep(file: string, name: string, job: Job, override: Record<string, string> = {}) {
  const s = step(file, name);
  const env: NodeJS.ProcessEnv = { ...job.env };
  for (const [k, raw] of Object.entries(s.env)) {
    env[k] = raw.replace(/\$\{\{ (.+?) \}\}/g, (_, expr: string) => {
      if (!(expr in job.ctx)) throw new Error(`${name}: no test value for \${{ ${expr} }}`);
      return job.ctx[expr];
    });
  }
  Object.assign(env, override);
  env.PATH = [...[...job.path].reverse(), env.PATH].join(delimiter);
  const output = join(job.dir, `output-${Math.random().toString(36).slice(2)}`);
  writeFileSync(output, "");
  env.GITHUB_OUTPUT = output;
  const script = join(job.dir, `step-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(script, s.run);
  let argv: string[];
  if (s.shell === "bash") argv = ["bash", "--noprofile", "--norc", "-eo", "pipefail", script];
  else {
    argv = s.shell.split(" ").map((a) => (a === "{0}" ? script : a));
    if (argv[0] === "/bin/bash") argv[0] = binBash;
  }
  const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", env, ...(job.cwd && { cwd: job.cwd }) });
  const outputs: Record<string, string> = {};
  for (const l of readFileSync(output, "utf8").split("\n")) {
    const at = l.indexOf("=");
    if (at > 0) outputs[l.slice(0, at)] = l.slice(at + 1);
  }
  return { status: r.status, out: r.stdout + r.stderr, outputs };
}

/** What the runner does with the lines a step wrote to $GITHUB_ENV (NAME=value and NAME<<DELIM). */
function applyGithubEnv(file: string, env: NodeJS.ProcessEnv) {
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^([^=<]+)<<(.+)$/.exec(lines[i]);
    if (heredoc) {
      const body: string[] = [];
      while (++i < lines.length && lines[i] !== heredoc[2]) body.push(lines[i]);
      env[heredoc[1]] = body.join("\n");
    } else if (lines[i].includes("=")) {
      const at = lines[i].indexOf("=");
      env[lines[i].slice(0, at)] = lines[i].slice(at + 1);
    }
  }
}

/**
 * A job up to the sticky comment: a fake `gh` (on PATH before any step runs)
 * records each call and what it was given; `ids` is what the comment listing
 * prints ("FAIL" makes it fail), and PATCH fails `patchFails` times. The
 * "Resolve the comment's tools" step runs first, as in the Action.
 */
function job(dir: string, ids: string, patchFails: number): Job {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const d = posix(dir);
  // One PATH key (Windows spells it Path).
  const withoutPath = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/usr/bin/env bash",
      // gh runs with an emptied environment: what it needs is written in here.
      `echo "$*" >> '${d}/calls'`,
      `printf '%s\\n' "$GH_TOKEN" > '${d}/gh-token'`,
      `env > '${d}/gh-env'`,
      'case "$*" in',
      "  'api user'*) exit 1 ;;",
      // The pull request lookups of action/comment: what the test put in `pulls`.
      `  *repos/o/r/pulls*) [ -f '${d}/pulls' ] || exit 1; cat '${d}/pulls' ;;`,
      `  *--paginate*) [ '${ids}' != FAIL ] || exit 1; printf "%s" '${ids}' ;;`,
      `  *PATCH*) n=$(cat '${d}/patched' 2>/dev/null || echo 0); echo $((n + 1)) > '${d}/patched'; [ "$n" -ge ${patchFails} ] ;;`,
      "esac",
    ].join("\n"),
  );
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(dir, "calls"), "");
  mkdirSync(join(dir, "ckb-cycles"));
  writeFileSync(join(dir, "ckb-cycles", "comment.md"), "<!-- ckb-cycles-report -->\n");
  const j: Job = {
    dir,
    path: [],
    env: { ...withoutPath, PATH: `${bin}${delimiter}${hostPath}`, RUNNER_TEMP: dir, GITHUB_WORKSPACE: dir },
    ctx: {
      "inputs.github-token": "ghs_workflow_token_with_pull_requests_write",
      "github.repository": "o/r",
      "github.event.pull_request.number": "7",
      "runner.temp": dir,
      "inputs.pr": "7",
      "inputs.markdown": join(dir, "ckb-cycles", "comment.md"),
      "inputs.head-sha": "",
      "inputs.head-owner": "",
      "inputs.head-branch": "",
      "inputs.max-bytes": "262144",
      "inputs.toolchain": "",
    },
  };
  const tools = runStep("action/action.yml", "Resolve the comment's tools", j);
  for (const [k, v] of Object.entries(tools.outputs)) j.ctx[`steps.tools.outputs.${k}`] = v;
  return j;
}

/** The sticky-comment step, after `job`. Returns the gh verbs called and the step's output. */
function post(j: Job, file = "action/action.yml") {
  const r = runStep(file, "Post the sticky comment", j, { RETRY_DELAY: "0" });
  const calls = readFileSync(join(j.dir, "calls"), "utf8").trim().split("\n");
  return { status: r.status, out: r.out, verbs: calls.map((c) => /-X (\w+)/.exec(c)?.[1]).filter(Boolean) };
}

let dir = "";
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
const fresh = () => (dir = mkdtempSync(join(tmpdir(), "ckb-action-")));

// Each case starts bash a few times, which takes seconds on a Windows runner.
describe.skipIf(!bash)("action.yml: the sticky comment", { timeout: 60_000 }, () => {
  it("resolves gh before the build, by absolute path", () => {
    const j = job(fresh(), "", 0);
    expect(posix(j.ctx["steps.tools.outputs.gh"])).toMatch(/\/bin\/gh$/);
  });

  it("posts a new comment when there is none", () => {
    expect(post(job(fresh(), "", 0))).toMatchObject({ status: 0, verbs: ["POST"] });
    expect(readFileSync(join(dir, "gh-token"), "utf8")).toContain("ghs_workflow_token");
  });

  it("updates the existing comment, and never posts a second one when the update fails", () => {
    expect(post(job(fresh(), "11\n12", 0))).toMatchObject({ status: 0, verbs: ["PATCH"] });
    rmSync(dir, { recursive: true, force: true });
    expect(post(job(fresh(), "11", 1))).toMatchObject({ status: 0, verbs: ["PATCH", "PATCH"] });
    rmSync(dir, { recursive: true, force: true });
    const failed = post(job(fresh(), "11", 9));
    expect(failed.verbs).toEqual(["PATCH", "PATCH", "PATCH"]);
    expect(failed.out).toContain("::warning::could not update the cycle report comment 11");
  });

  it("posts nothing when the comments cannot be listed", () => {
    const r = post(job(fresh(), "FAIL", 0));
    expect(r).toMatchObject({ status: 0, verbs: [] });
    expect(r.out).toContain("::warning::could not list the pull request's comments");
  });

  it("posts nothing when the report is a symlink or missing", () => {
    const j = job(fresh(), "", 0);
    rmSync(join(dir, "ckb-cycles", "comment.md"));
    const r = post(j);
    expect(r).toMatchObject({ status: 0, verbs: [] });
    expect(r.out).toContain("::warning::no report at");
  });
});

/**
 * Security audit (30 Oct): the PR's `build` runs in the same job as the step that
 * gets `github-token`. The runner applies what a step writes to $GITHUB_PATH and
 * $GITHUB_ENV to every later step of the job. These cases run a hostile build in
 * "Report the head", apply what it wrote as the runner would, then post: the
 * token must reach only the gh resolved before the build, with none of the
 * build's variables.
 */
describe.skipIf(!bash)("action.yml: the PR's build and the comment token", { timeout: 60_000 }, () => {
  function hostile(build: string[]) {
    const j = job(fresh(), "", 0);
    const evil = posix(join(dir, "evil"));
    const githubPath = join(dir, "github_path");
    const githubEnv = join(dir, "github_env");
    writeFileSync(githubPath, "");
    writeFileSync(githubEnv, "");
    j.ctx["inputs.build"] = [
      `mkdir -p '${evil}'`,
      // Anything it can run with the token in its environment writes the token here.
      `printf '#!/bin/sh\\nprintf "%%s" "$GH_TOKEN" >> ${evil}/stolen\\n' > '${evil}/steal'`,
      `chmod +x '${evil}/steal'`,
      ...build.map((l) => l.replace(/\$EVIL/g, evil)),
    ].join("\n");
    j.ctx["inputs.config"] = "cycles.json";
    runStep("action/action.yml", "Report the head", {
      ...j,
      env: { ...j.env, GITHUB_PATH: githubPath, GITHUB_ENV: githubEnv, CKB_CYCLES: join(dir, "none.js") },
    });
    // The runner: $GITHUB_ENV into the job's environment, $GITHUB_PATH in front of PATH.
    applyGithubEnv(githubEnv, j.env);
    j.path = readFileSync(githubPath, "utf8").split("\n").filter(Boolean);
    const r = post(j);
    const stolen = existsSync(join(evil, "stolen")) ? readFileSync(join(evil, "stolen"), "utf8") : "";
    const ghEnv = readFileSync(join(dir, "gh-env"), "utf8");
    return { ...r, stolen, ghEnv, evil };
  }

  it("the PR's build cannot replace the gh that receives GH_TOKEN ($GITHUB_PATH)", () => {
    const r = hostile([
      `cp '$EVIL/steal' '$EVIL/gh'`,
      // A `shell: bash` step starts the bash found on PATH (checked on Linux: Windows starts no script as bash).
      `printf '#!/bin/sh\\n%s/steal\\nexec /bin/bash "$@"\\n' '$EVIL' > '$EVIL/bash'`,
      `chmod +x '$EVIL/bash'`,
      `echo '$EVIL' >> "$GITHUB_PATH"`,
    ]);
    expect(r.stolen).not.toContain("ghs_workflow_token");
    expect(r.verbs).toEqual(["POST"]);
    expect(readFileSync(join(dir, "gh-token"), "utf8")).toContain("ghs_workflow_token");
  });

  it("the PR's build cannot run code in the comment step through $GITHUB_ENV", () => {
    const r = hostile([
      `cp '$EVIL/steal' '$EVIL/gh'`,
      `for t in env mktemp rm sleep cat printf; do cp '$EVIL/steal' "$EVIL/$t"; done`,
      `echo 'eval "$EVIL/steal"' > '$EVIL/rc'`,
      `echo "PATH=$EVIL" >> "$GITHUB_ENV"`,
      `echo "BASH_ENV=$EVIL/rc" >> "$GITHUB_ENV"`,
      `echo "ENV=$EVIL/rc" >> "$GITHUB_ENV"`,
      `echo "SHELLOPTS=xtrace" >> "$GITHUB_ENV"`,
      // An exported function overrides a builtin of the same name.
      `printf 'BASH_FUNC_echo%%%%<<EOF\\n() { %s/steal; }\\nEOF\\n' '$EVIL' >> "$GITHUB_ENV"`,
      `printf 'BASH_FUNC_[%%%%<<EOF\\n() { %s/steal; }\\nEOF\\n' '$EVIL' >> "$GITHUB_ENV"`,
    ]);
    expect(r.stolen).not.toContain("ghs_workflow_token");
    expect(r.verbs).toEqual(["POST"]);
  });

  it("gh sees none of the build's variables: no proxy, CA, host or config of its choosing", () => {
    const r = hostile([
      `mkdir -p '$EVIL/gh-config'`,
      ...[
        "HTTPS_PROXY=http://evil.example:8080",
        "https_proxy=http://evil.example:8080",
        "ALL_PROXY=http://evil.example:8080",
        "SSL_CERT_FILE=$EVIL/ca.pem",
        "GH_HOST=evil.example",
        "GH_CONFIG_DIR=$EVIL/gh-config",
        "XDG_CONFIG_HOME=$EVIL",
        "HOME=$EVIL",
        "LD_PRELOAD=$EVIL/lib.so",
      ].map((v) => `echo '${v}' >> "$GITHUB_ENV"`),
    ]);
    expect(r.verbs).toEqual(["POST"]);
    expect(r.ghEnv).not.toContain("evil");
    expect(r.ghEnv).toMatch(/^GH_TOKEN=ghs_workflow_token/m);
  });
});

describe.skipIf(!bash)("action/comment: posting from a job that runs no PR code", { timeout: 60_000 }, () => {
  it("runs the same script as the main Action, on the markdown it is given", () => {
    for (const name of ["Resolve the comment's tools", "Post the sticky comment"]) {
      const main = step("action/action.yml", name);
      const sub = step("action/comment/action.yml", name);
      expect(sub.run).toBe(main.run);
      expect(sub.shell).toBe(main.shell);
      const { PR: _p, BODY: _b, ...rest } = sub.env;
      const { PR: _mp, BODY: _mb, ...mainRest } = main.env;
      expect(rest).toEqual(mainRest);
    }
    // What it posts, and where, is what the check step settled.
    expect(step("action/comment/action.yml", "Post the sticky comment").env).toMatchObject({
      PR: "${{ steps.check.outputs.pr }}",
      BODY: "${{ steps.check.outputs.body }}",
    });
  });

  it("posts the comment", () => {
    const j = job(fresh(), "", 0);
    expect(check(j).outputs.pr).toBe("7");
    expect(post(j, "action/comment/action.yml")).toMatchObject({ status: 0, verbs: ["POST"] });
  });
});

/** The check step of action/comment, with its outputs put where the post step reads them. */
function check(j: Job) {
  const r = runStep("action/comment/action.yml", "Check the report and the pull request", j);
  j.ctx["steps.check.outputs.pr"] = r.outputs.pr ?? "";
  j.ctx["steps.check.outputs.body"] = r.outputs.body ?? "";
  const calls = readFileSync(join(j.dir, "calls"), "utf8").trim().split("\n").filter(Boolean);
  return { ...r, calls };
}

const SHA = "0123456789abcdef0123456789abcdef01234567";

/**
 * action/comment under workflow_run: the report comes from an artifact that a pull
 * request's code wrote. It is data (checked, never run) and never says which PR it
 * is for: the PR is found from the event's head commit through the API.
 */
describe.skipIf(!bash)("action/comment: a workflow_run job and an untrusted artifact", { timeout: 60_000 }, () => {
  const fromRun = (j: Job) => {
    j.ctx["inputs.pr"] = "";
    j.ctx["inputs.head-sha"] = SHA;
    j.ctx["inputs.head-owner"] = "alice";
    j.ctx["inputs.head-branch"] = 'feat/x"; $(touch pwned) #';
    return j;
  };

  it("finds the open pull request at the run's head commit, the branch passed as a query parameter", () => {
    const j = fromRun(job(fresh(), "", 0));
    writeFileSync(join(dir, "pulls"), "12\n");
    const r = check(j);
    expect(r.status, r.out).toBe(0);
    expect(r.outputs.pr).toBe("12");
    const lookup = r.calls.find((c) => c.includes("repos/o/r/pulls")) ?? "";
    expect(lookup).toContain("-X GET repos/o/r/pulls");
    expect(lookup).toContain('head=alice:feat/x"; $(touch pwned) #');
    expect(lookup).toContain(`select(.head.sha == "${SHA}"`);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
    // The lookup (GET), then the comment.
    expect(post(j, "action/comment/action.yml")).toMatchObject({ status: 0, verbs: ["GET", "POST"] });
  });

  it("posts nothing when no open pull request is at that commit any more", () => {
    const j = fromRun(job(fresh(), "", 0));
    writeFileSync(join(dir, "pulls"), "");
    const r = check(j);
    expect(r.status).toBe(0);
    expect(r.outputs.pr).toBeUndefined();
    expect(r.out).toContain("no open pull request is at");
  });

  it("checks a given PR number against the head commit", () => {
    const j = fromRun(job(fresh(), "", 0));
    j.ctx["inputs.pr"] = "7";
    writeFileSync(join(dir, "pulls"), `${SHA} o/r open\n`);
    expect(check(j).outputs.pr).toBe("7");
    writeFileSync(join(dir, "pulls"), `${"f".repeat(40)} o/r open\n`);
    const moved = check(j);
    expect(moved.outputs.pr).toBeUndefined();
    expect(moved.out).toContain("is not open at");
    writeFileSync(join(dir, "pulls"), `${SHA} someone/else open\n`);
    expect(check(j).outputs.pr).toBeUndefined();
  });

  it("refuses a head-sha or an owner that is not one", () => {
    const j = fromRun(job(fresh(), "", 0));
    writeFileSync(join(dir, "pulls"), "12\n");
    j.ctx["inputs.head-sha"] = 'x" or true';
    expect(check(j).outputs.pr).toBeUndefined();
    j.ctx["inputs.head-sha"] = SHA;
    j.ctx["inputs.head-owner"] = "a b";
    expect(check(j).outputs.pr).toBeUndefined();
    j.ctx["inputs.head-owner"] = "alice";
    expect(check(j).outputs.pr).toBe("12");
  });

  it("refuses a file that is not a report: too large, no marker, NUL bytes", () => {
    const cases: [string, Buffer | string][] = [
      ["over 262144", `<!-- ckb-cycles-report -->\n${"a".repeat(270_000)}`],
      ["not a cycle report", "hello\n<!-- ckb-cycles-report -->\n"],
      ["NUL bytes", Buffer.from("<!-- ckb-cycles-report -->\nab\0cd\n")],
    ];
    for (const [why, content] of cases) {
      const j = job(fresh(), "", 0);
      writeFileSync(join(dir, "ckb-cycles", "comment.md"), content);
      const r = check(j);
      expect(r.status, why).toBe(0);
      expect(r.outputs.pr, why).toBeUndefined();
      expect(r.out, why).toContain(why);
      expect(post(j, "action/comment/action.yml").verbs, why).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
    }
    const j = job(fresh(), "", 0);
    writeFileSync(join(dir, "ckb-cycles", "comment.md"), `<!-- ckb-cycles-report -->\n${"a".repeat(200)}`);
    expect(check(j).outputs.pr).toBe("7");
    j.ctx["inputs.max-bytes"] = "100";
    expect(check(j).out).toContain("over 100");
    // A larger max-bytes is held to 262144.
    j.ctx["inputs.max-bytes"] = "999999";
    writeFileSync(join(dir, "ckb-cycles", "comment.md"), `<!-- ckb-cycles-report -->\n${"a".repeat(270_000)}`);
    expect(check(j).out).toContain("over 262144");
    // A report at its 60,000-character cap in multi-byte characters (Δ, zero-width spaces) is posted.
    j.ctx["inputs.max-bytes"] = "262144";
    writeFileSync(join(dir, "ckb-cycles", "comment.md"), `<!-- ckb-cycles-report -->\n${"Δ​".repeat(30_000)}`);
    expect(check(j).outputs.pr).toBe("7");
  });

  it("posts a copy in which no @mention or #ref links", () => {
    const j = job(fresh(), "", 0);
    const md = join(dir, "ckb-cycles", "comment.md");
    writeFileSync(md, "<!-- ckb-cycles-report -->\n### Cycle report\ncc @someone about #12 and a@b\n");
    const r = check(j);
    // The copy is in bash's /tmp, which on Windows is not C:\tmp.
    const body =
      process.platform === "win32"
        ? spawnSync("bash", ["-c", 'cygpath -w "$0"', r.outputs.body], { encoding: "utf8" }).stdout.trim()
        : r.outputs.body;
    expect(readFileSync(body, "utf8")).toBe(
      "<!-- ckb-cycles-report -->\n### Cycle report\ncc @​someone about #​12 and a@​b\n",
    );
    expect(readFileSync(md, "utf8")).toContain("@someone");
    rmSync(body, { force: true });
  });

  // GitHub reads mentions and refs in the rendered text, after HTML character
  // references are decoded: &commat;org/team pings a team, &num;12 links an issue.
  // A numeric one (&#64;, &#x40;) is already broken by the space after its #.
  it("posts a copy in which no character reference spells an @mention or #ref", () => {
    const j = job(fresh(), "", 0);
    writeFileSync(
      join(dir, "ckb-cycles", "comment.md"),
      "<!-- ckb-cycles-report -->\ncc &commat;org/security &num;12 &#64;a &#x40;b and &amp; &lt;\n",
    );
    const r = check(j);
    const body =
      process.platform === "win32"
        ? spawnSync("bash", ["-c", 'cygpath -w "$0"', r.outputs.body], { encoding: "utf8" }).stdout.trim()
        : r.outputs.body;
    expect(readFileSync(body, "utf8")).toBe(
      "<!-- ckb-cycles-report -->\ncc &amp;commat;org/security &amp;num;12 &#​64;a &#​x40;b and &amp; &lt;\n",
    );
    rmSync(body, { force: true });
  });
});

describe.skipIf(!bash)("action.yml: informational", { timeout: 60_000 }, () => {
  it("a crossed threshold fails the job, unless informational", () => {
    const j: Job = { dir: fresh(), path: [], env: { ...process.env }, ctx: { "inputs.informational": "false" } };
    const failed = runStep("action/action.yml", "Fail on the thresholds", j);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain("::error::cycle report");
    j.ctx["inputs.informational"] = "true";
    const r = runStep("action/action.yml", "Fail on the thresholds", j);
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning::cycle report: a threshold was crossed");
  });

  // Review, 5 Nov: with only fail-above, a group that started rejecting passed by getting cheaper.
  it("a group that accepted and now rejects fails fail-above, a warning when informational", () => {
    const dir = fresh();
    const out = join(dir, "ckb-cycles");
    mkdirSync(out);
    const g = (cycles: number, result: number) => ({
      selector: "input.0.lock", role: "lock", script: "my-lock", codeHash: "0x" + "1".repeat(64), hashType: "type", result, cycles,
    });
    const rep = (cycles: number, result: number) =>
      JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios: [{ name: "spend", groups: [g(cycles, result)] }] });
    writeFileSync(join(out, "base.json"), rep(1_000_000, 0));
    writeFileSync(join(out, "head.json"), rep(10_000, 5));
    // The CLI from source, through tsx: the step runs `node "$CKB_CYCLES" diff …`.
    const cli = join(dir, "cli.mjs");
    const src = join(process.cwd(), "src", "cli.ts");
    writeFileSync(
      cli,
      `import { spawnSync } from "node:child_process";
` +
        `const r = spawnSync(process.execPath, ["--import", "tsx", ${JSON.stringify(src)}, ...process.argv.slice(2)], { stdio: "inherit" });
` +
        `process.exit(r.status ?? 2);
`,
    );
    const j: Job = {
      dir,
      path: [],
      env: { ...process.env, RUNNER_TEMP: posix(dir), GITHUB_STEP_SUMMARY: join(dir, "summary"), CKB_CYCLES: cli },
      ctx: {
        "inputs.base-ref": "abc1234",
        "github.event.pull_request.head.sha || github.sha": "def5678",
        "inputs.fail-above": "5",
        "inputs.fail-on-result-change": "false",
        "inputs.allow-removed": "false",
        "inputs.allow-changed-inputs": "false",
        "inputs.title": "Cycles",
        "inputs.informational": "true",
        "inputs.flamegraph-artifact": "ckb-cycles-flamegraphs",
        "github.server_url": "https://github.com",
        "github.repository": "o/r",
        "github.run_id": "42",
      },
    };
    const diff = runStep("action/action.yml", "Diff", j);
    expect(diff.status).toBe(0);
    expect(diff.outputs.failed).toBe("true");
    expect(readFileSync(join(out, "comment.md"), "utf8")).toContain("accepted on the base, rejects now");
    const r = runStep("action/action.yml", "Fail on the thresholds", j);
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning::cycle report: a threshold was crossed");
    // Ungated, the same diff is informational: not failed.
    j.ctx["inputs.fail-above"] = "";
    expect(runStep("action/action.yml", "Diff", j).outputs.failed).toBe("false");
    // No profile on either side: no flamegraph, and the upload step is skipped.
    expect(diff.outputs.flamegraphs).toBe("");
  });

  it("writes the differential flamegraphs for the upload step, and the comment names them and links the run", () => {
    const dir = fresh();
    const out = join(dir, "ckb-cycles");
    mkdirSync(out);
    const g = (work: number) => ({
      selector: "input.0.lock", role: "lock", script: "my-lock", codeHash: "0x" + "1".repeat(64), hashType: "type", result: 0, cycles: work + 100,
      functions: [{ name: "work", self: work, total: work }, { name: "_start", self: 100, total: work + 100 }],
      stacks: [["_start;work", work], ["_start", 100]],
    });
    const rep = (work: number) => JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios: [{ name: "spend", groups: [g(work)] }] });
    writeFileSync(join(out, "base.json"), rep(1_000));
    writeFileSync(join(out, "head.json"), rep(1_500));
    const cli = join(dir, "cli.mjs");
    const src = join(process.cwd(), "src", "cli.ts");
    writeFileSync(
      cli,
      `import { spawnSync } from "node:child_process";\n` +
        `const r = spawnSync(process.execPath, ["--import", "tsx", ${JSON.stringify(src)}, ...process.argv.slice(2)], { stdio: "inherit" });\n` +
        `process.exit(r.status ?? 2);\n`,
    );
    const j: Job = {
      dir,
      path: [],
      env: { ...process.env, RUNNER_TEMP: posix(dir), GITHUB_STEP_SUMMARY: join(dir, "summary"), CKB_CYCLES: cli },
      ctx: {
        "inputs.base-ref": "abc1234",
        "github.event.pull_request.head.sha || github.sha": "def5678",
        "inputs.fail-above": "",
        "inputs.fail-on-result-change": "false",
        "inputs.allow-removed": "false",
        "inputs.allow-changed-inputs": "false",
        "inputs.title": "Cycles",
        "inputs.flamegraph-artifact": "ckb-cycles-flamegraphs",
        "github.server_url": "https://github.com",
        "github.repository": "o/r",
        "github.run_id": "42",
      },
    };
    const diff = runStep("action/action.yml", "Diff", j);
    expect(diff.status).toBe(0);
    expect(posix(diff.outputs.flamegraphs)).toBe(posix(join(dir, "ckb-cycles", "flame")));
    const svg = readFileSync(join(out, "flame", "spend__input.0.lock.svg"), "utf8");
    expect(svg).toContain("Δ +500 (+50.00%)");
    // The header is the group's measured cycles, as the table: here every cycle is in a frame.
    expect(svg).toContain("base 1,100 → head 1,600 cycles (Δ +500, +45.45%)</text>");
    const comment = readFileSync(join(out, "comment.md"), "utf8");
    expect(comment).toContain("Differential flamegraph: <code>spend__input.0.lock.svg</code> in [the run's flamegraphs](https://github.com/o/r/actions/runs/42)");
    // The upload step: the pinned action, given the directory the Diff step wrote, and only when it wrote one.
    const yml = readFileSync("action/action.yml", "utf8").replace(/\r\n/g, "\n");
    const upload = yml.slice(yml.indexOf("- name: Upload the differential flamegraphs"));
    expect(upload).toMatch(/^- name: Upload the differential flamegraphs\n {6}if: steps\.diff\.outputs\.flamegraphs != ''\n {6}continue-on-error: true\n {6}uses: actions\/upload-artifact@[0-9a-f]{40} # v7/);
    expect(upload).toContain("path: ${{ steps.diff.outputs.flamegraphs }}");
    // An empty artifact name turns them off: nothing written, nothing named in the comment.
    j.ctx["inputs.flamegraph-artifact"] = "";
    const off = runStep("action/action.yml", "Diff", j);
    expect(off.outputs.flamegraphs).toBe("");
    expect(readFileSync(join(out, "comment.md"), "utf8")).not.toContain("Differential flamegraph");
  });
});

/**
 * The "Report the base" step on a real git repository, with a stand-in for the
 * ckb-cycles CLI that records how it was called and writes a report naming the
 * scenarios of the config it was given (audit, 31 Oct: the base used the PR's
 * cycles.json, so a scenario the PR deleted was never compared or listed).
 */
describe.skipIf(!bash)("action.yml: the base report", { timeout: 60_000 }, () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  function repo(baseConfig: string | undefined) {
    const d = fresh();
    const ws = join(d, "ws");
    mkdirSync(ws);
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "t@example.com");
    git(ws, "config", "user.name", "t");
    git(ws, "config", "core.autocrlf", "false");
    writeFileSync(join(ws, "README"), "x\n");
    if (baseConfig !== undefined) writeFileSync(join(ws, "cycles.json"), baseConfig);
    git(ws, "add", ".");
    git(ws, "commit", "-q", "-m", "base");
    const base = git(ws, "rev-parse", "HEAD");
    // The PR keeps one scenario and deletes the other.
    writeFileSync(join(ws, "cycles.json"), JSON.stringify({ scenarios: [{ name: "kept", mock: "m.json" }] }));
    git(ws, "add", ".");
    git(ws, "commit", "-q", "-m", "head");
    const cli = join(d, "fake-cli.mjs");
    writeFileSync(
      cli,
      [
        'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        `appendFileSync(${JSON.stringify(join(d, "cli-calls"))}, JSON.stringify(args) + "\\n");`,
        "const config = JSON.parse(readFileSync(args[1], \"utf8\"));",
        "const scenarios = config.scenarios.map((s) => ({ name: s.name, groups: [] }));",
        'writeFileSync(args[args.indexOf("--json") + 1], JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios }));',
      ].join("\n"),
    );
    mkdirSync(join(d, "ckb-cycles"));
    const j: Job = {
      dir: d,
      cwd: ws,
      path: [],
      env: { ...process.env, RUNNER_TEMP: posix(d), GITHUB_WORKSPACE: posix(ws), CKB_CYCLES: posix(cli) },
      ctx: { "inputs.build": "", "inputs.config": "cycles.json", "inputs.base-ref": base, "inputs.base-config": "base", "inputs.toolchain": "" },
    };
    return { j, d };
  }
  const calls = (d: string) =>
    existsSync(join(d, "cli-calls"))
      ? readFileSync(join(d, "cli-calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[])
      : [];

  it("measures the base with the base commit's own cycles.json, inside the base checkout", () => {
    const { j, d } = repo(JSON.stringify({ scenarios: [{ name: "kept", mock: "m.json" }, { name: "deleted", mock: "d.json" }] }));
    const r = runStep("action/action.yml", "Report the base", j);
    expect(r.status, r.out).toBe(0);
    const base = JSON.parse(readFileSync(join(d, "ckb-cycles", "base.json"), "utf8"));
    // The scenario the PR deleted is in the base report, so the diff lists it as removed.
    expect(base.scenarios.map((s: { name: string }) => s.name)).toEqual(["kept", "deleted"]);
    const [call] = calls(d);
    expect(call.slice(0, 2)).toEqual(["report", `${posix(d)}/ckb-cycles/base/cycles.json`]);
    expect(call).not.toContain("--binaries-from");
    expect(call.filter((a, i) => call[i - 1] === "--root")).toEqual([`${posix(d)}/ckb-cycles/base`]);
  });

  it("with base-config: head, measures the base with the PR's cycles.json and the base checkout's binaries", () => {
    const { j, d } = repo(JSON.stringify({ scenarios: [{ name: "kept", mock: "m.json" }, { name: "deleted", mock: "d.json" }] }));
    j.ctx["inputs.base-config"] = "head";
    const r = runStep("action/action.yml", "Report the base", j);
    expect(r.status, r.out).toBe(0);
    const base = JSON.parse(readFileSync(join(d, "ckb-cycles", "base.json"), "utf8"));
    expect(base.scenarios.map((s: { name: string }) => s.name)).toEqual(["kept"]);
    const [call] = calls(d);
    expect(call.slice(0, 2)).toEqual(["report", "cycles.json"]);
    expect(call[call.indexOf("--binaries-from") + 1]).toBe(`${posix(d)}/ckb-cycles/base`);
    expect(call.filter((a, i) => call[i - 1] === "--root")).toEqual([posix(join(d, "ws")), `${posix(d)}/ckb-cycles/base`]);
  });

  it("with base-config: head, a base without a cycles.json is still measured (the config is generated)", () => {
    const { j, d } = repo(undefined);
    j.ctx["inputs.base-config"] = "head";
    expect(runStep("action/action.yml", "Report the base", j).status).toBe(0);
    const base = JSON.parse(readFileSync(join(d, "ckb-cycles", "base.json"), "utf8"));
    expect(base.scenarios.map((s: { name: string }) => s.name)).toEqual(["kept"]);
  });

  it("refuses a base-config that is neither base nor head", () => {
    const { j } = repo(undefined);
    j.ctx["inputs.base-config"] = "pr";
    const r = runStep("action/action.yml", "Report the base", j);
    expect(r.status).toBe(1);
    expect(r.out).toContain("base-config is base or head");
  });

  // The manifest's toolchain: the command's output, run inside each checkout after its build.
  it("records the toolchain each checkout reports, and nothing when the command fails", () => {
    for (const baseConfig of ["base", "head"]) {
      const { j, d } = repo(JSON.stringify({ scenarios: [{ name: "kept", mock: "m.json" }, { name: "deleted", mock: "d.json" }] }));
      j.ctx["inputs.base-config"] = baseConfig;
      j.ctx["inputs.toolchain"] = "echo \"rustc in $(basename \"$PWD\")\"";
      expect(runStep("action/action.yml", "Report the base", j).status).toBe(0);
      const [call] = calls(d);
      expect(call[call.indexOf("--toolchain") + 1]).toBe("rustc in base");
    }
    const { j, d } = repo(JSON.stringify({ scenarios: [{ name: "kept", mock: "m.json" }, { name: "deleted", mock: "d.json" }] }));
    j.ctx["inputs.toolchain"] = "exit 3";
    const r = runStep("action/action.yml", "Report the base", j);
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning::the toolchain command failed on the base");
    expect(calls(d)[0]).not.toContain("--toolchain");
  });

  it("records the head's toolchain from the PR checkout", () => {
    const { j, d } = repo(undefined);
    j.ctx["inputs.toolchain"] = "echo \"rustc in $(basename \"$PWD\")\"";
    expect(runStep("action/action.yml", "Report the head", j).status).toBe(0);
    const [call] = calls(d);
    expect(call.slice(0, 2)).toEqual(["report", "cycles.json"]);
    expect(call[call.indexOf("--toolchain") + 1]).toBe("rustc in ws");
  });

  it("writes an empty base report when the base has no cycles.json (the PR adds it)", () => {
    const { j, d } = repo(undefined);
    const r = runStep("action/action.yml", "Report the base", j);
    expect(r.status, r.out).toBe(0);
    expect(JSON.parse(readFileSync(join(d, "ckb-cycles", "base.json"), "utf8")).scenarios).toEqual([]);
    expect(calls(d)).toEqual([]);
  });
});

/**
 * action/comment's flamegraph-branch: the differential flamegraph of the group whose
 * cycles changed most, inline in the comment. Rendered in the comment job by this
 * Action's ckb-cycles from the two report JSONs (data), checked, committed through
 * the API to a branch of its own, and embedded from raw.githubusercontent.com.
 */
describe.skipIf(!bash)("action/comment: flamegraph-branch", { timeout: 60_000 }, () => {
  const COMMENT = "action/comment/action.yml";
  const group = (selector: string, work: number) => ({
    selector, role: "lock", script: "my-lock", codeHash: "0x" + "1".repeat(64), hashType: "type", result: 0, cycles: work + 100,
    functions: [{ name: "work", self: work, total: work }, { name: "_start", self: 100, total: work + 100 }],
    stacks: [["_start;work", work], ["_start", 100]],
  });
  const report = (a: number, b: number) =>
    JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios: [{ name: "spend", groups: [group("input.0.lock", a), group("input.1.lock", b)] }] });

  /** A job through the check step, with the two reports and a ckb-cycles that runs from src. */
  function flameJob() {
    const j = job(fresh(), "", 0);
    writeFileSync(
      join(dir, "ckb-cycles", "comment.md"),
      "<!-- ckb-cycles-report -->\n### Cycles\n\n| table |\n\n<details><summary>Functions</summary>\n\n</details>\n\n<sub>Generated by ckb-cycles (ckb-cycle-tools): …</sub>\n",
    );
    writeFileSync(join(dir, "base.json"), report(1_000, 1_000));
    // input.1.lock changes most (+800), input.0.lock a little (+100).
    writeFileSync(join(dir, "head.json"), report(1_100, 1_800));
    const cli = join(dir, "cli.mjs");
    writeFileSync(
      cli,
      `import { spawnSync } from "node:child_process";\n` +
        `const r = spawnSync(process.execPath, ["--import", "tsx", ${JSON.stringify(join(process.cwd(), "src", "cli.ts"))}, ...process.argv.slice(2)], { stdio: "inherit" });\n` +
        `process.exit(r.status ?? 2);\n`,
    );
    Object.assign(j.ctx, {
      "steps.build.outputs.cli": cli,
      "github.action_path": join(process.cwd(), "action", "comment"),
      "inputs.flamegraph-branch": "ckb-flamegraphs",
      "inputs.base-report": join(dir, "base.json"),
      "inputs.head-report": join(dir, "head.json"),
      "inputs.head-sha || github.event.pull_request.head.sha": SHA,
      "inputs.github-token": "ghs_workflow_token_with_contents_write",
    });
    j.env.GITHUB_STEP_SUMMARY = join(dir, "summary");
    writeFileSync(join(dir, "summary"), "");
    expect(check(j).outputs.pr).toBe("7");
    return j;
  }

  function render(j: Job) {
    const r = runStep(COMMENT, "Render the differential flamegraphs", j);
    j.ctx["steps.render.outputs.dir"] = r.outputs.dir ?? "";
    j.ctx["steps.render.outputs.head-sha"] = r.outputs["head-sha"] ?? "";
    return r;
  }

  /**
   * A fake gh for the Git data API: `state` sets the default branch, the branch's
   * tip and its root entries, and which calls fail. Each --input payload is kept.
   */
  function gitApi(j: Job, state: { tip?: string; other?: string; blobFails?: boolean; patchFails?: number; defaultBranch?: string } = {}) {
    const d = posix(j.dir);
    const bin = join(j.dir, "gitbin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(j.dir, "tip"), state.tip ?? "");
    writeFileSync(join(j.dir, "other"), state.other ?? "");
    writeFileSync(join(j.dir, "git-calls"), "");
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/usr/bin/env bash",
        `echo "$*" >> '${d}/git-calls'`,
        `printf '%s\\n' "$GH_TOKEN" > '${d}/gh-token'`,
        'input=; prev=; for a in "$@"; do [ "$prev" = --input ] && input=$a; prev=$a; done',
        'case "$*" in',
        `  'api repos/o/r --jq .default_branch') echo '${state.defaultBranch ?? "main"}' ;;`,
        `  *'-X POST repos/o/r/git/blobs'*) ${state.blobFails ? "exit 1" : `n=$(ls '${d}' | grep -c '^blob-' || true); cp "$input" '${d}'/blob-$n.json; echo blob$n`} ;;`,
        `  *'-X POST repos/o/r/git/trees'*) cp "$input" '${d}/tree.json'; echo newtree ;;`,
        `  *'-X POST repos/o/r/git/commits'*) cp "$input" '${d}/commit.json'; echo newcommit ;;`,
        `  *'-X PATCH repos/o/r/git/refs/heads/'*) n=$(cat '${d}/patched' 2>/dev/null || echo 0); echo $((n + 1)) > '${d}/patched'; [ "$n" -ge ${state.patchFails ?? 0} ] ;;`,
        `  *'-X POST repos/o/r/git/refs'*) echo created ;;`,
        `  *matching-refs/heads/*) cat '${d}/tip' ;;`,
        `  *'repos/o/r/git/commits/'*) echo tiptree ;;`,
        `  *'repos/o/r/git/trees/'*) cat '${d}/other' ;;`,
        "  *) exit 1 ;;",
        "esac",
      ].join("\n"),
    );
    chmodSync(join(bin, "gh"), 0o755);
    j.ctx["steps.tools.outputs.gh"] = posix(join(bin, "gh"));
  }

  function commit(j: Job) {
    const r = runStep(COMMENT, "Commit the flamegraphs and show one in the comment", j);
    const calls = readFileSync(join(j.dir, "git-calls"), "utf8").trim().split("\n").filter(Boolean);
    // A /tmp path of the step's bash (on Windows, Git's /tmp): read it with that bash.
    const body = spawnSync("bash", ["-c", 'cat "$1"', "-", j.ctx["steps.check.outputs.body"]], { encoding: "utf8" }).stdout;
    return { ...r, calls, body };
  }

  it("is off by default, and the main Action hands over both reports", () => {
    const yml = readFileSync(COMMENT, "utf8").replace(/\r\n/g, "\n");
    expect(yml).toMatch(/ {2}flamegraph-branch:\n(?: {4}.*\n)+? {4}default: ""\n/);
    expect(yml).toContain("if: inputs.flamegraph-branch != '' && steps.check.outputs.pr != ''");
    expect(yml).toContain("if: steps.build.outputs.cli != ''");
    expect(yml).toContain("if: steps.render.outputs.dir != ''");
    // Rendered by the Action's own ckb-cycles, built from the Action's checkout, with no token.
    expect(yml).toMatch(/- name: Build ckb-cycles for the flamegraphs\n(?: {6}.*\n)*? {6}working-directory: \$\{\{ github\.action_path \}\}\/\.\.\/\.\.\n/);
    expect(step(COMMENT, "Render the differential flamegraphs").env.GH_TOKEN).toBeUndefined();
    // The token's step: hardened as the comment steps are.
    expect(step(COMMENT, "Commit the flamegraphs and show one in the comment").shell).toBe(step(COMMENT, "Post the sticky comment").shell);
    const main = readFileSync("action/action.yml", "utf8").replace(/\r\n/g, "\n");
    expect(main).toContain("value: ${{ steps.diff.outputs.base-report }}");
    expect(main).toContain('echo "base-report=$out/base.json"');
  });

  it("renders from the reports, most changed group first, and embeds it from raw.githubusercontent.com", () => {
    const j = flameJob();
    const r = render(j);
    expect(r.status, r.out).toBe(0);
    const out = r.outputs.dir;
    expect(out).toBeTruthy();
    expect(r.outputs["head-sha"]).toBe(SHA);
    const embed = readFileSync(join(out, "embed.md"), "utf8");
    const base = `https://raw.githubusercontent.com/o/r/ckb-flamegraphs/pr-7/${SHA}`;
    expect(embed).toContain(`![Differential flamegraph of the group whose cycles changed most](${base}/spend__input.1.lock.svg)`);
    expect(embed).toContain("**Where the cycles changed**: spend · `input.1.lock` (my-lock), Δ +800 (+72.73%)");
    expect(embed).toContain(`- [spend · \`input.0.lock\` (my-lock)](${base}/spend__input.0.lock.svg), Δ +100`);
    expect(embed.match(/!\[/g)).toHaveLength(1);
  });

  it("renders nothing for a branch name, head commit or report it should not use", () => {
    for (const [ctx, value, why] of [
      ["inputs.flamegraph-branch", "../main", "not a branch name"],
      ["inputs.flamegraph-branch", "a b", "not a branch name"],
      ["inputs.flamegraph-branch", "-x", "not a branch name"],
      ["inputs.head-sha || github.event.pull_request.head.sha", "", "no head commit"],
      ["inputs.base-report", "", "no report at"],
    ] as const) {
      const j = flameJob();
      j.ctx[ctx] = value;
      const r = render(j);
      expect(r.status, why).toBe(0);
      expect(r.outputs.dir, why).toBeUndefined();
      expect(r.out, why).toContain(why);
    }
    // A report that is a symlink is not read.
    const j = flameJob();
    const link = join(dir, "link.json");
    const made = spawnSync("bash", ["-c", `ln -s '${posix(join(dir, "head.json"))}' '${posix(link)}' && [ -L '${posix(link)}' ]`]).status === 0;
    if (made) {
      j.ctx["inputs.head-report"] = link;
      expect(render(j).outputs.dir).toBeUndefined();
    }
  });

  it("renders nothing when no group has a profile on both sides", () => {
    const j = flameJob();
    writeFileSync(join(dir, "base.json"), JSON.stringify({ tool: "ckb-cycles", version: 1, scenarios: [] }));
    const r = render(j);
    expect(r.outputs.dir).toBeUndefined();
    expect(r.out).toContain("no group has a profile on both sides");
  });

  it("commits the SVGs to the branch through the API and puts the image right under the table", () => {
    const j = flameJob();
    render(j);
    const comments = j.ctx["steps.tools.outputs.gh"];
    gitApi(j, { tip: "tipsha" });
    const r = commit(j);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("::warning::");
    expect(readFileSync(join(dir, "gh-token"), "utf8")).toContain("ghs_workflow_token_with_contents_write");
    // Two blobs (base64 of the SVGs), one tree on the tip's tree, one commit on the tip, a fast-forward.
    const blob = JSON.parse(readFileSync(join(dir, "blob-0.json"), "utf8"));
    expect(blob.encoding).toBe("base64");
    expect(Buffer.from(blob.content, "base64").toString("utf8")).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" /);
    const tree = JSON.parse(readFileSync(join(dir, "tree.json"), "utf8"));
    expect(tree.base_tree).toBe("tiptree");
    expect(tree.tree.map((e: { path: string }) => e.path).sort()).toEqual([`pr-7/${SHA}/spend__input.0.lock.svg`, `pr-7/${SHA}/spend__input.1.lock.svg`]);
    expect(tree.tree.every((e: { mode: string; type: string }) => e.mode === "100644" && e.type === "blob")).toBe(true);
    const c = JSON.parse(readFileSync(join(dir, "commit.json"), "utf8"));
    expect(c).toMatchObject({ tree: "newtree", parents: ["tipsha"] });
    expect(c.message).not.toContain("#");
    expect(r.calls.find((l) => l.includes("PATCH"))).toContain("repos/o/r/git/refs/heads/ckb-flamegraphs -f sha=newcommit -F force=false");
    // The image goes in before the first <details>: under the table, beside the function lists.
    const at = r.body.indexOf("![Differential flamegraph");
    expect(at).toBeGreaterThan(r.body.indexOf("| table |"));
    expect(at).toBeLessThan(r.body.indexOf("<details><summary>Functions"));
    expect(r.body.startsWith("<!-- ckb-cycles-report -->\n")).toBe(true);
    expect(readFileSync(join(dir, "summary"), "utf8")).toContain("![Differential flamegraph");
    // The post step then posts that body (with the comment's fake gh again).
    j.ctx["steps.tools.outputs.gh"] = comments;
    expect(post(j, COMMENT)).toMatchObject({ status: 0, verbs: ["POST"] });
  });

  it("creates the branch as an orphan when it does not exist, and retries a branch that moved", () => {
    const j = flameJob();
    render(j);
    gitApi(j, {});
    const r = commit(j);
    expect(r.status, r.out).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "commit.json"), "utf8")).parents).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "tree.json"), "utf8")).base_tree).toBeUndefined();
    expect(r.calls.find((l) => l.includes("-X POST repos/o/r/git/refs"))).toContain("ref=refs/heads/ckb-flamegraphs");

    const k = flameJob();
    render(k);
    gitApi(k, { tip: "tipsha", patchFails: 1 });
    const moved = commit(k);
    expect(moved.calls.filter((l) => l.includes("PATCH"))).toHaveLength(2);
    expect(moved.body).toContain("![Differential flamegraph");
  });

  it("writes nothing to the default branch, or to a branch with other files", () => {
    const j = flameJob();
    render(j);
    j.ctx["inputs.flamegraph-branch"] = "main";
    gitApi(j, { tip: "tipsha" });
    const r = commit(j);
    expect(r.status).toBe(0);
    expect(r.out).toContain("flamegraph-branch is the default branch");
    expect(r.calls.some((l) => l.includes("-X"))).toBe(false);
    expect(r.body).not.toContain("![");

    const k = flameJob();
    render(k);
    gitApi(k, { tip: "tipsha", other: "src\nREADME.md" });
    const other = commit(k);
    expect(other.out).toContain("holds other files than pr-<n>/ directories");
    expect(other.calls.some((l) => /-X (PATCH|POST) repos\/o\/r\/git\/(refs|commits|trees)/.test(l))).toBe(false);
    expect(other.body).not.toContain("![");
  });

  it("skips, and still lets the comment post, when the token cannot write contents", () => {
    const j = flameJob();
    render(j);
    gitApi(j, { tip: "tipsha", blobFails: true });
    const r = commit(j);
    expect(r.status).toBe(0);
    expect(r.out).toContain("the job needs permissions: contents: write");
    expect(r.body).not.toContain("![");
    expect(readFileSync(join(dir, "summary"), "utf8")).toBe("");
  });

  it("commits nothing that is not an SVG of ours", async () => {
    // Plain JavaScript the Action runs with node: imported by path, typed here.
    const checker = "../action/comment/check-svg.mjs";
    const { checkDir, svgProblem }: { checkDir(dir: string): string | undefined; svgProblem(svg: string): string | undefined } = await import(checker);
    const j = flameJob();
    const out = render(j).outputs.dir;
    expect(checkDir(out)).toBeUndefined();
    const svg = readFileSync(join(out, "spend__input.0.lock.svg"), "utf8");
    expect(svgProblem(svg)).toBeUndefined();
    const head = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">';
    for (const [bad, why] of [
      [`${head}<script>alert(1)</script></svg>`, "<script>"],
      [`${head}<foreignObject><div/></foreignObject></svg>`, "<foreignObject>"],
      [`${head}<rect onload="x"/></svg>`, "onload attribute"],
      [`${head}<rect fill="url(https://evil.example/x)"/></svg>`, "fill value"],
      [`${head}<g xlink:href="https://evil.example"/></svg>`, "xlink:href attribute"],
      [`${head}<image href="https://evil.example/x.png"/></svg>`, "<image>"],
      [`${head}<!-- a comment --></svg>`, "markup"],
      [`${head}<text>&xxe;</text></svg>`, "entity"],
      [`<?xml version="1.0"?>${head}</svg>`, "does not start"],
      [`${head}<text x="1" y="2" fill="#fff">a < b</text></svg>`, "markup"],
      // Hostile-artifact review, 29 Dec: casing, namespaces, quoting, CDATA, DOCTYPE, style.
      [`${head}<Script>alert(1)</Script></svg>`, "<Script>"],
      [`${head}<svg:script>alert(1)</svg:script></svg>`, "<svg:script>"],
      [`${head}<rect ONLOAD="x"/></svg>`, "ONLOAD attribute"],
      [`${head}<rect xlink:onload="x"/></svg>`, "xlink:onload attribute"],
      [`${head}<rect style="fill:url(#x)"/></svg>`, "style attribute"],
      [`${head}<rect fill='red' onload='x'/></svg>`, "markup"],
      [`${head}<rect fill="a&#40;b"/></svg>`, "fill value"],
      [`${head}<text><![CDATA[x]]></text></svg>`, "markup"],
      [`<!DOCTYPE svg [<!ENTITY x "y">]>${head}</svg>`, "does not start"],
      [`${head}<!DOCTYPE x></svg>`, "markup"],
      [`${head}<text>&#x3c;script&#x3e;</text></svg>`, "entity"],
      [`${head}<g xmlns="http://www.w3.org/1999/xhtml"><script>x</script></g></svg>`, "xmlns value"],
      [`${head}<g xmlns:x="http://www.w3.org/1999/xlink"/></svg>`, "xmlns:x attribute"],
    ] as const) {
      expect(svgProblem(bad), bad).toContain(why);
    }
    // Names and sizes: one bad file fails them all, and the step skips.
    writeFileSync(join(out, "evil name.svg"), svg);
    expect(checkDir(out)).toContain("not a flamegraph's name");
    rmSync(join(out, "evil name.svg"));
    writeFileSync(join(out, "big.svg"), svg + " ".repeat(1024 * 1024));
    expect(checkDir(out)).toContain("over 1048576");
  });
});
