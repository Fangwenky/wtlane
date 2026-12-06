import {
  chmodSync,
  closeSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  watch,
  writeSync,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { createRedactingLineSplitter, redactText } from "../utils/redact.js";
import { XdgPathSecurityError } from "../utils/xdg.js";

/** Default per-file size limit: 2 MB (two files max = 4 MB total per process). */
export const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOG_FILE_MODE = 0o600;
export const DEFAULT_LOG_FOLLOW_POLL_MS = 250;

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function assertNotSymlinkSync(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        filePath,
        `Refusing to use log file "${filePath}": path is a symbolic link`,
      );
    }
    if (!st.isFile()) {
      throw new XdgPathSecurityError(
        filePath,
        `Refusing to use log file "${filePath}": path exists and is not a regular file`,
      );
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function assertNotSymlinkAndStatAsync(filePath: string): Promise<{ size: number } | null> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new XdgPathSecurityError(
        filePath,
        `Refusing to read log file "${filePath}": path is a symbolic link`,
      );
    }
    if (!st.isFile()) {
      throw new XdgPathSecurityError(
        filePath,
        `Refusing to read log file "${filePath}": path exists and is not a regular file`,
      );
    }
    return { size: st.size };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * Reads at most `maxBytes` from the tail of `filePath` using `open` + offset read
 * so reading recent lines from multi-megabyte log files stays O(window) instead of
 * loading full files into memory.
 */
async function readTailWindowText(
  filePath: string,
  maxBytes: number,
): Promise<{ text: string; fileSize: number; truncatedStart: boolean }> {
  const handle = await open(filePath, "r");
  try {
    const st = await handle.stat();
    const fileSize = st.size;
    if (fileSize === 0 || maxBytes <= 0) {
      return { text: "", fileSize, truncatedStart: false };
    }
    const readLen = Math.min(fileSize, maxBytes);
    const startOffset = fileSize - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        readLen - totalRead,
        startOffset + totalRead,
      );
      if (bytesRead <= 0) {
        break;
      }
      totalRead += bytesRead;
    }
    let slice = buf.subarray(0, totalRead);
    const truncatedStart = startOffset > 0;
    if (truncatedStart) {
      // Find the first newline directly in raw bytes to drop the leading partial line.
      // When no newline exists (single line > window), skip leading UTF-8 continuation
      // bytes (0b10xxxxxx) so decoding starts on a valid codepoint boundary without U+FFFD.
      const firstNewlineByte = slice.indexOf(0x0a);
      if (firstNewlineByte !== -1) {
        slice = slice.subarray(firstNewlineByte + 1);
      } else {
        let utf8Start = 0;
        while (utf8Start < slice.length && ((slice[utf8Start] ?? 0) & 0xc0) === 0x80) {
          utf8Start += 1;
        }
        slice = slice.subarray(utf8Start);
      }
    }
    const text = slice.toString("utf8");
    return { text, fileSize, truncatedStart };
  } finally {
    await handle.close().catch(() => {});
  }
}

function splitLinesPreservingContent(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  return rawLines;
}

export interface RotatingLogWriterOptions {
  readonly logPath: string;
  readonly maxBytes?: number;
  readonly fileMode?: number;
}

export interface RotatingLogWriter {
  readonly logPath: string;
  readonly rotatedPath: string;
  readonly maxBytes: number;
  write(chunk: string | Buffer): void;
  flush(): void;
  close(): Promise<void>;
  getCurrentSize(): number;
}

/**
 * Creates a 2-file rotating, line-level credential-redacting log writer:
 * - Active file: `<logPath>` (mode `0o600`)
 * - Backup file: `<logPath>.1` (mode `0o600`, atomically replaced on rotation)
 * - Every complete line (and remaining tail on `flush`/`close`) is scrubbed via
 *   `src/utils/redact.ts` BEFORE touching disk.
 */
export function createRotatingLogWriter(options: RotatingLogWriterOptions): RotatingLogWriter {
  const logPath = path.resolve(options.logPath);
  const rotatedPath = `${logPath}.1`;
  const maxBytes = Math.max(64, options.maxBytes ?? DEFAULT_MAX_LOG_BYTES);
  const fileMode = options.fileMode ?? DEFAULT_LOG_FILE_MODE;

  mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  assertNotSymlinkSync(logPath);
  assertNotSymlinkSync(rotatedPath);

  let fd: number | null = openSync(logPath, "a", fileMode);
  chmodSync(logPath, fileMode);
  let currentSize = statSync(logPath).size;
  let closed = false;

  const rotate = (): void => {
    if (fd !== null) {
      closeSync(fd);
      fd = null;
    }
    assertNotSymlinkSync(logPath);
    assertNotSymlinkSync(rotatedPath);
    renameSync(logPath, rotatedPath);
    try {
      chmodSync(rotatedPath, fileMode);
    } catch {
      // Best-effort permission tightening on rotated file.
    }
    fd = openSync(logPath, "w", fileMode);
    chmodSync(logPath, fileMode);
    currentSize = 0;
  };

  const writeRedactedLine = (redactedLine: string): void => {
    if (closed || redactedLine.length === 0) {
      return;
    }
    const buf = Buffer.from(redactedLine, "utf8");
    if (currentSize > 0 && currentSize + buf.byteLength > maxBytes) {
      rotate();
    }
    if (fd === null) {
      fd = openSync(logPath, "a", fileMode);
      chmodSync(logPath, fileMode);
    }
    writeSync(fd, buf);
    currentSize += buf.byteLength;
  };

  const splitter = createRedactingLineSplitter(writeRedactedLine);

  return {
    logPath,
    rotatedPath,
    maxBytes,
    write(chunk: string | Buffer): void {
      if (closed) {
        return;
      }
      splitter.push(chunk);
    },
    flush(): void {
      if (closed) {
        return;
      }
      splitter.flush();
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      splitter.flush();
      closed = true;
      if (fd !== null) {
        try {
          closeSync(fd);
        } finally {
          fd = null;
        }
      }
    },
    getCurrentSize(): number {
      return currentSize;
    },
  };
}

