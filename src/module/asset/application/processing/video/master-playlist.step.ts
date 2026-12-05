import { Injectable } from '@nestjs/common';
import { Clock } from '../../../../../common/clock/clock.js';
import { IdGenerator } from '../../../../../common/id/id-generator.js';
import { StoragePort } from '../../../../../common/storage/storage.port.js';
import type { AssetOutput } from '../../../domain/asset-output.js';
import { buildMasterPlaylist } from '../../../domain/hls.js';
import { ObjectKeys } from '../../../domain/object-keys.js';
import { AssetOutputRepository } from '../../ports/asset-output.repository.js';
import { ProcessingTaskRepository } from '../../ports/processing-task.repository.js';
import {
  STEPS,
  type PipelineStep,
  type StepCommit,
  type StepContext,
} from '../pipeline-step.js';
import { rate } from './frame-rate.js';
import { AUDIO_RENDITION } from './run-video-task.js';

/**
 * Writes the HLS master playlist from what the renditions measured (ADR 021), and records
 * the playable outputs: the master, each rendition's playlist and the audio playlist. Every
 * URI in it is relative (`720p/index.m3u8`). Writing it again on a retry is harmless.
 */
@Injectable()
export class MasterPlaylistStep implements PipelineStep {
  readonly name = STEPS.masterPlaylist;

  constructor(
    private readonly tasks: ProcessingTaskRepository,
    private readonly storage: StoragePort,
    private readonly outputs: AssetOutputRepository,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async run({ asset, run }: StepContext): Promise<StepCommit> {
    const version = asset.profileVersion;
    if (version === null)
      throw new Error(`Asset ${asset.id} has no profile version`);
    const tasks = await this.tasks.listByJob(run.jobId);
    const renditions = tasks.filter((t) => t.kind === 'rendition');
    const audioTask = tasks.find((t) => t.kind === 'audio');
    const result = (r: Readonly<Record<string, unknown>> | null) => r ?? {};

    const master = buildMasterPlaylist({
      variants: renditions.map((t) => {
        const r = result(t.result);
        return {
          uri: `${t.name}/index.m3u8`,
          width: Number(r.width),
          height: Number(r.height),
          frameRate: rate(String(r.frameRate)),
          codecs: String(r.codecs),
          peakBitrate: Number(r.peakBitrate),
          averageBitrate: Number(r.averageBitrate),
        };
      }),
      audio: audioTask
        ? {
            uri: `${AUDIO_RENDITION}/index.m3u8`,
            codecs: String(result(audioTask.result).codecs),
            channels: Number(result(audioTask.result).channels),
            peakBitrate: Number(result(audioTask.result).peakBitrate),
            averageBitrate: Number(result(audioTask.result).averageBitrate),
          }
        : null,
    });
    const location = ObjectKeys.hlsMaster(asset.id, version);
    await this.storage.putObject({
      ...location,
      body: master,
      contentType: 'application/vnd.apple.mpegurl',
    });

    const now = this.clock.now();
    const output = (
      kind: AssetOutput['kind'],
      objectKey: string,
      metadata: Record<string, unknown>,
    ): AssetOutput => ({
      id: this.ids.generate('out'),
      assetId: asset.id,
      kind,
      objectKey,
      profileVersion: version,
      metadata,
      createdAt: now,
    });
    const outputs = [
      output('hls_master', location.key, {}),
      ...renditions.map((t) => {
        const r = result(t.result);
        return output(
          'hls_rendition',
          ObjectKeys.hlsRenditionPlaylist(asset.id, version, t.name).key,
          {
            name: t.name,
            width: r.width,
            height: r.height,
            averageBitrate: r.averageBitrate,
            peakBitrate: r.peakBitrate,
          },
        );
      }),
      ...(audioTask
        ? [
            output(
              'audio',
              ObjectKeys.hlsRenditionPlaylist(
                asset.id,
                version,
                AUDIO_RENDITION,
              ).key,
              {
                averageBitrate: result(audioTask.result).averageBitrate,
                channels: result(audioTask.result).channels,
              },
            ),
          ]
        : []),
    ];
    return () => this.outputs.addMany(outputs);
  }
}
