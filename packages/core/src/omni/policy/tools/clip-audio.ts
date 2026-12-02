/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_clip_audio` ツールの実装。音声ファイルから指定した時間範囲
// （startMs / durationMs）を ffmpeg で切り出し、wav/mp3/m4a で再エンコードして出力する。
// 「劣化」ではなく時間軸の切り取りなので品質（ビットレート・サンプルレート）は保ち、範囲外を捨てたことを
// 開示テキストで伝える。成果物には role 'clip' を付け、メモリ側で部分的（partial）な内容として扱われる。
// 共通基盤は media-policy-tool.ts、ffmpeg 実行は packages/core/src/omni/ffmpeg.ts の runFfmpeg()。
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
  resolvePolicyToolTimeoutMs,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';

export const OMNI_CLIP_AUDIO_TOOL_NAME = ToolNames.OMNI_CLIP_AUDIO;

/** Fixed-call default encode parameters: clip is a time-axis cut, NOT a
 * degradation — the bit rate preserves quality; lowering it is
 * omni_downsample_audio's job.
 * （固定呼び出し時の既定エンコードパラメータ: クリップは時間軸の切り取りであって劣化では「ない」 —
 * ビットレートは品質を保つ値にする。ビットレートを下げるのは omni_downsample_audio の仕事。） */
export const CLIP_AUDIO_DEFAULTS = {
  bitrateKbps: 128,
} as const;

// 【補足】出力形式ごとの情報: 拡張子、MIME、開示用ラベル、ffmpeg のコーデック引数を生成する関数。
interface OutputFormat {
  /** Output extension, with the leading dot. （先頭のドットを含む出力拡張子。） */
  extension: string;
  mimeType: string;
  label: string;
  codecArgs(bitrateKbps: number): string[];
}

/** Same container/codec mapping as omni_extract_audio. （omni_extract_audio と同じコンテナ/コーデックの対応表。
 * 【補足】wav は非圧縮 16bit PCM なのでビットレート指定を無視する。mp3 は libmp3lame、m4a は AAC。） */
const OUTPUT_FORMATS: Record<string, OutputFormat> = {
  wav: {
    extension: '.wav',
    mimeType: 'audio/wav',
    label: 'WAV',
    codecArgs: () => ['-c:a', 'pcm_s16le'],
  },
  mp3: {
    extension: '.mp3',
    mimeType: 'audio/mpeg',
    label: 'MP3',
    codecArgs: (kbps) => ['-c:a', 'libmp3lame', '-b:a', `${kbps}k`],
  },
  m4a: {
    extension: '.m4a',
    mimeType: 'audio/mp4',
    label: 'M4A',
    codecArgs: (kbps) => ['-c:a', 'aac', '-b:a', `${kbps}k`],
  },
};

/** Minimum clip duration in milliseconds (design doc §3.2: `durationMs`
 * ≥ 1000 — a sub-second clip is almost always a mistake and costs a full
 * re-encode to produce).
 * （クリップの最小長（ミリ秒）。設計文書 §3.2: `durationMs` ≥ 1000 — 1 秒未満のクリップはほぼ確実に
 * 誤りで、それを作るのにも完全な再エンコードのコストがかかる。） */
const MIN_DURATION_MS = 1000;

// 【補足】ツール引数の型。format は文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
export interface ClipAudioParams extends MediaPolicyIoParams {
  /** Clip start position in milliseconds (default 0). （クリップの開始位置（ミリ秒、既定 0）。） */
  startMs?: number;
  /** Clip duration in milliseconds (default: to the end of the audio). （クリップの長さ（ミリ秒、既定: 音声の終わりまで）。） */
  durationMs?: number;
  /** Output container/codec: wav (PCM), mp3, or m4a (AAC). （出力コンテナ/コーデック: wav（PCM）、mp3、m4a（AAC）。） */
  format?: 'wav' | 'mp3' | 'm4a';
  /** Output bit rate in kbit/s (mp3/m4a only; wav is PCM). （出力ビットレート kbit/s（mp3/m4a のみ。wav は PCM）。） */
  bitrateKbps?: number;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  startMs: {
    type: 'number',
    description: 'Clip start position in milliseconds. Default 0.',
    minimum: 0,
  },
  durationMs: {
    type: 'number',
    description:
      'Clip duration in milliseconds (minimum 1000). Default: from startMs to the end.',
    exclusiveMinimum: 0,
  },
  format: {
    type: 'string',
    enum: ['wav', 'mp3', 'm4a'],
    description:
      "Output format: 'wav' (16-bit PCM), 'mp3', or 'm4a' (AAC). Default 'm4a'.",
  },
  bitrateKbps: {
    type: 'number',
    description:
      'Output bit rate in kbit/s for mp3/m4a (ignored for wav). Default 128.',
    minimum: 8,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  // Same versioning rationale as omni_clip_video '2': outputs carry
  // `metadata.omniRole: 'clip'` → memory maps them to `partial` coverage.
  //
  // 日本語
  // バージョン付けの理由は omni_clip_video の '2' と同じ: 出力は `metadata.omniRole: 'clip'` を持ち、
  // メモリはそれを `partial`（部分的）な網羅範囲として扱う。
  version: '1',
  inputMediaTypes: ['audio'],
  outputs: [
    {
      kind: 'media',
      mimeTypes: ['audio/wav', 'audio/mpeg', 'audio/mp4'],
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

/** "12s" / "12.4s" — milliseconds rendered as seconds with at most one
 * decimal.
 * （"12s" / "12.4s" — ミリ秒を小数第 1 位までの秒表記にする。） */
function formatMs(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`;
}

