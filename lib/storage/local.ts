import {
  writeFile,
  mkdir,
  unlink,
  readFile,
  lstat,
  rm,
} from "fs/promises";
import path from "path";
import { InvalidStorageKeyError } from "./errors";
import type { FileStorage } from "./index";
import { validateStorageKey, validateStoragePrefix } from "./keys";
import { assertLocalUploadAllowed } from "./factory";

function isEnoent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isWithinBase(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export class LocalFileStorage implements FileStorage {
  private readonly basePath: string;

  constructor(basePath?: string) {
    this.basePath = path.resolve(
      basePath || path.join(process.cwd(), "data", "uploads")
    );
  }

  private resolveSafePath(validatedKey: string): string {
    const resolved = path.resolve(this.basePath, ...validatedKey.split("/"));
    if (!isWithinBase(this.basePath, resolved)) {
      throw new InvalidStorageKeyError("Storage key resolves outside base directory");
    }
    return resolved;
  }

  /**
   * Refuses a symlinked file or containing directory. Directories higher up
   * may be links, e.g. data/uploads mounted from another volume.
   */
  private async assertNotSymlinked(targetPath: string): Promise<void> {
    for (const candidate of [path.dirname(targetPath), targetPath]) {
      if (candidate === this.basePath) continue;
      try {
        if ((await lstat(candidate)).isSymbolicLink()) {
          throw new InvalidStorageKeyError("Refusing to follow a symbolic link");
        }
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
  }

  async upload(file: Buffer, key: string): Promise<string> {
    assertLocalUploadAllowed();

    const validatedKey = validateStorageKey(key);
    const filePath = this.resolveSafePath(validatedKey);

    await this.assertNotSymlinked(filePath);

    const dir = path.dirname(filePath);
    await mkdir(dir, { recursive: true });
    await writeFile(filePath, file);
    return validatedKey;
  }

  async download(key: string): Promise<Buffer | null> {
    const validatedKey = validateStorageKey(key);
    const filePath = this.resolveSafePath(validatedKey);

    await this.assertNotSymlinked(filePath);

    try {
      return await readFile(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
        return null;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    const validatedKey = validateStorageKey(key);
    const filePath = this.resolveSafePath(validatedKey);

    await this.assertNotSymlinked(filePath);

    try {
      await unlink(filePath);
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    const validatedPrefix = validateStoragePrefix(prefix);
    const targetDir = this.resolveSafePath(validatedPrefix);

    let stat;
    try {
      stat = await lstat(targetDir);
    } catch (error) {
      if (isEnoent(error)) {
        return;
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      throw new InvalidStorageKeyError(
        "Refusing to delete a symbolic link prefix"
      );
    }

    await rm(targetDir, { recursive: true, force: true });
  }
}
