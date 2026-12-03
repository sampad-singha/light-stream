import type { ByteSource } from '../../src/common/media/file-type-detector.port.js';

/** A `ByteSource` over bytes in memory that counts how much was read. */
export function memorySource(
  data: Uint8Array,
): ByteSource & { bytesRead: number } {
  const source = {
    sizeBytes: data.length,
    bytesRead: 0,
    read: async (start: number, end: number) => {
      const slice = data.subarray(start, Math.min(end, data.length - 1) + 1);
      source.bytesRead += slice.length;
      return slice;
    },
  };
  return source;
}
