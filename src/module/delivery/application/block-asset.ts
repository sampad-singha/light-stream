import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import { EdgeDenyList } from '../../../common/edge/edge-deny-list.port.js';
import { AssetRepository } from '../../asset/application/ports/asset.repository.js';
import { AssetNotFoundError } from '../../asset/domain/errors.js';
import { EdgeDenyListNotConfiguredError } from '../domain/errors.js';
import { DeliverySettings } from './delivery-settings.js';

/**
 * Admin block (ADR 023 §10): puts the asset on the edge's deny list, so every edge refuses it
 * within about a minute, whatever tokens are out. The entry expires after
 * `EDGE_DENY_LIST_TTL` (at least the longest token lifetime), by which time Main has stopped
 * issuing tokens for it. Blocking again extends it.
 */
@Injectable()
export class BlockAsset {
  private readonly logger = new Logger(BlockAsset.name);

  constructor(
    private readonly assets: AssetRepository,
    private readonly denyList: EdgeDenyList,
    private readonly settings: DeliverySettings,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    assetId: string;
    reason?: string;
    /** The service token's subject, for the entry and the audit log. */
    blockedBy: string;
  }): Promise<{ assetId: string; blockedUntil: Date }> {
    const asset = await this.assets.findById(input.assetId);
    if (!asset) throw new AssetNotFoundError(input.assetId);
    if (!this.denyList.enabled) throw new EdgeDenyListNotConfiguredError();

    const at = this.clock.now();
    await this.denyList.block({
      assetId: asset.id,
      ttlMs: this.settings.denyListTtlMs,
      blockedBy: input.blockedBy,
      at,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    const blockedUntil = new Date(at.getTime() + this.settings.denyListTtlMs);
    this.logger.warn(
      `Asset ${asset.id} blocked at the edge until ${blockedUntil.toISOString()} by ${input.blockedBy}${input.reason ? `: ${input.reason}` : ''}`,
    );
    return { assetId: asset.id, blockedUntil };
  }
}
