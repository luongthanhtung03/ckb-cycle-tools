/**
 * Rust v0 symbol names (`_R…`, the default mangling since rustc 1.9x), printed
 * as rustc-demangle's alternate form (`{:#}`) prints them: no crate hashes, no
 * integer type suffixes on constants, closures as `{closure#N}`.
 *
 * Grammar: https://doc.rust-lang.org/rustc/symbol-mangling/v0.html, and what
 * rustc-demangle 0.1.28 adds to it (pattern types `W`, `#[splat]` `w`). The
 * output was checked against rustc-demangle 0.1.28 on every v0 symbol in Rust
 * 1.99's core, alloc, std and proc_macro (test/demangle.test.ts). The names come
 * from untrusted ELF files, so anything malformed, too deep or too long gives
 * undefined (the caller keeps the raw name), never an exception; where
 * rustc-demangle would print `{invalid syntax}` or `?` inside a name, this
 * gives undefined too.
 */

/** Longer symbol names are left mangled (the longest in Rust 1.99's core, alloc and std: 885). */
const MAX_SYMBOL = 4096;
/** Longer demangled names (back-references can repeat a path many times) are left mangled. */
const MAX_OUTPUT = 16384;
/** Nesting (types in types, back-references) beyond this is left mangled. rustc-demangle stops at 500. */
const MAX_DEPTH = 200;

const U64 = 1n << 64n;

class Invalid extends Error {}

const BASIC_TYPES: Record<string, string> = {
  a: "i8", b: "bool", c: "char", d: "f64", e: "str", f: "f32", h: "u8", i: "isize", j: "usize",
  l: "i32", m: "u32", n: "i128", o: "u128", p: "_", s: "i16", t: "u16", u: "()", v: "...",
  x: "i64", y: "u64", z: "!",
};

interface Ident {
  ascii: string;
  punycode: string;
}

/** `crate::path::name` for a v0 symbol, or undefined when it is not one this can read in full. */
export function demangleV0(name: string): string | undefined {
  if (!name.startsWith("_R") || name.length > MAX_SYMBOL || !/^[\x21-\x7e]*$/.test(name)) return undefined;
  try {
    return new Printer(name.slice(2)).symbol();
  } catch (e) {
    if (e instanceof Invalid) return undefined;
    throw e;
  }
}

class Printer {
  private pos = 0;
  private out = "";
  private depth = 0;
  /** False while parsing what is not printed (an impl's own path, the instantiating crate). */
  private printing = true;
  /** Lifetimes bound by the `for<…>` binders around the current position. */
  private boundLifetimes = 0;

  constructor(private readonly sym: string) {}

  symbol(): string {
    // Paths start with an uppercase letter; a leading digit is an encoding version this does not know.
    if (!/^[A-Z]/.test(this.sym)) throw new Invalid();
    this.path(true);
    // The instantiating crate: parsed, not printed.
    if (/^[A-Z]/.test(this.sym.slice(this.pos))) this.quietly(() => this.path(false));
    const rest = this.sym.slice(this.pos);
    // A suffix LLVM added (`.llvm.123`): dropped, so every copy of a function has one name.
    if (rest !== "" && !/^\.[\x21-\x7e]*$/.test(rest)) throw new Invalid();
    return this.out;
  }

  // --- reading -----------------------------------------------------------

  private peek(): string | undefined {
    return this.sym[this.pos];
  }

  private eat(c: string): boolean {
    if (this.sym[this.pos] !== c) return false;
    this.pos++;
    return true;
  }

  private next(): string {
    const c = this.sym[this.pos++];
    if (c === undefined) throw new Invalid();
    return c;
  }

  /** `_` = 0, `<base62>_` = value + 1. Crate disambiguators are 64-bit hashes, hence the bigint. */
  private base62Big(): bigint {
    if (this.eat("_")) return 0n;
    let x = 0n;
    for (;;) {
      const c = this.next();
      if (c === "_") break;
      const d = /[0-9]/.test(c) ? c.charCodeAt(0) - 48 : /[a-z]/.test(c) ? c.charCodeAt(0) - 87 : /[A-Z]/.test(c) ? c.charCodeAt(0) - 29 : -1;
      if (d < 0) throw new Invalid();
      x = x * 62n + BigInt(d);
      // u64, as in rustc-demangle.
      if (x >= U64) throw new Invalid();
    }
    if (x + 1n >= U64) throw new Invalid();
    return x + 1n;
  }

  /** base62Big for what must be small: positions, lifetime indices, binder counts. */
  private base62(): number {
    const x = this.base62Big();
    if (x > BigInt(MAX_SYMBOL)) throw new Invalid();
    return Number(x);
  }

