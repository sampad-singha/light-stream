import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';
import { LocalWorkspaces } from './local-workspaces.js';

describe('LocalWorkspaces', () => {
  let root: string;
  let workspaces: LocalWorkspaces;
  const host = hostname().replace(/[^A-Za-z0-9_-]/g, '_');

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'workspaces-'));
    workspaces = new LocalWorkspaces({
      get: () => root,
    } as unknown as ConfigService<Env, true>);
  });

  afterEach(() => rm(root, { recursive: true, force: true }));

  it('opens an empty workspace per label, and removes it', async () => {
    const workspace = await workspaces.open('job_1-720p');
    await writeFile(workspace.file('source'), 'x');

    expect(workspace.path).toBe(
      join(root, `${host}.${process.pid}.job_1-720p`),
    );
    expect(await readdir(workspace.path)).toEqual(['source']);

    await workspace.remove();
    await workspace.remove(); // twice is fine
    expect(existsSync(workspace.path)).toBe(false);
  });

  it('starts a reopened workspace clean', async () => {
    const first = await workspaces.open('job_1-audio');
    await writeFile(first.file('stale'), 'x');

    const again = await workspaces.open('job_1-audio');

    expect(await readdir(again.path)).toEqual([]);
  });

  it('sweeps only what stopped processes on this host left behind', async () => {
    // A process that has exited: its pid is free.
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    const live = await workspaces.open('job_live');
    await mkdir(join(root, `${host}.${dead}.job_dead`));
    await mkdir(join(root, `other-host.${dead}.job_elsewhere`));
    await mkdir(join(root, 'not-a-workspace'));

    expect(await workspaces.sweep()).toBe(1);
    expect((await readdir(root)).sort()).toEqual(
      [
        `other-host.${dead}.job_elsewhere`,
        'not-a-workspace',
        live.path.split(/[\\/]/).at(-1)!,
      ].sort(),
    );
  });

  it('reports free bytes on the volume', async () => {
    expect(await workspaces.freeBytes()).toBeGreaterThan(0);
  });
});
