import { DomainError } from '../../../common/errors/domain-error.js';

export class InvalidStateTransitionError extends DomainError {
  readonly code = 'INVALID_STATE_TRANSITION';

  constructor(
    readonly entity: string,
    readonly id: string,
    readonly from: string,
    readonly to: string,
  ) {
    super(`${entity} ${id} cannot move from ${from} to ${to}`);
  }
}

export class MissingErrorCodeError extends DomainError {
  readonly code = 'MISSING_ERROR_CODE';

  constructor(entity: string, id: string) {
    super(`${entity} ${id} cannot fail without an errorCode`);
  }
}
