// review-trace: a code reviewer with every run traced in Sentry.
// Pass 1 is a plain review by Codex or Claude Code. In the sibling arm, pass 2
// resumes the same session and searches for other places with the same
// weakness as each P0/P1.
// Each pass is a gen_ai.invoke_agent span; tool runs become execute_tool spans
// and model responses become chat spans. Text goes through redact() before it
// is put on a span.
import * as Sentry from "@sentry/node";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, readFileSync, readSync, writeFileSync, mkdirSync, rmSync, createWriteStream, openSync, statSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, join, normalize as normalizePath, resolve as resolvePath } from "node:path";
import { homedir, userInfo } from "node:os";
import { parseArgs } from "node:util";
import { codexArgs, claudeArgs, passUsage, opencodeArgs, opencodeUsage, reviewerEnv, claudeUsage, redact, redactArgs, resultText, seriousFindings, spanAttributes } from "./lib/engine.mjs";
import { createEventLog } from "./lib/event-log.mjs";
import { acquireLock } from "./lib/lock.mjs";

const { values: opt } = parseArgs({
  options: {
    engine: { type: "string", default: "codex" }, // codex | claude | opencode
    arm: { type: "string" }, // plain | oneprompt | sibling; only sibling runs pass 2
    passes: { type: "string" }, // sibling only: how many passes in all, default 2
    run: { type: "string" },
    target: { type: "string" }, // checkout to review (cwd for the reviewer)
    brief: { type: "string" }, // pass-1 prompt file
    out: { type: "string" }, // folder for reports and event logs
    spec: { type: "string" }, // the spec the brief points at; only its name and fingerprint are recorded
    model: { type: "string" }, // default depends on the engine
    effort: { type: "string", default: "high" }, // Codex only
    "read-dir": { type: "string", multiple: true }, // extra read-only folder for Claude; repeatable
    "read-file": { type: "string", multiple: true }, // extra read-only file for Claude; repeatable
  },
});
for (const k of ["arm", "run", "target", "brief", "out"]) {
  if (!opt[k]) throw new Error(`missing --${k}`);
}
const DEFAULT_MODEL = { codex: "gpt-6.3-astra", claude: "claude-opus-5-5", opencode: "opencode/deepseek-v4.1-flash-free" };
if (!Object.hasOwn(DEFAULT_MODEL, opt.engine)) throw new Error(`--engine must be codex, claude or opencode, got ${opt.engine}`);
if (opt.engine === "opencode" && opt.arm === "sibling") throw new Error("--engine opencode runs one pass only; use --arm plain or oneprompt");
if (opt.passes !== undefined && !(opt.arm === "sibling" && /^[2-9]$/.test(opt.passes))) throw new Error("--passes takes a whole number from 2 to 9, with --arm sibling");
const PASSES = opt.arm === "sibling" ? Number(opt.passes ?? 2) : 1;

const ENGINE = opt.engine;
// One absolute output folder, so the runner and a reviewer started in the
// target folder address the same report file.
const OUT = resolvePath(opt.out);
// The target with symlinks resolved: the Claude sandbox denies writes to
// this exact path. A target that does not exist keeps its absolute form, and
// the reviewer's start then fails as a recorded pass.
let TARGET_REAL;
try {
  TARGET_REAL = realpathSync(opt.target);
} catch {
  TARGET_REAL = resolvePath(opt.target);
}
// An empty --read-dir or --read-file value is refused as empty, before any
// path is resolved, so it can never stand for the runner's working folder.
for (const flag of ["read-dir", "read-file"]) {
  if ((opt[flag] || []).some((v) => v === "")) {
    console.error(`--${flag} needs a path, got an empty value; stopping before any reviewer starts`);
    process.exit(2);
  }
}
// Each read path with its placeholder for span text (READ_PATHS, used by
// redact), in four spellings: exactly as given, normalized (so ./notes/x.md
// also matches as notes/x.md), absolute and resolved. A given or normalized
// spelling under 3 characters without its final slashes (".", "..", "/") is
// not used, so it cannot match ordinary text; the absolute and resolved
// forms always are.
const READ_PATHS = [];
const notePath = (given, real, label) => {
  const short = (p) => p.replace(/\/+$/, "").length < 3;
  const normal = normalizePath(given).replace(/^(?:\.\/)+/, "");
  const spellings = [short(given) ? null : given, short(normal) ? null : normal, resolvePath(given), real];
  for (const p of spellings) {
    if (p && !READ_PATHS.some((r) => r.path === p)) READ_PATHS.push({ path: p, label });
  }
};
// Extra read-only folders (--read-dir), as resolved real paths with
// duplicates collapsed. Each must be an existing folder, else the run stops
// here, before the lock, Sentry or any reviewer. Only the Claude engine uses
// them; Codex's read-only sandbox already reads anywhere, so its command line
// is unchanged.
const READ_DIRS = [];
for (const d of opt["read-dir"] || []) {
  let real;
  try {
    real = realpathSync(d);
  } catch (e) {
    console.error(`--read-dir path cannot be found (${e.code || "error"}); stopping before any reviewer starts`);
    process.exit(2);
  }
  if (!statSync(real).isDirectory()) {
    console.error("--read-dir path is not a folder; stopping before any reviewer starts");
    process.exit(2);
  }
  notePath(d, real, "<read-dir>");
  if (!READ_DIRS.includes(real)) READ_DIRS.push(real);
}
// Extra read-only files (--read-file), the same way: resolved real paths,
// duplicates collapsed. Each must be an existing regular file, else the run
// stops here. Claude gets a Read rule for exactly that file; Codex ignores it.
const READ_FILES = [];
for (const f of opt["read-file"] || []) {
  let real;
  try {
    real = realpathSync(f);
  } catch (e) {
    console.error(`--read-file path cannot be found (${e.code || "error"}); stopping before any reviewer starts`);
    process.exit(2);
  }
  if (!statSync(real).isFile()) {
    console.error("--read-file path is not a regular file; stopping before any reviewer starts");
    process.exit(2);
  }
  notePath(f, real, "<read-file>");
  if (!READ_FILES.includes(real)) READ_FILES.push(real);
}
// The spec's fingerprint goes on every span, so runs that read different specs
// can be told apart in Sentry. Its text is never sent.
let SPEC = null;
if (opt.spec !== undefined) {
  try {
    if (!statSync(opt.spec).isFile()) throw Object.assign(new Error(), { code: "not a regular file" });
    // Read at most one byte past the limit, so a file that grows meanwhile is refused too.
    const limit = 5 * 1024 * 1024;
    const buf = Buffer.alloc(limit + 1);
    const fd = openSync(opt.spec, "r");
    let size = 0;
    try {
      for (let n; size <= limit && (n = readSync(fd, buf, size, buf.length - size, null)) > 0; ) size += n;
    } finally {
      closeSync(fd);
    }
    if (size > limit) throw Object.assign(new Error(), { code: "larger than 5 MB" });
    const sha = createHash("sha256").update(buf.subarray(0, size)).digest("hex").slice(0, 12);
    SPEC = { name: basename(opt.spec), sha };
  } catch (e) {
    console.error(`--spec file cannot be read (${e.code || "error"}); stopping before any reviewer starts`);
    process.exit(2);
  }
}
const CODEX = process.env.CODEX_BIN || "codex";
const CLAUDE = process.env.CLAUDE_BIN || "claude";
const OPENCODE = process.env.OPENCODE_BIN || "opencode";
const MODEL = opt.model || DEFAULT_MODEL[ENGINE];
const AGENT = "sibling-review";

