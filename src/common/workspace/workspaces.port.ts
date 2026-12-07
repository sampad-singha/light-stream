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

  /** The workspace volume: bytes free for this process, and its size (the disk gauges). */
  abstract usage(): Promise<{ freeBytes: number; totalBytes: number }>;

  /** A fresh, empty directory for one job. */
  abstract open(label: string): Promise<Workspace>;

  /**
   * Removes workspaces whose process is gone, and this process's own that no job has open
   * (older than an hour). Returns how many. At startup, and hourly (ADR 025).
   */
  abstract sweep(): Promise<number>;
}
