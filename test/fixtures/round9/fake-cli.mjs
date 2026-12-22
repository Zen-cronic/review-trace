// Fake reviewer CLI for the round 9 tests: ../round8/fake-cli.mjs plus an
// optional "holder" that keeps the reviewer's stdout and stderr open after the
// reviewer itself has exited, so the runner sees `exit` long before `close`.
// The test copies this file into a temp folder, sets a node shebang and writes
// <this file>.json next to it:
// { kind: "codex"|"claude", record, steps: [{ fixture, exitCode }],
//   onSignal: "exit"|"ignore", graceMs, signalLog,
//   hold: { release, line, maxMs } }
// It appends { event: "start", pid, t } to the record file before it reads
// stdin, { event: "end", pid, t } after its last fixture line and
// { event: "exit", pid, t } when it exits.
// With `hold`, before anything else it starts a detached node process (its own
// session, so a signal to the reviewer's process group does not reach it) that
// shares the reviewer's stdout and stderr, and appends { event: "holder", pid }
// to the record file. The holder waits until the file `hold.release` exists (or
// `hold.maxMs` passes), then prints `hold.line` (if set) on the shared stdout
// and exits, which is when the runner's pipes finally close. Its command line
// holds the marker "sr-round9-holder" so teardown can tell it from a reused pid.
// Fixture lines:
//   {"__sleep": ms}    pause
//   anything else      printed as one line
// On SIGTERM, SIGINT or SIGHUP it appends { event: "signal", signal, t } to
// signalLog. With onSignal "exit" it waits graceMs and exits 128 + signal
// number; with "ignore" it keeps going.
// Codex: writes the last agent_message to the -o file.
import fs from "node:fs";
import { spawn } from "node:child_process";

const cfg = JSON.parse(fs.readFileSync(process.argv[1] + ".json", "utf8"));
const argv = process.argv.slice(2);
const SIGNO = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

for (const sig of Object.keys(SIGNO)) {
  process.on(sig, () => {
    if (cfg.signalLog) fs.appendFileSync(cfg.signalLog, JSON.stringify({ pid: process.pid, event: "signal", signal: sig, t: Date.now() }) + "\n");
    if (cfg.onSignal === "ignore") return;
    setTimeout(() => process.exit(128 + SIGNO[sig]), cfg.graceMs ?? 0);
  });
}

const HOLDER = `
const fs = require("node:fs");
const [release, line, maxMs] = process.argv.slice(2);
process.stdout.on("error", () => process.exit(0));
const t0 = Date.now();
const iv = setInterval(() => {
  if (!fs.existsSync(release) && Date.now() - t0 < Number(maxMs)) return;
  clearInterval(iv);
  if (line) process.stdout.write(line + "\\n", () => process.exit(0));
  else process.exit(0);
}, 5);
`;

if (cfg.hold) {
  const h = spawn(process.execPath, ["-e", HOLDER, cfg.hold.release, cfg.hold.line ?? "", String(cfg.hold.maxMs ?? 30000), "sr-round9-holder"], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  h.unref();
  fs.appendFileSync(cfg.record, JSON.stringify({ event: "holder", pid: h.pid, t: Date.now() }) + "\n");
}

const record = (event) => fs.appendFileSync(cfg.record, JSON.stringify({ event, pid: process.pid, t: Date.now(), argv }) + "\n");
record("start");
process.on("exit", () => {
  try {
    fs.appendFileSync(cfg.record, JSON.stringify({ event: "exit", pid: process.pid, t: Date.now() }) + "\n");
  } catch {}
});
const starts = fs.readFileSync(cfg.record, "utf8").split("\n").filter((l) => l.includes('"event":"start"')).length;
const step = cfg.steps[Math.min(starts - 1, cfg.steps.length - 1)];

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners();
      process.stdin.destroy();
      resolve(data);
    };
    const timer = setTimeout(done, 1500);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}
await readStdin();

const write = (text) => new Promise((r) => process.stdout.write(text, r));

let report = null;
const lines = fs.readFileSync(step.fixture, "utf8").split("\n").filter((l) => l.trim());
for (const line of lines) {
  const ev = JSON.parse(line);
  if (ev.__sleep) {
    await new Promise((r) => setTimeout(r, ev.__sleep));
    continue;
  }
  if (ev.type === "item.completed" && ev.item?.type === "agent_message") report = ev.item.text;
  await write(line + "\n");
}
record("end");
if (cfg.kind === "codex") {
  const i = argv.indexOf("-o");
  if (i >= 0 && report !== null) fs.writeFileSync(argv[i + 1], report);
}
process.exitCode = step.exitCode ?? 0;
