/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_downsample_audio` ツールの実装。音声を ffmpeg で低ビットレート・
// 低サンプルレート・少ないチャンネル数の AAC（.m4a）に再エンコードし、サイズを小さくする非可逆な劣化ツール。
// 各目標値は元音声の値を超えないよう制限（clamp）し、「アップサンプリング」で逆に大きくなることを防ぐ。
// 開示テキストには実際に起きた損失（高域の欠落、チャンネル合成など）だけを書く（決定事項 D8 の正確性）。
// 共通基盤は media-policy-tool.ts、ffmpeg/ffprobe は packages/core/src/omni/ffmpeg.ts。登録は config.ts。

import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  MediaPolicyToolDescriptor,
  ToolInvocation,
  ToolResult,
} from '../../../tools/tools.js';
import { Kind } from '../../../tools/tools.js';
import { ToolNames } from '../../../tools/tool-names.js';
import { probeMediaMetadata, runFfmpeg } from '../../ffmpeg.js';
import {
  assertMediaPolicyIo,
  BaseMediaPolicyTool,
  ffmpegFailureMessage,
  BaseMediaPolicyToolInvocation,
  describeChannels,
  formatBytesShort,
  MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
  mediaPolicyToolError,
  mediaPolicyToolFailure,
  mediaPolicyToolSuccess,
  policyOutputFileName,
  resolvePolicyToolTimeoutMs,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';

export const OMNI_DOWNSAMPLE_AUDIO_TOOL_NAME = ToolNames.OMNI_DOWNSAMPLE_AUDIO;

/** Fixed-call default parameters (mapping doc §6). （固定呼び出し時の既定パラメータ（マッピング文書 §6）。
 * 【補足】既定は 64kbps / 16kHz / モノラル — 音声理解には十分で、サイズを大きく削減できる値。） */
export const DOWNSAMPLE_AUDIO_DEFAULTS = {
  bitrateKbps: 64,
  sampleRateHz: 16_000,
  channels: 1,
} as const;

// 【補足】ツール引数の型。どれも省略時は DOWNSAMPLE_AUDIO_DEFAULTS が使われる。
export interface DownsampleAudioParams extends MediaPolicyIoParams {
  /** Output bit rate in kbit/s. （出力ビットレート（kbit/s）。） */
  bitrateKbps?: number;
  /** Output sample rate in Hz. （出力サンプルレート（Hz）。） */
  sampleRateHz?: number;
  /** Output channel count. （出力チャンネル数。） */
  channels?: number;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  bitrateKbps: {
    type: 'number',
    description: 'Output bit rate in kbit/s. Default 64.',
    minimum: 8,
  },
  sampleRateHz: {
    type: 'number',
    description: 'Output sample rate in Hz. Default 16000.',
    minimum: 8000,
  },
  channels: {
    type: 'number',
    description: 'Output channel count. Default 1 (mono).',
    minimum: 1,
    maximum: 2,
  },
} as const;

// 【補足】メディアポリシー記述子: 入力は音声、出力は audio/mp4 のメディア（非可逆・必須）と開示テキスト。
const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['audio'],
  outputs: [
    {
      kind: 'media',
      mimeTypes: ['audio/mp4'],
      required: true,
      lossy: true,
    },
    { kind: 'text', role: 'disclosure', required: true },
  ],
  settingsSchema: {
    type: 'object',
    properties: TUNABLE_SCHEMA_PROPERTIES,
    additionalProperties: false,
  },
};

// 【補足】1 回のダウンサンプル呼び出し。OmniDownsampleAudioTool.createInvocation() で生成される。
class DownsampleAudioInvocation extends BaseMediaPolicyToolInvocation<DownsampleAudioParams> {
  constructor(
    params: DownsampleAudioParams,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const bitrateKbps =
      this.params.bitrateKbps ?? DOWNSAMPLE_AUDIO_DEFAULTS.bitrateKbps;
    return `Downsample ${path.basename(this.params.inputPath)} to ${bitrateKbps}kbps`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const requestedBitrateKbps =
      this.params.bitrateKbps ?? DOWNSAMPLE_AUDIO_DEFAULTS.bitrateKbps;
    const requestedSampleRateHz =
      this.params.sampleRateHz ?? DOWNSAMPLE_AUDIO_DEFAULTS.sampleRateHz;
    const requestedChannels =
      this.params.channels ?? DOWNSAMPLE_AUDIO_DEFAULTS.channels;
    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'audio',
        signal,
      );

      // Never "upsample": clamp each target to the probed source (same
      // guard as downsample-image's withoutEnlargement and
      // downscale-video's Math.min against probe.height). Without the
      // clamp, a source already below the targets re-encodes into a
      // LARGER derivative that the transport guard counts as progress,
      // under a disclosure claiming losses that never happened.
      //
      // 日本語
      // 決して「アップサンプリング」しない: 各目標値をプローブした元の値で制限する（downsample-image の
      // withoutEnlargement や、downscale-video の probe.height に対する Math.min と同じガード）。この制限が
      // ないと、すでに目標値を下回る元音声が「より大きい」派生物に再エンコードされ、それを転送ガードは前進と
      // 数えてしまい、しかも開示テキストは起きてもいない損失を主張することになる。
      // 【補足】ffprobe の bitRate は bit/s 単位なので /1000 で kbps に換算している。
      const bitrateKbps =
        probe.bitRate !== undefined
          ? Math.min(requestedBitrateKbps, Math.ceil(probe.bitRate / 1000))
          : requestedBitrateKbps;
      const sampleRateHz =
        probe.sampleRateHz !== undefined
          ? Math.min(requestedSampleRateHz, probe.sampleRateHz)
          : requestedSampleRateHz;
      const channels =
        probe.channels !== undefined
          ? Math.min(requestedChannels, probe.channels)
          : requestedChannels;

      const outputPath = path.join(
        this.params.outputDir,
        policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'downsampled',
          extension: '.m4a',
        }),
      );
      const run = await runFfmpeg(
        [
          '-y',
          '-i',
          this.params.inputPath,
          // Audio-only output: a cover-art video stream would otherwise be
          // carried along (and can even fail the m4a mux).
          // （音声のみを出力する: そうしないとカバーアートの映像ストリームが一緒に運ばれてしまう
          // （m4a への多重化（mux）を失敗させることさえある）。）
          '-vn',
          '-c:a',
          'aac',
          '-b:a',
          `${bitrateKbps}k`,
          '-ar',
          String(sampleRateHz),
          '-ac',
          String(channels),
          outputPath,
        ],
        { signal, timeoutMs: this.timeoutMs },
      );
      // 【補足】runFfmpeg は reject しないため、中断 → 終了コードの順で明示的に確認する。
      if (signal.aborted) {
        return mediaPolicyToolError('audio downsampling aborted');
      }
      if (run.code !== 0) {
        return mediaPolicyToolError(
          ffmpegFailureMessage(run, 'downsampling', this.params.inputPath),
        );
      }

      const outputSizeBytes = (await fs.stat(outputPath)).size;
      const originalBitrate =
        probe.bitRate !== undefined
          ? `${Math.round(probe.bitRate / 1000)}kbps`
          : formatBytesShort(inputSizeBytes);
      const originalRate =
        probe.sampleRateHz !== undefined
          ? `/${Math.round(probe.sampleRateHz / 1000)}kHz`
          : '';
      // D8 accuracy: only claim the losses that actually happened. A
      // sample-rate or bit-rate drop removes high-frequency detail; a
      // channel drop merges the stereo image; and when the clamps left
      // every parameter at the source's own values the only change is
      // the lossy re-encode itself.
      //
      // 日本語
      // D8 の正確性: 実際に起きた損失だけを主張する。サンプルレートやビットレートの低下は高周波の細部を
      // 失わせ、チャンネル数の低下はステレオ像を 1 つに合成する。制限の結果すべてのパラメータが元の値のままなら、
      // 変化は非可逆な再エンコードそのものだけである。
      // 【補足】損失文言（中国語）: '高频细节丢失' = 高域の細部が失われた、'声道合并' = チャンネルを合成、
      // '重新编码压缩' = 再エンコードによる圧縮。開示例: 「原 320kbps/44kHz 立体声 → 64kbps/16kHz 单声道，
      // 高频细节丢失，声道合并」。
      const drops: string[] = [];
      if (
        (probe.bitRate !== undefined &&
          bitrateKbps < Math.ceil(probe.bitRate / 1000)) ||
        (probe.sampleRateHz !== undefined && sampleRateHz < probe.sampleRateHz)
      ) {
        drops.push('高频细节丢失');
      }
      if (probe.channels !== undefined && channels < probe.channels) {
        drops.push('声道合并');
      }
      const lossNote = drops.length > 0 ? drops.join('，') : '重新编码压缩';
      const disclosure = `原 ${originalBitrate}${originalRate}${describeChannels(probe.channels)} → ${bitrateKbps}kbps/${Math.round(sampleRateHz / 1000)}kHz${describeChannels(channels)}，${lossNote}`;

      // 【補足】outputFileName は上の outputPath と同じ引数で再計算している（同じ名前になる純粋関数）。
      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName: policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'downsampled',
          extension: '.m4a',
        }),
        artifactKind: 'audio',
        title: 'Downsampled audio',
        mimeType: 'audio/mp4',
        sizeBytes: outputSizeBytes,
        disclosure,
      });
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_downsample_audio` — lossy audio degradation (ffmpeg): re-encode
 * to AAC at a low bit rate, sample rate, and channel count (mapping doc
 * §6).
 *
 * 日本語
 * `omni_downsample_audio` — 非可逆な音声の劣化（ffmpeg）: 低いビットレート、サンプルレート、チャンネル数の
 * AAC に再エンコードする（マッピング文書 §6）。
 */
export class OmniDownsampleAudioTool extends BaseMediaPolicyTool<DownsampleAudioParams> {
  constructor(config: MediaPolicyToolConfigView) {
    super(
      OMNI_DOWNSAMPLE_AUDIO_TOOL_NAME,
      'DownsampleAudio',
      'Downsamples an audio file to a lower bit rate, sample rate, and channel count, producing a smaller lossy derivative with a disclosure of the degradation.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          ...MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
          ...TUNABLE_SCHEMA_PROPERTIES,
        },
        required: ['outputDir'],
        additionalProperties: false,
      },
      config,
    );
  }

  override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
    return DESCRIPTOR;
  }

  // 【補足】呼び出しごとにタイムアウトを解決して Invocation を作る。
  protected createInvocation(
    params: DownsampleAudioParams,
  ): ToolInvocation<DownsampleAudioParams, ToolResult> {
    return new DownsampleAudioInvocation(
      params,
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
