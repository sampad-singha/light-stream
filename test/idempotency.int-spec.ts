/**
 * `Idempotency-Key` over real HTTP, with the PostgreSQL store (ADR 014). A probe controller,
 * registered only in this test, counts how often each handler actually runs.
 */
import { Body, Controller, Post, type INestApplication } from '@nestjs/common';
import { Idempotent } from '@nestjs/idempotency';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { ApiError } from '../src/common/http/api-error.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { bearer, createApiApp } from './support/api-app.js';
import { resetDatabase } from './support/database.js';

const calls = { orders: 0, slow: 0, rejects: 0, crashes: 0 };

@Controller({ path: 'idempotency-probe', version: '1' })
class IdempotencyProbeController {
  @Post('orders')
  @Idempotent({ required: true })
  create(@Body() body: unknown) {
    calls.orders++;
    return { orderId: `ord_${calls.orders}`, received: body };
  }

  @Post('slow')
  @Idempotent({ required: true })
  async slow() {
    calls.slow++;
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { done: true };
  }

  @Post('rejects')
  @Idempotent({ required: true })
  rejects(): never {
    calls.rejects++;
    throw new ApiError(400, 'ORDER_INVALID', 'Order is invalid');
  }

  @Post('crashes')
  @Idempotent({ required: true })
  crashes(): never {
    calls.crashes++;
    throw new Error('database exploded');
  }
}

describe('Idempotency-Key', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;

  beforeAll(async () => {
    app = await createApiApp({ controllers: [IdempotencyProbeController] });
    prisma = app.get(PrismaService);
  });
  beforeEach(async () => {
    await resetDatabase(prisma);
    Object.assign(calls, { orders: 0, slow: 0, rejects: 0, crashes: 0 });
  });
  afterAll(() => app.close());

  const post = (path: string, key?: string, body: object = {}) => {
    const req = request(app.getHttpServer())
      .post(`/internal/v1/${path}`)
      .set('Authorization', bearer())
      .send(body);
    return key === undefined ? req : req.set('Idempotency-Key', key);
  };

  it('replays the stored response for a repeated request, running the handler once', async () => {
    const first = await post('idempotency-probe/orders', 'key-replay', {
      item: 'book',
    }).expect(201);
    const second = await post('idempotency-probe/orders', 'key-replay', {
      item: 'book',
    }).expect(201);

    expect(first.body).toEqual({
      orderId: 'ord_1',
      received: { item: 'book' },
    });
    expect(second.body).toEqual(first.body);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(calls.orders).toBe(1);
  });

  it('stores the result in PostgreSQL', async () => {
    await post('idempotency-probe/orders', 'key-stored', {
      item: 'pen',
    }).expect(201);

    const rows = await prisma.idempotencyRecord.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.owner).toBeNull();
    expect(rows[0]!.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(rows[0]!.response!)).toMatchObject({
      status: 201,
      body: { orderId: 'ord_1', received: { item: 'pen' } },
    });
  });

  it('answers 422 when the key is reused with a different body', async () => {
    await post('idempotency-probe/orders', 'key-reused', {
      item: 'book',
    }).expect(201);

    const res = await post('idempotency-probe/orders', 'key-reused', {
      item: 'lamp',
    }).expect(422);

    expect(res.body).toMatchObject({ errorCode: 'IDEMPOTENCY_KEY_REUSED' });
    expect(calls.orders).toBe(1);
  });

  it('answers 422 when the key is reused on another route', async () => {
    await post('idempotency-probe/orders', 'key-route', {}).expect(201);

    const res = await post('idempotency-probe/rejects', 'key-route', {}).expect(
      422,
    );

    expect(res.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(calls.rejects).toBe(0);
  });

  it('answers 409 with Retry-After while the first request with the key is still running', async () => {
    const first = post('idempotency-probe/slow', 'key-concurrent');
    const firstDone = first.then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const concurrent = await post(
      'idempotency-probe/slow',
      'key-concurrent',
    ).expect(409);
    expect(concurrent.body).toMatchObject({
      errorCode: 'IDEMPOTENCY_KEY_IN_USE',
    });
    expect(concurrent.headers['retry-after']).toBe('1');

    expect((await firstDone).status).toBe(201);
    const afterwards = await post(
      'idempotency-probe/slow',
      'key-concurrent',
    ).expect(201);
    expect(afterwards.headers['idempotent-replayed']).toBe('true');
    expect(calls.slow).toBe(1);
  });

  it('stores a deterministic 4xx and replays it', async () => {
    const first = await post('idempotency-probe/rejects', 'key-400').expect(
      400,
    );
    const second = await post('idempotency-probe/rejects', 'key-400').expect(
      400,
    );

    expect(first.body.errorCode).toBe('ORDER_INVALID');
    expect(second.body).toMatchObject({
      errorCode: 'ORDER_INVALID',
      message: 'Order is invalid',
    });
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(calls.rejects).toBe(1);
  });

  it('does not store a 5xx, so a retry runs the handler again', async () => {
    const first = await post('idempotency-probe/crashes', 'key-500').expect(
      500,
    );
    const second = await post('idempotency-probe/crashes', 'key-500').expect(
      500,
    );

    expect(first.body).toMatchObject({
      errorCode: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    expect(second.headers['idempotent-replayed']).toBeUndefined();
    expect(calls.crashes).toBe(2);
    expect(await prisma.idempotencyRecord.count()).toBe(0);
  });

  it.each([
    ['missing', undefined, 'IDEMPOTENCY_KEY_REQUIRED'],
    ['too long', 'k'.repeat(256), 'IDEMPOTENCY_KEY_INVALID'],
    ['not printable ASCII (a tab)', 'key	with-tab', 'IDEMPOTENCY_KEY_INVALID'],
  ])('rejects a %s key with 400', async (_case, key, errorCode) => {
    const res = await post('idempotency-probe/orders', key).expect(400);

    expect(res.body.errorCode).toBe(errorCode);
    expect(calls.orders).toBe(0);
  });

  describe('POST /internal/v1/uploads', () => {
    const body = {
      assetType: 'video',
      fileName: 'intro.mp4',
      contentType: 'video/mp4',
      sizeBytes: 1024,
    };

    it('requires an Idempotency-Key', async () => {
      const res = await post('uploads', undefined, body).expect(400);

      expect(res.body.errorCode).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });

    it('stores a domain 4xx (converted inside the idempotency layer) and replays it unchanged', async () => {
      const tooLarge = {
        ...body,
        assetType: 'image',
        contentType: 'image/png',
        sizeBytes: 1024 ** 3,
      };

      const first = await post('uploads', 'upload-1', tooLarge).expect(422);
      const second = await post('uploads', 'upload-1', tooLarge).expect(422);

      expect(first.body.errorCode).toBe('UPLOAD_TOO_LARGE');
      expect(second.headers['idempotent-replayed']).toBe('true');
      const { correlationId: _first, ...original } = first.body;
      const { correlationId: _second, ...replayed } = second.body;
      expect(replayed).toEqual(original);
      expect(original.details).toMatchObject({ maxSizeBytes: 50 * 1024 ** 2 });
    });
  });
});
