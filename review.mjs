// Sibling-search code reviewer, traced in Sentry.
// Pass 1 is a plain review by Codex or Claude Code. In the sibling arm, pass 2
// resumes the same session and searches for other places with the same
// weakness as each P0/P1.
// Each pass is a gen_ai.invoke_agent span; tool runs become execute_tool spans
// and model responses become chat spans. Text goes through redact() before it
// is put on a span.
import * as Sentry from "@sentry/node";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { homedir, userInfo } from "node:os";
import { parseArgs } from "node:util";
import { codexArgs, claudeArgs, parseClaude, redact, seriousFindings, spanAttributes } from "./lib/engine.mjs";

const { values: opt } = parseArgs({
  options: {
    engine: { type: "string", default: "codex" }, // codex | claude
    arm: { type: "string" }, // plain | oneprompt | sibling; only sibling runs pass 2
    run: { type: "string" },
    target: { type: "string" }, // checkout to review (cwd for the reviewer)
    brief: { type: "string" }, // pass-1 prompt file
    out: { type: "string" }, // folder for reports and event logs
    model: { type: "string" }, // default depends on the engine
    effort: { type: "string", default: "high" }, // Codex only
  },
});
for (const k of ["arm", "run", "target", "brief", "out"]) {
  if (!opt[k]) throw new Error(`missing --${k}`);
}
const DEFAULT_MODEL = { codex: "gpt-6.3-astra", claude: "claude-opus-5-5" };
if (!Object.hasOwn(DEFAULT_MODEL, opt.engine)) throw new Error(`--engine must be codex or claude, got ${opt.engine}`);

const ENGINE = opt.engine;
const CODEX = process.env.CODEX_BIN || "codex";
const CLAUDE = process.env.CLAUDE_BIN || "claude";
const MODEL = opt.model || DEFAULT_MODEL[ENGINE];
const AGENT = "sibling-review";

const SIBLING_PROMPT = `Now search for siblings. For each P0 or P1 finding in your report: name the weakness in general terms, then search the whole change and the code it touches for every other place with the same weakness, or with the same harm by another route. Check each one, and report each real one as its own finding with its own line. Then print your complete final report again in the same output format, keeping your earlier findings, with a "siblings" line added to each P0 and P1 finding that lists the places you checked and what you found.`;

// Redaction: the home folder, the username and the private terms file, if any.
function loadPrivateTerms() {
  const file = join(homedir(), ".config", "agent-harness", "private-terms.txt");
  if (!existsSync(file)) return [];
  try {
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  } catch {
    return [];
  }
}
let osUser = "";
try {
  osUser = userInfo().username;
} catch {}
const PRIVACY = { home: homedir(), user: osUser, terms: loadPrivateTerms() };
const red = (s) => redact(typeof s === "string" ? s : String(s ?? ""), PRIVACY);

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampleRate: 1.0,
  environment: process.env.SENTRY_ENVIRONMENT || "development",
  release: "sibling-review@0.1.0",
  debug: Boolean(process.env.SENTRY_DEBUG),
});

mkdirSync(opt.out, { recursive: true });

const text = (role, content) => JSON.stringify([{ role, parts: [{ type: "text", content: red(content) }] }]);
const clip = (s, n = 4000) => (s && s.length > n ? s.slice(0, n) + `\n[clipped ${s.length - n} chars]` : s || "");

// One conversation id per run, set on every span (R5, R10). Spans still open
// when the id first arrives get it then.
let conversationId = null;
const liveSpans = new Set();
const runAttrs = () => spanAttributes({ arm: opt.arm, run: opt.run, engine: ENGINE, conversationId });
const track = (span) => {
  liveSpans.add(span);
  return span;
};
const finish = (span) => {
  liveSpans.delete(span);
  span.end();
};
function learnConversation(id) {
  if (!id || conversationId) return;
  conversationId = id;
  for (const s of liveSpans) s.setAttribute("gen_ai.conversation.id", id);
}

