import { Injectable } from '@nestjs/common';
import { Clock } from '../../../common/clock/clock.js';
import {
  DeliveryTokenSigner,
  type DeliveryScope,
} from '../../../common/delivery/delivery-token-signer.port.js';
import { AssetOutputRepository } from '../../asset/application/ports/asset-output.repository.js';
import { AssetRepository } from '../../asset/application/ports/asset.repository.js';
import { UploadSessionRepository } from '../../asset/application/ports/upload-session.repository.js';
import type { Asset } from '../../asset/domain/asset.js';
import { AssetNotFoundError } from '../../asset/domain/errors.js';
import { withExtensionFor } from '../../asset/domain/file-extensions.js';
import { variantName } from '../../asset/domain/file-ready.js';
import {
  downloadUrl,
  playBase,
  playLifetimeMs,
  viewBase,
  VIEW_FILES,
} from '../domain/delivery-urls.js';
import {
  AssetNotReadyError,
  DeliveryNotConfiguredError,
  NotDeliverableError,
} from '../domain/errors.js';
import { DeliverySettings } from './delivery-settings.js';

export interface SessionRequest {
  assetId: string;
  /** Main's random session id, put in the token as `sid`. */
  sessionId?: string;
}

export interface PlaybackSession {
  url: string;
  /** Everything else of this asset version (renditions, thumbnails) is relative to it. */
  baseUrl: string;
  profileVersion: number;
  expiresAt: Date;
}

export interface ViewSession {
  url: string;
  baseUrl: string;
  variants: { name: string; width: number; height: number; url: string }[];
  expiresAt: Date;
}

export interface DownloadSession {
  url: string;
  fileName: string;
  expiresAt: Date;
}

/**
 * The fallback session endpoints (ADR 023 §9): sign a delivery token with the same signer Main
 * uses and return the full URL. Only for `ready` assets. Normally Main signs tokens itself and
 * never calls these.
 */
@Injectable()
export class CreateDeliverySession {
  constructor(
    private readonly assets: AssetRepository,
    private readonly outputs: AssetOutputRepository,
    private readonly uploads: UploadSessionRepository,
    private readonly signer: DeliveryTokenSigner,
    private readonly settings: DeliverySettings,
    private readonly clock: Clock,
  ) {}

  async playback(request: SessionRequest): Promise<PlaybackSession> {
    const baseUrl = this.baseUrl();
    const asset = await this.readyAsset(request.assetId);
    if (asset.type !== 'video' || asset.profileVersion === null) {
      throw new NotDeliverableError(
        asset.id,
        asset.type,
        'play',
        'only videos play',
      );
    }
    const duration = Number(asset.metadata.durationSeconds);
    const { token, expiresAt } = this.sign(
      asset,
      'play',
      playLifetimeMs(
        Number.isFinite(duration) ? duration : undefined,
        this.settings.lifetimes,
      ),
      request.sessionId,
    );
    const base = playBase(baseUrl, asset.id, asset.profileVersion, token);
    return {
      url: `${base}master.m3u8`,
      baseUrl: base,
      profileVersion: asset.profileVersion,
      expiresAt,
    };
  }

  async view(request: SessionRequest): Promise<ViewSession> {
    const baseUrl = this.baseUrl();
    const asset = await this.readyAsset(request.assetId);
    const outputs = await this.outputs.listByAsset(asset.id);
    let file: string;
    if (asset.type === 'image') {
      file = VIEW_FILES.image;
    } else if (
      asset.type === 'video' &&
      asset.profileVersion !== null &&
      outputs.some((o) => o.kind === 'poster')
    ) {
      file = VIEW_FILES.poster(asset.profileVersion);
    } else {
      throw new NotDeliverableError(
        asset.id,
        asset.type,
        'view',
        asset.type === 'video'
          ? 'it has no poster'
          : 'only images and video posters are viewed',
      );
    }
    const { token, expiresAt } = this.sign(
      asset,
      'view',
      this.settings.lifetimes.viewMs,
      request.sessionId,
    );
    const base = viewBase(baseUrl, asset.id, token);
    const variants = outputs
      .filter((o) => o.kind === 'image_variant')
      .map((o) => {
        const name = variantName(o.metadata);
        return {
          name,
          width: Number(o.metadata.width),
          height: Number(o.metadata.height),
          url: `${base}${VIEW_FILES.variant(name)}`,
        };
      })
      .sort((a, b) => a.width - b.width);
    return { url: `${base}${file}`, baseUrl: base, variants, expiresAt };
  }

  async download(
    request: SessionRequest & { fileName?: string },
  ): Promise<DownloadSession> {
    const baseUrl = this.baseUrl();
    const asset = await this.readyAsset(request.assetId);
    if (asset.type === 'video') {
      throw new NotDeliverableError(
        asset.id,
        asset.type,
        'download',
        'videos are played, not downloaded',
      );
    }
    const fileName = request.fileName ?? (await this.displayName(asset));
    const { token, expiresAt } = this.sign(
      asset,
      'download',
      this.settings.lifetimes.downloadMs,
      request.sessionId,
    );
    return {
      url: downloadUrl(baseUrl, asset.id, token, fileName),
      fileName,
      expiresAt,
    };
  }

  private baseUrl(): string {
    const baseUrl = this.settings.baseUrl;
    if (!baseUrl || !this.signer.enabled)
      throw new DeliveryNotConfiguredError();
    return baseUrl;
  }

  private async readyAsset(assetId: string): Promise<Asset> {
    const asset = await this.assets.findById(assetId);
    if (!asset) throw new AssetNotFoundError(assetId);
    if (asset.status !== 'ready')
      throw new AssetNotReadyError(asset.id, asset.status);
    return asset;
  }

  /** The uploaded name, with the extension of the real type (`notes.pdf` that is a DOCX → `notes.docx`). */
  private async displayName(asset: Asset): Promise<string> {
    const session = await this.uploads.findByAssetId(asset.id);
    const name = session?.fileName ?? asset.id;
    return asset.detectedContentType
      ? withExtensionFor(name, asset.detectedContentType)
      : name;
  }

  private sign(
    asset: Asset,
    scope: DeliveryScope,
    lifetimeMs: number,
    sessionId: string | undefined,
  ): { token: string; expiresAt: Date } {
    // Whole seconds, as in the token.
    const expiresAt = new Date(
      Math.floor((this.clock.now().getTime() + lifetimeMs) / 1000) * 1000,
    );
    const token = this.signer.sign({
      assetId: asset.id,
      scope,
      ...(scope === 'play' && asset.profileVersion !== null
        ? { profileVersion: asset.profileVersion }
        : {}),
      expiresAt,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    return { token, expiresAt };
  }
}
