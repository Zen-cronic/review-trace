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

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SECRET_WORD_RE = /TOKEN|KEY|SECRET|PASSWORD|DSN/i;
const REDACTED = "<redacted>";
const EMAIL = "<email>";
const PRIVATE = "<private>";

// Emails, found from each "@" rather than from every position, so a long run
// of letters with no "@" costs one pass instead of one pass per letter.
const LOCAL_CHAR_RE = /[A-Za-z0-9._%+-]/;
const DOMAIN_RE = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y;
// An address that is itself a private term becomes <private>; any other
// address becomes <email>. Either way no part of it is left.
function redactEmails(text, terms) {
  const whole = new Set((terms || []).filter((t) => typeof t === "string" && t.includes("@")).map((t) => t.trim().toLowerCase()));
  let out = "";
  let done = 0;
  let at = text.indexOf("@");
  while (at !== -1) {
    let start = at;
    while (start > done && LOCAL_CHAR_RE.test(text[start - 1])) start--;
    let m = null;
    if (start < at) {
      DOMAIN_RE.lastIndex = at + 1;
      m = DOMAIN_RE.exec(text);
    }
    if (m) {
      const address = text.slice(start, DOMAIN_RE.lastIndex);
      out += text.slice(done, start) + (whole.has(address.toLowerCase()) ? PRIVATE : EMAIL);
      done = DOMAIN_RE.lastIndex;
      at = text.indexOf("@", done);
    } else {
      at = text.indexOf("@", at + 1);
    }
  }
  return out + text.slice(done);
}

// Key and token shapes. These run first, on the original text, so nothing
// replaced later can break a secret match.
function redactSecrets(text) {
  let out = text;
  if (out.includes("-----BEGIN ") && out.includes("-----END ")) {
    out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, REDACTED);
  }
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED);
  out = out.replace(/\bgh[opsur]_[A-Za-z0-9]{20,}/g, REDACTED);
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED);
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED);
  out = out.replace(/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, REDACTED);
  // A KEY=value line whose key names a secret: the rest of the line goes.
  // The name is matched as one word and checked after, which keeps the work linear.
  // Every part stays on its own line (LF, CRLF or a lone CR ends it), so an
  // empty assignment never reaches into the next line and hides it.
  out = out.replace(/^([ \t]*(?:export[ \t]+)?)([A-Za-z0-9_]+)([ \t]*=[ \t]*)([^\r\n]+)$/gm, (m, lead, name, eq) =>
    SECRET_WORD_RE.test(name) ? `${lead}${name}${eq}${REDACTED}` : m,
  );
  // The same shape inside a line, such as a command with an inline variable.
  out = out.replace(/\b([A-Za-z0-9_]+)([ \t]*=[ \t]*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/g, (m, name, eq, v) =>
    !SECRET_WORD_RE.test(name) || v === REDACTED ? m : `${name}${eq}${REDACTED}`,
  );
  return out;
}

// Private terms, the home path and the username. Emails are gone by now.
function redactPrivate(text, { home, user, terms }) {
  let out = text;
  for (const term of terms || []) {
    if (typeof term !== "string" || !term.trim()) continue;
    out = out.replace(new RegExp(escapeRe(term.trim()), "gi"), PRIVATE);
  }
  if (home && home !== "/") {
    const h = home.replace(/\/+$/, "");
    out = out.replace(new RegExp(escapeRe(h) + "(?![A-Za-z0-9_.-])", "g"), "~");
  }
  if (user) {
    out = out.replace(new RegExp("(?<![A-Za-z0-9_.-])" + escapeRe(user) + "(?![A-Za-z0-9_@-])", "g"), "<user>");
  }
  return out;
}

// A whole email address, as redactEmails finds them, alone or inside a term.
const BARE_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const HAS_EMAIL_RE = /[A-Za-z0-9._%+-]@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
// A path ends where a path character does not follow; a final "." that ends a
// sentence still counts as the end.
const PATH_END = "(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])";

// A read path that goes whole before emails are looked for: one that starts
// with "/", or one that holds a complete email address itself, such as
// "client/alex@example.org".
const pathFirst = (p) => p.startsWith("/") || HAS_EMAIL_RE.test(p);
// A path whose text up to its first "@" could all be the start of an email
// address ("alex@example.org", "a.b@example.org/notes"). Inside a longer
// address ("senior.alex@example.org") it is only part of that address, so it
// goes early only where it stands whole: where the character before it could
// not belong to an address. Elsewhere the email step hides the whole address.
const STARTS_AS_EMAIL_RE = /^[A-Za-z0-9._%+-]+@/;
const NOT_AFTER_EMAIL_CHAR = "(?<![A-Za-z0-9._%+-])";