  /** `<tag><base62>_` + 1, or 0 when the tag is absent: a disambiguator. */
  private optBase62(tag: string): bigint {
    if (!this.eat(tag)) return 0n;
    const x = this.base62Big() + 1n;
    if (x >= U64) throw new Invalid();
    return x;
  }

  private decimal(): number {
    const c = this.next();
    if (!/[0-9]/.test(c)) throw new Invalid();
    let n = c.charCodeAt(0) - 48;
    if (n === 0) return 0;
    while (/[0-9]/.test(this.peek() ?? "")) {
      n = n * 10 + (this.next().charCodeAt(0) - 48);
      if (n > MAX_SYMBOL) throw new Invalid();
    }
    return n;
  }

  private ident(): Ident {
    const punycode = this.eat("u");
    const len = this.decimal();
    this.eat("_");
    if (this.pos + len > this.sym.length) throw new Invalid();
    const s = this.sym.slice(this.pos, this.pos + len);
    this.pos += len;
    if (!punycode) return { ascii: s, punycode: "" };
    const i = s.lastIndexOf("_");
    const id = i < 0 ? { ascii: "", punycode: s } : { ascii: s.slice(0, i), punycode: s.slice(i + 1) };
    if (!id.punycode) throw new Invalid();
    return id;
  }

  /** `[0-9a-f]*_` */
  private hex(): string {
    const end = this.sym.indexOf("_", this.pos);
    if (end < 0) throw new Invalid();
    const h = this.sym.slice(this.pos, end);
    if (!/^[0-9a-f]*$/.test(h)) throw new Invalid();
    this.pos = end + 1;
    return h;
  }

  // --- writing -----------------------------------------------------------

  private print(s: string): void {
    if (!this.printing) return;
    this.out += s;
    if (this.out.length > MAX_OUTPUT) throw new Invalid();
  }

  private quietly(f: () => void): void {
    const was = this.printing;
    this.printing = false;
    try {
      f();
    } finally {
      this.printing = was;
    }
  }

  private nested<T>(f: () => T): T {
    if (++this.depth > MAX_DEPTH) throw new Invalid();
    try {
      return f();
    } finally {
      this.depth--;
    }
  }

  /** Follows `B<base62>_` (its `B` already read) to an earlier position, then comes back. */
  private backref(f: () => void): void {
    const start = this.pos - 1;
    const target = this.base62();
    // Only backwards, so a back-reference cannot loop.
    if (target >= start) throw new Invalid();
    // Not printing: only parsed, as rustc-demangle does (its target was checked when it was written).
    if (!this.printing) return;
    const back = this.pos;
    this.pos = target;
    this.nested(f);
    this.pos = back;
  }

  private printIdent(id: Ident): void {
    if (!id.punycode) return this.print(id.ascii);
    const decoded = decodePunycode(id.ascii, id.punycode);
    this.print(decoded ?? `punycode{${id.ascii ? `${id.ascii}-` : ""}${id.punycode}}`);
  }

  private lifetime(index: number): void {
    // Not printing: binders are not tracked, so neither is this.
    if (!this.printing) return;
    this.print("'");
    if (index === 0) return this.print("_");
    const depth = this.boundLifetimes - index;
    if (depth < 0) throw new Invalid();
    this.print(depth < 26 ? String.fromCharCode(97 + depth) : `_${depth}`);
  }

  /** `G<base62>_` binder around f: `for<'a, 'b> `. */
  private binder(f: () => void): void {
    const g = this.optBase62("G");
    if (g > 100n) throw new Invalid();
    const n = this.printing ? Number(g) : 0;
    if (n > 0) {
      this.print("for<");
      for (let i = 0; i < n; i++) {
        if (i) this.print(", ");
        this.boundLifetimes++;
        this.lifetime(1);
      }
      this.print("> ");
    }
    try {
      f();
    } finally {
      this.boundLifetimes -= n;
    }
  }

  /** Items up to `E`, separated; returns how many. */
  private list(item: () => void, sep: string): number {
    let n = 0;
    while (!this.eat("E")) {
      if (this.pos >= this.sym.length) throw new Invalid();
      if (n) this.print(sep);
      item();
      n++;
    }
    return n;
  }

  // --- grammar -----------------------------------------------------------

