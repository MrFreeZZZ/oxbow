import { sourceLocation } from "./navigation.ts";
import type { CiStep } from "./types.ts";

type Span = { from: number; to: number; style: string };
type Boundary = { number: number; count: number; name: string; line: number; offset: number };
export type LogProblem = { text: string; path?: string; line?: number };
export type DecodedLog = {
  maxColumns: number;
  text: string;
  spans: Map<number, Span[]>;
  error: number;
  problem: LogProblem | null;
  boundaries: Boundary[];
};

const colors = ["ink", "red", "green", "orange", "blue", "purple", "cyan", "pale"];
function color(n: number) {
  if (n < 16) return "var(--log-" + colors[n % 8] + ")";
  if (n >= 232) return "rgb(" + Array(3).fill(8 + 10 * (n - 232)).join(",") + ")";
  const levels = [0, 95, 135, 175, 215, 255];
  return "rgb(" + [36, 6, 1].map(d => levels[Math.floor((n - 16) / d) % 6]).join(",") + ")";
}

// Only emit CSS generated from known SGR attributes. Never put the original
// escape sequence, a URL or any part of the untrusted line into a style.
type Style = Record<string, string>;
function sgr(style: Style, codes: number[]) {
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c === 0) style = {};
    else if (c === 1) style["font-weight"] = "600";
    else if (c === 22) delete style["font-weight"];
    else if (c === 3) style["font-style"] = "italic";
    else if (c === 23) delete style["font-style"];
    else if (c === 4) style["text-decoration"] = "underline";
    else if (c === 24) delete style["text-decoration"];
    else if (c === 39) delete style.color;
    else if (c === 49) delete style.background;
    else if (c === 38 || c === 48) {
      const mode = codes[++i], key = c === 38 ? "color" : "background";
      if (mode === 5 && codes[++i] <= 255) style[key] = color(codes[i]);
      else if (mode === 2) {
        const rgb = codes.slice(i + 1, i + 4);
        if (rgb.length === 3 && rgb.every(n => n <= 255)) style[key] = "rgb(" + rgb.join(",") + ")";
        i += 3;
      }
    } else if (c >= 30 && c <= 37 || c >= 90 && c <= 97) style.color = color(c % 10);
    else if (c >= 40 && c <= 47 || c >= 100 && c <= 107) style.background = color(c % 10);
  }
  return style;
}

export const timestamp = /^\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:\.\d+)?Z?\]?/;

