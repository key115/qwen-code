/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `omni_caption_image` ツールの実装。画像を OpenAI 互換の omni（VL: 視覚言語）
// モデルに送り、プロンプトに従った説明文（キャプション）を生成してテキストファイルに出力する。
// 視覚情報をテキスト化してコンテキストに入れるための「非可逆な劣化」ツールで、必ず開示テキストを伴う。
// 構成は caption-audio.ts とほぼ同じだが、分割処理は無く単発リクエストのみ。アニメーション画像は拒否する。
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

export const OMNI_CAPTION_IMAGE_TOOL_NAME = ToolNames.OMNI_CAPTION_IMAGE;

/**
 * Backend defaults: the same DashScope OpenAI-compatible omni endpoint
 * the ASR tool uses (omni models accept image inputs), overridable per
 * call via tool arguments and per deployment via
 * `policyTools.omni_caption_image.settings` (same merge semantics as
 * omni_transcribe_audio).
 *
 * 日本語
 * バックエンドの既定値: ASR ツールと同じ DashScope の OpenAI 互換 omni エンドポイント（omni モデルは画像入力を
 * 受け付ける）。呼び出しごとにツール引数で、デプロイごとに `policyTools.omni_caption_image.settings` で
 * 上書きできる（マージの意味論は omni_transcribe_audio と同じ）。
 * 【補足】既定 prompt は中国語で「この画像の内容を詳しく説明してください」。
 */
export const CAPTION_IMAGE_DEFAULTS = {
  model: 'qwen3.5-omni-plus',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  apiKeyEnv: 'DASHSCOPE_API_KEY',
  maxInputBytes: 10 * 1024 * 1024,
  prompt: '请详细描述这张图片的内容。',
} as const;

// 【補足】ツール引数の型。共通の inputPath/outputDir に任意の調整項目を追加したもの。
export interface CaptionImageParams extends MediaPolicyIoParams {
  /** Instruction the caption is written to (e.g. what to focus on). （キャプションを書く際の指示（例: 何に注目するか）。） */
  prompt?: string;
  /** Captioning model id. （キャプション生成に使うモデル ID。） */
  model?: string;
  /** OpenAI-compatible endpoint base URL. （OpenAI 互換エンドポイントのベース URL。） */
  baseUrl?: string;
  /** Name of the environment variable holding the API key. （API キーを保持する環境変数の名前。） */
  apiKeyEnv?: string;
  /** Maximum input image size in bytes. （入力画像の最大サイズ（バイト）。） */
  maxInputBytes?: number;
}