  private path(inValue: boolean): void {
    this.nested(() => {
      const tag = this.next();
      switch (tag) {
        case "C": {
          this.optBase62("s");
          this.printIdent(this.ident());
          return;
        }
        case "N": {
          const ns = this.next();
          if (!/[A-Za-z]/.test(ns)) throw new Invalid();
          this.path(inValue);
          const dis = this.optBase62("s");
          const id = this.ident();
          if (/[A-Z]/.test(ns)) {
            this.print(`::{${ns === "C" ? "closure" : ns === "S" ? "shim" : ns}`);
            if (id.ascii || id.punycode) {
              this.print(":");
              this.printIdent(id);
            }
            this.print(`#${dis}}`);
          } else if (id.ascii || id.punycode) {
            this.print("::");
            this.printIdent(id);
          }
          return;
        }
        case "M":
        case "X":
        case "Y": {
          if (tag !== "Y") {
            // The impl's own path (where it is written): not printed.
            this.optBase62("s");
            this.quietly(() => this.path(false));
          }
          this.print("<");
          this.type();
          if (tag !== "M") {
            this.print(" as ");
            this.path(false);
          }
          this.print(">");
          return;
        }
        case "I": {
          this.path(inValue);
          if (inValue) this.print("::");
          this.print("<");
          this.list(() => this.genericArg(), ", ");
          this.print(">");
          return;
        }
        case "B":
          return this.backref(() => this.path(inValue));
        default:
          throw new Invalid();
      }
    });
  }

  private genericArg(): void {
    if (this.eat("L")) return this.lifetime(this.base62());
    if (this.eat("K")) return this.constant(false);
    this.type();
  }

  private type(): void {
    this.nested(() => {
      // An unstable feature's marker on a parameter type.
      if (this.eat("w")) this.print("#[splat] ");
      const tag = this.next();
      const basic = BASIC_TYPES[tag];
      if (basic) return this.print(basic);
      switch (tag) {
        case "R":
        case "Q": {
          this.print("&");
          if (this.eat("L")) {
            const lt = this.base62();
            if (lt !== 0) {
              this.lifetime(lt);
              this.print(" ");
            }
          }
          if (tag === "Q") this.print("mut ");
          return this.type();
        }
        case "P":
          this.print("*const ");
          return this.type();
        case "O":
          this.print("*mut ");
          return this.type();
        case "A":
        case "S": {
          this.print("[");
          this.type();
          if (tag === "A") {
            this.print("; ");
            this.constant(true);
          }
          this.print("]");
          return;
        }
        case "T": {
          this.print("(");
          const n = this.list(() => this.type(), ", ");
          if (n === 1) this.print(",");
          this.print(")");
          return;
        }
        case "F":
          return this.binder(() => {
            const unsafe = this.eat("U");
            let abi: string | undefined;
            if (this.eat("K")) {
              if (this.eat("C")) abi = "C";
              else {
                const id = this.ident();
                if (!id.ascii || id.punycode) throw new Invalid();
                abi = id.ascii;
              }
            }
            if (unsafe) this.print("unsafe ");
            if (abi !== undefined) this.print(`extern "${abi.replaceAll("_", "-")}" `);
            this.print("fn(");
            this.list(() => this.type(), ", ");
            this.print(")");
            if (!this.eat("u")) {
              this.print(" -> ");
              this.type();
            }
          });
        case "D": {
          this.print("dyn ");
          this.binder(() => this.list(() => this.dynTrait(), " + "));
          if (!this.eat("L")) throw new Invalid();
          const lt = this.base62();
          if (lt !== 0) {
            this.print(" + ");
            this.lifetime(lt);
          }
          return;
        }
        case "W":
          // A pattern type: `u32 is 1..=10`.
          this.type();
          this.print(" is ");
          return this.pattern();
        case "B":
          return this.backref(() => this.type());
        default:
          // A path: a named type (struct, enum, …).
          this.pos--;
          return this.path(false);
      }
    });
  }

  private pattern(): void {
    const tag = this.next();
    if (tag === "R") {
      this.constant(false);
      this.print("..=");
      this.constant(false);
    } else if (tag === "O") {
      this.nested(() => {
        this.pattern();
        while (!this.eat("E")) {
          if (this.pos >= this.sym.length) throw new Invalid();
          this.print(" | ");
          this.pattern();
        }
      });
    } else if (tag === "N") this.print("!null");
    else throw new Invalid();
  }

  private dynTrait(): void {
    let open = this.pathMaybeOpenGenerics();
    while (this.eat("p")) {
      this.print(open ? ", " : "<");
      open = true;
      this.printIdent(this.ident());
      this.print(" = ");
      if (this.eat("K")) this.constant(false);
      else this.type();
    }
    if (open) this.print(">");
  }

  /** A path whose `<…>` is left open when it has generic arguments, for associated type bindings to follow. */
  private pathMaybeOpenGenerics(): boolean {
    if (this.eat("B")) {
      let open = false;
      this.backref(() => (open = this.pathMaybeOpenGenerics()));
      return open;
    }
    if (this.eat("I")) {
      this.path(false);
      this.print("<");
      this.list(() => this.genericArg(), ", ");
      return true;
    }
    this.path(false);
    return false;
  }

