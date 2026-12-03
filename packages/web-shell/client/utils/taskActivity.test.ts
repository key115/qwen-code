import { describe, expect, it } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import {
  getScheduledTaskActivityKey,
  getTaskActivityKey,
  hasActiveTaskActivity,
} from './taskActivity';

// 【補足】このファイルの役割: utils/taskActivity.ts のテスト。
// バックグラウンドタスク（monitor・workflow など）が動いている間、Web Shell は
// デーモンにタスク状態を定期ポーリング（約 3 秒ごと）する。その「まだ動いているか」の判定と、
// 状態変化を検知するためのキー文字列を作る関数群（App.tsx / components/ChatPane.tsx で使用）。
// - getTaskActivityKey: ツール呼び出しを "callId:status" にして "|" で連結したキー。変化検知用。
// - hasActiveTaskActivity: pending / in_progress のタスクが残っているか。ポーリング停止条件に使う。
// - getScheduledTaskActivityKey: cron などのスケジュール実行に関係する活動だけを集めたキー。
// 判定を誤るとポーリングが止まらない（無駄な通信が続く）か、早く止まって状態表示が古くなる。

// 【補足】monitor ツールの呼び出しを作るテスト用ヘルパー。
// `ACPToolCall['status']` はインデックスアクセス型で、ACPToolCall の status プロパティの型を取り出す。
function monitorCall(
  callId: string,
  status: ACPToolCall['status'],
): ACPToolCall {
  return { callId, toolName: 'monitor', status, kind: 'execute' };
}

// 【補足】ツール呼び出しをまとめた tool_group メッセージ（トランスクリプト上の 1 ブロック）を作る。
// `...tools` は可変長引数（Java の ACPToolCall... tools と同じ）。
function group(...tools: ACPToolCall[]): Message {
  return { id: `m-${tools[0]?.callId ?? 'empty'}`, role: 'tool_group', tools };
}

describe('hasActiveTaskActivity', () => {
  it('reports activity from the tool call status, not from the rendered key', () => {
    // `callId` is unconstrained text and the key is `callId:status` joined
    // with '|', so the rendering is not injective: this completed call
    // renders a key that reads as in_progress to any regex over it. Both
    // polling stop conditions hang off this verdict, so a false positive
    // keeps the session polling every 3s for as long as the view is
    // mounted.
    //
    // 日本語
    // `callId` は制約のない任意文字列で、キーは `callId:status` を '|' で連結したものなので、
    // キー表現は単射（injective: 異なる入力が必ず異なる出力になる）ではない。
    // この完了済み呼び出しは、キーに正規表現をかけると in_progress に見えるキーを生成してしまう。
    // ポーリングの 2 つの停止条件はどちらもこの判定に依存するため、誤検知（false positive）すると
    // ビューが表示されている限りセッションを 3 秒ごとにポーリングし続けてしまう。
    // 【補足】つまり「キー文字列を解析して判定する」実装を禁じ、status フィールドを直接見ることを固定するテスト。
    const messages = [group(monitorCall('x:in_progress|y', 'completed'))];

    expect(getTaskActivityKey(messages)).toBe('x:in_progress|y:completed');
    expect(
      /:(?:pending|in_progress)(?:\||$)/.test(getTaskActivityKey(messages)),
    ).toBe(true);
    expect(hasActiveTaskActivity(messages)).toBe(false);
  });

  // 【補足】基本動作: pending / in_progress は活動中、completed や空配列は活動なし。
  it('reports a genuinely running call as active', () => {
    expect(
      hasActiveTaskActivity([group(monitorCall('a', 'in_progress'))]),
    ).toBe(true);
    expect(hasActiveTaskActivity([group(monitorCall('a', 'pending'))])).toBe(
      true,
    );
    expect(hasActiveTaskActivity([group(monitorCall('a', 'completed'))])).toBe(
      false,
    );
    expect(hasActiveTaskActivity([])).toBe(false);
  });

  it('ignores workflow calls when the workflows endpoint is off', () => {
    // With the flag off the hook polls getTasks(), which structurally
    // excludes workflow tasks — so a live workflow call can never show up
    // in a snapshot and holding activity open on it would make both
    // polling stop conditions unsatisfiable for the rest of the run.
    //
    // 日本語
    // フラグ（workflows エンドポイント）が無効な場合、フックは getTasks() をポーリングするが、
    // これは構造上 workflow タスクを含まない。そのため実行中の workflow 呼び出しはスナップショットに
    // 決して現れず、それを理由に「活動中」としておくと、2 つのポーリング停止条件がその実行中ずっと
    // 満たせなくなってしまう。
    const workflow: ACPToolCall = {
      callId: 'wf-1',
      toolName: 'workflow',
      status: 'in_progress',
      kind: 'execute',
    };
    expect(hasActiveTaskActivity([group(workflow)])).toBe(false);
    expect(
      hasActiveTaskActivity([group(workflow)], { workflowsEnabled: true }),
    ).toBe(true);
    // Other background kinds are observable through either endpoint.
    // workflow 以外のバックグラウンド種別は、どちらのエンドポイントからでも観測できる。
    expect(
      hasActiveTaskActivity([group(monitorCall('m', 'in_progress'))]),
    ).toBe(true);
  });

  // 【補足】サブエージェント等の入れ子ツール（subTools）も再帰的に調べる。親が完了でも子が実行中なら活動中。
  // キー生成と判定で走査範囲がずれないことも併せて確認している。
  it('walks nested sub-tools, like the key does', () => {
    const parent: ACPToolCall = {
      ...monitorCall('parent', 'completed'),
      subTools: [monitorCall('child', 'in_progress')],
    };
    expect(hasActiveTaskActivity([group(parent)])).toBe(true);
    expect(getTaskActivityKey([group(parent)])).toBe(
      'parent:completed|child:in_progress',
    );
  });
});

describe('getScheduledTaskActivityKey', () => {
  // 【補足】スケジュール関連として数えるもの: cron_create ツール、入れ子の loop_wakeup ツール、
  // source が 'cron' / 'loop' の自動起動ターン（ユーザーではなくスケジューラが開始したターン）。
  // 自動ターンは "turn:<id>:<source>" 形式でキーに入る。
  it('tracks cron create, nested wakeups, and automatic turn sources', () => {
    const nested = group({
      callId: 'parent',
      toolName: 'agent',
      status: 'completed',
      subTools: [
        { callId: 'wake-1', toolName: 'loop_wakeup', status: 'completed' },
      ],
    });
    expect(
      getScheduledTaskActivityKey([
        group({
          callId: 'cron-1',
          toolName: 'cron_create',
          status: 'completed',
        }),
        nested,
        { id: 'turn-cron', role: 'user', source: 'cron' },
        { id: 'turn-loop', role: 'user', source: 'loop' },
      ]),
    ).toBe(
      'cron-1:completed|wake-1:completed|turn:turn-cron:cron|turn:turn-loop:loop',
    );
    expect(getScheduledTaskActivityKey([nested])).toBe('wake-1:completed');
  });

  // 【補足】人間が送ったターン（source なし）や通常のシェル実行はスケジュール活動に含めない（空文字）。
  it('does not count human turns or unrelated calls as scheduled activity', () => {
    expect(
      getScheduledTaskActivityKey([
        group({
          callId: 'run-1',
          toolName: 'run_shell_command',
          status: 'completed',
        }),
        { id: 'turn-human', role: 'user' },
      ]),
    ).toBe('');
  });
});