export interface ReadTailLinesResult {
  readonly lines: readonly string[];
  readonly totalBytes: number;
  readonly rotatedExists: boolean;
  readonly exists: boolean;
}

/**
 * Safely reads the last `tail` redacted lines across `<logPath>.1` and `<logPath>`.
 * Rejects symlinks and applies defense-in-depth redaction to every returned line.
 */
export async function readTailLines(logPath: string, tail = 200): Promise<ReadTailLinesResult> {
  const resolved = path.resolve(logPath);
  const rotatedPath = `${resolved}.1`;
  const limit = Math.max(0, Math.floor(tail));

  const [rotatedStat, activeStat] = await Promise.all([
    assertNotSymlinkAndStatAsync(rotatedPath),
    assertNotSymlinkAndStatAsync(resolved),
  ]);

  const rotatedExists = rotatedStat !== null;
  const activeExists = activeStat !== null;

  if (!rotatedExists && !activeExists) {
    return {
      lines: [],
      totalBytes: 0,
      rotatedExists: false,
      exists: false,
    };
  }

  let totalBytes = (rotatedStat?.size ?? 0) + (activeStat?.size ?? 0);

  if (limit === 0) {
    return {
      lines: [],
      totalBytes,
      rotatedExists,
      exists: true,
    };
  }

  // Bounded EOF byte window: read from the active file first and only touch
  // `<logPath>.1` if the active file was NOT truncated at window start and did
  // not already satisfy `limit` lines (prevents splicing older rotated lines across
  // an unread time gap in the active file).
  const maxWindowBytes = Math.min(DEFAULT_MAX_LOG_BYTES, Math.max(64 * 1024, limit * 1024));
  let activeText = "";
  let activeLineCount = 0;
  let activeTruncatedStart = false;

  if (activeExists) {
    const activeWindow = await readTailWindowText(resolved, maxWindowBytes);
    totalBytes = (rotatedStat?.size ?? 0) + activeWindow.fileSize;
    activeText = activeWindow.text;
    activeTruncatedStart = activeWindow.truncatedStart;
    activeLineCount = splitLinesPreservingContent(activeText).length;
  }

  let rotatedText = "";
  if (!activeTruncatedStart && rotatedExists && activeLineCount < limit) {
    const remainingLines = limit - activeLineCount;
    const rotatedWindowBytes = Math.min(
      DEFAULT_MAX_LOG_BYTES,
      Math.max(64 * 1024, remainingLines * 1024),
    );
    const rotatedWindow = await readTailWindowText(rotatedPath, rotatedWindowBytes);
    totalBytes =
      rotatedWindow.fileSize + (activeExists ? totalBytes - (rotatedStat?.size ?? 0) : 0);
    rotatedText = rotatedWindow.text;
  }

  const combined = rotatedText + activeText;
  if (combined.length === 0) {
    return {
      lines: [],
      totalBytes,
      rotatedExists,
      exists: true,
    };
  }

  const rawLines = splitLinesPreservingContent(redactText(combined));
  const sliced = rawLines.slice(-limit);
  return {
    lines: sliced,
    totalBytes,
    rotatedExists,
    exists: true,
  };
}

export interface FollowRotatingLogOptions {
  readonly logPath: string;
  readonly tailLines?: number;
  readonly pollIntervalMs?: number;
  readonly keepAlive?: boolean;
  readonly signal?: AbortSignal;
  readonly onLine: (line: string) => void;
  readonly onError?: (error: Error) => void;
}

export interface FollowRotatingLogHandle {
  close(): void;
  isClosed(): boolean;
}

async function readSliceBuffer(filePath: string, start: number, end: number): Promise<Buffer> {
  if (end <= start) {
    return Buffer.alloc(0);
  }
  const length = end - start;
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        length - totalRead,
        start + totalRead,
      );
      if (bytesRead <= 0) {
        break;
      }
      totalRead += bytesRead;
    }
    return buf.subarray(0, totalRead);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Incrementally tails a rotating log file (`<logPath>` + `<logPath>.1`),
 * detecting inode/size rotation swaps via `fs.watch` on the parent directory
 * plus a `250ms` polling fallback. Releases all watchers, timers, and listeners
 * cleanly on `close()` or `signal` abort with zero handle leaks.
 */
