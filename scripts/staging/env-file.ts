/**
 * The staging environment file (`.env.staging`, git-ignored): read, and update in place.
 * Nothing here prints a value: callers report variable names only.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { parse } from 'dotenv';

export const STAGING_ENV_FILE = '.env.staging';
export const STAGING_ENV_EXAMPLE = '.env.staging.example';

/** The file from `--file <path>`, or `.env.staging`. */
export function envFilePath(args: readonly string[]): string {
  const i = args.indexOf('--file');
  return i >= 0 && args[i + 1] ? args[i + 1]! : STAGING_ENV_FILE;
}

/** Refuses a file git would commit: secrets go only into ignored files. */
export function assertGitIgnored(file: string): void {
  try {
    execFileSync('git', ['check-ignore', '-q', file], { stdio: 'ignore' });
  } catch {
    throw new Error(
      `${file} is not git-ignored. Refusing to write or read secrets in it (see .gitignore).`,
    );
  }
}

export interface StagingEnv {
  /** Every variable with a value. */
  values: Record<string, string>;
  /** Variables present but empty: an empty value is not "unset" to the service. */
  empty: string[];
}

export function readStagingEnv(file: string): StagingEnv {
  if (!existsSync(file)) {
    throw new Error(
      `${file} not found: copy ${STAGING_ENV_EXAMPLE} to it, or run npm run staging:secrets`,
    );
  }
  const parsed = parse(readFileSync(file));
  const values: Record<string, string> = {};
  const empty: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (value === '') empty.push(key);
    else values[key] = value;
  }
  return { values, empty };
}

/** Creates the file from the example if it doesn't exist (owner-only where supported). */
export function ensureStagingEnv(file: string): void {
  if (existsSync(file)) return;
  if (existsSync(STAGING_ENV_EXAMPLE)) copyFileSync(STAGING_ENV_EXAMPLE, file);
  else writeFileSync(file, '');
  chmodSync(file, 0o600);
}

/**
 * Sets variables in the file, keeping everything else (comments, order, other values): an
 * existing `KEY=` line, commented or not, is replaced; otherwise the line is appended.
 */
export function setStagingValues(
  file: string,
  values: Record<string, string>,
): void {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    if (/[\r\n]/.test(value))
      throw new Error(`${key}: a value on one line only`);
    const line = `${key}=${value}`;
    const at = lines.findIndex((l) => new RegExp(`^#?\\s*${key}=`).test(l));
    if (at >= 0) lines[at] = line;
    else lines.push(line);
  }
  writeFileSync(file, `${lines.join('\n').trimEnd()}\n`);
  chmodSync(file, 0o600);
}
