import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDebuggerPath, DebuggerNotFoundError, findDebugger, resolveDebugger } from "../src/debugger.js";

const only = (...paths: string[]) => (p: string) => paths.includes(p);

describe("resolveDebugger", () => {
  it("prefers CKB_DEBUGGER_PATH when it exists", () => {
    const path = "/opt/ckb/ckb-debugger";
    expect(
      resolveDebugger({
        env: { CKB_DEBUGGER_PATH: path, PATH: "/usr/bin" },
        platform: "linux",
        exists: only(path, join("/usr/bin", "ckb-debugger")),
      }),
    ).toBe(path);
  });

  it("refuses a CKB_DEBUGGER_PATH that does not exist instead of falling back", () => {
    expect(() =>
      resolveDebugger({
        env: { CKB_DEBUGGER_PATH: "/missing", PATH: "/usr/bin" },
        platform: "linux",
        exists: only(join("/usr/bin", "ckb-debugger")),
      }),
    ).toThrow(DebuggerNotFoundError);
  });

  it("refuses a .cmd shim given explicitly, and says where the real binary is", () => {
    expect(() =>
      resolveDebugger({ env: { CKB_DEBUGGER_PATH: "C:\\npm\\ckb-debugger.cmd" }, platform: "win32", exists: () => true }),
    ).toThrow(/Windows shim.*offckb-nodejs/);
    expect(() => checkDebuggerPath("C:\\tools\\ckb-debugger.BAT", () => true)).toThrow(/Windows shim/);
    expect(() => checkDebuggerPath("/nope/ckb-debugger", () => false)).toThrow(DebuggerNotFoundError);
  });

  it("finds the binary on PATH", () => {
    const hit = join("/home/me/.ckb-tools", "ckb-debugger");
    expect(
      resolveDebugger({
        env: { PATH: "/usr/bin:/home/me/.ckb-tools" },
        platform: "linux",
        exists: only(hit),
      }),
    ).toBe(hit);
  });

  it("on Windows, ignores the offckb .cmd shim and finds the real .exe", () => {
    const npmDir = "C:\\Users\\me\\AppData\\Roaming\\npm";
    const local = "C:\\Users\\me\\AppData\\Local";
    const exe = join(local, "offckb-nodejs", "Data", "tools", "ckb-debugger.exe");
    expect(
      resolveDebugger({
        env: { Path: npmDir, LOCALAPPDATA: local },
        platform: "win32",
        // Only the shim is on PATH — exactly the Week 1 situation.
        exists: only(join(npmDir, "ckb-debugger.cmd"), exe),
      }),
    ).toBe(exe);
  });

  it("lists every place it looked when nothing is found", () => {
    try {
      resolveDebugger({ env: { PATH: "/a:/b" }, platform: "linux", exists: () => false });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(DebuggerNotFoundError);
      expect((e as DebuggerNotFoundError).searched).toEqual([
        join("/a", "ckb-debugger"),
        join("/b", "ckb-debugger"),
      ]);
    }
  });
});

describe("findDebugger", () => {
  it("says which step of the search found it: the first match, not the newest", () => {
    const onPath = join("C:\tools", "ckb-debugger.exe");
    const offckb = join("C:\Users\me\AppData\Local", "offckb-nodejs", "Data", "tools", "ckb-debugger.exe");
    const both = only(onPath, offckb);
    const env = { PATH: "C:\tools", LOCALAPPDATA: "C:\Users\me\AppData\Local" };
    expect(findDebugger({ env, platform: "win32", exists: both })).toEqual({ path: onPath, source: "PATH" });
    expect(findDebugger({ env, platform: "win32", exists: only(offckb) })).toEqual({ path: offckb, source: "offckb" });
    expect(findDebugger({ env: { ...env, CKB_DEBUGGER_PATH: "D:\ckb-debugger.exe" }, platform: "win32", exists: () => true })).toEqual({
      path: "D:\ckb-debugger.exe",
      source: "CKB_DEBUGGER_PATH",
    });
    expect(resolveDebugger({ env, platform: "win32", exists: both })).toBe(onPath);
  });
});
