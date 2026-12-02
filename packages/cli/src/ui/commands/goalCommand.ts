/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GoalControlRequest,
  GoalRuntime,
  GoalStateResponse,
  GoalStateCause,
} from '@qwen-code/qwen-code-core';
import {
  emptyGoalSnapshot,
  GOAL_PAUSE_REASON_COMMAND,
  GoalPersistenceUnavailableError,
} from '@qwen-code/qwen-code-core';
import {
  CommandKind,
  type CommandContext,
  type GoalCommandOperation,
  type GoalControlActionReturn,
  type MessageActionReturn,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/goal` の定義。セッションに「目標（Goal）」を設定し、
// エージェントがその達成に向けて自律的にターンを繰り返す機能を制御する。
//   /goal               : 現在の目標の状態を表示（status）
//   /goal <目的>         : 目標を設定（set と同じ）。既存の目標があれば置き換え（replace）
//   /goal set|edit <目的> : 設定 / 文言の編集
//   /goal pause|resume  : 一時停止 / 再開
//   /goal clear（stop, off 等も可）: 目標を解除
// このコマンドは自分で表示せず、`{ type: 'goal_control' }` を返す。表示は各モードの受け手が行う:
// packages/cli/src/ui/hooks/slashCommandProcessor.ts（対話）、packages/cli/src/nonInteractiveCli.ts（非対話）、
// packages/cli/src/acp-integration/session/Session.ts（ACP）。
// 目標の状態管理はコアの GoalRuntime（packages/core/src/goals/goal-runtime.ts）が持つ。

// Mirrored by GOAL_CLEAR_KEYWORDS in
// packages/web-shell/client/utils/goalCondition.ts, whose test reads this
// literal and fails on drift.
// packages/web-shell/client/utils/goalCondition.ts の GOAL_CLEAR_KEYWORDS と同じ内容に保たれている。
// そちらのテストがこのリテラルを読み取り、内容がずれると失敗する。
// 【補足】これらの語を単独で指定すると「解除」とみなす（例: `/goal stop`）。
const CLEAR_KEYWORDS = new Set([
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel',
]);

// 【補足】解析結果の型。正常な操作（GoalCommandOperation: status/set/edit/pause/resume/clear）か、
// エラーのどちらか。`kind` プロパティで区別する「判別可能なユニオン型（discriminated union）」で、
// `if (x.kind === 'error')` と書くと TypeScript が分岐内の型を自動で絞り込む。
export type ParsedGoalCommand =
  | GoalCommandOperation
  | { kind: 'error'; message: string };

// 【補足】引数文字列を操作に変換する。規則:
// 1. 先頭に `/goal` が付いていれば取り除く（コマンド名ごと渡された場合への対応）。
// 2. 空なら status。
// 3. 先頭語が set / edit ならその後ろを目的として扱う（空ならエラー）。
// 4. 単語 1 つだけで pause / resume / 解除キーワードなら、その操作。
// 5. それ以外は入力全体を目的として set する（例: `/goal pause the build` は pause ではなく
//    「pause the build」という目標の設定になる）。
// 例: parseGoalCommand('Fix all lint errors') → { kind: 'set', objective: 'Fix all lint errors' }
export function parseGoalCommand(args: string): ParsedGoalCommand {
  let input = args.trim();
  if (/^\/goal(?:\s|$)/i.test(input)) {
    input = input.slice('/goal'.length).trim();
  }
  if (!input) return { kind: 'status' };

  const [head = '', ...tail] = input.split(/\s+/);
  const keyword = head.toLowerCase();
  const objective = tail.join(' ').trim();

  if (keyword === 'set') {
    return objective
      ? { kind: 'set', objective }
      : { kind: 'error', message: '`/goal set` requires an objective.' };
  }
  if (keyword === 'edit') {
    return objective
      ? { kind: 'edit', objective }
      : { kind: 'error', message: '`/goal edit` requires an objective.' };
  }
  if (tail.length === 0) {
    if (keyword === 'pause') return { kind: 'pause' };
    if (keyword === 'resume') return { kind: 'resume' };
    if (CLEAR_KEYWORDS.has(keyword)) return { kind: 'clear' };
  }
  return { kind: 'set', objective: input };
}

function errorMessage(content: string): MessageActionReturn {
  return { type: 'message', messageType: 'error', content };
}

// 【補足】'goal_control' 型の戻り値を作る。cause（状態変化の原因: create/replace/edit/pause 等）が
// あるときだけプロパティを付ける。cause が無い結果（status の参照など）はランタイムのブロードキャストを伴わないので、
// 受け手（slashCommandProcessor.ts）がその場でカードを描画する。
function goalControl(
  operation: GoalCommandOperation,
  response: GoalStateResponse,
  cause?: GoalStateCause,
): GoalControlActionReturn {
  return {
    type: 'goal_control',
    operation,
    response,
    ...(cause ? { cause } : {}),
  };
}

export const goalCommand: SlashCommand = {
  name: 'goal',
  get description() {
    return t('Set or control a session goal');
  },
  argumentHint:
    '[<objective> | set <objective> | edit <objective> | pause | resume | clear]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    const { config } = context.services;
    if (!config) return errorMessage('Configuration is not available.');

    const operation = parseGoalCommand(args);
    if (operation.kind === 'error') return errorMessage(operation.message);

    // Starting or re-driving an autonomous Goal ingests workspace context
    // (QWEN.md, files) without per-tool confirmation, so it requires a trusted
    // workspace. `status`, `clear`, and `pause` only read or reduce work, so
    // they stay available.
    //
    // 日本語
    // 自律的な Goal を開始したり再駆動したりすると、ツールごとの確認なしにワークスペースの文脈
    // （QWEN.md やファイル）を取り込むため、信頼済みのワークスペースが必要になる。`status`、`clear`、
    // `pause` は読み取るか作業を減らすだけなので、引き続き利用できる。
    const requiresTrustedFolder =
      operation.kind === 'set' ||
      operation.kind === 'edit' ||
      operation.kind === 'resume';
    if (requiresTrustedFolder && !config.isTrustedFolder()) {
      return errorMessage(
        '/goal is only available in trusted workspaces. Trust this folder via `/trust` and try again.',
      );
    }

    // 【補足】getGoalRuntimeReady()（packages/core/src/config/config.ts）は、セッション記録からの Goal 状態の
    // 復元が終わるのを待ってランタイムを返す。復元できなければ例外になる。
    let runtime: GoalRuntime;
    try {
      runtime = await config.getGoalRuntimeReady();
    } catch (error) {
      // With recording disabled there cannot be persisted Goal state, which
      // makes an empty status authoritative. If persistence exists, recovery
      // may instead have failed while an old Goal record remains, so status
      // and clear must surface that failure rather than report success.
      //
      // 日本語
      // 記録が無効なら永続化された Goal の状態は存在し得ないので、空の状態を正しい結果として扱える。
      // 永続化がある場合は、古い Goal の記録が残ったまま復元に失敗している可能性があるので、
      // status と clear は成功と報告せず、その失敗を表に出さなければならない。
      if (
        error instanceof GoalPersistenceUnavailableError &&
        (operation.kind === 'status' || operation.kind === 'clear') &&
        config.getChatRecordingService() === undefined
      ) {
        return goalControl(operation, { snapshot: emptyGoalSnapshot() });
      }
      return errorMessage(
        error instanceof Error ? error.message : String(error),
      );
    }

    try {
      const snapshot = runtime.getSnapshot();
      if (operation.kind === 'status') {
        return goalControl(operation, { snapshot });
      }

      // 【補足】set の場合、既存の目標があれば replace、無ければ create を要求する。
      // expectedGoalId / expectedRevision は楽観的排他制御（optimistic concurrency）のための値で、
      // 読み取った時点から目標が他の経路（モデルの自己判定や別クライアントなど）で変更されていれば
      // ランタイム側で要求を拒否できる。
      const current = snapshot.goal;
      if (operation.kind === 'set') {
        const request: GoalControlRequest = current
          ? {
              action: 'replace',
              objective: operation.objective,
              expectedGoalId: current.goalId,
              expectedRevision: current.revision,
            }
          : { action: 'create', objective: operation.objective };
        return goalControl(
          operation,
          await runtime.dispatch(request),
          request.action,
        );
      }

      if (!current) {
        if (operation.kind === 'clear') {
          return goalControl(operation, { snapshot });
        }
        return errorMessage(`Cannot ${operation.kind}: no Goal is active.`);
      }

      // 【補足】edit / pause / resume / clear は既存の目標が必須（clear だけは無くても状態を返して成功扱い）。
      // 入れ子の三項演算子で操作ごとの要求を組み立てる。pause にはコマンド経由であることを示す理由を付け、
      // resume / clear は `action: operation.kind` でそのまま渡す。
      const version = {
        expectedGoalId: current.goalId,
        expectedRevision: current.revision,
      };
      const request: GoalControlRequest =
        operation.kind === 'edit'
          ? {
              action: 'edit',
              objective: operation.objective,
              ...version,
            }
          : operation.kind === 'pause'
            ? {
                action: 'pause',
                ...version,
                reason: GOAL_PAUSE_REASON_COMMAND,
              }
            : { action: operation.kind, ...version };
      return goalControl(
        operation,
        await runtime.dispatch(request),
        request.action,
      );
    } catch (error) {
      return errorMessage(
        error instanceof Error ? error.message : String(error),
      );
    }
  },
};
