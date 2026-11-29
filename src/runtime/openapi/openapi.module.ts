import { Module } from '@nestjs/common';
import { OpenApiController } from './openapi.controller.js';
import { OpenApiDocumentRegistry } from './openapi-document.registry.js';

@Module({
  controllers: [OpenApiController],
  providers: [OpenApiDocumentRegistry],
})
export class OpenApiModule {}
