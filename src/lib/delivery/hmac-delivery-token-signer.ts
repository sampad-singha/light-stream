import { Injectable } from '@nestjs/common';
import {
  DeliveryTokenSigner,
  type DeliveryGrant,
} from '../../common/delivery/delivery-token-signer.port.js';
import { signDeliveryToken } from './delivery-token.js';

/** The current delivery signing key, from `DELIVERY_SIGNING_*` config. */
export abstract class DeliverySigningKey {
  /** Unset: signing is disabled. */
  abstract readonly keyId: string | undefined;
  abstract readonly secret: string | undefined;
}

/** Signs v1 delivery tokens (ADR 023) with the one current key. */
@Injectable()
export class HmacDeliveryTokenSigner extends DeliveryTokenSigner {
  constructor(private readonly key: DeliverySigningKey) {
    super();
  }

  get enabled(): boolean {
    return this.key.keyId !== undefined && this.key.secret !== undefined;
  }

  sign(grant: DeliveryGrant): string {
    const { keyId, secret } = this.key;
    if (keyId === undefined || secret === undefined) {
      throw new Error('No delivery signing key is configured');
    }
    if (grant.scope === 'play' && grant.profileVersion === undefined) {
      throw new Error('A play token needs the profile version');
    }
    return signDeliveryToken(
      {
        aid: grant.assetId,
        scp: grant.scope,
        ...(grant.scope === 'play' ? { pv: grant.profileVersion } : {}),
        // Rounded down: a token never outlives what was asked for.
        exp: Math.floor(grant.expiresAt.getTime() / 1000),
        kid: keyId,
        ...(grant.sessionId === undefined ? {} : { sid: grant.sessionId }),
      },
      secret,
    );
  }
}
