import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type {
  ObjectLocation,
  StoragePort,
} from '../../../../../common/storage/storage.port.js';

/** Streams an object into a local file; `append` adds to what is there. */
export async function downloadTo(
  storage: StoragePort,
  location: ObjectLocation,
  path: string,
  signal: AbortSignal,
  append = false,
): Promise<void> {
  await pipeline(
    await storage.getObjectStream(location),
    createWriteStream(path, { flags: append ? 'a' : 'w' }),
    { signal },
  );
}

/** A small text object (a playlist) as a string. */
export async function readText(
  storage: StoragePort,
  location: ObjectLocation,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of await storage.getObjectStream(location)) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}
