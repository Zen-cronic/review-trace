// Pure logic for the reviewer: CLI argument lists, event-stream parsing for
// Codex and Claude Code, severity counting, span attributes and redaction.
// Nothing here runs a CLI, opens the network or reads files; the one file
// system call is claudeArgs resolving the target, home, read-dir and read-file paths.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";

// Severity counting

const stripEmphasis = (line) => line.replace(/[*_`]/g, "");
// A severity line: the line starts (after an optional list marker) with "severity:".
const SEVERITY_LINE_RE = /^\s*(?:(?:[-+*]|\d+[.)])\s+)?severity\s*:\s*(P[0-9]|question)\b/i;
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/;
const SEVERITY_HEADING_RE = /^(P[0-9])\b/i;
const QUESTIONS_HEADING_RE = /^(?:open\s+)?questions?\b/i;
const isSerious = (s) => /^P[01]$/i.test(s);
// The structured report format: a "questions:" key at any indent, as a plain
// key or as the first key of a list item. The key's own column is the indent
// plus the list marker, so "  - questions:" sits at column 4.
const QUESTIONS_KEY_RE = /^(\s*)(-\s+)?questions?\s*:/i;
const indentOf = (line) => /^\s*/.exec(line)[0].length;

// Counts P0 and P1 findings once each, whether a finding is marked by a
// "severity: P1" line, by a heading that starts with the severity, or both.
// Only finding markers count: severity words in prose and anything inside a
// Questions section (at any heading depth, up to the next heading of the same
// or a shallower depth) are left out. A deeper heading inside a finding that
// starts with a severity heading is a subsection of it, not a new finding.
// In the structured format, a "questions:" key skips every line below it up
// to the next line at the key's own column or a shallower one (a list item at
// that column still belongs to it, as YAML allows). For "- questions: []" the
// key's column is past the list marker, so the item's next key still counts.
export function seriousFindings(report) {
  if (typeof report !== "string" || !report) return 0;
  let total = 0;
  let questionsLevel = null; // level of the open Questions heading
  let questionsIndent = null; // indent of the open questions: key
  // The open block: from one heading to the next heading that closes it.
  let block = { level: 0, headingSeverity: null, lines: [] };
  const closeBlock = () => {
    if (block.lines.length === 0) total += block.headingSeverity && isSerious(block.headingSeverity) ? 1 : 0;
    else total += block.lines.filter(isSerious).length;
  };
  for (const raw of report.split(/\r?\n/)) {
    const line = stripEmphasis(raw);
    if (questionsIndent !== null && line.trim()) {
      const indent = indentOf(line);
      const sameIndentItem = indent === questionsIndent && /^\s*-(?:\s|$)/.test(line);
      if (indent > questionsIndent || sameIndentItem) continue;
      questionsIndent = null;
    }
    const h = HEADING_RE.exec(line);
    if (h) {
      const level = h[1].length;
      const title = h[2].trim();
      if (questionsLevel !== null) {
        if (level > questionsLevel) continue;
        questionsLevel = null;
      }
      // A deeper heading inside a severity-heading finding belongs to it.
      const nested = Boolean(block.headingSeverity) && level > block.level;
      if (QUESTIONS_HEADING_RE.test(title)) {
        // Questions at any depth start a skipped region; a nested one leaves
        // the enclosing finding open, so it still counts once.
        if (!nested) {
          closeBlock();
          block = { level, headingSeverity: null, lines: [] };
        }
        questionsLevel = level;
        continue;
      }
      if (nested) continue;
      closeBlock();
      block = { level, headingSeverity: null, lines: [] };
      const sev = SEVERITY_HEADING_RE.exec(title);
      if (sev) block.headingSeverity = sev[1];
      continue;
    }
    if (questionsLevel !== null) continue;
    const q = QUESTIONS_KEY_RE.exec(line);
    if (q) {
      questionsIndent = q[1].length + (q[2] ? q[2].length : 0);
      continue;
    }
    const m = SEVERITY_LINE_RE.exec(line);
    if (m) block.lines.push(m[1]);
  }
  closeBlock();
  return total;
}

// Span attributes shared by every span of a run

export function spanAttributes({ arm, run, engine, conversationId }) {
  const attrs = { "review.arm": arm, "review.run": run, "review.engine": engine };
  if (conversationId !== null && conversationId !== undefined) attrs["gen_ai.conversation.id"] = conversationId;
  return attrs;
}

// Redaction before Sentry
//
// Every rule (key and token shapes, read paths, emails, private terms, the
// home path, the username) finds its matches on the same text. Some rules also
// say which characters may not stand right next to a match; such a match is
// dropped only when that character stays visible. Matches that remain and
// overlap are merged, and each merged stretch becomes one marker.

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const REDACTED = "<redacted>";
const EMAIL = "<email>";
const PRIVATE = "<private>";

// Finders: each takes the text and returns its matches as [start, end).

// Every match of a global regex, those that overlap an earlier match of the
// same regex included.
const findAll = (re) => (text) => {
  const found = [];
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    found.push([m.index, m.index + m[0].length]);
    re.lastIndex = m.index + 1;
  }
  return found;
};

// Tokens made of a prefix and then at least `min` characters that `run` (a
// sticky regex) accepts, as many as there are. In "sk-sk-sk-..." every prefix
// starts a token and all of them end together, so the end is looked up once,
// and each token but the last gets a third number: where the next one starts.
// Up to there it is the only one of them that has to be counted as cover (see
// dropBlocked), which keeps the work linear.
const findTokens = (prefix, run, min) => (text) => {
  const found = [];
  let runEnd = 0;
  for (const [start, from] of findAll(prefix)(text)) {
    const sameRun = from < runEnd;
    if (!sameRun) {
      run.lastIndex = from;
      run.test(text);
      runEnd = run.lastIndex;
    }
    if (runEnd - from < min) continue;
    if (sameRun) found[found.length - 1][2] = start;
    found.push([start, runEnd]);
  }
  return found;
};

// PEM private keys, from each BEGIN line to the first END line after it.
const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;
function findPems(text) {
  const found = [];
  PEM_BEGIN_RE.lastIndex = 0;
  for (let m = PEM_BEGIN_RE.exec(text); m; m = PEM_BEGIN_RE.exec(text)) {
    PEM_END_RE.lastIndex = PEM_BEGIN_RE.lastIndex;
    if (!PEM_END_RE.test(text)) break;
    found.push([m.index, PEM_END_RE.lastIndex]);
    PEM_BEGIN_RE.lastIndex = PEM_END_RE.lastIndex;
  }
  return found;
}

// The value of a NAME=value whose name holds a secret word. When it starts the
// line, the rest of the line is the value; inside a line, such as a command
// with an inline variable, the value is one quoted string or one word. The
// name is matched as one word and checked after, which keeps the work linear.
// Every part stays on its own line (LF, CRLF or a lone CR ends it), so an
// empty assignment never reaches into the next line and hides it. A PEM block
// counts as one long word here, so its line breaks do not end the value.
const SECRET_WORD_RE = /TOKEN|KEY|SECRET|PASSWORD|DSN/i;
const LINE_VALUE_RE = /^([ \t]*(?:export[ \t]+)?)([A-Za-z0-9_]+)([ \t]*=[ \t]*)([^\r\n]+)$/gm;
const INLINE_VALUE_RE = /\b()([A-Za-z0-9_]+)([ \t]*=[ \t]*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/g;
function findSecretValues(text) {
  let flat = "";
  for (const [start, end] of findPems(text)) flat += text.slice(flat.length, start) + "<".repeat(end - start);
  flat += text.slice(flat.length);
  const found = [];
  for (const re of [LINE_VALUE_RE, INLINE_VALUE_RE]) {
    for (const m of flat.matchAll(re)) {
      const end = m.index + m[0].length;
      if (SECRET_WORD_RE.test(m[2])) found.push([end - m[4].length, end]);
    }
  }
  return found;
}

// Emails, found from each "@" rather than from every position, so a long run
// of letters with no "@" costs one pass instead of one pass per letter. The
// walk back from an "@" stops at the one before it, which keeps this linear
// and also finds addresses that overlap ("a@b.example@c.example"). Later
// addresses always start and end later than earlier ones.
const LOCAL_CHAR_RE = /[A-Za-z0-9._%+-]/;
const DOMAIN_RE = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y;
function findEmails(text) {
  const found = [];
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    let start = at;
    while (start > 0 && LOCAL_CHAR_RE.test(text[start - 1])) start--;
    if (start === at) continue;
    DOMAIN_RE.lastIndex = at + 1;
    if (DOMAIN_RE.test(text)) found.push([start, DOMAIN_RE.lastIndex]);
  }
  return found;
}

// Neighbour rules: `before` (one character) and `after` (sticky) match what
// may not stand right before or right after a match.

// Key and token shapes start, and an AWS key id also ends, at the edge of a word.
const WORD_BEFORE = /[A-Za-z0-9_]/;
const WORD_AFTER = /[A-Za-z0-9_]/y;
const SECRET_RULES = [
  { find: findPems },
  { find: findSecretValues },
  { find: findTokens(/sk-/g, /[A-Za-z0-9_-]*/y, 16), before: WORD_BEFORE },
  { find: findTokens(/gh[opsur]_/g, /[A-Za-z0-9]*/y, 20), before: WORD_BEFORE },
  { find: findTokens(/github_pat_/g, /[A-Za-z0-9_]*/y, 20), before: WORD_BEFORE },
  { find: findTokens(/xox[a-z]-/g, /[A-Za-z0-9-]*/y, 10), before: WORD_BEFORE },
  { find: findAll(/(?:AKIA|ASIA)[0-9A-Z]{16}/g), before: WORD_BEFORE, after: WORD_AFTER },
].map((rule) => ({ ...rule, marker: REDACTED }));

// A path ends where a path character does not follow; a final "." that ends a
// sentence still counts as the end.
const AFTER_PATH = /\.?[A-Za-z0-9_-]/y;
const AFTER_HOME = /[A-Za-z0-9_.-]/y;
const BEFORE_USER = /[A-Za-z0-9_.-]/;
const AFTER_USER = /[A-Za-z0-9_@-]/y;
// A path that holds an email address and whose text up to its first "@" could
// all be the start of one ("alex@example.org", "a.b@example.org/notes").
// Inside a longer address ("senior.alex@example.org") it is only part of that
// address, so it counts only where the character before it could not belong to
// an address, whether that character is hidden or not. Elsewhere the email
// match covers the whole address.
const HAS_EMAIL_RE = /[A-Za-z0-9._%+-]@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const STARTS_AS_EMAIL_RE = /^[A-Za-z0-9._%+-]+@/;
const NOT_AFTER_EMAIL_CHAR = "(?<![A-Za-z0-9._%+-])";

// Every rule as { find, marker, before, after }. The order only settles which
// marker a merged stretch gets when its longest matches are equally long: the
// earlier rule's.
function redactionRules({ home, user, terms, paths }) {
  const rules = [...SECRET_RULES];
  for (const p of Array.isArray(paths) ? paths : []) {
    if (!p || typeof p.path !== "string" || typeof p.label !== "string") continue;
    const path = p.path.replace(/\/+$/, "");
    if (path.length < 2) continue;
    const lead = STARTS_AS_EMAIL_RE.test(path) && HAS_EMAIL_RE.test(path) ? NOT_AFTER_EMAIL_CHAR : "";
    rules.push({ find: findAll(new RegExp(lead + escapeRe(path), "g")), marker: p.label, after: AFTER_PATH });
  }
  rules.push({ find: findEmails, marker: EMAIL });
  for (const term of terms || []) {
    if (typeof term !== "string" || !term.trim()) continue;
    rules.push({ find: findAll(new RegExp(escapeRe(term.trim()), "gi")), marker: PRIVATE });
  }
  const h = home ? home.replace(/\/+$/, "") : "";
  if (h) rules.push({ find: findAll(new RegExp(escapeRe(h), "g")), marker: "~", after: AFTER_HOME });
  if (user) rules.push({ find: findAll(new RegExp(escapeRe(user), "g")), marker: "<user>", before: BEFORE_USER, after: AFTER_USER });
  return rules;
}

// Every match of every rule, as { start, end, marker, rank, coverEnd, blocks }.
// blocks holds the neighbours that break the rule, each as [from, to).
function findCandidates(text, rules) {
  const found = [];
  rules.forEach(({ find, marker, before, after }, rank) => {
    for (const [start, end, coverEnd = end] of find(text)) {
      const blocks = [];
      if (before && start > 0 && before.test(text[start - 1])) blocks.push([start - 1, start]);
      if (after) {
        after.lastIndex = end;
        if (after.test(text)) blocks.push([end, after.lastIndex]);
      }
      found.push({ start, end, marker, rank, coverEnd, blocks, dropped: false });
    }
  });
  return found;
}

// Drops each match that has a block no remaining match covers any part of,
// until nothing more is dropped. So matches that need each other all stay, and
// one is dropped only because of text that stays visible. covers[i] is the
// number of remaining matches over character i. When it reaches 0, only the
// matches with a block there are looked at again.
function dropBlocked(found, length) {
  const blocked = found.filter((c) => c.blocks.length);
  if (!blocked.length) return found;
  const covers = new Int32Array(length + 1);
  for (const c of found) {
    covers[c.start]++;
    covers[c.coverEnd]--;
  }
  for (let i = 1; i <= length; i++) covers[i] += covers[i - 1];
  const watchers = new Map();
  for (const c of blocked) {
    for (const [from, to] of c.blocks) {
      for (let i = from; i < to; i++) {
        if (!watchers.has(i)) watchers.set(i, []);
        watchers.get(i).push(c);
      }
    }
  }
  const visible = ([from, to]) => {
    for (let i = from; i < to; i++) if (covers[i] > 0) return false;
    return true;
  };
  const queue = [];
  const check = (c) => {
    if (c.dropped || !c.blocks.some(visible)) return;
    c.dropped = true;
    queue.push(c);
  };
  blocked.forEach(check);
  for (const c of queue) {
    for (let i = c.start; i < c.coverEnd; i++) {
      covers[i]--;
      if (covers[i] === 0) watchers.get(i)?.forEach(check);
    }
  }
  return found.filter((c) => !c.dropped);
}

// Merges the matches that overlap (matches that only touch stay apart) and
// replaces each merged stretch with one marker, so no character that any
// remaining match covers is left. The marker is <redacted> if a key or token
// shape is part of the stretch, else <private> if a private term is, else that
// of its longest match. A term strictly inside an email address does not count
// for this: the address stays <email>. An address that is itself a term
// becomes <private>. The matches are found on `view`, which is as long as
// `text` and differs from it only where redactArgs hides its own markers.
function replaceMatches(text, rules, view = text) {
  const found = dropBlocked(findCandidates(view, rules), view.length);
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = "";
  let done = 0;
  for (let i = 0; i < found.length; ) {
    const { start } = found[i];
    let { end } = found[i];
    let longest = null;
    let hasSecret = false;
    let hasTerm = false;
    let email = null; // the last address so far, which is also the one that ends last
    for (; i < found.length && found[i].start < end; i++) {
      const m = found[i];
      const size = m.end - m.start;
      end = Math.max(end, m.end);
      if (m.marker === REDACTED) hasSecret = true;
      if (m.marker === EMAIL) email = m;
      if (m.marker === PRIVATE && !(email && m.end <= email.end && size < email.end - email.start)) hasTerm = true;
      const longestSize = longest ? longest.end - longest.start : 0;
      if (size > longestSize || (size === longestSize && m.rank < longest.rank)) longest = m;
    }
    out += text.slice(done, start) + (hasSecret ? REDACTED : hasTerm ? PRIVATE : longest.marker);
    done = end;
  }
  return out + text.slice(done);
}

// Replaces private text with placeholders: key and token shapes, email
// addresses, the extra read paths (paths: [{ path, label }], label such as
// "<read-file>"), private terms, the home path and the username, all in one
// step, so no rule can cut into another rule's match.
// Time grows roughly linearly with the length of the text.
export function redact(text, { home, user, terms, paths } = {}) {
  if (typeof text !== "string") return "";
  return replaceMatches(text, redactionRules({ home, user, terms, paths }));
}

// Tool arguments: every string (keys too) is redacted before JSON escaping
// can change the quotes around a value, then the JSON text is redacted again.
// That second time the <redacted> markers already in it are seen as blanks (a
// kind that ends a value but not a line), so what follows one is not taken for
// the rest of a secret value.
const redactDeep = (v, opts) => {
  if (typeof v === "string") return redact(v, opts);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, opts));
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[redact(k, opts)] = redactDeep(x, opts);
    return out;
  }
  return v;
};
const MARKER_BLANK = "\u00a0".repeat(REDACTED.length);
export function redactArgs(args, opts) {
  const json = JSON.stringify(redactDeep(args ?? {}, opts)) ?? "";
  return replaceMatches(json, redactionRules(opts ?? {}), json.replaceAll(REDACTED, MARKER_BLANK));
}

// Command lines

export function codexArgs({ target, model, effort, resumeId }) {
  const effortArg = `model_reasoning_effort="${effort}"`;
  if (resumeId) return ["exec", "resume", resumeId, "-m", model, "-c", effortArg, "-c", 'sandbox_mode="read-only"'];
  return ["exec", "-s", "read-only", "-C", target, "-m", model, "-c", effortArg];
}

// Shell commands that only read. sed and rg are left out on purpose: sed can
// write files with its w command and rg can run a program through --pre.
// Read, Grep and Glob are never allowed bare: claudeArgs adds them scoped to
// the target, each read dir and each read file.
export const CLAUDE_ALLOWED_TOOLS = [
  "Bash(git log:*)",
  "Bash(git diff:*)",
  "Bash(git show:*)",
  "Bash(git status:*)",
  "Bash(git blame:*)",
  "Bash(git grep:*)",
  "Bash(git ls-files:*)",
  "Bash(git rev-parse:*)",
  "Bash(ls:*)",
  "Bash(cat:*)",
  "Bash(grep:*)",
  "Bash(head:*)",
  "Bash(tail:*)",
  "Bash(wc:*)",
  "Bash(nl:*)",
  "Bash(pwd)",
];

export const CLAUDE_DISALLOWED_TOOLS = [
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
  "Skill",
  "Workflow",
  "SendMessage",
  "CronCreate",
  "CronDelete",
  "RemoteTrigger",
  "PushNotification",
  "ScheduleWakeup",
  "EnterWorktree",
  "ExitWorktree",
  "SavePlugin",
];

// Folders the reviewer's shell commands may never write to, besides the
// target and the home folder. Temp folders (/tmp, /private/tmp, /var/folders)
// stay writable, so git and other tools can keep their scratch files there.
export const CLAUDE_DENY_WRITE_SYSTEM = [
  "/Users",
  "/Volumes",
  "/System",
  "/Library",
  "/Applications",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/opt",
  "/private/etc",
  "/private/var/db",
];

// A path with symlinks resolved, or its absolute form if it does not exist.
const realPath = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolvePath(p);
  }
};

// Claude Code's own sandbox for every shell command the reviewer runs:
// commands run under the OS sandbox, may not write to the target, the home
// folder or the system and user folders above, may not retry outside the
// sandbox, and Claude Code refuses to start if the sandbox cannot. Paths are
// resolved absolute paths. The Claude Code process itself is not sandboxed:
// its own bookkeeping (the session transcript under the home folder, a
// .claude folder it may create in the target) is an accepted exception.
// Each extra read-only folder (readDirs) is denied too, so it stays read-only
// even when it sits outside every folder above, and so is each read file.
export function claudeSandboxSettings({ target, readDirs, readFiles }) {
  // The runner always passes the target; without one only the rest is denied.
  const denyWrite = [
    ...(typeof target === "string" && target ? [realPath(target)] : []),
    realPath(homedir()),
    ...CLAUDE_DENY_WRITE_SYSTEM,
    ...realPathList(readDirs),
    ...realPathList(readFiles),
  ];
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      excludedCommands: [],
      filesystem: { denyWrite: [...new Set(denyWrite)] },
      network: { allowedDomains: [] },
    },
  };
}

// Extra folders or files the reviewer may read: resolved real paths, empty entries
// dropped, duplicates collapsed, in the order given.
const realPathList = (paths) => [...new Set((paths || []).filter((d) => typeof d === "string" && d).map(realPath))];

// Claude Code in print mode, streaming JSON events, read-only. The runner
// supplies the prompt on stdin and the default model. Pass 2 (resumeId) gets
// the same sandbox and the same extra read folders as pass 1. Each read dir
// becomes one --add-dir; without readDirs there is no --add-dir at all. Each
// read file (readFiles) becomes one allow rule for reading exactly that file,
// in Claude Code's "Read(//<absolute path>)" form, with no --add-dir.
// Read, Grep and Glob are allowed only on resolved real paths: inside the
// target and each read dir ("Tool(//<abs>/**)") and on each read file
// ("Read(//<abs>)"). Without a target there is no target rule; there is never
// a bare Read, Grep or Glob entry.
export function claudeArgs({ target, model, resumeId, readDirs, readFiles }) {
  const rel = (abs) => abs.replace(/^\/+/, "");
  const treeRules = (abs) => ["Read", "Grep", "Glob"].map((t) => `${t}(//${rel(abs)}/**)`);
  const readRules = [
    ...(typeof target === "string" && target ? treeRules(realPath(target)) : []),
    ...realPathList(readFiles).map((f) => `Read(//${rel(f)})`),
    ...realPathList(readDirs).flatMap(treeRules),
  ];
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    "--strict-mcp-config",
    "--safe-mode",
    "--disable-slash-commands",
    "--setting-sources",
    "local",
    "--settings",
    JSON.stringify(claudeSandboxSettings({ target, readDirs, readFiles })),
    "--permission-prompts",
    "none",
    "--tools",
    "Bash,Read,Grep,Glob",
    "--allowedTools",
    [...CLAUDE_ALLOWED_TOOLS, ...readRules].join(","),
    "--disallowedTools",
    CLAUDE_DISALLOWED_TOOLS.join(","),
  ];
  for (const dir of realPathList(readDirs)) args.push("--add-dir", dir);
  if (resumeId) args.push("--resume", resumeId);
  return args;
}

// Event-stream parsing

const tryParse = (line) => {
  if (typeof line !== "string" || !line.trim()) return null;
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
};

// The text of a Claude tool_result block's content.
export const resultText = (content) => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : b && b.type === "image" ? "[image]" : JSON.stringify(b)))
      .join("\n");
  }
  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
};

