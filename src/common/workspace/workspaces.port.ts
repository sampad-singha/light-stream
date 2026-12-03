/** A job's own temporary directory on the worker's disk. */
export interface Workspace {
  readonly path: string;
  /** A path inside the workspace. */
  file(name: string): string;
  /** Deletes the directory and everything in it. Safe to call twice. */
  remove(): Promise<void>;
}

/**
 * Port: local scratch disk for jobs whose tools need files (FFmpeg; ADR 020). Each job gets
 * its own directory and deletes it in `finally`; a startup sweep removes what crashed
 * processes left behind.
 */
export abstract class Workspaces {
  /** Bytes free for this process on the workspace volume. */
  abstract freeBytes(): Promise<number>;

  /** A fresh, empty directory for one job. */
  abstract open(label: string): Promise<Workspace>;

  /** Removes workspaces whose process is gone. Returns how many. */
  abstract sweep(): Promise<number>;
}
