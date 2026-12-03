/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { MessageBusType } from '@qwen-code/qwen-code-core/confirmation-bus/types.js';
import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StreamingState } from '../types.js';
import {
  LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS,
  useAttentionNotifications,
} from './useAttentionNotifications.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { TerminalNotification } from './useTerminalNotification.js';
import type { TrackedToolCall } from './useReactToolScheduler.js';

// 【補足】このファイルの役割: useAttentionNotifications（useAttentionNotifications.ts）の単体テスト。
// このフックは AppContainer.tsx から呼ばれ、ユーザーの対応が必要なとき（ツール承認待ち、長時間タスクの
// 完了、バックグラウンドのエージェント/ワークフローの承認待ち）に、端末がフォーカスされていなければ
// デスクトップ通知・端末ベルを出す。idle 移行時には Notification フック（ユーザー定義スクリプト）も発火する。
// 検証の観点: いつ通知する/しないか、通知メッセージの内容、設定（terminalBell / notificationMode）の反映、
// 同じ承認で何度も通知しない重複抑止。

// 【補足】実際の通知送出（OS 通知・端末シーケンス書き込み）をモックし、呼ばれた回数と引数だけを確認する。
vi.mock('../../services/notificationService.js', () => ({
  sendNotification: vi.fn(),
}));

const { sendNotification: mockedSendNotification } = await import(
  '../../services/notificationService.js'
);

// 【補足】端末ごとの通知手段（iTerm2 / kitty / Ghostty の独自シーケンス、ベル）のダミー。
// sendNotification の第 2 引数としてそのまま渡されることを検証するために使う。
const mockTerminal: TerminalNotification = {
  notifyITerm2: vi.fn(),
  notifyKitty: vi.fn(),
  notifyGhostty: vi.fn(),
  notifyBell: vi.fn(),
  writeTerminalSequence: vi.fn(() => true),
};

// 【補足】以下は設定のバリエーション。mockSettings: ベル有効（通常）、mockSettingsDisabled: ベル無効。
const mockSettings: LoadedSettings = {
  merged: {
    general: {
      terminalBell: true,
    },
  },
} as LoadedSettings;

const mockSettingsDisabled: LoadedSettings = {
  merged: {
    general: {
      terminalBell: false,
    },
  },
} as LoadedSettings;

// Approval notifications suppressed; task-completion notifications preserved.
// 承認待ちの通知は抑止し、タスク完了の通知は残す設定。
const mockSettingsTaskCompleteOnly: LoadedSettings = {
  merged: {
    general: {
      terminalBell: true,
      notificationMode: 'task-complete',
    },
  },
} as LoadedSettings;

// Explicit 'all' — same behavior as an unset notificationMode.
// 明示的な 'all' — notificationMode 未設定時と同じ動作。
const mockSettingsAllMode: LoadedSettings = {
  merged: {
    general: {
      terminalBell: true,
      notificationMode: 'all',
    },
  },
} as LoadedSettings;

// Unknown value must fall back to 'all' rather than silently disabling
// approval notifications (defensive parse in the hook).
//
// 日本語
// 未知の値は、承認通知を黙って無効にするのではなく 'all' にフォールバックしなければならない
// （フック内での防御的な解釈）。
const mockSettingsUnknownMode: LoadedSettings = {
  merged: {
    general: {
      terminalBell: true,
      notificationMode: 'garbage-value',
    },
  },
} as unknown as LoadedSettings;

