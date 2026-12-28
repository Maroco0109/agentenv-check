import { dlopen } from "bun:ffi";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { StorageError } from "../storage/files";

export function underProjectLock<T>(dir: string, perform: () => T): T {
  if (process.platform !== "darwin") throw new StorageError("INVALID", "LIFECYCLE_HOST_UNSUPPORTED");
  const path = join(dir, "lifecycle.lock");
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid?.()
        || (opened.mode & 0o777) !== 0o600) throw new StorageError("CONFLICT", "UNSAFE_PROJECT_LOCK");
    const library = dlopen("/usr/lib/libSystem.B.dylib", { flock: { args: ["i32", "i32"], returns: "i32" } });
    try {
      const exclusive = 2;
      const nonBlocking = 4;
      if (library.symbols.flock(fd, exclusive | nonBlocking) !== 0) {
        throw new StorageError("CONFLICT", "PROJECT_LOCK_UNAVAILABLE");
      }
      const current = lstatSync(path);
      if (current.ino !== opened.ino || current.dev !== opened.dev) {
        throw new StorageError("CONFLICT", "PROJECT_LOCK_REPLACED");
      }
      return perform();
    } finally { library.close(); }
  } finally { closeSync(fd); }
}
