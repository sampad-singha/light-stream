/**
 * Writes the internal API contract to docs/openapi.json, or with `--check` fails if the
 * committed file differs from what the code produces (CI). Run through `npm run openapi:*`.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { ApiModule } from '../api.module.js';
import { configureApiApp } from '../configure-api-app.js';
import { OpenApiDocumentRegistry } from './openapi-document.registry.js';

const OUTPUT = resolve(process.cwd(), 'docs/openapi.json');
const check = process.argv.includes('--check');

const app = await NestFactory.create(ApiModule, { logger: ['error'] });
configureApiApp(app);
const generated = `${JSON.stringify(app.get(OpenApiDocumentRegistry).get(), null, 2)}\n`;
await app.close();

if (!check) {
  await writeFile(OUTPUT, generated);
  console.log(`Wrote ${OUTPUT}`);
} else {
  const committed = await readFile(OUTPUT, 'utf8').catch(() => '');
  if (committed !== generated) {
    console.error(
      'docs/openapi.json is out of date. Run `npm run openapi:generate` and commit the result.\n' +
        'Breaking changes (removed or renamed fields, changed types) need a new API version.',
    );
    process.exit(1);
  }
  console.log('docs/openapi.json is up to date.');
}