const SIBLING_PROMPT = `Now search for siblings. For each P0 or P1 finding in your report: name the weakness in general terms, then search the whole change and the code it touches for every other place with the same weakness, or with the same harm by another route. Check each one, and report each real one as its own finding with its own line. Then print your complete final report again in the same output format, keeping your earlier findings, with a "siblings" line added to each P0 and P1 finding that lists the places you checked and what you found.`;

// Redaction: the home folder, the username, the private terms file, if any,
// and the extra read paths, which become <read-dir> and <read-file> wherever
// they are, inside the home folder or not.
// Only a missing file (or a missing folder on its path) means "no terms". Any
// other lookup or read error, such as a folder that cannot be entered, stops
// the run here, before Sentry starts or any reviewer runs.
function loadPrivateTerms() {
  const file = join(homedir(), ".config", "agent-harness", "private-terms.txt");
  let body;
  try {
    body = readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}
let terms;
try {
  terms = loadPrivateTerms();
} catch (e) {
  console.error(`cannot read ~/.config/agent-harness/private-terms.txt (${e.code || "read error"}); stopping before any reviewer starts`);
  process.exit(2);
}
let osUser = "";
try {
  osUser = userInfo().username;
} catch {}
const PRIVACY = { home: homedir(), user: osUser, terms, paths: READ_PATHS };
const red = (s) => redact(typeof s === "string" ? s : String(s ?? ""), PRIVACY);
// Redact the complete text first, then clip, so a clip never cuts a secret's end marker.
const clip = (s, n = 4000) => (s && s.length > n ? s.slice(0, n) + `\n[clipped ${s.length - n} chars]` : s || "");
const safe = (s, n) => clip(red(s), n);
// Tool arguments: each value is redacted before JSON escaping, then clipped.
const safeArgs = (args, n) => clip(redactArgs(args, PRIVACY), n);

// One run at a time per output folder (lib/lock.mjs): review.lock is created
// with an exclusive create and holds this run's pid, so of two runs on one
// folder only the first gets it. The second stops here with exit 3, before
// Sentry starts or any reviewer runs. A lock whose pid is no longer running
// (a run killed outright) is removed with one line on stderr and this run goes
// on; an empty, unreadable, oversized or non-regular lock counts as held.
// Every removal, stale or on exit, happens under a short guard file and only
// after the lock is checked again, so a run never removes another run's lock.
// A guard left by a run killed during a removal is never cleared here: a
// stale lock next to it stops the run with exit 3 and a note to remove the
// guard by hand.
mkdirSync(OUT, { recursive: true });
const LOCK = join(OUT, "review.lock");
let lock = null;
let guardBusy = null;
try {
  lock = acquireLock(OUT, {
    onStale: (pid) => console.error(`removed a stale review.lock left by process ${pid}, which is no longer running`),
    onGuardBusy: (guard) => (guardBusy = guard),
  });
} catch (e) {
  console.error(`cannot lock the --out folder (${e.code || "error"}); stopping before any reviewer starts`);
  process.exit(3);
}
if (!lock && guardBusy) {
  console.error(
    `cannot remove the stale ${LOCK}: review.lock.guard (${guardBusy}) stayed in place, left by a run stopped during a lock removal; stopping before any reviewer starts. If no run is using this --out folder, remove review.lock.guard by hand.`,
  );
  process.exit(3);
}
if (!lock) {
  console.error(`another run is using this --out folder (${LOCK} exists); stopping before any reviewer starts. If no run is active, remove that file.`);
  process.exit(3);
}
// keepLock is set when a stopped run cannot be sure its last writes to the
// --out folder have landed; the lock then stays until this process has ended
// and the next run removes it as stale.
let keepLock = false;
const releaseLock = () => {
  if (!keepLock) lock.release();
};
process.on("exit", releaseLock);

// On SIGINT, SIGTERM or SIGHUP the reviewer gets the same signal, and SIGKILL
// if it is still running 5 s later (or at once on a second signal). From the
// first signal on, the stopped pass writes nothing more to the --out folder:
// its event log takes no more lines and is closed, and a late 'close' or line
// from the reviewer's pipes is ignored. Once the reviewer has exited (its
// pipes are not waited for), no further pass starts, the open spans end
// marked with the signal, summary.json says which pass was interrupted, and
// only then does the lock go; nothing in the --out folder is written after
// that. Sentry then gets up to 2 s to send it all (finishInterrupted), and
// the run exits 128 + the signal number. The whole stop fits in about 8 s:
// lock removal waits at most 0.5 s for a guard and the send gets what is left
// of the 8 s, never more than 2 s. The first signal decides all of that; a
// later one only kills the reviewer.
let activeChild = null;
const childRunning = (c) => Boolean(c) && c.pid !== undefined && c.exitCode === null && c.signalCode === null;
const SIGNAL_NUMBERS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
let stopping = null;
for (const sig of Object.keys(SIGNAL_NUMBERS)) {
  process.on(sig, () => {
    const child = activeChild;
    if (stopping) {
      if (childRunning(child)) child.kill("SIGKILL");
      return;
    }
    stopping = sig;
    const stopStart = performance.now();
    const logsClosed = sealEventLogs();
    const stop = (reviewer) => {
      let finishing;
      try {
        finishing = finishInterrupted(sig, reviewer, stopStart, logsClosed);
      } catch {
        finishing = Promise.resolve();
      }
      finishing.catch(() => {}).finally(() => process.exit(128 + SIGNAL_NUMBERS[sig]));
    };
    if (!childRunning(child)) {
      stop(null);
      return;
    }
    const timer = setTimeout(() => {
      if (childRunning(child)) child.kill("SIGKILL");
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      stop(child);
    });
    child.kill(sig);
  });
}

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampleRate: 1.0,
  environment: process.env.SENTRY_ENVIRONMENT || "development",
  release: "sibling-review@0.1.0",
  debug: Boolean(process.env.SENTRY_DEBUG),
});

