/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_extract_keyframes` ツールの実装。動画から代表的な静止画（キーフレーム）を
// ffmpeg で複数枚 JPEG として抽出する「複数成果物」のメディアポリシーツール。抽出戦略は 3 経路:
// 1. 分桶（bucketed、既定の scene 戦略）: 全長を maxFrames 個の等区間に分け、各区間の冒頭窓でシーン変化を探し、
//    無ければ区間の中点を取る — 全編を網羅できる
// 2. 均等（uniform）: 再生時間 × fps からフレーム数を決め、等間隔の各時刻へ個別にシークして抽出（並列 4）。
//    startSec/endSec で窓を絞れる（「切り出し＋サンプリング」を 1 回で）
// 3. 単一パス（legacy）: 再生時間が不明か 1 枚だけ要求された場合のシーン検出
// 各フレームには時刻マーカー付きの開示テキストが付き、共通の説明は 1 枚目にだけ付ける。
// 主な呼び出し元: packages/core/src/omni/policy/orchestrator.ts（固定ポリシー）、modelAccess 経由のモデル呼び出し。
// clip-video.ts の制動メッセージもこのツールの uniform 戦略を案内している。

import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  MediaPolicyToolDescriptor,
  ToolArtifact,
  ToolInvocation,
  ToolResult,
} from '../../../tools/tools.js';
import { Kind } from '../../../tools/tools.js';
import { ToolNames } from '../../../tools/tool-names.js';
import {
  probeMediaMetadata,
  runFfmpeg,
  type FfmpegRunResult,
} from '../../ffmpeg.js';
import {
  videoFrameDimensionsForTokenBudget,
  type TokenBudgetTier,
} from '../../smart-resize.js';
import {
  assertMediaPolicyIo,
  BaseMediaPolicyTool,
  ffmpegFailureMessage,
  BaseMediaPolicyToolInvocation,
  formatBytesShort,
  MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
  mediaPolicyToolError,
  mediaPolicyToolFailure,
  policyOutputFileName,
  resolvePolicyToolSettings,
  resolvePolicyToolTimeoutMs,
  createPolicyToolTimeoutBudget,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';

export const OMNI_EXTRACT_KEYFRAMES_TOOL_NAME =
  ToolNames.OMNI_EXTRACT_KEYFRAMES;

/** Fixed-call default parameters (mapping doc §6.1). （固定呼び出し時の既定パラメータ（マッピング文書 §6.1）。） */
export const EXTRACT_KEYFRAMES_DEFAULTS = {
  maxFrames: 8,
  sceneThreshold: 0.2,
  maxDimension: 768,
  strategy: 'scene',
  fps: 1,
} as const;

/** Lenient settings reads (malformed values resolve to "no default"). （寛容な設定読み出し群（不正な値は「既定値なし」になる）。
 * 【補足】readTier / readStrategy / readNumber / readNonNegativeNumber の 4 関数が該当する。） */
function readTier(
  settings: Record<string, unknown>,
): TokenBudgetTier | undefined {
  const value = settings['frameTokenBudget'];
  return value === 'small' || value === 'normal' || value === 'large'
    ? value
    : undefined;
}

function readStrategy(
  settings: Record<string, unknown>,
): 'scene' | 'uniform' | undefined {
  const value = settings['strategy'];
  return value === 'scene' || value === 'uniform' ? value : undefined;
}

function readNumber(
  settings: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = settings[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function readNonNegativeNumber(
  settings: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = settings[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Matcher for the frames of ONE source, derived from the name template
 * so the lister can never pick up a sibling video's frames out of a
 * shared outputDir.
 * （1 つの元動画のフレームだけに一致する正規表現。名前テンプレートから導出するので、共有の outputDir から
 * 一覧を取る際に兄弟動画のフレームを拾うことは決してない。
 * 【補足】テンプレート中の正規表現メタ文字をエスケープし、`%04d` を 4 桁数字のキャプチャに置き換える。
 * 例: `movie-keyframe-%04d.jpg` → /^movie-keyframe-(\d{4})\.jpg$/ 相当。） */
function frameFileMatcher(nameTemplate: string): RegExp {
  const escaped = nameTemplate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace('%04d', '(\\d{4})')}$`);
}

