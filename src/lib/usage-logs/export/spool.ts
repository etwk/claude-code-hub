import { type FileHandle, mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function openExportSpool(): Promise<FileHandle> {
  // Scratch data is never addressable by another request or worker. Unlink
  // before writing, so even process death releases the data.
  const dir = await mkdtemp(join(tmpdir(), "usage-logs-"));
  const path = join(dir, "export");
  let file: FileHandle | undefined;
  try {
    file = await open(path, "wx+", 0o600);
    await unlink(path);
    await rmdir(dir);
    return file;
  } catch (error) {
    await file?.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
    await rmdir(dir).catch(() => undefined);
    throw error;
  }
}

export async function writeSpool(file: FileHandle, data: Uint8Array): Promise<void> {
  for (let offset = 0; offset < data.length; ) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset);
    if (!bytesWritten) throw new Error("Could not write export spool");
    offset += bytesWritten;
  }
}
