/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_convert_image` ツールの実装。画像を sharp で JPEG/PNG/WEBP に再エンコード
// （形式変換）する。EXIF の向きはピクセルに焼き込み、メタデータは除去される。リサイズはしない
// （それは downsample-image.ts の仕事）。アニメーション画像は ffprobe と sharp の 2 段階で検出して拒否する。
// 開示テキストには元形式と変換先、失われたもの（メタデータ、JPEG なら透明チャンネル）を記載する。
// 共通基盤は media-policy-tool.ts、sharp の遅延ロードは sharp-module.ts。登録は packages/core/src/config/config.ts。

import path from 'node:path';
import type {
  MediaPolicyToolDescriptor,
  ToolInvocation,
  ToolResult,
} from '../../../tools/tools.js';
import { Kind } from '../../../tools/tools.js';
import { ToolNames } from '../../../tools/tool-names.js';
import { probeMediaMetadata } from '../../ffmpeg.js';
import {
  assertMediaPolicyIo,
  BaseMediaPolicyTool,
  BaseMediaPolicyToolInvocation,
  formatBytesShort,
  MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
  mediaPolicyToolError,
  mediaPolicyToolFailure,
  mediaPolicyToolSuccess,
  policyOutputFileName,
  resolvePolicyToolTimeoutMs,
  sharpTimeoutSeconds,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';
import { loadSharp, type SharpPipeline } from './sharp-module.js';

export const OMNI_CONVERT_IMAGE_TOOL_NAME = ToolNames.OMNI_CONVERT_IMAGE;

/** Fixed-call default parameters (mapping doc §6.1). （固定呼び出し時の既定パラメータ（マッピング文書 §6.1）。） */
export const CONVERT_IMAGE_DEFAULTS = {
  format: 'jpeg',
  quality: 90,
} as const;

// 【補足】変換先形式ごとの情報: 拡張子・MIME・ラベル、開示用の損失説明、sharp パイプラインへのエンコード設定。
interface OutputFormat {
  /** Output extension, with the leading dot. （先頭のドットを含む出力拡張子。） */
  extension: string;
  mimeType: string;
  label: string;
  /** The disclosure's loss clause for this target format, given the
   * probed input codec (undefined when the probe could not tell).
   * （プローブで得た入力コーデックを踏まえた、この変換先形式についての開示テキストの「損失」節
   * （プローブで判別できなかった場合 inputCodec は undefined）。） */
  lossNote(inputCodec: string | undefined): string;
  encode(pipeline: SharpPipeline, quality: number): SharpPipeline;
}

/** Probed codecs whose format can structurally carry an alpha channel —
 * the only sources for which a JPEG target's disclosure may assert
 * 透明通道丢弃 (a JPEG→JPEG re-encode cannot lose what never existed).
 * （プローブしたコーデックのうち、形式の構造上アルファ（透明）チャンネルを持ちうるもの — JPEG への変換時に
 * 開示テキストが「透明通道丢弃（透明チャンネル破棄）」と断言してよいのはこれらの元形式だけ
 * （JPEG→JPEG の再エンコードは、もともと存在しないものを失うことはできない）。） */
const ALPHA_CAPABLE_CODECS = new Set(['png', 'webp', 'gif', 'tiff']);

// 【補足】損失説明（中国語）: '透明通道（如有）与元数据丢弃' = 透明チャンネル（あれば）とメタデータを破棄、
// '透明通道与元数据丢弃' = 透明チャンネルとメタデータを破棄、'元数据丢弃' = メタデータを破棄。
// png は可逆なので quality を使わない。
const OUTPUT_FORMATS: Record<string, OutputFormat> = {
  jpeg: {
    extension: '.jpg',
    mimeType: 'image/jpeg',
    label: 'JPEG',
    lossNote: (codec) =>
      codec === undefined
        ? '透明通道（如有）与元数据丢弃'
        : ALPHA_CAPABLE_CODECS.has(codec)
          ? '透明通道与元数据丢弃'
          : '元数据丢弃',
    encode: (p, quality) => p.jpeg({ quality }),
  },
  png: {
    extension: '.png',
    mimeType: 'image/png',
    label: 'PNG',
    lossNote: () => '元数据丢弃',
    encode: (p) => p.png(),
  },
  webp: {
    extension: '.webp',
    mimeType: 'image/webp',
    label: 'WEBP',
    lossNote: () => '元数据丢弃',
    encode: (p, quality) => p.webp({ quality }),
  },
};

/** ffprobe codec → human format label for the disclosure's "原 X" part. （ffprobe のコーデック名 → 開示テキストの「原 X（元の X）」部分に使う人間向けの形式ラベル。） */
const CODEC_LABELS: Record<string, string> = {
  mjpeg: 'JPEG',
  jpeg: 'JPEG',
  png: 'PNG',
  webp: 'WEBP',
  gif: 'GIF',
  bmp: 'BMP',
  tiff: 'TIFF',
};

// 【補足】ツール引数の型。format は文字列リテラルのユニオン型。
export interface ConvertImageParams extends MediaPolicyIoParams {
  /** Target format. （変換先の形式。） */
  format?: 'jpeg' | 'png' | 'webp';
  /** Quality factor (1-100) for jpeg/webp; ignored for png. （jpeg/webp の品質係数（1〜100）。png では無視される。） */
  quality?: number;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  format: {
    type: 'string',
    enum: ['jpeg', 'png', 'webp'],
    description: "Target image format. Default 'jpeg'.",
  },
  quality: {
    type: 'number',
    description:
      'Quality factor (1-100) for jpeg/webp output (ignored for png). Default 90.',
    minimum: 1,
    maximum: 100,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['image'],
  outputs: [
    {
      kind: 'media',
      mimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
      required: true,
      // Uniform lossy declaration (mapping doc §6.1): re-encoding strips
      // metadata (and alpha, for JPEG) even when the target codec itself
      // is lossless, so every conversion carries a disclosure.
      //
      // 日本語
      // 一律の非可逆宣言（マッピング文書 §6.1）: 変換先コーデック自体が可逆でも、再エンコードでメタデータ
      // （JPEG ならアルファも）が除去されるので、すべての変換に開示テキストが付く。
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

// 【補足】1 回の変換呼び出し。OmniConvertImageTool.createInvocation() で生成される。
class ConvertImageInvocation extends BaseMediaPolicyToolInvocation<ConvertImageParams> {
  constructor(
    params: ConvertImageParams,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const format = this.params.format ?? CONVERT_IMAGE_DEFAULTS.format;
    return `Convert ${path.basename(this.params.inputPath)} to ${format.toUpperCase()}`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const format = this.params.format ?? CONVERT_IMAGE_DEFAULTS.format;
    const quality = this.params.quality ?? CONVERT_IMAGE_DEFAULTS.quality;
    const output = OUTPUT_FORMATS[format];
    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);

      // Probe BEFORE decoding: the original format feeds the disclosure,
      // and animated inputs must be refused outright — sharp would
      // silently re-encode only the first frame (decision D9, same guard
      // as omni_downsample_image).
      //
      // 日本語
      // デコードの「前に」プローブする: 元の形式は開示テキストの材料になり、アニメーション入力は即座に拒否
      // しなければならない — sharp は最初のフレームだけを黙って再エンコードしてしまうため
      // （決定事項 D9、omni_downsample_image と同じガード）。
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'image',
        signal,
      );
      if ((probe.frameCount ?? 1) > 1) {
        return mediaPolicyToolError(
          `animated image (${probe.frameCount} frames) is not supported by ${OMNI_CONVERT_IMAGE_TOOL_NAME}`,
        );
      }

      // 【補足】sharp はネイティブ依存の任意モジュールなので動的にロードする。失敗時は「変換不可」エラー。
      let sharp;
      try {
        sharp = await loadSharp();
      } catch {
        return mediaPolicyToolError(
          'the "sharp" image module could not be loaded; image conversion is unavailable',
        );
      }
      if (signal.aborted) {
        return mediaPolicyToolError('image conversion aborted');
      }

      // Second, independent animated-input gate (same rationale as
      // omni_downsample_image): ffprobe cannot always report a frame
      // count, while sharp's metadata decodes the page count directly.
      //
      // 日本語
      // 2 つ目の独立したアニメーション入力ゲート（omni_downsample_image と同じ理由）: ffprobe は常にフレーム数を
      // 報告できるとは限らないが、sharp のメタデータはページ数を直接デコードする。
      const pages = (await sharp(this.params.inputPath).metadata()).pages;
      if (pages !== undefined && pages > 1) {
        return mediaPolicyToolError(
          `animated image (${pages} frames) is not supported by ${OMNI_CONVERT_IMAGE_TOOL_NAME}`,
        );
      }

      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'converted',
        extension: output.extension,
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      // `rotate()` bakes in the EXIF orientation — the orientation tag is
      // part of the metadata this conversion strips, so the pixels must
      // carry it instead.
      //
      // 日本語
      // `rotate()` で EXIF の向きを焼き込む — 向きタグはこの変換で除去されるメタデータの一部なので、
      // 代わりにピクセル自体がそれを担わなければならない。
      // 【補足】failOn: 'error' で壊れた画像を失敗させ、limitInputPixels: true で巨大画像を拒否する。
      const pipeline = sharp(this.params.inputPath, {
        failOn: 'error',
        limitInputPixels: true,
      })
        .timeout({ seconds: sharpTimeoutSeconds(this.timeoutMs) })
        .rotate();
      const info = await output.encode(pipeline, quality).toFile(outputPath);
      if (signal.aborted) {
        return mediaPolicyToolError('image conversion aborted');
      }

      // 【補足】開示テキスト（中国語）の例: 「原 PNG/1.2MB → JPEG 质量 90/310KB，透明通道与元数据丢弃」
      // （元 PNG → 品質 90 の JPEG、透明チャンネルとメタデータを破棄）。形式不明なら「未知格式」。
      const originalLabel =
        (probe.codec !== undefined ? CODEC_LABELS[probe.codec] : undefined) ??
        probe.codec?.toUpperCase() ??
        '未知格式';
      const qualityPart = format === 'png' ? '' : ` 质量 ${quality}`;
      const disclosure = `原 ${originalLabel}/${formatBytesShort(inputSizeBytes)} → ${output.label}${qualityPart}/${formatBytesShort(info.size)}，${output.lossNote(probe.codec)}`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'image',
        title: 'Converted image',
        mimeType: output.mimeType,
        sizeBytes: info.size,
        disclosure,
      });
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_convert_image` — image format conversion (sharp): re-encode to
 * JPEG/PNG/WEBP with EXIF orientation baked in (mapping doc §6.1). No
 * resizing — that is omni_downsample_image's job.
 *
 * 日本語
 * `omni_convert_image` — 画像形式の変換（sharp）: EXIF の向きを焼き込んで JPEG/PNG/WEBP に再エンコードする
 * （マッピング文書 §6.1）。リサイズはしない — それは omni_downsample_image の仕事である。
 */
export class OmniConvertImageTool extends BaseMediaPolicyTool<ConvertImageParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_CONVERT_IMAGE_TOOL_NAME,
      'ConvertImage',
      'Converts an image to JPEG, PNG, or WEBP (re-encode, metadata stripped, EXIF orientation baked in), with a disclosure of the change.',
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
    params: ConvertImageParams,
  ): ToolInvocation<ConvertImageParams, ToolResult> {
    return new ConvertImageInvocation(
      params,
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
