/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { FileOperation } from '../telemetry/metrics.js';
import { FileOperationEvent } from '../telemetry/types.js';
import { getSpecificMimeType } from '../utils/fileUtils.js';
import {
  ImageViewError,
  renderNormalizedImageCrop,
} from '../utils/image-view.js';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import { getFileReadDefaultPermission } from './file-read-permission.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import type { ToolInvocation, ToolLocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';

// 【補足】このファイルの役割: zoom_image ツール（画像の一部を切り出して拡大表示する読み取り専用ツール）の実装。
// LLM が画像内の小さな文字・数値・図の細部を確認したいときに呼ぶ。座標は表示画像に対して 0〜1000 に
// 正規化した整数で指定し、常に元のフル解像度画像を基準とする。
// 実際の切り出し・リサイズ処理は packages/core/src/utils/image-view.ts の renderNormalizedImageCrop() が行う。
// 登録箇所: packages/core/src/config/config.ts の registerLazy(ToolNames.ZOOM_IMAGE, ...)（遅延 import）。
// ツール実装の基本構造: BaseDeclarativeTool（ツール定義・パラメータ検証）が createInvocation() で
// BaseToolInvocation（1 回の呼び出し。権限判定・実行）を生成する、という 2 段構成。

// 【補足】ツールのパラメータ。(x1,y1) が左上、(x2,y2) が右下（いずれも 0〜1000 の正規化座標）。
export interface ZoomImageParams {
  file_path: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

// 【補足】失敗時の ToolResult を作る。llmContent（モデルに返す内容）と returnDisplay（UI 表示）に同じメッセージを入れ、
// error にエラー種別を付ける。
function failureResult(message: string, type: ToolErrorType): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type },
  };
}

// 【補足】1 回分のツール呼び出しを表すクラス。
// constructor の `private readonly config: Config` はパラメータプロパティ（parameter property）で、
// 引数宣言と同時にフィールドを定義・代入する TypeScript 独自の構文（Java ならフィールド宣言＋代入が必要）。
class ZoomImageInvocation extends BaseToolInvocation<
  ZoomImageParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ZoomImageParams,
  ) {
    super(params);
  }

  // 【補足】UI の確認ダイアログ等に表示する短い説明（相対パスと座標）。
  override getDescription(): string {
    const relativePath = makeRelative(
      this.params.file_path,
      this.config.getTargetDir(),
    );
    return `${shortenPath(relativePath)} (${this.params.x1},${this.params.y1})-(${this.params.x2},${this.params.y2})`;
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.params.file_path }];
  }

  // 【補足】既定の権限判定は通常のファイル読み取りと同じルール（packages/core/src/tools/file-read-permission.ts）に従う。
  override getDefaultPermission(): Promise<PermissionDecision> {
    return Promise.resolve(
      getFileReadDefaultPermission(this.config, this.params.file_path),
    );
  }

  // 【補足】実行本体。処理の流れ:
  // 1. 中断済みなら即座に例外（throwIfAborted）。
  // 2. 現在のモデルが画像入力に対応していなければ失敗を返す（拡大画像を渡しても読めないため）。
  // 3. renderNormalizedImageCrop で切り出し・拡大した画像を得る。失敗時は ImageViewError のコードを
  //    ToolErrorType に対応付けて失敗結果を返す。
  // 4. 説明テキストと画像（base64 の inlineData）を Part 配列として LLM に返し、テレメトリにファイル読み取りを記録する。
  override async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    if (this.config.getEffectiveInputModalities().image !== true) {
      return failureResult(
        'zoom_image requires a model that accepts image inputs, but the current model does not. Switch to an image-capable model to zoom images.',
        ToolErrorType.READ_CONTENT_FAILURE,
      );
    }
    // 【補足】Awaited<ReturnType<typeof fn>> は「fn の戻り値 Promise が解決した後の型」を取り出す型演算。
    let view: Awaited<ReturnType<typeof renderNormalizedImageCrop>>;
    try {
      view = await renderNormalizedImageCrop(
        this.params.file_path,
        this.params,
        signal,
      );
    } catch (error) {
      // 【補足】中断による失敗はツールエラーではなく中断として上位に伝える。
      signal.throwIfAborted();
      const message =
        error instanceof Error ? error.message : 'Failed to decode image.';
      let errorType = ToolErrorType.READ_CONTENT_FAILURE;
      if (error instanceof ImageViewError) {
        if (error.code === 'file_not_found') {
          errorType = ToolErrorType.FILE_NOT_FOUND;
        } else if (error.code === 'target_is_directory') {
          errorType = ToolErrorType.TARGET_IS_DIRECTORY;
        } else if (error.code === 'target_not_regular_file') {
          errorType = ToolErrorType.TARGET_NOT_REGULAR_FILE;
        } else if (
          error.code === 'source_too_large' ||
          error.code === 'output_too_large'
        ) {
          errorType = ToolErrorType.FILE_TOO_LARGE;
        }
      }
      return failureResult(message, errorType);
    }

    const text =
      `Zoomed normalized region (${this.params.x1},${this.params.y1})-` +
      `(${this.params.x2},${this.params.y2}) from ${this.params.file_path}. ` +
      `Oriented source: ${view.sourceWidth}x${view.sourceHeight}; source crop: ` +
      `${view.selectedWidth}x${view.selectedHeight}; returned view: ` +
      `${view.outputWidth}x${view.outputHeight}.`;
    // 【補足】Gemini 形式の Part 配列。テキスト Part と画像 Part（inlineData）を並べてモデルに渡す。
    const llmContent: Part[] = [
      { text },
      {
        inlineData: {
          mimeType: view.mimeType,
          data: view.bytes.toString('base64'),
        },
      },
    ];

    logFileOperation(
      this.config,
      new FileOperationEvent(
        ZoomImageTool.Name,
        FileOperation.READ,
        undefined,
        getSpecificMimeType(this.params.file_path),
        path.extname(this.params.file_path),
      ),
    );

    return {
      llmContent,
      returnDisplay: `Zoomed image: ${shortenPath(
        makeRelative(this.params.file_path, this.config.getTargetDir()),
      )}`,
    };
  }
}