const text = (role, content, n) => JSON.stringify([{ role, parts: [{ type: "text", content: safe(content, n) }] }]);

// Caller-supplied values that go on spans are redacted too.
const ARM = red(opt.arm);
const RUN = red(opt.run);
const MODEL_ON_SPAN = red(MODEL);
const PROVIDER = { codex: "openai", claude: "anthropic", opencode: "opencode" }[ENGINE];

// One conversation id per run, set on every span (R5, R10). Spans still open
// when the id first arrives get it then.
// liveSpans holds every span not yet ended, with its kind: "run", "agent" or
// "step" (chat and tool spans), so an interrupted run can end them all.
let conversationId = null;
const liveSpans = new Map();
const runAttrs = () => ({
  ...spanAttributes({ arm: ARM, run: RUN, engine: ENGINE, conversationId }),
  ...(SPEC ? { "review.spec": red(SPEC.name), "review.spec_sha": SPEC.sha } : {}),
});
const track = (span, kind = "step") => {
  liveSpans.set(span, kind);
  return span;
};
const finish = (span, endTime) => {
  liveSpans.delete(span);
  span.end(endTime);
};
function learnConversation(id) {
  if (!id || conversationId) return;
  conversationId = id;
  for (const s of liveSpans.keys()) s.setAttribute("gen_ai.conversation.id", id);
}

const failedStart = (error) => ({ code: null, threadId: null, usage: null, toolCount: 0, report: "", costUsd: null, error });

// The raw event log of one pass. It is opened before the reviewer starts, so
// a log that cannot be opened stops the pass before anything runs. While the
// disk is behind, the reviewer's output is paused, so at most one chunk waits
// in memory. Any failed write, the final flush included, fails the pass: the
// pass waits for the log to close before it settles (lib/event-log.mjs).
// openLogs holds every log not yet closed, so a stop signal can seal them.
const openLogs = new Set();
function openEventLog(logFile, label) {
  let fd;
  try {
    fd = openSync(logFile, "w");
  } catch (e) {
    return { error: `${label} event log cannot be opened (${e.code || "error"})` };
  }
  const stream = createWriteStream(null, { fd });
  const events = createEventLog(stream);
  const log = { error: null, source: null, stopped: false };
  openLogs.add(log);
  stream.once("close", () => openLogs.delete(log));
  // On a failed write the reviewer's output is resumed (lines are no longer
  // written, so nothing piles up) and the pass stops the reviewer.
  const failed = (e) => {
    if (log.error) return;
    log.error = `${label} event log write failed (${e?.code || "error"})`;
    log.source?.resume();
    log.onError?.();
  };
  stream.on("error", failed);
  stream.on("drain", () => {
    if (log.source && !log.stopped) log.source.resume();
  });
  // One event line, without its newline.
  log.write = (line) => {
    if (log.error) return;
    if (!events.write(line) && log.source && !log.error) log.source.pause();
  };
  log.end = (cb) => {
    log.stopped = true;
    log.source?.resume();
    events.end().then(
      () => cb(),
      (e) => {
        failed(e);
        cb();
      },
    );
  };
  log.abandon = () => stream.destroy();
  // On a stop signal: no more lines; what is already queued is written and
  // the file closed. Resolves once it has closed, whether or not that failed.
  log.seal = () => {
    log.stopped = true;
    log.source?.resume();
    return events.end().then(
      () => {},
      () => {},
    );
  };
  return log;
}

// Seals every open event log (see log.seal). Resolves once all have closed.
const sealEventLogs = () => Promise.all([...openLogs].map((log) => log.seal()));

// Stops a reviewer whose pass has failed: SIGTERM now, SIGKILL if it is
// still running 5 s later, so a reviewer that ignores SIGTERM can't hold the
// pass open.
function stopChild(child) {
  if (!childRunning(child)) return;
  const timer = setTimeout(() => {
    if (childRunning(child)) child.kill("SIGKILL");
  }, 5000);
  child.once("exit", () => clearTimeout(timer));
  child.kill("SIGTERM");
}

// After an event-log failure the pass has failed whatever else happens, so
// once the reviewer has exited (on its own, by SIGTERM or by SIGKILL) the pass
// settles shortly after, without waiting for 'close': a process the reviewer
// started may still hold its stdout or stderr open. Our ends of those pipes
// are destroyed. A pass whose log is fine still waits for 'close', so no
// output is lost. Returns the check to run when the log fails.
const SETTLE_AFTER_EXIT_MS = 300;
function settleFailedAfterExit(child, log, done) {
  let timer = null;
  const check = () => {
    if (timer || !log.error || child.pid === undefined || childRunning(child)) return;
    timer = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      done(child.exitCode);
    }, SETTLE_AFTER_EXIT_MS);
  };
  child.once("exit", check);
  return check;
}

// Event lines from a reviewer's stdout. A CR at the end of one chunk and its
// LF at the start of a later one, however late, make one line break.
const eventLines = (stdout) => createInterface({ input: stdout, crlfDelay: Infinity });

