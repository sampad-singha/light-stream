import type { AssetWithOutputs } from '../../application/asset-queries.js';
import type { AssetView } from './asset-http.schemas.js';

/** Domain → response. Object keys never leave the service: only output kinds are exposed. */
export function toAssetView({
  asset,
  outputs,
  referenceCount,
}: AssetWithOutputs): AssetView {
  return {
    assetId: asset.id,
    type: asset.type,
    status: asset.status,
    version: asset.version,
    attached: referenceCount > 0,
    referenceCount,
    errorCode: asset.errorCode,
    detectedContentType: asset.detectedContentType,
    profileVersion: asset.profileVersion,
    metadata: { ...asset.metadata },
    outputs: outputs.map((o) => ({
      kind: o.kind,
      profileVersion: o.profileVersion,
    })),
    createdAt: asset.createdAt.toISOString(),
    updatedAt: asset.updatedAt.toISOString(),
  };
}
