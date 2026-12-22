// The raw event log of one pass, over any Writable stream.
// write(line) takes one event line without its newline and writes it with
// exactly one "\n". end() ends the stream and settles only once the stream has
// closed: it resolves when nothing failed and rejects if any write, the final
// flush or the close failed. It waits for 'close' rather than the end
// callback, so the result is the same whatever order the stream reports an
// error and its end in.
export function createEventLog(stream) {
  let error = null;
  const fail = (e) => {
    if (!error) error = e instanceof Error ? e : new Error("event log write failed");
  };
  stream.on("error", fail);
  const closed = new Promise((resolve) => {
    if (stream.closed) resolve();
    else stream.once("close", resolve);
  });
  let ending = null;
  return {
    get error() {
      return error;
    },
    // Returns false when the caller should wait for 'drain' before writing more.
    write(line) {
      if (error || ending || stream.destroyed) return true;
      return stream.write(`${line}\n`, (e) => {
        if (e) fail(e);
      });
    },
    end() {
      if (!ending) {
        if (!stream.destroyed && !stream.writableEnded) {
          stream.end((e) => {
            if (e) fail(e);
          });
        }
        ending = closed.then(() => {
          if (error) throw error;
        });
      }
      return ending;
    },
  };
}
