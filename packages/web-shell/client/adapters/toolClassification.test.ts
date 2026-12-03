import { describe, expect, it } from 'vitest';
import type { ACPToolCall } from './types';
import {
  backgroundShellTaskId,
  isActiveToolStatus,
  isBackgroundSubAgentToolCall,
} from './toolClassification';

// 【補足】このファイルの役割: toolClassification.ts のツール呼び出し判定関数のテスト。
// - isActiveToolStatus: 実行中か終了済みかの判定
// - isBackgroundSubAgentToolCall: サブエージェント呼び出しがバックグラウンド実行か
// - backgroundShellTaskId: バックグラウンドに移ったシェルのタスク ID 抽出
// これらは components/MessageList.tsx や components/messages/ToolGroup.tsx が、
// 「バックグラウンドタスク一覧に出すか」「スピナーを出すか」などの表示判断に使う。

// 【補足】toolName 'agent' の完了済みツール呼び出しを作るテスト用ファクトリ。
// args だけを差し替えて、引数の違いが判定にどう効くかを比べるのに使う。
function agentTool(args: Record<string, unknown> = {}): ACPToolCall {
  return {
    callId: 'agent-1',
    toolName: 'agent',
    args,
    status: 'completed',
  };
}

// 【補足】'running' は ACP の正式な状態名ではないが互換のため「実行中」に含める点も確認している。
describe('isActiveToolStatus', () => {
  it.each(['pending', 'in_progress', 'running'])(
    'treats %s as active',
    (status) => {
      expect(isActiveToolStatus(status)).toBe(true);
    },
  );

  it.each(['completed', 'failed'])('treats %s as terminal', (status) => {
    expect(isActiveToolStatus(status)).toBe(false);
  });
});

// 【補足】executionMode を持たない古いフレーム向けの推定（ヒューリスティック）と、
// 実行時情報（rawOutput.status / executionMode）が引数より優先されることを検証する。
describe('isBackgroundSubAgentToolCall', () => {
  // 【補足】ストリーミング中は args が未着の pending 状態がある。この段階で「引数省略 = 既定でバックグラウンド」
  // と誤判定しないよう、args が undefined なら false になることを確認する。
  it('waits for agent args before inferring the default background mode', () => {
    expect(
      isBackgroundSubAgentToolCall({
        callId: 'agent-1',
        toolName: 'agent',
        status: 'pending',
      }),
    ).toBe(false);
  });

  // 【補足】トップレベルの agent 呼び出しで run_in_background を省略した場合は、既定でバックグラウンド扱い。
  it('treats an ordinary agent as background when the flag is omitted', () => {
    expect(isBackgroundSubAgentToolCall(agentTool())).toBe(true);
  });

  it('does not infer fork background status from args alone', () => {
    // Args alone do not expose whether the runtime is interactive or headless.
    // The effective background status is covered by the rawOutput test below.
    // 日本語
    // 引数だけでは実行環境が対話型かヘッドレスかが分からない。
    // 実際にバックグラウンドで動いたかどうかは、下の rawOutput を使うテストで検証している。
    expect(
      isBackgroundSubAgentToolCall(agentTool({ subagent_type: 'fork' })),
    ).toBe(false);
  });

  it('keeps an explicit foreground agent out of the background group', () => {
    expect(
      isBackgroundSubAgentToolCall(agentTool({ run_in_background: false })),
    ).toBe(false);
  });

  // 【補足】working_dir（呼び出し側が用意した作業ディレクトリ、例: git worktree）を指定した起動や、
  // name 付きのチームメイト起動は、既定ではフォアグラウンド扱いのままであることを確認する。
  it('keeps caller-owned working_dir launches in the foreground by default', () => {
    expect(
      isBackgroundSubAgentToolCall(
        agentTool({ working_dir: '.qwen/worktrees/review' }),
      ),
    ).toBe(false);
  });

  it('does not change named teammate classification', () => {
    expect(isBackgroundSubAgentToolCall(agentTool({ name: 'reviewer' }))).toBe(
      false,
    );
  });

  // 【補足】parentToolCallId がある = 別のエージェントの中から呼ばれた入れ子の Agent 呼び出し。
  // 入れ子の場合は run_in_background: true でもトップレベルのバックグラウンド一覧には入れない。
  it.each([undefined, true])(
    'keeps nested Agent calls in the foreground when the flag is %s',
    (runInBackground) => {
      expect(
        isBackgroundSubAgentToolCall({
          ...agentTool(
            runInBackground === undefined
              ? {}
              : { run_in_background: runInBackground },
          ),
          parentToolCallId: 'parent-agent',
        }),
      ).toBe(false);
    },
  );

  // 【補足】以下 3 つは「実行時に確定した情報が、引数からの推定より優先される」ことの確認。
  // rawOutput.status === 'background' や executionMode は実際の実行モードなので最も信頼できる。
  it('trusts the runtime background status when present', () => {
    expect(
      isBackgroundSubAgentToolCall({
        ...agentTool({ run_in_background: false }),
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
    ).toBe(true);
  });

  it('trusts the runtime background execution mode over foreground args', () => {
    expect(
      isBackgroundSubAgentToolCall({
        ...agentTool({ run_in_background: false }),
        executionMode: 'background',
      }),
    ).toBe(true);
  });

  it('trusts the runtime foreground execution mode over background args', () => {
    expect(
      isBackgroundSubAgentToolCall({
        ...agentTool({ run_in_background: true }),
        executionMode: 'foreground',
      }),
    ).toBe(false);
  });
});

// 【補足】シェルの出力テキストから bg_ で始まるタスク ID を取り出す処理のテスト。
// 大文字小文字の違い、"Promoted to background:"（実行途中でバックグラウンドへ移った場合）の形式も対象。
describe('backgroundShellTaskId', () => {
  it.each([
    ['Background shell bg_1234abcd started.', 'bg_1234abcd'],
    ['background shell bg_1234abcd started.', 'bg_1234abcd'],
    ['Promoted to background: bg_abcd-1234', 'bg_abcd-1234'],
  ])('extracts the task id from %s', (rawOutput, taskId) => {
    expect(
      backgroundShellTaskId({
        callId: 'shell-1',
        toolName: 'shell',
        status: 'completed',
        rawOutput,
      }),
    ).toBe(taskId);
  });

  // 【補足】以下は誤検出を防ぐ確認: 失敗したシェル、シェル以外のツール（出力に同じ文言があっても）、
  // 文字列でない rawOutput からは ID を取り出さない。
  it('ignores failed shell calls', () => {
    expect(
      backgroundShellTaskId({
        callId: 'shell-1',
        toolName: 'shell',
        status: 'failed',
        rawOutput: 'Background shell bg_1234abcd started.',
      }),
    ).toBeUndefined();
  });

  it('ignores non-shell tool names', () => {
    expect(
      backgroundShellTaskId({
        callId: 'read-1',
        toolName: 'Read',
        status: 'completed',
        rawOutput: 'Background shell bg_1234abcd started.',
      }),
    ).toBeUndefined();
  });

  it('ignores non-string rawOutput', () => {
    expect(
      backgroundShellTaskId({
        callId: 'shell-1',
        toolName: 'shell',
        status: 'completed',
        rawOutput: { taskId: 'bg_1234abcd' },
      }),
    ).toBeUndefined();
  });
});
