/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  generateImage as generateConfiguredImage,
  type GenerateImage,
} from '../services/image-generation-service.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { getErrorMessage } from '../utils/errors.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import type { ToolInvocation, ToolLocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';

// 【補足】このファイルの役割: LLM が呼び出す画像生成ツール（ImageGen）の実装。
// 設定済みの画像生成モデルにプロンプトを送り、返ってきた PNG をワークスペースの
// `.qwen/generated-images/<セッションID>/<UUID>.png` に保存し、成果物（artifact）として返す。
// - 登録: packages/core/src/config/config.ts で権限設定を確認したうえで遅延 import され、
//   new ImageGenTool(this) として登録される（無効なら登録されない）。
// - 実際の HTTP 通信は ../services/image-generation-service.ts の generateImage() が担う。
// - 外部 API を呼び課金も発生しうるため、既定の権限は常に 'ask'（ユーザー確認必須）。

// 【補足】画像サイズの総ピクセル数の下限・上限と、プロンプトの最大文字数。
// `10_000` の `_` は数値リテラルの桁区切り（Java の 10_000 と同じ）。
const MIN_TOTAL_PIXELS = 512 * 512;
const MAX_TOTAL_PIXELS = 2048 * 2048;
const MAX_PROMPT_CHARS = 10_000;

// 【補足】ツール引数。prompt は生成したい画像の説明、size は "幅*高さ" 形式の任意指定（例: "1536*864"）。
export interface ImageGenParams {
  prompt: string;
  size?: string;
}

// 【補足】1 回の画像生成呼び出しの実行単位。コンストラクタ時点で保存先パスを確定させ、
// toolLocations() で UI/権限確認にそのパスを示せるようにしている。
// generateImage はコンストラクタ注入された生成関数（テストではモックに差し替えられる）。
class ImageGenInvocation extends BaseToolInvocation<
  ImageGenParams,
  ToolResult
> {
  private readonly outputPath: string;

  // 【補足】`private readonly config: Config` のようにコンストラクタ引数に修飾子を付けると、
  // 同名のフィールド宣言と代入を自動で行う（TypeScript のパラメータプロパティ。Java には無い構文）。
  constructor(
    private readonly config: Config,
    private readonly generateImage: GenerateImage,
    params: ImageGenParams,
  ) {
    super(params);
    // 【補足】セッション ID をパスとして安全な文字列に正規化してからディレクトリ名に使う
    // （パストラバーサル対策）。ファイル名は衝突しないよう UUID にする。
    const sessionDir = Storage.sanitizePlanSessionId(config.getSessionId());
    this.outputPath = path.join(
      config.getTargetDir(),
      '.qwen',
      'generated-images',
      sessionDir,
      `${randomUUID()}.png`,
    );
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.outputPath }];
  }

  override getDescription(): string {
    const imageConfig = this.config.getImageGenerationConfig();
    const size = this.params.size ? ` at ${this.params.size}` : '';
    return `Generate an image with ${imageConfig?.model ?? 'the configured model'}${size}: ${this.params.prompt}`;
  }

  // 【補足】既定の権限判定は常に 'ask'。外部 API 呼び出し（コスト発生）とファイル書き込みを伴うため。
  override getDefaultPermission(): Promise<'ask'> {
    return Promise.resolve('ask');
  }

  // 【補足】実行本体。手順:
  //   1. 画像生成設定と API キー（環境変数名は設定の apiKeyEnv で指定）を確認。無ければ失敗結果を返す。
  //   2. 保存先ディレクトリがワークスペース内か検証 → mkdir → もう一度検証
  //      （mkdir の途中でシンボリックリンク差し替え等が起きても外へ書かないための再確認）。
  //   3. generateImage() で外部 API を呼ぶ（signal を渡して中断可能にする）。
  //   4. 書き込み直前にも再検証し、atomicWriteFile で権限 0600・シンボリックリンクを辿らずに保存。
  //   5. LLM 向け結果を組み立てる。モデルが画像入力に対応していれば画像本体も
  //      base64 の inlineData として返し、LLM が生成結果を見られるようにする。
  // 各段階で signal.throwIfAborted() を呼び、ユーザーのキャンセルに素早く反応する。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const imageConfig = this.config.getImageGenerationConfig();
    if (!imageConfig) {
      return failureResult(
        'Image generation is not configured with a valid endpoint.',
      );
    }
    const apiKey = process.env[imageConfig.apiKeyEnv]?.trim();
    if (!apiKey) {
      return failureResult(
        `Image generation requires the ${imageConfig.apiKeyEnv} environment variable.`,
      );
    }

    try {
      signal.throwIfAborted();
      const outputDir = path.dirname(this.outputPath);
      Storage.assertPathWithinDirectory(
        outputDir,
        this.config.getTargetDir(),
        'Generated image path must stay inside the workspace.',
      );
      await mkdir(outputDir, { recursive: true });
      Storage.assertPathWithinDirectory(
        outputDir,
        this.config.getTargetDir(),
        'Generated image path must stay inside the workspace.',
      );
      signal.throwIfAborted();
      const generated = await this.generateImage({
        baseUrl: imageConfig.baseUrl,
        apiKey,
        model: imageConfig.model,
        prompt: this.params.prompt,
        size: this.params.size,
        signal,
      });
      signal.throwIfAborted();
      Storage.assertPathWithinDirectory(
        outputDir,
        this.config.getTargetDir(),
        'Generated image path must stay inside the workspace.',
      );
      await atomicWriteFile(this.outputPath, generated.bytes, {
        mode: 0o600,
        noFollow: true,
      });

      // 【補足】成果物メタデータ用に、ワークスペースからの相対パスを OS に依存しない "/" 区切りで作る。
      const workspacePath = path
        .relative(this.config.getTargetDir(), this.outputPath)
        .split(path.sep)
        .join('/');
      const metadata: Record<string, string | number | boolean | null> = {
        model: imageConfig.model,
        ...(generated.requestId ? { requestId: generated.requestId } : {}),
        ...(this.params.size ? { size: this.params.size } : {}),
      };
      const llmContent: Part[] = [
        {
          text: `Generated image saved to ${this.outputPath}.`,
        },
      ];
      // 【補足】現在のモデルが画像入力を扱える場合だけ画像データを添付する（扱えないモデルに送るとエラーになるため）。
      if (this.config.getEffectiveInputModalities().image === true) {
        llmContent.push({
          inlineData: {
            mimeType: generated.mimeType,
            data: generated.bytes.toString('base64'),
          },
        });
      }

      return {
        llmContent,
        returnDisplay: `Generated image saved to **${this.outputPath}**.`,
        resultFilePaths: [this.outputPath],
        artifacts: [
          {
            title: 'Generated image',
            kind: 'image',
            storage: 'workspace',
            workspacePath,
            mimeType: generated.mimeType,
            sizeBytes: generated.bytes.length,
            metadata,
          },
        ],
      };
    } catch (error) {
      // 【補足】中断・パス検証違反・API エラーなどはすべて例外を投げずに失敗結果として LLM に返す。
      return failureResult(
        error instanceof Error ? error.message : getErrorMessage(error),
      );
    }
  }
}

