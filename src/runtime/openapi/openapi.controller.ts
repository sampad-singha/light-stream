import { Controller, Get } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  type OpenAPIObject,
} from '@nestjs/swagger';
import { ApiErrorResponses } from '../../common/http/error-response.schema.js';
import { OpenApiDocumentRegistry } from './openapi-document.registry.js';

/**
 * Serves the contract behind the same service auth as every other route. Served by a
 * controller, not `SwaggerModule.setup()`, which bypasses Nest's router and so its guards.
 */
@ApiTags('meta')
@ApiBearerAuth('service-token')
@Controller({ path: 'openapi.json', version: '1' })
export class OpenApiController {
  constructor(private readonly registry: OpenApiDocumentRegistry) {}

  @Get()
  @ApiOperation({
    operationId: 'getOpenApiDocument',
    summary: 'This OpenAPI document (also committed as docs/openapi.json)',
  })
  @ApiOkResponse({ description: 'OpenAPI 3 document' })
  @ApiErrorResponses(401, 403)
  get(): OpenAPIObject {
    return this.registry.get();
  }
}