export async function followRotatingLog(
  options: FollowRotatingLogOptions,
): Promise<FollowRotatingLogHandle> {
  const resolved = path.resolve(options.logPath);
  const rotatedPath = `${resolved}.1`;
  const dir = path.dirname(resolved);
  const tailLines = Math.max(0, options.tailLines ?? 50);
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? DEFAULT_LOG_FOLLOW_POLL_MS);
  const keepAlive = Boolean(options.keepAlive);

  let closed = false;
  let polling = false;
  let watcher: FSWatcher | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let currentIno: number | null = null;
  let currentOffset = 0;

  const createLineSplitter = () =>
    createRedactingLineSplitter((lineWithNewline) => {
      if (closed) {
        return;
      }
      const stripped = lineWithNewline.endsWith("\r\n")
        ? lineWithNewline.slice(0, -2)
        : lineWithNewline.endsWith("\n")
          ? lineWithNewline.slice(0, -1)
          : lineWithNewline;
      options.onLine(stripped);
    });

  let lineSplitter = createLineSplitter();

  const emitBufferDelta = (delta: Buffer): void => {
    if (closed || delta.length === 0) {
      return;
    }
    lineSplitter.push(delta);
  };

  const cleanup = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
      watcher = null;
    }
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
  };

  const onAbort = (): void => {
    cleanup();
  };

  if (options.signal?.aborted) {
    closed = true;
    return { close: cleanup, isClosed: () => closed };
  }
  if (options.signal) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  // Emit initial tail lines and initialize (ino, offset) from current active file.
  try {
    const initial = await readTailLines(resolved, tailLines);
    if (!closed) {
      for (const line of initial.lines) {
        if (closed) break;
        options.onLine(line);
      }
    }
    try {
      const st = await lstat(resolved);
      if (!st.isSymbolicLink() && st.isFile()) {
        currentIno = st.ino;
        currentOffset = st.size;
      }
    } catch (error) {
      if (!(isErrnoException(error) && error.code === "ENOENT")) {
        throw error;
      }
    }
  } catch (error) {
    if (!closed) {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  const pollOnce = async (): Promise<void> => {
    if (closed || polling) {
      return;
    }
    polling = true;
    try {
      let activeStat: Awaited<ReturnType<typeof lstat>> | null = null;
      try {
        activeStat = await lstat(resolved);
      } catch (error) {
        if (!(isErrnoException(error) && error.code === "ENOENT")) {
          throw error;
        }
      }

      if (!activeStat) {
        return;
      }
      if (activeStat.isSymbolicLink() || !activeStat.isFile()) {
        throw new XdgPathSecurityError(
          resolved,
          `Refusing to follow log file "${resolved}": path is a symbolic link or not a regular file`,
        );
      }

      if (currentIno === null) {
        // File appeared for the first time.
        currentIno = activeStat.ino;
        currentOffset = 0;
        if (activeStat.size > 0) {
          const delta = await readSliceBuffer(resolved, 0, activeStat.size);
          currentOffset = activeStat.size;
          emitBufferDelta(delta);
        }
        return;
      }

      if (activeStat.ino !== currentIno || activeStat.size < currentOffset) {
        // Rotation (or truncation) occurred: drain any unread tail from `.1` if it carries `currentIno`.
        try {
          const rotStat = await lstat(rotatedPath);
          if (
            !rotStat.isSymbolicLink() &&
            rotStat.isFile() &&
            rotStat.ino === currentIno &&
            rotStat.size > currentOffset
          ) {
            const remainder = await readSliceBuffer(rotatedPath, currentOffset, rotStat.size);
            emitBufferDelta(remainder);
          }
        } catch {
          // Rotated file may not exist or may already have been replaced.
        }

        // Flush any partial line carried over from the old file before reading the new inode.
        if (!closed) {
          lineSplitter.flush();
          lineSplitter = createLineSplitter();
        }

        currentIno = activeStat.ino;
        currentOffset = 0;
        if (activeStat.size > 0) {
          const delta = await readSliceBuffer(resolved, 0, activeStat.size);
          currentOffset = activeStat.size;
          emitBufferDelta(delta);
        }
        return;
      }

      if (activeStat.size > currentOffset) {
        const delta = await readSliceBuffer(resolved, currentOffset, activeStat.size);
        currentOffset = activeStat.size;
        emitBufferDelta(delta);
      }
    } catch (error) {
      if (!closed) {
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      polling = false;
    }
  };

  if (!closed) {
    try {
      const w = watch(dir, { persistent: keepAlive }, () => {
        void pollOnce();
      });
      w.on("error", () => {
        // Directory unavailable; polling fallback remains active until closed.
        if (watcher === w) {
          watcher = null;
        }
        try {
          w.close();
        } catch {
          // Ignore.
        }
      });
      watcher = w;
    } catch {
      watcher = null;
    }

    timer = setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    if (!keepAlive) {
      timer.unref();
    }
  }

  return {
    close: cleanup,
    isClosed: () => closed,
  };
}
