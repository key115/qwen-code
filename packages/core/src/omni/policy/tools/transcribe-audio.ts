/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メディアポリシーツール `omni_transcribe_audio`
// （音声 → テキストの文字起こし＝ASR）を実装する。
// - DashScope の OpenAI 互換エンドポイントへ input_audio 付きの chat.completions を
//   ストリーミングで送り、SSE を組み立ててテキストを得る。
// - 長い音声は ffmpeg で等分割し、並列（最大 3）で文字起こしして時間範囲ラベルを付ける。
// - ASR 特有の「同じ語の無限反復（repetition degeneration）」を検出して切り詰める。
// - 結果は transcript ロールの text/plain ファイル成果物＋開示文（disclosure）として返す。
// 登録元: packages/core/src/config/config.ts（ツールレジストリ構築時に
// new OmniTranscribeAudioTool(this)）。基底クラスは同ディレクトリの media-policy-tool.ts。
// parseSseCompletion() は omni-chat-request.ts からも再利用される。
// 注: プロンプト文字列や開示文は中国語（実行時の値なので変更しない）。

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
import { appendOmniUsageLog, type OpenAiUsage } from './usage-log.js';

export const OMNI_TRANSCRIBE_AUDIO_TOOL_NAME = ToolNames.OMNI_TRANSCRIBE_AUDIO;

/**
 * Backend defaults (mapping doc §6.1): the qwen3.5-omni ASR backend over
 * the DashScope OpenAI-compatible endpoint. Every value is overridable —
 * per call via tool arguments, per deployment via
 * `policyTools.omni_transcribe_audio.settings` (the orchestrator merges
 * settings underneath fixed-policy arguments; model-origin calls fall
 * back to the same settings here).
 *
 * 日本語
 * バックエンドの既定値（マッピング文書 §6.1）: DashScope の OpenAI 互換エンドポイント上の
 * qwen3.5-omni ASR バックエンド。すべての値は上書き可能 — 呼び出し単位ではツール引数で、
 * デプロイ単位では `policyTools.omni_transcribe_audio.settings` で
 * （オーケストレーターは settings を固定ポリシーの arguments の「下」にマージする。
 * モデル起点の呼び出しはここで同じ settings にフォールバックする）。
 * 【補足】`as const` によりリテラル型かつ readonly になる（Java の static final 定数群に近い）。
 * 優先順位は「ツール引数 > settings > この既定値」（execute() 冒頭の `??` 連鎖を参照）。
 */
export const TRANSCRIBE_AUDIO_DEFAULTS = {
  model: 'qwen3.5-omni-plus',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKeyEnv: 'DASHSCOPE_API_KEY',
  maxInputBytes: 10 * 1024 * 1024,
  chunkSeconds: 180,
} as const;

/** Output file the transcript artifact is written to (staging-relative). */
// 文字起こし成果物の書き込み先ファイル（ステージング相対）。
// 【注意: 実装との差異】このコメントの直後に対応する定数が無く、取り残されたコメントになっている。
// 実際の出力ファイル名は execute() 内で policyOutputFileName() により都度生成される。

/** How many chunk transcription requests run concurrently. （分割チャンクの文字起こしリクエストを同時に何件実行するか） */
const CHUNK_CONCURRENCY = 3;

/** Hard ceiling on chunked-transcription segments. The claimed duration
 * comes from container metadata, which a crafted file controls freely: an
 * absurd duration must not translate into millions of outcome slots and
 * queued ffmpeg cuts. 512 × the 30s chunkSeconds floor ≈ 4h16m — far past
 * anything the 10MiB default input cap plausibly holds.
 * （分割文字起こしのセグメント数の絶対上限。申告される再生時間はコンテナのメタデータ由来で、
 * 細工されたファイルなら自由に操作できる: ありえない長さの申告が、数百万の結果スロットや
 * キューに積まれた ffmpeg 切り出しに化けてはならない。512 × chunkSeconds の下限 30 秒 ≈
 * 4 時間 16 分 — 既定の入力上限 10MiB に収まりうる長さを遥かに超える。） */
const MAX_SEGMENT_COUNT = 512;

