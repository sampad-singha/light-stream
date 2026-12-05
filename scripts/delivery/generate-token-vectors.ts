/**
 * Writes docs/delivery-token-vectors.json from the reference implementation
 * (`npm run delivery:vectors`). Commit the result: the edge Worker's tests and Main's team use
 * the file. A unit test fails while it is stale.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDeliveryTokenVectors } from './token-vectors.js';

export const VECTORS_PATH = join(
  process.cwd(),
  'docs',
  'delivery-token-vectors.json',
);

writeFileSync(
  VECTORS_PATH,
  `${JSON.stringify(buildDeliveryTokenVectors(), null, 2)}\n`,
);
console.log(`Wrote ${VECTORS_PATH}`);
