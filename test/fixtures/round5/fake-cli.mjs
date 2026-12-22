// Fake reviewer CLI for the round 5 tests, extended from ../runner/fake-cli.mjs.
// The test copies this file into a temp folder, sets a node shebang and writes
// <this file>.json next to it:
// { kind: "codex"|"claude", record, steps: [{ fixture, exitCode, reportAgeMs, reportFloorSecond }],
//   onSignal: "exit"|"ignore", graceMs, lockPath, signalLog }
// It appends { event: "start", pid, argv, cwd } to the record file before it
// reads stdin, so a test can see the pid at once. Fixture lines:
//   {"__sleep": ms}   pause
//   {"__raw": text}   write text as is, with no newline added
//   anything else     printed as one line
// On SIGTERM or SIGINT it appends { event: "signal", signal, lockExists } to
// signalLog. With onSignal "exit" it waits graceMs, appends
// { event: "exiting", lockExists } and exits; with "ignore" it keeps going.
// Codex: writes the last agent_message to the -o file, then optionally sets its
// mtime to now - reportAgeMs, or to now truncated to whole seconds.
import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync(process.argv[1] + ".json", "utf8"));
const argv = process.argv.slice(2);

const logSignal = (rec) => {
  if (cfg.signalLog) fs.appendFileSync(cfg.signalLog, JSON.stringify({ pid: process.pid, ...rec }) + "\n");
};
const lockExists = () => (cfg.lockPath ? fs.existsSync(cfg.lockPath) : null);
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    logSignal({ event: "signal", signal: sig, lockExists: lockExists() });
    if (cfg.onSignal === "ignore") return;
    setTimeout(() => {
      logSignal({ event: "exiting", lockExists: lockExists() });
      process.exit(sig === "SIGINT" ? 130 : 143);
    }, cfg.graceMs ?? 0);
  });
}

fs.appendFileSync(cfg.record, JSON.stringify({ event: "start", pid: process.pid, argv, cwd: process.cwd() }) + "\n");
const calls = fs.readFileSync(cfg.record, "utf8").trim().split("\n").length;
const step = cfg.steps[Math.min(calls - 1, cfg.steps.length - 1)];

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

let report = null;
const lines = fs.readFileSync(step.fixture, "utf8").split("\n").filter((l) => l.trim());
for (const line of lines) {
  const ev = JSON.parse(line);
  if (ev.__sleep) {
    await new Promise((r) => setTimeout(r, ev.__sleep));
    continue;
  }
  if (typeof ev.__raw === "string") {
    await new Promise((r) => process.stdout.write(ev.__raw, r));
    continue;
  }
  if (ev.type === "item.completed" && ev.item?.type === "agent_message") report = ev.item.text;
  await new Promise((r) => process.stdout.write(line + "\n", r));
}
if (cfg.kind === "codex") {
  const i = argv.indexOf("-o");
  if (i >= 0 && report !== null) {
    const file = argv[i + 1];
    fs.writeFileSync(file, report);
    const now = Date.now();
    if (typeof step.reportAgeMs === "number") {
      const t = (now - step.reportAgeMs) / 1000;
      fs.utimesSync(file, t, t);
    } else if (step.reportFloorSecond) {
      const t = Math.floor(now / 1000);
      fs.utimesSync(file, t, t);
    }
  }
}
process.exitCode = step.exitCode ?? 0;