/** Chunk re-encode target: 16kHz mono AAC — small enough that a chunk's
 * base64 payload stays far under request limits, and speech-sufficient.
 * （チャンクの再エンコード先: 16kHz モノラル AAC — チャンクの base64 ペイロードが
 * リクエスト上限を大きく下回るほど小さく、かつ音声認識には十分な品質。）
 * 【補足】ffmpeg 引数: -vn=映像を捨てる、-c:a aac=AAC で符号化、-b:a 32k=ビットレート 32kbps、
 * -ar 16000=サンプリング 16kHz、-ac 1=モノラル。 */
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

/** Detected MIME → the `input_audio.format` token DashScope expects. （検出した MIME タイプ → DashScope が期待する `input_audio.format` トークンへの対応表） */
const INPUT_AUDIO_FORMATS: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
};

export interface TranscribeAudioParams extends MediaPolicyIoParams {
  /** Optional language hint passed to the ASR model (e.g. "zh", "en"). （ASR モデルに渡す任意の言語ヒント） */
  language?: string;
  /** ASR model id. （ASR モデル ID） */
  model?: string;
  /** OpenAI-compatible endpoint base URL. （OpenAI 互換エンドポイントのベース URL） */
  baseUrl?: string;
  /** Name of the environment variable holding the API key. （API キーを保持する環境変数の「名前」。キー値そのものではない） */
  apiKeyEnv?: string;
  /** Maximum input audio size in bytes. （入力音声の最大バイト数） */
  maxInputBytes?: number;
  /** Segment length in seconds for chunked transcription of long audio. （長い音声を分割文字起こしするときのセグメント長（秒）） */
  chunkSeconds?: number;
}

