import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionMonitorTaskStatus,
  DaemonSessionTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../adapters/types';
import { findMonitorTaskForTool } from './monitorTasks';

// 【補足】このファイルの役割: utils/monitorTasks.ts の findMonitorTaskForTool() のテスト。
// monitor ツールは「ログを tail し続ける」などの常駐バックグラウンドタスクを起動する。
// 画面上のツール呼び出しカード（ACPToolCall）と、デーモンが報告するタスク状態
// （DaemonSessionMonitorTaskStatus）を対応付けるのがこの関数で、
// App.tsx / components/ChatPane.tsx からカードにタスクの実行状況を表示するために呼ばれる。
// 対応付けを誤ると別タスクの状態を表示してしまうため、「推測で紐付けない」ことを重点的に検証する。

// 【補足】テスト用のモニタータスクを作るファクトリー。Partial<T> は全プロパティを省略可能にした型で、
// 指定した項目だけ ...overrides で上書きする（Java のビルダーパターンに近い使い方）。
function monitor(
  overrides: Partial<DaemonSessionMonitorTaskStatus> = {},
): DaemonSessionMonitorTaskStatus {
  return {
    kind: 'monitor',
    id: 'mon_0123456789abcdef',
    label: 'watch logs',
    description: 'watch logs',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 500,
    command: 'tail -f app.log',
    eventCount: 1,
    lastEventTime: 1_500,
    droppedLines: 0,
    ...overrides,
  };
}

function tool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'monitor-call-1',
    toolName: 'monitor',
    status: 'completed',
    ...overrides,
  };
}

describe('findMonitorTaskForTool', () => {
  // 【補足】正規の紐付け: タスクの toolUseId とツール呼び出しの callId が一致するものを選ぶ。
  // 内容がそっくりな別タスク（duplicate）が先頭にあっても取り違えないこと。
  it('matches the monitor by its launching tool call', () => {
    const expected = monitor({ toolUseId: 'monitor-call-1' });
    const duplicate = monitor({
      id: 'mon_fedcba9876543210',
      toolUseId: 'monitor-call-2',
    });

    expect(findMonitorTaskForTool([duplicate, expected], tool())).toBe(
      expected,
    );
  });

  // 【補足】command や description が同じでも、ID の裏付けがなければ一致とみなさない（undefined）。
  it('does not guess from duplicate command or description values', () => {
    const tasks: DaemonSessionTaskStatus[] = [
      monitor({ toolUseId: 'other-call' }),
    ];

    expect(
      findMonitorTaskForTool(
        tasks,
        tool({
          args: {
            command: 'tail -f app.log',
            description: 'watch logs',
          },
        }),
      ),
    ).toBeUndefined();
  });

  // 【補足】旧形式のスナップショット（toolUseId を持たないタスク）向けの後方互換:
  // ツール出力に厳密な形式のモニター ID（mon_ + 16 桁 hex）が含まれていればそれで紐付ける。
  it('supports legacy snapshots when the strict monitor id is in tool output', () => {
    const expected = monitor();

    expect(
      findMonitorTaskForTool(
        [expected],
        tool({
          rawOutput: 'Monitor started: watch logs (mon_0123456789abcdef)',
        }),
      ),
    ).toBe(expected);
  });

  // 【補足】タスクが別の toolUseId を明示している場合は、出力に ID があっても旧形式の
  // フォールバックで上書きしない（明示的な紐付けを優先）。
  it('does not let the legacy fallback override a conflicting tool link', () => {
    const task = monitor({ toolUseId: 'other-call' });

    expect(
      findMonitorTaskForTool(
        [task],
        tool({
          rawOutput: 'Monitor started: watch logs (mon_0123456789abcdef)',
        }),
      ),
    ).toBeUndefined();
  });
});
