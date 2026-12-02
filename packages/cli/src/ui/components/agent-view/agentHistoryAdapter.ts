/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview agentHistoryAdapter — converts AgentMessage[] to HistoryItem[].
 *
 * This adapter bridges the sub-agent data model (AgentMessage[] from
 * AgentInteractive) to the shared rendering model (HistoryItem[] consumed by
 * HistoryItemDisplay). It lives in the CLI package so that packages/core types
 * are never coupled to CLI rendering types.
 *
 * ID stability: AgentMessage[] is append-only, so the resulting HistoryItem[]
 * only ever grows. Index-based IDs are therefore stable — Ink's <Static>
 * requires items never shift or be removed, which this guarantees.
 *
 * 日本語
 * agentHistoryAdapter — AgentMessage[] を HistoryItem[] に変換する。
 *
 * このアダプターは、サブエージェントのデータモデル（AgentInteractive が持つ AgentMessage[]）と、
 * 共通の描画モデル（HistoryItemDisplay が受け取る HistoryItem[]）の橋渡しをする。CLI パッケージに
 * 置いているのは、packages/core の型が CLI の描画用の型に依存しないようにするため。
 *
 * ID の安定性: AgentMessage[] は追記のみなので、変換結果の HistoryItem[] も増える一方である。
 * したがってインデックス基準の ID は安定する。Ink の <Static> は項目がずれたり削除されたり
 * しないことを要求するが、この性質がそれを保証する。
 */

// 【補足】このファイルの役割:
// - 呼び出し元: ./AgentChatContent.tsx の useMemo 内（エージェントのイベントごとに再計算）。
// - 変換規則: user → 'user'、assistant → 'error' / 'gemini_thought'（思考）/ 'gemini'（応答本文）、
//   info → metadata.level に応じて 'info' / 'warning' / 'success' / 'error'、
//   連続する tool_call / tool_result → 1 つの 'tool_group'。
// - ツールの状態は、承認待ち（pendingApprovals）・結果の有無・success フラグから導出する。

