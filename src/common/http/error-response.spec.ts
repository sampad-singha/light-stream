import {
  BadRequestException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { ConcurrencyConflictError } from '../errors/domain-error.js';
import { ObjectNotFoundError } from '../storage/storage.errors.js';
import {
  AssetNotFoundError,
  IncompleteUploadError,
  InvalidPartNumberError,
  MissingErrorCodeError,
  UploadExpiredError,
  UploadNotFoundError,
  UploadTooLargeError,
} from '../../module/asset/domain/errors.js';
import { ApiError } from './api-error.js';
import { toApiError, toErrorResponse } from './error-response.js';

const CID = 'corr-1';

describe('toErrorResponse', () => {
  it('renders an ApiError as-is, with details', () => {
    const error = new ApiError(
      400,
      'VALIDATION_FAILED',
      'Request validation failed',
      {
        issues: [{ path: 'assetIds.0', message: 'bad' }],
      },
    );

    expect(toErrorResponse(error, CID)).toEqual({
      status: 400,
      body: {
        errorCode: 'VALIDATION_FAILED',
        message: 'Request validation failed',
        correlationId: CID,
        details: { issues: [{ path: 'assetIds.0', message: 'bad' }] },
      },
    });
  });

  it('keeps the errorCode a third-party HttpException carries, upper-cased', () => {
    const error = new HttpException(
      { errorCode: 'missing_credentials', message: 'Unauthorized' },
      401,
    );

    expect(toErrorResponse(error, CID).body).toMatchObject({
      errorCode: 'MISSING_CREDENTIALS',
      message: 'Unauthorized',
    });
  });

  it('derives a code from the status when an HttpException has none', () => {
    expect(
      toErrorResponse(new NotFoundException('Cannot GET /x'), CID),
    ).toEqual({
      status: 404,
      body: {
        errorCode: 'NOT_FOUND',
        message: 'Cannot GET /x',
        correlationId: CID,
      },
    });
    expect(
      toErrorResponse(new BadRequestException(['a', 'b']), CID).body.message,
    ).toBe('a; b');
  });

  it.each([
    [new AssetNotFoundError('ast_x'), 404, 'ASSET_NOT_FOUND'],
    [new ObjectNotFoundError('outputs', 'k'), 404, 'OBJECT_NOT_FOUND'],
    [
      new ConcurrencyConflictError('Asset', 'ast_x', 3),
      409,
      'CONCURRENCY_CONFLICT',
    ],
  ])('maps %s to its status and code', (error, status, errorCode) => {
    expect(toErrorResponse(error, CID)).toMatchObject({
      status,
      body: { errorCode },
    });
  });

  it('answers a generic 500 for anything else, without leaking the message', () => {
    expect(toErrorResponse(new Error('db password is hunter2'), CID)).toEqual({
      status: 500,
      body: {
        errorCode: 'INTERNAL_ERROR',
        message: 'Internal server error',
        correlationId: CID,
      },
    });
  });
});

describe('domain errors with details (upload sessions)', () => {
  it('renders the details a domain error carries', () => {
    const error = new UploadTooLargeError('image', 60, 50);

    expect(toErrorResponse(error, CID)).toEqual({
      status: 422,
      body: {
        errorCode: 'UPLOAD_TOO_LARGE',
        message: error.message,
        correlationId: CID,
        details: { assetType: 'image', sizeBytes: 60, maxSizeBytes: 50 },
      },
    });
  });

  it.each([
    [new UploadNotFoundError('upl_1'), 404],
    [new UploadExpiredError('upl_1'), 409],
    [new IncompleteUploadError('upl_1', 'parts missing'), 409],
    [new InvalidPartNumberError([4], 3), 400],
  ])('maps %s to %i', (error, status) => {
    expect(toErrorResponse(error, CID).status).toBe(status);
  });

  it('turns a 4xx domain error into the ApiError the filter renders', () => {
    const apiError = toApiError(new UploadTooLargeError('image', 60, 50));

    expect(apiError).toBeInstanceOf(ApiError);
    expect(apiError?.getStatus()).toBe(422);
    expect(apiError?.getResponse()).toMatchObject({
      errorCode: 'UPLOAD_TOO_LARGE',
      details: { maxSizeBytes: 50 },
    });
  });

  it('keeps a 5xx domain error (a bug) out of ApiError', () => {
    expect(toApiError(new MissingErrorCodeError('Asset', 'ast_1'))).toBeNull();
  });
});
