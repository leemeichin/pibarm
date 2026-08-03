import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";

export class HostToken {
  private constructor(
    readonly path: string,
    readonly value: string,
  ) {}

  static async loadOrCreate(path: string): Promise<HostToken> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o700);
    try {
      const value = await readToken(path);
      await chmod(path, 0o600);
      return new HostToken(path, value);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    const value = randomBytes(32).toString("hex");
    try {
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(`${value}\n`, "utf8");
      } finally {
        await file.close();
      }
      await chmod(path, 0o600);
      return new HostToken(path, value);
    } catch (error) {
      if (!isExists(error)) throw error;
      const existing = await readToken(path);
      await chmod(path, 0o600);
      return new HostToken(path, existing);
    }
  }

  verify(candidate: string): boolean {
    const expected = Buffer.from(this.value);
    const actual = Buffer.from(candidate);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }
}

async function readToken(path: string): Promise<string> {
  const token = (await readFile(path, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error(`Invalid pibarm host token at ${path}`);
  return token;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST";
}
