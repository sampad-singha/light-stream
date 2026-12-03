import { EventEmitter } from 'node:events';
import type { INestApplication, Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { TranscoderPort } from '../src/common/media/transcoder.port.js';
import type { Env } from '../src/config/env.schema.js';
import { FfmpegTranscoder } from '../src/lib/ffmpeg/ffmpeg-transcoder.js';
import { RedisService } from '../src/lib/redis/redis.service.js';
import { ApiModule } from '../src/runtime/api.module.js';
import { WorkerModule } from '../src/runtime/worker.module.js';

async function boot(rootModule: Type, redisOverride?: Partial<RedisService>) {
  const builder = Test.createTestingModule({ imports: [rootModule] });
  if (redisOverride)
    builder.overrideProvider(RedisService).useValue(redisOverride);
  const app = (await builder.compile()).createNestApplication<
    INestApplication<App>
  >({ logger: false });
  await app.init();
  return app;
}

describe.each([
  ['api', ApiModule],
  ['worker', WorkerModule],
])('%s runtime health', (_name, rootModule) => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    app = await boot(rootModule);
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health/live answers 200', async () => {
    await request(app.getHttpServer())
      .get('/health/live')
      .expect(200, { status: 'ok' });
  });

  it('GET /health/ready reports database, redis and storage up', async () => {
    // Right after boot the Redis client may still be connecting, and readiness rightly
    // answers 503 until it is. Poll like an orchestrator's readiness probe would.
    const res = await vi.waitFor(
      () => request(app.getHttpServer()).get('/health/ready').expect(200),
      { timeout: 5_000, interval: 100 },
    );

    expect(res.body.status).toBe('ok');
    expect(res.body.info).toMatchObject({
      database: { status: 'up' },
      redis: { status: 'up' },
      storage: { status: 'up' },
    });
  });
});

describe('readiness when a dependency is down', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    app = await boot(ApiModule, {
      ping: () => Promise.reject(new Error('ECONNREFUSED')),
      onModuleDestroy: async () => {},
      // A client that never connects (the startup memory-policy check waits for it).
      client: Object.assign(new EventEmitter(), {
        status: 'reconnecting',
      }) as unknown as RedisService['client'],
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 503 and names the failing check, while liveness stays 200', async () => {
    const res = await request(app.getHttpServer())
      .get('/health/ready')
      .expect(503);

    expect(res.body.error).toMatchObject({ redis: { status: 'down' } });
    expect(res.body.info).toMatchObject({ database: { status: 'up' } });
    await request(app.getHttpServer()).get('/health/live').expect(200);
  });
});

describe('worker readiness and ffprobe (ADR 019)', () => {
  const ready = async (app: INestApplication<App>) =>
    vi.waitFor(
      async () => {
        const res = await request(app.getHttpServer()).get('/health/ready');
        expect(res.body.info?.redis ?? res.body.error?.redis).toBeDefined();
        return res;
      },
      { timeout: 5_000, interval: 100 },
    );

  it('checks ffprobe in the worker only', async () => {
    const worker = await boot(WorkerModule);
    const api = await boot(ApiModule);
    try {
      const fromWorker = await vi.waitFor(
        () => request(worker.getHttpServer()).get('/health/ready').expect(200),
        { timeout: 5_000, interval: 100 },
      );
      expect(fromWorker.body.info).toMatchObject({ ffprobe: { status: 'up' } });
      const fromApi = await ready(api);
      expect(fromApi.body.info).not.toHaveProperty('ffprobe');
    } finally {
      await worker.close();
      await api.close();
    }
  });

  it('answers 503 when ffprobe is missing', async () => {
    const app = (
      await Test.createTestingModule({ imports: [WorkerModule] })
        .overrideProvider(TranscoderPort)
        .useFactory({
          inject: [ConfigService],
          factory: (config: ConfigService<Env, true>) =>
            new FfmpegTranscoder({
              get: (key: keyof Env) =>
                key === 'FFPROBE_PATH'
                  ? 'ffprobe-that-is-not-installed'
                  : config.get(key, { infer: true }),
            } as ConfigService<Env, true>),
        })
        .compile()
    ).createNestApplication<INestApplication<App>>({ logger: false });
    await app.init();
    try {
      const res = await request(app.getHttpServer())
        .get('/health/ready')
        .expect(503);

      expect(res.body.error).toMatchObject({ ffprobe: { status: 'down' } });
    } finally {
      await app.close();
    }
  });
});
