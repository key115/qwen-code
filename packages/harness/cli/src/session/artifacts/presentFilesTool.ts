/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SDKArtifactInfo } from '@qwen-code/core';

import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolErrorType,
  type ToolInvocation,
  type ToolResult,
} from '@qwen-code/core';
import {
  createPresentFilesToolUseResult,
  PRESENT_FILES_TOOL_NAME,
} from './artifactProtocol.js';

// 【補足】このファイルの役割: LLM が呼び出せる組み込みツール present_files を定義する。
// エージェントが作った成果物ファイルを「ユーザーへの納品物」として明示的に提示するためのツール。
// 生成箇所: packages/harness/cli/src/thread-manager/thread-session/threadSession.ts
// （artifactPresentation が有効なとき、SessionArtifactRuntime.present() を presenter として渡し、
// rootToolRegistry.ts の RootToolRegistry にホストツールとして追加する）。
// core のツール基盤の 2 段構成に従う:
//   - PresentFilesTool（BaseDeclarativeTool）: ツール名・説明・パラメータスキーマの宣言
//   - PresentFilesInvocation（BaseToolInvocation）: 1 回の呼び出しの実行

// 【補足】LLM から渡されるツール引数の型。
export interface PresentFilesParams {
  files: Array<{ file_path: string }>;
}

// 【補足】実際の提示処理を行う関数の型。パスを検証・登録し、提示できた成果物を返す。
// ツール側はこの関数に依存するだけで、レジストリの実装を知らない（依存性の注入）。
export type ArtifactPresenter = (
  paths: readonly string[],
) => Promise<readonly SDKArtifactInfo[]>;

// 【補足】LLM に提示するパラメータの JSON Schema。files は 1 件以上必須、各要素は
// file_path（空でない文字列）のみ。`as const` でリテラル型として固定し、値が変わらないことを保証する。
const REMOTE_PRESENT_FILES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['files'],
  properties: {
    files: {
      type: 'array',
      minItems: 1,
      description: 'Files to deliver to the user.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file_path'],
        properties: {
          file_path: {
            type: 'string',
            minLength: 1,
            description:
              'Exact path to a local file. Relative paths resolve from the session working directory.',
          },
        },
      },
    },
  },
} as const;

class PresentFilesInvocation extends BaseToolInvocation<
  PresentFilesParams,
  ToolResult
> {
  constructor(
    params: PresentFilesParams,
    private readonly present: ArtifactPresenter,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, toolName, displayName);
  }

  getDescription(): string {
    const count = this.params.files.length;
    return `Presenting ${count} file${count === 1 ? '' : 's'} to the user`;
  }

  // 【補足】ツールの実行本体。中断シグナル（AbortSignal）を提示処理の前後で確認し、
  // 成功時は LLM 向けテキスト（llmContent）・UI 表示（returnDisplay）・構造化結果
  // （toolUseResult。artifactRegistry.ts がイベントとして読み戻す）を返す。
  // 失敗時は例外を投げずにエラー付きの ToolResult を返し、isHardFailure=true の結果を付ける。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      signal.throwIfAborted();
      const artifacts = await this.present(
        this.params.files.map(({ file_path }) => file_path),
      );
      signal.throwIfAborted();
      const toolUseResult = createPresentFilesToolUseResult(artifacts);
      const paths = artifacts.map(({ display_path }) => display_path);
      return {
        llmContent: `Delivered ${artifacts.length} file${
          artifacts.length === 1 ? '' : 's'
        } to the user:\n${paths.join('\n')}`,
        returnDisplay: paths.join('\n'),
        toolUseResult,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'File delivery failed';
      return {
        llmContent: `Unable to deliver the requested files: ${message}`,
        returnDisplay: message,
        error: {
          message,
          type: ToolErrorType.EXECUTION_FAILED,
        },
        toolUseResult: createPresentFilesToolUseResult([], true),
      };
    }
  }
}

/**
 * Root-session file presentation tool.
 *
 * The presenter validates paths, updates the authoritative artifact snapshot,
 * and flushes that snapshot before this invocation returns its tool result.
 */
// ルートセッションでファイルを提示するツール。
// 提示処理ではパスを検証し、正式な成果物スナップショットを更新する。
// この呼び出しがツール結果を返す前にスナップショットを反映する。
export class PresentFilesTool extends BaseDeclarativeTool<
  PresentFilesParams,
  ToolResult
> {
  constructor(private readonly present: ArtifactPresenter) {
    super(
      PRESENT_FILES_TOOL_NAME,
      'Present Files',
      'Deliver final files that are outputs requested by the user. Use this after creating, generating, writing, exporting, packaging, or updating a file for the user, even when they do not explicitly ask to download, attach, send, or present it. Call it only after every requested file exists and is ready. Do not deliver incidental source-code edits, temporary or intermediate files, files mentioned only in explanatory text, or failed or incomplete outputs. Pass every requested file as an exact path; do not pass directories, filename ranges, or missing files.',
      Kind.Communicate,
      REMOTE_PRESENT_FILES_SCHEMA,
      false,
    );
  }

  // 【補足】ツール呼び出しごとに Invocation を生成するファクトリメソッド（基底クラスから呼ばれる）。
  protected createInvocation(
    params: PresentFilesParams,
    toolName?: string,
    displayName?: string,
  ): ToolInvocation<PresentFilesParams, ToolResult> {
    return new PresentFilesInvocation(
      params,
      this.present,
      toolName,
      displayName,
    );
  }
}