// 【補足】ツール引数の型。fps/startSec/endSec は uniform 戦略でのみ有効。
export interface ExtractKeyframesParams extends MediaPolicyIoParams {
  /** Maximum number of frames to extract. （抽出するフレームの最大数。） */
  maxFrames?: number;
  /** Scene-change threshold (0-1) for the scene-detection engine. （シーン検出エンジンのシーン変化閾値（0〜1）。） */
  sceneThreshold?: number;
  /** Longest-edge ceiling in pixels for the extracted frames. （抽出フレームの長辺の上限（ピクセル）。） */
  maxDimension?: number;
  /** Frame-selection strategy: 'scene' (per-bucket scene detection with
   * midpoint fallback, the default) or 'uniform' (duration-adaptive
   * even sampling at a dynamic fps, see `fps`).
   * （フレーム選択戦略: 'scene'（区間ごとのシーン検出＋中点フォールバック、既定）または 'uniform'
   * （再生時間に適応した動的 fps での均等サンプリング、`fps` を参照）。） */
  strategy?: 'scene' | 'uniform';
  /** Uniform strategy only: target frames per second. The frame count is
   * clamp(duration × fps, 1, maxFrames), so long videos automatically
   * thin out (dynamic fps = nframes / duration, capped at the native
   * frame rate). Default 1.
   * （uniform 戦略のみ: 目標の毎秒フレーム数。フレーム数は clamp(再生時間 × fps, 1, maxFrames) なので、
   * 長い動画では自動的に間引かれる（動的 fps = フレーム数 / 再生時間、元のフレームレートが上限）。既定 1。
   * 【注意: 実装との差異】extractUniform() は probe.frameRate を参照しておらず、「元のフレームレートが上限」という
   * 制限は実装されていない（スキーマの maximum: 10 と maxFrames による上限のみ）。） */
  fps?: number;
  /** Uniform strategy only: sampling window start in seconds (default
   * 0). With `endSec` this is clip-and-sample in one pass.
   * （uniform 戦略のみ: サンプリング窓の開始秒（既定 0）。`endSec` と組み合わせると「切り出し＋サンプリング」を 1 回で行える。） */
  startSec?: number;
  /** Uniform strategy only: sampling window end in seconds (default:
   * the video's end).
   * （uniform 戦略のみ: サンプリング窓の終了秒（既定: 動画の終わり）。） */
  endSec?: number;
  /** Per-frame token-budget tier: frames are resized onto the model
   * patch grid (28px cells) inside the tier's pixel budget
   * (80/256/1024 tokens). Overrides maxDimension for frame sizing.
   * （フレームごとのトークン予算の段階: その段階のピクセル予算（80/256/1024 トークン）内で、モデルの
   * パッチグリッド（28px セル）に合わせてフレームをリサイズする。フレームのサイズ決定では maxDimension より優先。） */
  frameTokenBudget?: TokenBudgetTier;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  maxFrames: {
    type: 'number',
    description: 'Maximum number of frames to extract. Default 8.',
    minimum: 1,
    maximum: 64,
  },
  sceneThreshold: {
    type: 'number',
    description:
      'Scene-change threshold (0-1) for keyframe selection. Default 0.2.',
    minimum: 0,
    maximum: 1,
  },
  maxDimension: {
    type: 'number',
    description:
      'Longest-edge ceiling in pixels for the extracted frames ' +
      '(aspect ratio preserved, never enlarged). Default 768.',
    minimum: 16,
  },
  strategy: {
    type: 'string',
    enum: ['scene', 'uniform'],
    description:
      "Frame-selection strategy: 'scene' (default; per-bucket scene " +
      "detection with midpoint fallback) or 'uniform' (duration-adaptive " +
      'even sampling at a dynamic fps — the lever for long videos, whose ' +
      'metered cost is frames×pixels).',
  },
  fps: {
    type: 'number',
    description:
      'Uniform strategy only: target frames per second; the frame count is clamp(duration × fps, 1, maxFrames). Default 1.',
    exclusiveMinimum: 0,
    maximum: 10,
  },
  startSec: {
    type: 'number',
    description:
      'Uniform strategy only: sampling window start in seconds. Default 0.',
    minimum: 0,
  },
  endSec: {
    type: 'number',
    description:
      "Uniform strategy only: sampling window end in seconds. Default: the video's end.",
    exclusiveMinimum: 0,
  },
  frameTokenBudget: {
    type: 'string',
    enum: ['small', 'normal', 'large'],
    description:
      "Per-frame token-budget tier ('small'/'normal'/'large' = 80/256/1024 visual tokens): frames are resized onto the model patch grid inside the tier's pixel budget. Overrides maxDimension for frame sizing.",
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  // '2': outputs now carry `metadata.omniRole: 'keyframe'`, which memory
  // maps to `sampled` coverage. Pre-'2' cache entries and recorded
  // executions hold role-less outputs whose coverage was derived as
  // `complete`; sharing a version would let them converge onto the same
  // fingerprint and keep reporting sampled frames as complete visual
  // coverage — the model would answer about footage it never saw.
  //
  // 日本語
  // '2': 出力は `metadata.omniRole: 'keyframe'` を持つようになり、メモリはそれを `sampled`（サンプリング）の
  // 網羅範囲として扱う。'2' より前のキャッシュエントリと記録済みの実行は役割なしの出力を持ち、その網羅範囲は
  // `complete`（完全）と導出されていた。バージョンを共有すると同じフィンガープリントに収束し、サンプリングした
  // フレームを完全な視覚的網羅として報告し続けてしまう — モデルは見てもいない映像について答えることになる。
  version: '2',
  inputMediaTypes: ['video'],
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

/**
 * Fit-inside scale expression: longest edge capped at `maxDimension`,
 * aspect ratio preserved, small inputs never enlarged (the min() box is
 * the input's own size when it is already within the ceiling).
 *
 * 日本語
 * 内側に収める（fit-inside）scale 式: 長辺を `maxDimension` で上限し、縦横比を保ち、小さい入力は決して拡大しない
 * （すでに上限内なら min() のボックスは入力自身のサイズになる）。
 */
function scaleFilter(maxDimension: number): string {
  return (
    `scale='min(${maxDimension},iw)':'min(${maxDimension},ih)'` +
    `:force_original_aspect_ratio=decrease`
  );
}

/**
 * Parse per-frame presentation timestamps from ffmpeg's showinfo stderr
 * lines (`[Parsed_showinfo…] n: 3 … pts_time:12.4 …`), in output order.
 *
 * 日本語
 * ffmpeg の showinfo フィルタが stderr に出す行（`[Parsed_showinfo…] n: 3 … pts_time:12.4 …`）から、
 * フレームごとの表示タイムスタンプ（PTS、秒）を出力順に解析する。
 * 【補足】負や非数の値は NaN として位置を保ったまま入れる（インデックスをフレームと対応させるため）。
 * テスト用にも export されている。
 */
export function parseShowinfoTimestamps(stderr: string): number[] {
  const timestamps: number[] = [];
  const pattern = /\bn:\s*\d+.*?\bpts_time:(-?[\d.]+)/g;
  for (const match of stderr.matchAll(pattern)) {
    const t = Number(match[1]);
    timestamps.push(Number.isFinite(t) && t >= 0 ? t : NaN);
  }
  return timestamps;
}

/** List produced keyframe files in frame order. （生成されたキーフレームファイルをフレーム順に列挙する。
 * 【補足】4 桁ゼロ埋めの番号なので文字列ソートでフレーム順になる。） */
async function listFrameFiles(
  outputDir: string,
  nameTemplate: string,
): Promise<string[]> {
  const matcher = frameFileMatcher(nameTemplate);
  const entries = await fs.readdir(outputDir);
  return entries.filter((name) => matcher.test(name)).sort();
}

/**
 * Per-bucket scene search window cap in seconds. Bounding the search
 * keeps the worst case (no scene changes anywhere — every window decoded
 * to its end) at `maxFrames × window` seconds of decoded video instead
 * of the full duration.
 *
 * 日本語
 * 区間ごとのシーン探索窓の上限（秒）。探索範囲を制限することで、最悪ケース（どこにもシーン変化が無く、
 * すべての窓を最後までデコードする）でもデコード量を全長ではなく `maxFrames × 窓` 秒に抑えられる。
 */
const SCENE_SEARCH_WINDOW_SECONDS = 30;

/** One extracted frame with its absolute position on the timeline. （抽出した 1 フレームと、そのタイムライン上の絶対位置。） */
interface ExtractedFrame {
  fileName: string;
  /** Absolute timestamp in seconds (undefined only on the legacy path
   * when showinfo produced no usable pts).
   * （絶対タイムスタンプ（秒）。undefined になるのは、legacy 経路で showinfo が使える PTS を出さなかった場合のみ。） */
  timeSeconds?: number;
}

/** Seconds formatted for ffmpeg `-ss`/`-t` args: fixed-point, never
 * scientific notation, millisecond precision.
 * （ffmpeg の `-ss`/`-t` 引数用の秒表記: 固定小数点で、指数表記にならず、ミリ秒精度。） */
function formatSeconds(seconds: number): string {
  return seconds.toFixed(3);
}

/** `MM:SS` (or `H:MM:SS` when `withHours`) clock label for a keyframe's
 * timestamp — the read_video reference's per-frame `<timestamp>` format.
 * （キーフレームのタイムスタンプ用の `MM:SS`（`withHours` なら `H:MM:SS`）時刻ラベル — read_video の
 * 参照実装におけるフレームごとの `<timestamp>` 形式に合わせている。） */
function formatClock(totalSeconds: number, withHours: boolean): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return withHours ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// 【補足】ファイルの存在確認。ffmpeg が終了コード 0 でもフレームを書かない場合（シーン変化なし等）があるため使う。
async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Shared knobs threaded through one extraction run. （1 回の抽出実行全体に渡して共有する調整値。） */
interface ExtractionContext {
  maxFrames: number;
  sceneThreshold: number;
  maxDimension: number;
  /** Precomputed `-vf` scale expression for every frame (grid-snapped
   * exact dimensions under a token budget, fit-inside box otherwise).
   * （全フレーム共通の、事前計算した `-vf` の scale 式（トークン予算下ではグリッドに合わせた正確な寸法、
   * それ以外は内側に収めるボックス）。） */
  scaleVf: string;
  remainingTimeoutMs: () => number;
  signal: AbortSignal;
}

/** How many uniform-strategy seek extractions run concurrently. （uniform 戦略でシーク抽出を同時に何件実行するか。） */
const SEEK_CONCURRENCY = 4;

// 【補足】1 回のキーフレーム抽出呼び出し。OmniExtractKeyframesTool.createInvocation() で生成される。
class ExtractKeyframesInvocation extends BaseMediaPolicyToolInvocation<ExtractKeyframesParams> {
  constructor(
    params: ExtractKeyframesParams,
    private readonly settingsDefaults: Record<string, unknown>,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const maxFrames =
      this.params.maxFrames ?? EXTRACT_KEYFRAMES_DEFAULTS.maxFrames;
    return `Extract up to ${maxFrames} keyframes from ${path.basename(this.params.inputPath)}`;
  }

  // 【補足】処理の流れ:
  // 1. パラメータを「引数 → settings → EXTRACT_KEYFRAMES_DEFAULTS」の順で解決
  // 2. ffprobe で再生時間・解像度を取得し、フレームの scale 式と実際の出力解像度を決定
  // 3. 戦略を選択（uniform / bucketed / singlePass）して抽出
  // 4. 開示テキスト（1 枚目に共通ヘッダー＋全フレームに時刻マーカー）付きの成果物配列を組み立てて返す
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const settings = this.settingsDefaults;
    const maxFrames = Math.floor(
      this.params.maxFrames ??
        readNumber(settings, 'maxFrames') ??
        EXTRACT_KEYFRAMES_DEFAULTS.maxFrames,
    );
    const sceneThreshold =
      this.params.sceneThreshold ??
      readNonNegativeNumber(settings, 'sceneThreshold') ??
      EXTRACT_KEYFRAMES_DEFAULTS.sceneThreshold;
    const maxDimension =
      this.params.maxDimension ??
      readNumber(settings, 'maxDimension') ??
      EXTRACT_KEYFRAMES_DEFAULTS.maxDimension;
    const strategy =
      this.params.strategy ??
      readStrategy(settings) ??
      EXTRACT_KEYFRAMES_DEFAULTS.strategy;
    const fps =
      this.params.fps ??
      readNumber(settings, 'fps') ??
      EXTRACT_KEYFRAMES_DEFAULTS.fps;
    const startSec =
      this.params.startSec ?? readNonNegativeNumber(settings, 'startSec');
    const endSec = this.params.endSec ?? readNumber(settings, 'endSec');
    const frameTokenBudget = this.params.frameTokenBudget ?? readTier(settings);
    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'video',
        signal,
      );
      const durationSeconds =
        probe.durationMs !== undefined && probe.durationMs > 0
          ? probe.durationMs / 1000
          : undefined;

      // Frame sizing: a token budget snaps frames onto the model patch
      // grid (the metered unit); otherwise the longest-edge box applies.
      // Grid sizing needs the source dimensions — without them the box
      // filter is the honest fallback.
      //
      // 日本語
      // フレームのサイズ決定: トークン予算があればフレームをモデルのパッチグリッド（課金単位）に合わせる。
      // そうでなければ長辺ボックスを適用する。グリッドへの合わせ込みには元の寸法が必要で、それが無い場合は
      // ボックスフィルタが誠実なフォールバックである。
      let scaleVf = scaleFilter(maxDimension);
      // Delivered frame dimensions for the per-frame disclosure — derived from
      // THIS file's source dimensions and the requested budget, using the same
      // sizing the ffmpeg scale filter applies. Without it the model sees only
      // the source resolution and cannot tell the frame it received was
      // downscaled. Varies per input file / budget; empty when the source
      // dimensions are unknown (the box filter's output is then indeterminate).
      //
      // 日本語
      // フレームごとの開示テキスト用の、配信されるフレーム寸法 — 「この」ファイルの元寸法と要求された予算から、
      // ffmpeg の scale フィルタと同じサイズ決定で導出する。これが無いとモデルには元の解像度しか見えず、受け取った
      // フレームが縮小されたことを判別できない。入力ファイル/予算ごとに変わり、元寸法が不明なときは空
      // （その場合ボックスフィルタの出力は確定できない）。
      const sourceDimsKnown =
        probe.width !== undefined &&
        probe.height !== undefined &&
        probe.width > 0 &&
        probe.height > 0;
      let deliveredResolution = '';
      if (frameTokenBudget && sourceDimsKnown) {
        // Token-budget path: scale=W:H is applied verbatim, so W×H is exact.
        // （トークン予算経路: scale=W:H がそのまま適用されるので、W×H は正確。
        // 【補足】`probe.width!` の `!` は非 null アサーション（sourceDimsKnown で確認済みのため型だけ外す）。）
        const target = videoFrameDimensionsForTokenBudget(
          probe.width!,
          probe.height!,
          frameTokenBudget,
        );
        scaleVf = `scale=${target.width}:${target.height}`;
        deliveredResolution = `${target.width}×${target.height}`;
      } else if (sourceDimsKnown) {
        // Box path: mirror scaleFilter()'s fit-inside-maxDimension (longest
        // edge capped, aspect preserved, never enlarged).
        // （ボックス経路: scaleFilter() の「maxDimension の内側に収める」動作を再現する（長辺に上限、
        // 縦横比を保持、決して拡大しない）。）
        const factor = Math.min(
          1,
          maxDimension / Math.max(probe.width!, probe.height!),
        );
        deliveredResolution = `${Math.round(probe.width! * factor)}×${Math.round(probe.height! * factor)}`;
      }

      // ALL ffmpeg passes share ONE wall-clock budget, keeping the
      // invocation within the configured timeout no matter how many
      // per-bucket runs it takes.
      //
      // 日本語
      // 「すべての」ffmpeg パスは 1 つの実時間予算を共有し、区間ごとの実行が何回必要になっても、呼び出し全体を
      // 設定されたタイムアウト内に保つ。
      const remainingTimeoutMs = createPolicyToolTimeoutBudget(this.timeoutMs);
      const context: ExtractionContext = {
        maxFrames,
        sceneThreshold,
        maxDimension,
        scaleVf,
        remainingTimeoutMs,
        signal,
      };

      // Strategy selection: uniform (dynamic-fps even sampling) needs a
      // known duration to place timestamps — without one the scene paths
      // are the fallback. Bucketed scene extraction remains the default:
      // it spreads the frames across the FULL duration instead of
      // stopping at the first maxFrames scene changes (which front-loads
      // every frame into the opening minutes of a long video). The
      // single-pass path remains for unknown duration (no way to place
      // buckets) and single-frame requests (one bucket ≡ one pass).
      //
      // 日本語
      // 戦略の選択: uniform（動的 fps の均等サンプリング）はタイムスタンプを配置するために既知の再生時間が
      // 必要 — 無ければシーン系の経路がフォールバックになる。区間分割のシーン抽出が引き続き既定である: 最初の
      // maxFrames 回のシーン変化で止まる（長い動画の冒頭数分にすべてのフレームが偏る）のではなく、「全長」に
      // フレームを散らすため。単一パス経路は、再生時間が不明な場合（区間を配置できない）と 1 フレームだけの要求
      // （1 区間 ≡ 1 パス）のために残っている。
      const extraction =
        strategy === 'uniform' && durationSeconds !== undefined
          ? await this.extractUniform(context, durationSeconds, {
              fps,
              startSec,
              endSec,
            })
          : durationSeconds !== undefined && maxFrames > 1
            ? await this.extractBucketed(context, durationSeconds)
            : await this.extractSinglePass(context);
      // 【補足】各抽出メソッドは「エラー ToolResult」か「フレーム配列」を返す。Array.isArray で判別する。
      if (!Array.isArray(extraction)) {
        return extraction;
      }
      const frames = extraction;

      const bucketed =
        strategy !== 'uniform' &&
        durationSeconds !== undefined &&
        maxFrames > 1;
      const originalDuration =
        durationSeconds !== undefined
          ? `${Math.round(durationSeconds)}s`
          : formatBytesShort(inputSizeBytes);
      const originalResolution =
        probe.width !== undefined && probe.height !== undefined
          ? `/${probe.width}×${probe.height}`
          : '';
      // D8: full-duration coverage may only be claimed when every bucket
      // actually yielded a frame — an early budget stop or a failed
      // bucket leaves unsampled spans, and the model must be told so it
      // does not answer questions about footage it never saw.
      //
      // 日本語
      // D8: 全長を網羅したと主張してよいのは、すべての区間が実際にフレームを産出した場合だけ — 予算による早期停止
      // や失敗した区間はサンプリングされていない区間を残すので、モデルが見ていない映像について質問に答えない
      // よう、それを伝えなければならない。
      // 【補足】文言（中国語）: '均匀抽帧（动态帧率…）' = 均等抽出（動的フレームレート）、'静态抽帧（全片分桶采样）' =
      // 静止フレーム抽出（全編を区間分割サンプリング）、'仅覆盖 x/y 个分桶，其余时段未采样' = x/y 区間のみ網羅、残りは未サンプリング。
      const samplingNote =
        strategy === 'uniform'
          ? `均匀抽帧（动态帧率 ${fps}fps 目标，共 ${frames.length} 帧）`
          : bucketed
            ? frames.length < maxFrames
              ? `静态抽帧（全片分桶采样，仅覆盖 ${frames.length}/${maxFrames} 个分桶，其余时段未采样）`
              : '静态抽帧（全片分桶采样）'
            : '静态抽帧';

      // The shared context (source, per-frame resolution, sampling method,
      // temporal-loss caveat, look-closer hint) is IDENTICAL across all N
      // frames, so it is emitted ONCE as a header on the first frame's
      // disclosure; every later frame carries only its own short timestamp
      // marker. Repeating the full paragraph on all 32 frames bloated the
      // delivered prompt with ~30 duplicate copies of the same text.
      //
      // 日本語
      // 共有コンテキスト（元動画、フレームごとの解像度、サンプリング方法、時間的損失の注意書き、よく見るための
      // ヒント）は N 枚すべてで「同一」なので、1 枚目のフレームの開示テキストにヘッダーとして「1 回だけ」出し、
      // 以降のフレームには自分の短いタイムスタンプマーカーだけを付ける。32 枚すべてに全段落を繰り返していた頃は、
      // 同じ文の約 30 個の重複で配信プロンプトが肥大化していた。
      // 【補足】ヘッダー（中国語）の要旨: 「元動画 → キーフレーム（縮小後の解像度）、抽出方法、時間的連続性は失われる。
      // 劣化フレームは文字・小物体・正確な数え上げには不十分: まず omni_extract_keyframes（uniform、startSec、endSec）
      // で疑わしい区間を密に抽出して特定し、次に omni_clip_video で 20 秒以内を切り出して read_file でネイティブ動画を
      // 見よ。見えない細部を推測で答えるな」。
      const header = `原视频 ${originalDuration}${originalResolution} → 关键帧${deliveredResolution ? `，缩放至 ${deliveredResolution}` : ''}，${samplingNote}，时间连续性丢失。降质帧不足以辨识文字/小物体/精确计数：先用 omni_extract_keyframes（strategy=uniform、startSec、endSec）在疑似区间加密抽帧定位，再用 omni_clip_video 截取 ≤20s 后 read_file 看原生视频。看不清的细节不要凭猜测作答`;
      // Per-frame markers use the read_video `<MM:SS>` (H:MM:SS past an hour)
      // clock format; hours are shown for all frames when the source runs ≥1h
      // so the format is uniform across the set.
      //
      // 日本語
      // フレームごとのマーカーは read_video の `<MM:SS>`（1 時間超は H:MM:SS）時刻形式を使う。元動画が 1 時間以上なら
      // 全フレームで時を表示し、セット全体で形式を揃える。
      const withHours = (durationSeconds ?? 0) >= 3600;

      const artifacts: ToolArtifact[] = [];
      for (const [index, frame] of frames.entries()) {
        const sizeBytes = (
          await fs.stat(path.join(this.params.outputDir, frame.fileName))
        ).size;
        const t = frame.timeSeconds;
        // 【補足】時刻が不明なら「<关键帧 i/N>」（キーフレーム i/N 枚目）という番号マーカーにする。
        const marker =
          t !== undefined && Number.isFinite(t)
            ? `<${formatClock(t, withHours)}>`
            : `<关键帧 ${index + 1}/${frames.length}>`;
        artifacts.push({
          kind: 'image',
          storage: 'workspace',
          title: `Keyframe ${index + 1}/${frames.length}`,
          workspacePath: frame.fileName,
          mimeType: 'image/jpeg',
          sizeBytes,
          metadata: {
            // First frame: header + its marker; the rest: marker only. D8 is
            // still satisfied — every lossy frame carries a non-empty
            // disclosure.
            // （1 枚目: ヘッダー＋自分のマーカー。残り: マーカーのみ。それでも D8 は満たされる — 非可逆な
            // すべてのフレームが空でない開示テキストを持つ。）
            omniDisclosure: index === 0 ? `${header}\n${marker}` : marker,
            // Marks the artifact as a sampled excerpt for downstream role
            // consumers (output routing selectors, memory coverage).
            // （下流の役割の利用者（出力ルーティングのセレクター、メモリの網羅範囲）向けに、成果物を
            // サンプリングされた抜粋として印付ける。）
            omniRole: 'keyframe',
          },
        });
      }

      const summary = `Extracted ${frames.length} keyframe(s) from ${path.basename(this.params.inputPath)} (${originalDuration}${originalResolution})`;
      const outputPaths = frames
        .map((frame) => path.join(this.params.outputDir, frame.fileName))
        .join('\n');
      // Not mediaPolicyToolSuccess: that helper encodes the common
      // one-artifact contract, while this is the multi-artifact tool —
      // every frame is its own artifact with its own disclosure.
      //
      // 日本語
      // mediaPolicyToolSuccess は使わない: あのヘルパーは共通の「成果物 1 つ」の契約を表すが、これは複数成果物の
      // ツールである — 各フレームが独自の開示テキストを持つ独立した成果物になる。
      return {
        llmContent:
          `${summary}\nOutput files:\n${outputPaths}\n` +
          'Use read_file with these absolute paths to inspect the results.',
        returnDisplay: summary,
        artifacts,
      };
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }

  /**
   * Full-duration coverage: split the timeline into `maxFrames` equal
   * buckets and extract one frame per bucket — a scene change from the
   * bucket's opening window when one exists, the bucket midpoint
   * otherwise. Input seeking (`-ss` before `-i`) jumps straight to each
   * bucket without decoding the preceding footage; it also resets
   * pts to ~0, so the absolute timestamp is bucketStart + showinfo
   * pts_time. Individual bucket failures are tolerated (the last one is
   * kept for the zero-frames diagnostic); the loop stops early when the
   * shared budget is exhausted.
   *
   * 日本語
   * 全長の網羅: タイムラインを `maxFrames` 個の等しい区間に分け、区間ごとに 1 フレームを抽出する — 区間冒頭の
   * 窓にシーン変化があればそれを、無ければ区間の中点を使う。入力シーク（`-i` の前の `-ss`）は手前の映像を
   * デコードせずに各区間へ直接飛ぶ。これは pts もほぼ 0 にリセットするので、絶対タイムスタンプは
   * 区間開始 + showinfo の pts_time になる。個々の区間の失敗は許容する（最後の失敗はフレーム 0 枚時の診断用に
   * 保持する）。共有予算を使い切るとループは早期に止まる。
   */
  private async extractBucketed(
    context: ExtractionContext,
    durationSeconds: number,
  ): Promise<ToolResult | ExtractedFrame[]> {
    const { maxFrames, sceneThreshold, scaleVf, remainingTimeoutMs, signal } =
      context;
    const bucket = durationSeconds / maxFrames;
    const window = Math.min(bucket, SCENE_SEARCH_WINDOW_SECONDS);
    const frames: ExtractedFrame[] = [];
    let lastFailure: FfmpegRunResult | undefined;

    for (let i = 0; i < maxFrames; i++) {
      if (remainingTimeoutMs() <= 1) {
        break;
      }
      const bucketStart = i * bucket;
      // Frame index is the natural variant; the source stem keeps two
      // videos' frames from colliding in one persistent outputDir.
      // （フレーム番号が自然なバリアント。元ファイルの語幹により、1 つの永続的な outputDir で 2 本の動画の
      // フレームが衝突しない。例: `movie-keyframe-0003.jpg`。）
      const fileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'keyframe',
        variant: String(i + 1).padStart(4, '0'),
        extension: '.jpg',
      });
      const outputPath = path.join(this.params.outputDir, fileName);

