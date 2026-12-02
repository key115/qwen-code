/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: record_source ツール（ToolNames.RECORD_SOURCE）の実装。
// モデルが「このセッションで参照した資料」としてワークスペース内ファイルまたは HTTP(S) URL を
// セッションの参照リストに登録するためのツール。登録されるのはメタデータ（タイトル・説明・位置）だけで、
// 資料の中身を読んだり送信したりはしない。
// - 実際の保存処理は packages/core/src/services/session-sources.ts の SessionSourceService.upsert() が担う。
// - packages/core/src/config/config.ts の registerSessionSourceTool() が動的 import でこのツールを生成・登録する。
// - 新規に作った成果物（deliverable）の記録は record-artifact.ts（record_artifact ツール）の担当で、役割が分かれている。
import { isSubagentLikeExecutionContext } from '../agents/runtime/subagent-plan-tool-policy.js';
import type { Config } from '../config/config.js';
import {
  validateSessionSourceInput,
  type SessionSourceInput,
} from '../services/session-sources.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';

// 【補足】1 回のツール呼び出し（invocation）を表すクラス。宣言側の RecordSourceTool.createInvocation() が
// 検証済みパラメータでこれを生成し、ツール実行基盤（CoreToolScheduler 等）が execute() を呼ぶ。
// Java でいう「Builder（DeclarativeTool）が Command（Invocation）を生成する」構図に近い。
class RecordSourceInvocation extends BaseToolInvocation<
  SessionSourceInput,
  ToolResult
> {
  constructor(
    params: SessionSourceInput,
    private readonly config: Config,
  ) {
    super(params);
  }
  getDescription(): string {
    return `Add reference: ${this.params.title}`;
  }
  // 【補足】実行手順:
  // 1. サブエージェント相当の実行コンテキストなら拒否する（参照リストはトップレベルのセッションだけが持つ）。
  // 2. Config から SessionSourceService を取得し、無ければエラー。
  // 3. locator.type が 'attachment'（添付ファイル）なら拒否する。このツールはファイルパスと URL のみ受け付ける
  //    （validateToolParamValues でも同じ検査をしているが、念のため実行時にも再確認している）。
  // 4. upsert（存在すれば更新・無ければ追加）し、採番された source.id を返す。
  // 例外はすべて catch して ToolResult.error（EXECUTION_FAILED）に変換する。ツールは throw せず
  // 結果オブジェクトでモデルに失敗を伝えるのがこのコードベースの流儀。
  async execute(): Promise<ToolResult> {
    try {
      if (isSubagentLikeExecutionContext()) {
        throw new Error('Only the top-level session can register sources');
      }
      const service = this.config.getSessionSourceService();
      if (!service) throw new Error('Session source service unavailable');
      if (this.params.locator.type === 'attachment')
        throw new Error('The tool accepts only workspace files and URLs');
      const { source } = await service.upsert(this.params);
      const message = `Reference added: ${source.id}`;
      return { llmContent: message, returnDisplay: message };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Source registration failed';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_FAILED },
      };
    }
  }
}

// 【補足】モデルに公開されるツール宣言。名前・説明文・JSON Schema（パラメータ定義）を持ち、
// 呼び出しごとに RecordSourceInvocation を生成する。
export class RecordSourceTool extends BaseDeclarativeTool<
  SessionSourceInput,
  ToolResult
> {
  static readonly Name = ToolNames.RECORD_SOURCE;
  constructor(private readonly config: Config) {
    super(
      RecordSourceTool.Name,
      ToolDisplayNames.RECORD_SOURCE,
      'Adds a file or HTTP(S) link to this session reference list. Registration stores metadata only: it does not read or send resource contents, and does not prove the assistant used the reference. Use record_artifact for newly produced deliverables.',
      Kind.Other,
      // 【補足】パラメータの JSON Schema。locator は oneOf で
      // { type: 'workspace_file', workspacePath } か { type: 'url', url } のどちらか一方を取る
      // （TypeScript の判別可能ユニオン型（discriminated union）に相当）。
      {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'locator'],
        properties: {
          title: { type: 'string', maxLength: 200 },
          description: { type: 'string', maxLength: 1000 },
          locator: {
            oneOf: [
              {
                type: 'object',
                additionalProperties: false,
                required: ['type', 'workspacePath'],
                properties: {
                  type: { type: 'string', const: 'workspace_file' },
                  workspacePath: { type: 'string', maxLength: 500 },
                },
              },
              {
                type: 'object',
                additionalProperties: false,
                required: ['type', 'url'],
                properties: {
                  type: { type: 'string', const: 'url' },
                  url: { type: 'string', maxLength: 2048 },
                },
              },
            ],
          },
        },
      },
      // 【補足】以下は DeclarativeTool コンストラクタの位置引数（tools.ts 参照）:
      // isOutputMarkdown=true, canUpdateOutput=false, shouldDefer=true（初期のツール宣言一覧から外し、
      // tool_search 経由でオンデマンドに発見させてトークンを節約）, alwaysLoad=false,
      // searchHint（tool_search のキーワード照合用語）。
      true,
      false,
      true,
      false,
      'source reference file link',
    );
  }
  // 【補足】スキーマ検証の後に呼ばれる値レベルの検証。null を返せば OK、文字列を返すとそれが
  // エラーメッセージとしてモデルに返され、invocation は作られない。
  // validateSessionSourceInput() は不正入力で例外を投げるため、ここで catch して文字列に変換している。
  protected override validateToolParamValues(
    params: SessionSourceInput,
  ): string | null {
    try {
      const input = validateSessionSourceInput(params);
      return input.locator.type === 'attachment'
        ? 'The tool accepts only workspace files and URLs'
        : null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid source';
    }
  }
  protected createInvocation(
    params: SessionSourceInput,
  ): ToolInvocation<SessionSourceInput, ToolResult> {
    return new RecordSourceInvocation(params, this.config);
  }
}