// Starts a reviewer. A spawn that throws (an argument list too long, a NUL
// in an argument) comes back as an error, like a reviewer that cannot start.
function startChild(bin, args, options, label) {
  try {
    const child = spawn(bin, args, options);
    activeChild = child;
    child.once("exit", () => {
      if (activeChild === child) activeChild = null;
    });
    return { child };
  } catch (e) {
    return { error: `${label} failed to start (${e.code || "error"})` };
  }
}

// Run one Codex pass and mirror its event stream into spans under parent.
function codexPass({ parent, passName, args, prompt, logFile, reportFile, progress, usageBefore }) {
  return new Promise((resolve) => {
    // Success needs a report written by this run, so an old one goes first.
    try {
      rmSync(reportFile, { force: true });
    } catch (e) {
      resolve(failedStart(`cannot remove the old report (${e.code || "error"})`));
      return;
    }
    const passStart = Date.now();
    const log = openEventLog(logFile, "codex");
    if (log.error) {
      resolve(failedStart(log.error));
      return;
    }
    const started = startChild(CODEX, [...args, "--json", "-o", reportFile, prompt], { cwd: opt.target, stdio: ["ignore", "pipe", "pipe"] }, "codex");
    if (started.error) {
      log.abandon();
      resolve(failedStart(started.error));
      return;
    }
    const { child } = started;
    log.source = child.stdout;
    let settleIfExited = () => {};
    log.onError = () => {
      stopChild(child);
      settleIfExited();
    };
    const tools = new Map();
    let chat = null;
    let threadId = null;
    let toolCount = 0;
    let lastUsage = null;
    let lastChat = null;

    const openChat = () => {
      if (chat) return;
      chat = track(
        Sentry.startInactiveSpan({
          op: "gen_ai.chat",
          name: `chat ${MODEL_ON_SPAN}`,
          parentSpan: parent,
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "openai",
            "gen_ai.request.model": MODEL_ON_SPAN,
            "gen_ai.response.model": MODEL_ON_SPAN,
            "gen_ai.agent.name": passName,
            "gen_ai.request.reasoning.level": red(opt.effort),
            ...runAttrs(),
          },
        }),
      );
    };
    const closeChat = () => {
      if (!chat) return;
      finish(chat);
      lastChat = chat;
      chat = null;
    };

    openChat();
    const rl = eventLines(child.stdout);
    rl.on("line", (line) => {
      // After a stop signal the pass records nothing more.
      if (stopping) return;
      log.write(line);
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === "thread.started") {
        threadId = ev.thread_id;
        progress.threadId = threadId;
        learnConversation(threadId);
      }
      const item = ev.item;
      if (item?.type === "command_execution") {
        if (ev.type === "item.started") {
          closeChat();
          const span = track(
            Sentry.startInactiveSpan({
              op: "gen_ai.execute_tool",
              name: "execute_tool shell",
              parentSpan: parent,
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": "shell",
                "gen_ai.tool.type": "function",
                "gen_ai.provider.name": "openai",
                "gen_ai.agent.name": passName,
                "gen_ai.tool.call.arguments": safeArgs({ command: item.command }, 2000),
                ...runAttrs(),
              },
            }),
          );
          tools.set(item.id, span);
        } else if (ev.type === "item.completed") {
          const span = tools.get(item.id);
          if (span) {
            span.setAttribute("gen_ai.tool.call.result", safe(item.aggregated_output, 2000));
            span.setAttribute("tool.exit_code", item.exit_code ?? -1);
            if (item.exit_code) span.setStatus({ code: 2, message: `exit ${item.exit_code}` });
            finish(span);
            tools.delete(item.id);
            toolCount++;
            progress.toolCount = toolCount;
          }
          if (tools.size === 0) openChat();
        }
      }
      if (ev.type === "turn.completed") lastUsage = ev.usage;
    });
    child.stderr.on("data", () => {});
    let settled = false;
    let startError = null;
    // A reviewer that cannot start is a failed pass like any other.
    child.on("error", (e) => {
      startError = `codex failed to start (${e.code || "error"})`;
      if (child.pid === undefined) done(null);
    });
    child.on("close", (code) => done(code));
    settleIfExited = settleFailedAfterExit(child, log, done);
    function done(code) {
      if (settled) return;
      settled = true;
      // After a stop signal the pass is over: a late 'close' writes nothing
      // to the --out folder; finishInterrupted reports the pass instead.
      if (stopping) return;
      // Codex reports tokens per turn, not per request, so they go on the last model span.
      const target = chat || lastChat;
      const usage = passUsage(lastUsage, usageBefore);
      if (!usage) parent.setAttribute("review.usage_incomplete", true);
      if (target && usage) {
        const u = usage;
        target.setAttribute("gen_ai.usage.input_tokens", u.input_tokens);
        target.setAttribute("gen_ai.usage.cache_read.input_tokens", u.cached_input_tokens || 0);
        target.setAttribute("gen_ai.usage.output_tokens", u.output_tokens);
        target.setAttribute("gen_ai.usage.reasoning.output_tokens", u.reasoning_output_tokens || 0);
        target.setAttribute("gen_ai.usage.total_tokens", u.input_tokens + u.output_tokens);
      }
      closeChat();
      for (const s of tools.values()) finish(s);
      // The report must be written after this pass started. The start is
      // cut down to its whole second, for file systems that keep whole
      // seconds only; anything older than that second is refused.
      let report = "";
      let stale = false;
      try {
        stale = statSync(reportFile).mtimeMs < Math.floor(passStart / 1000) * 1000;
        report = readFileSync(reportFile, "utf8");
      } catch {}
      // A pass succeeds only with a start, exit 0 and a report from this run.
      let error = null;
      if (startError) error = startError;
      else if (log.error) error = log.error;
      else if (code !== 0) error = `codex exit ${code}`;
      else if (!report.trim()) error = "codex wrote no report";
      else if (stale) error = "codex report is older than this pass";
      log.end(() => resolve({ code, threadId, usage, sessionUsage: lastUsage, toolCount, report, costUsd: null, error: error || log.error }));
    }
  });
}

