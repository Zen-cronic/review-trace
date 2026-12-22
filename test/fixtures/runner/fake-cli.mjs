// Fake reviewer CLI for runner tests. The test copies this file into a temp
// folder, sets a node shebang and writes <this file>.json next to it:
// { kind: "codex"|"claude", record: <path>, steps: [{ fixture, exitCode }] }.
// Each call appends { argv, stdin, cwd } to the record file, then prints the
// fixture for that call (the n-th call uses steps[n], or the last step).
// A fixture line {"__sleep": ms} pauses instead of printing.
import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync(process.argv[1] + ".json", "utf8"));
const argv = process.argv.slice(2);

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

const stdin = await readStdin();
fs.appendFileSync(cfg.record, JSON.stringify({ argv, stdin, cwd: process.cwd() }) + "\n");
const calls = fs.readFileSync(cfg.record, "utf8").trim().split("\n").length;
const step = cfg.steps[Math.min(calls - 1, cfg.steps.length - 1)];

let report = null;
const lines = fs.readFileSync(step.fixture, "utf8").split("\n").filter((l) => l.trim());
for (const line of lines) {
  const ev = JSON.parse(line);
  if (ev.__sleep) {
    await new Promise((r) => setTimeout(r, ev.__sleep));
    continue;
  }
  if (ev.type === "item.completed" && ev.item?.type === "agent_message") report = ev.item.text;
  await new Promise((r) => process.stdout.write(line + "\n", r));
}
if (cfg.kind === "codex") {
  const i = argv.indexOf("-o");
  if (i >= 0 && report !== null) fs.writeFileSync(argv[i + 1], report);
}
process.exitCode = step.exitCode ?? 0;