      // Scene attempt: first scene change within the bucket's opening
      // window. `-update 1` lets ffmpeg write a literal (non-pattern)
      // image filename; `-frames:v 1` stops the decode at the first hit.
      //
      // 日本語
      // シーンの試行: 区間冒頭の窓内で最初のシーン変化を探す。`-update 1` で ffmpeg は（連番パターンでない）
      // 固定の画像ファイル名に書き込める。`-frames:v 1` で最初に見つかった時点でデコードを止める。
      // 【補足】select='gt(scene,閾値)' はシーン変化スコアが閾値を超えるフレームだけを通すフィルタ。
      // -vsync vfr は選ばれなかったフレームを複製せずに捨てる指定、-q:v 4 は JPEG 品質（小さいほど高品質）。
      const sceneRun = await runFfmpeg(
        [
          '-y',
          '-ss',
          formatSeconds(bucketStart),
          '-t',
          formatSeconds(window),
          '-i',
          this.params.inputPath,
          '-vf',
          `select='gt(scene,${sceneThreshold})',${scaleVf},showinfo`,
          '-vsync',
          'vfr',
          '-frames:v',
          '1',
          '-q:v',
          '4',
          '-update',
          '1',
          outputPath,
        ],
        { signal, timeoutMs: remainingTimeoutMs() },
      );
      if (signal.aborted) {
        return mediaPolicyToolError('keyframe extraction aborted');
      }
      if (sceneRun.code === 0 && (await fileExists(outputPath))) {
        const pts = parseShowinfoTimestamps(sceneRun.stderr)[0];
        frames.push({
          fileName,
          timeSeconds:
            bucketStart +
            (pts !== undefined && Number.isFinite(pts) ? pts : window / 2),
        });
        continue;
      }
      if (sceneRun.code !== 0) {
        lastFailure = sceneRun;
      }

