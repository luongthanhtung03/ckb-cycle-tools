// Checks the differential flamegraphs action/comment is about to commit:
// `node check-svg.mjs <dir>`. They were rendered in this job by ckb-cycles from
// the report JSON (data a pull request's code wrote), so their text is the PR's,
// escaped by the renderer. This is the second line: every file must look like
// what renderDiffFlameSvg writes, or nothing is committed.
//
// - names: <letters, digits, . _ ->.svg, at most MAX_FILES of them, plus embed.md
// - each at most MAX_BYTES (GitHub's image proxy refuses images over 5 MiB)
// - only the elements and attributes the renderer writes: svg, g, rect, text,
//   title; no script, foreignObject, image, use, style, links, event handlers,
//   url(...) references, entities, DOCTYPE or processing instructions
// Exit 0 when all pass; 1 with the reason on stderr.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_FILES = 40;
const MAX_BYTES = 1024 * 1024;
const ELEMENTS = new Set(["svg", "g", "rect", "text", "title"]);
const ATTRIBUTES = new Set([
  "xmlns", "width", "height", "viewBox", "font-family", "font-size", "fill", "x", "y", "rx",
  "stroke", "stroke-width", "stroke-dasharray", "data-level", "data-x", "data-kind",
]);

/** Why `svg` is not one of ours, or undefined when it is. */
export function svgProblem(svg) {
  if (!svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" ')) return "does not start as a ckb-cycles SVG";
  if (/[\0]/.test(svg)) return "has NUL bytes";
  const tag = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<>]*")*)\s*(\/?)>/g;
  let rest = "";
  let last = 0;
  for (let m; (m = tag.exec(svg)); ) {
    rest += svg.slice(last, m.index);
    last = tag.lastIndex;
    if (!ELEMENTS.has(m[2])) return `has a <${m[2]}> element`;
    for (const a of m[3].matchAll(/([\w:-]+)="([^"]*)"/g)) {
      if (!ATTRIBUTES.has(a[1])) return `has a ${a[1]} attribute`;
      if (a[1] === "xmlns" ? a[2] !== "http://www.w3.org/2000/svg" : !/^[\w .,#%-]*$/.test(a[2])) return `has a ${a[1]} value it should not`;
    }
  }
  rest += svg.slice(last);
  // Anything left that is not text: a tag the pattern did not read, a comment, <!…>, <?…?>.
  if (/[<>]/.test(rest)) return "has markup that is not an element of ours";
  if (/&(?!(?:amp|lt|gt|quot|#\d{1,7});)/.test(rest)) return "has an entity reference";
  return undefined;
}

export function checkDir(dir) {
  const names = readdirSync(dir).sort();
  const svgs = names.filter((n) => n !== "embed.md");
  if (!svgs.length) return "no flamegraph";
  if (svgs.length > MAX_FILES) return `${svgs.length} files, over ${MAX_FILES}`;
  for (const n of names) {
    if (n !== "embed.md" && !/^[A-Za-z0-9._-]+\.svg$/.test(n)) return `${JSON.stringify(n)} is not a flamegraph's name`;
    const st = lstatSync(join(dir, n));
    if (!st.isFile()) return `${n} is not a regular file`;
    if (st.size > MAX_BYTES) return `${n} is ${st.size} bytes, over ${MAX_BYTES}`;
  }
  for (const n of svgs) {
    const why = svgProblem(readFileSync(join(dir, n), "utf8"));
    if (why) return `${n} ${why}`;
  }
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) {
    console.error("usage: node check-svg.mjs <dir>");
    process.exit(2);
  }
  const why = checkDir(process.argv[2]);
  if (why) {
    console.error(why);
    process.exit(1);
  }
}
