import { hostname } from 'node:os';
import {
  resourceFromAttributes,
  type Resource,
} from '@opentelemetry/resources';
import type { TelemetrySettings } from './telemetry-settings.js';

/** The OpenTelemetry resource both signals share: the same fields the logs carry. */
export function telemetryResource(settings: TelemetrySettings): Resource {
  return resourceFromAttributes({
    'service.name': settings.service.name,
    'service.namespace': 'course-academy',
    'service.version': settings.service.version,
    'service.instance.id': `${hostname()}:${process.pid}`,
    'deployment.environment': settings.service.environment,
    // The newer semantic-conventions name of the same thing.
    'deployment.environment.name': settings.service.environment,
  });
}
