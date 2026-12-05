/**
 * Stand-ins for what only a browser has: a folder the user picked (FileSystemDirectoryHandle) and the
 * extension's IndexedDB. They keep the two properties the update code relies on: a file changes only
 * when its stream is closed, and a missing one throws NotFoundError.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const bytesOf = (text: string) => encoder.encode(text);

function domError(name: string) {
  return new DOMException(name, name);
}

export class FakeFolder {
  readonly kind = "directory";
  /** Path -> content, for the whole tree. */
  files = new Map<string, Uint8Array>();
  /** "write path" / "remove path", in the order they reached the disk. */
  log: string[] = [];
  permission: "granted" | "prompt" | "denied" = "granted";
  /** Called before a write or a removal reaches the disk; throw here to make it fail. */
  beforeChange: (path: string) => void = () => {};

  constructor(files: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(files)) {
      this.files.set(path, bytesOf(text));
    }
  }

  /** The tree as plain text, to compare a folder before and after. */
  text(): Record<string, string> {
    return Object.fromEntries(
      [...this.files].toSorted().map(([path, bytes]) => [path, decoder.decode(bytes)]),
    );
  }

  queryPermission = async () => this.permission;
  getDirectoryHandle = this.directoryAt("").getDirectoryHandle;
  getFileHandle = this.directoryAt("").getFileHandle;
  removeEntry = this.directoryAt("").removeEntry;

  private directoryAt(prefix: string) {
    return {
      getDirectoryHandle: async (name: string, opts?: { create?: boolean }) => {
        const path = `${prefix}${name}/`;
        const exists = [...this.files.keys()].some((file) => file.startsWith(path));
        if (!exists && !opts?.create) {
          throw domError("NotFoundError");
        }
        return this.directoryAt(path);
      },
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        const path = prefix + name;
        if (!this.files.has(path)) {
          if (!opts?.create) {
            throw domError("NotFoundError");
          }
          this.files.set(path, new Uint8Array());
        }
        return this.fileAt(path);
      },
      removeEntry: async (name: string) => {
        const path = prefix + name;
        if (!this.files.has(path)) {
          throw domError("NotFoundError");
        }
        this.beforeChange(path);
        this.files.delete(path);
        this.log.push(`remove ${path}`);
      },
    };
  }

  private fileAt(path: string) {
    return {
      getFile: async () => ({
        arrayBuffer: async () => Uint8Array.from(this.files.get(path)!).buffer,
      }),
      createWritable: async () => {
        if (this.permission !== "granted") {
          throw domError("NotAllowedError");
        }
        let pending = new Uint8Array();
        return {
          write: async (bytes: Uint8Array) => {
            pending = Uint8Array.from(bytes);
          },
          close: async () => {
            this.beforeChange(path);
            this.files.set(path, pending);
            this.log.push(`write ${path}`);
          },
        };
      },
    };
  }
}

export function fakeStore(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => void values.set(key, value),
    delete: async (key: string) => void values.delete(key),
  };
}