// 【補足】画像生成ツールの宣言。名前・説明文・パラメータの JSON Schema を LLM に提示する。
// generateImage 引数はデフォルト値付きで、本番では ../services/image-generation-service.ts の
// generateImage が使われ、テストでは差し替え可能（依存性注入）。
export class ImageGenTool extends BaseDeclarativeTool<
  ImageGenParams,
  ToolResult
> {
  static readonly Name = ToolNames.IMAGE_GEN;

  constructor(
    private readonly config: Config,
    private readonly generateImage: GenerateImage = generateConfiguredImage,
  ) {
    super(
      ImageGenTool.Name,
      ToolDisplayNames.IMAGE_GEN,
      'Generates a PNG image with the configured image model and saves it as a workspace artifact. Use size in width*height form when the user requests a specific aspect ratio.',
      Kind.Execute,
      {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_PROMPT_CHARS,
            description: 'Detailed text description of the image to generate.',
          },
          size: {
            type: 'string',
            pattern: '^\\d+\\*\\d+$',
            description:
              'Optional output size in width*height form, for example 1536*864.',
          },
        },
        required: ['prompt'],
      },
      // 【補足】以下の位置引数は DeclarativeTool（./tools.ts）のコンストラクタ順に
      // isOutputMarkdown=true, canUpdateOutput=false, shouldDefer=false, alwaysLoad=false,
      // searchHint（ToolSearch のキーワード照合用の語）に対応する。
      true,
      false,
      false,
      false,
      'image generation picture poster illustration',
    );
  }

  // 【補足】引数検証。prompt はトリムして空・長すぎを拒否（副作用で params.prompt を書き換える）。
  // size は "幅*高さ" 形式で、総ピクセル数が 512*512 以上 2048*2048 以下であることを確認する。
  // 戻り値はエラーメッセージ（不正時）か null（正常時）。
  protected override validateToolParamValues(
    params: ImageGenParams,
  ): string | null {
    params.prompt = params.prompt.trim();
    if (!params.prompt) {
      return 'The image prompt must be non-empty.';
    }
    if (params.prompt.length > MAX_PROMPT_CHARS) {
      return `The image prompt must not exceed ${MAX_PROMPT_CHARS} characters.`;
    }
    if (!params.size) {
      return null;
    }

    const match = /^(\d+)\*(\d+)$/.exec(params.size);
    if (!match) {
      return 'Image size must use width*height form, for example 1536*864.';
    }
    const width = Number(match[1]);
    const height = Number(match[2]);
    const totalPixels = width * height;
    if (
      !Number.isSafeInteger(totalPixels) ||
      totalPixels < MIN_TOTAL_PIXELS ||
      totalPixels > MAX_TOTAL_PIXELS
    ) {
      return `Image size total pixels must be between 512*512 and 2048*2048.`;
    }
    return null;
  }

  protected createInvocation(
    params: ImageGenParams,
  ): ToolInvocation<ImageGenParams, ToolResult> {
    return new ImageGenInvocation(this.config, this.generateImage, params);
  }
}

// 【補足】失敗時の ToolResult を作る共通ヘルパー。LLM 向けと UI 向けに同じ文言を入れ、
// error.type に EXECUTION_FAILED を設定する。
function failureResult(message: string): ToolResult {
  return {
    llmContent: `Image generation failed: ${message}`,
    returnDisplay: `Image generation failed: ${message}`,
    error: {
      message,
      type: ToolErrorType.EXECUTION_FAILED,
    },
  };
}
