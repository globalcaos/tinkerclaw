/**
 * One forensic dump on disk (`forensic-dumps/`), plain `.json` or packed `.json.zst`.
 *
 * FORK 2026-12-24 (bug id `forensic-dumps-fill-disk`): the archive held 54 GB in ~101,800 plain JSON files and grew
 * 16 GB on 23 Dec alone; the Pi's disk filled and stopped workers. All call traffic is kept (FOUNDATION), so dumps are
 * packed losslessly instead of capped: zstd level 3, about 6x on a spread sample of 204 files (85.9 MB -> 14.2 MB).
 *
 * Packing and unpacking run on libuv's pool (async zlib), never on the event loop: on the loaded Pi the largest dump
 * (40 MB) took 6.4 s to pack and 5.5 s to unpack in-thread. A file is written under a temporary name and renamed, so
 * a reader never sees half a packed file. Readers sniff the zstd header instead of trusting the name.
 */

import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

export const PLAIN_SUFFIX = ".json";
export const PACKED_SUFFIX = ".json.zst";
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_LEVEL = 3;

const zstdCompress = promisify(zlib.zstdCompress);
const zstdDecompress = promisify(zlib.zstdDecompress);

export function isDumpFilename(name: string): boolean {
  return name.endsWith(PLAIN_SUFFIX) || name.endsWith(PACKED_SUFFIX);
}

/** The name without `.json` / `.json.zst`. */
export function dumpBaseName(name: string): string {
  if (name.endsWith(PACKED_SUFFIX)) {
    return name.slice(0, -PACKED_SUFFIX.length);
  }
  return name.endsWith(PLAIN_SUFFIX) ? name.slice(0, -PLAIN_SUFFIX.length) : name;
}

export function isPacked(buf: Buffer): boolean {
  return buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC);
}

/** Packs `json` and writes `<dir>/<base>.json.zst` atomically. -> the path written. */
export async function writePackedDump(dir: string, base: string, json: string): Promise<string> {
  const packed = await zstdCompress(Buffer.from(json, "utf-8"), {
    params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
  });
  await fs.promises.mkdir(dir, { recursive: true });
  const final = path.join(dir, base + PACKED_SUFFIX);
  const tmp = `${final}.partial-${process.pid}`;
  try {
    await fs.promises.writeFile(tmp, packed);
    await fs.promises.rename(tmp, final);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true });
    throw err;
  }
  return final;
}

/** The JSON text of a dump file, packed or plain (decided by its header, not its name). */
export async function readDumpText(file: string): Promise<string> {
  const buf = await fs.promises.readFile(file);
  return isPacked(buf) ? (await zstdDecompress(buf)).toString("utf-8") : buf.toString("utf-8");
}

/**
 * A dump asked for by the name a listing gave. If that file is gone because it was packed (or unpacked) after the
 * listing, the other form of the same name is read.
 */
export async function readDumpByName(dir: string, filename: string): Promise<string> {
  try {
    return await readDumpText(path.join(dir, filename));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
    const other = filename.endsWith(PACKED_SUFFIX) ? PLAIN_SUFFIX : PACKED_SUFFIX;
    return await readDumpText(path.join(dir, dumpBaseName(filename) + other));
  }
}
