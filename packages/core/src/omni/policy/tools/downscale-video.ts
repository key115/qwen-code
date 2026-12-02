/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_downscale_video` ツールの実装。動画を ffmpeg で高さ上限（既定 480p）まで縮小し、
// フレームレートを下げ（既定 10fps）、x264 の固定 CRF（既定 28）で再エンコードする非可逆な劣化ツール。
// 音声はまずストリームコピーを試し、MP4 に入れられないコーデックなら AAC 64k に再エンコードして再試行する
// （2 回の ffmpeg 実行は 1 つのタイムアウト予算を共有）。拡大は決してしない。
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
  formatBytesShort,
  MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
  mediaPolicyToolError,
  mediaPolicyToolFailure,
  mediaPolicyToolSuccess,
  policyOutputFileName,
  resolvePolicyToolTimeoutMs,
  createPolicyToolTimeoutBudget,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';

export const OMNI_DOWNSCALE_VIDEO_TOOL_NAME = ToolNames.OMNI_DOWNSCALE_VIDEO;

/** Fixed-call default parameters (mapping doc §6). （固定呼び出し時の既定パラメータ（マッピング文書 §6）。） */
export const DOWNSCALE_VIDEO_DEFAULTS = {
  maxHeight: 480,
  fps: 10,
  crf: 28,
  preset: 'veryfast',
} as const;

/** x264 presets accepted by the `preset` tunable. （調整項目 `preset` が受け付ける x264 のプリセット一覧。
 * 【補足】左ほど高速・低圧縮、右ほど低速・高圧縮。スキーマの enum に展開して使う。） */
const X264_PRESETS = [
  'ultrafast',
  'superfast',
  'veryfast',
  'faster',
  'fast',
  'medium',
  'slow',
  'slower',
  'veryslow',
] as const;

// 【補足】ツール引数の型。どれも省略時は DOWNSCALE_VIDEO_DEFAULTS が使われる。
export interface DownscaleVideoParams extends MediaPolicyIoParams {
  /** Output height ceiling in pixels (width follows aspect ratio). （出力の高さ上限（ピクセル。幅は縦横比に従う）。） */
  maxHeight?: number;
  /** Output frame rate. （出力フレームレート。） */
  fps?: number;
  /** x264 constant rate factor (higher = smaller/lossier). （x264 の固定レート係数 CRF（大きいほど小さく、劣化も大きい）。） */
  crf?: number;
  /** x264 encoding preset. （x264 のエンコードプリセット。） */
  preset?: string;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  maxHeight: {
    type: 'number',
    description:
      'Output height ceiling in pixels (width follows aspect ratio). Default 480.',
    minimum: 2,
  },
  fps: {
    type: 'number',
    description:
      'Output frame rate. Fractional rates (e.g. 0.5 = one frame every 2s) are supported. Default 10.',
    // Fractional floor: the server-side billing of omni video is per
    // SAMPLED FRAME, so sub-1fps rates are the effective degradation
    // lever for long clips (reactive server-limit fallback ladder).
    //
    // 日本語
    // 小数の下限: omni 動画のサーバー側課金は「サンプリングされたフレーム」単位なので、1fps 未満のレートが
    // 長いクリップに対する実効的な劣化レバーになる（サーバー上限に反応して段階的に落とすフォールバックの梯子）。
    minimum: 0.01,
  },
  crf: {
    type: 'number',
    description:
      'x264 constant rate factor, 0-51 (higher = smaller/lossier). Default 28.',
    minimum: 0,
    maximum: 51,
  },
  preset: {
    type: 'string',
    description: 'x264 encoding preset. Default "veryfast".',
    enum: [...X264_PRESETS],
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['video'],
  outputs: [
    {
      kind: 'media',
      mimeTypes: ['video/mp4'],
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

// 【補足】1 回のダウンスケール呼び出し。OmniDownscaleVideoTool.createInvocation() で生成される。
class DownscaleVideoInvocation extends BaseMediaPolicyToolInvocation<DownscaleVideoParams> {
  constructor(
    params: DownscaleVideoParams,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const maxHeight =
      this.params.maxHeight ?? DOWNSCALE_VIDEO_DEFAULTS.maxHeight;
    return `Downscale ${path.basename(this.params.inputPath)} to ${maxHeight}p`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const maxHeight =
      this.params.maxHeight ?? DOWNSCALE_VIDEO_DEFAULTS.maxHeight;
    const fps = this.params.fps ?? DOWNSCALE_VIDEO_DEFAULTS.fps;
    const crf = this.params.crf ?? DOWNSCALE_VIDEO_DEFAULTS.crf;
    const preset = this.params.preset ?? DOWNSCALE_VIDEO_DEFAULTS.preset;
    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'video',
        signal,
      );
      if (probe.height === undefined) {
        return mediaPolicyToolError(
          `could not determine video height of ${path.basename(this.params.inputPath)}`,
        );
      }

      // Target height computed in JS from the probe (not an ffmpeg scale
      // expression — expression commas need filtergraph escaping and are
      // easy to get subtly wrong): never upscale, and round down to even
      // because libx264 requires even dimensions. `scale=-2:h` rounds the
      // width to even automatically.
      //
      // 日本語
      // 目標の高さは ffmpeg の scale 式ではなく、プローブ結果から JS で計算する（式中のカンマはフィルタグラフの
      // エスケープが必要で、微妙に間違えやすい）: 決して拡大せず、libx264 は偶数の寸法を要求するので偶数に切り下げる。
      // `scale=-2:h` は幅を自動的に偶数へ丸める。
      // 【補足】例: maxHeight 480、元 1080p → 480。元 361p → 360。
      const targetHeight = Math.max(
        2,
        Math.floor(Math.min(maxHeight, probe.height) / 2) * 2,
      );
      const outputPath = path.join(
        this.params.outputDir,
        policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'downscaled',
          extension: '.mp4',
        }),
      );
      // 【補足】音声部分の引数だけを差し替えて ffmpeg 引数列を作るヘルパー（コピー版と AAC 版で共用）。
      const argsFor = (audio: string[]): string[] => [
        '-y',
        '-i',
        this.params.inputPath,
        '-vf',
        `scale=-2:${targetHeight},fps=${fps}`,
        '-c:v',
        'libx264',
        '-crf',
        String(crf),
        '-preset',
        preset,
        ...audio,
        outputPath,
      ];

      // Audio: try stream copy first (free); if the source codec cannot be
      // muxed into mp4 (e.g. pcm, vorbis) ffmpeg fails fast, and the
      // fallback re-encodes to AAC 64k (mapping doc §6: copy→aac 兜底).
      // Both passes share ONE wall-clock budget: the fallback gets only
      // what the failed copy pass left, keeping the invocation within the
      // configured timeout instead of doubling it.
      //
      // 日本語
      // 音声: まずストリームコピー（無料）を試す。元のコーデックが mp4 に多重化できない場合（例: pcm、vorbis）
      // ffmpeg はすぐに失敗し、フォールバックで AAC 64k に再エンコードする（マッピング文書 §6: copy→aac の保険）。
      // 2 回のパスは 1 つの実時間予算を共有する: フォールバックは失敗したコピーパスの残り時間だけを受け取り、
      // 呼び出し全体を設定されたタイムアウト内に保つ（2 倍にしない）。
      // 【補足】`let run` を再代入して、フォールバック後の結果で後続の判定を行う。
      const remainingTimeoutMs = createPolicyToolTimeoutBudget(this.timeoutMs);
      let run = await runFfmpeg(argsFor(['-c:a', 'copy']), {
        signal,
        timeoutMs: remainingTimeoutMs(),
      });
      if (signal.aborted) {
        return mediaPolicyToolError('video downscaling aborted');
      }
      if (run.code !== 0) {
        run = await runFfmpeg(argsFor(['-c:a', 'aac', '-b:a', '64k']), {
          signal,
          timeoutMs: remainingTimeoutMs(),
        });
        if (signal.aborted) {
          return mediaPolicyToolError('video downscaling aborted');
        }
        if (run.code !== 0) {
          return mediaPolicyToolError(
            ffmpegFailureMessage(run, 'downscaling', this.params.inputPath),
          );
        }
      }

      const outputSizeBytes = (await fs.stat(outputPath)).size;
      const originalRate =
        probe.frameRate !== undefined ? Math.round(probe.frameRate) : '?';
      // The loss clause must match the numbers shown next to it: a 360p@8
      // input downscaled for size against the 480p/10fps defaults lowers
      // neither dimension — claiming 分辨率与帧率下降 would contradict the
      // user-visible before/after figures (D8).
      //
      // 日本語
      // 損失節は隣に表示される数値と一致しなければならない: 480p/10fps の既定値に対してサイズ削減のために
      // 縮小した 360p@8 の入力は、どちらの次元も下げない — 「分辨率与帧率下降（解像度とフレームレートの低下）」と
      // 主張すると、ユーザーに見える変換前後の数値と矛盾してしまう（D8）。
      // 【補足】損失文言: '分辨率下降' = 解像度低下、'帧率下降' = フレームレート低下、'重新编码压缩' = 再エンコード圧縮。
      // 開示例: 「原 1080p30/120MB → 480p10/8.2MB，分辨率与帧率下降，细节受损（細部が損なわれた）」。
      const drops = [
        ...(targetHeight < probe.height ? ['分辨率下降'] : []),
        ...(probe.frameRate !== undefined && fps < probe.frameRate
          ? ['帧率下降']
          : []),
      ];
      const lossClause =
        drops.length === 2 ? '分辨率与帧率下降' : (drops[0] ?? '重新编码压缩');
      const disclosure = `原 ${probe.height}p${originalRate}/${formatBytesShort(inputSizeBytes)} → ${targetHeight}p${fps}/${formatBytesShort(outputSizeBytes)}，${lossClause}，细节受损`;

      // 【補足】outputFileName は上の outputPath と同じ引数で再計算している（同じ名前になる）。
      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName: policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'downscaled',
          extension: '.mp4',
        }),
        artifactKind: 'video',
        title: 'Downscaled video',
        mimeType: 'video/mp4',
        sizeBytes: outputSizeBytes,
        disclosure,
      });
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_downscale_video` — lossy video degradation (ffmpeg): scale to a
 * height ceiling, drop the frame rate, re-encode with x264 at a fixed CRF;
 * audio is stream-copied with an AAC 64k fallback (mapping doc §6).
 *
 * 日本語
 * `omni_downscale_video` — 非可逆な動画の劣化（ffmpeg）: 高さの上限まで縮小し、フレームレートを落とし、
 * 固定 CRF の x264 で再エンコードする。音声はストリームコピーし、AAC 64k へのフォールバックを持つ
 * （マッピング文書 §6）。
 */
export class OmniDownscaleVideoTool extends BaseMediaPolicyTool<DownscaleVideoParams> {
  constructor(config: MediaPolicyToolConfigView) {
    super(
      OMNI_DOWNSCALE_VIDEO_TOOL_NAME,
      'DownscaleVideo',
      'Downscales a video to a maximum height and frame rate and re-encodes it, producing a smaller lossy derivative with a disclosure of the degradation.',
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
    params: DownscaleVideoParams,
  ): ToolInvocation<DownscaleVideoParams, ToolResult> {
    return new DownscaleVideoInvocation(
      params,
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
