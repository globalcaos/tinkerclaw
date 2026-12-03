/**
 * Where profiles are written. The folder sits in the shared temp directory and its name is public,
 * so another user of the machine could have made it first, or put a link there. A profile names
 * files and functions of the gateway: it is written only into a real folder that belongs to the
 * gateway's user, closed to everyone else, and never over an existing file.
 */
import fs from "node:fs/promises";
import path from "node:path";

export class UnsafeDumpDirError extends Error {
  constructor(dir: string, why: string) {
    super(`refusing to write a profile into ${dir}: ${why}. Remove it or rename it and try again`);
    this.name = "UnsafeDumpDirError";
  }
}

/** Creates the folder, or checks the one that is there. Throws when it is not safely ours. */
export async function prepareDumpDir(
  dir: string,
  uid: number | undefined = process.getuid?.(),
): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  if (!st.isDirectory()) {
    throw new UnsafeDumpDirError(dir, "it is not a folder");
  }
  if (uid === undefined) {
    return; // Windows: no owner or mode bits to check
  }
  if (st.uid !== uid) {
    throw new UnsafeDumpDirError(dir, "it belongs to another user");
  }
  if ((st.mode & 0o077) !== 0) {
    await fs.chmod(dir, 0o700);
  }
}

/** Writes one profile, readable by the gateway's user only. Fails if the name is taken. */
export async function writeDump(dir: string, name: string, data: string): Promise<string> {
  await prepareDumpDir(dir);
  const file = path.join(dir, name);
  await fs.writeFile(file, data, { mode: 0o600, flag: "wx" });
  return file;
}
