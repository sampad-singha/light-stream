import { attachmentRequestSchema } from './asset-http.schemas.js';

describe('attachmentRequestSchema', () => {
  it.each([
    [{ refType: 'section_video', refId: 812 }, '812'],
    [{ refType: 'section_video', refId: '812' }, '812'],
    [
      {
        refType: 'course.cover',
        refId: '9f1c2a9e-4b7d-4f61-9d0c-5e2b8a7c3d11',
      },
      '9f1c2a9e-4b7d-4f61-9d0c-5e2b8a7c3d11',
    ],
    [{ refType: 'lesson-file', refId: 'crs_42:item_7' }, 'crs_42:item_7'],
  ])('accepts %j, with the id as text', (body, refId) => {
    expect(attachmentRequestSchema.parse(body)).toEqual({
      refType: body.refType,
      refId,
    });
  });

  it.each([
    {},
    { refType: 'section_video' },
    { refType: 'Section_Video', refId: 1 },
    { refType: '1section', refId: 1 },
    { refType: 'section_video', refId: -1 },
    { refType: 'section_video', refId: 1.5 },
    { refType: 'section_video', refId: '' },
    { refType: 'section_video', refId: 'has space' },
    { refType: 'section_video', refId: 'x'.repeat(129) },
    { refType: 'section_video', refId: 1, extra: true },
  ])('refuses %j', (body) => {
    expect(attachmentRequestSchema.safeParse(body).success).toBe(false);
  });
});