// 【補足】ツール定義クラス。名前・説明・JSON スキーマ（モデルに提示する関数宣言）を持ち、
// パラメータ検証の後に ZoomImageInvocation を生成する。
export class ZoomImageTool extends BaseDeclarativeTool<
  ZoomImageParams,
  ToolResult
> {
  static readonly Name = ToolNames.ZOOM_IMAGE;

  constructor(private readonly config: Config) {
    super(
      ZoomImageTool.Name,
      ToolDisplayNames.ZOOM_IMAGE,
      'Crops a region from a full-resolution static image and returns a magnified view. Coordinates are integers normalized from 0 to 1000 against the displayed image, with (0,0) at top-left and (1000,1000) at bottom-right. Use this when text, numbers, lines, or other details are too small to inspect confidently. You may call it repeatedly; coordinates always refer to the original full-resolution image, never to a previously returned view.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          file_path: {
            type: 'string',
            description: 'Absolute path to a static PNG, JPEG, or WebP image.',
          },
          x1: {
            type: 'integer',
            minimum: 0,
            maximum: 1000,
            description: 'Left edge in normalized image coordinates.',
          },
          y1: {
            type: 'integer',
            minimum: 0,
            maximum: 1000,
            description: 'Top edge in normalized image coordinates.',
          },
          x2: {
            type: 'integer',
            minimum: 0,
            maximum: 1000,
            description: 'Right edge in normalized image coordinates.',
          },
          y2: {
            type: 'integer',
            minimum: 0,
            maximum: 1000,
            description: 'Bottom edge in normalized image coordinates.',
          },
        },
        required: ['file_path', 'x1', 'y1', 'x2', 'y2'],
      },
      // 【補足】以下の位置引数は DeclarativeTool のコンストラクター（packages/core/src/tools/tools.ts）に対応:
      // isOutputMarkdown=true, canUpdateOutput=false, shouldDefer=true（初期の関数宣言リストから外し、
      // ToolSearch 経由で必要時に発見させる）, alwaysLoad=false, searchHint（ToolSearch 用キーワード）。
      true,
      false,
      true,
      false,
      'zoom crop magnify image picture screenshot chart diagram small text detail',
    );
  }

  // 【補足】実行前のパラメータ検証。エラーメッセージ文字列を返すと呼び出しは拒否され、null なら合格。
  // 絶対パス必須・座標の大小関係・.qwenignore による除外を確認する。
  // 【補足】params.file_path をここで書き換えて（trim と unescapePath）正規化している点に注意（副作用あり）。
  protected override validateToolParamValues(
    params: ZoomImageParams,
  ): string | null {
    params.file_path = unescapePath(params.file_path.trim());
    if (!params.file_path) {
      return "The 'file_path' parameter must be non-empty.";
    }
    if (!path.isAbsolute(params.file_path)) {
      return `File path must be absolute, but was relative: ${params.file_path}.`;
    }
    if (params.x1 >= params.x2) {
      return 'x1 must be less than x2.';
    }
    if (params.y1 >= params.y2) {
      return 'y1 must be less than y2.';
    }
    const fileService = this.config.getFileService();
    if (fileService.shouldQwenIgnoreFile(params.file_path)) {
      return `File path '${params.file_path}' is ignored by ${fileService.getQwenIgnoreFileDisplayForPath(params.file_path)} pattern(s).`;
    }
    return null;
  }

  protected override createInvocation(
    params: ZoomImageParams,
  ): ToolInvocation<ZoomImageParams, ToolResult> {
    return new ZoomImageInvocation(this.config, params);
  }
}
