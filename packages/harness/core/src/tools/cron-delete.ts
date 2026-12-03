/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CronDelete tool — cancels a scheduled cron job by ID.
 * （CronDelete ツール — スケジュール済みの cron ジョブを ID 指定で取り消す）
 */

// 【補足】このファイルの役割: モデルが CronCreate（tools/cron-create.ts）で登録した定期/単発ジョブを
// 削除するツール。実際の管理は config.getCronManager() が返す CronManager（cron/cronManager.ts）が担い、
// このツールは「存在確認 → 削除 → 結果表示」を行うだけの薄いラッパー。

import { DEFAULT_DEFERRED_HINTS } from '../codemode/types.js';
import { CRON_DELETE_TOOL_NAME, CRON_DELETE_DISPLAY_NAME } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
  type CronDeleteResultDisplay,
} from './tools.js';
import type { Config } from '../config/config.js';

// ---------------------------------------------------------------------------
// Parameters
// （ツールの引数定義: 削除するジョブの ID）
// ---------------------------------------------------------------------------

export interface CronDeleteToolParams {
  id: string;
}

// 【補足】中身が空の拡張インターフェース。結果型に独自の名前を付けるためだけのもので、lint の警告を抑止している。
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CronDeleteToolResult extends ToolResult {}

// ---------------------------------------------------------------------------
// Invocation
// （ツール 1 回分の実行処理）
// ---------------------------------------------------------------------------

class CronDeleteToolInvocation extends BaseToolInvocation<
  CronDeleteToolParams,
  CronDeleteToolResult
> {
  constructor(
    private readonly config: Config,
    params: CronDeleteToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  override getDescription(): string {
    return `Cancelling cron job: ${this.params.id}`;
  }

  async execute(_signal: AbortSignal): Promise<CronDeleteToolResult> {
    const { id } = this.params;
    // Through this session's cron manager, so a session-only task of another session
    // in the same process is neither listed nor deletable from here.
    // このセッションの cron マネージャーを経由するので、同一プロセス内の別セッションが持つ
    // セッション限定タスクは、ここからは一覧にも出ず削除もできない。
    const cronManager = this.config.getCronManager();

    // Validate task exists
    // タスクが存在するか確認する（存在しなければモデルへエラーを返す）
    const tasks = await cronManager.listTasks();
    const task = tasks.find((t) => t.id === id);
    if (!task) {
      return {
        llmContent: `Error: No scheduled job with id '${id}'.`,
        returnDisplay: `No scheduled job with id '${id}'.`,
        error: {
          message: `No scheduled job with id '${id}'.`,
        },
      };
    }

    // Delete the task
    // タスクを削除する
    await cronManager.removeTasks([id]);

    const resultMessage = `Cancelled job ${id}.`;
    return {
      llmContent: resultMessage,
      returnDisplay: {
        cronResultType: 'delete',
        id,
      } satisfies CronDeleteResultDisplay,
      data: { id },
    };
  }
}

// ---------------------------------------------------------------------------
// Tool class
// （ツール本体のクラス）
// ---------------------------------------------------------------------------

export class CronDeleteTool extends BaseDeclarativeTool<
  CronDeleteToolParams,
  CronDeleteToolResult
> {
  // 【補足】DEFAULT_DEFERRED_HINTS: 遅延ロード（deferred）ツールとして扱う指定。【推測】最初はスキーマを
  // モデルに送らず、必要時に読み込ませることでプロンプトを小さく保つ。
  override get exposureHints() {
    return DEFAULT_DEFERRED_HINTS;
  }
  static readonly Name = CRON_DELETE_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      CronDeleteTool.Name,
      CRON_DELETE_DISPLAY_NAME,
      'Cancel a scheduled cron job by its ID. The job will no longer fire.',
      Kind.Execute,
      {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Job ID returned by CronCreate.',
          },
        },
        required: ['id'],
      },
      false, // isOutputMarkdown （出力を Markdown として描画しない）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
    );
  }

  protected override validateToolParamValues(
    params: CronDeleteToolParams,
  ): string | null {
    if (!params.id || params.id.trim() === '') {
      return "The 'id' parameter cannot be empty.";
    }
    return null;
  }

  protected createInvocation(
    params: CronDeleteToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<CronDeleteToolParams, CronDeleteToolResult> {
    return new CronDeleteToolInvocation(this.config, params, _toolName, _toolDisplayName);
  }
}