// The extra read paths as { source, rule: [regex, marker] }. `first` picks
// the paths that go before emails are looked for (true, see pathFirst) or the
// others, such as a relative "example.org" (false).
function pathRules(paths, first) {
  return (Array.isArray(paths) ? paths : [])
    .filter((p) => p && typeof p.path === "string" && typeof p.label === "string")
    .map((p) => ({ path: p.path.replace(/\/+$/, ""), label: p.label }))
    .filter((p) => p.path.length > 1 && pathFirst(p.path) === first)
    .map((p) => {
      const lead = first && !p.path.startsWith("/") && STARTS_AS_EMAIL_RE.test(p.path) ? NOT_AFTER_EMAIL_CHAR : "";
      return { source: p.path, rule: [new RegExp(lead + escapeRe(p.path) + PATH_END, "g"), p.label] };
    });
}

// Longest text first, so a rule whose text holds another's goes whole: a file
// inside a read dir keeps its own marker, and a private term that holds a read
// path ("Alex <alex@example.org>" with read dir "alex@example.org") becomes
// <private> whole instead of being split by the path.
const longestFirst = (list) => list.sort((a, b) => b.source.length - a.source.length).map((x) => x.rule);

// Texts that go whole before emails are looked for, each as [regex, marker]:
// the absolute read paths, the read paths that hold a complete email address
// (so no part of such a folder name is left beside an <email> marker), and
// private terms that hold a complete email address but are more than the
// address, such as "Alex <a@example.org>". A term that is only an address
// stays with redactEmails, which turns it into <private>. A term with an "@"
// but no complete address ("@example.org", "team@") and a relative read path
// with no address in it (such as "example.org") wait until after emails are
// found, so neither can ever split an address.
function wholeRules({ terms, paths }) {
  const list = pathRules(paths, true);
  for (const term of terms || []) {
    if (typeof term !== "string" || !term.includes("@")) continue;
    const t = term.trim();
    if (!t || BARE_EMAIL_RE.test(t) || !HAS_EMAIL_RE.test(t)) continue;
    list.push({ source: t, rule: [new RegExp(escapeRe(t), "gi"), PRIVATE] });
  }
  return longestFirst(list);
}

// Splits text into pieces: each match of a rule becomes its marker (done),
// the text between matches is left for the later steps.
function takeWhole(text, rules) {
  let pieces = [{ text, done: false }];
  for (const [re, label] of rules) {
    const next = [];
    for (const piece of pieces) {
      if (piece.done) {
        next.push(piece);
        continue;
      }
      let last = 0;
      for (const m of piece.text.matchAll(re)) {
        if (m.index > last) next.push({ text: piece.text.slice(last, m.index), done: false });
        next.push({ text: label, done: true });
        last = m.index + m[0].length;
      }
      if (last < piece.text.length) next.push({ text: piece.text.slice(last), done: false });
    }
    pieces = next;
  }
  return pieces;
}

// Replaces private text with placeholders. Order: key and token shapes first,
// then the absolute extra read paths (paths: [{ path, label }], label such as
// "<read-file>"), the read paths and private terms that contain a complete
// email address (longest first among them), then emails, then the other
// relative read paths, then the other private terms (those with a bare "@"
// too), home path and username. Each
// later step works only between the markers the earlier steps left, so a
// private term or a relative read path can never cut into a secret or leave
// part of an email address behind.
// Time grows roughly linearly with the length of the text.
export function redact(text, { home, user, terms, paths } = {}) {
  if (typeof text !== "string") return "";
  const rules = wholeRules({ terms, paths });
  const laterRules = longestFirst(pathRules(paths, false));
  const rest = (s) =>
    takeWhole(s, laterRules)
      .map((piece) => (piece.done ? piece.text : redactPrivate(piece.text, { home, user, terms })))
      .join("");
  return redactSecrets(text)
    .split(REDACTED)
    .map((part) =>
      takeWhole(part, rules)
        .map((piece) => (piece.done ? piece.text : redactEmails(piece.text, terms).split(EMAIL).map(rest).join(EMAIL)))
        .join(""),
    )
    .join(REDACTED);
}

// Tool arguments: every string (keys too) is redacted before JSON escaping
// can change the quotes around a value, then the JSON text is redacted again.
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
export function redactArgs(args, opts) {
  return redact(JSON.stringify(redactDeep(args ?? {}, opts)) ?? "", opts);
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