// 【補足】調整可能パラメータの JSON Schema。ツールのパラメータスキーマ（モデルに見える）と
// settingsSchema（settings 検証用）の両方で共有する。
const TUNABLE_SCHEMA_PROPERTIES = {
  language: {
    type: 'string',
    description:
      'Optional language hint for the transcription (e.g. "zh", "en").',
  },
  model: {
    type: 'string',
    description: "ASR model id. Default 'qwen3.5-omni-plus'.",
  },
  baseUrl: {
    type: 'string',
    description:
      'OpenAI-compatible endpoint base URL the transcription request is sent to. Defaults to the DashScope compatible-mode endpoint.',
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
      'Audio longer than this is split into segments of this length and each segment is transcribed separately (per-segment time ranges are prefixed to the text). Default 180.',
    minimum: 30,
    maximum: 1800,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['audio'],
  outputs: [
    {
      // Transcript protocol (policy design §6.2): a non-media file
      // artifact — strict UTF-8 text/plain with
      // `metadata.omniRole: 'transcript'` — delivered as a text Part.
      // 文字起こしプロトコル（ポリシー設計 §6.2）: メディアではない file 成果物 —
      // 厳格な UTF-8 の text/plain で `metadata.omniRole: 'transcript'` を持つ —
      // としてテキスト Part で配信される。
      kind: 'file',
      role: 'transcript',
      mimeTypes: ['text/plain'],
      required: true,
      // Uniform lossy declaration (mapping doc §6.1): tone, timbre and
      // non-speech information are lost, and recognition may err.
      // 一律の非可逆（lossy）宣言（マッピング文書 §6.1）: 語気、音色、非音声情報は失われ、
      // 認識誤りもありうる。
      lossy: true,
    },
    { kind: 'text', role: 'disclosure', required: true },
  ],
  settingsSchema: {
    type: 'object',
    properties: TUNABLE_SCHEMA_PROPERTIES,
    additionalProperties: false,
  },
  // Endpoint + credential selection must stay operator-controlled: a
  // gated caller choosing both `apiKeyEnv` and `baseUrl` could point any
  // environment secret (e.g. OPENAI_API_KEY) at an attacker-controlled
  // host. They remain configurable via policyTools settings and
  // modelAccess default/lockedArguments (operator surfaces), and stay in
  // the params schema because fixed-policy `arguments` and settings
  // defaults are merged into tool args under
  // `additionalProperties: false`.
  // エンドポイントと認証情報の選択は運用者の管理下に置かなければならない: ゲートを通った
  // 呼び出し元（モデル等）が `apiKeyEnv` と `baseUrl` の両方を選べると、任意の環境変数の
  // 秘密情報（例: OPENAI_API_KEY）を攻撃者の管理するホストへ送らせることができてしまう。
  // これらは policyTools の settings や modelAccess の default/lockedArguments（運用者側の
  // 設定面）からは引き続き設定でき、パラメータスキーマにも残している。固定ポリシーの
  // `arguments` と settings の既定値は `additionalProperties: false` の下でツール引数に
  // マージされるため、スキーマから消すと検証で弾かれてしまうからである。
  // 【補足】これは認証情報の流出（credential exfiltration）を防ぐセキュリティ上の制約。
  operatorOnlyParams: ['baseUrl', 'apiKeyEnv'],
};

// 【補足】settings（unknown 型の値を持つ生の辞書）から型安全に値を取り出す小ヘルパー。
// 型が合わない・空文字・非正数・非有限値は undefined とみなし、次の候補（既定値）に委ねる。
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

/** One SSE `data:` chunk of an OpenAI-compatible streaming response. The
 * final chunk (when stream_options.include_usage is set) carries `usage`
 * and an empty `choices` array.
 * （OpenAI 互換ストリーミングレスポンスの SSE `data:` チャンク 1 つ。
 * stream_options.include_usage を指定した場合、最後のチャンクは `usage` と空の
 * `choices` 配列を持つ。） */
interface StreamChunk {
  choices?: Array<{ delta?: { content?: string | null } }>;
  usage?: OpenAiUsage | null;
}

/**
 * Assemble `choices[0].delta.content` across SSE lines and capture the
 * final `usage` block (present only when the request set
 * stream_options.include_usage). Exported for tests.
 *
 * 日本語
 * SSE の各行にまたがる `choices[0].delta.content` を連結し、最後の `usage` ブロック
 * （リクエストで stream_options.include_usage を指定したときだけ存在）を取得する。
 * テスト用にエクスポートしている。
 * 【補足】ストリームを逐次処理するのではなく、レスポンス本文全体を受け取ってから行単位で
 * 解析する。`data: [DONE]` で終了、JSON として壊れたフレームは読み飛ばす。
 * omni-chat-request.ts の requestOmniChatCompletion() からも使われる。
 */
export function parseSseCompletion(body: string): {
  text: string;
  usage?: OpenAiUsage;
} {
  let transcript = '';
  let usage: OpenAiUsage | undefined;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (payload === '[DONE]') break;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(payload) as StreamChunk;
    } catch {
      continue; // tolerate keep-alive/malformed frames （keep-alive や不正なフレームは許容して読み飛ばす）
    }
    const content = chunk.choices?.[0]?.delta?.content;
    if (typeof content === 'string') transcript += content;
    if (chunk.usage) usage = chunk.usage;
  }
  return { text: transcript, usage };
}

/** Concatenate `choices[0].delta.content` across SSE lines. Exported for
 * tests. （SSE の各行にまたがる `choices[0].delta.content` を連結する。テスト用にエクスポート。） */
export function parseSseTranscript(body: string): string {
  return parseSseCompletion(body).text;
}

/** Repetition-degeneration thresholds: a transcript tail counts as
 * degenerated when one unit (≤64 chars, non-whitespace) repeats at least
 * 8 consecutive times spanning at least 24 characters.
 * （反復退化の閾値: 1 単位（64 文字以下、空白のみではない）が 8 回以上連続し、
 * 合計 24 文字以上にわたる場合、文字起こしの末尾が退化したとみなす。） */
const REPETITION_MIN_REPS = 8;
const REPETITION_MIN_SPAN = 24;
const REPETITION_MAX_UNIT = 64;