// Claude usage per response: input counts cache reads and writes too, like Codex.
const setClaudeUsage = (span, u) => {
  const input = u.input + u.cacheRead + u.cacheWrite;
  span.setAttribute("gen_ai.usage.input_tokens", input);
  span.setAttribute("gen_ai.usage.cache_read.input_tokens", u.cacheRead);
  span.setAttribute("gen_ai.usage.cache_creation.input_tokens", u.cacheWrite);
  span.setAttribute("gen_ai.usage.input_tokens.cached", u.cacheRead);
  span.setAttribute("gen_ai.usage.input_tokens.cache_write", u.cacheWrite);
  span.setAttribute("gen_ai.usage.output_tokens", u.output);
  span.setAttribute("gen_ai.usage.total_tokens", input + u.output);
};

// Run one Claude Code pass. Each event line is handled once as it arrives;
// the full raw stream goes to the log file only.
function claudePass({ parent, passName, args, prompt, logFile, reportFile, progress }) {
  return new Promise((resolve) => {
    const log = openEventLog(logFile, "claude");
    if (log.error) {
      resolve(failedStart(log.error));
      return;
    }
    const started = startChild(CLAUDE, args, { cwd: opt.target, stdio: ["pipe", "pipe", "pipe"] }, "claude");
    if (started.error) {
      log.abandon();
      resolve(failedStart(started.error));
      return;
    }
    const { child } = started;
    log.source = child.stdout;
    let settleIfExited = () => {};
    log.onError = () => {
      stopChild(child);
      settleIfExited();
    };
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);

    const chats = new Map(); // message id -> { span, usage, lastAt }
    const tools = new Map(); // tool_use id -> span, until its result arrives
    let open = null; // the newest chat; ended when the next response starts or the pass ends
    let idleSince = new Date();
    let sessionId = null;
    let model = null;
    let result = null;
    let toolCount = 0;
    let stderr = "";

    // A response is complete at its last assistant event, so the chat span's
    // end time is that event, not a later tool result. The spans themselves
    // end with the pass, after the usage is reconciled with the result.
    const endOpen = () => {
      open = null;
    };
    const finishChats = () => {
      for (const c of chats.values()) {
        if (c.ended) continue;
        c.ended = true;
        finish(c.span, c.lastAt);
      }
    };

    const onAssistant = (msg, now) => {
      if (!model && msg.model) model = msg.model;
      const id = msg.id ?? `msg_${chats.size}`;
      let chat = chats.get(id);
      if (!chat) {
        endOpen();
        const span = track(
          Sentry.startInactiveSpan({
            op: "gen_ai.chat",
            name: `chat ${MODEL_ON_SPAN}`,
            parentSpan: parent,
            startTime: idleSince,
            attributes: {
              "gen_ai.operation.name": "chat",
              "gen_ai.provider.name": "anthropic",
              "gen_ai.request.model": MODEL_ON_SPAN,
              "gen_ai.response.model": red(msg.model || model || MODEL),
              "gen_ai.response.id": red(id),
              "gen_ai.agent.name": passName,
              ...runAttrs(),
            },
          }),
        );
        chat = { span, usage: claudeUsage(null), lastAt: now, ended: false };
        chats.set(id, chat);
        open = chat;
        setClaudeUsage(span, chat.usage);
      }
      if (chat !== open) return; // a late event for a response that already ended
      chat.lastAt = now;
      // Each event of one response repeats the same usage; keep the latest, never add.
      if (msg.usage) {
        chat.usage = claudeUsage(msg.usage);
        setClaudeUsage(chat.span, chat.usage);
      }
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type !== "tool_use" || tools.has(block.id)) continue;
        toolCount++;
        progress.toolCount = toolCount;
        tools.set(
          block.id,
          track(
            Sentry.startInactiveSpan({
              op: "gen_ai.execute_tool",
              name: `execute_tool ${red(block.name)}`,
              parentSpan: parent,
              startTime: now,
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": red(block.name),
                "gen_ai.tool.type": "function",
                "gen_ai.provider.name": "anthropic",
                "gen_ai.agent.name": passName,
                "gen_ai.tool.call.id": red(block.id),
                "gen_ai.tool.call.arguments": safeArgs(block.input ?? {}, 2000),
                ...runAttrs(),
              },
            }),
          ),
        );
      }
    };

    const onToolResults = (content, now) => {
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type !== "tool_result") continue;
        const span = tools.get(block.tool_use_id);
        if (!span) continue;
        span.setAttribute("gen_ai.tool.call.result", safe(resultText(block.content), 2000));
        if (block.is_error === true) span.setStatus({ code: 2, message: "tool error" });
        finish(span, now);
        tools.delete(block.tool_use_id);
      }
      idleSince = now;
    };

    // The result event's usage is the CLI's own total. Each category (input,
    // cache read, cache write, output) is reconciled to it in both directions:
    // a shortfall goes on the pass's last chat span, an excess comes off the
    // chat spans from the last one back, never below zero.
    const onResult = (ev) => {
      result = ev;
      const list = [...chats.values()];
      if (list.length && ev.usage) {
        const totals = claudeUsage(ev.usage);
        for (const k of Object.keys(totals)) {
          let diff = totals[k] - list.reduce((n, c) => n + c.usage[k], 0);
          if (diff > 0) list[list.length - 1].usage[k] += diff;
          for (let i = list.length - 1; diff < 0 && i >= 0; i--) {
            const take = Math.min(list[i].usage[k], -diff);
            list[i].usage[k] -= take;
            diff += take;
          }
        }
        for (const c of list) setClaudeUsage(c.span, c.usage);
      }
      endOpen();
    };

    const rl = eventLines(child.stdout);
    rl.on("line", (line) => {
      // After a stop signal the pass records nothing more.
      if (stopping) return;
      log.write(line);
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!ev || typeof ev !== "object") return;
      const now = new Date();
      if (!sessionId && typeof ev.session_id === "string") {
        sessionId = ev.session_id;
        progress.threadId = sessionId;
        learnConversation(sessionId);
      }
      if (ev.type === "system" && ev.subtype === "init") {
        if (ev.model) model = ev.model;
      } else if (ev.type === "assistant" && ev.message) onAssistant(ev.message, now);
      else if (ev.type === "user" && ev.message) onToolResults(ev.message.content, now);
      else if (ev.type === "result") onResult(ev);
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    let settled = false;
    let startError = null;
    // A reviewer that cannot start is a failed pass like any other.
    child.on("error", (e) => {
      startError = `claude failed to start (${e.code || "error"})`;
      if (child.pid === undefined) done(null);
    });
    child.on("close", (code) => done(code));
    settleIfExited = settleFailedAfterExit(child, log, done);
    function done(code) {
      if (settled) return;
      settled = true;
      // After a stop signal the pass is over: a late 'close' writes nothing
      // to the --out folder; finishInterrupted reports the pass instead.
      if (stopping) return;
      endOpen();
      finishChats();
      for (const span of tools.values()) {
        span.setStatus({ code: 2, message: "no tool result" });
        finish(span);
      }
      tools.clear();
      const report = typeof result?.result === "string" ? result.result : "";
      let reportError = null;
      try {
        writeFileSync(reportFile, report);
      } catch (e) {
        reportError = `claude report cannot be written (${e.code || "error"})`;
      }
      if (code !== 0 && stderr) console.error(red(stderr.trim()));
      // A pass succeeds only with exit 0 and a result event whose is_error is
      // false, with its event log and report written in full.
      let error = null;
      if (startError) error = startError;
      else if (log.error) error = log.error;
      else if (reportError) error = reportError;
      else if (code !== 0) error = `claude exit ${code}`;
      else if (!result) error = "claude ended without a result event";
      else if (result.is_error === true) error = `claude result error (${result.subtype || "unknown"})`;
      else if (result.is_error !== false) error = "claude result without is_error false";
      let usage = null;
      if (result?.usage) usage = claudeUsage(result.usage);
      else {
        usage = claudeUsage(null);
        for (const c of chats.values()) for (const k of Object.keys(usage)) usage[k] += c.usage[k];
      }
      const costUsd = typeof result?.total_cost_usd === "number" ? result.total_cost_usd : null;
      log.end(() => resolve({ code, threadId: sessionId, usage, toolCount, report, costUsd, error: error || log.error }));
    }
  });
}

