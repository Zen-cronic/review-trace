// One run at a time per output folder.
//
// review.lock is created with an exclusive create and holds the pid of the
// run that made it. Creating a lock never needs anything else: of two runs
// that create it, only the first succeeds. Removing a lock (a stale one, or
// a run's own on release) happens only while holding a short guard,
// review.lock.guard, itself made with an exclusive create. Under the guard
// the lock is checked again before it goes, and since every removal needs
// the guard, nobody can remove or replace the lock between that check and
// the removal.
//
// A lock counts as held when it names a running pid, or when it cannot be
// read as a short pid: empty, not a number, larger than 64 bytes, or not a
// regular file at all (a symlink, a named pipe or a folder is never opened
// for reading). Only a lock whose pid is not running is stale.
//
// A guard older than 30 s whose pid is not running is left over from a run
// killed while it held the guard, and may be cleared. A run that cannot get
// the guard within waitMs treats the lock as held.
//
// Everything is synchronous, and every file system call goes through
// opts.fs, so the exit handler can release the lock and tests can step
// through the calls one by one.
import nodeFs from "node:fs";
import { join } from "node:path";

const MAX_LOCK_BYTES = 64;
const GUARD_STALE_MS = 30000;
const POLL_MS = 5;

const sleepSync = (ms) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const pidRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
};

const sameFile = (a, b) => Boolean(a && b) && a.dev === b.dev && a.ino === b.ino;

// Creates `file` with an exclusive create and writes `text` into it. Returns
// its dev and inode, or null when it already exists. A file that was made
// but could not be filled is removed again, since it would look held forever.
function createExclusive(fs, file, text) {
  let fd;
  try {
    fd = fs.openSync(file, "wx");
  } catch (e) {
    if (e.code === "EEXIST") return null;
    throw e;
  }
  try {
    fs.writeFileSync(fd, text);
    return fs.fstatSync(fd);
  } catch (e) {
    try {
      fs.closeSync(fd);
      fd = null;
      fs.unlinkSync(file);
    } catch {}
    throw e;
  } finally {
    if (fd !== null && fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// Reads a short file that must be a regular file of at most 64 bytes.
// Returns { id, text } or null when it is missing, not a regular file, too
// large, or changes between the look and the read. The file is opened
// without following a symlink and without blocking, and checked again by
// its open handle, so a named pipe swapped in meanwhile is never read.
function readSmall(fs, file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > MAX_LOCK_BYTES) return { id: st, text: null };
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return { id: st, text: null };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_LOCK_BYTES || !sameFile(fst, st)) return { id: st, text: null };
    const buf = Buffer.alloc(MAX_LOCK_BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > MAX_LOCK_BYTES) return { id: st, text: null };
    return { id: fst, text: buf.subarray(0, n).toString("utf8") };
  } catch {
    return { id: st, text: null };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

const pidOf = (text) => {
  const m = /^\s*(\d+)\s*$/.exec(text ?? "");
  const pid = m ? Number(m[1]) : 0;
  return pid > 0 && Number.isSafeInteger(pid) ? pid : 0;
};

// What the lock file looks like now: "free" (missing), "held", or "stale"
// (a regular short file naming a pid that is not running).
function lockState(fs, lock, ownPid) {
  const seen = readSmall(fs, lock);
  if (!seen) return { state: "free" };
  const pid = pidOf(seen.text);
  if (!pid || pid === ownPid || pidRunning(pid)) return { state: "held" };
  return { state: "stale", pid, id: seen.id };
}

// Takes the guard, waiting up to waitMs for another run's guard to go.
// Returns a function that removes it, or null when it stayed busy.
function takeGuard(fs, guard, pid, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const id = createExclusive(fs, guard, `${pid}\n`);
    if (id) {
      return () => {
        try {
          const now = fs.lstatSync(guard);
          if (sameFile(now, id)) fs.unlinkSync(guard);
        } catch {}
      };
    }
    if (clearStaleGuard(fs, guard)) continue;
    if (Date.now() >= deadline) return null;
    sleepSync(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
  }
}

// Clears a guard left by a run that died while holding it: older than 30 s
// and naming no running pid. The guard is moved aside first and checked to be
// the same file, so a fresh guard another run made meanwhile is put back.
function clearStaleGuard(fs, guard) {
  let st;
  try {
    st = fs.lstatSync(guard);
  } catch {
    return true; // gone already: try to take it again
  }
  if (Date.now() - st.mtimeMs < GUARD_STALE_MS) return false;
  const seen = readSmall(fs, guard);
  const pid = pidOf(seen?.text);
  if (pid && pidRunning(pid)) return false;
  const aside = `${guard}.stale-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(guard, aside);
  } catch {
    return false;
  }
  let moved = null;
  try {
    moved = fs.lstatSync(aside);
  } catch {}
  if (!sameFile(moved, st)) {
    try {
      fs.linkSync(aside, guard);
    } catch {}
  }
  try {
    fs.unlinkSync(aside);
  } catch {}
  return sameFile(moved, st);
}

// acquireLock(dir, { fs, pid, waitMs, onStale }) -> { release() } | null
// null means another run holds the lock. Errors other than "it exists" (a
// folder that cannot be written, say) are thrown.
export function acquireLock(dir, opts = {}) {
  const fs = opts.fs ?? nodeFs;
  const pid = opts.pid ?? process.pid;
  const waitMs = opts.waitMs ?? 2000;
  const lock = join(dir, "review.lock");
  const guard = join(dir, "review.lock.guard");
  const text = `${pid}\n`;

  let id = createExclusive(fs, lock, text);
  if (!id) {
    const first = lockState(fs, lock, pid);
    if (first.state === "held") return null;
    if (first.state === "stale") {
      const dropGuard = takeGuard(fs, guard, pid, waitMs);
      if (!dropGuard) return null;
      try {
        // Checked again under the guard: only a lock that is still stale goes.
        const now = lockState(fs, lock, pid);
        if (now.state === "held") return null;
        if (now.state === "stale") {
          fs.unlinkSync(lock);
          opts.onStale?.(now.pid);
        }
        id = createExclusive(fs, lock, text);
      } finally {
        dropGuard();
      }
    } else {
      id = createExclusive(fs, lock, text);
    }
    if (!id) return null;
  }

  let released = false;
  return {
    // Removes the lock only if it is still the file this call created and
    // still holds this call's pid, checked under the guard.
    release() {
      if (released) return;
      released = true;
      const dropGuard = takeGuard(fs, guard, pid, waitMs);
      if (!dropGuard) return;
      try {
        const now = readSmall(fs, lock);
        if (now && now.text === text && sameFile(now.id, id)) fs.unlinkSync(lock);
      } catch {
      } finally {
        dropGuard();
      }
    },
  };
}
