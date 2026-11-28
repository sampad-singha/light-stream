import {
  InvalidObjectKeyError,
  ObjectKeys,
  safeFileName,
} from './object-keys.js';

const ID = 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW';

describe('ObjectKeys', () => {
  it('lays out originals in the originals bucket', () => {
    expect(ObjectKeys.original(ID)).toEqual({
      bucket: 'originals',
      key: `originals/${ID}/source`,
    });
    expect(ObjectKeys.originalsPrefix(ID)).toEqual({
      bucket: 'originals',
      prefix: `originals/${ID}/`,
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

  it('lays out documents and image variants', () => {
    expect(ObjectKeys.documentFile(ID, 'Week 1 Notes.PDF')).toEqual({
      bucket: 'outputs',
      key: `outputs/${ID}/file/Week_1_Notes.pdf`,
    });
    expect(ObjectKeys.imageVariant(ID, 'thumb_320', 'webp').key).toBe(
      `outputs/${ID}/images/thumb_320.webp`,
    );
    expect(ObjectKeys.outputsPrefix(ID).prefix).toBe(`outputs/${ID}/`);
  });

  it.each([
    [
      'an asset id without its prefix',
      () => ObjectKeys.original('01JDQ8Z5K3M4N5P6Q7R8S9T0VW'),
    ],
    ['an asset id with a path', () => ObjectKeys.original('ast_../../etc')],
    [
      'an upload id as asset id',
      () => ObjectKeys.original('upl_01JDQ8Z5K3M4N5P6Q7R8S9T0VW'),
    ],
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

describe('safeFileName', () => {
  it.each([
    ['My Report (final).PDF', 'My_Report_final.pdf'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\me\\slides.pptx', 'slides.pptx'],
    ['résumé.docx', 'resume.docx'],
    ['файл.pdf', 'file.pdf'],
    ['.env', 'env'],
    ['no-extension', 'no-extension'],
    ['   ', 'file'],
    ['archive.tar.gz', 'archive.tar.gz'],
    ['weird.ext!!!', 'weird.ext'],
  ])('%s → %s', (input, expected) => {
    expect(safeFileName(input)).toBe(expected);
  });

  it('caps the stem at 100 characters and keeps the extension', () => {
    const result = safeFileName(`${'a'.repeat(300)}.pdf`);

    expect(result).toBe(`${'a'.repeat(100)}.pdf`);
  });
});
