/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションのイベント履歴を「summary（要約）モード」で再生（リプレイ）する
// ときの射影（projection）処理。UI に表示されないイベントを落とし、サブエージェント（agent/task ツール）
// の巨大な入出力（プロンプト全文・内部ツール呼び出し一覧・トークン数）を削ってペイロードを小さくする。
// 主な呼び出し元:
// - packages/acp-bridge/src/eventBus.ts（eventDetailMode === 'summary' のとき発行時に summarizeReplayEvent）
// - packages/acp-bridge/src/compactionEngine.ts（summary ジャーナル生成・lastSummaryRecordIdIn）
// - packages/cli/src/serve/routes/session.ts / session-tool-calls.ts（transcript 応答で summarizeReplay）

// 【補足】`import type` は型だけを取り込む ESM 構文で、コンパイル後の JS には残らない。
import type { BridgeEvent } from './eventBus.js';

// 【補足】値が「配列でないプレーンなオブジェクト」ならレコード型として返し、それ以外は undefined。
// 型の分からない JSON（unknown）を安全に辿るための小さな型ガード的ヘルパー。

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// 【補足】イベントを summary リプレイに残すべきかを判定する。true = 残す、false = 捨てる。
// session_update 以外（エラーや状態通知など）は常に残す。データは `{ update: {...} }` の形か、
// update そのものの形のどちらもあり得るので `?? data` でフォールバックしている。
export function isSummaryReplayEvent(event: BridgeEvent): boolean {
  if (event.type !== 'session_update') return true;
  const data = record(event.data);
  const update = record(data?.['update']) ?? data;
  const meta = record(update?.['_meta']);
  // Match the SDK normalizer: these liveness frames never render a tool card.
  // SDK のノーマライザーと揃える: これらの生存確認（進捗）フレームはツールカードを描画しない。
  // 【補足】in_progress 状態でツール種別 kind を持たず、シェル進捗やサブエージェント進捗の
  // _meta を持つ tool_call / tool_call_update は単なる進捗通知なので、要約では捨てる。
  if (
    (update?.['sessionUpdate'] === 'tool_call' ||
      update?.['sessionUpdate'] === 'tool_call_update') &&
    update['status'] === 'in_progress' &&
    typeof update['kind'] !== 'string' &&
    (meta?.['shellProgress'] !== undefined ||
      meta?.['subagentProgress'] === true)
  )
    return false;
  // Self-parented tool frames render as root cards; dropping them would make
  // a visible card disappear after a summary reload.
  // 日本語
  // 自分自身を親に持つツールフレームはルートカードとして描画されるため、捨てると
  // summary で再読み込みした後に見えていたカードが消えてしまう。
  // 【補足】つまり残す条件は「親ツール ID が無い/空」または「親 ID が自分自身」。
  // 別のツール（サブエージェント）の子として発生したツール呼び出しは要約では捨てる。
  const parent = meta?.['parentToolCallId'];
  return (
    typeof parent !== 'string' ||
    parent.length === 0 ||
    parent === update?.['toolCallId']
  );
}

// 【補足】1 イベントを summary 用に射影する。捨てるべきなら undefined、変更不要なら元の event を
// そのまま返し（同一参照）、agent/task ツールの場合は rawOutput/rawInput から重いフィールドを除いた
// 新しいイベントを返す（元のイベントは変更しない＝イミュータブルな更新）。
export function summarizeReplayEvent(
  event: BridgeEvent,
): BridgeEvent | undefined {
  if (!isSummaryReplayEvent(event)) return undefined;
  if (event.type !== 'session_update') return event;
  const data = record(event.data);
  const update = record(data?.['update']) ?? data;
  if (!update) return event;
  const meta = record(update['_meta']);
  let projected = update;
  if (
    update['sessionUpdate'] === 'tool_call' ||
    update['sessionUpdate'] === 'tool_call_update'
  ) {
    // 【補足】サブエージェント呼び出しかどうかを、出力の type か _meta.toolName で判定する。
    const output = record(update['rawOutput']);
    const agent =
      output?.['type'] === 'task_execution' ||
      meta?.['toolName'] === 'agent' ||
      meta?.['toolName'] === 'task';
    if (agent) {
      if (output) {
        // A background launch can complete its tool call while the agent is
        // still running. Prefer the task status over the outer tool status.
        // 日本語
        // バックグラウンド起動では、エージェントがまだ実行中でもツール呼び出し自体は完了扱いに
        // なり得る。そのため外側のツール状態よりタスク側の状態を優先する。
        const status = output['status'] ?? update['status'];
        const settled =
          status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled';
        // 【補足】分割代入（destructuring）と残余（rest）構文 `...summary` で、toolCalls・taskPrompt・
        // tokenCount を除いた残りのプロパティを summary に集める。`_` 接頭辞は未使用変数の慣例。
        const {
          toolCalls: _toolCalls,
          taskPrompt: _taskPrompt,
          tokenCount: _tokenCount,
          ...summary
        } = output;
        const executionSummary = record(summary['executionSummary']);
        // 【補足】実行中（未決着）の間はトークン統計が刻々と変わるため、要約からは除外する。
        // 決着後は最終値として tokenCount を戻して残す（下の projected 生成を参照）。
        if (!settled && executionSummary) {
          const {
            inputTokens: _inputTokens,
            outputTokens: _outputTokens,
            thoughtTokens: _thoughtTokens,
            cachedTokens: _cachedTokens,
            totalTokens: _totalTokens,
            ...stats
          } = executionSummary;
          summary['executionSummary'] = stats;
        }
        projected = {
          ...projected,
          rawOutput: {
            ...summary,
            ...(settled && _tokenCount !== undefined
              ? { tokenCount: _tokenCount }
              : {}),
          },
        };
      }
      // 【補足】入力側もサブエージェントへのプロンプト全文（prompt）は大きいので除外する。
      const input = record(update['rawInput']);
      if (input && 'prompt' in input) {
        const { prompt: _prompt, ...summary } = input;
        projected = { ...projected, rawInput: summary };
      }
    }
  }
  // 【補足】何も変わっていなければ元の event を返す。変わった場合は、元のデータが
  // `{ update }` 包み形式ならその形を保ったまま update だけ差し替える。
  return projected === update
    ? event
    : {
        ...event,
        data: record(data?.['update'])
          ? { ...data, update: projected }
          : projected,
      };
}

// 【補足】イベント配列全体を射影する。flatMap で「捨てる＝空配列」「残す＝1 要素配列」を返して平坦化する。
export function summarizeReplay(events: BridgeEvent[]): BridgeEvent[] {
  return events.flatMap((event) => {
    const projected = summarizeReplayEvent(event);
    return projected ? [projected] : [];
  });
}
