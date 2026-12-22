// Fake reviewer CLI for the round 7 tests, extended from ../round6/fake-cli.mjs.
// Added for I4: a {"__spawn": { stdio: "stdout"|"stderr", seconds }} fixture line
// starts a detached `/bin/sleep <seconds>` that inherits this process's stdout
// (or stderr) and appends { event: "grandchild", gpid } to the record file. The
// test owns that sleep and kills it. On exit the fake appends { event: "exit", t }.
// The test copies this file into a temp folder, sets a node shebang and writes
// <this file>.json next to it:
// { kind: "codex"|"claude", record, steps: [{ fixture, exitCode }],
//   onSignal: "exit"|"ignore", graceMs, lockPath, signalLog }
// It appends { event: "start", pid, ppid, t, lock } to the record file before
// it reads stdin (lock = the text of lockPath then, or null), and
// { event: "end", pid, ppid, t, lock } after its last fixture line.
// Fixture lines:
//   {"__sleep": ms}                 pause
//   {"__raw": text}                 write text as is, with no newline added
//   {"__burst": { lines, kb }}      print `lines` events of about `kb` KiB each,
//                                   as fast as stdout takes them
//   anything else                   printed as one line
// On SIGTERM or SIGINT it appends { event: "signal", signal } to signalLog.
// With onSignal "exit" it waits graceMs and exits; with "ignore" it keeps going.
// Codex: writes the last agent_message to the -o file.
import fs from "node:fs";
import { spawn } from "node:child_process";

const cfg = JSON.parse(fs.readFileSync(process.argv[1] + ".json", "utf8"));
const argv = process.argv.slice(2);

const logSignal = (rec) => {
  if (cfg.signalLog) fs.appendFileSync(cfg.signalLog, JSON.stringify({ pid: process.pid, ...rec }) + "\n");
};
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    logSignal({ event: "signal", signal: sig });
    if (cfg.onSignal === "ignore") return;
    setTimeout(() => process.exit(sig === "SIGINT" ? 130 : 143), cfg.graceMs ?? 0);
  });
}

const lockText = () => {
  if (!cfg.lockPath) return null;
  try {
    return fs.readFileSync(cfg.lockPath, "utf8");
  } catch {
    return null;
  }
};
const record = (event) => fs.appendFileSync(cfg.record, JSON.stringify({ event, pid: process.pid, ppid: process.ppid, t: Date.now(), lock: lockText(), argv }) + "\n");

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
  if (ev.__spawn) {
    const which = ev.__spawn.stdio === "stderr" ? ["ignore", "ignore", "inherit"] : ["ignore", "inherit", "ignore"];
    const g = spawn("/bin/sleep", [String(ev.__spawn.seconds ?? 47)], { stdio: which, detached: true });
    g.unref();
    fs.appendFileSync(cfg.record, JSON.stringify({ event: "grandchild", pid: process.pid, gpid: g.pid, t: Date.now() }) + "\n");
    continue;
  }
  if (typeof ev.__raw === "string") {
    await write(ev.__raw);
    continue;
  }
  if (ev.__burst) {
    const pad = "x".repeat(ev.__burst.kb * 1024);
    for (let i = 0; i < ev.__burst.lines; i += 1) {
      // No await: queue as much as stdout will take, like a chatty CLI.
      process.stdout.write(JSON.stringify({ type: "debug_note", n: i, note: pad }) + "\n");
    }
    await write("");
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
