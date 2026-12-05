/**
 * What a failed asset's `errorMessage` says (the `asset.processing.failed` webhook, ADR 022):
 * one fixed sentence per `errorCode`, written for Main to show or log. Never the exception's
 * own message, which can name internal paths, keys or hosts.
 */
const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  // The file is the problem (permanent: ADRs 019, 020).
  TYPE_NOT_ALLOWED:
    'The file’s real type is not allowed for this kind of asset.',
  UNSUPPORTED_FILE_TYPE:
    'The file is not in a format the service recognises, or a video has no picture.',
  MACRO_ENABLED_DOCUMENT: 'Documents that contain macros are not accepted.',
  CORRUPT_FILE: 'The file is damaged or cannot be read.',
  IMAGE_DIMENSIONS_TOO_LARGE: 'The image has more pixels than allowed.',
  FILE_TOO_LARGE: 'The file is larger than allowed for this kind of asset.',
  SIZE_MISMATCH:
    'The stored file is not the size that was uploaded; it may have been replaced.',
  DURATION_TOO_LONG: 'The video is longer than allowed.',
  RESOLUTION_TOO_HIGH: 'The video’s resolution is above 4K.',
  // Our side: retrying later may help (ADRs 018, 020).
  INSUFFICIENT_WORKER_DISK:
    'No processing capacity was available for this video; retry later.',
  TRANSCODE_STALLED: 'Encoding the video kept stalling; retry later.',
  PROCESSING_TIMEOUT: 'Processing ran past its time limit on every attempt.',
  PROCESSING_INTERRUPTED: 'Processing was interrupted too many times.',
  PROCESSING_FAILED: 'Processing failed after every retry.',
  PROCESSING_LOST:
    'Processing was lost and restarted too many times; an admin can retry it.',
};

const UNKNOWN_FAILURE = 'Processing failed.';

export function failureMessage(errorCode: string): string {
  return FAILURE_MESSAGES[errorCode] ?? UNKNOWN_FAILURE;
}