export function severity(text: string) {
  const body = text.replace(timestamp, "").trimStart();
  if (body.startsWith("$ ")) return "";
  if (/^(?:×|Error:|error(?:\[\w+\])?:|##\[error\]|::error\b)|\b(?:ERROR|FAIL|FATAL|FAILED)\b/.test(body)) return "bad";
  if (/\bWARN(?:ING)?\b|^##\[warning\]/.test(body)) return "warn";
  if (/\b(?:PASS|SUCCESS|PASSED)\b|Job succeeded|exit code 0\b/.test(body)) return "good";
  return "";
}

export function* logLinks(text: string, sha: string) {
  // Start only at a token boundary so a URI or absolute path can't turn
  // into a clickable suffix. Validate against the same rules as the card.
  const tokens = /(?:^|\]|[\s("'\x60\[])([\p{L}\p{N}_.@+\/-]{1,1024}:(\d{1,10})(?::\d+)?|[a-f\d]{7,64})(?=$|[\s,.:;)"'\x60\]])/giu;
  for (const match of text.matchAll(tokens)) {
    const [, value, row] = match;
    const from = match.index + match[0].length - value.length, to = from + value.length;
    if (row) {
      if (/^(?:\d{4}-\d\d-\d\dT)?\d\d:/i.test(value)) continue;
      const source = sourceLocation(value.slice(0, value.indexOf(":")), Number(row), sha);
      if (source) yield { from, to, target: source.path, line: source.line };
    } else if (value.length >= 40 || /\d/.test(value) && /[a-f]/i.test(value)) {
      yield { from, to, target: value, line: undefined };
    }
  }
}

function problem(text: string, sha: string): LogProblem {
  const lines = text.slice(0, 1200).split("\n", 4);
  const excerpt = [lines[0]];
  for (const line of lines.slice(1)) {
    if (!/^\s+\S/.test(line.replace(timestamp, ""))) break;
    excerpt.push(line);
  }
  const message = excerpt.join("\n");
  for (const link of logLinks(message, sha)) {
    if (link.line) return { text: message, path: link.target, line: link.line };
  }
  return { text: message };
}

// IPC reassembles UTF-8 chunks before decoding. Strip OSC, DCS and related
// strings through their terminator (or EOF) before scanning individual lines.
const strings = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g;
const controls = /(?:\x1b\[|\x9b)([0-9;]{0,128})m|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[@-~]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

export function decodeLog(raw: string, sha: string): DecodedLog {
  const input = raw.replace(strings, "").replace(/\r\n/g, "\n");
  const spans = new Map<number, Span[]>(), boundaries: Boundary[] = [];
  let maxColumns = 0;
  let style: Style = {}, css = "", error = -1, text = "", line = 0, marks = 0;
  for (let start = 0; start < input.length;) {
    const end = input.indexOf("\n", start);
    const row = input.slice(start, end < 0 ? undefined : end);
    start = end < 0 ? input.length : end + 1;
    if (line++) text += "\n";
    let clean = "", pos = 0;
    const add = (part: string) => {
      if (!part) return;
      // Bound decoration memory for pathological traces with per-byte SGR.
      if (css && marks < 200000) {
        const list = spans.get(line) ?? [];
        list.push({ from: clean.length, to: clean.length + part.length, style: css });
        spans.set(line, list);
        marks++;
      }
      clean += part;
    };
    for (const token of row.matchAll(controls)) {
      add(row.slice(pos, token.index));
      if (token[1] != null) {
        style = sgr(style, token[1].split(";").map(Number));
        css = Object.entries(style).map(([k, v]) => k + ":" + v).join(";");
      } else if (token[0] === "\r" && token.index + 1 < row.length) {
        clean = "";
        spans.delete(line);
      }
      pos = token.index + token[0].length;
    }
    add(row.slice(pos));
    const body = clean.replace(timestamp, "");
    // Tabs and non-ASCII fonts can occupy more than one cell. Let CodeMirror measure them.
    if (Number.isFinite(maxColumns)) {
      const separator = body && body !== clean ? 1 : 0;
      maxColumns = /[^ -~]/.test(clean) ? Infinity : Math.max(maxColumns, clean.length + separator);
    }
    if (error < 0 && severity(clean) === "bad") error = text.length;
    const step = /^\s*(?:▸ )?Step (\d+)\/(\d+): (.+)$/.exec(body);
    if (step && boundaries.length <= 1000) {
      boundaries.push({ number: Number(step[1]), count: Number(step[2]), name: step[3], line, offset: text.length });
    }
    text += clean;
  }
  return { text, maxColumns, spans, boundaries, error, problem: error < 0 ? null : problem(text.slice(error), sha) };
}

export function hasStepLogs(log: DecodedLog, steps: Pick<CiStep, "name">[]) {
  return steps.length > 0 && steps.length === log.boundaries.length && log.boundaries.every((b, i) =>
    b.number === i + 1 && b.count === steps.length && b.name === steps[i].name);
}

export function stepLog(log: DecodedLog, steps: Pick<CiStep, "name">[], index: number): DecodedLog {
  const here = log.boundaries[index];
  if (!here || !hasStepLogs(log, steps)) return log;
  const next = log.boundaries[index + 1];
  const start = log.text.indexOf("\n", here.offset) + 1 || log.text.length;
  const end = next ? next.offset - 1 : log.text.length;
  const spans = new Map<number, Span[]>();
  for (const [line, marks] of log.spans) {
    if (line > here.line && (!next || line < next.line)) spans.set(line - here.line, marks);
  }
  const error = log.error >= start && log.error < end ? log.error - start : -1;
  return { text: log.text.slice(start, end), maxColumns:log.maxColumns, spans, error, problem: error < 0 ? null : log.problem, boundaries: [] };
}
