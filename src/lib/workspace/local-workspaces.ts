import { mkdir, readdir, rm, stat, statfs } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Workspaces,
  type Workspace,
} from '../../common/workspace/workspaces.port.js';
import type { Env } from '../../config/env.schema.js';

/** `{host}.{pid}.{label}`: whose a workspace is, so a sweep never touches a live one. */
const OWNER = /^(.+)\.(\d+)\.[^.]+$/;
const SAFE_LABEL = /[^A-Za-z0-9_-]/g;
/** This process's own workspace that no job has open is removed only past this age. */
const LEFTOVER_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * `Workspaces` on a local directory (`WORKER_TEMP_DIR`; ADR 020). Each workspace is named
 * after its host and process, so the startup sweep removes only directories whose process
 * is no longer running on this host. Don't share the directory between hosts that could
 * reuse each other's process ids.
 */
@Injectable()
export class LocalWorkspaces
  extends Workspaces
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(LocalWorkspaces.name);
  private readonly root: string;
  private readonly host = hostname().replace(SAFE_LABEL, '_');
  /** Paths of workspaces open in this process. */
  private readonly open_ = new Set<string>();

  constructor(config: ConfigService<Env, true>) {
    super();
    this.root = config.get('WORKER_TEMP_DIR', { infer: true });
  }

  async onApplicationBootstrap(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const removed = await this.sweep();
    if (removed > 0) {
      this.logger.log(
        `Removed ${removed} workspace(s) left by stopped workers in ${this.root}`,
      );
    }
  }

  async freeBytes(): Promise<number> {
    return (await this.usage()).freeBytes;
  }

  async usage(): Promise<{ freeBytes: number; totalBytes: number }> {
    await mkdir(this.root, { recursive: true });
    const stats = await statfs(this.root);
    return {
      freeBytes: Number(stats.bavail) * Number(stats.bsize),
      totalBytes: Number(stats.blocks) * Number(stats.bsize),
    };
  }

  async open(label: string): Promise<Workspace> {
    const path = join(
      this.root,
      `${this.host}.${process.pid}.${label.replace(SAFE_LABEL, '_')}`,
    );
    // Left by an earlier attempt in this same process: start clean.
    await rm(path, { recursive: true, force: true });
    await mkdir(path, { recursive: true });
    this.open_.add(path);
    return {
      path,
      file: (name) => join(path, name),
      remove: async () => {
        await rm(path, { recursive: true, force: true });
        this.open_.delete(path);
      },
    };
  }

  async sweep(): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(this.root);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      const owner = OWNER.exec(entry);
      if (!owner || owner[1] !== this.host) continue;
      const pid = Number(owner[2]);
      const path = join(this.root, entry);
      if (pid === process.pid) {
        // Ours: only one no job has open, and old enough that it isn't being opened now.
        if (
          this.open_.has(path) ||
          !(await olderThan(path, LEFTOVER_MIN_AGE_MS))
        ) {
          continue;
        }
      } else if (isRunning(pid)) {
        continue;
      }
      await rm(path, { recursive: true, force: true });
      removed++;
    }
    return removed;
  }
}

async function olderThan(path: string, ageMs: number): Promise<boolean> {
  try {
    return Date.now() - (await stat(path)).mtimeMs > ageMs;
  } catch {
    return false;
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, it just isn't ours to signal.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
