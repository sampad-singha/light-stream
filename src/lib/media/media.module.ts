import { Global, Module } from '@nestjs/common';
import { ContentScanner } from '../../common/media/content-scanner.port.js';
import { FileTypeDetector } from '../../common/media/file-type-detector.port.js';
import { ImageProcessor } from '../../common/media/image-processor.port.js';
import { FileTypeLibraryDetector } from './file-type-library-detector.js';
import { NoContentScanner } from './no-content-scanner.js';
import { SharpImageProcessor } from './sharp-image-processor.js';

/**
 * File type detection, image work and the content-scan hook (ADR 019). Imported by
 * `WorkerModule` only.
 */
@Global()
@Module({
  providers: [
    { provide: FileTypeDetector, useClass: FileTypeLibraryDetector },
    { provide: ImageProcessor, useClass: SharpImageProcessor },
    { provide: ContentScanner, useClass: NoContentScanner },
  ],
  exports: [FileTypeDetector, ImageProcessor, ContentScanner],
})
export class MediaModule {}
