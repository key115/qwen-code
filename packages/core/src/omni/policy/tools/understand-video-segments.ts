/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メディアポリシーツール `omni_understand_video_segments`
// （長い動画の分割理解）を実装する。
// 1. recognizeMediaFile() で動画であることと再生時間を確認する（時間不明ならエラー）。
// 2. ffmpeg で固定長（既定 30 秒）のセグメントに切り出し、360p の低ビットレート mp4 に再エンコード。
// 3. 各セグメントを base64 data URI にして omni モデルへ送り（omni-chat-request.ts）、
//    最大 8 並列で説明文を得る。反復退化は transcribe-audio.ts の関数で畳み込む。
// 4. 時間範囲ラベル付きの要約テキスト（role: 'summary'）と開示文を返す。
// 登録元: packages/core/src/config/config.ts（new OmniUnderstandVideoSegmentsTool(this)）。
// 構造は transcribe-audio.ts の分割文字起こしとほぼ同じなので、併せて読むと理解しやすい。

import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  MediaPolicyToolDescriptor,
  ToolInvocation,
  ToolResult,
} from '../../../tools/tools.js';
import { Kind } from '../../../tools/tools.js';
import { ToolNames } from '../../../tools/tool-names.js';
import { recognizeMediaFile } from '../../recognition.js';
import { runFfmpeg } from '../../ffmpeg.js';
import {
  assertMediaPolicyIo,
  BaseMediaPolicyTool,
  BaseMediaPolicyToolInvocation,
  createPolicyToolTimeoutBudget,
  MEDIA_POLICY_IO_SCHEMA_PROPERTIES,
  mediaPolicyToolError,
  mediaPolicyToolFailure,
  mediaPolicyToolSuccess,
  policyOutputFileName,
  resolvePolicyToolSettings,
  resolvePolicyToolTimeoutMs,
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';
import { requestOmniChatCompletion } from './omni-chat-request.js';
import { collapseRepetitionDegeneration } from './transcribe-audio.js';

export const OMNI_UNDERSTAND_VIDEO_SEGMENTS_TOOL_NAME =
  ToolNames.OMNI_UNDERSTAND_VIDEO_SEGMENTS;

/**
 * Backend defaults (design doc §3.3): the same DashScope
 * OpenAI-compatible omni endpoint the other model-call tools use, with
 * the same override surfaces. `segmentSeconds` is the doc's 默认 30s
 * (5000–60000ms → 5–60s); `maxParallelSegments` is the doc's 锁定 8;
 * `maxSegmentBytes` is the doc's 锁定 10MB (DashScope inline ceiling).
 *
 * 日本語
 * バックエンドの既定値（設計文書 §3.3）: 他のモデル呼び出し型ツールと同じ DashScope の
 * OpenAI 互換 omni エンドポイントで、上書き手段も同じ。`segmentSeconds` は設計文書の
 * 「默认（既定）30s」（5000–60000ms → 5–60 秒）、`maxParallelSegments` は「锁定（固定）8」、
 * `maxSegmentBytes` は「锁定 10MB」（DashScope のインライン送信上限）。
 * 【補足】prompt の既定値（中国語）の意味: 「この動画セグメントの内容を、画面上の出来事、
 * 人物の動作、音声の大意を含めて説明してください。」
 */
export const UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS = {
  model: 'qwen3.5-omni-plus',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKeyEnv: 'DASHSCOPE_API_KEY',
  segmentSeconds: 30,
  maxParallelSegments: 8,
  maxSegmentBytes: 10 * 1024 * 1024,
  prompt: '请描述这段视频片段的内容，包括画面事件、人物动作与语音大意。',
} as const;

/** Hard ceiling on segments (same attacker-controlled duration
 * rationale as omni_transcribe_audio): 512 × the 5s floor ≈ 42min at
 * the tightest segmentation; looser segmentations cap out far earlier
 * in wall-clock terms.
 * （セグメント数の絶対上限（omni_transcribe_audio と同じく、再生時間は攻撃者が制御しうる
 * という理由）: 最も細かい分割（下限 5 秒）で 512 × 5 秒 ≈ 42 分。より粗い分割では
 * 実時間（wall-clock）の観点でずっと早く頭打ちになる。）
 * 【補足】【推測】「頭打ち」は、粗い分割（例: 60 秒）だと 512 段に達する前に、ツール全体で
 * 共有する実時間予算（タイムアウト）の方が先に尽きる、という意味と思われる。 */
const MAX_SEGMENT_COUNT = 512;

/** Segment re-encode target: a self-contained low-spec mp4 whose size
 * stays far under the 10MB inline ceiling at any supported segment
 * length (360p / ~450kbps video + 32kbps mono AAC ≈ 60KB/s → a 60s
 * segment lands near 3.6MB).
 * （セグメントの再エンコード先: 単体で完結する低スペック mp4 で、サポートするどの
 * セグメント長でもサイズが 10MB のインライン上限を大きく下回る（360p / 約 450kbps の映像 +
 * 32kbps モノラル AAC ≈ 60KB/秒 → 60 秒のセグメントで約 3.6MB）。） */
const SEGMENT_HEIGHT = 360;
const SEGMENT_VIDEO_BITRATE_KBPS = 450;

/** Duration probe tolerance: a segment count derived from container
 * metadata may overrun the real media length by a rounding sliver —
 * clamp, don't fail.
 * （再生時間プローブの許容誤差: コンテナのメタデータから算出したセグメント数は、
 * 丸め誤差の分だけ実際のメディア長を超えることがある — 失敗させずに切り詰める。） */
const DURATION_SLACK_SECONDS = 0.25;

export interface UnderstandVideoSegmentsParams extends MediaPolicyIoParams {
  /** Understanding instruction applied to every segment. （すべてのセグメントに適用する理解指示） */
  prompt?: string;
  /** Omni understanding model id. （omni 理解モデル ID） */
  model?: string;
  /** OpenAI-compatible endpoint base URL. （OpenAI 互換エンドポイントのベース URL） */
  baseUrl?: string;
  /** Name of the environment variable holding the API key. （API キーを保持する環境変数の名前） */
  apiKeyEnv?: string;
  /** Fixed segment length in seconds (design doc: 默认 30, 5–60). （固定のセグメント長（秒）。既定 30、範囲 5〜60） */
  segmentSeconds?: number;
  /** Parallel segment understanding cap (design doc: 锁定 8). （セグメント理解の並列数上限。8 に固定） */
  maxParallelSegments?: number;
  /** Per-segment inline size ceiling in bytes (design doc: 锁定 10MB). （セグメントごとのインライン送信サイズ上限（バイト）。10MB に固定） */
  maxSegmentBytes?: number;
}

// 【補足】調整可能パラメータの JSON Schema。ツールのパラメータスキーマと settingsSchema で共有する。
const TUNABLE_SCHEMA_PROPERTIES = {
  prompt: {
    type: 'string',
    description:
      'Understanding instruction applied to every segment (what to describe: visual events, actions, speech gist). Default: a general segment description.',
  },
  model: {
    type: 'string',
    description: "Omni understanding model id. Default 'qwen3.5-omni-plus'.",
  },
  baseUrl: {
    type: 'string',
    description:
      'OpenAI-compatible endpoint base URL the requests are sent to. Defaults to the DashScope compatible-mode endpoint.',
  },
  apiKeyEnv: {
    type: 'string',
    description:
      "Environment variable holding the API key for the endpoint. Default 'DASHSCOPE_API_KEY'.",
  },
  segmentSeconds: {
    type: 'number',
    description:
      'Fixed segment length in seconds: the video is cut into segments of this length and each is understood separately. Default 30.',
    minimum: 5,
    maximum: 60,
  },
  maxParallelSegments: {
    type: 'number',
    description: 'Maximum segments understood concurrently. Default 8.',
    minimum: 1,
    maximum: 8,
  },
  maxSegmentBytes: {
    type: 'number',
    description:
      'Maximum size in bytes of one re-encoded segment sent to the model. Default 10485760 (10MiB).',
    minimum: 1,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['video'],
  outputs: [
    {
      // Text-product protocol, role 'summary': the aggregated
      // time-labeled understanding of the whole video.
      // テキスト成果物プロトコル、ロール 'summary': 動画全体を時間ラベル付きで理解した結果を集約したもの。
      kind: 'file',
      role: 'summary',
      mimeTypes: ['text/plain'],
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
  // Endpoint + credential selection stays operator-controlled (same
  // rationale as omni_transcribe_audio).
  // エンドポイントと認証情報の選択は運用者の管理下に置く（omni_transcribe_audio と同じ理由:
  // モデルが両方を選べると API キーを任意のホストへ送らせられてしまう）。
  operatorOnlyParams: ['baseUrl', 'apiKeyEnv'],
};

// 【補足】settings から型安全に値を取り出すヘルパー（transcribe-audio.ts と同一実装の複製）。
const readString = (
  settings: Record<string, unknown>,
  key: string,
): string | undefined => {
  const value = settings[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

const readNumber = (
  settings: Record<string, unknown>,
  key: string,
): number | undefined => {
  const value = settings[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
};

/** `MM:SS` (or `H:MM:SS` when `withHours`) clock label for segment
 * ranges in the assembled understanding.
 * （組み立てた理解結果内のセグメント範囲に付ける `MM:SS`（`withHours` なら `H:MM:SS`）形式の時刻ラベル。） */
function formatClock(totalSeconds: number, withHours: boolean): string {
  const s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return withHours ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Outcome of understanding one video segment. （動画セグメント 1 つを理解した結果。text か failure のどちらかが入る） */
interface SegmentOutcome {
  text?: string;
  failure?: string;
  degenerated: boolean;
}

class UnderstandVideoSegmentsInvocation extends BaseMediaPolicyToolInvocation<UnderstandVideoSegmentsParams> {
  constructor(
    params: UnderstandVideoSegmentsParams,
    private readonly settingsDefaults: Record<string, unknown>,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    const segmentSeconds =
      this.params.segmentSeconds ??
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.segmentSeconds;
    return `Understand ${path.basename(this.params.inputPath)} in ${segmentSeconds}s segments`;
  }

  // 【補足】処理の流れ: パラメータ > settings > 既定値 の順で設定を解決 → I/O 検証と API キー確認 →
  // 動画判定と再生時間取得 → セグメント数の上限チェック → 並列理解 → 時間ラベル付きで連結して
  // .txt に書き出し → 開示文付き成功結果を返す。例外は末尾の catch でエラー ToolResult に変換する。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const settings = this.settingsDefaults;
    const model =
      this.params.model ??
      readString(settings, 'model') ??
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.model;
    const baseUrl =
      this.params.baseUrl ??
      readString(settings, 'baseUrl') ??
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.baseUrl;
    const apiKeyEnv =
      this.params.apiKeyEnv ??
      readString(settings, 'apiKeyEnv') ??
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.apiKeyEnv;
    const segmentSeconds =
      this.params.segmentSeconds ??
      readNumber(settings, 'segmentSeconds') ??
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.segmentSeconds;
    // 【補足】並列数は引数/設定で指定されても既定値 8 を超えないよう Math.min で上限を固定する。
    const maxParallelSegments = Math.min(
      Math.floor(
        this.params.maxParallelSegments ??
          readNumber(settings, 'maxParallelSegments') ??
          UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.maxParallelSegments,
      ),
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.maxParallelSegments,
    );
    const maxSegmentBytes =
      this.params.maxSegmentBytes ??
      readNumber(settings, 'maxSegmentBytes') ??
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.maxSegmentBytes;
    const prompt =
      this.params.prompt ??
      readString(settings, 'prompt') ??
      UNDERSTAND_VIDEO_SEGMENTS_DEFAULTS.prompt;

    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      const apiKey = process.env[apiKeyEnv];
      if (!apiKey) {
        return mediaPolicyToolError(
          `environment variable ${apiKeyEnv} is not set; video understanding is unavailable`,
        );
      }

      // Content recognition (sniff + probe): refuses non-video input and
      // yields the duration the segmentation is planned from. Unlike the
      // ASR/caption tools there is no single-shot fallback here: the tool
      // exists for long video, and a video whose duration cannot be
      // determined cannot be segmented at all.
      // 内容の判定（スニッフィング＋プローブ）: 動画でない入力を拒否し、分割計画の基になる
      // 再生時間を得る。ASR/キャプション系ツールと違い、ここには単発リクエストへの
      // フォールバックが無い: このツールは長い動画のためのもので、再生時間を特定できない
      // 動画はそもそも分割できないため。
      const recognized = await recognizeMediaFile(this.params.inputPath, {
        expectedModality: 'video',
        signal,
      });
      const durationSeconds =
        recognized.metadata.durationMs !== undefined &&
        recognized.metadata.durationMs > 0
          ? recognized.metadata.durationMs / 1000
          : undefined;
      if (durationSeconds === undefined) {
        return mediaPolicyToolError(
          'video duration could not be determined; segmented understanding requires a known duration',
        );
      }

      const segmentCount = Math.ceil(durationSeconds / segmentSeconds);
      if (segmentCount > MAX_SEGMENT_COUNT) {
        return mediaPolicyToolError(
          `container claims ${Math.round(durationSeconds)}s of video (${segmentCount} segments of ${segmentSeconds}s, over the ${MAX_SEGMENT_COUNT}-segment ceiling) — implausible for a ${inputSizeBytes}-byte input`,
        );
      }

      const outcomes = await this.understandSegments({
        backend: { model, baseUrl, apiKey, prompt },
        durationSeconds,
        segmentSeconds,
        segmentCount,
        maxParallelSegments,
        maxSegmentBytes,
        signal,
      });
      if (!Array.isArray(outcomes)) {
        return outcomes;
      }

      const withHours = Math.round(durationSeconds) >= 3600;
      const lines: string[] = [];
      let degeneratedSegments = 0;
      let failedSegments = 0;
      for (const [index, outcome] of outcomes.entries()) {
        const start = index * segmentSeconds;
        const end = Math.min(start + segmentSeconds, durationSeconds);
        const range = `[${formatClock(start, withHours)}-${formatClock(end, withHours)}]`;
        if (outcome.text !== undefined) {
          lines.push(`${range} ${outcome.text}`);
          if (outcome.degenerated) degeneratedSegments++;
        } else {
          // 【補足】失敗セグメントは「（この段の理解失敗: 理由）」としてインラインで埋め込む。
          lines.push(`${range} （该段理解失败：${outcome.failure}）`);
          failedSegments++;
        }
      }
      const summary = lines.join('\n');

      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'segments',
        extension: '.txt',
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      const encoded = Buffer.from(summary, 'utf-8');
      await fs.writeFile(outputPath, encoded);

      const failurePart =
        failedSegments > 0 ? `（${failedSegments} 段失败）` : '';
      const degenerationPart =
        degeneratedSegments > 0
          ? `，${degeneratedSegments} 段检测到重复退化已截断`
          : '';
      // 【補足】開示文（中国語）の意味: 「元 Ns の動画 → Ns ごとに N 段へ分けて並列理解し、
      // 計 M 字に集約（モデル名）（失敗段数）（反復退化を検出し切り詰め）、セグメントはモデルによる
      // 理解でありフレーム単位/逐語の内容ではないため、細部に誤りがありうる」。
      const disclosure = `原 ${Math.round(durationSeconds)}s 视频 → 按 ${segmentSeconds}s 分 ${segmentCount} 段并行理解，汇总 ${[...summary].length} 字（${model}）${failurePart}${degenerationPart}，分段为模型理解而非逐帧/逐字内容，细节可能有误`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'file',
        title: 'Video segment understanding',
        mimeType: 'text/plain',
        sizeBytes: encoded.length,
        disclosure,
        role: 'summary',
      });
    } catch (error) {
      // 【補足】ユーザー中断ではなくタイムアウト（AbortSignal.timeout 由来）の場合だけ専用メッセージにする。
      if (
        error instanceof Error &&
        error.name === 'TimeoutError' &&
        !signal.aborted
      ) {
        return mediaPolicyToolError(
          `video understanding timed out after ${this.timeoutMs}ms`,
        );
      }
      return mediaPolicyToolFailure(error);
    }
  }

  /**
   * Cut the video into `segmentCount` fixed-length segments and
   * understand them with bounded concurrency (design doc: 并行上限 8).
   * Same failure stance as the ASR/caption tools: individual segment
   * failures become inline markers; the run only errors when EVERY
   * segment failed. All cuts and requests share one wall-clock budget.
   *
   * 日本語
   * 動画を `segmentCount` 個の固定長セグメントに切り出し、同時実行数を制限して理解させる
   * （設計文書: 并行上限（並列上限）8）。失敗に対する方針は ASR/キャプション系ツールと同じ:
   * 個々のセグメントの失敗はインラインのマーカーになり、全セグメントが失敗したときだけ
   * エラーにする。すべての切り出しとリクエストは 1 つの実時間予算を共有する。
   * 【補足】transcribe-audio.ts の transcribeChunked() と同じワーカープール方式
   * （共有カウンタ nextIndex を複数の async ワーカーが取り合う）。
   */
  private async understandSegments(options: {
    backend: { model: string; baseUrl: string; apiKey: string; prompt: string };
    durationSeconds: number;
    segmentSeconds: number;
    segmentCount: number;
    maxParallelSegments: number;
    maxSegmentBytes: number;
    signal: AbortSignal;
  }): Promise<ToolResult | SegmentOutcome[]> {
    const { segmentCount, maxParallelSegments, signal } = options;
    const remainingTimeoutMs = createPolicyToolTimeoutBudget(this.timeoutMs);
    const outcomes: SegmentOutcome[] = new Array(segmentCount);

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = nextIndex++;
        if (index >= segmentCount) return;
        // 【補足】予算切れ（时间预算耗尽＝時間予算が尽きた）なら以降のセグメントはリクエストせず失敗扱い。
        if (remainingTimeoutMs() <= 1) {
          outcomes[index] = { failure: '时间预算耗尽', degenerated: false };
          continue;
        }
        outcomes[index] = await this.understandSegment({
          ...options,
          index,
          remainingTimeoutMs,
        });
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(maxParallelSegments, segmentCount) },
        worker,
      ),
    );
    if (signal.aborted) {
      return mediaPolicyToolError('video understanding aborted');
    }

    if (outcomes.every((o) => o.text === undefined)) {
      const lastFailure = outcomes[outcomes.length - 1]?.failure ?? 'unknown';
      return mediaPolicyToolError(
        `understanding failed for all ${segmentCount} segments (last: ${lastFailure})`,
      );
    }
    return outcomes;
  }

  /** Cut one segment with ffmpeg, understand it, collapse repetition
   * degeneration, and clean the temporary cut up. Never throws for
   * per-segment problems — they come back as `failure`.
   * （ffmpeg でセグメントを 1 つ切り出して理解させ、反復退化を畳み込み、一時的な切り出し
   * ファイルを削除する。セグメント単位の問題では例外を投げず、`failure` として返す。） */
  private async understandSegment(options: {
    backend: { model: string; baseUrl: string; apiKey: string; prompt: string };
    durationSeconds: number;
    segmentSeconds: number;
    maxSegmentBytes: number;
    index: number;
    remainingTimeoutMs: () => number;
    signal: AbortSignal;
  }): Promise<SegmentOutcome> {
    const {
      backend,
      durationSeconds,
      segmentSeconds,
      maxSegmentBytes,
      index,
      remainingTimeoutMs,
      signal,
    } = options;
    const startSeconds = index * segmentSeconds;
    // Clamp the final segment against the probed duration: container
    // metadata can round up past the real end.
    // 最後のセグメントの長さをプローブした再生時間で切り詰める: コンテナのメタデータは
    // 実際の終端を超えて切り上げられていることがあるため。
    const lengthSeconds = Math.min(
      segmentSeconds,
      durationSeconds - startSeconds + DURATION_SLACK_SECONDS,
    );
    const segmentPath = path.join(
      this.params.outputDir,
      `segment_${String(index + 1).padStart(4, '0')}.mp4`,
    );
    try {
      // 【補足】ffmpeg 引数: -ss/-t で開始位置と長さ、scale=-2:360 で高さ 360（幅は偶数に自動調整）、
      // libx264 + veryfast プリセットで映像、AAC 32kbps/16kHz/モノラルで音声を再エンコード。
      // +faststart は moov atom を先頭に置き、ストリーミング再生しやすくする。
      const cut = await runFfmpeg(
        [
          '-y',
          '-ss',
          startSeconds.toFixed(3),
          '-t',
          lengthSeconds.toFixed(3),
          '-i',
          this.params.inputPath,
          '-vf',
          `scale=-2:${SEGMENT_HEIGHT}`,
          '-c:v',
          'libx264',
          '-b:v',
          `${SEGMENT_VIDEO_BITRATE_KBPS}k`,
          '-preset',
          'veryfast',
          '-c:a',
          'aac',
          '-b:a',
          '32k',
          '-ar',
          '16000',
          '-ac',
          '1',
          '-movflags',
          '+faststart',
          segmentPath,
        ],
        { signal, timeoutMs: remainingTimeoutMs() },
      );
      if (signal.aborted) {
        return { failure: 'aborted', degenerated: false };
      }
      if (cut.code !== 0) {
        return {
          failure: `切片失败（ffmpeg exit ${cut.code}）`,
          degenerated: false,
        };
      }

      // Design doc §3.3: 单段大小锁定 ≤10MB — a segment over the inline
      // ceiling is marked failed rather than sent (an oversized base64
      // payload would fail the whole request anyway).
      // 設計文書 §3.3: 单段大小锁定 ≤10MB（1 段のサイズは 10MB 以下に固定）— インライン上限を
      // 超えたセグメントは送信せずに失敗としてマークする（大きすぎる base64 ペイロードは
      // どのみちリクエスト全体を失敗させるため）。
      const segmentBytes = await fs.readFile(segmentPath);
      if (segmentBytes.length > maxSegmentBytes) {
        return {
          failure: `分段重编码后 ${segmentBytes.length} 字节超过 ${maxSegmentBytes} 上限`,
          degenerated: false,
        };
      }
      const dataUri = `data:video/mp4;base64,${segmentBytes.toString('base64')}`;
      const response = await requestOmniChatCompletion({
        ...backend,
        media: [{ type: 'video_url', url: dataUri }],
        timeoutMs: remainingTimeoutMs(),
        signal,
        tool: 'omni_understand_video_segments',
      });
      if (!response.ok) {
        return { failure: response.error, degenerated: false };
      }
      const collapsed = collapseRepetitionDegeneration(response.text);
      if (!collapsed.text) {
        return { failure: '返回空文本', degenerated: false };
      }
      return { text: collapsed.text, degenerated: collapsed.degenerated };
    } catch (error) {
      if (signal.aborted) {
        return { failure: 'aborted', degenerated: false };
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        return { failure: '请求超时', degenerated: false };
      }
      return {
        failure: error instanceof Error ? error.message : String(error),
        degenerated: false,
      };
    } finally {
      await fs.rm(segmentPath, { force: true }).catch(() => {});
    }
  }
}

/**
 * `omni_understand_video_segments` — long-video segmented understanding
 * (design doc §3.3): the video is cut into fixed-length segments
 * (默认 30s, 5–60s), each re-encoded under the 10MB inline ceiling, and
 * understood by an omni model under the caller's prompt with bounded
 * parallelism (上限 8). The per-segment captions are assembled into one
 * time-labeled summary file artifact (`metadata.omniRole: 'summary'`)
 * plus the mandatory disclosure.
 *
 * 日本語
 * `omni_understand_video_segments` — 長い動画の分割理解（設計文書 §3.3）: 動画を固定長の
 * セグメント（既定 30 秒、5〜60 秒）に切り出し、それぞれ 10MB のインライン上限以下に
 * 再エンコードし、呼び出し元のプロンプトのもとで omni モデルに並列数を制限して
 * （上限 8）理解させる。セグメントごとの説明は、時間ラベル付きの 1 つの要約 file 成果物
 * （`metadata.omniRole: 'summary'`）と必須の開示文にまとめられる。
 */
export class OmniUnderstandVideoSegmentsTool extends BaseMediaPolicyTool<UnderstandVideoSegmentsParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_UNDERSTAND_VIDEO_SEGMENTS_TOOL_NAME,
      'UnderstandVideoSegments',
      "Understands a long video by cutting it into fixed-length segments (default 30s), re-encoding each under the inline size ceiling, and asking an omni model to describe every segment under the caller's prompt (bounded parallelism), assembling a time-labeled text summary with a disclosure.",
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

  protected createInvocation(
    params: UnderstandVideoSegmentsParams,
  ): ToolInvocation<UnderstandVideoSegmentsParams, ToolResult> {
    return new UnderstandVideoSegmentsInvocation(
      params,
      resolvePolicyToolSettings(this.configView, this.name),
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
