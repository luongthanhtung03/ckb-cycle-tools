import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { demangleV0 } from "../src/demangle.js";
import { demangle } from "../src/elf.js";

/**
 * Symbol → name pairs from rustc-demangle 0.1.28 (`format!("{:#}", demangle(s))`,
 * the form with no crate hashes), run on symbols rustc 1.99 wrote: the
 * session-lock contract, a probe of every v0 construct, a sample of core/alloc/std,
 * and mutated copies of those. Where rustc-demangle errs, or prints
 * `{invalid syntax}` or `?` inside the name, the expected name is the raw one.
 * The whole corpus (35,313 strings from Rust 1.99's rlibs) and 191,357 mutated
 * symbols were compared the same way when this was written; the fixture keeps
 * a sample of them.
 */
const PAIRS = readFileSync(new URL("./fixtures/demangle-v0.tsv", import.meta.url), "utf8")
  .split(/\r?\n/) // CRLF in a checkout with core.autocrlf
  .filter((l) => l && !l.startsWith("#"))
  .map((l) => l.split("\t") as [string, string]);

describe("demangle (Rust v0)", () => {
  it("prints what rustc-demangle prints, on every pair in the fixture", () => {
    expect(PAIRS.length).toBeGreaterThan(850);
    const wrong = PAIRS.filter(([m, want]) => demangle(m) !== want).map(([m, want]) => ({ m, want, got: demangle(m) }));
    expect(wrong).toEqual([]);
  });

  it("names the session lock's generic helpers and closures (8 Dec flamegraphs)", () => {
    expect(demangle("_RINvCs4G3ZgW4C6uG_12session_lock4eachAhj20_NCNvB2_3runs5_0NCBH_s6_0EB2_")).toBe(
      "session_lock::each::<[u8; 32], session_lock::run::{closure#7}, session_lock::run::{closure#8}>",
    );
    expect(demangle("_RINvCs4G3ZgW4C6uG_12session_lock4eachyNCNvB2_3runs1_0NCBC_s2_0EB2_")).toBe(
      "session_lock::each::<u64, session_lock::run::{closure#3}, session_lock::run::{closure#4}>",
    );
    expect(demangle("_RNCNvCs4G3ZgW4C6uG_12session_lock11return_modes2_0B3_")).toBe("session_lock::return_mode::{closure#4}");
    expect(demangle("_RINvMNtCsaB8EJeqqoun_4core6optionINtB3_6OptionyE6filterNCNvCs4G3ZgW4C6uG_12session_lock3run0EBV_")).toBe(
      "<core::option::Option<u64>>::filter::<session_lock::run::{closure#0}>",
    );
  });

  it("prints impls, trait impls and trait definitions", () => {
    expect(demangle("_RNvMs0_NtCsbaiYuaNGxW8_11buddy_alloc10fast_allocNtB5_9FastAlloc3new")).toBe("<buddy_alloc::fast_alloc::FastAlloc>::new");
    expect(demangle("_RNvYNtCs1234_3foo3BarNtNtCs1234_4core3fmt7Display3fmt")).toBe("<foo::Bar as core::fmt::Display>::fmt");
  });

  it("prints types and constants in generic arguments", () => {
    const f = (args: string) => demangle(`_RINvC1a1f${args}E`);
    expect(f("TaRhQtPmOyE")).toBe("a::f::<(i8, &u8, &mut u16, *const u32, *mut u64)>");
    expect(f("ThE")).toBe("a::f::<(u8,)>");
    expect(f("Shpz")).toBe("a::f::<[u8], _, !>");
    expect(f("FUKCRhEu")).toBe('a::f::<unsafe extern "C" fn(&u8)>');
    expect(f("FK9sys_v_abiEj")).toBe('a::f::<extern "sys-v-abi" fn() -> usize>');
    expect(f("FG_RL0_hERL0_h")).toBe("a::f::<for<'a> fn(&'a u8) -> &'a u8>");
    expect(f("DNtC4core4SendEL_")).toBe("a::f::<dyn core::Send>");
    expect(f("DINtC1a2TrhEp3Outtp1NKj2_EL_")).toBe("a::f::<dyn a::Tr<u8, Out = u16, N = 2>>");
    expect(f("Kj20_Kanff_Kb1_Kc61_KRe6869_")).toBe("a::f::<32, -255, true, 'a', \"hi\">");
    expect(f("Ko123456789abcdef0123_")).toBe("a::f::<0x123456789abcdef0123>");
    expect(f("KAh1_h2_EKTb0_EKVNtC1a1PSs_1xm3_1yan1_E")).toBe("a::f::<{[1, 2]}, {(false,)}, {a::P { x: 3, y: -1 }}>");
    expect(f("WmRm1_m9_")).toBe("a::f::<u32 is 1..=9>");
  });

  it("decodes Punycode identifiers", () => {
    expect(demangle("_RNvCs9oFEaAuLAiS_4featu13ncd_dma1a7bzb")).toBe("feat::ünïcödé");
    expect(demangle("_RNvNtCs9oFEaAuLAiS_4featu10d1aobi0a9cu10h1adixep8d")).toBe("feat::модуль::функция");
  });

  it("drops the instantiating crate and an LLVM suffix", () => {
    expect(demangle("_RNvCs1234_3foo3barCs5678_3baz")).toBe("foo::bar");
    expect(demangle("_RNvCs1234_3foo3bar.llvm.123456")).toBe("foo::bar");
    expect(demangle("_RNvCs1234_3foo3bar$x")).toBe("_RNvCs1234_3foo3bar$x");
  });

  it("gives the raw name for anything malformed", () => {
    for (const s of [
      "_R", // nothing
      "_R1NvC1a1b", // an encoding version it does not know
      "_RNvC1a", // truncated
      "_RNvC9a1b", // identifier past the end
      "_RINvC1a1fhB_E", // a back-reference to the path it is in: endless
      "_RINvC1a1fhB9_E", // a back-reference forwards
      "_RINvC1a1fKb2_E", // a bool that is 2
      "_RINvC1a1fKcd800_E", // a surrogate as a char
      "_RINvC1a1fKRe6_E", // half a byte of string
      "_RINvC1a1fKRec3_E", // invalid UTF-8
      "_RINvC1a1fRL1_hE", // a lifetime no binder introduced
      "_RNvCsZZZZZZZZZZZZ_1a1b", // a disambiguator past 64 bits
      "_RNvC1é1b", // not ASCII
      "_RINvC1a1fqE", // an unknown type tag
    ]) {
      expect(demangleV0(s), s).toBeUndefined();
      expect(demangle(s)).toBe(s);
    }
  });

  it("stops on nesting, output and input past its limits", () => {
    // 300 nested references: deeper than the 200 it follows.
    expect(demangleV0(`_RINvC1a1f${"R".repeat(300)}hE`)).toBeUndefined();
    expect(demangleV0(`_RINvC1a1f${"R".repeat(150)}hE`)).toBe(`a::f::<${"&".repeat(150)}u8>`);
    // Each level refers to the previous one twice: 2^40 copies if it were followed to the end.
    let sym = "INvC1a1fT";
    let prev = sym.length;
    sym += "C1a";
    const b62 = (n: number) => {
      const digits = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
      if (n === 0) return "_";
      let d = "";
      for (let x = n - 1; ; x = Math.floor(x / 62)) {
        d = digits[x % 62] + d;
        if (x < 62) break;
      }
      return `${d}_`;
    };
    for (let i = 0; i < 40; i++) {
      const at = sym.length;
      sym += `TB${b62(prev)}B${b62(prev)}E`;
      prev = at;
    }
    const start = Date.now();
    expect(demangleV0(`_R${sym}EE`)).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(1000);
    expect(demangleV0(`_RNvC1a${"1b".repeat(3000)}`)).toBeUndefined();
  });

  it("never throws on random input", () => {
    let seed = 1;
    const rnd = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff), seed % n);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_";
    for (let k = 0; k < 20000; k++) {
      let s = "_R";
      const n = 1 + rnd(40);
      for (let i = 0; i < n; i++) s += alphabet[rnd(alphabet.length)];
      const d = demangle(s);
      expect(typeof d).toBe("string");
    }
  });
});
