/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import { isInForkExecution } from './agent/fork-subagent.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  MAX_TERMINAL_IMAGE_BYTES,
  type TerminalImageDisplay,
  type ToolInvocation,
  type ToolLocation,
  type ToolResult,
} from './tools.js';

// 【補足】このファイルの役割: `display_image` ツールの実装。ワークスペース内の PNG 画像を
// ユーザーの対話型ターミナルに「表示するだけ」のツールで、画像の中身はモデルに返さない
// （中身を見たいときは read_file を使うようモデルに案内する）。
// - 登録: packages/core/src/config/config.ts のツール登録処理で、対話モードかつ SDK モードでない・
//   スクリーンリーダー無効・サブエージェント用でない場合のみ遅延登録（registerLazy）される。
// - フォーク: packages/core/src/tools/agent/fork-subagent.ts の registerForkDisplayImageForCache() が
//   プロンプトキャッシュ一致のため宣言だけフォークにも登録するが、実行は本ファイルの execute() で拒否する。
// - 表示: 戻り値の returnDisplay（type: 'terminal_image'）を CLI 側
//   packages/cli/src/ui/components/TerminalImage.tsx などが受け取って描画する。

// 【補足】PNG ファイル先頭 8 バイトの固定シグネチャ（マジックナンバー）を 16 進文字列にしたもの。
const PNG_SIGNATURE = '89504e470d0a1a0a';

// 【補足】モデルから渡されるツール引数。JSON スキーマ（コンストラクタ内）と対応している。
export interface DisplayImageToolParams {
  file_path: string;
}

// 【補足】エラー用の ToolResult を組み立てるヘルパー。llmContent はモデルに返す文、
// returnDisplay はユーザー向け表示、error は呼び出し側（ツールスケジューラ）が失敗と判定するための情報。
function errorResult(message: string, type: ToolErrorType): ToolResult {
  return {
    llmContent: message,
    returnDisplay: `Error: ${message}`,
    error: { message, type },
  };
}

// 【補足】1 回のツール呼び出し（検証済み引数を持つ実行単位）。DisplayImageTool.createInvocation() で生成される。
// コンストラクタ引数の `private readonly config` は TypeScript のパラメータプロパティで、
// 宣言とフィールド代入を同時に行う（Java でいう final フィールド + コンストラクタ代入の省略形）。
class DisplayImageInvocation extends BaseToolInvocation<
  DisplayImageToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: DisplayImageToolParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return shortenPath(
      makeRelative(this.params.file_path, this.config.getTargetDir()),
    );
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.params.file_path }];
  }

  // 【補足】実行の流れ:
  //   1. 中断シグナル（AbortSignal）確認とフォーク内実行の拒否
  //   2. fs.stat で存在・種別（ディレクトリ/通常ファイル）・サイズ上限を確認
  //   3. 先頭 24 バイトを読んで PNG かつ切り詰められていないことを確認
  //   4. ターミナルが画像描画に対応しているか確認
  //   5. returnDisplay に terminal_image を載せて返す（実際の描画は CLI 側）
  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    // The fork registry keeps this tool's declaration for prompt-cache parity,
    // so the execution ban cannot live in declaration stripping alone. Enforce
    // it here so the invariant holds no matter how the allowlist is wired.
    //
    // 日本語
    // フォーク側のツールレジストリはプロンプトキャッシュの一致（parity）のためにこのツールの宣言を
    // 残しているので、宣言の除去だけでは実行禁止を保証できない。許可リストの配線がどうであっても
    // 不変条件が守られるよう、ここで強制する。
    // 【補足】isInForkExecution() は AsyncLocalStorage でフォーク実行中かを判定する
    // （packages/core/src/tools/agent/fork-subagent.ts）。
    if (isInForkExecution()) {
      return errorResult(
        'display_image can only be executed by the main agent.',
        ToolErrorType.EXECUTION_DENIED,
      );
    }
    const filePath = path.resolve(this.params.file_path);

    // 【補足】`Awaited<ReturnType<typeof fs.stat>>` は「fs.stat が返す Promise の中身の型」を
    // 型レベルで取り出す書き方（Stats 型を直接 import せずに済む）。ENOENT（存在しない）とそれ以外で
    // エラー種別を分け、モデルが原因を判別できるようにしている。
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      const message =
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? `Image file not found: ${filePath}`
          : `Unable to access image file "${filePath}": ${
              error instanceof Error ? error.message : String(error)
            }`;
      return errorResult(
        message,
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? ToolErrorType.FILE_NOT_FOUND
          : ToolErrorType.READ_CONTENT_FAILURE,
      );
    }

    if (stat.isDirectory()) {
      return errorResult(
        `Image path is a directory: ${filePath}`,
        ToolErrorType.TARGET_IS_DIRECTORY,
      );
    }
    if (!stat.isFile()) {
      return errorResult(
        `Image path is not a regular file: ${filePath}`,
        ToolErrorType.TARGET_NOT_REGULAR_FILE,
      );
    }
    if (stat.size > MAX_TERMINAL_IMAGE_BYTES) {
      return errorResult(
        `Image exceeds the ${MAX_TERMINAL_IMAGE_BYTES} byte display limit: ${filePath}`,
        ToolErrorType.FILE_TOO_LARGE,
      );
    }

    signal.throwIfAborted();
    let fileHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      fileHandle = await fs.open(filePath, 'r');
      // Read the full 24-byte PNG header (signature + IHDR width/height) so a
      // truncated file is rejected here, before the renderer support check
      // reports success. A valid PNG is always at least 24 bytes.
      //
      // 日本語
      // PNG ヘッダー 24 バイト全体（シグネチャ + IHDR チャンクの幅/高さ）を読み、切り詰められた
      // ファイルをレンダラー対応チェックが成功を報告する前にここで弾く。正しい PNG は必ず 24 バイト以上ある。
      // 【補足】fileHandle は finally で必ず close する（`?.` は undefined なら何もしないオプショナルチェーン）。
      const header = Buffer.alloc(24);
      const { bytesRead } = await fileHandle.read(header, 0, header.length, 0);
      if (
        bytesRead !== header.length ||
        header.subarray(0, 8).toString('hex') !== PNG_SIGNATURE
      ) {
        return errorResult(
          `Only PNG images are supported by display_image: ${filePath}`,
          ToolErrorType.INVALID_TOOL_PARAMS,
        );
      }
    } catch (error) {
      return errorResult(
        `Unable to read image file "${filePath}": ${
          error instanceof Error ? error.message : String(error)
        }`,
        ToolErrorType.READ_CONTENT_FAILURE,
      );
    } finally {
      await fileHandle?.close();
    }

    // 【補足】ターミナルが画像プロトコル（Kitty/iTerm2 等）に対応しているかを Config 経由で問い合わせる
    // （packages/core/src/config/config.ts の getTerminalImageRenderSupport()）。非対応なら理由付きで失敗。
    const renderSupport = await this.config.getTerminalImageRenderSupport();
    if (!renderSupport.available) {
      return errorResult(
        `The image was not displayed: ${renderSupport.reason}`,
        ToolErrorType.EXECUTION_FAILED,
      );
    }

    const display: TerminalImageDisplay = {
      type: 'terminal_image',
      filePath,
      mimeType: 'image/png',
    };
    return {
      llmContent:
        `The terminal renderer accepted "${path.basename(filePath)}" for display. ` +
        'This display-only tool does not provide the image contents to you; use read_file if you need to inspect the image.',
      returnDisplay: display,
      resultFilePaths: [filePath],
    };
  }
}

