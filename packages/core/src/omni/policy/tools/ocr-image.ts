/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_ocr_image` ツールの実装。画像を OpenAI 互換の omni（VL）モデルに送り、
// 画像内の文字（印刷文字・手書き・文書・看板など）を OCR で抽出してテキストファイルに出力する。
// 出力は role 'ocr' のテキスト成果物で、メモリ側では画面上テキスト（onscreen_text）チャンネルに対応付けられる。
// 構成は caption-image.ts とほぼ同じ（単発リクエスト、アニメーション画像は拒否）で、言語ヒントを追加できる。
// 共通基盤は media-policy-tool.ts、HTTP 送信は omni-chat-request.ts。登録は packages/core/src/config/config.ts。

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
  type MediaPolicyIoParams,
  type MediaPolicyToolConfigView,
} from './media-policy-tool.js';
import { requestOmniChatCompletion } from './omni-chat-request.js';

export const OMNI_OCR_IMAGE_TOOL_NAME = ToolNames.OMNI_OCR_IMAGE;

/**
 * Backend defaults: the same DashScope OpenAI-compatible omni endpoint
 * the ASR/caption tools use, overridable per call via tool arguments and
 * per deployment via `policyTools.omni_ocr_image.settings`.
 *
 * 日本語
 * バックエンドの既定値: ASR/キャプションツールと同じ DashScope の OpenAI 互換 omni エンドポイント。
 * 呼び出しごとにツール引数で、デプロイごとに `policyTools.omni_ocr_image.settings` で上書きできる。
 */
export const OCR_IMAGE_DEFAULTS = {
  model: 'qwen3.5-omni-plus',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKeyEnv: 'DASHSCOPE_API_KEY',
  maxInputBytes: 10 * 1024 * 1024,
} as const;

/** Default OCR instruction (language auto-detection when no hint given). （既定の OCR 指示文（ヒントが無ければ言語は自動検出）。
 * 【補足】中国語の内容: 「この画像を OCR し、見えるすべての文字を抽出し、元のレイアウトを保て。認識した文字だけを
 * 出力し、説明は一切加えるな」。） */
const DEFAULT_OCR_PROMPT =
  '请对这张图片进行OCR文字识别，提取图片中所有可见的文字内容，保持原始排版格式。只输出识别到的文字，不要添加任何解释。';

// 【補足】ツール引数の型。共通の inputPath/outputDir に任意の調整項目を追加したもの。
export interface OcrImageParams extends MediaPolicyIoParams {
  /** Optional language hint (e.g. "zh", "en"); auto-detection when omitted. （任意の言語ヒント（例: "zh"、"en"）。省略時は自動検出。） */
  language?: string;
  /** Optional custom OCR instruction (overrides the default). （任意の独自 OCR 指示文（既定を置き換える）。） */
  prompt?: string;
  /** OCR model id. （OCR に使うモデル ID。） */
  model?: string;
  /** OpenAI-compatible endpoint base URL. （OpenAI 互換エンドポイントのベース URL。） */
  baseUrl?: string;
  /** Name of the environment variable holding the API key. （API キーを保持する環境変数の名前。） */
  apiKeyEnv?: string;
  /** Maximum input image size in bytes. （入力画像の最大サイズ（バイト）。） */
  maxInputBytes?: number;
}

// 【補足】調整可能パラメータの JSON Schema（ツール引数スキーマと settingsSchema で共用）。
const TUNABLE_SCHEMA_PROPERTIES = {
  language: {
    type: 'string',
    description:
      'Optional language hint for the recognition (e.g. "zh", "en"). Default: automatic detection.',
  },
  prompt: {
    type: 'string',
    description:
      'Custom OCR instruction (e.g. to focus on specific regions or languages). Default: extract all visible text preserving layout.',
  },
  model: {
    type: 'string',
    description: "OCR model id. Default 'qwen3.5-omni-plus'.",
  },
  baseUrl: {
    type: 'string',
    description:
      'OpenAI-compatible endpoint base URL the OCR request is sent to. Defaults to the DashScope compatible-mode endpoint.',
  },
  apiKeyEnv: {
    type: 'string',
    description:
      "Environment variable holding the API key for the endpoint. Default 'DASHSCOPE_API_KEY'.",
  },
  maxInputBytes: {
    type: 'number',
    description: 'Maximum input image size in bytes. Default 10485760 (10MiB).',
    minimum: 1,
  },
} as const;

const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['image'],
  outputs: [
    {
      // Same text-product protocol as the transcript/caption tools:
      // strict UTF-8 text/plain, delivered as a text Part, labeled
      // `metadata.omniRole: 'ocr'` (memory role enum预留, M §5.5; memory
      // maps it to the onscreen_text channel).
      //
      // 日本語
      // 文字起こし/キャプションツールと同じテキスト成果物プロトコル: 厳密な UTF-8 の text/plain で、テキスト Part
      // として配信され、`metadata.omniRole: 'ocr'` のラベルが付く（メモリ側の役割列挙で予約済み、M §5.5。メモリは
      // これを onscreen_text チャンネルに対応付ける）。
      kind: 'file',
      role: 'ocr',
      mimeTypes: ['text/plain'],
      required: true,
      // OCR keeps only the text layer: layout beyond reading order,
      // typography and all non-text content are lost, and recognition
      // may err.
      //
      // 日本語
      // OCR は文字の層だけを残す: 読み順を超えるレイアウト、書体、文字以外のすべての内容は失われ、認識も誤りうる。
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
  // エンドポイントと認証情報の選択はオペレーターの管理下に置く（omni_transcribe_audio と同じ理由:
  // モデルに指定させると環境変数の秘密情報を任意のホストへ送らせることができてしまう）。
  operatorOnlyParams: ['baseUrl', 'apiKeyEnv'],
};

// 【補足】settings から空でない文字列だけを読む（不正値は undefined → 既定値へフォールバック）。
const readString = (
  settings: Record<string, unknown>,
  key: string,
): string | undefined => {
  const value = settings[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

// 【補足】settings から正の有限数だけを読む。
const readNumber = (
  settings: Record<string, unknown>,
  key: string,
): number | undefined => {
  const value = settings[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
};

// 【補足】1 回の OCR 呼び出し。OmniOcrImageTool.createInvocation() で生成され、スケジューラーが execute() を呼ぶ。
class OcrImageInvocation extends BaseMediaPolicyToolInvocation<OcrImageParams> {
  constructor(
    params: OcrImageParams,
    private readonly settingsDefaults: Record<string, unknown>,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Extract text from ${path.basename(this.params.inputPath)} (OCR)`;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    const settings = this.settingsDefaults;
    const model =
      this.params.model ??
      readString(settings, 'model') ??
      OCR_IMAGE_DEFAULTS.model;
    const baseUrl =
      this.params.baseUrl ??
      readString(settings, 'baseUrl') ??
      OCR_IMAGE_DEFAULTS.baseUrl;
    const apiKeyEnv =
      this.params.apiKeyEnv ??
      readString(settings, 'apiKeyEnv') ??
      OCR_IMAGE_DEFAULTS.apiKeyEnv;
    const maxInputBytes =
      this.params.maxInputBytes ??
      readNumber(settings, 'maxInputBytes') ??
      OCR_IMAGE_DEFAULTS.maxInputBytes;
    // 【補足】言語ヒントは既定プロンプトの末尾に「文字语言：xx。」（文字の言語: xx）として付け足される。
    // 独自の prompt が指定された場合はヒントはプロンプトに入らないが、開示テキストには「语言提示」として表示される。
    const language = this.params.language ?? readString(settings, 'language');
    const prompt =
      this.params.prompt ??
      readString(settings, 'prompt') ??
      DEFAULT_OCR_PROMPT + (language ? `文字语言：${language}。` : '');

    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      if (inputSizeBytes > maxInputBytes) {
        return mediaPolicyToolError(
          `input image is ${inputSizeBytes} bytes, over the ${maxInputBytes}-byte OCR limit`,
        );
      }

      const apiKey = process.env[apiKeyEnv];
      if (!apiKey) {
        return mediaPolicyToolError(
          `environment variable ${apiKeyEnv} is not set; OCR is unavailable`,
        );
      }

      // Content recognition: confirms the input really is an image and
      // feeds the disclosure (dimensions) and the request's data-URI MIME.
      //
      // 日本語
      // 内容に基づく認識: 入力が本当に画像であることを確認し、開示テキスト（寸法）とリクエストの data URI に
      // 使う MIME タイプの情報源にもなる。
      const recognized = await recognizeMediaFile(this.params.inputPath, {
        expectedModality: 'image',
        signal,
      });
      if ((recognized.metadata.frameCount ?? 1) > 1) {
        // Same stance as the image derivative tools: a multi-frame input
        // would be OCR'd from its first frame only, silently dropping the
        // rest of the animation.
        //
        // 日本語
        // 画像派生ツールと同じ方針: 複数フレームの入力は最初のフレームだけが OCR され、残りのアニメーションが
        // 黙って捨てられてしまうため拒否する。
        return mediaPolicyToolError(
          `animated image (${recognized.metadata.frameCount} frames) is not supported by ${OMNI_OCR_IMAGE_TOOL_NAME}`,
        );
      }

      const bytes = await fs.readFile(this.params.inputPath);
      const dataUri = `data:${recognized.detectedMimeType};base64,${bytes.toString('base64')}`;
      const response = await requestOmniChatCompletion({
        model,
        baseUrl,
        apiKey,
        prompt,
        media: [{ type: 'image_url', url: dataUri }],
        timeoutMs: this.timeoutMs,
        signal,
        tool: 'omni_ocr_image',
      });
      if (!response.ok) {
        return mediaPolicyToolError(`OCR request failed: ${response.error}`);
      }
      const text = response.text;
      if (!text) {
        return mediaPolicyToolError('OCR request returned empty text');
      }

      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'ocr',
        extension: '.txt',
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      const encoded = Buffer.from(text, 'utf-8');
      await fs.writeFile(outputPath, encoded);

      // 【補足】開示テキスト（中国語）の例: 「原 1920×1080/2.3MB 图片 → OCR 文本 512 字（qwen3.5-omni-plus，语言提示 zh），
      // 仅保留文字层，版式细节与非文字内容丢失，识别可能有误」（文字層のみ保持、レイアウトの細部と文字以外の内容は失われ、
      // 認識に誤りがありうる）。
      const m = recognized.metadata;
      const original =
        m.width !== undefined && m.height !== undefined
          ? `${m.width}×${m.height}/${formatBytesShort(inputSizeBytes)}`
          : formatBytesShort(inputSizeBytes);
      const languagePart = language ? `，语言提示 ${language}` : '';
      const disclosure = `原 ${original} 图片 → OCR 文本 ${[...text].length} 字（${model}${languagePart}），仅保留文字层，版式细节与非文字内容丢失，识别可能有误`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'file',
        title: 'OCR text',
        mimeType: 'text/plain',
        sizeBytes: encoded.length,
        disclosure,
        role: 'ocr',
      });
    } catch (error) {
      // 【補足】ユーザー中断ではない TimeoutError（AbortSignal.timeout 由来）だけを専用メッセージにする。
      if (
        error instanceof Error &&
        error.name === 'TimeoutError' &&
        !signal.aborted
      ) {
        return mediaPolicyToolError(
          `OCR request timed out after ${this.timeoutMs}ms`,
        );
      }
      return mediaPolicyToolFailure(error);
    }
  }
}

