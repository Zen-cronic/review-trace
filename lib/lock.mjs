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
// A guard is never removed or changed by anyone but the call that made it.
// One is left behind only when a run is killed outright inside the few file
// system calls of a removal; it then stays until someone removes it by hand.
// A lone guard never blocks creating the lock. When a removal needs the
// guard and another one is in place, the run waits up to waitMs for it to go,
// then treats the lock as held (acquire returns null and calls onGuardBusy)
// or, on release, leaves its own lock for the next run to recover as stale.
//
// Every retry, including one after an error while looking at the lock,
// checks the waitMs deadline and sleeps briefly first, so nothing spins. The
// deadline is checked again after each sleep, so no try starts once waitMs
// has passed, however long the sleep took. Every try after the first checks
// it too before it starts: the create right after a lock that went away while
// it was being looked at, under the guard or not, and a stale-lock removal
// before it takes the guard (the removal and its create then run as one step
// under the guard). So with waitMs 0 there is exactly one create.
//
// Everything is synchronous, and every file system call goes through
// opts.fs, so the exit handler can release the lock and tests can step
// through the calls one by one.
import nodeFs from "node:fs";
import { join } from "node:path";

const MAX_LOCK_BYTES = 64;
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
      fs.unlinkSync(file);
    } catch {}
    throw e;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

// Removes `file`. Returns false when it was already gone.
function removeFile(fs, file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

// Reads a short file that must be a regular file of at most 64 bytes.
// Returns { id, text }, null when it is missing, or { error } when it cannot
// be looked at (EIO and the like). text is null when it is not a regular
// file, too large, or changes between the look and the read. The file is opened
// without following a symlink and without blocking, and checked again by
// its open handle, so a named pipe swapped in meanwhile is never read.
function readSmall(fs, file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return e.code === "ENOENT" ? null : { error: e };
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

// What the lock file looks like now: "free" (missing), "held", "stale" (a
// regular short file naming a pid that is not running) or "unknown" (it
// could not be looked at).
function lockState(fs, lock, ownPid) {
  const seen = readSmall(fs, lock);
  if (!seen) return { state: "free" };
  if (seen.error) return { state: "unknown" };
  const pid = pidOf(seen.text);
  if (!pid || pid === ownPid || pidRunning(pid)) return { state: "held" };
  return { state: "stale", pid, id: seen.id };
}

// Takes the guard, waiting with wait() for another run's guard to go.
// Returns { drop, moveOnto }, or null when it stayed in place. drop() removes
// the guard. moveOnto(file) renames the guard onto `file` and then removes
// it there, so the guard's name goes before `file`'s name does; it returns
// false (and changes nothing) when the rename cannot be done. A guard this
// call did not create is never touched.
function takeGuard(fs, guard, pid, wait) {
  for (;;) {
    const id = createExclusive(fs, guard, `${pid}\n`);
    if (id) {
      const ours = () => sameFile(fs.lstatSync(guard), id);
      return {
        drop() {
          try {
            if (ours()) fs.unlinkSync(guard);
          } catch {}
        },
        moveOnto(file) {
          try {
            if (!ours()) return false;
            fs.renameSync(guard, file);
          } catch {
            return false;
          }
          try {
            if (sameFile(fs.lstatSync(file), id)) fs.unlinkSync(file);
          } catch {}
          return true;
        },
      };
    }
    if (!wait()) return null;
  }
}

// A wait until `deadline` on the clock `now`: each call sleeps briefly
// before the next try and returns false once the deadline has passed, checked
// both before and after the sleep, so the caller gives up instead of trying
// again.
const waiter = (now, sleep, deadline) => () => {
  const left = deadline - now();
  if (left <= 0) return false;
  sleep(Math.min(POLL_MS, left));
  return now() < deadline;
};

// acquireLock(dir, { fs, pid, waitMs, now, sleep, onStale, onGuardBusy }) -> { release({ waitMs }) } | null
// null means another run holds the lock, or a stale lock could not be
// removed because review.lock.guard stayed in place for waitMs; onGuardBusy
// (the guard's path) is called in that case. Errors other than "it exists"
// (a folder that cannot be written, say) are thrown. now() is the clock the
// waitMs deadline is kept on and sleep(ms) the only way it waits; they
// default to the real clock and a blocking sleep.
export function acquireLock(dir, opts = {}) {
  const fs = opts.fs ?? nodeFs;
  const pid = opts.pid ?? process.pid;
  const waitMs = opts.waitMs ?? 2000;
  const now = opts.now ?? (() => performance.now());
  const sleep = opts.sleep ?? sleepSync;
  const lock = join(dir, "review.lock");
  const guard = join(dir, "review.lock.guard");
  const text = `${pid}\n`;
  const deadline = now() + waitMs;
  const wait = waiter(now, sleep, deadline);
  // Every create after the first: none once the deadline has passed.
  const timeLeft = () => now() < deadline;

  let id = createExclusive(fs, lock, text);
  while (!id) {
    const first = lockState(fs, lock, pid);
    if (first.state === "held") return null;
    if (first.state === "stale") {
      // The deadline is checked before the guard is taken, and a removal
      // under the guard is always followed by its own create: a stale lock is
      // never removed by a call that then gives up without the lock. When the
      // lock turns out to be gone already, this call removed nothing, so the
      // deadline is checked again before the create.
      if (!timeLeft()) return null;
      const held = takeGuard(fs, guard, pid, wait);
      if (!held) {
        opts.onGuardBusy?.(guard);
        return null;
      }
      try {
        // Checked again under the guard: only a lock that is still stale goes.
        const again = lockState(fs, lock, pid);
        if (again.state === "held") return null;
        const removed = again.state === "stale" && removeFile(fs, lock);
        if (removed) opts.onStale?.(again.pid);
        else if (again.state !== "unknown" && !timeLeft()) return null;
        if (again.state !== "unknown") id = createExclusive(fs, lock, text);
      } finally {
        held.drop();
      }
    } else if (first.state === "free") {
      // Gone since the create: try to create it again, if time is left.
      if (!timeLeft()) return null;
      id = createExclusive(fs, lock, text);
    }
    // "unknown", or a lock someone else made meanwhile: try again shortly.
    if (!id && !wait()) return null;
  }

  let released = false;
  return {
    // Removes the lock only if it is still the file this call created and
    // still holds this call's pid, checked under the guard. The guard (which
    // holds the same pid, so the lock still reads as held) is renamed onto
    // the lock and removed there, so review.lock is the last name this run
    // removes from the folder: once it is gone, nothing of this run is left.
    // If the rename fails, only the guard is removed (next to a lock it would
    // stop later runs) and the lock is left. It is also left when the guard
    // stays busy for waitMs (or the waitMs given here). The next run removes
    // a lock left this way as stale once this process has ended.
    release(releaseOpts = {}) {
      if (released) return;
      released = true;
      const releaseWaitMs = releaseOpts.waitMs ?? waitMs;
      let held = null;
      try {
        held = takeGuard(fs, guard, pid, waiter(now, sleep, now() + releaseWaitMs));
      } catch {}
      if (!held) return;
      let moved = false;
      try {
        const seen = readSmall(fs, lock);
        if (seen && !seen.error && seen.text === text && sameFile(seen.id, id)) moved = held.moveOnto(lock);
      } catch {
      } finally {
        if (!moved) held.drop();
      }
    },
  };
}