// Run one OpenCode pass. Each model step becomes a chat span with its own
// tokens, and each tool call a tool span with the times OpenCode recorded.
// Some OpenCode versions can exit without the last step's token count; the
// pass then still succeeds, and is marked review.usage_incomplete.
function opencodePass({ parent, passName, args, logFile, reportFile, progress }) {
  return new Promise((resolve) => {
    const log = openEventLog(logFile, "opencode");
    if (log.error) {
      resolve(failedStart(log.error));
      return;
    }
    const started = startChild(OPENCODE, args, { cwd: opt.target, env: reviewerEnv(process.env), stdio: ["ignore", "pipe", "pipe"] }, "opencode");
    if (started.error) {
      log.abandon();
      resolve(failedStart(started.error));
      return;
    }
    const { child } = started;
    log.source = child.stdout;
    let settleIfExited = () => {};
    log.onError = () => {
      stopChild(child);
      settleIfExited();
    };
    const totals = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
    let step = null; // the open model step: its span, text parts and first tool start
    let last = null; // the newest step, open or ended
    let missingTokens = false; // a step ended without its token counts
    let idleSince = new Date();
    let sessionId = null;
    let toolCount = 0;
    let eventError = null;
    let stderr = "";

    const openStep = () => {
      const span = track(
        Sentry.startInactiveSpan({
          op: "gen_ai.chat",
          name: `chat ${MODEL_ON_SPAN}`,
          parentSpan: parent,
          startTime: idleSince,
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": PROVIDER,
            "gen_ai.request.model": MODEL_ON_SPAN,
            "gen_ai.response.model": MODEL_ON_SPAN,
            "gen_ai.agent.name": passName,
            ...runAttrs(),
          },
        }),
      );
      step = { span, texts: [], firstTool: null, reason: null };
      last = step;
    };
    // The model's own time ends when its first tool starts.
    const closeStep = (at) => {
      if (!step) return;
      finish(step.span, step.firstTool && step.firstTool < at ? step.firstTool : at);
      step = null;
      idleSince = at;
    };
    const onTool = (part, at) => {
      if (!step) openStep();
      const state = part.state || {};
      const time = state.time || {};
      const from = typeof time.start === "number" ? new Date(time.start) : at;
      const to = typeof time.end === "number" ? new Date(time.end) : at;
      if (!step.firstTool || from < step.firstTool) step.firstTool = from;
      const span = track(
        Sentry.startInactiveSpan({
          op: "gen_ai.execute_tool",
          name: `execute_tool ${red(part.tool)}`,
          parentSpan: parent,
          startTime: from,
          attributes: {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": red(part.tool),
            "gen_ai.tool.type": "function",
            "gen_ai.provider.name": PROVIDER,
            "gen_ai.agent.name": passName,
            "gen_ai.tool.call.id": red(part.id),
            "gen_ai.tool.call.arguments": safeArgs(state.input ?? {}, 2000),
            "gen_ai.tool.call.result": safe(state.output ?? state.error ?? "", 2000),
            ...runAttrs(),
          },
        }),
      );
      const exit = state.metadata?.metadata?.exit;
      if (typeof exit === "number") span.setAttribute("tool.exit_code", exit);
      if (state.status === "error") span.setStatus({ code: 2, message: "tool error" });
      else if (exit) span.setStatus({ code: 2, message: `exit ${exit}` });
      finish(span, to);
      toolCount++;
      progress.toolCount = toolCount;
    };

    const rl = eventLines(child.stdout);
    rl.on("line", (line) => {
      // After a stop signal the pass records nothing more.
      if (stopping) return;
      log.write(line);
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!ev || typeof ev !== "object") return;
      const at = typeof ev.timestamp === "number" ? new Date(ev.timestamp) : new Date();
      if (!sessionId && typeof ev.sessionID === "string") {
        sessionId = ev.sessionID;
        progress.threadId = sessionId;
        learnConversation(sessionId);
      }
      const part = ev.part || {};
      if (ev.type === "step_start") {
        if (step) missingTokens = true; // the open step never reported its end
        closeStep(at);
        openStep();
      } else if (ev.type === "text") {
        if (!step) openStep();
        if (typeof part.text === "string") step.texts.push(part.text);
      } else if (ev.type === "tool_use") onTool(part, at);
      else if (ev.type === "step_finish") {
        if (!step) openStep();
        step.reason = part.reason || "unknown";
        const known = { input: Number.isFinite(part.tokens?.input), output: Number.isFinite(part.tokens?.output) };
        if (!known.input || !known.output) missingTokens = true;
        const u = opencodeUsage(part.tokens);
        for (const k of Object.keys(totals)) totals[k] += u[k];
        // A count OpenCode left out stays off the span, so it never reads as zero.
        if (known.input) {
          step.span.setAttribute("gen_ai.usage.input_tokens", u.input_tokens);
          step.span.setAttribute("gen_ai.usage.cache_read.input_tokens", u.cached_input_tokens);
        }
        if (known.output) {
          step.span.setAttribute("gen_ai.usage.output_tokens", u.output_tokens);
          step.span.setAttribute("gen_ai.usage.reasoning.output_tokens", u.reasoning_output_tokens);
        }
        if (known.input && known.output) step.span.setAttribute("gen_ai.usage.total_tokens", u.input_tokens + u.output_tokens);
        closeStep(at);
      } else if (ev.type === "error") eventError = "opencode reported an error";
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    let settled = false;
    let startError = null;
    child.on("error", (e) => {
      startError = `opencode failed to start (${e.code || "error"})`;
      if (child.pid === undefined) done(null);
    });
    child.on("close", (code) => done(code));
    settleIfExited = settleFailedAfterExit(child, log, done);
    function done(code) {
      if (settled) return;
      settled = true;
      if (stopping) return;
      const finished = Boolean(last) && last.reason !== null;
      const usageComplete = finished && !missingTokens;
      closeStep(new Date());
      if (!usageComplete) parent.setAttribute("review.usage_incomplete", true);
      // The report is the text of the last step.
      const report = last ? last.texts.join("\n") : "";
      let reportError = null;
      try {
        writeFileSync(reportFile, report);
      } catch (e) {
        reportError = `opencode report cannot be written (${e.code || "error"})`;
      }
      if (code !== 0 && stderr) console.error(red(stderr.trim()));
      let error = null;
      if (startError) error = startError;
      else if (log.error) error = log.error;
      else if (reportError) error = reportError;
      else if (code !== 0) error = `opencode exit ${code}`;
      else if (eventError) error = eventError;
      else if (!report.trim()) error = "opencode wrote no report";
      // Text beside a tool call is a progress note, not the final answer.
      else if (!finished && last.firstTool) error = "opencode stopped before its final answer";
      else if (finished && last.reason !== "stop") error = `opencode stopped early (${red(last.reason)})`;
      const usage = { ...totals, complete: usageComplete };
      log.end(() => resolve({ code, threadId: sessionId, usage, toolCount, report, costUsd: null, error: error || log.error }));
    }
  });
}

