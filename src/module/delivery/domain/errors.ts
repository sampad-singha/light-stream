import { DomainError } from '../../../common/errors/domain-error.js';

/** Delivery is allowed only for `ready` assets (README §6). */
export class AssetNotReadyError extends DomainError {
  readonly code = 'ASSET_NOT_READY';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, status: string) {
    super(`Asset ${assetId} is ${status}; delivery needs it ready`);
    this.details = { status };
  }
}

/** The asset has nothing to deliver in this scope (e.g. playing a PDF, viewing a ZIP). */
export class NotDeliverableError extends DomainError {
  readonly code = 'NOT_DELIVERABLE';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(assetId: string, assetType: string, scope: string, why: string) {
    super(
      `Asset ${assetId} (${assetType}) can't be delivered for ${scope}: ${why}`,
    );
    this.details = { assetType, scope };
  }
}

/** No delivery base URL or signing key is configured (503). */
export class DeliveryNotConfiguredError extends DomainError {
  readonly code = 'DELIVERY_NOT_CONFIGURED';

  constructor() {
    super(
      'Delivery isn’t configured here (DELIVERY_BASE_URL, DELIVERY_SIGNING_KEY_ID, DELIVERY_SIGNING_SECRET)',
    );
  }
}

/** No edge deny list is configured, so a block would reach no edge (503). */
export class EdgeDenyListNotConfiguredError extends DomainError {
  readonly code = 'EDGE_DENY_LIST_NOT_CONFIGURED';

  constructor() {
    super('No edge deny list is configured here (EDGE_DENY_LIST)');
  }
}