// Claude usage fields into { input, cacheRead, cacheWrite, output }.
const CLAUDE_USAGE_KEYS = { input: "input_tokens", cacheRead: "cache_read_input_tokens", cacheWrite: "cache_creation_input_tokens", output: "output_tokens" };
export function claudeUsage(u) {
  const out = {};
  for (const [k, field] of Object.entries(CLAUDE_USAGE_KEYS)) out[k] = Number(u?.[field]) || 0;
  return out;
}

// Claude Code `-p --output-format stream-json --verbose` lines into steps.
export function parseClaude(lines) {
  const steps = [];
  const chats = new Map();
  const tools = new Map();
  let conversationId = null;
  let model = null;
  let report = null;
  let costUsd = null;
  // Not a success until a result event says is_error false, as in the runner.
  let isError = true;
  let resultUsage = null;

  for (const line of lines || []) {
    const ev = tryParse(line);
    if (!ev) continue;
    if (!conversationId && typeof ev.session_id === "string") conversationId = ev.session_id;
    if (ev.type === "system" && ev.subtype === "init") {
      if (ev.model) model = ev.model;
    } else if (ev.type === "assistant" && ev.message) {
      const msg = ev.message;
      if (!model && msg.model) model = msg.model;
      const id = msg.id ?? `msg_${steps.length}`;
      let chat = chats.get(id);
      if (!chat) {
        chat = { kind: "chat", messageId: id, model: msg.model ?? model, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
        chats.set(id, chat);
        steps.push(chat);
      }
      // The same usage repeats on every event of one response; keep the latest, never add.
      const u = msg.usage;
      if (u) {
        chat.usage = {
          input: u.input_tokens || 0,
          cacheRead: u.cache_read_input_tokens || 0,
          cacheWrite: u.cache_creation_input_tokens || 0,
          output: u.output_tokens || 0,
        };
      }
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type !== "tool_use" || tools.has(block.id)) continue;
        const tool = { kind: "tool", id: block.id, name: block.name, args: block.input ?? {}, result: null, error: false };
        tools.set(block.id, tool);
        steps.push(tool);
      }
    } else if (ev.type === "user" && ev.message) {
      for (const block of Array.isArray(ev.message.content) ? ev.message.content : []) {
        if (block?.type !== "tool_result") continue;
        const tool = tools.get(block.tool_use_id);
        if (!tool) continue;
        tool.result = resultText(block.content);
        tool.error = block.is_error === true;
      }
    } else if (ev.type === "result") {
      report = typeof ev.result === "string" ? ev.result : null;
      costUsd = typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : null;
      isError = ev.is_error !== false;
      resultUsage = ev.usage && typeof ev.usage === "object" ? claudeUsage(ev.usage) : null;
    }
  }

  // usage is the sum of the chat steps seen so far; resultUsage is the CLI's
  // own total from the result event (null before it arrives), the one the
  // runner reports.
  const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const c of chats.values()) for (const k of Object.keys(usage)) usage[k] += c.usage[k];
  return { conversationId, model, report, costUsd, isError, usage, resultUsage, steps };
}

// Codex `exec --json` lines into steps.
export function parseCodex(lines) {
  const steps = [];
  const byId = new Map();
  let conversationId = null;
  let report = null;
  let usage = null;

  for (const line of lines || []) {
    const ev = tryParse(line);
    if (!ev) continue;
    if (ev.type === "thread.started" && ev.thread_id) conversationId = ev.thread_id;
    if (ev.type === "turn.completed" && ev.usage) usage = ev.usage;
    const item = ev.item;
    if (!item) continue;
    if (item.type === "agent_message" && ev.type === "item.completed") report = item.text ?? report;
    if (item.type !== "command_execution") continue;
    let step = byId.get(item.id);
    if (!step) {
      step = { kind: "tool", id: item.id, name: "shell", args: { command: item.command }, result: null, error: false, exitCode: null };
      byId.set(item.id, step);
      steps.push(step);
    }
    if (ev.type === "item.completed") {
      step.result = item.aggregated_output ?? "";
      step.exitCode = item.exit_code ?? null;
      step.error = Boolean(item.exit_code);
    }
  }
  return { conversationId, report, usage, steps };
}