describe('useAttentionNotifications', () => {
  beforeEach(() => {
    vi.mocked(mockedSendNotification).mockReset();
  });

  // 【補足】既定の props（フォーカスあり・Idle・ベル有効）でフックをマウントするヘルパー。
  // 戻り値の rerender で props を変えると「状態の遷移」を再現できる。通知は遷移を見て出すので、
  // 多くのテストは「render() で初期状態 → rerender() で変化後の状態」という 2 段階になっている。
  // Partial<Parameters<typeof f>[0]> は「関数 f の第 1 引数の型の全プロパティを省略可能にした型」。
  const render = (
    props?: Partial<Parameters<typeof useAttentionNotifications>[0]>,
  ) =>
    renderHook(({ hookProps }) => useAttentionNotifications(hookProps), {
      initialProps: {
        hookProps: {
          isFocused: true,
          streamingState: StreamingState.Idle,
          elapsedTime: 0,
          settings: mockSettings,
          terminal: mockTerminal,
          ...props,
        },
      },
    });

  // 【補足】idle 時の Notification フック（idle_prompt）実行要求をメッセージバス経由で送る際に、
  // 実行主体（owner: runtimeId / sessionId / agentId=null はメインセッション）を付けていることを確認する。
  // フックの実行側はこの owner でどのセッションから来た要求かを判別する。
  it('sends the main-session owner with idle hook notifications', () => {
    const request = vi.fn().mockResolvedValue({ success: true });
    const config = {
      getSessionId: () => 'idle-session',
      getHookSystem: () => ({ runtimeId: 'idle-runtime' }),
      getMessageBus: () => ({ request }),
      getDisableAllHooks: () => false,
    } as unknown as Config;
    render({ config });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageBusType.HOOK_EXECUTION_REQUEST,
        eventName: 'Notification',
        owner: {
          runtimeId: 'idle-runtime',
          sessionId: 'idle-session',
          agentId: null,
        },
        input: expect.objectContaining({ notification_type: 'idle_prompt' }),
      }),
      MessageBusType.HOOK_EXECUTION_RESPONSE,
    );
  });

  // 【補足】非フォーカス時に承認待ち（WaitingForConfirmation）に入ったら 1 回通知する。
  // 第 3 引数 true はベル有効（terminalBell 設定）を表す。
  it('notifies when tool approval is required while unfocused', () => {
    const { rerender } = render();

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.WaitingForConfirmation,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    expect(mockedSendNotification).toHaveBeenCalledTimes(1);
    expect(mockedSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Qwen Code' }),
      mockTerminal,
      true,
    );
  });

  // 【補足】承認待ちに入った時点ではフォーカスがあり、その後フォーカスを失った場合も通知する
  // （承認待ちのまま席を離れたユーザーに気付かせるため）。
  it('notifies when focus is lost after entering approval wait state', () => {
    const { rerender } = render({
      isFocused: true,
      streamingState: StreamingState.WaitingForConfirmation,
    });

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.WaitingForConfirmation,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    expect(mockedSendNotification).toHaveBeenCalledTimes(1);
  });

  // 【補足】閾値（LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS）を超えて応答した後、非フォーカスのまま
  // Idle に戻ったら「完了した」ことを通知する。
  it('sends a notification when a long task finishes while unfocused', () => {
    const { rerender } = render();

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.Responding,
        elapsedTime: LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS + 5,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.Idle,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    expect(mockedSendNotification).toHaveBeenCalledTimes(1);
  });

  // 【補足】ユーザーが画面を見ている（フォーカスあり）なら通知は不要。
  it('does not notify about long tasks when the CLI is focused', () => {
    const { rerender } = render();

    rerender({
      hookProps: {
        isFocused: true,
        streamingState: StreamingState.Responding,
        elapsedTime: LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS + 2,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    rerender({
      hookProps: {
        isFocused: true,
        streamingState: StreamingState.Idle,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    expect(mockedSendNotification).not.toHaveBeenCalled();
  });

  // 【補足】短い応答（5 秒）では完了通知しない。毎回通知されると煩わしいため。
  it('does not treat short responses as long tasks', () => {
    const { rerender } = render();

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.Responding,
        elapsedTime: 5,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.Idle,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    expect(mockedSendNotification).not.toHaveBeenCalled();
  });

  // 【補足】承認待ちのツール呼び出しが 1 つ特定できれば、通知文にツール名を含める。
  it('includes tool name in approval notification message', () => {
    const { rerender } = render();

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.WaitingForConfirmation,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
        pendingToolCalls: [
          { status: 'awaiting_approval', request: { name: 'Bash' } },
        ] as unknown as TrackedToolCall[],
      },
    });

    expect(mockedSendNotification).toHaveBeenCalledTimes(1);
    expect(mockedSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Qwen Code needs your permission to use Bash',
      }),
      mockTerminal,
      true,
    );
  });

  // 【補足】承認待ちのツールが見つからない場合は汎用の「入力待ち」メッセージにする。
  it('uses fallback message when no pending tool call is found', () => {
    const { rerender } = render();

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.WaitingForConfirmation,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
        pendingToolCalls: [] as TrackedToolCall[],
      },
    });

    expect(mockedSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Qwen Code is waiting for your input',
      }),
      mockTerminal,
      true,
    );
  });

  // 【補足】長時間タスク完了時の通知文は「入力待ち」の汎用メッセージであることを確認する。
  it('sends "waiting for input" message for long task completion', () => {
    const { rerender } = render();

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.Responding,
        elapsedTime: LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS + 5,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.Idle,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
      },
    });

    expect(mockedSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Qwen Code is waiting for your input',
      }),
      mockTerminal,
      true,
    );
  });

  // 【補足】設定 general.terminalBell が false なら通知自体を行わない。
  it('does not notify when terminalBell is disabled', () => {
    const { rerender } = render({
      settings: mockSettingsDisabled,
    });

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.WaitingForConfirmation,
        elapsedTime: 0,
        settings: mockSettingsDisabled,
        terminal: mockTerminal,
      },
    });

    expect(mockedSendNotification).not.toHaveBeenCalled();
  });

  // 【補足】設定 general.notificationMode（'all' | 'task-complete'）の挙動。#6898 は導入した Issue 番号。
  describe('notificationMode (#6898)', () => {
    it('suppresses approval notification when mode is task-complete', () => {
      // The whole point of the task-complete mode: users driving many tool
      // approvals in a single task no longer get an OS notification for every
      // one. The WaitingForConfirmation transition must NOT fire sendNotification.
      //
      // 日本語
      // task-complete モードの存在意義: 1 つのタスクで多数のツール承認をこなすユーザーが、
      // 承認のたびに OS 通知を受けずに済むようにすること。WaitingForConfirmation への遷移で
      // sendNotification を呼んではならない。
      const { rerender } = render({ settings: mockSettingsTaskCompleteOnly });

      rerender({
        hookProps: {
          isFocused: false,
          streamingState: StreamingState.WaitingForConfirmation,
          elapsedTime: 0,
          settings: mockSettingsTaskCompleteOnly,
          terminal: mockTerminal,
        },
      });

      expect(mockedSendNotification).not.toHaveBeenCalled();
    });

    it('still fires task-completion notification when mode is task-complete', () => {
      // task-complete only silences approvals — the long-task idle notification
      // is the one the user WANTS to keep. Guards against widening the gate.
      //
      // 日本語
      // task-complete が黙らせるのは承認通知だけ — 長時間タスク完了後の idle 通知は、ユーザーが
      // 残しておきたい通知そのものである。抑止範囲が広がりすぎないことを保証する。
      const { rerender } = render({ settings: mockSettingsTaskCompleteOnly });

      // Simulate a long streaming task followed by return to Idle while
      // unfocused, matching the LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS path.
      //
      // 日本語
      // 長いストリーミングタスクの後、非フォーカスのまま Idle に戻る状況を模擬する。
      // LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS の経路に一致させている。
      rerender({
        hookProps: {
          isFocused: false,
          streamingState: StreamingState.Responding,
          elapsedTime: LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS + 1,
          settings: mockSettingsTaskCompleteOnly,
          terminal: mockTerminal,
        },
      });
      rerender({
        hookProps: {
          isFocused: false,
          streamingState: StreamingState.Idle,
          elapsedTime: LONG_TASK_NOTIFICATION_THRESHOLD_SECONDS + 1,
          settings: mockSettingsTaskCompleteOnly,
          terminal: mockTerminal,
        },
      });

      expect(mockedSendNotification).toHaveBeenCalledTimes(1);
      expect(mockedSendNotification).toHaveBeenCalledWith(
        {
          message: 'Qwen Code is waiting for your input',
          title: 'Qwen Code',
        },
        mockTerminal,
        true,
      );
    });

    it('preserves current behavior when mode is explicitly "all"', () => {
      // Setting notificationMode: 'all' must be a no-op compared to leaving
      // it unset — same firing pattern as the pre-#6898 default.
      //
      // 日本語
      // notificationMode: 'all' を設定しても、未設定の場合と何も変わってはならない —
      // #6898 以前の既定と同じ通知パターンになる。
      const { rerender } = render({ settings: mockSettingsAllMode });

      rerender({
        hookProps: {
          isFocused: false,
          streamingState: StreamingState.WaitingForConfirmation,
          elapsedTime: 0,
          settings: mockSettingsAllMode,
          terminal: mockTerminal,
        },
      });

      expect(mockedSendNotification).toHaveBeenCalledTimes(1);
    });

    it('falls back to "all" when notificationMode is an unrecognized value', () => {
      // A legacy settings file with a typo or a future value we don't know
      // yet must not silently disable approval notifications — the user's
      // intent is unclear, so we preserve the visible (louder) behavior.
      //
      // 日本語
      // 誤字を含む古い設定ファイルや、まだ知らない将来の値によって、承認通知が黙って無効化されては
      // ならない — ユーザーの意図が不明なので、目に見える（うるさい方の）動作を維持する。
      const { rerender } = render({ settings: mockSettingsUnknownMode });

      rerender({
        hookProps: {
          isFocused: false,
          streamingState: StreamingState.WaitingForConfirmation,
          elapsedTime: 0,
          settings: mockSettingsUnknownMode,
          terminal: mockTerminal,
        },
      });

      expect(mockedSendNotification).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】フォアグラウンドのサブエージェント（agent ツール実行中の子エージェント）内で承認待ちが
  // ある場合の通知文を検証するパラメータ化テスト。`$description` には各ケースの description が入る。
  // - 1 エージェントで承認待ちが 1 つ → そのツール名を通知
  // - 1 エージェントで並列に複数 → どれか特定できないので汎用メッセージ
  // - 複数エージェントにまたがる → 汎用メッセージ
  // 完了済み（success）のツール呼び出しは承認待ちとして数えないことも、list_directory で確認している。
  it.each([
    {
      description: 'names the foreground subagent tool waiting for approval',
      awaitingToolsByAgent: [['grep_search']],
      message: 'Qwen Code needs your permission to use grep_search',
    },
    {
      description: 'uses a generic alert for parallel approvals in one agent',
      awaitingToolsByAgent: [['read_file', 'grep_search']],
      message: 'Qwen Code is waiting for your input',
    },
    {
      description: 'uses a generic alert across foreground agents',
      awaitingToolsByAgent: [['grep_search'], ['edit']],
      message: 'Qwen Code is waiting for your input',
    },
  ])('$description', ({ awaitingToolsByAgent, message }) => {
    const { rerender } = render();
    const pendingToolCalls = awaitingToolsByAgent.map((toolNames, index) => ({
      status: 'executing',
      request: { name: 'agent', callId: `agent-${index}` },
      liveOutput: {
        type: 'task_execution',
        pendingConfirmation: { type: 'info' },
        toolCalls: [
          { callId: 'done', name: 'list_directory', status: 'success' },
          ...toolNames.map((name, callIndex) => ({
            callId: `c${callIndex}`,
            name,
            status: 'awaiting_approval',
          })),
        ],
      },
    })) as unknown as TrackedToolCall[];

    rerender({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.WaitingForConfirmation,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
        pendingToolCalls,
      },
    });

    expect(mockedSendNotification).toHaveBeenCalledTimes(1);
    expect(mockedSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ message }),
      mockTerminal,
      true,
    );
  });

  // 【補足】バックグラウンドで動くエージェント/ワークフローが「保留（parked）」した承認要求の通知。
  // backgroundApprovals は { key: 一意キー, toolName, at: 保留時刻 } の配列。
  // メインのプロンプトと違い、ユーザーの画面には出ていないので、気付かせるための通知が重要になる。
  describe('background agent and workflow approvals (#16425)', () => {
    // 【補足】parked: 保留中の承認 1 件を作る。unfocused: 非フォーカス・Idle の props を作る。
    const parked = (key: string, toolName: string, at = 0) => ({
      key,
      toolName,
      at,
    });
    const unfocused = (
      backgroundApprovals: Array<ReturnType<typeof parked>>,
      overrides: Partial<Parameters<typeof useAttentionNotifications>[0]> = {},
    ) => ({
      hookProps: {
        isFocused: false,
        streamingState: StreamingState.Idle,
        elapsedTime: 0,
        settings: mockSettings,
        terminal: mockTerminal,
        backgroundApprovals,
        ...overrides,
      },
    });

    it('notifies when a background approval is parked while unfocused', () => {
      const { rerender } = render();

      rerender(unfocused([parked('workflow:ap-1', 'grep_search')]));

      expect(mockedSendNotification).toHaveBeenCalledTimes(1);
      expect(mockedSendNotification).toHaveBeenCalledWith(
        {
          message: 'Qwen Code needs your permission to use grep_search',
          title: 'Qwen Code',
        },
        mockTerminal,
        true,
      );
    });

    // 【補足】同じ承認（同じ key）に対しては 1 回だけ通知し、新しい承認が増えたらその分だけ通知する。
    // 配列オブジェクトが作り直されても key で同一性を判定する（参照比較ではない）ことの確認。
    it('notifies once per approval, and again for a new one', () => {
      const { rerender } = render();
      const first = parked('agent:a:c1', 'run_shell_command', 1);

      rerender(unfocused([first]));
      // A fresh array with the same approval is a snapshot refresh, not news.
      // 同じ承認を含む新しい配列は、スナップショットの更新にすぎず新しい知らせではない。
      rerender(unfocused([{ ...first }]));
      expect(mockedSendNotification).toHaveBeenCalledTimes(1);

      rerender(unfocused([first, parked('workflow:ap-2', 'edit', 2)]));
      expect(mockedSendNotification).toHaveBeenCalledTimes(2);
      expect(mockedSendNotification).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: 'Qwen Code needs your permission to use edit',
        }),
        mockTerminal,
        true,
      );
    });

    // 【補足】フォーカス中に保留されていた承認は、フォーカスを失った時点でまとめて（1 件ずつ）通知する。
    // 一度戻ってきて再び離れたら、もう一度通知する（メインのプロンプトと同じ振る舞い）。
    it('notifies for every parked approval when focus is lost', () => {
      const approvals = [
        parked('workflow:ap-1', 'grep_search', 1),
        parked('workflow:ap-2', 'edit', 2),
      ];
      const { rerender } = render({ backgroundApprovals: approvals });
      expect(mockedSendNotification).not.toHaveBeenCalled();

      rerender(unfocused(approvals));
      expect(mockedSendNotification).toHaveBeenCalledTimes(2);
      expect(mockedSendNotification).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          message: 'Qwen Code needs your permission to use grep_search',
        }),
        mockTerminal,
        true,
      );
      expect(mockedSendNotification).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          message: 'Qwen Code needs your permission to use edit',
        }),
        mockTerminal,
        true,
      );

      // Coming back and leaving again re-arms it, like the main prompt.
      // 戻ってきて再び離れると、メインのプロンプトと同様に通知が再び有効になる（re-arm）。
      rerender(unfocused(approvals, { isFocused: true }));
      rerender(unfocused(approvals));
      expect(mockedSendNotification).toHaveBeenCalledTimes(4);
    });

    // 【補足】メインセッションの承認待ちがある間はそちらを優先して通知し、バックグラウンドの通知は
    // メインの承認待ちが解消されるまで保留する（通知が同時に重なって分かりにくくなるのを防ぐ）。
    it('defers a background alert until the main prompt clears', () => {
      const approvals = [parked('workflow:ap-1', 'grep_search')];
      const { rerender } = render();

      rerender(
        unfocused(approvals, {
          streamingState: StreamingState.WaitingForConfirmation,
          pendingToolCalls: [
            { status: 'awaiting_approval', request: { name: 'Bash' } },
          ] as unknown as TrackedToolCall[],
        }),
      );

      expect(mockedSendNotification).toHaveBeenCalledTimes(1);
      expect(mockedSendNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Qwen Code needs your permission to use Bash',
        }),
        mockTerminal,
        true,
      );

      rerender(unfocused(approvals));
      expect(mockedSendNotification).toHaveBeenCalledTimes(2);
      expect(mockedSendNotification).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: 'Qwen Code needs your permission to use grep_search',
        }),
        mockTerminal,
        true,
      );
    });

    // 【補足】バックグラウンドの承認通知も承認通知の一種なので、task-complete モードやベル無効の設定に従う。
    it('respects notificationMode task-complete and a disabled bell', () => {
      for (const settings of [
        mockSettingsTaskCompleteOnly,
        mockSettingsDisabled,
      ]) {
        const { rerender, unmount } = render({ settings });
        rerender(
          unfocused([parked('workflow:ap-1', 'grep_search')], { settings }),
        );
        unmount();
      }

      expect(mockedSendNotification).not.toHaveBeenCalled();
    });
  });
});