import type {
  AgentMessage,
  ToolCallConfirmationDetails,
  ToolResultDisplay,
} from '@qwen-code/qwen-code-core';
import type { HistoryItem, IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';

/**
 * Convert AgentMessage[] + pendingApprovals into HistoryItem[].
 *
 * Consecutive tool_call / tool_result messages are merged into a single
 * tool_group HistoryItem. pendingApprovals overlays confirmation state so
 * ToolGroupMessage can render confirmation dialogs.
 *
 * liveOutputs (optional) provides real-time display data for executing tools.
 * shellPids (optional) provides PTY PIDs for interactive shell tools so
 * HistoryItemDisplay can render ShellInputPrompt on the active shell.
 *
 * 日本語
 * AgentMessage[] と pendingApprovals（承認待ち）を HistoryItem[] に変換する。
 *
 * 連続する tool_call / tool_result メッセージは 1 つの tool_group の HistoryItem にまとめる。
 * pendingApprovals は確認状態を上書きし、ToolGroupMessage が確認ダイアログを描画できるようにする。
 *
 * liveOutputs（省略可）は実行中ツールのリアルタイム表示データを与える。
 * shellPids（省略可）は対話シェルツールの PTY の PID を与え、HistoryItemDisplay が
 * アクティブなシェルに ShellInputPrompt を描画できるようにする。
 * 【補足】executionStartTimes（省略可）は実行中ツールの開始時刻（経過時間表示用）。
 * 引数はすべて読み取り専用（readonly / ReadonlyMap）で、この関数は入力を変更しない純粋関数。
 * id は nextId で 0 から振り直すため、同じ入力なら毎回同じ id になる。
 */
export function agentMessagesToHistoryItems(
  messages: readonly AgentMessage[],
  pendingApprovals: ReadonlyMap<string, ToolCallConfirmationDetails>,
  liveOutputs?: ReadonlyMap<string, ToolResultDisplay>,
  shellPids?: ReadonlyMap<string, number>,
  executionStartTimes?: ReadonlyMap<string, number>,
): HistoryItem[] {
  const items: HistoryItem[] = [];
  let nextId = 0;
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i]!;

    // ── user ──────────────────────────────────────────────────
    // （ユーザー発言）
    if (msg.role === 'user') {
      items.push({ type: 'user', text: msg.content, id: nextId++ });
      i++;

      // ── assistant ─────────────────────────────────────────────
      // （モデルの応答。エラー印付きはエラー表示、thought（思考過程）は思考ブロック、それ以外は本文）
    } else if (msg.role === 'assistant') {
      if (msg.metadata?.['error']) {
        items.push({ type: 'error', text: msg.content, id: nextId++ });
      } else if (msg.thought) {
        items.push({ type: 'gemini_thought', text: msg.content, id: nextId++ });
      } else {
        items.push({ type: 'gemini', text: msg.content, id: nextId++ });
      }
      i++;

      // ── info / warning / success / error ──────────────────────
      // （情報メッセージ。metadata.level が warning/success/error ならその種別、それ以外は info）
    } else if (msg.role === 'info') {
      const level = msg.metadata?.['level'] as string | undefined;
      const type =
        level === 'warning' || level === 'success' || level === 'error'
          ? level
          : 'info';
      items.push({ type, text: msg.content, id: nextId++ });
      i++;

      // ── tool_call / tool_result → tool_group ──────────────────
      // （ツール呼び出しとその結果 → ツールグループ）
      // 【補足】手順:
      //   1. グループの id を先に確保する。
      //   2. 内側の while で、tool_call / tool_result が続く限り読み進め、callId をキーに callMap へ
      //      まとめる（callOrder で最初に現れた順序を保持）。tool_call が呼び出し情報を、
      //      tool_result が結果（resultDisplay・outputFile・success）を埋める。
      //   3. 各呼び出しの状態を決めて IndividualToolCallDisplay[] に変換し、tool_group として追加する。
    } else if (msg.role === 'tool_call' || msg.role === 'tool_result') {
      const groupId = nextId++;

      const callMap = new Map<
        string,
        {
          callId: string;
          name: string;
          description: string;
          args: Record<string, unknown> | undefined;
          resultDisplay: ToolResultDisplay | string | undefined;
          outputFile: string | undefined;
          renderOutputAsMarkdown: boolean | undefined;
          success: boolean | undefined;
        }
      >();
      const callOrder: string[] = [];

      while (
        i < messages.length &&
        (messages[i]!.role === 'tool_call' ||
          messages[i]!.role === 'tool_result')
      ) {
        const m = messages[i]!;
        const callId = (m.metadata?.['callId'] as string) ?? `unknown-${i}`;

        if (m.role === 'tool_call') {
          if (!callMap.has(callId)) callOrder.push(callId);
          callMap.set(callId, {
            callId,
            name: (m.metadata?.['toolName'] as string) ?? 'unknown',
            description: (m.metadata?.['description'] as string) ?? '',
            // Contractually present for role='tool_call' (agent-types.ts).
            // Carried like the live and resume builders so `ui.showToolCallArgs`
            // renders the args row in the agent view too.
            // （role='tool_call' では args の存在が約束されている（agent-types.ts）。
            // ライブ表示や再開（resume）用のビルダーと同様に引き継ぎ、`ui.showToolCallArgs` が
            // エージェント画面でも引数行を描画できるようにする。）
            args: m.metadata?.['args'] as Record<string, unknown> | undefined,
            resultDisplay: undefined,
            outputFile: undefined,
            renderOutputAsMarkdown: m.metadata?.['renderOutputAsMarkdown'] as
              | boolean
              | undefined,
            success: undefined,
          });
        } else {
          // tool_result — attach to existing call entry
          // （tool_result — 既存の呼び出しエントリに結果を紐付ける）
          const entry = callMap.get(callId);
          const resultDisplay = m.metadata?.['resultDisplay'] as
            | ToolResultDisplay
            | string
            | undefined;
          const outputFile = m.metadata?.['outputFile'] as string | undefined;
          const success = m.metadata?.['success'] as boolean;

          if (entry) {
            entry.success = success;
            entry.resultDisplay = resultDisplay;
            entry.outputFile = outputFile;
          } else {
            // Result arrived without a prior tool_call message (shouldn't
            // normally happen, but handle gracefully)
            // （先行する tool_call メッセージ無しで結果が届いた場合。通常は起きないが、
            // 落とさずに結果だけのエントリを作って表示する）
            callOrder.push(callId);
            callMap.set(callId, {
              callId,
              name: (m.metadata?.['toolName'] as string) ?? 'unknown',
              description: '',
              args: undefined,
              resultDisplay,
              outputFile,
              renderOutputAsMarkdown: undefined,
              success,
            });
          }
        }
        i++;
      }

      const tools: IndividualToolCallDisplay[] = callOrder.map((callId) => {
        const entry = callMap.get(callId)!;
        const approval = pendingApprovals.get(callId);

        // 【補足】状態の決定: 承認待ちがあれば Confirming、結果未着（success が undefined）なら
        // Executing、success が true なら Success、false なら Error。
        // Confirming / Executing は AgentChatContent.tsx でライブ領域に残す判定に使われる。
        let status: ToolCallStatus;
        if (approval) {
          status = ToolCallStatus.Confirming;
        } else if (entry.success === undefined) {
          status = ToolCallStatus.Executing;
        } else if (entry.success) {
          status = ToolCallStatus.Success;
        } else {
          status = ToolCallStatus.Error;
        }

        // For executing tools, use live output if available (Gap 4)
        // （実行中のツールは、ライブ出力があればそれを使う（Gap 4））
        // 【補足】ptyId と executionStartTime も実行中のときだけ設定し、完了後は undefined にする。
        const resultDisplay =
          status === ToolCallStatus.Executing && liveOutputs?.has(callId)
            ? liveOutputs.get(callId)
            : entry.resultDisplay;

        return {
          callId: entry.callId,
          name: entry.name,
          description: entry.description,
          args: entry.args,
          resultDisplay,
          outputFile: entry.outputFile,
          renderOutputAsMarkdown: entry.renderOutputAsMarkdown,
          status,
          confirmationDetails: approval,
          ptyId:
            status === ToolCallStatus.Executing
              ? shellPids?.get(callId)
              : undefined,
          executionStartTime:
            status === ToolCallStatus.Executing
              ? executionStartTimes?.get(callId)
              : undefined,
        };
      });

      items.push({ type: 'tool_group', tools, id: groupId });
    } else {
      // Skip unknown roles
      // （未知の role は読み飛ばす）
      i++;
    }
  }

  return items;
}