/**
 * Detect and collapse ASR repetition degeneration: long inputs make the
 * autoregressive decoder fall into a loop that pads the transcript tail
 * with one endlessly repeated token ("Hej! Hej! Hej! …"). When the text
 * ends in ≥8 consecutive copies of the same unit spanning ≥24 chars, all
 * but the first copy are dropped and the collapse is reported so the
 * caller can disclose it. Exported for tests.
 *
 * 日本語
 * ASR の反復退化（repetition degeneration）を検出して畳み込む: 入力が長いと
 * 自己回帰デコーダがループに陥り、同じトークンを延々と繰り返して末尾を埋めてしまう
 * （"Hej! Hej! Hej! …"）。テキストが同一単位の 8 回以上・24 文字以上の連続で終わる場合、
 * 最初の 1 回分を残して残りを削除し、呼び出し元が開示できるよう畳み込みを報告する。
 * テスト用にエクスポートしている。
 *
 * 【補足】アルゴリズム:
 * 1. 単位長 unitLen を 1〜64 で試す。末尾 unitLen 文字を候補単位とする。
 * 2. その単位が末尾から何回連続しているか（reps）を startsWith で後ろ向きに数える。
 * 3. 閾値を満たす候補のうち「反復部分の総文字数」が最大のものを best とする。
 * 4. best があれば、末尾の (reps - 1) 回分を切り落とし trimEnd する。
 * 例: "abc" + "Hej! " × 10 → "abc" + "Hej!"（degenerated: true）。
 */
export function collapseRepetitionDegeneration(text: string): {
  text: string;
  degenerated: boolean;
} {
  let best: { unitLen: number; reps: number } | undefined;
  for (let unitLen = 1; unitLen <= REPETITION_MAX_UNIT; unitLen++) {
    if (unitLen * REPETITION_MIN_REPS > text.length) break;
    const unit = text.slice(text.length - unitLen);
    if (unit.trim().length === 0) continue; // whitespace runs are not loops （空白の連続はループとみなさない）
    let reps = 1;
    while (
      (reps + 1) * unitLen <= text.length &&
      text.startsWith(unit, text.length - (reps + 1) * unitLen)
    ) {
      reps++;
    }
    if (
      reps >= REPETITION_MIN_REPS &&
      reps * unitLen >= REPETITION_MIN_SPAN &&
      (best === undefined || reps * unitLen > best.reps * best.unitLen)
    ) {
      best = { unitLen, reps };
    }
  }
  if (best === undefined) {
    return { text, degenerated: false };
  }
  return {
    text: text.slice(0, text.length - best.unitLen * (best.reps - 1)).trimEnd(),
    degenerated: true,
  };
}

/** `MM:SS` (or `H:MM:SS` when `withHours`) clock label for segment
 * ranges in the assembled transcript.
 * （組み立てた文字起こし内のセグメント範囲に付ける `MM:SS`（`withHours` なら `H:MM:SS`）
 * 形式の時刻ラベル。） */