      // Midpoint fallback: no scene change in the window (static or
      // slow footage) — take the bucket's midpoint frame instead so the
      // bucket still contributes coverage.
      //
      // 日本語
      // 中点フォールバック: 窓内にシーン変化が無い（静止した、または動きの遅い映像） — 代わりに区間の中点の
      // フレームを取り、その区間も網羅に寄与するようにする。
      const midpoint = bucketStart + bucket / 2;
      const midpointRun = await runFfmpeg(
        [
          '-y',
          '-ss',
          formatSeconds(midpoint),
          '-i',
          this.params.inputPath,
          '-vf',
          scaleVf,
          '-frames:v',
          '1',
          '-q:v',
          '4',
          '-update',
          '1',
          outputPath,
        ],
        { signal, timeoutMs: remainingTimeoutMs() },
      );
      if (signal.aborted) {
        return mediaPolicyToolError('keyframe extraction aborted');
      }
      if (midpointRun.code === 0 && (await fileExists(outputPath))) {
        frames.push({ fileName, timeSeconds: midpoint });
      } else if (midpointRun.code !== 0) {
        lastFailure = midpointRun;
      }
    }

    if (frames.length === 0) {
      return mediaPolicyToolError(
        lastFailure !== undefined
          ? ffmpegFailureMessage(
              lastFailure,
              'extracting keyframes from',
              this.params.inputPath,
            )
          : `no keyframes could be extracted from ${path.basename(this.params.inputPath)}`,
      );
    }
    return frames;
  }

  /**
   * Uniform strategy (⓫, ported from the plugin's
   * `compute_dynamic_fps` + `extract_frames_by_seeking`): the frame
   * count adapts to the window length — clamp(window × fps, 1,
   * maxFrames) — so long videos automatically thin out (the effective
   * fps is nframes/window, capped at the native frame rate), and every
   * timestamp is extracted by its own input-side seek (`-ss` before
   * `-i`: no decode of the preceding footage) with bounded concurrency.
   * `startSec`/`endSec` bound the sampling window (clip-and-sample in
   * one pass). Per-frame timestamps are exact by construction.
   *
   * 日本語
   * 均等戦略（⓫、プラグインの `compute_dynamic_fps` + `extract_frames_by_seeking` からの移植）: フレーム数は
   * 窓の長さに適応する — clamp(窓 × fps, 1, maxFrames) — ので長い動画は自動的に間引かれる（実効 fps は
   * フレーム数/窓で、元のフレームレートが上限）。各タイムスタンプは個別の入力側シーク（`-i` の前の `-ss`:
   * 手前の映像をデコードしない）で同時実行数を制限して抽出される。`startSec`/`endSec` がサンプリング窓を
   * 区切る（切り出しとサンプリングを 1 回で）。フレームごとのタイムスタンプは構造上正確である。
   * 【注意: 実装との差異】「元のフレームレートが上限」の処理は実装されていない（probe.frameRate を参照しない）。
   */
  private async extractUniform(
    context: ExtractionContext,
    durationSeconds: number,
    options: { fps: number; startSec?: number; endSec?: number },
  ): Promise<ToolResult | ExtractedFrame[]> {
    const { maxFrames, scaleVf, remainingTimeoutMs, signal } = context;
    const { fps } = options;
    const windowStart = Math.max(0, options.startSec ?? 0);
    if (windowStart >= durationSeconds) {
      return mediaPolicyToolError(
        `startSec (${windowStart}) is at or beyond the end of the video (${Math.round(durationSeconds)}s)`,
      );
    }
    const windowEnd = Math.min(
      options.endSec ?? durationSeconds,
      durationSeconds,
    );
    if (windowEnd <= windowStart) {
      return mediaPolicyToolError(
        `the sampling window [${windowStart}–${windowEnd}] is empty`,
      );
    }
    const windowSeconds = windowEnd - windowStart;
    // compute_dynamic_fps: nframes = clamp(duration × fps, min, max).
    // （compute_dynamic_fps: フレーム数 = clamp(再生時間 × fps, 最小, 最大)。
    // 【補足】例: 窓 600 秒・fps 1・maxFrames 8 → 8 枚。窓 5 秒・fps 1 → 5 枚。）
    const nframes = Math.max(
      1,
      Math.min(maxFrames, Math.floor(windowSeconds * fps)),
    );
    // Evenly spaced timestamps across the window (midpoints of equal
    // slices: the first frame is not always t=0 and the last not t=end,
    // so the sample set covers the window symmetrically).
    //
    // 日本語
    // 窓全体に等間隔のタイムスタンプ（等分した各スライスの中点: 最初のフレームは必ずしも t=0 でなく、最後も
    // t=end ではないので、サンプル集合が窓を対称に覆う）。
    // 【補足】例: 窓 [0, 80)、4 枚 → slice 20 → 10, 30, 50, 70 秒。
    const slice = windowSeconds / nframes;
    const timestamps = Array.from(
      { length: nframes },
      (_, i) => windowStart + (i + 0.5) * slice,
    );

    // 【補足】caption-audio.ts と同じ簡易ワーカープール。SEEK_CONCURRENCY 個のワーカーが共有カウンタから
    // 次の番号を取り、結果を index 位置に格納する（失敗・予算切れの位置は undefined のまま残る）。
    const outcomes: Array<ExtractedFrame | undefined> = new Array(nframes);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = nextIndex++;
        if (index >= nframes) return;
        if (remainingTimeoutMs() <= 1) return;
        const timestamp = timestamps[index];
        const fileName = policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'keyframe',
          variant: String(index + 1).padStart(4, '0'),
          extension: '.jpg',
        });
        const outputPath = path.join(this.params.outputDir, fileName);
        // One seek per timestamp (the plugin's extract_frames_by_seeking
        // shape): input-side -ss jumps straight to the position; a single
        // frame is decoded.
        // （タイムスタンプごとに 1 回のシーク（プラグインの extract_frames_by_seeking の形）: 入力側の -ss で
        // その位置へ直接飛び、1 フレームだけをデコードする。）
        const run = await runFfmpeg(
          [
            '-y',
            '-ss',
            formatSeconds(timestamp),
            '-i',
            this.params.inputPath,
            '-vf',
            scaleVf,
            '-frames:v',
            '1',
            '-q:v',
            '4',
            '-update',
            '1',
            outputPath,
          ],
          { signal, timeoutMs: remainingTimeoutMs() },
        );
        if (signal.aborted) return;
        if (run.code === 0 && (await fileExists(outputPath))) {
          outcomes[index] = { fileName, timeSeconds: timestamp };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SEEK_CONCURRENCY, nframes) }, worker),
    );
    if (signal.aborted) {
      return mediaPolicyToolError('keyframe extraction aborted');
    }
    // 【補足】`(f): f is ExtractedFrame` はユーザー定義型ガード。filter 後の配列型から undefined を除外できる。
    const frames = outcomes.filter((f): f is ExtractedFrame => f !== undefined);
    if (frames.length === 0) {
      return mediaPolicyToolError(
        `no keyframes could be extracted from ${path.basename(this.params.inputPath)}`,
      );
    }
    return frames;
  }

  /**
   * Single-pass scene detection (legacy path): frame 0 always selected,
   * then every frame whose scene score exceeds the threshold, capped at
   * maxFrames. Only used when the duration is unknown (buckets cannot
   * be placed) or a single frame was requested. showinfo (after select)
   * logs one stderr line per KEPT frame with its pts_time — the
   * timestamps feed the per-frame disclosures.
   *
   * 日本語
   * 単一パスのシーン検出（legacy 経路）: フレーム 0 は常に選ばれ、その後シーンスコアが閾値を超えるフレームを
   * すべて選ぶ（maxFrames で上限）。再生時間が不明（区間を配置できない）か 1 フレームだけ要求された場合にのみ
   * 使う。（select の後の）showinfo は「残された」フレームごとに pts_time 付きの stderr 行を 1 行出す —
   * そのタイムスタンプがフレームごとの開示テキストの材料になる。
   */
  private async extractSinglePass(
    context: ExtractionContext,
  ): Promise<ToolResult | ExtractedFrame[]> {
    const { maxFrames, sceneThreshold, scaleVf, remainingTimeoutMs, signal } =
      context;
    // Same self-describing scheme as the bucketed path, expressed as an
    // ffmpeg output pattern. `%04d` is ffmpeg's own frame counter.
    // （区間分割経路と同じ自己説明的な命名方式を ffmpeg の出力パターンとして表したもの。`%04d` は ffmpeg 自身の
    // フレームカウンタ。）
    const frameNameTemplate = policyOutputFileName({
      inputPath: this.params.inputPath,
      operation: 'keyframe',
      variant: '%04d',
      extension: '.jpg',
    });
    const outputPattern = path.join(this.params.outputDir, frameNameTemplate);
    // Clear any stale frames of THIS source left in outputDir by a prior
    // run: ffmpeg's %04d counter restarts at 1 each run, so a previous
    // extraction that produced MORE frames leaves higher-numbered files
    // that share this source's name template. Unlike the bucketed/uniform
    // paths — which return the exact files they tracked writing — this
    // path recovers its result by listing the directory (below), and a
    // directory listing cannot tell a fresh frame from a stale one. So a
    // shorter run would otherwise emit the prior run's extra frames as its
    // own, annotated with `timeSeconds: undefined` (no matching showinfo
    // pts). Starting from a clean set makes the listing this-run-only.
    // Re-running an operation supersedes its own output (see
    // mediaPolicyTool `policyOutputFileName` docstring).
    //
    // 日本語
    // 前回の実行が outputDir に残した「この」元動画の古いフレームを消す: ffmpeg の %04d カウンタは実行ごとに 1 から
    // 始まるので、より多くのフレームを出した前回の抽出は、この元動画の名前テンプレートを共有する大きい番号の
    // ファイルを残す。区間分割/均等経路 — 書き込みを追跡したファイルをそのまま返す — とは違い、この経路は結果を
    // ディレクトリ一覧（下記）から回収し、ディレクトリ一覧では新しいフレームと古いフレームを区別できない。
    // そのため、そうしないと短い実行が前回の余分なフレームを自分のものとして、`timeSeconds: undefined`
    // （対応する showinfo の pts がない）付きで出力してしまう。きれいな状態から始めることで、一覧を今回の実行分
    // だけにする。操作の再実行は自分の出力を置き換える（mediaPolicyTool の `policyOutputFileName` の docstring 参照）。
    const staleFrames = await listFrameFiles(
      this.params.outputDir,
      frameNameTemplate,
    );
    await Promise.all(
      staleFrames.map((name) =>
        fs
          .rm(path.join(this.params.outputDir, name), { force: true })
          .catch(() => {}),
      ),
    );
    const scenePass = await runFfmpeg(
      [
        '-y',
        '-i',
        this.params.inputPath,
        '-vf',
        `select='eq(n,0)+gt(scene,${sceneThreshold})',${scaleVf},showinfo`,
        '-vsync',
        'vfr',
        '-frames:v',
        String(maxFrames),
        '-q:v',
        '4',
        outputPattern,
      ],
      { signal, timeoutMs: remainingTimeoutMs() },
    );
    if (signal.aborted) {
      return mediaPolicyToolError('keyframe extraction aborted');
    }
    if (scenePass.code !== 0) {
      return mediaPolicyToolError(
        ffmpegFailureMessage(
          scenePass,
          'extracting keyframes from',
          this.params.inputPath,
        ),
      );
    }

    // 【補足】一覧の順番と showinfo のタイムスタンプ順は同じ出力順なので、インデックスで対応付ける。
    const frameFiles = await listFrameFiles(
      this.params.outputDir,
      frameNameTemplate,
    );
    if (frameFiles.length === 0) {
      return mediaPolicyToolError(
        `no keyframes could be extracted from ${path.basename(this.params.inputPath)}`,
      );
    }
    const timestamps = parseShowinfoTimestamps(scenePass.stderr);
    return frameFiles.map((fileName, index) => {
      const t = timestamps[index];
      return {
        fileName,
        timeSeconds: t !== undefined && Number.isFinite(t) ? t : undefined,
      };
    });
  }
}