// Run one Codex pass and mirror its event stream into spans under parent.
function codexPass({ parent, passName, args, prompt, logFile, reportFile }) {
  return new Promise((resolve, reject) => {
    const child = spawn(CODEX, [...args, "--json", "-o", reportFile, prompt], {
      cwd: opt.target,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = [];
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
          name: `chat ${MODEL}`,
          parentSpan: parent,
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "openai",
            "gen_ai.request.model": MODEL,
            "gen_ai.response.model": MODEL,
            "gen_ai.agent.name": passName,
            "gen_ai.request.reasoning.level": opt.effort,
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
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      log.push(line);
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === "thread.started") {
        threadId = ev.thread_id;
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
                "gen_ai.agent.name": passName,
                "gen_ai.tool.call.arguments": red(JSON.stringify({ command: item.command })),
                ...runAttrs(),
              },
            }),
          );
          tools.set(item.id, span);
        } else if (ev.type === "item.completed") {
          const span = tools.get(item.id);
          if (span) {
            span.setAttribute("gen_ai.tool.call.result", red(clip(item.aggregated_output, 2000)));
            span.setAttribute("tool.exit_code", item.exit_code ?? -1);
            if (item.exit_code) span.setStatus({ code: 2, message: `exit ${item.exit_code}` });
            finish(span);
            tools.delete(item.id);
            toolCount++;
          }
          if (tools.size === 0) openChat();
        }
      }
      if (ev.type === "turn.completed") lastUsage = ev.usage;
    });
    child.stderr.on("data", () => {});
    child.on("error", reject);
    child.on("close", (code) => {
      // Codex reports tokens per turn, not per request, so they go on the last model span.
      const target = chat || lastChat;
      if (target && lastUsage) {
        const u = lastUsage;
        target.setAttribute("gen_ai.usage.input_tokens", u.input_tokens);
        target.setAttribute("gen_ai.usage.cache_read.input_tokens", u.cached_input_tokens || 0);
        target.setAttribute("gen_ai.usage.output_tokens", u.output_tokens);
        target.setAttribute("gen_ai.usage.reasoning.output_tokens", u.reasoning_output_tokens || 0);
        target.setAttribute("gen_ai.usage.total_tokens", u.input_tokens + u.output_tokens);
      }
      closeChat();
      for (const s of tools.values()) finish(s);
      writeFileSync(logFile, log.join("\n") + "\n");
      let report = "";
      try {
        report = readFileSync(reportFile, "utf8");
      } catch {}
      resolve({ code, threadId, usage: lastUsage, toolCount, report, costUsd: null, isError: false });
    });
  });
}

// A smaller copy of a Claude event line for live parsing: tool output is
// clipped and the duplicate tool_use_result field dropped. The log file keeps
// the raw line.
function compactClaudeLine(line) {
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return line;
  }
  if (ev?.type !== "user") return line;
  delete ev.tool_use_result;
  for (const b of Array.isArray(ev.message?.content) ? ev.message.content : []) {
    if (b?.type !== "tool_result") continue;
    if (typeof b.content === "string") b.content = clip(b.content, 4000);
    else if (Array.isArray(b.content)) {
      for (const c of b.content) if (c?.type === "text" && typeof c.text === "string") c.text = clip(c.text, 4000);
    }
  }
  return JSON.stringify(ev);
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

// Run one Claude Code pass and build spans live from the events so far.
function claudePass({ parent, passName, args, prompt, logFile, reportFile }) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE, args, { cwd: opt.target, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);

    const raw = [];
    const lines = [];
    const spans = new Map(); // step key -> span
    const ended = new Set();
    let chat = null;
    let idleSince = new Date();
    let stderr = "";
    let last = parseClaude([]);

    const endChat = () => {
      if (!chat) return;
      finish(chat);
      chat = null;
    };
    const sync = (r) => {
      last = r;
      learnConversation(r.conversationId);
      for (const step of r.steps) {
        const key = step.kind === "chat" ? `chat:${step.messageId}` : `tool:${step.id}`;
        let span = spans.get(key);
        if (!span && step.kind === "chat") {
          endChat();
          span = track(
            Sentry.startInactiveSpan({
              op: "gen_ai.chat",
              name: `chat ${MODEL}`,
              parentSpan: parent,
              startTime: idleSince,
              attributes: {
                "gen_ai.operation.name": "chat",
                "gen_ai.provider.name": "anthropic",
                "gen_ai.request.model": MODEL,
                "gen_ai.agent.name": passName,
                ...runAttrs(),
              },
            }),
          );
          chat = span;
          spans.set(key, span);
        } else if (!span) {
          span = track(
            Sentry.startInactiveSpan({
              op: "gen_ai.execute_tool",
              name: `execute_tool ${step.name}`,
              parentSpan: parent,
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": step.name,
                "gen_ai.tool.type": "function",
                "gen_ai.provider.name": "anthropic",
                "gen_ai.agent.name": passName,
                "gen_ai.tool.call.id": step.id,
                "gen_ai.tool.call.arguments": red(clip(JSON.stringify(step.args), 2000)),
                ...runAttrs(),
              },
            }),
          );
          spans.set(key, span);
        }
        if (step.kind === "chat" && span === chat) {
          span.setAttribute("gen_ai.response.model", step.model || r.model || MODEL);
          span.setAttribute("gen_ai.response.id", step.messageId);
          setClaudeUsage(span, step.usage);
        }
        if (step.kind === "tool" && step.result !== null && !ended.has(key)) {
          span.setAttribute("gen_ai.tool.call.result", red(clip(step.result, 2000)));
          if (step.error) span.setStatus({ code: 2, message: "tool error" });
          finish(span);
          ended.add(key);
        }
      }
    };

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      raw.push(line);
      lines.push(compactClaudeLine(line));
      sync(parseClaude(lines));
      // Tool results mean the model response is over; the next one starts now.
      if (/^\s*\{\s*"type"\s*:\s*"user"/.test(line)) {
        endChat();
        idleSince = new Date();
      }
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      endChat();
      let toolCount = 0;
      for (const [key, span] of spans) {
        if (!key.startsWith("tool:")) continue;
        toolCount++;
        if (!ended.has(key)) {
          span.setStatus({ code: 2, message: "no tool result" });
          finish(span);
          ended.add(key);
        }
      }
      writeFileSync(logFile, raw.join("\n") + "\n");
      const report = last.report ?? "";
      writeFileSync(reportFile, report);
      if (code !== 0 && stderr) console.error(red(stderr.trim()));
      resolve({
        code,
        threadId: last.conversationId,
        usage: last.usage,
        toolCount,
        report,
        costUsd: last.costUsd,
        isError: last.isError,
      });
    });
  });
}

