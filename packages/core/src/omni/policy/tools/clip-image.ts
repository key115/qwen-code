/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_clip_image` ツールの実装。画像から指定ピクセル矩形（x, y, width, height）を
// sharp で切り出し、新しい PNG として出力する。EXIF の向きを先に反映するので、座標はユーザーが見た向きに一致する。
// 矩形外を捨てる「切り取り」としての非可逆処理で、範囲を開示テキストで伝える。
// アニメーション画像は ffprobe と sharp の 2 段階で検出して拒否する。
// 共通基盤は media-policy-tool.ts、sharp の遅延ロードは sharp-module.ts の loadSharp()。
// 登録は packages/core/src/config/config.ts（Omni 有効時）。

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
import { loadSharp, type SharpModule } from './sharp-module.js';

export const OMNI_CLIP_IMAGE_TOOL_NAME = ToolNames.OMNI_CLIP_IMAGE;

// 【補足】ツール引数の型。4 つの矩形パラメータはすべて必須（スキーマの required にも含まれる）。
export interface ClipImageParams extends MediaPolicyIoParams {
  /** Left edge of the crop rectangle, in pixels. （切り出し矩形の左端（ピクセル）。） */
  x: number;
  /** Top edge of the crop rectangle, in pixels. （切り出し矩形の上端（ピクセル）。） */
  y: number;
  /** Crop rectangle width in pixels. （切り出し矩形の幅（ピクセル）。） */
  width: number;
  /** Crop rectangle height in pixels. （切り出し矩形の高さ（ピクセル）。） */
  height: number;
}

// 【補足】矩形パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  x: {
    type: 'number',
    description: 'Left edge of the crop rectangle, in pixels (≥ 0).',
    minimum: 0,
  },
  y: {
    type: 'number',
    description: 'Top edge of the crop rectangle, in pixels (≥ 0).',
    minimum: 0,
  },
  width: {
    type: 'number',
    description: 'Crop rectangle width in pixels (≥ 1).',
    minimum: 1,
  },
  height: {
    type: 'number',
    description: 'Crop rectangle height in pixels (≥ 1).',
    minimum: 1,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['image'],
  outputs: [
    {
      kind: 'media',
      // PNG output: the crop itself is the loss (everything outside the
      // rectangle is discarded); the surviving pixels are NOT additionally
      // damaged by a lossy re-encode.
      //
      // 日本語
      // PNG で出力する: 切り取り自体が損失であり（矩形外はすべて破棄）、残ったピクセルを非可逆な
      // 再エンコードでさらに劣化させることはしない。
      mimeTypes: ['image/png'],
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

// 【補足】1 回の切り出し呼び出し。OmniClipImageTool.createInvocation() で生成される。
class ClipImageInvocation extends BaseMediaPolicyToolInvocation<ClipImageParams> {
  constructor(
    params: ClipImageParams,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const { x, y, width, height } = this.params;
    return `Clip ${path.basename(this.params.inputPath)} to ${width}×${height} @ (${x},${y})`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const { x, y, width, height } = this.params;
    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);

      // Probe before decoding so animated inputs can fail without loading
      // pixels; cropping only the first frame would silently destroy the
      // rest of the animation.
      //
      // 日本語
      // ピクセルをデコードする前にプローブし、アニメーション入力をピクセル読み込みなしで失敗させる。
      // 最初のフレームだけを切り出すと、残りのアニメーションが黙って失われてしまうため。
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'image',
        signal,
      );
      if ((probe.frameCount ?? 1) > 1) {
        return mediaPolicyToolError(
          `animated image (${probe.frameCount} frames) is not supported by ${OMNI_CLIP_IMAGE_TOOL_NAME}`,
        );
      }
      // 【補足】sharp はネイティブ依存の任意モジュールなので動的にロードし、失敗したら「利用不可」エラーを返す。
      let sharp: SharpModule;
      try {
        sharp = await loadSharp();
      } catch {
        return mediaPolicyToolError(
          'the "sharp" image module could not be loaded; image clipping is unavailable',
        );
      }
      if (signal.aborted) {
        return mediaPolicyToolError('image clipping aborted');
      }

      // Second, independent animated-input gate (same rationale as
      // omni_downsample_image / omni_convert_image).
      //
      // 日本語
      // 2 つ目の独立したアニメーション入力ゲート（omni_downsample_image / omni_convert_image と同じ理由）。
      // 【補足】ffprobe が検出できない形式（例: 一部の WebP/HEIF）でも sharp の pages で複数フレームを検出できる。
      const inputMetadata = await sharp(this.params.inputPath).metadata();
      const pages = inputMetadata.pages;
      if (pages !== undefined && pages > 1) {
        return mediaPolicyToolError(
          `animated image (${pages} frames) is not supported by ${OMNI_CLIP_IMAGE_TOOL_NAME}`,
        );
      }
      // 【補足】EXIF orientation の 5〜8 は 90°/270° 回転を含むため、表示上の幅と高さが入れ替わる。
      // 範囲チェックと「全体を覆う無意味なクリップ」の判定は、ユーザーが見ていた表示上の寸法で行う。
      const rawWidth = inputMetadata.width ?? probe.width;
      const rawHeight = inputMetadata.height ?? probe.height;
      const swapsAxes =
        inputMetadata.orientation !== undefined &&
        inputMetadata.orientation >= 5;
      const displayedWidth = swapsAxes ? rawHeight : rawWidth;
      const displayedHeight = swapsAxes ? rawWidth : rawHeight;
      if (displayedWidth !== undefined && displayedHeight !== undefined) {
        if (x + width > displayedWidth || y + height > displayedHeight) {
          return mediaPolicyToolError(
            `crop rectangle (${x},${y} ${width}×${height}) exceeds the image bounds (${displayedWidth}×${displayedHeight})`,
          );
        }
        if (
          x === 0 &&
          y === 0 &&
          width === displayedWidth &&
          height === displayedHeight
        ) {
          return mediaPolicyToolError(
            'the requested rectangle covers the entire image — a no-op ' +
              'clip that would only re-encode (and damage) the input',
          );
        }
      }

      // 【補足】出力名の例: `photo-clip-100x50+640x480.png`（矩形ごとに別ファイルになる）。
      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'clip',
        variant: `${x}x${y}+${width}x${height}`,
        extension: '.png',
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      // `rotate()` bakes in the EXIF orientation FIRST so the pixel
      // coordinates match what the user saw when picking the rectangle;
      // metadata is then stripped by the re-encode.
      //
      // 日本語
      // `rotate()` で EXIF の向きを「先に」焼き込み、ピクセル座標がユーザーが矩形を選んだときに見ていたものと
      // 一致するようにする。その後の再エンコードでメタデータは取り除かれる。
      // 【補足】failOn: 'error' は壊れた画像で失敗させ、limitInputPixels: true は巨大画像（解凍爆弾）を拒否する。
      // timeout() で libvips の処理時間を runtime.timeoutMs 相当に制限する。
      const info = await sharp(this.params.inputPath, {
        failOn: 'error',
        limitInputPixels: true,
      })
        .timeout({ seconds: sharpTimeoutSeconds(this.timeoutMs) })
        .rotate()
        .extract({
          left: Math.round(x),
          top: Math.round(y),
          width: Math.round(width),
          height: Math.round(height),
        })
        .png()
        .toFile(outputPath);
      if (signal.aborted) {
        return mediaPolicyToolError('image clipping aborted');
      }

      // 【補足】開示テキスト（中国語）の例: 「原 1920×1080/2.3MB → 裁剪区域 (100,50) 640×480/310KB，区域外内容全部丢弃」
      // （元画像 → 切り出し領域、領域外の内容はすべて破棄）。
      const original =
        displayedWidth !== undefined && displayedHeight !== undefined
          ? `${displayedWidth}×${displayedHeight}/${formatBytesShort(inputSizeBytes)}`
          : formatBytesShort(inputSizeBytes);
      const disclosure = `原 ${original} → 裁剪区域 (${x},${y}) ${width}×${height}/${formatBytesShort(info.size)}，区域外内容全部丢弃`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'image',
        title: 'Clipped image',
        mimeType: 'image/png',
        sizeBytes: info.size,
        disclosure,
        // Marks the artifact as a spatial excerpt for downstream role
        // consumers (output routing selectors, memory coverage — 'clip'
        // maps to partial coverage).
        //
        // 日本語
        // 下流の役割の利用者（出力ルーティングのセレクター、メモリの網羅範囲 — 'clip' は部分的な網羅に
        // 対応する）向けに、成果物を空間的な抜粋として印付ける。
        role: 'clip',
      });
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_clip_image` — rectangle crop (design doc §3.1, sharp): extract
 * the `x`/`y`/`width`/`height` pixel rectangle (EXIF orientation baked
 * in first, so coordinates match what the user saw) into a new PNG
 * image. Everything outside the rectangle is discarded — lossy by
 * definition, with the rectangle disclosed. Unlike the model-facing
 * `zoom_image` (normalized 0–1000 coordinates, no policy lineage), this
 * is the POLICY form: resourceId-addressable, orchestrable by
 * fixedPolicies, products committed to memory.
 *
 * 日本語
 * `omni_clip_image` — 矩形の切り出し（設計文書 §3.1、sharp 使用）: `x`/`y`/`width`/`height` のピクセル矩形を
 * 新しい PNG 画像に抽出する（EXIF の向きを先に焼き込むので、座標はユーザーが見たものと一致する）。矩形外は
 * すべて捨てられる — 定義上非可逆であり、矩形は開示される。モデル向けの `zoom_image`（0〜1000 に正規化した
 * 座標、ポリシーの系譜なし）とは違い、これは「ポリシー」版である: resourceId で指定でき、fixedPolicies で
 * オーケストレーションでき、生成物はメモリに記録される。
 */