// 【補足】ツール定義本体（名前・説明・引数 JSON スキーマ・種別 Kind.Read）。モデルにはここの説明文と
// スキーマが Function Calling 用の宣言として渡る。super() 最後の false は出力を Markdown として
// 扱わない指定（DeclarativeTool の isOutputMarkdown 引数）。
export class DisplayImageTool extends BaseDeclarativeTool<
  DisplayImageToolParams,
  ToolResult
> {
  static readonly Name = ToolNames.DISPLAY_IMAGE;

  constructor(private readonly config: Config) {
    super(
      DisplayImageTool.Name,
      ToolDisplayNames.DISPLAY_IMAGE,
      'Displays an existing workspace PNG in the user’s interactive terminal. Only the main agent can execute this tool. This is only a user-visible preview: it does not return image contents to you. Use read_file when you need to inspect or understand the image. The file_path must be absolute.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          file_path: {
            type: 'string',
            description: 'Absolute path to a PNG inside the current workspace.',
          },
        },
        required: ['file_path'],
        additionalProperties: false,
      },
      false,
    );
  }

  protected override validateToolParamValues(
    params: DisplayImageToolParams,
  ): string | null {
    // 【補足】引数検証。エラー文字列を返すと実行されずモデルにエラーが返り、null なら検証成功。
    // パスはエスケープ解除して正規化（params を書き換える副作用あり）し、絶対パスであること・
    // ワークスペース内であること（ワークスペース外のファイル閲覧を防ぐセキュリティ境界）を確認する。
    params.file_path = unescapePath(params.file_path.trim());
    if (!params.file_path) {
      return 'Missing or empty "file_path".';
    }
    if (!path.isAbsolute(params.file_path)) {
      return `File path must be absolute: ${params.file_path}`;
    }
    if (
      !this.config.getWorkspaceContext().isPathWithinWorkspace(params.file_path)
    ) {
      return `Image path is outside the current workspace: ${params.file_path}`;
    }
    return null;
  }

  protected createInvocation(
    params: DisplayImageToolParams,
  ): ToolInvocation<DisplayImageToolParams, ToolResult> {
    return new DisplayImageInvocation(this.config, params);
  }
}