function formatClock(totalSeconds: number, withHours: boolean): string {
  const s = Math.round(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const mm = String(m).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return withHours ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Outcome of transcribing one audio segment. （音声セグメント 1 つを文字起こしした結果。text か failure のどちらかが入る） */
interface ChunkOutcome {
  text?: string;
  failure?: string;
  degenerated: boolean;
}

// 【補足】ツール呼び出し 1 回分の実行単位（Invocation）。ツールフレームワークでは
// Tool がパラメータ検証後に createInvocation() で Invocation を生成し、スケジューラが
// execute(signal) を呼ぶ。settingsDefaults と timeoutMs は生成時に設定から解決済みの値。
class TranscribeAudioInvocation extends BaseMediaPolicyToolInvocation<TranscribeAudioParams> {
  constructor(
    params: TranscribeAudioParams,
    private readonly settingsDefaults: Record<string, unknown>,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Transcribe ${path.basename(this.params.inputPath)} to text`;
  }

  // 【補足】処理の流れ:
  // 1. パラメータ > settings > 既定値 の優先順で各設定値を解決し、プロンプトを組み立てる。
  // 2. 入出力パスの検証（assertMediaPolicyIo）とサイズ上限、API キー環境変数の存在を確認。
  // 3. recognizeMediaFile() で中身を判定し、音声形式と再生時間を得る。
  // 4. 長さが chunkSeconds を超えれば分割文字起こし、そうでなければ単発リクエスト。
  // 5. 結果を .txt に書き出し、開示文付きの成功 ToolResult を返す。
  // 例外はすべて末尾の catch でエラー ToolResult に変換される（ツールは例外を投げない）。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const settings = this.settingsDefaults;
    const model =
      this.params.model ??
      readString(settings, 'model') ??
      TRANSCRIBE_AUDIO_DEFAULTS.model;
    const baseUrl =
      this.params.baseUrl ??
      readString(settings, 'baseUrl') ??
      TRANSCRIBE_AUDIO_DEFAULTS.baseUrl;
    const apiKeyEnv =
      this.params.apiKeyEnv ??
      readString(settings, 'apiKeyEnv') ??
      TRANSCRIBE_AUDIO_DEFAULTS.apiKeyEnv;
    const maxInputBytes =
      this.params.maxInputBytes ??
      readNumber(settings, 'maxInputBytes') ??
      TRANSCRIBE_AUDIO_DEFAULTS.maxInputBytes;
    const chunkSeconds =
      this.params.chunkSeconds ??
      readNumber(settings, 'chunkSeconds') ??
      TRANSCRIBE_AUDIO_DEFAULTS.chunkSeconds;
    const language = this.params.language ?? readString(settings, 'language');
    // 【補足】プロンプト（中国語）の意味: 「この音声の内容を一字一句文字起こしし、
    // 文字起こしテキストのみを出力し、説明は一切加えないでください。」＋任意で「音声の言語: xx。」
    const prompt =
      '请逐字转写这段音频的内容，只输出转写文本，不要添加任何解释。' +
      (language ? `音频语言：${language}。` : '');

    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      if (inputSizeBytes > maxInputBytes) {
        return mediaPolicyToolError(
          `input audio is ${inputSizeBytes} bytes, over the ${maxInputBytes}-byte transcription limit`,
        );
      }

      const apiKey = process.env[apiKeyEnv];
      if (!apiKey) {
        return mediaPolicyToolError(
          `environment variable ${apiKeyEnv} is not set; transcription is unavailable`,
        );
      }

      // Content recognition (sniff + probe): the detected MIME feeds the
      // request's audio format and the probed duration feeds the
      // disclosure and the chunking decision. Non-audio input is refused
      // here.
      // 内容の判定（スニッフィング＋プローブ）: 検出した MIME はリクエストの音声形式に、
      // プローブで得た再生時間は開示文と分割の判断に使う。音声でない入力はここで拒否される。
      const recognized = await recognizeMediaFile(this.params.inputPath, {
        expectedModality: 'audio',
        signal,
      });
      const format = INPUT_AUDIO_FORMATS[recognized.detectedMimeType];
      if (!format) {
        return mediaPolicyToolError(
          `audio container ${recognized.detectedMimeType} is not supported by ${OMNI_TRANSCRIBE_AUDIO_TOOL_NAME}`,
        );
      }
      const durationSeconds =
        recognized.metadata.durationMs !== undefined &&
        recognized.metadata.durationMs > 0
          ? recognized.metadata.durationMs / 1000
          : undefined;

      const backend = { model, baseUrl, apiKey, prompt };
      // Long audio degrades single-request ASR twice over: the decoder
      // truncates well before the end and falls into repetition loops
      // ("Hej!" × 48). Segment count > 1 → chunked transcription: split
      // the timeline evenly, transcribe every segment independently, and
      // label each with its time range.
      // 長い音声は単発リクエストの ASR を二重に劣化させる: デコーダが終端よりずっと手前で
      // 打ち切り、さらに反復ループに陥る（"Hej!" × 48）。セグメント数 > 1 → 分割文字起こし:
      // タイムラインを等分し、各セグメントを独立に文字起こしし、それぞれに時間範囲のラベルを付ける。
      // 【補足】再生時間が不明（undefined）なら分割できないので 1 セグメント扱いになる。
      const segmentCount =
        durationSeconds !== undefined
          ? Math.ceil(durationSeconds / chunkSeconds)
          : 1;
      if (segmentCount > MAX_SEGMENT_COUNT) {
        // Fail closed: the duration is attacker-influenced metadata, and
        // the size gate above already bounds what REAL audio can be here.
        // フェイルクローズ: 再生時間は攻撃者が操作しうるメタデータであり、本物の音声が
        // どの程度の長さになりうるかは上のサイズ上限ですでに制限されているため。
        return mediaPolicyToolError(
          `container claims ${Math.round(durationSeconds ?? 0)}s of audio (${segmentCount} segments of ${chunkSeconds}s, over the ${MAX_SEGMENT_COUNT}-segment ceiling) — implausible for a ${inputSizeBytes}-byte input`,
        );
      }

      let transcript: string;
      let degeneratedSegments = 0;
      let failedSegments = 0;

      if (durationSeconds !== undefined && segmentCount > 1) {
        const chunked = await this.transcribeChunked({
          backend,
          durationSeconds,
          segmentCount,
          signal,
        });
        // 【補足】transcribeChunked() は「全体エラーの ToolResult」か「セグメント結果の配列」を
        // 返すユニオン型。配列でなければそのままエラーとして返す。
        if (!Array.isArray(chunked)) {
          return chunked;
        }
        // Match formatClock's Math.round: a 3599.6s duration rounds to
        // 3600 inside the clock label, which without the hours field
        // would render as "00:00" instead of "1:00:00".
        // formatClock の Math.round と判定を揃える: 3599.6 秒は時刻ラベル内で 3600 に丸められ、
        // 時間フィールドが無いと "1:00:00" ではなく "00:00" と表示されてしまう。
        const withHours = Math.round(durationSeconds) >= 3600;
        const lines: string[] = [];
        const segmentLength = durationSeconds / segmentCount;
        for (const [index, outcome] of chunked.entries()) {
          const range = `[${formatClock(index * segmentLength, withHours)}-${formatClock(Math.min((index + 1) * segmentLength, durationSeconds), withHours)}]`;
          if (outcome.text !== undefined) {
            lines.push(`${range} ${outcome.text}`);
            if (outcome.degenerated) degeneratedSegments++;
          } else {
            // 【補足】失敗セグメントは全体を失敗させず「（この段の文字起こし失敗: 理由）」を
            // インラインで埋め込む。
            lines.push(`${range} （该段转写失败：${outcome.failure}）`);
            failedSegments++;
          }
        }
        transcript = lines.join('\n');
      } else {
        const bytes = await fs.readFile(this.params.inputPath);
        const dataUri = `data:${recognized.detectedMimeType};base64,${bytes.toString('base64')}`;
        const response = await this.requestTranscription({
          ...backend,
          dataUri,
          format,
          timeoutMs: this.timeoutMs,
          signal,
        });
        if (!response.ok) {
          return mediaPolicyToolError(
            `transcription request failed: ${response.error}`,
          );
        }
        const collapsed = collapseRepetitionDegeneration(response.text);
        transcript = collapsed.text;
        if (collapsed.degenerated) degeneratedSegments = 1;
        if (!transcript) {
          return mediaPolicyToolError('transcription returned empty text');
        }
      }

      const outputPath = path.join(
        this.params.outputDir,
        policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'transcript',
          extension: '.txt',
        }),
      );
      // 【補足】開示文（disclosure）は「元 Ns の音声 → (N 段に分けた) 文字起こし M 字
      // （失敗段数）（反復退化を検出し切り詰め）、語気/音色/非音声情報は失われ、認識に誤りの
      // 可能性あり」という中国語の文。モデルに情報欠落を伝えるための必須出力。
      // `[...transcript].length` はコードポイント単位の文字数（サロゲートペアを 1 文字と数える）。
      const encoded = Buffer.from(transcript, 'utf-8');
      await fs.writeFile(outputPath, encoded);

      const durationPart =
        durationSeconds !== undefined ? `${Math.round(durationSeconds)}s ` : '';
      const segmentPart =
        segmentCount > 1 ? `分 ${segmentCount} 段转写文本` : '转写文本';
      const failurePart =
        failedSegments > 0 ? `（${failedSegments} 段失败）` : '';
      const degenerationPart =
        degeneratedSegments > 0
          ? `，${segmentCount > 1 ? `${degeneratedSegments} 段` : ''}检测到重复退化已截断`
          : '';
      const disclosure = `原 ${durationPart}音频 → ${segmentPart} ${[...transcript].length} 字${failurePart}${degenerationPart}，语气/音色/非语音信息丢失，识别可能有误`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName: policyOutputFileName({
          inputPath: this.params.inputPath,
          operation: 'transcript',
          extension: '.txt',
        }),
        artifactKind: 'file',
        title: 'Audio transcript',
        mimeType: 'text/plain',
        sizeBytes: encoded.length,
        disclosure,
        role: 'transcript',
      });
    } catch (error) {
      // 【補足】ユーザー中断（signal.aborted）ではなく AbortSignal.timeout() 由来の
      // TimeoutError なら、タイムアウトとして分かりやすいメッセージにする。
      if (
        error instanceof Error &&
        error.name === 'TimeoutError' &&
        !signal.aborted
      ) {
        return mediaPolicyToolError(
          `transcription timed out after ${this.timeoutMs}ms`,
        );
      }
      return mediaPolicyToolFailure(error);
    }
  }

  /**
   * Chunked transcription: cut the audio into `segmentCount` equal
   * segments (16kHz mono AAC — small payloads, speech-sufficient) and
   * transcribe them with bounded concurrency. Individual segment
   * failures become inline markers instead of failing the whole run; the
   * run only errors when EVERY segment failed. All cuts and requests
   * share one wall-clock budget.
   *
   * 日本語
   * 分割文字起こし: 音声を `segmentCount` 個の等長セグメント（16kHz モノラル AAC —
   * ペイロードが小さく、音声認識には十分）に切り出し、同時実行数を制限して文字起こしする。
   * 個々のセグメントの失敗は実行全体を失敗させずインラインのマーカーになり、全セグメントが
   * 失敗したときだけエラーにする。すべての切り出しとリクエストは 1 つの実時間予算を共有する。
   *
   * 【補足】並行処理の仕組み（ワーカープール）: min(3, segmentCount) 個の async ワーカーを
   * Promise.all で同時に走らせ、各ワーカーは共有カウンタ nextIndex を取り合って次の
   * セグメントを処理する。JS はシングルスレッドなので `nextIndex++` は競合しない
   * （await の間にだけ他のワーカーへ切り替わる）。Java の ExecutorService に近いが、
   * スレッドではなくイベントループ上の協調的な並行実行。
   */
  private async transcribeChunked(options: {
    backend: { model: string; baseUrl: string; apiKey: string; prompt: string };
    durationSeconds: number;
    segmentCount: number;
    signal: AbortSignal;
  }): Promise<ToolResult | ChunkOutcome[]> {
    const { backend, durationSeconds, segmentCount, signal } = options;
    const segmentLength = durationSeconds / segmentCount;
    const remainingTimeoutMs = createPolicyToolTimeoutBudget(this.timeoutMs);
    const outcomes: ChunkOutcome[] = new Array(segmentCount);

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = nextIndex++;
        if (index >= segmentCount) return;
        // 【補足】共有予算が尽きたら残りのセグメントはリクエストせず失敗（「時間予算が尽きた」）として記録する。
        if (remainingTimeoutMs() <= 1) {
          outcomes[index] = { failure: '时间预算耗尽', degenerated: false };
          continue;
        }
        outcomes[index] = await this.transcribeChunk({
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
      return mediaPolicyToolError('transcription aborted');
    }

    if (outcomes.every((o) => o.text === undefined)) {
      const lastFailure = outcomes[outcomes.length - 1]?.failure ?? 'unknown';
      return mediaPolicyToolError(
        `transcription failed for all ${segmentCount} segments (last: ${lastFailure})`,
      );
    }
    return outcomes;
  }

  /** Cut one segment with ffmpeg, transcribe it, collapse repetition
   * degeneration, and clean the temporary cut up. Never throws for
   * per-segment problems — they come back as `failure`.
   * （ffmpeg でセグメントを 1 つ切り出して文字起こしし、反復退化を畳み込み、一時的な切り出し
   * ファイルを削除する。セグメント単位の問題では例外を投げず、`failure` として返す。）
   * 【補足】失敗メッセージ（中国語）: 切片失败=切り出し失敗、返回空文本=空テキストが返った、
   * 请求超时=リクエストのタイムアウト。finally で一時ファイルを必ず削除する。 */
  private async transcribeChunk(options: {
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
      // 【補足】-ss 開始秒 / -t 長さ秒 を -i の「前」に置くと入力側シーク（高速）になる。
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
      const response = await this.requestTranscription({
        ...backend,
        dataUri,
        format: 'm4a',
        timeoutMs: remainingTimeoutMs(),
        signal,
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
      await fs.rm(chunkPath, { force: true }).catch(() => {});
    }
  }

  /** One streaming chat.completions ASR request. DashScope
   * compatible-mode omni models only support streaming — stream:true and
   * SSE assembly of delta.content (mapping doc §6.1). Non-2xx statuses
   * come back as `HTTP <status>` only: raw upstream bodies must not
   * reach model-visible content.
   * （ASR 用のストリーミング chat.completions リクエスト 1 回分。DashScope の
   * compatible-mode の omni モデルはストリーミングのみ対応 — stream:true と delta.content の
   * SSE 組み立て（マッピング文書 §6.1）。2xx 以外は `HTTP <status>` だけを返す:
   * 上流の生のレスポンス本文をモデルから見えるコンテンツに混入させてはならないため。）
   * 【補足】omni-chat-request.ts の requestOmniChatCompletion() とほぼ同じ形だが、
   * 音声専用でこのツール内に独自に保持している。 */
  private async requestTranscription(options: {
    model: string;
    baseUrl: string;
    apiKey: string;
    prompt: string;
    dataUri: string;
    format: string;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const requestSignal = AbortSignal.any([
      options.signal,
      AbortSignal.timeout(options.timeoutMs),
    ]);
    const response = await fetch(
      `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: options.model,
          modalities: ['text'],
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'input_audio',
                  input_audio: {
                    data: options.dataUri,
                    format: options.format,
                  },
                },
                { type: 'text', text: options.prompt },
              ],
            },
          ],
        }),
        signal: requestSignal,
      },
    );
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    const { text, usage } = parseSseCompletion(await response.text());
    appendOmniUsageLog(options.model, usage, 'omni_transcribe_audio');
    return { ok: true, text: text.trim() };
  }
}