export class OmniClipImageTool extends BaseMediaPolicyTool<ClipImageParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_CLIP_IMAGE_TOOL_NAME,
      'ClipImage',
      'Crops a pixel rectangle (x, y, width, height) out of an image into a new PNG, discarding everything outside the rectangle, with a disclosure of the cut.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          ...MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
          ...TUNABLE_SCHEMA_PROPERTIES,
        },
        required: ['outputDir', 'x', 'y', 'width', 'height'],
        additionalProperties: false,
      },
      config,
    );
  }

  override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
    return DESCRIPTOR;
  }

  protected override validateToolParamValues(
    params: ClipImageParams,
  ): string | null {
    const ioError = super.validateToolParamValues(params);
    if (ioError) return ioError;
    // 【補足】スキーマは number 型（小数も可）なので、ここで整数かつ非負であることを追加検査する。
    // `as const` で key の型が 'x' | 'y' | 'width' | 'height' になり、params[key] が型安全に参照できる。
    for (const key of ['x', 'y', 'width', 'height'] as const) {
      if (!Number.isInteger(params[key]) || params[key] < 0) {
        return `${key} must be a non-negative integer (got ${params[key]})`;
      }
    }
    if (params.width < 1 || params.height < 1) {
      return 'width and height must be at least 1 pixel';
    }
    return null;
  }

  // 【補足】呼び出しごとにタイムアウトを解決して Invocation を作る。
  protected createInvocation(
    params: ClipImageParams,
  ): ToolInvocation<ClipImageParams, ToolResult> {
    return new ClipImageInvocation(
      params,
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
