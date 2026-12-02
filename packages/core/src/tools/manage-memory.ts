/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { refreshMemoryInstruction } from '../memory/refresh.js';
import { runManagedRememberByAgent } from '../memory/remember.js';
import type { ToolInvocation, ToolResult } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';

// 【補足】このファイルの役割: LLM 向けツール `manage_memory` の実装。ユーザーが「覚えて / 更新して /
// 忘れて」と明示したときだけ、長期メモリ（セッションをまたいで保持される事実。スコープは
// ユーザー / プロジェクト）を追加・更新・削除する。
// - remember: ../memory/remember.ts の runManagedRememberByAgent() に委譲（エージェントが適切な
//   メモリファイルとスコープを判断して書き込む）。
// - forget: Config.getMemoryManager().forget() で該当エントリを削除。
// どちらもファイルが変わったら ../memory/refresh.ts の refreshMemoryInstruction() でシステム指示
// （LLM に渡すメモリ内容）を再読み込みし、次のターンから反映させる。
// 構造化メモリモード（getMemoryRecallMode() === 'structured'）のときだけ動作する。
// 登録: packages/core/src/config/config.ts で new ManageMemoryTool(this) として遅延登録される。

// 【補足】action は 'remember' | 'forget' の文字列リテラルユニオン型。content は対象となる事実の文章。
interface ManageMemoryToolParams {
  action: 'remember' | 'forget';
  content: string;
}

// 【補足】LLM に提示するパラメータの JSON Schema。`as const` で全プロパティを readonly な
// リテラル型として固定する（例: type は string ではなく 'object' 型になる）。
const MANAGE_MEMORY_SCHEMA = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['remember', 'forget'],
      description: 'remember creates or updates; forget removes',
    },
    content: {
      type: 'string',
      description: 'durable fact to remember/update, or memory to forget',
    },
  },
  required: ['action', 'content'],
  additionalProperties: false,
} as const;

class ManageMemoryToolInvocation extends BaseToolInvocation<
  ManageMemoryToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ManageMemoryToolParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `${this.params.action === 'remember' ? 'Update' : 'Forget'} memory`;
  }

  // 【補足】実行本体。旧来のメモリ方式（legacy）では拒否（EXECUTION_DENIED）する。
  // remember はクリーンなコンテキスト（contextMode: 'clean'）で記憶用エージェントを走らせ、
  // 変更したファイル数とスコープ（例: ユーザー全体 / プロジェクト）を JSON で返す。
  // forget は削除したエントリ数とスコープを返す。signal は各処理に渡され、キャンセル時に中断される。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    if (this.config.getMemoryRecallMode() !== 'structured') {
      return denied(
        'manage_memory is unavailable while the legacy memory protocol is active.',
      );
    }

    const projectRoot = this.config.getProjectRoot();
    if (this.params.action === 'remember') {
      const result = await runManagedRememberByAgent({
        config: this.config,
        projectRoot,
        content: this.params.content,
        contextMode: 'clean',
        abortSignal: signal,
      });
      if (result.filesTouched.length > 0) {
        await refreshMemoryInstruction(this.config, {
          logContext: 'manage_memory remember',
        });
      }
      return response({
        action: this.params.action,
        updated: result.filesTouched.length,
        touchedScopes: result.touchedScopes,
      });
    }

    const result = await this.config
      .getMemoryManager()
      .forget(projectRoot, this.params.content, {
        config: this.config,
        abortSignal: signal,
      });
    if (result.removedEntries.length > 0) {
      await refreshMemoryInstruction(this.config, {
        logContext: 'manage_memory forget',
      });
    }
    return response({
      action: this.params.action,
      removed: result.removedEntries.length,
      touchedScopes: result.touchedScopes,
    });
  }
}

// 【補足】成功結果を JSON 文字列にして LLM 向け・UI 向けの両方に入れるヘルパー。
function response(value: Record<string, unknown>): ToolResult {
  const content = JSON.stringify(value);
  return { llmContent: content, returnDisplay: content };
}

// 【補足】利用不可（拒否）を表すエラー結果を作るヘルパー。
function denied(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type: ToolErrorType.EXECUTION_DENIED },
  };
}

// 【補足】manage_memory ツールの宣言。説明文で「ユーザーが求めたときだけ使い、別作業中に知った情報を
// 勝手に保存しない」と LLM に指示している。Kind.Edit なので権限上は編集系ツールとして扱われる。
// validateToolParamValues() で空 content を拒否し、createInvocation() でトリム済みの content を渡す
// （`{ ...params, content: ... }` はスプレッドで複製しつつ一部だけ上書きする書き方）。
export class ManageMemoryTool extends BaseDeclarativeTool<
  ManageMemoryToolParams,
  ToolResult
> {
  constructor(private readonly config: Config) {
    super(
      ToolNames.MANAGE_MEMORY,
      ToolDisplayNames.MANAGE_MEMORY,
      'Use only when the user asks to remember, update, or forget something. Never save information merely learned while doing another task. remember creates or updates; forget removes.',
      Kind.Edit,
      MANAGE_MEMORY_SCHEMA,
      true,
      false,
    );
  }

  protected override validateToolParamValues(
    params: ManageMemoryToolParams,
  ): string | null {
    if (!params.content?.trim()) return 'content must not be empty.';
    return null;
  }

  protected createInvocation(
    params: ManageMemoryToolParams,
  ): ToolInvocation<ManageMemoryToolParams, ToolResult> {
    return new ManageMemoryToolInvocation(this.config, {
      ...params,
      content: params.content.trim(),
    });
  }
}
