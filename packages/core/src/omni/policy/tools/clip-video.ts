/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_clip_video` ツールの実装。動画から指定時間範囲（startSec / durationSec）を
// ffmpeg（libx264 + AAC）でフレーム単位に正確に切り出し、MP4 として出力する。元の音声トラックも保持する。
// 追加の特徴: ①outputDir 省略時は元動画と同じディレクトリに書く ②同じ元動画のクリップ数が
// ソフト予算（既定 3）を超えると、モデルへの結果に「これ以上の試し切りはやめよ」という制動メッセージを付ける。
// 共通基盤は media-policy-tool.ts、ffmpeg 実行は packages/core/src/omni/ffmpeg.ts。
// 登録は packages/core/src/config/config.ts（Omni 有効時）。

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
  MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
  mediaPolicyToolError,
  mediaPolicyToolFailure,
  mediaPolicyToolSuccess,
  policyOutputFileName,
  policyOutputStem,
  resolvePolicyToolTimeoutMs,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';

export const OMNI_CLIP_VIDEO_TOOL_NAME = ToolNames.OMNI_CLIP_VIDEO;

/**
 * Soft budget on model-initiated clips of ONE source before the tool starts
 * nudging the caller to stop. Measured on Video-MME-v2: items where the model
 * clipped 1–3 times scored +11.8pt over not clipping, but items that clipped
 * 4+ times scored identically to not clipping (zero accuracy gain) while
 * spending 10–50× the tokens — an unbounded "clip → didn't find it → clip
 * again → sweep the whole film" loop. Past this count the tool appends a brake
 * to its result: answer from what you have, or densify-locate first. Soft, not
 * a hard block — a legitimate Nth clip still runs; overridable via
 * `policyTools.omni_clip_video.settings.softClipBudget`.
 *
 * 日本語
 * モデルが起点となる、同一の元動画に対するクリップ回数のソフト予算。これを超えるとツールは呼び出し元に
 * 止めるよう促し始める。Video-MME-v2 での計測: モデルが 1〜3 回クリップした問題はクリップしない場合より
 * +11.8pt 高かったが、4 回以上クリップした問題はクリップしない場合と同じ得点（精度向上ゼロ）で、トークンは
 * 10〜50 倍消費していた — 「切る → 見つからない → また切る → 映画全体を総なめ」という際限のないループである。
 * この回数を超えると、ツールは結果に制動（brake）を付け足す: 手元の情報で答えるか、まず密に位置を特定せよ、と。
 * ハードブロックではなくソフト — 正当な N 回目のクリップは実行される。
 * `policyTools.omni_clip_video.settings.softClipBudget` で上書きできる。
 */
export const DEFAULT_CLIP_SOFT_BUDGET = 3;

/** Fixed-call default encode parameters (mapping doc §6.1): clip is a
 * time-axis cut, NOT a degradation — crf 23 preserves quality; lowering
 * resolution/bit rate is omni_downscale_video's job.
 * （固定呼び出し時の既定エンコードパラメータ（マッピング文書 §6.1）: クリップは時間軸の切り取りであって
 * 劣化では「ない」 — crf 23 で品質を保つ。解像度/ビットレートを下げるのは omni_downscale_video の仕事。
 * 【補足】crf は x264 の画質指標（小さいほど高画質、23 が既定値）。preset は速度と圧縮率のトレードオフ。） */
export const CLIP_VIDEO_DEFAULTS = {
  crf: 23,
  preset: 'veryfast',
} as const;

// 【補足】ツール引数の型。softClipBudget は operatorOnlyParams（モデルからは指定不可）。
export interface ClipVideoParams extends MediaPolicyIoParams {
  /** Clip start in seconds (default 0). （クリップの開始位置（秒、既定 0）。） */
  startSec?: number;
  /** Clip duration in seconds (default: to the end of the video). （クリップの長さ（秒、既定: 動画の終わりまで）。） */
  durationSec?: number;
  /** Number of clips before the model receives a soft stop reminder. （モデルがソフトな停止リマインダーを受け取るまでのクリップ数。） */
  softClipBudget?: number;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  startSec: {
    type: 'number',
    description: 'Clip start position in seconds. Default 0.',
    minimum: 0,
  },
  durationSec: {
    type: 'number',
    description: 'Clip duration in seconds. Default: from startSec to the end.',
    exclusiveMinimum: 0,
  },
  softClipBudget: {
    type: 'number',
    description:
      'Positive integer clip count that triggers the soft stop reminder. Default 3.',
    minimum: 1,
    multipleOf: 1,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  // '3': clips retain their source audio. Pre-'3' cached clips are
  // video-only and cannot be reused under the new media contract.
  //
  // 日本語
  // '3': クリップは元の音声を保持する。'3' より前にキャッシュされたクリップは映像のみなので、新しい
  // メディア契約の下では再利用できない。
  // 【補足】version は劣化キャッシュのフィンガープリントの一部。上げると古いキャッシュが無効になる。
  version: '3',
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
  operatorOnlyParams: ['softClipBudget'],
};

/** "12s" / "12.4s" — seconds with at most one decimal. （"12s" / "12.4s" — 小数第 1 位までの秒表記。） */
function formatSeconds(seconds: number): string {
  return `${Math.round(seconds * 10) / 10}s`;
}

// 【補足】1 回のクリップ呼び出し。OmniClipVideoTool.createInvocation() で生成され、softBudget も受け取る。
class ClipVideoInvocation extends BaseMediaPolicyToolInvocation<ClipVideoParams> {
  constructor(
    params: ClipVideoParams,
    private readonly timeoutMs: number,
    private readonly softBudget: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const start = this.params.startSec ?? 0;
    const span =
      this.params.durationSec !== undefined
        ? `${formatSeconds(start)}–${formatSeconds(start + this.params.durationSec)}`
        : `${formatSeconds(start)}–end`;
    return `Clip ${path.basename(this.params.inputPath)} to [${span}]`;
  }

  // 【補足】処理の流れ: ①入出力検査 ②ffprobe で全体長取得 ③範囲外・全体を覆う無意味なクリップを拒否
  // ④出力名決定 ⑤ffmpeg で切り出し＋再エンコード ⑥開示テキスト付き成功結果を作成
  // ⑦同一元動画のクリップ数を数え、ソフト予算超過なら llmContent に制動メッセージを追記して返す。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const startSec = this.params.startSec ?? 0;
    const durationSec = this.params.durationSec;
    try {
      await assertMediaPolicyIo(this.params);
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'video',
        signal,
      );
      const totalSeconds =
        probe.durationMs !== undefined ? probe.durationMs / 1000 : undefined;
      if (totalSeconds !== undefined && startSec >= totalSeconds) {
        return mediaPolicyToolError(
          `startSec (${formatSeconds(startSec)}) is at or beyond the end of the video (${formatSeconds(totalSeconds)})`,
        );
      }
      // Detectable full-span no-op: the effective window covers the whole
      // video, so "clipping" would only run a lossy re-encode and the
      // disclosure would falsely claim content outside the span was
      // discarded. This is a time-axis cut, NOT a degradation tool.
      //
      // 日本語
      // 検出可能な「全範囲」の無操作: 実効範囲が動画全体を覆うので、「クリップ」しても非可逆な再エンコードが
      // 走るだけで、開示テキストは範囲外の内容を捨てたと偽ってしまう。これは時間軸の切り取りであって、
      // 劣化ツールでは「ない」。
      if (
        totalSeconds !== undefined &&
        startSec === 0 &&
        durationSec !== undefined &&
        durationSec >= totalSeconds
      ) {
        return mediaPolicyToolError(
          `the requested span [0–${formatSeconds(durationSec)}] covers the ` +
            `entire video (${formatSeconds(totalSeconds)}) — a no-op clip ` +
            `that would only re-encode (and damage) the input`,
        );
      }

      // Self-describing name: two different spans of one source coexist
      // instead of the later clip destroying the earlier one.
      //
      // 日本語
      // 自己説明的な名前: 同じ元ファイルの異なる 2 つの範囲が共存でき、後のクリップが前のものを壊さない。
      // 【補足】例: `movie-clip-90s+75s.mp4`、長さ省略時は `movie-clip-90s-end.mp4`。
      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'clip',
        variant:
          durationSec !== undefined
            ? `${Math.round(startSec)}s+${Math.round(durationSec)}s`
            : `${Math.round(startSec)}s-end`,
        extension: '.mp4',
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      // Input-side -ss/-t plus a full re-encode: frame-accurate cuts
      // regardless of keyframe placement (`-c copy` snaps to keyframes).
      // The scale filter only forces even dimensions (libx264 hard
      // requirement); resolution is otherwise preserved.
      //
      // 日本語
      // 入力側の -ss/-t と完全な再エンコード: キーフレームの位置に関係なくフレーム単位で正確に切れる
      // （`-c copy` だとキーフレームにスナップしてしまう）。scale フィルタは寸法を偶数に揃えるだけ
      // （libx264 の必須要件）で、それ以外は解像度を保つ。
      // 【補足】`-movflags +faststart` は moov アトムを先頭に置き、ダウンロード途中でも再生を開始できる MP4 にする。
      const run = await runFfmpeg(
        [
          '-y',
          '-ss',
          String(startSec),
          ...(durationSec !== undefined ? ['-t', String(durationSec)] : []),
          '-i',
          this.params.inputPath,
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v',
          'libx264',
          '-crf',
          String(CLIP_VIDEO_DEFAULTS.crf),
          '-preset',
          CLIP_VIDEO_DEFAULTS.preset,
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outputPath,
        ],
        { signal, timeoutMs: this.timeoutMs },
      );
      // 【補足】runFfmpeg は reject しないため、中断 → 終了コードの順で明示的に確認する。
      if (signal.aborted) {
        return mediaPolicyToolError('video clipping aborted');
      }
      if (run.code !== 0) {
        return mediaPolicyToolError(
          ffmpegFailureMessage(run, 'clipping', this.params.inputPath),
        );
      }

      // 【補足】開示テキスト（中国語）の例: 「原 600s → 片段 [90s–165s] 75s，保留画面，源音轨如存在则一并保留，
      // 片段外内容全部丢弃」（元 600 秒 → 区間 [90s–165s] 75 秒、映像を保持、元の音声トラックがあれば併せて保持、
      // 区間外の内容はすべて破棄）。
      const outputSizeBytes = (await fs.stat(outputPath)).size;
      const endSec =
        durationSec !== undefined
          ? totalSeconds !== undefined
            ? Math.min(startSec + durationSec, totalSeconds)
            : startSec + durationSec
          : totalSeconds;
      const original =
        totalSeconds !== undefined ? formatSeconds(totalSeconds) : '未知时长';
      const endText = endSec !== undefined ? formatSeconds(endSec) : '结尾';
      const spanText =
        endSec !== undefined ? ` ${formatSeconds(endSec - startSec)}` : '';
      const disclosure = `原 ${original} → 片段 [${formatSeconds(startSec)}–${endText}]${spanText}，保留画面，源音轨如存在则一并保留，片段外内容全部丢弃`;

      const success = mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'video',
        title: 'Clipped video',
        mimeType: 'video/mp4',
        sizeBytes: outputSizeBytes,
        disclosure,
        // Marks the artifact as a temporal excerpt for downstream role
        // consumers (output routing selectors, memory coverage).
        //
        // 日本語
        // 下流の役割の利用者（出力ルーティングのセレクター、メモリの網羅範囲）向けに、成果物を時間的な抜粋として印付ける。
        role: 'clip',
      });
      // The clip is not delivered inline; give the model the path to open it.
      // Whether that read yields native video or gets re-downscaled to
      // keyframes is decided downstream by the ingest policies (e.g.
      // movie-keyframes' own duration gate), NOT by this tool — so the hint
      // stays threshold-agnostic and does not promise "native video". The
      // length rule and the re-downscale outcome are surfaced where they are
      // owned: the fixed policy's description, and the keyframe disclosure the
      // re-ingest emits. Kept out of `disclosure` (the D8 media-adjacent
      // text) — model-facing only.
      // Soft clip budget: count clips of THIS source already on disk (they
      // share the self-describing `<stem>-clip-` prefix, incl. the one just
      // written). Past the budget, append a brake — unbounded trial-clipping
      // adds no accuracy over not clipping and burns 10–50× the tokens. Not a
      // hard block: the clip already ran; this only steers the next turn.
      //
      // 日本語
      // クリップはインラインでは配信されないので、モデルに開くためのパスを渡す。その読み込みがネイティブ動画に
      // なるか、キーフレームへ再ダウンスケールされるかは、下流の取り込みポリシー（例: movie-keyframes 自身の
      // 再生時間ゲート）が決めることで、このツールではない — そのためヒントは閾値に依存しない書き方にし、
      // 「ネイティブ動画」を約束しない。長さのルールと再ダウンスケールの結果は、それを所有する場所で示される:
      // 固定ポリシーの説明文と、再取り込み時に出るキーフレームの開示テキストである。`disclosure`
      // （D8 のメディア隣接テキスト）には入れない — モデル向けのみ。
      // ソフトなクリップ予算: この元動画のクリップがディスク上にすでにいくつあるかを数える（それらは
      // 自己説明的な `<stem>-clip-` 接頭辞を共有し、今書いたものも含む）。予算を超えたら制動を付け足す —
      // 際限のない試し切りはクリップしない場合より精度を上げず、トークンを 10〜50 倍消費する。ハードブロック
      // ではない: クリップはすでに実行済みで、これは次のターンを誘導するだけ。
      // 【補足】制動メッセージ（中国語）の要旨: 「この動画はすでに N 回切った。逐次の盲目的な走査は判断を改善せず
      // コストを増やすだけ。見た区間に基づいて答えよ。まだ場面を特定する必要があれば、先に omni_extract_keyframes
      // （strategy='uniform'、startSec、endSec）で疑わしい区間を密にフレーム抽出して絞り込み、正確に 1 区間だけ切れ」。
      // 【推測】同じ stem を持つ別の元ファイル（別ディレクトリの同名ファイル等）のクリップも数に含まれうる。
      let clipBrake = '';
      try {
        const prefix = `${policyOutputStem(this.params.inputPath)}-clip-`;
        const clipCount = (await fs.readdir(this.params.outputDir)).filter(
          (f) => f.startsWith(prefix) && f.endsWith('.mp4'),
        ).length;
        if (clipCount >= this.softBudget) {
          clipBrake =
            `。已对该视频切了 ${clipCount} 段：继续逐段盲扫通常不再提升判断、` +
            `只增开销。请基于已看片段作答；若仍需定位某个画面，先用 ` +
            `omni_extract_keyframes（strategy='uniform'、startSec、endSec）` +
            `在疑似区间加密抽帧锁定，再精准切 1 段，不要继续试切`;
        }
      } catch {
        // outputDir unreadable → skip the brake, never fail the clip on it.
        // （outputDir が読めない → 制動は省略する。それを理由にクリップを失敗させることは決してしない。）
      }
      // 【補足】スプレッド構文で success をコピーし、llmContent だけを差し替えた新しいオブジェクトを返す
      // （「read_file で <パス> を開いてこの区間を確認せよ」という中国語の案内＋制動を追記）。
      return {
        ...success,
        llmContent: `${success.llmContent}。用 read_file 打开 ${outputPath} 查看该片段${clipBrake}`,
      };
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_clip_video` — time-axis cut (ffmpeg): input-side seek plus a
 * frame-accurate re-encode of the selected span (mapping doc §6.1).
 * Everything outside the span is discarded — lossy by definition, with
 * the span disclosed.
 *
 * 日本語
 * `omni_clip_video` — 時間軸での切り取り（ffmpeg）: 入力側シークと、選択範囲のフレーム単位で正確な再エンコード
 * （マッピング文書 §6.1）。範囲外はすべて捨てられる — 定義上非可逆であり、範囲は開示される。
 */