  private constant(inValue: boolean): void {
    this.nested(() => {
      const tag = this.next();
      if (tag === "B") return this.backref(() => this.constant(inValue));
      let braced = false;
      const brace = () => {
        if (!inValue) {
          this.print("{");
          braced = true;
        }
      };
      switch (tag) {
        case "p":
          this.print("_");
          break;
        case "h": case "t": case "m": case "y": case "o": case "j":
          this.print(uint(this.hex()));
          break;
        case "a": case "s": case "l": case "x": case "n": case "i":
          if (this.eat("n")) this.print("-");
          this.print(uint(this.hex()));
          break;
        case "b": {
          const v = this.hex().replace(/^0+/, "");
          if (v !== "" && v !== "1") throw new Invalid();
          this.print(v === "1" ? "true" : "false");
          break;
        }
        case "c": {
          const v = this.hex().replace(/^0+/, "");
          const code = v.length > 6 ? -1 : parseInt(v || "0", 16);
          if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new Invalid();
          this.print(`'${escapeChar(String.fromCodePoint(code), "'")}'`);
          break;
        }
        case "e":
          // `str` has no literal of its own: rustc-demangle writes `*"…"`.
          brace();
          this.print("*");
          this.strLiteral();
          break;
        case "R":
        case "Q":
          if (tag === "R" && this.eat("e")) this.strLiteral();
          else {
            brace();
            this.print(tag === "R" ? "&" : "&mut ");
            this.constant(true);
          }
          break;
        case "A":
          brace();
          this.print("[");
          this.list(() => this.constant(true), ", ");
          this.print("]");
          break;
        case "T": {
          brace();
          this.print("(");
          const n = this.list(() => this.constant(true), ", ");
          if (n === 1) this.print(",");
          this.print(")");
          break;
        }
        case "V": {
          brace();
          this.path(true);
          const kind = this.next();
          if (kind === "T") {
            this.print("(");
            this.list(() => this.constant(true), ", ");
            this.print(")");
          } else if (kind === "S") {
            this.print(" { ");
            this.list(() => {
              this.optBase62("s");
              this.printIdent(this.ident());
              this.print(": ");
              this.constant(true);
            }, ", ");
            this.print(" }");
          } else if (kind !== "U") throw new Invalid();
          break;
        }
        default:
          throw new Invalid();
      }
      if (braced) this.print("}");
    });
  }

  private strLiteral(): void {
    const h = this.hex();
    if (h.length % 2) throw new Invalid();
    const bytes = new Uint8Array(h.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
    let s: string;
    try {
      s = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Invalid();
    }
    this.print(`"${[...s].map((c) => escapeChar(c, '"')).join("")}"`);
  }
}

/** A constant's hex digits in decimal; `0x…` past 64 bits, as rustc-demangle prints them. */
function uint(hex: string): string {
  const digits = hex.replace(/^0+/, "");
  if (digits.length > 16) return `0x${hex}`;
  return BigInt(`0x${digits || "0"}`).toString();
}

/** Rust's `escape_debug` for one character in a literal quoted with `quote`. */
function escapeChar(c: string, quote: string): string {
  if (c === quote || c === "\\") return `\\${c}`;
  const named: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t", "\0": "\\0" };
  if (named[c]) return named[c];
  const code = c.codePointAt(0)!;
  // What Rust does not print as it is: control, format, unassigned, private use
  // and separator characters except the space, and combining marks (its
  // tables follow the Unicode version of the rustc that built it).
  if (c !== " " && /\p{C}|\p{Z}|\p{Grapheme_Extend}/u.test(c)) return `\\u{${code.toString(16)}}`;
  return c;
}

/** RFC 3492 Punycode, as identifiers with non-ASCII characters are written; undefined if invalid. */
function decodePunycode(ascii: string, encoded: string): string | undefined {
  const out = [...ascii].map((c) => c.codePointAt(0)!);
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  let n = 128, i = 0, bias = 72, pos = 0;
  while (pos < encoded.length) {
    const oldI = i;
    let w = 1;
    for (let k = base; ; k += base) {
      const c = encoded.charCodeAt(pos++);
      const d = c >= 97 && c <= 122 ? c - 97 : c >= 48 && c <= 57 ? c - 22 : -1;
      if (d < 0 || Number.isNaN(c)) return undefined;
      i += d * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (d < t) break;
      w *= base - t;
      if (i > 0x7fffffff || w > 0x7fffffff) return undefined;
    }
    const len = out.length + 1;
    let delta = oldI === 0 ? Math.floor((i - oldI) / damp) : Math.floor((i - oldI) / 2);
    delta += Math.floor(delta / len);
    let k = 0;
    while (delta > ((base - tMin) * tMax) >> 1) {
      delta = Math.floor(delta / (base - tMin));
      k += base;
    }
    bias = k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / len);
    i %= len;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) || out.length >= MAX_SYMBOL) return undefined;
    out.splice(i, 0, n);
    i++;
  }
  return String.fromCodePoint(...out);
}
