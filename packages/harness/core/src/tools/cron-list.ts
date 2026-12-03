/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CronList tool — lists all active cron jobs.
 *
 * 日本語
 * CronList ツール — 有効なすべての cron ジョブ（定期実行タスク）を一覧表示する。
 */

// 【補足】このファイルの役割:
// LLM が「現在どんな定期実行（cron）ジョブが登録されているか」を確認するための読み取り専用ツール。
// - config/config.ts の registry.registerTool(new CronListTool(this)) でツールレジストリに登録される。
// - 実データは Config.getCronManager().listTasks()（../cron/ 配下）から取得する。
// - 関連ツール: cron-create.ts（登録）/ cron-delete.ts（削除）。
// - 結果は 3 系統で返す: llmContent（LLM 向けテキスト）、returnDisplay（UI 描画用の構造化データ）、
//   data（プログラム的利用向けの構造化データ）。

import { CRON_LIST_TOOL_NAME, CRON_LIST_DISPLAY_NAME } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
  type CronListResultDisplay,
} from './tools.js';
import { cronToHuman } from '../cron/index.js';
import type { Config } from '../config/config.js';

// ---------------------------------------------------------------------------
// Parameters
// （パラメータ定義）
// ---------------------------------------------------------------------------

// 【補足】一覧表示に引数は不要なので、パラメータ型・結果型とも空のインターフェースにしている。
// 空インターフェースは ESLint が警告するため、下の eslint-disable で明示的に許可している。

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CronListToolParams {}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CronListToolResult extends ToolResult {}

// ---------------------------------------------------------------------------
// Invocation
// （1 回のツール呼び出しを表すクラス）
// ---------------------------------------------------------------------------

// 【補足】このリポジトリのツールは「Tool（定義・スキーマ）」と「Invocation（検証済み引数を持つ
// 1 回分の実行）」の 2 層構造。CronListTool.createInvocation() がこのクラスを生成し、
// ツール実行系（scheduler）が execute() を呼ぶ。

class CronListToolInvocation extends BaseToolInvocation<
  CronListToolParams,
  CronListToolResult
> {
  constructor(
    private readonly config: Config,
    params: CronListToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  override getDescription(): string {
    return 'Listing all scheduled cron jobs';
  }

  async execute(_signal: AbortSignal): Promise<CronListToolResult> {
    // This session's cron manager: the merged list is the shared file plus this
    // session's own in-memory tasks, never another session's.
    //
    // 日本語
    // このセッションの cron マネージャーを使う。返る一覧は「共有ファイルに永続化されたタスク」と
    // 「このセッション自身のメモリ上のタスク」を合わせたもので、他セッションのメモリ上タスクは含まない。
    const tasks = await this.config.getCronManager().listTasks();

    if (tasks.length === 0) {
      return {
        llmContent: 'No scheduled jobs.',
        returnDisplay: {
          cronResultType: 'list',
          jobs: [],
        } satisfies CronListResultDisplay,
        data: { jobs: [] },
      };
    }

    // 【補足】省略可能なフラグに既定値を補って表示用のオブジェクトに変換する。
    // `??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Optional.orElse に近い）。
    // durable の既定値が true なのは「明示しなければファイルに永続化される」扱いのため。
    const jobs = tasks.map((t) => ({
      id: t.id,
      cron: t.cron,
      humanSchedule: cronToHuman(t.cron),
      prompt: t.prompt,
      recurring: t.recurring ?? false,
      durable: t.durable ?? true,
      permanent: t.permanent ?? false,
    }));

    // 【補足】LLM 向けの 1 行要約を作る。例:
    //   "abc123 — 毎日 9:00 (recurring) [session-only]: 日報を作成して..."
    // プロンプトは 80 文字を超えたら 77 文字 + "..." に切り詰め、トークン消費を抑える。
    const lines = jobs.map(
      (j) =>
        `${j.id} — ${j.humanSchedule}${j.recurring ? ' (recurring)' : ' (one-shot)'}${j.permanent ? ' [permanent]' : ''}${!j.durable ? ' [session-only]' : ''}: ${j.prompt.length > 80 ? j.prompt.slice(0, 77) + '...' : j.prompt}`,
    );

    const resultMessage = lines.join('\n');
    return {
      llmContent: resultMessage,
      returnDisplay: {
        cronResultType: 'list',
        jobs,
      } satisfies CronListResultDisplay,
      data: { jobs },
    };
  }
}

// ---------------------------------------------------------------------------
// Tool class
// （ツール本体の定義クラス）
// ---------------------------------------------------------------------------

// 【補足】ツール名・表示名・LLM 向け説明・種別（Kind.Read = 読み取り専用なので承認不要になりやすい）・
// パラメータの JSON Schema をまとめて宣言する。

export class CronListTool extends BaseDeclarativeTool<
  CronListToolParams,
  CronListToolResult
> {
  static readonly Name = CRON_LIST_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      CronListTool.Name,
      CRON_LIST_DISPLAY_NAME,
      'List all active scheduled cron jobs, including their IDs, schedules, prompts, and settings.',
      Kind.Read,
      {
        type: 'object',
        properties: {},
      },
      false, // isOutputMarkdown （出力を Markdown として描画しない）
      false, // canUpdateOutput （実行中の途中経過を更新しない）
    );
  }

  protected createInvocation(
    params: CronListToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<CronListToolParams, CronListToolResult> {
    return new CronListToolInvocation(this.config, params, _toolName, _toolDisplayName);
  }
}