/**
 * `omni_transcribe_audio` — speech-to-text over the qwen3.5-omni ASR
 * backend (mapping doc §6.1): OpenAI-compatible chat.completions with an
 * `input_audio` content part (base64 data URI), streamed SSE response.
 * Audio longer than `chunkSeconds` is split into equal segments that are
 * transcribed independently and labeled with their time ranges — a
 * single request over long audio truncates early and degenerates into
 * repetition loops. Repetition degeneration is detected and collapsed in
 * every (segment) transcript. Produces a transcript-protocol file
 * artifact (policy design §6.2) plus the mandatory disclosure.
 *
 * 日本語
 * `omni_transcribe_audio` — qwen3.5-omni ASR バックエンド（マッピング文書 §6.1）による
 * 音声テキスト変換: `input_audio` コンテンツパート（base64 data URI）付きの OpenAI 互換
 * chat.completions で、レスポンスは SSE ストリーミング。`chunkSeconds` より長い音声は
 * 等長セグメントに分割して独立に文字起こしし、時間範囲でラベル付けする — 長い音声に対する
 * 単発リクエストは早期に打ち切られ、反復ループに退化するため。反復退化はすべての
 * （セグメントの）文字起こしで検出・畳み込みされる。文字起こしプロトコルの file 成果物
 * （ポリシー設計 §6.2）と必須の開示文を生成する。
 */
export class OmniTranscribeAudioTool extends BaseMediaPolicyTool<TranscribeAudioParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_TRANSCRIBE_AUDIO_TOOL_NAME,
      'TranscribeAudio',
      'Transcribes an audio file to text via the qwen3.5-omni ASR backend (long audio is split into time-labeled segments), discarding tone, timbre and non-speech information, with a disclosure of the loss.',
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

  // 【補足】ディスクリプタ（入出力の宣言）を返す getter。オーケストレーターや modelAccess の
  // 射影処理がこれを見て、どのメディアに適用でき何を出力するかを判断する。
  override get mediaPolicyDescriptor(): MediaPolicyToolDescriptor {
    return DESCRIPTOR;
  }

  // 【補足】呼び出しごとに最新の settings とタイムアウトを設定から解決して Invocation に渡す。
  protected createInvocation(
    params: TranscribeAudioParams,
  ): ToolInvocation<TranscribeAudioParams, ToolResult> {
    return new TranscribeAudioInvocation(
      params,
      resolvePolicyToolSettings(this.configView, this.name),
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