// Once a stop signal has come, the run goes no further: finishInterrupted
// ends it and exits.
const halted = () => new Promise(() => {});

// Runs one pass inside its agent span. The span ends when the callback below
// settles. If a stop signal came while the pass was still settling (its event
// log closing, say), the callback never settles, whether the pass worked or
// failed, so the span stays open and listed for finishInterrupted to end.
// From the check to the end of the span nothing waits on anything outside,
// so no signal can come in between.
async function agentSpan(passName, prompt, fn) {
  return Sentry.startSpan(
    {
      op: "gen_ai.invoke_agent",
      name: `invoke_agent ${passName}`,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.provider.name": PROVIDER,
        "gen_ai.agent.name": passName,
        "gen_ai.pipeline.name": AGENT,
        "gen_ai.request.model": MODEL_ON_SPAN,
        "gen_ai.input.messages": text("user", prompt, 8000),
        ...runAttrs(),
      },
    },
    async (span) => {
      track(span, "agent");
      try {
        const r = await fn(span).finally(() => (stopping ? halted() : undefined));
        if (conversationId) span.setAttribute("gen_ai.conversation.id", conversationId);
        span.setAttribute("gen_ai.output.messages", text("assistant", r.report, 8000));
        span.setAttribute("review.tool_calls", r.toolCount);
        if (!r.error) span.setAttribute("review.serious_findings", seriousFindings(r.report));
        if (r.costUsd !== null && r.costUsd !== undefined) span.setAttribute("review.cost_usd", r.costUsd);
        if (r.error) span.setStatus({ code: 2, message: red(r.error) });
        return r;
      } finally {
        liveSpans.delete(span);
      }
    },
  );
}

// The pass now running (its number, and the session id and tool count seen so
// far), the passes that have ended, the run span, and whether the run has
// written its own summary.json. An interrupted run reports from these.
let currentPass = null;
const passResults = {};
let runSpan = null;
let finished = false;

// Run one pass with the chosen engine. Prompts and report files are the same for both.
function runPass({ parent, passName, prompt, resumeId, usageBefore, n }) {
  const files = { logFile: join(OUT, `pass${n}.jsonl`), reportFile: join(OUT, `pass${n}.md`) };
  const progress = { n, threadId: null, toolCount: 0 };
  currentPass = progress;
  if (ENGINE === "claude") {
    return claudePass({ parent, passName, prompt, progress, args: claudeArgs({ target: TARGET_REAL, model: MODEL, resumeId, readDirs: READ_DIRS, readFiles: READ_FILES }), ...files });
  }
  if (ENGINE === "opencode") {
    return opencodePass({ parent, passName, progress, args: opencodeArgs({ model: MODEL, prompt }), ...files });
  }
  return codexPass({
    parent,
    passName,
    prompt,
    progress,
    args: codexArgs({ target: opt.target, model: MODEL, effort: opt.effort, resumeId }),
    usageBefore,
    ...files,
  });
}

const passSummary = (p, withThread) =>
  p && {
    code: p.code,
    ...(withThread ? { thread: p.threadId } : {}),
    usage: p.usage,
    tools: p.toolCount,
    serious: p.error ? null : seriousFindings(p.report),
    ...(ENGINE === "claude" ? { cost_usd: p.costUsd } : {}),
    error: p.error,
  };

// Every pass that ended, in order. Only pass 1 lists its session id.
const passSummaries = () => Object.fromEntries(Object.entries(passResults).map(([key, p]) => [key, passSummary(p, key === "pass1")]));

