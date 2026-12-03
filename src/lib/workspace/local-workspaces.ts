import { mkdir, readdir, rm, statfs } from 'node:fs/promises';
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
    await mkdir(this.root, { recursive: true });
    const stats = await statfs(this.root);
    return Number(stats.bavail) * Number(stats.bsize);
  }

  async open(label: string): Promise<Workspace> {
    const path = join(
      this.root,
      `${this.host}.${process.pid}.${label.replace(SAFE_LABEL, '_')}`,
    );
    // Left by an earlier attempt in this same process: start clean.
    await rm(path, { recursive: true, force: true });
    await mkdir(path, { recursive: true });
    return {
      path,
      file: (name) => join(path, name),
      remove: () => rm(path, { recursive: true, force: true }),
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
      if (pid === process.pid || isRunning(pid)) continue;
      await rm(join(this.root, entry), { recursive: true, force: true });
      removed++;
    }
    return removed;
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