// 【補足】調整可能パラメータの JSON Schema。ツール引数スキーマと settingsSchema の両方で使う。
const TUNABLE_SCHEMA_PROPERTIES = {
  prompt: {
    type: 'string',
    description:
      'Understanding instruction the caption is written to (what to describe, what to focus on). Default: a general detailed description of the image.',
  },
  model: {
    type: 'string',
    description: "Captioning model id. Default 'qwen3.5-omni-plus'.",
  },
  baseUrl: {
    type: 'string',
    description:
      'OpenAI-compatible endpoint base URL the caption request is sent to. Defaults to the DashScope compatible-mode endpoint.',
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

// 【補足】メディアポリシー記述子: 入力は画像、出力は caption 役割のテキストファイルと開示テキスト（どちらも必須）。
const DESCRIPTOR: MediaPolicyToolDescriptor = {
  kind: 'media_policy',
  version: '1',
  inputMediaTypes: ['image'],
  outputs: [
    {
      // Same text-product protocol as the transcript tool: a strict
      // UTF-8 text/plain file artifact, delivered as a text Part, labeled
      // `metadata.omniRole: 'caption'` (memory role enum预留, M §5.5).
      //
      // 日本語
      // 文字起こしツールと同じテキスト成果物プロトコル: 厳密な UTF-8 の text/plain ファイル成果物で、
      // テキスト Part として配信され、`metadata.omniRole: 'caption'` のラベルが付く（メモリ側の役割列挙で予約済み、M §5.5）。
      kind: 'file',
      role: 'caption',
      mimeTypes: ['text/plain'],
      required: true,
      // A caption is a lossy rendering of the visual content by
      // definition: fine detail, exact text and spatial relationships may
      // be dropped or misdescribed.
      //
      // 日本語
      // キャプションは定義上、視覚内容の非可逆な表現である: 細部、正確な文字、空間的な位置関係は
      // 失われたり誤って説明されたりしうる。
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

// 【補足】1 回のツール呼び出し。OmniCaptionImageTool.createInvocation() で生成され、スケジューラーが execute() を呼ぶ。
class CaptionImageInvocation extends BaseMediaPolicyToolInvocation<CaptionImageParams> {
  constructor(
    params: CaptionImageParams,
    private readonly settingsDefaults: Record<string, unknown>,
    private readonly timeoutMs: number,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Caption ${path.basename(this.params.inputPath)} with a VL model`;
  }

  // 【補足】処理の流れ: ①パラメータ解決（引数 → settings → 既定値）②入出力・サイズ・API キー確認
  // ③形式判定とアニメーション拒否 ④画像を base64 data URI にして omni モデルへ送信
  // ⑤`<stem>-caption.txt` に保存し、開示テキスト付きの成功結果を返す。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const settings = this.settingsDefaults;
    const model =
      this.params.model ??
      readString(settings, 'model') ??
      CAPTION_IMAGE_DEFAULTS.model;
    const baseUrl =
      this.params.baseUrl ??
      readString(settings, 'baseUrl') ??
      CAPTION_IMAGE_DEFAULTS.baseUrl;
    const apiKeyEnv =
      this.params.apiKeyEnv ??
      readString(settings, 'apiKeyEnv') ??
      CAPTION_IMAGE_DEFAULTS.apiKeyEnv;
    const maxInputBytes =
      this.params.maxInputBytes ??
      readNumber(settings, 'maxInputBytes') ??
      CAPTION_IMAGE_DEFAULTS.maxInputBytes;
    const prompt =
      this.params.prompt ??
      readString(settings, 'prompt') ??
      CAPTION_IMAGE_DEFAULTS.prompt;

    try {
      const { inputSizeBytes } = await assertMediaPolicyIo(this.params);
      if (inputSizeBytes > maxInputBytes) {
        return mediaPolicyToolError(
          `input image is ${inputSizeBytes} bytes, over the ${maxInputBytes}-byte caption limit`,
        );
      }

      const apiKey = process.env[apiKeyEnv];
      if (!apiKey) {
        return mediaPolicyToolError(
          `environment variable ${apiKeyEnv} is not set; image captioning is unavailable`,
        );
      }

      // Content recognition: confirms the input really is an image and
      // feeds the disclosure (dimensions) and the request's data-URI MIME.
      //
      // 日本語
      // 内容に基づく認識: 入力が本当に画像であることを確認し、開示テキスト（寸法）とリクエストの
      // data URI に使う MIME タイプの情報源にもなる。
      const recognized = await recognizeMediaFile(this.params.inputPath, {
        expectedModality: 'image',
        signal,
      });
      if ((recognized.metadata.frameCount ?? 1) > 1) {
        // Same stance as the image derivative tools: a multi-frame input
        // would be captioned from its first frame only, silently dropping
        // the rest of the animation.
        //
        // 日本語
        // 画像派生ツールと同じ方針: 複数フレームの入力は最初のフレームだけから説明され、残りの
        // アニメーションが黙って捨てられてしまうため拒否する。
        return mediaPolicyToolError(
          `animated image (${recognized.metadata.frameCount} frames) is not supported by ${OMNI_CAPTION_IMAGE_TOOL_NAME}`,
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
        tool: 'omni_caption_image',
      });
      if (!response.ok) {
        return mediaPolicyToolError(
          `caption request failed: ${response.error}`,
        );
      }
      const caption = response.text;
      if (!caption) {
        return mediaPolicyToolError('caption request returned empty text');
      }

      const outputFileName = policyOutputFileName({
        inputPath: this.params.inputPath,
        operation: 'caption',
        extension: '.txt',
      });
      const outputPath = path.join(this.params.outputDir, outputFileName);
      const encoded = Buffer.from(caption, 'utf-8');
      await fs.writeFile(outputPath, encoded);

      // 【補足】開示テキスト（中国語）の例: 「原 1920×1080/2.3MB 图片 → 语义描述 256 字（qwen3.5-omni-plus），
      // 视觉细节有损、描述可能有误」（元画像 → 意味的説明 256 文字、視覚的細部は失われ説明に誤りがありうる）。
      const m = recognized.metadata;
      const original =
        m.width !== undefined && m.height !== undefined
          ? `${m.width}×${m.height}/${formatBytesShort(inputSizeBytes)}`
          : formatBytesShort(inputSizeBytes);
      const disclosure = `原 ${original} 图片 → 语义描述 ${[...caption].length} 字（${model}），视觉细节有损、描述可能有误`;

      return mediaPolicyToolSuccess({
        outputDir: this.params.outputDir,
        outputFileName,
        artifactKind: 'file',
        title: 'Image caption',
        mimeType: 'text/plain',
        sizeBytes: encoded.length,
        disclosure,
        role: 'caption',
      });
    } catch (error) {
      // 【補足】ユーザー中断ではない TimeoutError（AbortSignal.timeout 由来）だけを専用メッセージにする。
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
}

/**
 * `omni_caption_image` — VL image captioning (design doc §3.1): an
 * OpenAI-compatible omni model describes the image under the caller's
 * prompt, turning visual content into text that enters the context.
 * Produces a caption-protocol file artifact (`metadata.omniRole:
 * 'caption'`) plus the mandatory disclosure. Fixed-policy-only unless
 * modelAccess opens it up.
 *
 * 日本語
 * `omni_caption_image` — VL による画像キャプション生成（設計文書 §3.1）: OpenAI 互換の omni モデルが、
 * 呼び出し元のプロンプトに従って画像を説明し、視覚内容をコンテキストに入るテキストに変える。
 * caption プロトコルのファイル成果物（`metadata.omniRole: 'caption'`）と必須の開示テキストを生成する。
 * modelAccess で公開されない限り、固定ポリシー専用である。
 */
export class OmniCaptionImageTool extends BaseMediaPolicyTool<CaptionImageParams> {
  constructor(config: MediaPolicyToolConfigView = {}) {
    super(
      OMNI_CAPTION_IMAGE_TOOL_NAME,
      'CaptionImage',
      "Generates a semantic text description (caption) of an image with a VL model under the caller's prompt, turning visual content into context text, with a disclosure of the loss.",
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

  // 【補足】呼び出しごとに設定とタイムアウトを解決して Invocation を作る。
  protected createInvocation(
    params: CaptionImageParams,
  ): ToolInvocation<CaptionImageParams, ToolResult> {
    return new CaptionImageInvocation(
      params,
      resolvePolicyToolSettings(this.configView, this.name),
      resolvePolicyToolTimeoutMs(this.configView, this.name),
    );
  }
}