const writeSummary = (traceId, passes, extra = {}) =>
  writeFileSync(join(OUT, "summary.json"), JSON.stringify({ arm: opt.arm, run: opt.run, engine: ENGINE, traceId, ...(SPEC ? { spec: { ...SPEC, name: red(SPEC.name) } } : {}), ...extra, ...passes }, null, 2));

// After a stop signal, once the reviewer has exited (its pipes are not
// waited for, and are closed here): every span still open (tool and chat spans
// first, then the agent span, then review.run) ends with an error status and
// review.interrupted set to the signal's name. summary.json keeps the passes
// that ended and marks the one that was running as interrupted; no pass after
// it is listed. Then the lock goes, waiting at most 0.5 s for a guard; if the
// event logs did not close in time, the lock stays until this process ends.
// Nothing in the --out folder is written after that. Sentry then gets the
// rest of the 8 s stop budget, at most 2 s, and none when it is not
// configured. A signal that comes after the run wrote its own summary.json
// only removes the lock and waits for the send.
const STOP_BUDGET_MS = 8000;
const INTERRUPT_FLUSH_MS = 2000;
const STOP_GUARD_WAIT_MS = 500;
const STOP_LOG_WAIT_MS = 500;
const settlesWithin = (promise, ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
async function finishInterrupted(sig, reviewer, stopStart, logsClosed) {
  reviewer?.stdout?.destroy();
  reviewer?.stderr?.destroy();
  const logsDone = await settlesWithin(logsClosed, STOP_LOG_WAIT_MS);
  if (!finished) {
    const order = { step: 0, agent: 1, run: 2 };
    const open = [...liveSpans].sort((a, b) => order[a[1]] - order[b[1]]);
    for (const [span] of open) {
      try {
        span.setAttribute("review.interrupted", sig);
        span.setStatus({ code: 2, message: "aborted" });
        finish(span);
      } catch {}
    }
    const live = currentPass && !passResults[`pass${currentPass.n}`] ? currentPass : null;
    const cut = live && {
      code: reviewer ? reviewer.exitCode : null,
      ...(live.n === 1 ? { thread: live.threadId } : {}),
      usage: null,
      tools: live.toolCount,
      serious: null,
      ...(ENGINE === "claude" ? { cost_usd: null } : {}),
      error: `interrupted by ${sig}`,
      interrupted: sig,
    };
    const passes = passSummaries();
    if (live) passes[`pass${live.n}`] = cut;
    let traceId = null;
    try {
      traceId = runSpan ? runSpan.spanContext().traceId : null;
    } catch {}
    try {
      writeSummary(traceId, passes, { interrupted: sig });
    } catch (e) {
      console.error(`summary.json cannot be written (${e.code || "error"})`);
    }
    console.error(`stopped by ${sig} ${opt.arm} ${opt.run} trace ${traceId}`);
  }
  if (logsDone) {
    try {
      lock.release({ waitMs: STOP_GUARD_WAIT_MS });
    } catch {}
  } else {
    keepLock = true;
    console.error("the event log did not close in time; review.lock stays until this run has ended");
  }
  if (!Sentry.getClient()?.getDsn()) return;
  const flushMs = Math.min(INTERRUPT_FLUSH_MS, STOP_BUDGET_MS - (performance.now() - stopStart));
  if (flushMs <= 0) return;
  let timer;
  await Promise.race([Sentry.flush(flushMs).catch(() => {}), new Promise((r) => (timer = setTimeout(r, flushMs)))]);
  clearTimeout(timer);
}

const briefText = readFileSync(opt.brief, "utf8");

const result = await Sentry.startSpan(
  { op: "review.run", name: `review ${ARM} ${RUN}`, attributes: runAttrs() },
  async (root) => {
    runSpan = root;
    track(root, "run");
    const p1 = await agentSpan("reviewer", briefText, (span) => {
      span.setAttribute("review.pass", 1);
      return runPass({ parent: span, passName: "reviewer", prompt: briefText, n: 1 });
    });
    passResults.pass1 = p1;
    if (stopping) return halted();
    const out = {};
    // A failed pass 1 never starts pass 2, whatever its text says.
    const serious = p1.error ? 0 : seriousFindings(p1.report);
    root.setAttribute("review.pass1_serious", serious);
    // Each later pass resumes the session and repeats the search over the newest report.
    let prev = p1;
    let resumeId = p1.threadId;
    for (let n = 2; n <= PASSES; n++) {
      const found = prev.error ? 0 : seriousFindings(prev.report);
      resumeId = prev.threadId || resumeId;
      const usageBefore = prev.sessionUsage ?? null;
      if (found === 0 || !resumeId) break;
      prev = await agentSpan("sibling_search", SIBLING_PROMPT, async (span) => {
        span.setAttribute("review.pass", n);
        span.setAttribute("sibling.findings_in", found);
        const r = await runPass({ parent: span, passName: "sibling_search", prompt: SIBLING_PROMPT, resumeId, usageBefore, n });
        // The run keeps pass 1's conversation id; a later pass's own id is kept here.
        if (r.threadId) span.setAttribute(`review.pass${n}_session_id`, red(r.threadId));
        return r;
      });
      passResults[`pass${n}`] = prev;
      if (stopping) return halted();
      root.setAttribute("sibling.sites_checked", (prev.report.match(/siblings?:/gi) || []).length);
    }
    out.failed = Object.values(passResults).some((p) => p.error);
    if (out.failed) root.setStatus({ code: 2, message: "a pass failed" });
    out.traceId = root.spanContext().traceId;
    liveSpans.delete(root);
    return out;
  },
);

if (stopping) await halted();
finished = true;
writeSummary(result.traceId, passSummaries());
await Sentry.flush(10000);
if (result.failed) {
  for (const [key, p] of Object.entries(passResults)) {
    if (p.error) console.error(`${key.replace("pass", "pass ")} failed: ${red(p.error)}`);
  }
  console.log(`failed ${opt.arm} ${opt.run} trace ${result.traceId}`);
  process.exitCode = 1;
} else {
  console.log(`done ${opt.arm} ${opt.run} trace ${result.traceId}`);
}