/**
 * `omni_ocr_image` — image text extraction (design doc §3.1): an
 * OpenAI-compatible omni model performs OCR under the (default or
 * caller-supplied) instruction, with an optional language hint (auto
 * detection when omitted). Produces an OCR-protocol file artifact
 * (`metadata.omniRole: 'ocr'`) plus the mandatory disclosure.
 * Fixed-policy-only unless modelAccess opens it up — this is the tool
 * the §4.5 文档/文字图片 OCR fixedPolicy waits on.
 *
 * 日本語
 * `omni_ocr_image` — 画像からの文字抽出（設計文書 §3.1）: OpenAI 互換の omni モデルが、（既定または呼び出し元
 * 指定の）指示文に従って OCR を行う。任意の言語ヒントを付けられる（省略時は自動検出）。OCR プロトコルの
 * ファイル成果物（`metadata.omniRole: 'ocr'`）と必須の開示テキストを生成する。modelAccess で公開されない限り
 * 固定ポリシー専用 — §4.5 の「文档/文字图片（文書/文字画像）OCR」固定ポリシーが待っているのがこのツールである。
 */
export class OmniOcrImageTool extends BaseMediaPolicyTool<OcrImageParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_OCR_IMAGE_TOOL_NAME,
      'OcrImage',
      'Extracts the text visible in an image (OCR) with a VL model — printed text, handwriting, documents, signs — with automatic language detection or an optional language hint, and a disclosure of the loss.',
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
    params: OcrImageParams,
  ): ToolInvocation<OcrImageParams, ToolResult> {
    return new OcrImageInvocation(
      params,
      resolvePolicyToolSettings(this.configView, this.name),
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