async function agentSpan(passName, prompt, fn) {
  return Sentry.startSpan(
    {
      op: "gen_ai.invoke_agent",
      name: `invoke_agent ${passName}`,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": passName,
        "gen_ai.pipeline.name": AGENT,
        "gen_ai.request.model": MODEL,
        "gen_ai.input.messages": text("user", clip(prompt, 8000)),
        ...runAttrs(),
      },
    },
    async (span) => {
      track(span);
      try {
        const r = await fn(span);
        if (conversationId) span.setAttribute("gen_ai.conversation.id", conversationId);
        span.setAttribute("gen_ai.output.messages", text("assistant", clip(r.report, 8000)));
        span.setAttribute("review.tool_calls", r.toolCount);
        span.setAttribute("review.serious_findings", seriousFindings(r.report));
        if (r.costUsd !== null && r.costUsd !== undefined) span.setAttribute("review.cost_usd", r.costUsd);
        if (r.code !== 0) span.setStatus({ code: 2, message: `${ENGINE} exit ${r.code}` });
        else if (r.isError) span.setStatus({ code: 2, message: `${ENGINE} result error` });
        return r;
      } finally {
        liveSpans.delete(span);
      }
    },
  );
}

// Run one pass with the chosen engine. Prompts and report files are the same for both.
function runPass({ parent, passName, prompt, resumeId, n }) {
  const files = { logFile: join(opt.out, `pass${n}.jsonl`), reportFile: join(opt.out, `pass${n}.md`) };
  if (ENGINE === "claude") {
    return claudePass({ parent, passName, prompt, args: claudeArgs({ model: MODEL, resumeId }), ...files });
  }
  return codexPass({
    parent,
    passName,
    prompt,
    args: codexArgs({ target: opt.target, model: MODEL, effort: opt.effort, resumeId }),
    ...files,
  });
}

const briefText = readFileSync(opt.brief, "utf8");

const result = await Sentry.startSpan(
  { op: "review.run", name: `review ${opt.arm} ${opt.run}`, attributes: runAttrs() },
  async (root) => {
    track(root);
    const p1 = await agentSpan("reviewer", briefText, (span) =>
      runPass({ parent: span, passName: "reviewer", prompt: briefText, n: 1 }),
    );
    const out = { pass1: p1 };
    const serious = seriousFindings(p1.report);
    root.setAttribute("review.pass1_serious", serious);
    if (opt.arm === "sibling" && serious > 0 && p1.threadId) {
      const p2 = await agentSpan("sibling_search", SIBLING_PROMPT, (span) => {
        span.setAttribute("sibling.findings_in", serious);
        return runPass({ parent: span, passName: "sibling_search", prompt: SIBLING_PROMPT, resumeId: p1.threadId, n: 2 });
      });
      out.pass2 = p2;
      root.setAttribute("sibling.sites_checked", (p2.report.match(/siblings?:/gi) || []).length);
    }
    out.traceId = root.spanContext().traceId;
    liveSpans.delete(root);
    return out;
  },
);

const passSummary = (p, withThread) =>
  p && {
    code: p.code,
    ...(withThread ? { thread: p.threadId } : {}),
    usage: p.usage,
    tools: p.toolCount,
    serious: seriousFindings(p.report),
    ...(ENGINE === "claude" ? { cost_usd: p.costUsd } : {}),
  };

writeFileSync(
  join(opt.out, "summary.json"),
  JSON.stringify(
    {
      arm: opt.arm,
      run: opt.run,
      engine: ENGINE,
      traceId: result.traceId,
      pass1: passSummary(result.pass1, true),
      pass2: passSummary(result.pass2, false),
    },
    null,
    2,
  ),
);
await Sentry.flush(10000);
console.log(`done ${opt.arm} ${opt.run} trace ${result.traceId}`);
