/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_caption_audio` ツールの実装。音声ファイルを OpenAI 互換の omni モデル
// （既定は DashScope の qwen3.5-omni-plus）に送り、話の要旨・声質・効果音・雰囲気などの「意味的な説明文」を
// 生成してテキストファイルとして出力する（逐語の文字起こしは transcribe-audio.ts の担当）。
// 長い音声は ffmpeg で等分に切り、並列（最大 3）で各区間を説明させて時刻ラベル付きで連結する。
// 共通基盤は media-policy-tool.ts、HTTP 送信は omni-chat-request.ts の requestOmniChatCompletion()。
// 登録は packages/core/src/config/config.ts（Omni 有効時に遅延 import）、実行は
// packages/core/src/omni/policy/orchestrator.ts（固定ポリシー）または modelAccess 経由のモデル呼び出し。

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

export const OMNI_CAPTION_AUDIO_TOOL_NAME = ToolNames.OMNI_CAPTION_AUDIO;

/**
 * Backend defaults: the same DashScope OpenAI-compatible omni endpoint
 * the ASR tool uses (omni models accept audio inputs natively), with the
 * same override surfaces (tool arguments / policyTools settings).
 *
 * 日本語
 * バックエンドの既定値: ASR（音声認識）ツールと同じ DashScope の OpenAI 互換 omni エンドポイント
 * （omni モデルは音声入力をネイティブに受け付ける）を使い、上書き手段も同じ（ツール引数 / policyTools 設定）。
 * 【補足】値の優先順位は execute() 内で「ツール引数 → settings → この既定値」。maxInputBytes は 10MiB、
 * chunkSeconds は分割単位の秒数、prompt は中国語の既定指示文（音声の内容・話者の声質・背景音・雰囲気を説明せよ）。
 */
export const CAPTION_AUDIO_DEFAULTS = {
  model: 'qwen3.5-omni-plus',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKeyEnv: 'DASHSCOPE_API_KEY',
  maxInputBytes: 10 * 1024 * 1024,
  chunkSeconds: 180,
  prompt:
    '请描述这段音频的内容，包括语音大意、说话人音色、背景声音事件与情绪氛围。',
} as const;

/** How many chunk caption requests run concurrently. （区間ごとの説明リクエストを同時に何件実行するか。） */
const CHUNK_CONCURRENCY = 3;

/** Hard ceiling on chunked-caption segments (same attacker-controlled
 * duration rationale as omni_transcribe_audio).
 * （分割説明の区間数の絶対上限。omni_transcribe_audio と同じ理由: 再生時間はコンテナのメタデータ由来で
 * 攻撃者が偽装できるため、巨大な値を信じて大量のリクエストを発行しないようにする。） */
const MAX_SEGMENT_COUNT = 512;

/** Chunk re-encode target: 16kHz mono AAC (same as the ASR tool's —
 * small payloads, speech-and-ambience sufficient).
 * （区間の再エンコード先: 16kHz モノラル AAC（ASR ツールと同じ — ペイロードが小さく、音声と環境音の理解には十分）。
 * 【補足】ffmpeg 引数: -vn 映像なし / -c:a aac / -b:a 32k ビットレート / -ar 16000 サンプルレート / -ac 1 モノラル。） */
const CHUNK_AUDIO_ARGS = [
  '-vn',
  '-c:a',
  'aac',
  '-b:a',
  '32k',
  '-ar',
  '16000',
  '-ac',
  '1',
] as const;

/** Detected MIME → the `input_audio.format` token DashScope expects. （検出した MIME タイプ → DashScope が期待する `input_audio.format` の値への対応表。
 * 【補足】ここに無い形式は単発リクエスト時に「非対応」エラーになる。） */
const INPUT_AUDIO_FORMATS: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
};

// 【補足】ツール引数の型。共通の inputPath/outputDir（MediaPolicyIoParams）に、任意の調整項目を加える。
// `?:` は省略可能プロパティ（Java の Optional に近いが、値は undefined になる）。
export interface CaptionAudioParams extends MediaPolicyIoParams {
  /** Understanding instruction the caption is written to. （説明文を書く際の理解指示（プロンプト）。） */
  prompt?: string;
  /** Omni understanding model id. （理解に使う omni モデルの ID。） */
  model?: string;
  /** OpenAI-compatible endpoint base URL. （OpenAI 互換エンドポイントのベース URL。） */
  baseUrl?: string;
  /** Name of the environment variable holding the API key. （API キーを保持する環境変数の名前。） */
  apiKeyEnv?: string;
  /** Maximum input audio size in bytes. （入力音声の最大サイズ（バイト）。） */
  maxInputBytes?: number;
  /** Segment length in seconds for chunked understanding of long audio. （長い音声を分割理解する際の区間長（秒）。） */
  chunkSeconds?: number;
}

// 【補足】調整可能パラメータの JSON Schema。ツール引数のスキーマと settingsSchema（設定ファイル側）の両方で共有する。
const TUNABLE_SCHEMA_PROPERTIES = {
  prompt: {
    type: 'string',
    description:
      'Understanding instruction the caption is written to (e.g. what aspects to describe: speech gist, timbre, sound events, mood). Default: a general semantic description.',
  },
  model: {
    type: 'string',
    description: "Omni understanding model id. Default 'qwen3.5-omni-plus'.",
  },
  baseUrl: {
    type: 'string',
    description:
      'OpenAI-compatible endpoint base URL the request is sent to. Defaults to the DashScope compatible-mode endpoint.',
  },
  apiKeyEnv: {
    type: 'string',
    description:
      "Environment variable holding the API key for the endpoint. Default 'DASHSCOPE_API_KEY'.",
  },
  maxInputBytes: {
    type: 'number',
    description: 'Maximum input audio size in bytes. Default 10485760 (10MiB).',
    minimum: 1,
  },
  chunkSeconds: {
    type: 'number',
    description:
      'Audio longer than this is split into segments of this length and each segment is described separately (per-segment time ranges are prefixed to the text). Default 180.',
    minimum: 30,
    maximum: 1800,
  },
} as const;

// 【補足】このツールのメディアポリシー記述子。入力は音声、出力は caption 役割のテキストファイル（必須・非可逆）と
// 開示テキスト（必須）。オーケストレーターと modelAccess ゲートがこれを参照する。
const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['audio'],
  outputs: [
    {
      // Text-product protocol, role 'caption' (memory role enum预留,
      // M §5.5). Unlike a transcript this is NOT verbatim speech: it is
      // the model's semantic description (timbre, events, mood included).
      //
      // 日本語
      // テキスト成果物プロトコル、役割は 'caption'（メモリ側の役割列挙で予約済み、M §5.5）。
      // 文字起こしとは違い逐語の発話ではない: モデルによる意味的な説明（声質・出来事・雰囲気を含む）である。
      kind: 'file',
      role: 'caption',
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
  //
  // 日本語
  // エンドポイントと認証情報の選択はオペレーターの管理下に置く（omni_transcribe_audio と同じ理由）。
  // 【補足】モデルが baseUrl と apiKeyEnv を自由に指定できると、任意の環境変数の値を攻撃者のサーバーへ
  // Bearer トークンとして送らせる情報流出が可能になるため。
  operatorOnlyParams: ['baseUrl', 'apiKeyEnv'],
};

// 【補足】settings（生の設定値）から空でない文字列だけを取り出す。不正値は undefined にして既定値へフォールバックさせる。
const readString = (
  settings: Record<string, unknown>,
  key: string,
): string | undefined => {
  const value = settings[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

// 【補足】settings から正の有限数だけを取り出す（readString と同じ寛容な読み出し）。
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
 * ranges in the assembled caption.
 * （連結した説明文中の区間範囲に付ける `MM:SS`（`withHours` なら `H:MM:SS`）形式の時刻ラベル。） */
function formatClock(totalSeconds: number, withHours: boolean): string {
  const s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return withHours ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Outcome of captioning one audio segment. （音声 1 区間を説明した結果。
 * 【補足】成功なら text、失敗なら failure（理由）が入る。degenerated は反復退化を検出して切り詰めたかどうか。） */
interface ChunkOutcome {
  text?: string;
  failure?: string;
  degenerated: boolean;
}

// 【補足】1 回のツール呼び出しを表すクラス。OmniCaptionAudioTool.createInvocation() で、検証済みパラメータ・
// 設定由来の既定値・タイムアウトを受け取って生成され、スケジューラーが execute() を呼ぶ。
class CaptionAudioInvocation extends BaseMediaPolicyToolInvocation<CaptionAudioParams> {
  constructor(
    params: CaptionAudioParams,
    private readonly settingsDefaults: Record<string, unknown>,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Describe ${path.basename(this.params.inputPath)} with an omni model`;
  }

  // 【補足】処理の流れ:
  // 1. 各パラメータを「引数 → settings → CAPTION_AUDIO_DEFAULTS」の優先順で解決（`??` は null/undefined 時のみ右辺）
  // 2. 入出力の存在検査・サイズ上限・API キー（環境変数）の有無を確認
  // 3. recognizeMediaFile() で実際の形式と再生時間を判定
  // 4. 再生時間が chunkSeconds を超えれば分割処理（captionChunked）、そうでなければ音声全体を 1 回で送信
  // 5. 説明文を `<stem>-caption.txt` に書き出し、開示テキスト付きの成功結果を返す
  // signal はユーザーの中断（Ctrl+C 等）を伝える中断シグナル（AbortSignal）。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const settings = this.settingsDefaults;
    const model =
      this.params.model ??
      readString(settings, 'model') ??
      CAPTION_AUDIO_DEFAULTS.model;
    const baseUrl =
      this.params.baseUrl ??
      readString(settings, 'baseUrl') ??
      CAPTION_AUDIO_DEFAULTS.baseUrl;
    const apiKeyEnv =
      this.params.apiKeyEnv ??
      readString(settings, 'apiKeyEnv') ??
      CAPTION_AUDIO_DEFAULTS.apiKeyEnv;
    const maxInputBytes =
      this.params.maxInputBytes ??
      readNumber(settings, 'maxInputBytes') ??
      CAPTION_AUDIO_DEFAULTS.maxInputBytes;
    const chunkSeconds =
      this.params.chunkSeconds ??
      readNumber(settings, 'chunkSeconds') ??
      CAPTION_AUDIO_DEFAULTS.chunkSeconds;
    const prompt =
      this.params.prompt ??
      readString(settings, 'prompt') ??
      CAPTION_AUDIO_DEFAULTS.prompt;

    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      if (inputSizeBytes > maxInputBytes) {
        return mediaPolicyToolError(
          `input audio is ${inputSizeBytes} bytes, over the ${maxInputBytes}-byte caption limit`,
        );
      }

      // 【補足】API キーそのものではなく「環境変数名」を設定で持ち、ここで実行時に読み出す。
      const apiKey = process.env[apiKeyEnv];
      if (!apiKey) {
        return mediaPolicyToolError(
          `environment variable ${apiKeyEnv} is not set; audio captioning is unavailable`,
        );
      }

      // 【補足】拡張子ではなくファイルの中身（マジックバイト/ffprobe）で形式と再生時間を判定する。
      const recognized = await recognizeMediaFile(this.params.inputPath, {
        expectedModality: 'audio',
        signal,
      });
      const format = INPUT_AUDIO_FORMATS[recognized.detectedMimeType];
      if (!format) {
        return mediaPolicyToolError(
          `audio container ${recognized.detectedMimeType} is not supported by ${OMNI_CAPTION_AUDIO_TOOL_NAME}`,
        );
      }
      const durationSeconds =
        recognized.metadata.durationMs !== undefined &&
        recognized.metadata.durationMs > 0
          ? recognized.metadata.durationMs / 1000
          : undefined;

      const backend = { model, baseUrl, apiKey, prompt };
      // Same chunking rationale as the ASR tool: a single request over
      // long audio truncates early and degenerates. Segment count > 1 →
      // split the timeline evenly, caption every segment independently,
      // label each with its time range.
      //
      // 日本語
      // ASR ツールと同じ分割の理由: 長い音声を 1 回のリクエストで送ると、出力が早期に打ち切られたり退化
      // （同じ語の繰り返し）したりする。区間数が 1 より大きければ、時間軸を均等に分割し、各区間を独立に
      // 説明させ、それぞれに時間範囲のラベルを付ける。
      // 【補足】再生時間が不明（undefined）な場合は分割できないので区間数 1（単発送信）として扱う。
      const segmentCount =
        durationSeconds !== undefined
          ? Math.ceil(durationSeconds / chunkSeconds)
          : 1;
      if (segmentCount > MAX_SEGMENT_COUNT) {
        return mediaPolicyToolError(
          `container claims ${Math.round(durationSeconds ?? 0)}s of audio (${segmentCount} segments of ${chunkSeconds}s, over the ${MAX_SEGMENT_COUNT}-segment ceiling) — implausible for a ${inputSizeBytes}-byte input`,
        );
      }

      let caption: string;
      let degeneratedSegments = 0;
      let failedSegments = 0;

      if (durationSeconds !== undefined && segmentCount > 1) {
        const chunked = await this.captionChunked({
          backend,
          durationSeconds,
          segmentCount,
          signal,
        });
        // 【補足】captionChunked は「全区間失敗/中断時のエラー ToolResult」か「区間ごとの結果配列」を返す
        // ユニオン型。Array.isArray で判別する（型ガードとして TypeScript が型を絞り込む）。
        if (!Array.isArray(chunked)) {
          return chunked;
        }
        const withHours = Math.round(durationSeconds) >= 3600;
        const lines: string[] = [];
        const segmentLength = durationSeconds / segmentCount;
        for (const [index, outcome] of chunked.entries()) {
          const range = `[${formatClock(index * segmentLength, withHours)}-${formatClock(Math.min((index + 1) * segmentLength, durationSeconds), withHours)}]`;
          if (outcome.text !== undefined) {
            lines.push(`${range} ${outcome.text}`);
            if (outcome.degenerated) degeneratedSegments++;
          } else {
            // 【補足】失敗区間も行として残す（「この区間の理解に失敗: 理由」）。全体を失敗にはしない。
            lines.push(`${range} （该段理解失败：${outcome.failure}）`);
            failedSegments++;
          }
        }
        caption = lines.join('\n');
      } else {
        // 【補足】単発経路: ファイル全体を base64 の data URI にしてリクエストに埋め込む。
        const bytes = await fs.readFile(this.params.inputPath);
        const dataUri = `data:${recognized.detectedMimeType};base64,${bytes.toString('base64')}`;
        const response = await requestOmniChatCompletion({
          ...backend,
          media: [{ type: 'input_audio', data: dataUri, format }],
          timeoutMs: this.timeoutMs,
          signal,
          tool: 'omni_caption_audio',
        });
        if (!response.ok) {
          return mediaPolicyToolError(
            `caption request failed: ${response.error}`,
          );
        }
        const collapsed = collapseRepetitionDegeneration(response.text);
        caption = collapsed.text;
        if (collapsed.degenerated) degeneratedSegments = 1;
        if (!caption) {
          return mediaPolicyToolError('caption request returned empty text');
        }
      }

      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'caption',
        extension: '.txt',
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      const encoded = Buffer.from(caption, 'utf-8');
      await fs.writeFile(outputPath, encoded);

      // 【補足】以下はモデルに見せる開示テキスト（中国語）の組み立て。例:
      // 「原 600s 音频 → 分 4 段语义描述 1234 字（qwen3.5-omni-plus），为模型理解而非逐字内容，细节可能有误」
      // （元の 600 秒の音声 → 4 区間の意味的説明 1234 文字、モデルの解釈であり逐語ではなく、細部に誤りがありうる）。
      // `[...caption].length` は UTF-16 単位ではなくコードポイント単位で文字数を数えるための書き方。
      const durationPart =
        durationSeconds !== undefined ? `${Math.round(durationSeconds)}s ` : '';
      const segmentPart =
        segmentCount > 1 ? `分 ${segmentCount} 段语义描述` : '语义描述';
      const failurePart =
        failedSegments > 0 ? `（${failedSegments} 段失败）` : '';
      const degenerationPart =
        degeneratedSegments > 0
          ? `，${segmentCount > 1 ? `${degeneratedSegments} 段` : ''}检测到重复退化已截断`
          : '';
      const disclosure = `原 ${durationPart}音频 → ${segmentPart} ${[...caption].length} 字（${model}）${failurePart}${degenerationPart}，为模型理解而非逐字内容，细节可能有误`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'file',
        title: 'Audio caption',
        mimeType: 'text/plain',
        sizeBytes: encoded.length,
        disclosure,
        role: 'caption',
      });
    } catch (error) {
      // 【補足】AbortSignal.timeout() 由来の TimeoutError は「ユーザー中断ではないタイムアウト」として
      // 専用メッセージにする。それ以外は共通の失敗変換へ。
      if (
        error instanceof Error &&
        error.name === 'TimeoutError' &&
        !signal.aborted
      ) {
        return mediaPolicyToolError(
          `caption request timed out after ${this.timeoutMs}ms`,
        );
      }
      return mediaPolicyToolFailure(error);
    }
  }

  /**
   * Chunked understanding: cut the audio into `segmentCount` equal
   * segments (16kHz mono AAC) and caption them with bounded concurrency.
   * Same failure stance as the ASR tool: individual segment failures
   * become inline markers; the run only errors when EVERY segment
   * failed. All cuts and requests share one wall-clock budget.
   *
   * 日本語
   * 分割理解: 音声を `segmentCount` 個の等しい区間（16kHz モノラル AAC）に切り、同時実行数を制限して
   * 説明させる。失敗時の方針は ASR ツールと同じ: 個々の区間の失敗はインラインの目印になり、実行全体が
   * エラーになるのは「すべての」区間が失敗した場合だけ。すべての切り出しとリクエストは 1 つの実時間予算を共有する。
   */
  private async captionChunked(options: {
    backend: { model: string; baseUrl: string; apiKey: string; prompt: string };
    durationSeconds: number;
    segmentCount: number;
    signal: AbortSignal;
  }): Promise<ToolResult | ChunkOutcome[]> {
    const { backend, durationSeconds, segmentCount, signal } = options;
    const segmentLength = durationSeconds / segmentCount;
    const remainingTimeoutMs = createPolicyToolTimeoutBudget(this.timeoutMs);
    const outcomes: ChunkOutcome[] = new Array(segmentCount);

    // 【補足】簡易ワーカープール: CHUNK_CONCURRENCY 個の async ワーカーが共有カウンタ nextIndex から
    // 次の区間番号を取り合う。JS はシングルスレッドなので `nextIndex++` に競合は起きない
    // （await の間に他のワーカーが進むだけ）。結果は index 位置に格納するので順序は保たれる。
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = nextIndex++;
        if (index >= segmentCount) return;
        // 【補足】予算切れ（下限 1ms に到達）なら ffmpeg を起動せず「時間予算を使い切った」として失敗扱い。
        if (remainingTimeoutMs() <= 1) {
          outcomes[index] = { failure: '时间预算耗尽', degenerated: false };
          continue;
        }
        outcomes[index] = await this.captionChunk({
          backend,
          index,
          startSeconds: index * segmentLength,
          lengthSeconds: segmentLength,
          remainingTimeoutMs,
          signal,
        });
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CHUNK_CONCURRENCY, segmentCount) }, worker),
    );
    if (signal.aborted) {
      return mediaPolicyToolError('audio captioning aborted');
    }

    if (outcomes.every((o) => o.text === undefined)) {
      const lastFailure = outcomes[outcomes.length - 1]?.failure ?? 'unknown';
      return mediaPolicyToolError(
        `captioning failed for all ${segmentCount} segments (last: ${lastFailure})`,
      );
    }
    return outcomes;
  }

  /** Cut one segment with ffmpeg, caption it, collapse repetition
   * degeneration, and clean the temporary cut up. Never throws for
   * per-segment problems — they come back as `failure`.
   * （ffmpeg で 1 区間を切り出し、説明させ、反復退化を折りたたみ、一時ファイルを片付ける。区間単位の問題では
   * 決して例外を投げない — それらは `failure` として返る。
   * 【補足】一時ファイルは outputDir 内の `chunk_0001.m4a` 形式で、finally で必ず削除する。） */
  private async captionChunk(options: {
    backend: { model: string; baseUrl: string; apiKey: string; prompt: string };
    index: number;
    startSeconds: number;
    lengthSeconds: number;
    remainingTimeoutMs: () => number;
    signal: AbortSignal;
  }): Promise<ChunkOutcome> {
    const {
      backend,
      index,
      startSeconds,
      lengthSeconds,
      remainingTimeoutMs,
      signal,
    } = options;
    const chunkPath = path.join(
      this.params.outputDir,
      `chunk_${String(index + 1).padStart(4, '0')}.m4a`,
    );
    try {
      // 【補足】`-ss` を `-i` の前に置く入力シーク（高速）。`-t` で区間長を指定し、CHUNK_AUDIO_ARGS で再エンコード。
      const cut = await runFfmpeg(
        [
          '-y',
          '-ss',
          startSeconds.toFixed(3),
          '-t',
          lengthSeconds.toFixed(3),
          '-i',
          this.params.inputPath,
          ...CHUNK_AUDIO_ARGS,
          chunkPath,
        ],
        { signal, timeoutMs: remainingTimeoutMs() },
      );
      // 【補足】runFfmpeg は reject しないので、中断を終了コードより先に明示確認する（ffmpeg.ts の契約）。
      if (signal.aborted) {
        return { failure: 'aborted', degenerated: false };
      }
      if (cut.code !== 0) {
        return {
          failure: `切片失败（ffmpeg exit ${cut.code}）`,
          degenerated: false,
        };
      }

      const bytes = await fs.readFile(chunkPath);
      const dataUri = `data:audio/mp4;base64,${bytes.toString('base64')}`;
      const response = await requestOmniChatCompletion({
        ...backend,
        media: [{ type: 'input_audio', data: dataUri, format: 'm4a' }],
        timeoutMs: remainingTimeoutMs(),
        signal,
        tool: 'omni_caption_audio',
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
      // 【補足】成功・失敗に関わらず一時区間ファイルを削除。削除失敗は無視する（`.catch(() => {})`）。
      await fs.rm(chunkPath, { force: true }).catch(() => {});
    }
  }
}

/**
 * `omni_caption_audio` — omni audio understanding (design doc §3.2): an
 * OpenAI-compatible omni model describes the audio under the caller's
 * prompt — speech gist, timbre, sound events, mood — NOT a verbatim
 * transcript (that is omni_transcribe_audio's job). Long audio is split
 * into time-labeled segments (same chunking machinery as the ASR tool).
 * Produces a caption-protocol file artifact (`metadata.omniRole:
 * 'caption'`) plus the mandatory disclosure.
 *
 * 日本語
 * `omni_caption_audio` — omni による音声理解（設計文書 §3.2）: OpenAI 互換の omni モデルが、呼び出し元の
 * プロンプトに従って音声を説明する — 話の要旨、声質、音の出来事、雰囲気 — 逐語の文字起こしでは「ない」
 * （それは omni_transcribe_audio の仕事）。長い音声は時刻ラベル付きの区間に分割される（ASR ツールと同じ分割機構）。
 * caption プロトコルのファイル成果物（`metadata.omniRole: 'caption'`）と、必須の開示テキストを生成する。
 */
export class OmniCaptionAudioTool extends BaseMediaPolicyTool<CaptionAudioParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_CAPTION_AUDIO_TOOL_NAME,
      'CaptionAudio',
      "Generates a semantic text description of an audio file with an omni model under the caller's prompt — speech gist, timbre, sound events, mood (long audio is split into time-labeled segments) — with a disclosure that it is an interpretation, not verbatim content.",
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

  // 【補足】検証済みパラメータから Invocation を生成する。設定とタイムアウトは呼び出しごとに読み直すので、
  // 設定の再読み込みが次回の呼び出しから反映される。
  protected createInvocation(
    params: CaptionAudioParams,
  ): ToolInvocation<CaptionAudioParams, ToolResult> {
    return new CaptionAudioInvocation(
      params,
      resolvePolicyToolSettings(this.configView, this.name),
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
