import { spawn } from 'node:child_process';
import {
  MediaUnreadableError,
  TranscodeStalledError,
} from '../../common/media/transcoder.port.js';

/** ffprobe's JSON is small; anything bigger than this is not what we asked for. */
const MAX_STDOUT = 16 * 1024 * 1024;
/** Kept for error messages. */
const MAX_STDERR = 8 * 1024;
/** The tools' words for input they can read but not make sense of. */
const UNREADABLE =
  /Invalid data found|moov atom not found|could not find codec parameters|Invalid argument|End of file|no such stream|unknown format|Error while decoding/i;

export interface ToolRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ToolOptions {
  signal: AbortSignal;
  /** Keep stdout (bounded) in the result. */
  collect?: boolean;
  /** Each stdout line; `alive()` tells the watchdog the tool is progressing. */
  onLine?: (line: string, alive: () => void) => void;
  /** Kill the tool when `alive()` isn't called for this long. */
  stallTimeoutMs?: number;
  /** Working directory, so relative output names stay relative (HLS playlists). */
  cwd?: string;
}

/**
 * Runs an FFmpeg tool as a child process (ADRs 019–021). The job's abort signal kills it;
 * the optional watchdog kills it when it stops reporting progress (`TranscodeStalledError`).
 */
export function runTool(
  binary: string,
  args: readonly string[],
  options: ToolOptions,
): Promise<ToolRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      signal: options.signal,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: options.cwd,
    });
    let stdout = '';
    let stderr = '';
    let partial = '';
    let stalled = false;
    let watchdog: NodeJS.Timeout | undefined;
    const alive = () => {
      if (!options.stallTimeoutMs) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        stalled = true;
        child.kill('SIGKILL');
      }, options.stallTimeoutMs);
    };
    alive();

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (options.collect) {
        stdout += chunk;
        if (stdout.length > MAX_STDOUT) child.kill('SIGKILL');
      }
      if (!options.onLine) return;
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) options.onLine(line.trim(), alive);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(watchdog);
      reject(
        error.code === 'ENOENT' ? new Error(`${binary} not found`) : error,
      );
    });
    child.once('close', (code) => {
      if (partial && options.onLine) options.onLine(partial.trim(), alive);
      clearTimeout(watchdog);
      if (stalled) reject(new TranscodeStalledError(options.stallTimeoutMs!));
      else resolve({ code, stdout, stderr });
    });
  });
}

/** A tool's failure: unreadable input (permanent upstream) or anything else (transient). */
export function toolFailure(tool: string, run: ToolRun): Error {
  const detail = run.stderr.trim().split('\n').at(-1) ?? `exit ${run.code}`;
  if (UNREADABLE.test(run.stderr)) return new MediaUnreadableError(detail);
  return new Error(`${tool} failed (exit ${run.code}): ${detail}`);
}
