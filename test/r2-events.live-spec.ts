/**
 * Opt-in: the object-event backup trigger against real Cloudflare R2 and a real Cloudflare
 * Queue (`npm run test:r2-events`, setup in docs/object-events.md). Skipped unless the
 * E2E_* credentials are configured (vitest.config.r2-events.ts).
 *
 * A single PUT goes to R2 with no complete call; R2's event notification reaches the queue,
 * and pulling it confirms the upload. It also checks that a real R2 message is read the way
 * the adapter expects. Use a dedicated dev queue: other messages pulled meanwhile are handled
 * the normal way (unknown keys are acknowledged and ignored).
 */
import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  ObjectEventSource,
  type ReceivedMessage,
} from '../src/common/object-events/object-event-source.port.js';
import { StoragePort } from '../src/common/storage/storage.port.js';
import { PrismaService } from '../src/lib/database/prisma.service.js';
import { CreateUpload } from '../src/module/asset/application/uploads/create-upload.js';
import { HandleObjectEvent } from '../src/module/asset/application/uploads/handle-object-event.js';
import { ObjectKeys } from '../src/module/asset/domain/object-keys.js';
import { WorkerModule } from '../src/runtime/worker.module.js';

const live = process.env.R2_EVENTS_LIVE === '1';
const PDF = Buffer.from('%PDF-1.7\n% R2 event notification e2e test\n');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!live)('Object events: real R2 + Cloudflare Queue', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let storage: StoragePort;
  let source: ObjectEventSource;
  let handle: HandleObjectEvent;
  const assetIds: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    storage = moduleRef.get(StoragePort);
    source = moduleRef.get(ObjectEventSource);
    handle = moduleRef.get(HandleObjectEvent);
  });

  afterAll(async () => {
    for (const id of assetIds) {
      await storage?.deletePrefix(ObjectKeys.originalsPrefix(id));
    }
    await moduleRef?.close();
  });

  it('confirms a single PUT from the R2 event alone', async () => {
    expect(source.name).toBe('cloudflare-queue');
    const created = await moduleRef.get(CreateUpload).execute({
      createdBy: 'main-app',
      idempotencyKey: randomUUID(),
      assetType: 'document',
      fileName: 'e2e.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    assetIds.push(created.assetId);
    if (created.instructions.mode !== 'single')
      throw new Error('expected single');
    const { url, headers } = created.instructions.put;
    const res = await fetch(url, {
      method: 'PUT',
      headers: { ...headers },
      body: new Uint8Array(PDF),
    });
    expect(res.status).toBe(200);
    const key = ObjectKeys.original(created.assetId).key;

    // Pull until our event arrives (R2 → queue usually takes seconds), handling everything
    // pulled the way the consumer does.
    let ours: ReceivedMessage | undefined;
    for (let i = 0; i < 40 && !ours; i++) {
      const messages = await source.receive(10);
      const done: string[] = [];
      for (const message of messages) {
        if (message.kind === 'event' && message.event.key === key)
          ours = message;
        await handle.execute(source.name, message);
        done.push(message.receipt);
      }
      await source.acknowledge(done);
      if (!ours) await sleep(3000);
    }

    expect(ours).toMatchObject({
      kind: 'event',
      event: {
        type: 'object-created',
        providerAction: 'PutObject',
        key,
        sizeBytes: PDF.length,
      },
    });
    const asset = await prisma.asset.findUniqueOrThrow({
      where: { id: created.assetId },
    });
    expect(asset.status).toBe('queued');
    const inbox = await prisma.inboxMessage.findUniqueOrThrow({
      where: {
        source_messageId: {
          source: 'cloudflare-queue',
          messageId: ours!.messageId,
        },
      },
    });
    expect(inbox.processedAt).toEqual(expect.any(Date));
  });
});