// 【補足】1 回のクリップ呼び出し。OmniClipAudioTool.createInvocation() で生成される。
class ClipAudioInvocation extends BaseMediaPolicyToolInvocation<ClipAudioParams> {
  constructor(
    params: ClipAudioParams,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const start = this.params.startMs ?? 0;
    const span =
      this.params.durationMs !== undefined
        ? `${formatMs(start)}–${formatMs(start + this.params.durationMs)}`
        : `${formatMs(start)}–end`;
    return `Clip ${path.basename(this.params.inputPath)} to [${span}]`;
  }

  // 【補足】処理の流れ: ①入出力検査 ②ffprobe で全体長を取得 ③開始位置が範囲外・全体を覆う無意味なクリップを拒否
  // ④自己説明的な出力名を決定 ⑤ffmpeg で切り出し＋再エンコード ⑥開示テキスト付き成功結果を返す。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const startMs = this.params.startMs ?? 0;
    const durationMs = this.params.durationMs;
    const format = this.params.format ?? 'm4a';
    const bitrateKbps =
      this.params.bitrateKbps ?? CLIP_AUDIO_DEFAULTS.bitrateKbps;
    const output = OUTPUT_FORMATS[format];
    try {
      await assertMediaPolicyIo(this.params);
      const probe = await probeMediaMetadata(
        this.params.inputPath,
        'audio',
        signal,
      );
      const totalMs = probe.durationMs;
      if (totalMs !== undefined && startMs >= totalMs) {
        return mediaPolicyToolError(
          `startMs (${formatMs(startMs)}) is at or beyond the end of the audio (${formatMs(totalMs)})`,
        );
      }
      // Detectable full-span no-op (same rationale as omni_clip_video):
      // "clipping" the whole audio would only run a lossy re-encode while
      // the disclosure falsely claims content outside the span was
      // discarded.
      //
      // 日本語
      // 検出可能な「全範囲」の無操作（omni_clip_video と同じ理由）: 音声全体を「クリップ」しても非可逆な
      // 再エンコードが走るだけで、開示テキストは範囲外の内容を捨てたと偽ってしまう。
      // 【補足】パラメータ層（validateToolParamValues）では全体長が分からないため、ここで実長と比較して再検査する。
      if (
        totalMs !== undefined &&
        startMs === 0 &&
        durationMs !== undefined &&
        durationMs >= totalMs
      ) {
        return mediaPolicyToolError(
          `the requested span [0–${formatMs(durationMs)}] covers the ` +
            `entire audio (${formatMs(totalMs)}) — a no-op clip that ` +
            `would only re-encode (and damage) the input`,
        );
      }

      // Self-describing name: two different spans of one source coexist
      // instead of the later clip destroying the earlier one.
      //
      // 日本語
      // 自己説明的な名前: 同じ元ファイルの異なる 2 つの範囲が共存でき、後のクリップが前のものを壊さない。
      // 【補足】例: `talk-clip-90000ms+15000ms.m4a`、終端指定なしなら `talk-clip-90000ms-end.m4a`。
      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'clip',
        variant:
          durationMs !== undefined
            ? `${Math.round(startMs)}ms+${Math.round(durationMs)}ms`
            : `${Math.round(startMs)}ms-end`,
        extension: output.extension,
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      // Input-side -ss/-t plus a full re-encode: sample-accurate cuts
      // regardless of packet boundaries (`-c copy` snaps to packets).
      // Sample rate and channels are preserved — this is a cut, not a
      // degradation.
      //
      // 日本語
      // 入力側の -ss/-t と完全な再エンコード: パケット境界に関係なくサンプル単位で正確に切れる
      // （`-c copy` だとパケット境界にスナップしてしまう）。サンプルレートとチャンネル数は保つ —
      // これは切り取りであって劣化ではない。
      // 【補足】`...(cond ? [...] : [])` は条件付きで配列要素を展開する書き方。durationMs が無ければ -t を付けず終端まで。
      const run = await runFfmpeg(
        [
          '-y',
          '-ss',
          (startMs / 1000).toFixed(3),
          ...(durationMs !== undefined
            ? ['-t', (durationMs / 1000).toFixed(3)]
            : []),
          '-i',
          this.params.inputPath,
          '-vn',
          ...output.codecArgs(bitrateKbps),
          outputPath,
        ],
        { signal, timeoutMs: this.timeoutMs },
      );
      // 【補足】runFfmpeg は reject しないため、中断 → 終了コードの順で明示的に確認する。
      if (signal.aborted) {
        return mediaPolicyToolError('audio clipping aborted');
      }
      if (run.code !== 0) {
        return mediaPolicyToolError(
          ffmpegFailureMessage(run, 'clipping', this.params.inputPath),
        );
      }

      // 【補足】開示テキスト（中国語）の組み立て。例: 「原 300s → 片段 [90s–105s] 15s M4A，片段外内容全部丢弃」
      // （元 300 秒 → 区間 [90s–105s] 15 秒の M4A、区間外の内容はすべて破棄）。全体長が不明なら「未知时长」「结尾」を使う。
      const outputSizeBytes = (await fs.stat(outputPath)).size;
      const endMs =
        durationMs !== undefined
          ? totalMs !== undefined
            ? Math.min(startMs + durationMs, totalMs)
            : startMs + durationMs
          : totalMs;
      const original = totalMs !== undefined ? formatMs(totalMs) : '未知时长';
      const endText = endMs !== undefined ? formatMs(endMs) : '结尾';
      const spanText =
        endMs !== undefined ? ` ${formatMs(endMs - startMs)}` : '';
      const disclosure = `原 ${original} → 片段 [${formatMs(startMs)}–${endText}]${spanText} ${output.label}，片段外内容全部丢弃`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'audio',
        title: 'Clipped audio',
        mimeType: output.mimeType,
        sizeBytes: outputSizeBytes,
        disclosure,
        // Marks the artifact as a temporal excerpt for downstream role
        // consumers (output routing selectors, memory coverage).
        //
        // 日本語
        // 下流の役割の利用者（出力ルーティングのセレクター、メモリの網羅範囲）向けに、成果物を時間的な抜粋として印付ける。
        role: 'clip',
      });
    } catch (error) {
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_clip_audio` — time-axis cut of an audio file (design doc §3.2):
 * input-side seek plus a sample-accurate re-encode of the selected span
 * (`startMs` ≥ 0, `durationMs` ≥ 1000). Everything outside the span is
 * discarded — lossy by definition, with the span disclosed.
 *
 * 日本語
 * `omni_clip_audio` — 音声ファイルの時間軸での切り取り（設計文書 §3.2）: 入力側シークと、選択範囲の
 * サンプル単位で正確な再エンコード（`startMs` ≥ 0、`durationMs` ≥ 1000）。範囲外はすべて捨てられる —
 * 定義上非可逆であり、範囲は開示される。
 */
export class OmniClipAudioTool extends BaseMediaPolicyTool<ClipAudioParams> {
  constructor(config: MediaPolicyToolConfigView) {
    super(
      OMNI_CLIP_AUDIO_TOOL_NAME,
      'ClipAudio',
      'Cuts a time span out of an audio file (sample-accurate re-encode), discarding everything outside the span, with a disclosure of the cut.',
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

  protected override validateToolParamValues(
    params: ClipAudioParams,
  ): string | null {
    const ioError = super.validateToolParamValues(params);
    if (ioError) return ioError;
    // A no-op invocation (full-length "clip") must be rejected at the
    // parameter layer instead of burning a full lossy re-encode on it
    // (same stance as omni_clip_video).
    //
    // 日本語
    // 無操作の呼び出し（全長の「クリップ」）は、非可逆な完全再エンコードを無駄に実行する前に、パラメータ層で
    // 拒否しなければならない（omni_clip_video と同じ方針）。
    // 【補足】ここで弾けるのは「両方省略」「startMs: 0 かつ durationMs 省略」と最小長違反。実長が必要な
    // 「durationMs が全長以上」は execute() 側で検査する。
    if (params.startMs === undefined && params.durationMs === undefined) {
      return 'at least one of startMs / durationMs must be provided';
    }
    if (params.startMs === 0 && params.durationMs === undefined) {
      return (
        'startMs: 0 without durationMs selects the whole audio — a no-op ' +
        'clip that would only re-encode (and damage) the input'
      );
    }
    if (
      params.durationMs !== undefined &&
      params.durationMs < MIN_DURATION_MS
    ) {
      return `durationMs must be at least ${MIN_DURATION_MS} (got ${params.durationMs})`;
    }
    return null;
  }

  // 【補足】呼び出しごとにタイムアウトを解決して Invocation を作る（このツールは settings の既定値を使わない）。
  protected createInvocation(
    params: ClipAudioParams,
  ): ToolInvocation<ClipAudioParams, ToolResult> {
    return new ClipAudioInvocation(
      params,
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
