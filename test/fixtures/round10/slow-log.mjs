// Preloaded into the runner (node --import) by the round 10 tests, to hold the
// end of one event log open until the first stop signal has been delivered.
// Only node:fs is wrapped; nothing of the runner is imported.
// Env:
//   SR_SLOW_LOG     base name of the event log to hold, e.g. "pass1.jsonl"
//   SR_SLOW_ON      "close": hold the close of its descriptor
//                   "write": hold the write that contains SR_SLOW_TEXT
//   SR_SLOW_MARK    file that gets one JSON line { event, t } when the held call
//                   is made ("held") and when it goes through ("released")
//   SR_SLOW_AFTER   ms between the signal's delivery and the held call going on
// With no signal the held call goes on after 10 s, so nothing hangs.
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const { SR_SLOW_LOG: NAME, SR_SLOW_ON: ON, SR_SLOW_TEXT: TEXT, SR_SLOW_MARK: MARK } = process.env;
const AFTER = Number(process.env.SR_SLOW_AFTER ?? 50);
const real = { open: fs.open, openSync: fs.openSync, close: fs.close, write: fs.write, writev: fs.writev, append: fs.appendFileSync };
const fds = new Set();
const waiting = [];
let signalled = false;
let heldOnce = false;

const mark = (event) => real.append(MARK, JSON.stringify({ event, t: Date.now() }) + "\n");
const isLog = (p) => typeof p === "string" && path.basename(p) === NAME;

// An extra listener next to the runner's own: it only notes the delivery time.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    if (signalled) return;
    signalled = true;
    for (const go of waiting.splice(0)) setTimeout(go, AFTER);
  });
}

function hold(go) {
  heldOnce = true;
  mark("held");
  let gone = false;
  const once = () => {
    if (gone) return;
    gone = true;
    clearTimeout(limit);
    mark("released");
    go();
  };
  // Like a real pending close or write, this timer keeps the event loop alive.
  const limit = setTimeout(once, 10000);
  if (signalled) setTimeout(once, AFTER);
  else waiting.push(once);
}

fs.open = function (p, ...rest) {
  const cb = rest.pop();
  return real.open.call(fs, p, ...rest, (err, fd) => {
    if (!err && isLog(p)) fds.add(fd);
    cb(err, fd);
  });
};
fs.openSync = function (p, ...rest) {
  const fd = real.openSync.call(fs, p, ...rest);
  if (isLog(p)) fds.add(fd);
  return fd;
};
fs.close = function (fd, cb) {
  if (!fds.has(fd)) return real.close.call(fs, fd, cb);
  fds.delete(fd);
  if (ON !== "close" || heldOnce) return real.close.call(fs, fd, cb);
  hold(() => real.close.call(fs, fd, cb));
};

const holdsText = (data) => ON === "write" && !heldOnce && Buffer.from(data).includes(TEXT);
fs.write = function (fd, data, ...rest) {
  if (!fds.has(fd) || !holdsText(data)) return real.write.call(fs, fd, data, ...rest);
  hold(() => real.write.call(fs, fd, data, ...rest));
};
fs.writev = function (fd, list, ...rest) {
  if (!fds.has(fd) || !list.some(holdsText)) return real.writev.call(fs, fd, list, ...rest);
  hold(() => real.writev.call(fs, fd, list, ...rest));
};
syncBuiltinESMExports();
