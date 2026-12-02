/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_downsample_image` ツールの実装。画像を sharp で縮小し JPEG に再エンコードして、
// 転送サイズ（とモデルの視覚トークン消費）を減らす非可逆な劣化ツール。2 つのモードがある:
// - ボックスモード（maxDimension、既定 1568px）: 長辺を上限内に収め、元が小さければ拡大しない
// - トークン予算モード（tokenBudget: small/normal/large）: smart-resize.ts の imageDimensionsForTokenBudget() で
//   モデルのパッチグリッド（28px 単位）に合わせた正確な寸法にする（小さい画像は拡大もする）
// アニメーション画像は ffprobe と sharp の 2 段階で検出して拒否する。
// 主な呼び出し元: packages/core/src/omni/policy/orchestrator.ts（固定ポリシー。settings 既定値と引数をマージして渡す）。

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
  resolvePolicyToolSettings,
  resolvePolicyToolTimeoutMs,
  sharpTimeoutSeconds,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';
import { loadSharp, type SharpModule } from './sharp-module.js';
import {
  imageDimensionsForTokenBudget,
  type TokenBudgetTier,
} from '../../smart-resize.js';

export const OMNI_DOWNSAMPLE_IMAGE_TOOL_NAME = ToolNames.OMNI_DOWNSAMPLE_IMAGE;

/** Lenient settings read: only a real tier name counts, anything else
 * resolves to "no budget default".
 * （寛容な設定読み出し: 正しい段階（tier）名だけを有効とし、それ以外はすべて「予算の既定値なし」とする。） */
function readTokenBudget(
  settings: Record<string, unknown>,
): TokenBudgetTier | undefined {
  const value = settings['tokenBudget'];
  return value === 'small' || value === 'normal' || value === 'large'
    ? value
    : undefined;
}

/** Fixed-call default parameters (mapping doc §6). （固定呼び出し時の既定パラメータ（マッピング文書 §6）。） */
export const DOWNSAMPLE_IMAGE_DEFAULTS = {
  maxDimension: 1568,
  quality: 75,
} as const;

// 【補足】ツール引数の型。tokenBudget が指定されると maxDimension より優先される。
export interface DownsampleImageParams extends MediaPolicyIoParams {
  /** Longest-edge ceiling in pixels; aspect ratio is preserved. （長辺の上限（ピクセル）。縦横比は保たれる。） */
  maxDimension?: number;
  /** JPEG quality factor of the re-encode (1-100). （再エンコード時の JPEG 品質係数（1〜100）。） */
  quality?: number;
  /** Token-budget tier: resize onto the model patch grid with the
   * tier's pixel budget (256/1024/2048 tokens). Overrides maxDimension.
   * （トークン予算の段階: その段階のピクセル予算（256/1024/2048 トークン）でモデルのパッチグリッドに
   * 合わせてリサイズする。maxDimension より優先される。） */
  tokenBudget?: TokenBudgetTier;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  maxDimension: {
    type: 'number',
    description:
      'Longest-edge ceiling in pixels (aspect ratio preserved). Default 1568.',
    minimum: 1,
  },
  quality: {
    type: 'number',
    description: 'JPEG quality factor of the re-encode (1-100). Default 75.',
    minimum: 1,
    maximum: 100,
  },
  tokenBudget: {
    type: 'string',
    enum: ['small', 'normal', 'large'],
    description:
      "Token-budget tier ('small'/'normal'/'large' = 256/1024/2048 visual tokens): the image is resized onto the model patch grid (28px cells) inside the tier's pixel budget, tiny images upsampled onto the grid. Overrides maxDimension when set.",
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['image'],
  outputs: [
    {
      kind: 'media',
      mimeTypes: ['image/jpeg'],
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

// 【補足】1 回のダウンサンプル呼び出し。OmniDownsampleImageTool.createInvocation() で生成される。
// settingsDefaults は tokenBudget の既定値読み出しにだけ使う（maxDimension/quality は引数か既定定数。
// 固定ポリシーではオーケストレーターが settings を引数にマージ済み）。
class DownsampleImageInvocation extends BaseMediaPolicyToolInvocation<DownsampleImageParams> {
  constructor(
    params: DownsampleImageParams,
    private readonly settingsDefaults: Record<string, unknown>,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const tokenBudget =
      this.params.tokenBudget ??
      readTokenBudget(this.settingsDefaults) ??
      undefined;
    if (tokenBudget) {
      return `Downsample ${path.basename(this.params.inputPath)} to the ${tokenBudget} token budget`;
    }
    const maxDimension =
      this.params.maxDimension ?? DOWNSAMPLE_IMAGE_DEFAULTS.maxDimension;
    return `Downsample ${path.basename(this.params.inputPath)} to fit ${maxDimension}px`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const maxDimension =
      this.params.maxDimension ?? DOWNSAMPLE_IMAGE_DEFAULTS.maxDimension;
    const quality = this.params.quality ?? DOWNSAMPLE_IMAGE_DEFAULTS.quality;
    const tokenBudget =
      this.params.tokenBudget ?? readTokenBudget(this.settingsDefaults);
    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);

      // Probe BEFORE decoding: the original dimensions feed the disclosure,
      // and animated inputs must be refused outright — sharp would silently
      // re-encode only the first frame, destroying the animation without
      // any disclosure of that loss (decision D9: animated images are
      // excluded from the image policy; the guard handles them).
      //
      // 日本語
      // デコードの「前に」プローブする: 元の寸法は開示テキストの材料になり、アニメーション入力は即座に拒否
      // しなければならない — sharp は最初のフレームだけを黙って再エンコードし、その損失を一切開示せずに
      // アニメーションを破壊してしまう（決定事項 D9: アニメーション画像は画像ポリシーの対象外で、ガードが扱う）。
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'image',
        signal,
      );
      if ((probe.frameCount ?? 1) > 1) {
        return mediaPolicyToolError(
          `animated image (${probe.frameCount} frames) is not supported by ${OMNI_DOWNSAMPLE_IMAGE_TOOL_NAME}`,
        );
      }

      // 【補足】sharp はネイティブ依存の任意モジュールなので動的にロードする。失敗時は「縮小不可」エラー。
      let sharp: SharpModule;
      try {
        sharp = await loadSharp();
      } catch {
        return mediaPolicyToolError(
          'the "sharp" image module could not be loaded; image downsampling is unavailable',
        );
      }
      if (signal.aborted) {
        return mediaPolicyToolError('image downsampling aborted');
      }

      // Second, independent animated-input gate: ffprobe cannot always
      // report a frame count (and the counting fallback is best-effort),
      // while sharp's own metadata decodes the page count directly. Both
      // must agree the input is single-frame before the first-frame-only
      // re-encode below is lossless-in-frames.
      //
      // 日本語
      // 2 つ目の独立したアニメーション入力ゲート: ffprobe は常にフレーム数を報告できるとは限らず（数え上げに
      // よるフォールバックもベストエフォート）、一方 sharp 自身のメタデータはページ数を直接デコードする。下の
      // 「最初のフレームのみ」の再エンコードがフレーム的に無損失であるためには、両方が単一フレームだと
      // 一致しなければならない。
      const inputMetadata = await sharp(this.params.inputPath).metadata();
      const pages = inputMetadata.pages;
      if (pages !== undefined && pages > 1) {
        return mediaPolicyToolError(
          `animated image (${pages} frames) is not supported by ${OMNI_DOWNSAMPLE_IMAGE_TOOL_NAME}`,
        );
      }

      // Token-budget sizing: compute the grid-snapped target from the
      // DISPLAYED dimensions (EXIF orientation ≥ 5 swaps the axes), then
      // resize to exactly those cells — the metered unit is the token
      // grid, so the output must land on it, not merely inside a box.
      //
      // 日本語
      // トークン予算によるサイズ決定: 「表示上の」寸法（EXIF orientation ≥ 5 は縦横が入れ替わる）から
      // グリッドに合わせた目標を計算し、ちょうどそのセル数にリサイズする — 課金単位はトークングリッドなので、
      // 出力は単にボックス内に収まるだけでなく、グリッドにぴったり乗らなければならない。
      // 【補足】寸法が取れない（0）場合は resize が undefined のままになり、ボックスモードへフォールバックする。
      let resize: { width: number; height: number } | undefined;
      if (tokenBudget) {
        const displayed =
          inputMetadata.orientation !== undefined &&
          inputMetadata.orientation >= 5
            ? {
                width: inputMetadata.height ?? 0,
                height: inputMetadata.width ?? 0,
              }
            : {
                width: inputMetadata.width ?? 0,
                height: inputMetadata.height ?? 0,
              };
        if (displayed.width > 0 && displayed.height > 0) {
          resize = imageDimensionsForTokenBudget(
            displayed.width,
            displayed.height,
            tokenBudget,
          );
        }
      }

      const outputPath = path.join(
        this.params.outputDir,
        policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'downsampled',
          extension: '.jpg',
        }),
      );
      // `rotate()` bakes in the EXIF orientation so the resized pixels
      // match what the user saw. Box mode (`maxDimension`): `fit:
      // 'inside'` preserves aspect ratio and `withoutEnlargement` keeps
      // already-small originals at native size. Budget mode
      // (`tokenBudget`): exact grid-snapped dimensions, upsampling
      // included — the pixel budget, not the box, is the contract.
      // PNG and other lossless inputs are re-encoded to JPEG too — the
      // whole point of the policy is a smaller transport payload.
      //
      // 日本語
      // `rotate()` で EXIF の向きを焼き込み、リサイズ後のピクセルがユーザーの見たものと一致するようにする。
      // ボックスモード（`maxDimension`）: `fit: 'inside'` で縦横比を保ち、`withoutEnlargement` ですでに小さい
      // 元画像は元のサイズのままにする。予算モード（`tokenBudget`）: グリッドに合わせた正確な寸法で、拡大も含む —
      // 契約はボックスではなくピクセル予算である。PNG などの可逆形式の入力も JPEG に再エンコードされる —
      // このポリシーの要点は転送ペイロードを小さくすることだから。
      // 【補足】sharp はビルダーパターンで、各メソッドが新しいパイプラインを返すので `let pipeline` を再代入している。
      let pipeline = sharp(this.params.inputPath, {
        failOn: 'error',
        limitInputPixels: true,
      })
        .timeout({ seconds: sharpTimeoutSeconds(this.timeoutMs) })
        .rotate();
      pipeline = resize
        ? pipeline.resize({
            width: resize.width,
            height: resize.height,
            fit: 'fill',
          })
        : pipeline.resize({
            width: maxDimension,
            height: maxDimension,
            fit: 'inside',
            withoutEnlargement: true,
          });
      const info = await pipeline.jpeg({ quality }).toFile(outputPath);
      if (signal.aborted) {
        return mediaPolicyToolError('image downsampling aborted');
      }

      // Disclosure (decision D8): dimensions/bytes plus the OUTPUT quality
      // parameter only — the original's JPEG quality factor is not stored
      // in the bitstream, so no claim is made about it.
      //
      // 日本語
      // 開示テキスト（決定事項 D8）: 寸法/バイト数と「出力の」品質パラメータだけを示す — 元画像の JPEG 品質係数は
      // ビットストリームに保存されていないので、それについては何も主張しない。
      // 【補足】例: 「原 4032×3024/3.1MB → 1568×1176/240KB，质量 75，细节与文字锐度受损」
      // （細部と文字のシャープさが損なわれた）。tokenBudget 指定時は「token 档位 normal」（トークン段階）が加わる。
      const original =
        probe.width !== undefined && probe.height !== undefined
          ? `${probe.width}×${probe.height}/${formatBytesShort(inputSizeBytes)}`
          : formatBytesShort(inputSizeBytes);
      const budgetPart = tokenBudget ? `，token 档位 ${tokenBudget}` : '';
      const disclosure = `原 ${original} → ${info.width}×${info.height}/${formatBytesShort(info.size)}，质量 ${quality}${budgetPart}，细节与文字锐度受损`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName: policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'downsampled',
          extension: '.jpg',
        }),
        artifactKind: 'image',
        title: 'Downsampled image',
        mimeType: 'image/jpeg',
        sizeBytes: info.size,
        disclosure,
      });
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_downsample_image` — lossy image degradation (sharp): scale to fit
 * `maxDimension` and re-encode as JPEG at `quality` (mapping doc §6).
 * Registered as a media-policy tool: fixed-policy-only unless modelAccess
 * opens it up.
 *
 * 日本語
 * `omni_downsample_image` — 非可逆な画像の劣化（sharp）: `maxDimension` に収まるよう縮小し、`quality` の
 * JPEG として再エンコードする（マッピング文書 §6）。メディアポリシーツールとして登録される: modelAccess で
 * 公開されない限り固定ポリシー専用。
 */
export class OmniDownsampleImageTool extends BaseMediaPolicyTool<DownsampleImageParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_DOWNSAMPLE_IMAGE_TOOL_NAME,
      'DownsampleImage',
      'Downsamples an image to fit a maximum dimension and re-encodes it as JPEG, producing a smaller lossy derivative with a disclosure of the degradation.',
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

  // 【補足】呼び出しごとに settings とタイムアウトを解決して Invocation を作る。
  protected createInvocation(
    params: DownsampleImageParams,
  ): ToolInvocation<DownsampleImageParams, ToolResult> {
    return new DownsampleImageInvocation(
      params,
      resolvePolicyToolSettings(this.configView, this.name),
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