export class OmniClipVideoTool extends BaseMediaPolicyTool<ClipVideoParams> {
  constructor(config: MediaPolicyToolConfigView) {
    super(
      OMNI_CLIP_VIDEO_TOOL_NAME,
      'ClipVideo',
      'Cuts a time span out of a video (frame-accurate re-encode), discarding everything outside the span, with a disclosure of the cut.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          ...MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
          // outputDir is optional for clip: when omitted it defaults to the
          // source video's own directory (see validateToolParamValues). The
          // model was otherwise guessing a path — a wrong guess like
          // `<dir>/clips` failed the call with "output directory not found"
          // and burned a turn.
          //
          // 日本語
          // クリップでは outputDir は任意: 省略時は元動画自身のディレクトリが既定になる
          // （validateToolParamValues を参照）。そうしないとモデルがパスを推測することになり、`<dir>/clips`
          // のような誤った推測は「output directory not found」で呼び出しを失敗させ、1 ターンを無駄にしていた。
          // 【補足】スプレッドした共通スキーマの outputDir をここで上書きし、required からも外している。
          outputDir: {
            type: 'string',
            description:
              'Optional absolute directory to write the clip into; when ' +
              'provided it must already exist (it is not created ' +
              "automatically). Defaults to the source video's own directory " +
              'when omitted.',
          },
          ...TUNABLE_SCHEMA_PROPERTIES,
        },
        additionalProperties: false,
      },
      config,
    );
  }

  override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
    return DESCRIPTOR;
  }

  protected override validateToolParamValues(
    params: ClipVideoParams,
  ): string | null {
    // Default a missing outputDir to the source's own directory so the model
    // never has to invent a path (a wrong guess like `<dir>/clips` used to
    // fail with "output directory not found" and waste a turn). inputPath is
    // already resolved — from resourceId if the model passed one — by the
    // time validation runs, and build() threads this same params object into
    // createInvocation, so the default reaches execute().
    //
    // 日本語
    // 欠けている outputDir を元ファイル自身のディレクトリで補い、モデルがパスを発明しなくて済むようにする
    // （`<dir>/clips` のような誤った推測は以前「output directory not found」で失敗し、1 ターンを無駄にしていた）。
    // 検証が走る時点で inputPath は（モデルが resourceId を渡した場合はそこから）解決済みであり、build() は
    // この同じ params オブジェクトを createInvocation に渡すので、補った既定値は execute() まで届く。
    // 【補足】検証メソッドが引数オブジェクトを書き換える（副作用がある）点に注意。
    if (
      (params.outputDir as string | undefined) === undefined &&
      typeof params.inputPath === 'string' &&
      params.inputPath.length > 0
    ) {
      params.outputDir = path.dirname(params.inputPath);
    }
    const ioError = super.validateToolParamValues(params);
    if (ioError) return ioError;
    // A no-op invocation (full-length "clip") must be rejected at the
    // parameter layer instead of burning a full lossy re-encode on it:
    // both absent, or an explicit startSec of 0 with no duration bound.
    //
    // 日本語
    // 無操作の呼び出し（全長の「クリップ」）は、非可逆な完全再エンコードを無駄に実行する前にパラメータ層で
    // 拒否しなければならない: 両方とも省略されている場合、または startSec が明示的に 0 で長さの指定がない場合。
    if (params.startSec === undefined && params.durationSec === undefined) {
      return 'at least one of startSec / durationSec must be provided';
    }
    if (params.startSec === 0 && params.durationSec === undefined) {
      return (
        'startSec: 0 without durationSec selects the whole video — a no-op ' +
        'clip that would only re-encode (and damage) the input'
      );
    }
    return null;
  }

  // 【補足】ソフト予算は「引数（固定ポリシー/オペレーター指定） → settings → 既定 3」の順で決まる。
  protected createInvocation(
    params: ClipVideoParams,
  ): ToolInvocation<ClipVideoParams, ToolResult> {
    return new ClipVideoInvocation(
      params,
      resolvePolicyToolTimeoutMs(this.configView, this.name),
      params.softClipBudget ?? this.resolveSoftBudget(),
    );
  }

  /** `policyTools.omni_clip_video.settings.softClipBudget` (positive int),
   * else {@link DEFAULT_CLIP_SOFT_BUDGET}.
   * （`policyTools.omni_clip_video.settings.softClipBudget`（正の整数）。無ければ {@link DEFAULT_CLIP_SOFT_BUDGET}。
   * 【補足】media-policy-tool.ts の resolvePolicyToolSettings() と同等の寛容な読み出しを手書きしている。） */
  private resolveSoftBudget(): number {
    const entry = this.configView.getOmniPolicyToolsSettings?.()?.[this.name];
    const settings =
      entry && typeof entry === 'object'
        ? (entry as Record<string, unknown>)['settings']
        : undefined;
    const raw =
      settings && typeof settings === 'object'
        ? (settings as Record<string, unknown>)['softClipBudget']
        : undefined;
    return typeof raw === 'number' && Number.isInteger(raw) && raw > 0
      ? raw
      : DEFAULT_CLIP_SOFT_BUDGET;
  }
}
