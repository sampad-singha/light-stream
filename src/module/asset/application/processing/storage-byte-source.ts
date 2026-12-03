import type { ByteSource } from '../../../../common/media/file-type-detector.port.js';
import type {
  ObjectLocation,
  StoragePort,
} from '../../../../common/storage/storage.port.js';

/**
 * Byte ranges of one stored object, each a ranged GET: a file is never downloaded whole
 * just to look at it. Counts what it read, for logs and tests.
 */
export class StorageByteSource implements ByteSource {
  bytesRead = 0;

  constructor(
    private readonly storage: StoragePort,
    private readonly location: ObjectLocation,
    readonly sizeBytes: number,
  ) {}

  async read(start: number, end: number): Promise<Uint8Array> {
    const last = Math.min(end, this.sizeBytes - 1);
    if (start > last) return new Uint8Array(0);
    const stream = await this.storage.getObjectStream({
      ...this.location,
      range: { start, end: last },
    });
    const chunks: Buffer[] = [];
    for await (const chunk of stream)
      chunks.push(Buffer.from(chunk as Uint8Array));
    const data = Buffer.concat(chunks);
    this.bytesRead += data.length;
    return data;
  }
}
