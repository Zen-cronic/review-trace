// Sibling-search code reviewer, traced in Sentry.
// Pass 1 is a plain review by Codex. In the sibling arm, pass 2 resumes the same
// Codex session and searches for other places with the same weakness as each P0/P1.
// Each pass is a gen_ai.invoke_agent span; Codex tool runs become execute_tool spans
// and the model time between them becomes chat spans.
import * as Sentry from "@sentry/node";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({
  options: {
    arm: { type: "string" }, // plain | oneprompt | sibling; only sibling runs pass 2
    run: { type: "string" },
    target: { type: "string" }, // checkout to review (cwd for Codex)
    brief: { type: "string" }, // pass-1 prompt file
    out: { type: "string" }, // folder for reports and event logs
    model: { type: "string", default: "gpt-6.3-astra" },
    effort: { type: "string", default: "high" },
  },
});
for (const k of ["arm", "run", "target", "brief", "out"]) {
  if (!opt[k]) throw new Error(`missing --${k}`);
}

const CODEX = process.env.CODEX_BIN || "codex";
const MODEL = opt.model;
const AGENT = "sibling-review";

const SIBLING_PROMPT = `Now search for siblings. For each P0 or P1 finding in your report: name the weakness in general terms, then search the whole change and the code it touches for every other place with the same weakness, or with the same harm by another route. Check each one, and report each real one as its own finding with its own line. Then print your complete final report again in the same output format, keeping your earlier findings, with a "siblings" line added to each P0 and P1 finding that lists the places you checked and what you found.`;

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampleRate: 1.0,
  environment: process.env.SENTRY_ENVIRONMENT || "development",
  release: "sibling-review@0.1.0",
  debug: Boolean(process.env.SENTRY_DEBUG),
});

mkdirSync(opt.out, { recursive: true });

const text = (role, content) => JSON.stringify([{ role, parts: [{ type: "text", content }] }]);
const clip = (s, n = 4000) => (s && s.length > n ? s.slice(0, n) + `\n[clipped ${s.length - n} chars]` : s || "");

// Count P0/P1 findings in a report in the reviewer's output format.
export function seriousFindings(report) {
  const m = report.match(/severity:\s*(P0|P1)\b/g);
  return m ? m.length : 0;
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
      chat = Sentry.startInactiveSpan({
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
        },
      });
    };
    const closeChat = () => {
      if (!chat) return;
      chat.end();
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
      if (ev.type === "thread.started") threadId = ev.thread_id;
      const item = ev.item;
      if (item?.type === "command_execution") {
        if (ev.type === "item.started") {
          closeChat();
          const span = Sentry.startInactiveSpan({
            op: "gen_ai.execute_tool",
            name: "execute_tool shell",
            parentSpan: parent,
            attributes: {
              "gen_ai.operation.name": "execute_tool",
              "gen_ai.tool.name": "shell",
              "gen_ai.tool.type": "function",
              "gen_ai.agent.name": passName,
              "gen_ai.tool.call.arguments": JSON.stringify({ command: item.command }),
            },
          });
          tools.set(item.id, span);
        } else if (ev.type === "item.completed") {
          const span = tools.get(item.id);
          if (span) {
            span.setAttribute("gen_ai.tool.call.result", clip(item.aggregated_output, 2000));
            span.setAttribute("tool.exit_code", item.exit_code ?? -1);
            if (item.exit_code) span.setStatus({ code: 2, message: `exit ${item.exit_code}` });
            span.end();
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
      for (const s of tools.values()) s.end();
      writeFileSync(logFile, log.join("\n") + "\n");
      let report = "";
      try {
        report = readFileSync(reportFile, "utf8");
      } catch {}
      resolve({ code, threadId, usage: lastUsage, toolCount, report });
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
        "review.arm": opt.arm,
        "review.run": opt.run,
      },
    },
    async (span) => {
      const r = await fn(span);
      if (r.threadId) span.setAttribute("gen_ai.conversation.id", r.threadId);
      span.setAttribute("gen_ai.output.messages", text("assistant", clip(r.report, 8000)));
      span.setAttribute("review.tool_calls", r.toolCount);
      span.setAttribute("review.serious_findings", seriousFindings(r.report));
      if (r.code !== 0) span.setStatus({ code: 2, message: `codex exit ${r.code}` });
      return r;
    },
  );
}

const briefText = readFileSync(opt.brief, "utf8");
const common = ["-m", MODEL, "-c", `model_reasoning_effort="${opt.effort}"`];

const result = await Sentry.startSpan(
  { op: "review.run", name: `review ${opt.arm} ${opt.run}`, attributes: { "review.arm": opt.arm, "review.run": opt.run } },
  async (root) => {
    const p1 = await agentSpan("reviewer", briefText, (span) =>
      codexPass({
        parent: span,
        passName: "reviewer",
        args: ["exec", "-s", "read-only", "-C", opt.target, ...common],
        prompt: briefText,
        logFile: join(opt.out, "pass1.jsonl"),
        reportFile: join(opt.out, "pass1.md"),
      }),
    );
    const out = { pass1: p1 };
    const serious = seriousFindings(p1.report);
    root.setAttribute("review.pass1_serious", serious);
    if (opt.arm === "sibling" && serious > 0 && p1.threadId) {
      const p2 = await agentSpan("sibling_search", SIBLING_PROMPT, (span) => {
        span.setAttribute("sibling.findings_in", serious);
        return codexPass({
          parent: span,
          passName: "sibling_search",
          args: ["exec", "resume", p1.threadId, ...common, "-c", 'sandbox_mode="read-only"'],
          prompt: SIBLING_PROMPT,
          logFile: join(opt.out, "pass2.jsonl"),
          reportFile: join(opt.out, "pass2.md"),
        });
      });
      out.pass2 = p2;
      root.setAttribute("sibling.sites_checked", (p2.report.match(/siblings?:/gi) || []).length);
    }
    out.traceId = root.spanContext().traceId;
    return out;
  },
);

writeFileSync(
  join(opt.out, "summary.json"),
  JSON.stringify(
    {
      arm: opt.arm,
      run: opt.run,
      traceId: result.traceId,
      pass1: { code: result.pass1.code, thread: result.pass1.threadId, usage: result.pass1.usage, tools: result.pass1.toolCount, serious: seriousFindings(result.pass1.report) },
      pass2: result.pass2 && { code: result.pass2.code, usage: result.pass2.usage, tools: result.pass2.toolCount, serious: seriousFindings(result.pass2.report) },
    },
    null,
    2,
  ),
);
await Sentry.flush(10000);
console.log(`done ${opt.arm} ${opt.run} trace ${result.traceId}`);
