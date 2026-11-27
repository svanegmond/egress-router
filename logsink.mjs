import { closeSync, openSync, writeSync } from "node:fs";

function complain(message, err) {
  const reason = err instanceof Error ? err.message : String(err);
  try {
    process.stderr.write(`egress log sink: ${message}: ${reason}\n`);
  } catch {}
}

export function openLogSink(path) {
  let fd = null;
  let failed = false;

  function open() {
    try {
      fd = openSync(path, "a", 0o640);
      failed = false;
    } catch (err) {
      fd = null;
      if (!failed) complain(`cannot open ${path}`, err);
      failed = true;
    }
  }

  function shut() {
    if (fd === null) return;
    try {
      closeSync(fd);
    } catch {}
    fd = null;
  }

  open();

  return {
    /** True when the line reached the file; false when the caller should log it somewhere else. */
    write(line) {
      if (fd === null) return false;
      try {
        writeSync(fd, `${line}\n`);
        return true;
      } catch (err) {
        if (!failed) complain(`cannot write ${path}`, err);
        failed = true;
        return false;
      }
    },
    reopen() {
      shut();
      open();
    },
    close: shut,
  };
}
