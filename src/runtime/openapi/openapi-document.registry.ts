import { Injectable } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';

/** Holds the document built at startup, once routes, prefix and versioning are final. */
@Injectable()
export class OpenApiDocumentRegistry {
  private document?: OpenAPIObject;

  set(document: OpenAPIObject): void {
    this.document = document;
  }

  get(): OpenAPIObject {
    if (!this.document)
      throw new Error('The OpenAPI document was not built at startup');
    return this.document;
  }
}
