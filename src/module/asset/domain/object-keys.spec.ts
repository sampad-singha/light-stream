import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InvalidObjectKeyError, ObjectKeys } from './object-keys.js';

const ID = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';

describe('ObjectKeys', () => {
  it('lays out originals in the originals bucket, under their type', () => {
    expect(ObjectKeys.original('video', ID)).toEqual({
      bucket: 'originals',
      key: `originals/video/${ID}/source`,
    });
    expect(ObjectKeys.original('document', ID).key).toBe(
      `originals/document/${ID}/source`,
    );
    expect(ObjectKeys.originalsPrefix('image', ID)).toEqual({
      bucket: 'originals',
      prefix: `originals/image/${ID}/`,
    });
  });

  it('lays out video outputs under the profile version', () => {
    const v = `outputs/${ID}/v1`;

    expect(ObjectKeys.hlsMaster(ID, 1)).toEqual({
      bucket: 'outputs',
      key: `${v}/master.m3u8`,
    });
    expect(ObjectKeys.hlsRenditionPlaylist(ID, 1, '720p').key).toBe(
      `${v}/720p/index.m3u8`,
    );
    expect(ObjectKeys.hlsInitSegment(ID, 1, '720p').key).toBe(
      `${v}/720p/init.mp4`,
    );
    expect(ObjectKeys.hlsSegment(ID, 1, '720p', 0).key).toBe(
      `${v}/720p/seg_0.m4s`,
    );
    expect(ObjectKeys.poster(ID, 1).key).toBe(`${v}/poster.jpg`);
    expect(ObjectKeys.thumbnail(ID, 1, 'strip_0.jpg').key).toBe(
      `${v}/thumbs/strip_0.jpg`,
    );
    expect(ObjectKeys.videoOutputsPrefix(ID, 2)).toEqual({
      bucket: 'outputs',
      prefix: `outputs/${ID}/v2/`,
    });
  });

  it('keeps every rendition playlist relative to the master (same version folder)', () => {
    const master = ObjectKeys.hlsMaster(ID, 3).key;
    const rendition = ObjectKeys.hlsRenditionPlaylist(ID, 3, '480p').key;

    expect(rendition.startsWith(master.replace('master.m3u8', ''))).toBe(true);
  });

  it('lays out the delivered file and image variants', () => {
    expect(ObjectKeys.deliveredFile(ID)).toEqual({
      bucket: 'outputs',
      key: `outputs/${ID}/file`,
    });
    expect(ObjectKeys.imageVariant(ID, 'thumb_320', 'webp').key).toBe(
      `outputs/${ID}/images/thumb_320.webp`,
    );
    expect(ObjectKeys.outputsPrefix(ID).prefix).toBe(`outputs/${ID}/`);
  });

  it.each([
    [
      'an asset id without its prefix',
      () => ObjectKeys.original('video', '01JDQ8Z5K3M4N5P6Q7R8S9T0VW'),
    ],
    [
      'an asset id with a path',
      () => ObjectKeys.original('video', 'ast_../../etc'),
    ],
    [
      'an upload id as asset id',
      () => ObjectKeys.original('video', 'upl_01JDQ8Z5K3M4N5P6Q7R8S9T0VW'),
    ],
    ['an unknown asset type', () => ObjectKeys.original('audio' as never, ID)],
    ['profile version 0', () => ObjectKeys.hlsMaster(ID, 0)],
    ['a fractional profile version', () => ObjectKeys.hlsMaster(ID, 1.5)],
    [
      'a rendition with a slash',
      () => ObjectKeys.hlsRenditionPlaylist(ID, 1, '../x'),
    ],
    [
      'an uppercase rendition',
      () => ObjectKeys.hlsRenditionPlaylist(ID, 1, '720P'),
    ],
    [
      'a negative segment index',
      () => ObjectKeys.hlsSegment(ID, 1, '720p', -1),
    ],
    ['a thumbnail path', () => ObjectKeys.thumbnail(ID, 1, '../poster.jpg')],
    [
      'an image extension with a dot',
      () => ObjectKeys.imageVariant(ID, 'thumb', '.png'),
    ],
  ])('rejects %s', (_case, build) => {
    expect(build).toThrow(InvalidObjectKeyError);
  });
});

describe('ObjectKeys and the edge verifier (docs/delivery-token-vectors.json)', () => {
  const { routes } = JSON.parse(
    readFileSync(
      join(process.cwd(), 'docs', 'delivery-token-vectors.json'),
      'utf8',
    ),
  ) as {
    routes: {
      path: string;
      expected: { objectKey: string } | null;
      objectKeys?: [string, ...unknown[]];
    }[];
  };

  it.each(
    routes
      .filter((r) => r.objectKeys)
      .map((r) => [r.path, r.expected!.objectKey, r.objectKeys!] as const),
  )('the edge path %s reads the key ObjectKeys builds', (_path, key, call) => {
    const [fn, ...args] = call;
    const build = ObjectKeys[fn as keyof typeof ObjectKeys] as (
      ...a: unknown[]
    ) => { key: string };
    expect(build(...args).key).toBe(key);
  });
});