/**
 * `omni_extract_keyframes` — still frames covering the FULL video
 * duration (ffmpeg): the timeline is split into `maxFrames` equal
 * buckets and each bucket contributes one frame — a scene change from
 * its opening window when one exists, its midpoint otherwise — scaled to
 * fit `maxDimension`, as JPEG artifacts with per-frame timestamps in the
 * disclosure (mapping doc §6.1). Single-pass scene detection remains for
 * unknown duration or single-frame requests. This is the multi-artifact
 * policy tool — every frame is promoted in one atomic invocation
 * transaction.
 *
 * 日本語
 * `omni_extract_keyframes` — 動画の「全長」を網羅する静止フレーム（ffmpeg）: タイムラインを `maxFrames` 個の
 * 等しい区間に分け、各区間が 1 フレームを提供する — 冒頭の窓にシーン変化があればそれ、無ければ中点 —
 * それを `maxDimension` に収まるよう縮小し、開示テキストにフレームごとのタイムスタンプを持つ JPEG 成果物と
 * する（マッピング文書 §6.1）。単一パスのシーン検出は、再生時間不明または 1 フレーム要求のために残っている。
 * これは複数成果物のポリシーツールである — すべてのフレームが 1 つのアトミックな呼び出しトランザクションで
 * 昇格（promote）される。
 * 【補足】uniform 戦略（extractUniform）についてはこの説明に含まれていない。
 */
export class OmniExtractKeyframesTool extends BaseMediaPolicyTool<ExtractKeyframesParams> {
  constructor(config: MediaPolicyToolConfigView) {
    super(
      OMNI_EXTRACT_KEYFRAMES_TOOL_NAME,
      'ExtractKeyframes',
      'Extracts representative still frames spread across the full video duration (per-segment scene detection with midpoint fallback), producing JPEG keyframes with per-frame timestamps and a disclosure of the temporal loss.',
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
    params: ExtractKeyframesParams,
  ): ToolInvocation<ExtractKeyframesParams, ToolResult> {
    return new ExtractKeyframesInvocation(
      params,
      resolvePolicyToolSettings(this.configView, this.name),
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
