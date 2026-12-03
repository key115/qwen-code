/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { act, useEffect, useRef } from 'react';
import { describe, it, expect, vi } from 'vitest';
import {
  AgentStatus,
  ApprovalMode,
  type AgentInteractive,
  type Config,
} from '@qwen-code/qwen-code-core';
import {
  AgentViewProvider,
  useAgentViewActions,
  useAgentViewState,
} from './AgentViewContext.js';

// 【補足】このファイルの役割: AgentViewContext.tsx の AgentViewProvider（メイン画面とエージェントタブの
// 切り替え、エージェント登録、エージェントごとの追加メッセージキュー）の単体テスト。
// 検証する主な内容:
//   1. Provider がチーム／Arena の in-process ブリッジ（hooks/useTeamInProcess.ts・useArenaInProcess.ts）を
//      実際にマウントしていること
//   2. タブ切り替えやエージェント解除で、埋め込みシェルのフォーカス（agentShellFocused）が解除されること
//   3. エージェントごとのメッセージキューの保存・追記・削除の正しさ（React のバッチ更新でも消えない）
//   4. FAILED 状態のエージェントにはキューを配送しない（AgentQueueFlusher のゲート）こと
// 共通パターン: Probe コンポーネント内でフックを呼び、得た actions を probeActions に退避して
// テスト本体から act() 経由で操作し、lastFrame()（Ink の最新描画結果の文字列）で状態を検証する。

/**
 * Minimal Config stub exposing only the manager-subscription surface the
 * in-process bridges touch on mount. Each bridge subscribes to its
 * manager-change callback; with no active manager they do nothing else, so
 * null getters keep the stub tiny.
 */
// 【補足】日本語訳: in-process ブリッジがマウント時に触る「マネージャー購読」部分だけを公開する最小の Config スタブ。
// 各ブリッジはマネージャー変更コールバックを購読するだけで、アクティブなマネージャーが無ければ
// 他に何もしないため、getter は null を返すだけで足りる。
function makeConfig(): Config {
  return {
    onTeamManagerChange: vi.fn(),
    getTeamManager: vi.fn(() => null),
    onArenaManagerChange: vi.fn(),
    getArenaManager: vi.fn(() => null),
  } as unknown as Config;
}

/**
 * Minimal AgentInteractive stub. The provider mounts a per-agent queue
 * flusher that derives streaming state via useAgentStreamingState, so the
 * stub must cover that surface even in storage tests. Status stays
 * undefined so the flusher never delivers here (delivery is covered by
 * AgentComposer.queuedMessages.test.tsx).
 */
// 【補足】日本語訳: 最小の AgentInteractive スタブ。Provider はエージェントごとにキュー配送役（flusher）を
// マウントし、それが useAgentStreamingState でストリーミング状態を算出するため、保存系のテストでも
// その範囲はスタブで用意する必要がある。getStatus は undefined のままにして、ここでは配送が
// 起きないようにしている（配送は AgentComposer.queuedMessages.test.tsx で検証）。
function makeInteractiveAgent(): AgentInteractive {
  return {
    getCore: () => ({
      runtimeContext: {
        getApprovalMode: () => ApprovalMode.DEFAULT,
        setApprovalMode: vi.fn(),
      },
    }),
    getStatus: () => undefined,
    getPendingApprovals: () => new Map(),
    getLastPromptTokenCount: () => 0,
    getEventEmitter: () => undefined,
    enqueueMessage: vi.fn(),
  } as unknown as AgentInteractive;
}

describe('AgentViewProvider in-process bridges', () => {
  // Regression guard. The team bridge (useTeamInProcess) was authored but
  // never mounted in the provider, so teammate TEAMMATE_JOINED events never
  // registered agent tabs and the teammate tab bar never appeared. The bug
  // shipped because nothing asserted the provider actually mounts the bridge.
  //
  // 日本語
  // 回帰防止テスト。チームブリッジ（useTeamInProcess）は実装されていたのに Provider でマウントされておらず、
  // teammate の TEAMMATE_JOINED イベントでエージェントタブが登録されず、タブバーが表示されなかった。
  // Provider が実際にブリッジをマウントしているかを検証するテストが無かったため、不具合が出荷された。
  it('mounts the team in-process bridge so teammate tabs can register', () => {
    const config = makeConfig();

    render(<AgentViewProvider config={config}>{null}</AgentViewProvider>);

    // useTeamInProcess subscribes via onTeamManagerChange in its mount effect.
    // If the provider forgets to call the hook, this is never invoked.
    // useTeamInProcess はマウント時の effect 内で onTeamManagerChange を呼んで購読する。
    // Provider がフック呼び出しを忘れると、これは一度も呼ばれない。
    expect(config.onTeamManagerChange).toHaveBeenCalled();
  });

  // 【補足】同様に Arena 用ブリッジ（useArenaInProcess）がマウントされ、onArenaManagerChange を購読することを確認する。
  it('mounts the arena in-process bridge', () => {
    const config = makeConfig();

    render(<AgentViewProvider config={config}>{null}</AgentViewProvider>);

    expect(config.onArenaManagerChange).toHaveBeenCalled();
  });

  // 【補足】埋め込みシェルにフォーカスがある状態（agentShellFocused=true）でエージェントタブを切り替えると、
  // フォーカスが false に戻ることを確認する。フォーカスが残るとキー入力がシェルに吸われ続けてしまう。
  // Probe は 1 回目の effect でエージェント登録とフォーカス設定を行い、フォーカスを検知したら switchToAgent する。
  it('clears embedded shell focus when switching agent tabs', async () => {
    const config = makeConfig();
    const interactiveAgent = makeInteractiveAgent();

    function Probe() {
      const state = useAgentViewState();
      const actions = useAgentViewActions();
      const seeded = useRef(false);

      useEffect(() => {
        if (seeded.current) return;
        seeded.current = true;
        actions.registerAgent('mate@team', interactiveAgent, 'model', 'cyan');
        actions.setAgentShellFocused(true);
      }, [actions]);

      useEffect(() => {
        if (state.agentShellFocused) {
          actions.switchToAgent('mate@team');
        }
      }, [actions, state.agentShellFocused]);

      return (
        <Text>
          {state.activeView}:{String(state.agentShellFocused)}
        </Text>
      );
    }

    const { lastFrame } = render(
      <AgentViewProvider config={config}>
        <Probe />
      </AgentViewProvider>,
    );

    // 【補足】setImmediate を何度か待ってイベントループを回し、連鎖する effect と再描画を完了させる。
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(lastFrame()).toContain('mate@team:false');
  });

  it('clears embedded shell focus when the focused agent unregisters', async () => {
    // unregisterAgent bounces activeView back to 'main' without going
    // through switchToAgent/Next/Previous — the switch resets alone never
    // run, so the view-change effect is the only reset on this path.
    // Without it a stale true would keyboard-lock the tab bar on main
    // (#9290 review). Stages are driven imperatively via act() so each
    // state change lands in its own commit (the production focus seed is
    // a keypress in a commit well after the tab switch).
    //
    // 日本語
    // unregisterAgent は switchToAgent/Next/Previous を経由せずに activeView を 'main' に戻すため、
    // 切り替え処理側のリセットは実行されず、ビュー変更を監視する effect がこの経路で唯一のリセットになる。
    // これが無いと古い true が残り、メイン画面でタブバーのキー操作がロックされてしまう（#9290 のレビュー）。
    // 各段階を act() で命令的に進め、状態変更がそれぞれ別のコミットで反映されるようにしている
    // （本番ではフォーカス設定はタブ切り替えよりずっと後のキー入力で起きるため）。
    const config = makeConfig();
    const interactiveAgent = makeInteractiveAgent();

    const probeActions: {
      registerAgent?: (
        agentId: string,
        agent: AgentInteractive,
        modelId: string,
        color: string,
      ) => void;
      switchToAgent?: (agentId: string) => void;
      setAgentShellFocused?: (focused: boolean) => void;
      unregisterAgent?: (agentId: string) => void;
    } = {};

    function Probe() {
      const state = useAgentViewState();
      const actions = useAgentViewActions();
      probeActions.registerAgent = actions.registerAgent;
      probeActions.switchToAgent = actions.switchToAgent;
      probeActions.setAgentShellFocused = actions.setAgentShellFocused;
      probeActions.unregisterAgent = actions.unregisterAgent;
      return (
        <Text>
          {state.activeView}:{String(state.agentShellFocused)}
        </Text>
      );
    }

    const { lastFrame } = render(
      <AgentViewProvider config={config}>
        <Probe />
      </AgentViewProvider>,
    );

    await act(async () => {
      probeActions.registerAgent?.('mate@team', interactiveAgent, 'm', 'c');
    });
    await act(async () => {
      probeActions.switchToAgent?.('mate@team');
    });
    expect(lastFrame()).toContain('mate@team:false');
    await act(async () => {
      probeActions.setAgentShellFocused?.(true);
    });
    expect(lastFrame()).toContain('mate@team:true');

    await act(async () => {
      probeActions.unregisterAgent?.('mate@team');
    });

    expect(lastFrame()).toContain('main:false');
  });
});

describe('AgentViewProvider per-agent message queues', () => {
  // 【補足】キューがエージェント ID ごとに独立して保存され、空にすると削除、エージェント解除でも削除されることを確認する。
  it('stores queues per agent and clears them when emptied or unregistered', async () => {
    const config = makeConfig();
    const interactiveAgent = makeInteractiveAgent();

    const probeActions: {
      registerAgent?: (
        agentId: string,
        agent: AgentInteractive,
        modelId: string,
        color: string,
      ) => void;
      unregisterAgent?: (agentId: string) => void;
      setAgentMessageQueue?: (agentId: string, queue: string[]) => void;
    } = {};

    function Probe() {
      const state = useAgentViewState();
      const actions = useAgentViewActions();
      probeActions.registerAgent = actions.registerAgent;
      probeActions.unregisterAgent = actions.unregisterAgent;
      probeActions.setAgentMessageQueue = actions.setAgentMessageQueue;
      const queueA = state.agentMessageQueues.get('agent-a') ?? [];
      const queueB = state.agentMessageQueues.get('agent-b') ?? [];
      return (
        <Text>
          a:[{queueA.join(',')}] b:[{queueB.join(',')}]
        </Text>
      );
    }

    const { lastFrame } = render(
      <AgentViewProvider config={config}>
        <Probe />
      </AgentViewProvider>,
    );

    await act(async () => {
      probeActions.setAgentMessageQueue?.('agent-a', ['m1', 'm2']);
      probeActions.setAgentMessageQueue?.('agent-b', ['x']);
    });
    expect(lastFrame()).toContain('a:[m1,m2]');
    expect(lastFrame()).toContain('b:[x]');

    // Emptying a queue removes it; other agents keep theirs.
    // キューを空にするとそのエントリは削除される。他のエージェントのキューは残る。
    await act(async () => {
      probeActions.setAgentMessageQueue?.('agent-a', []);
    });
    expect(lastFrame()).toContain('a:[]');
    expect(lastFrame()).toContain('b:[x]');

    // Unregistering an agent drops its pending queue, so a future agent
    // registered under the same id never inherits stale messages.
    //
    // 日本語
    // エージェントを登録解除すると未送信のキューも破棄されるので、後で同じ ID で登録された
    // エージェントが古いメッセージを引き継ぐことはない。
    await act(async () => {
      probeActions.registerAgent?.('agent-b', interactiveAgent, 'm', 'c');
      probeActions.unregisterAgent?.('agent-b');
    });
    expect(lastFrame()).toContain('b:[]');
  });

  // 【補足】同じ act()（= React の同一バッチ）内で 2 回追記しても両方が残ることを確認する。
  // appendToAgentMessageQueue が「描画時点の値に追記して置き換える」実装だと 2 回目が 1 回目を上書きしてしまうため、
  // 関数形式の状態更新（setState(prev => ...)）になっていることを保証する。
  it('appends queued messages without losing same-batch updates', async () => {
    const config = makeConfig();
    const interactiveAgent = makeInteractiveAgent();

    const probeActions: {
      registerAgent?: (
        agentId: string,
        agent: AgentInteractive,
        modelId: string,
        color: string,
      ) => void;
      appendToAgentMessageQueue?: (agentId: string, message: string) => void;
    } = {};

    function Probe() {
      const state = useAgentViewState();
      const actions = useAgentViewActions();
      probeActions.registerAgent = actions.registerAgent;
      probeActions.appendToAgentMessageQueue =
        actions.appendToAgentMessageQueue;
      const queue = state.agentMessageQueues.get('agent-a') ?? [];
      return <Text>a:[{queue.join(',')}]</Text>;
    }

    const { lastFrame } = render(
      <AgentViewProvider config={config}>
        <Probe />
      </AgentViewProvider>,
    );

    await act(async () => {
      probeActions.registerAgent?.('agent-a', interactiveAgent, 'm', 'c');
    });
    // Two appends dispatched before the provider re-renders must both land:
    // a render-time snapshot + replace write would keep only the second.
    //
    // 日本語
    // Provider の再描画前に送られた 2 回の追記は、両方とも反映されなければならない。
    // 描画時のスナップショットに追記して丸ごと置き換える書き方だと、2 回目しか残らない。
    await act(async () => {
      probeActions.appendToAgentMessageQueue?.('agent-a', 'first');
      probeActions.appendToAgentMessageQueue?.('agent-a', 'second');
    });

    expect(lastFrame()).toContain('a:[first,second]');
  });

  // 【補足】登録解除と追記が同じバッチで起きた場合、追記によって削除済みのキューが復活しないことを確認する。
  it('drops a same-batch append for an agent that is unregistering', async () => {
    // If an Enter-submit and unregisterAgent land in one React batch (team
    // manager detaching while the user submits), the append must not
    // resurrect the queue entry the delete just removed.
    //
    // 日本語
    // Enter による送信と unregisterAgent が同じ React バッチに入った場合（ユーザーの送信中にチームマネージャーが
    // 切り離されるなど）、追記処理が、直前の削除で消えたキューのエントリを復活させてはならない。
    const config = makeConfig();
    const interactiveAgent = makeInteractiveAgent();

    const probeActions: {
      registerAgent?: (
        agentId: string,
        agent: AgentInteractive,
        modelId: string,
        color: string,
      ) => void;
      unregisterAgent?: (agentId: string) => void;
      appendToAgentMessageQueue?: (agentId: string, message: string) => void;
    } = {};

    function Probe() {
      const state = useAgentViewState();
      const actions = useAgentViewActions();
      probeActions.registerAgent = actions.registerAgent;
      probeActions.unregisterAgent = actions.unregisterAgent;
      probeActions.appendToAgentMessageQueue =
        actions.appendToAgentMessageQueue;
      const queue = state.agentMessageQueues.get('agent-a') ?? [];
      return <Text>a:[{queue.join(',')}]</Text>;
    }

    const { lastFrame } = render(
      <AgentViewProvider config={config}>
        <Probe />
      </AgentViewProvider>,
    );

    await act(async () => {
      probeActions.registerAgent?.('agent-a', interactiveAgent, 'm', 'c');
    });
    await act(async () => {
      probeActions.unregisterAgent?.('agent-a');
      probeActions.appendToAgentMessageQueue?.('agent-a', 'orphan');
    });

    expect(lastFrame()).toContain('a:[]');
  });

  // 【補足】unregisterAll() で全エージェントを解除すると、すべてのキューが空になることを確認する。
  it('clears all queued messages when all agents unregister', async () => {
    const config = makeConfig();
    const interactiveAgent = makeInteractiveAgent();

    const probeActions: {
      registerAgent?: (
        agentId: string,
        agent: AgentInteractive,
        modelId: string,
        color: string,
      ) => void;
      appendToAgentMessageQueue?: (agentId: string, message: string) => void;
      unregisterAll?: () => void;
    } = {};

    function Probe() {
      const state = useAgentViewState();
      const actions = useAgentViewActions();
      probeActions.registerAgent = actions.registerAgent;
      probeActions.appendToAgentMessageQueue =
        actions.appendToAgentMessageQueue;
      probeActions.unregisterAll = actions.unregisterAll;
      const queue = state.agentMessageQueues.get('agent-a') ?? [];
      return <Text>a:[{queue.join(',')}]</Text>;
    }

    const { lastFrame } = render(
      <AgentViewProvider config={config}>
        <Probe />
      </AgentViewProvider>,
    );

    await act(async () => {
      probeActions.registerAgent?.('agent-a', interactiveAgent, 'm', 'c');
    });
    await act(async () => {
      probeActions.appendToAgentMessageQueue?.('agent-a', 'first');
      probeActions.appendToAgentMessageQueue?.('agent-a', 'second');
    });
    expect(lastFrame()).toContain('a:[first,second]');

    await act(async () => {
      probeActions.unregisterAll?.();
    });

    expect(lastFrame()).toContain('a:[]');
  });
});

// 【補足】AgentQueueFlusher（キュー配送役）は、エージェントが FAILED で停止したときにキューを配送せず破棄する。
// 致命的エラー・回復可能なラウンドエラーのどちらでも enqueueMessage が呼ばれないことを検証する。
describe('AgentQueueFlusher FAILED delivery gate (#10315 review)', () => {
  /**
   * Stub of an agent that has reached FAILED. `error` set models a fatal
   * failure (chat never created / run loop threw — core sets `error`, not
   * `lastRoundError`); `error` undefined models a recoverable round failure.
   */
  // 【補足】日本語訳: FAILED に到達したエージェントのスタブ。`error` を設定すると致命的な失敗
  // （チャットが作れなかった／実行ループが例外を投げた。core はこの場合 `lastRoundError` ではなく
  // `error` を設定する）を表し、`error` が undefined なら回復可能なラウンド単位の失敗を表す。
  function makeFailedAgent(error: string | undefined): AgentInteractive {
    return {
      getCore: () => ({
        runtimeContext: {
          getApprovalMode: () => ApprovalMode.DEFAULT,
          setApprovalMode: vi.fn(),
        },
      }),
      getStatus: () => AgentStatus.FAILED,
      getError: () => error,
      getLastRoundError: () => (error === undefined ? 'round boom' : undefined),
      getPendingApprovals: () => new Map(),
      getLastPromptTokenCount: () => 0,
      getEventEmitter: () => undefined,
      enqueueMessage: vi.fn(),
    } as unknown as AgentInteractive;
  }

  // 【補足】Provider と Probe を描画し、テストから操作するための probeActions を返すヘルパー。
  function renderQueuedFailedAgent() {
    const config = makeConfig();
    const probeActions: {
      registerAgent?: (
        agentId: string,
        a: AgentInteractive,
        modelId: string,
        color: string,
        modelName?: string,
      ) => void;
      setAgentMessageQueue?: (agentId: string, queue: string[]) => void;
    } = {};

    function Probe() {
      const state = useAgentViewState();
      const actions = useAgentViewActions();
      probeActions.registerAgent = actions.registerAgent;
      probeActions.setAgentMessageQueue = actions.setAgentMessageQueue;
      const queue = state.agentMessageQueues.get('agent-a') ?? [];
      return <Text>a:[{queue.join(',')}]</Text>;
    }

    const app = render(
      <AgentViewProvider config={config}>
        <Probe />
      </AgentViewProvider>,
    );
    return { app, probeActions };
  }

  // 【補足】エージェントを登録 → キューに 1 件積む → setImmediate を 2 回待って flusher の effect を走らせる。
  const seedAndQueue = async (
    probeActions: ReturnType<typeof renderQueuedFailedAgent>['probeActions'],
    agent: AgentInteractive,
  ) => {
    await act(async () => {
      probeActions.registerAgent?.('agent-a', agent, 'm', 'c', undefined);
    });
    await act(async () => {
      probeActions.setAgentMessageQueue?.('agent-a', ['queued follow-up']);
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };

  it('drops the queue without delivering when a chat-less FAILED agent (fatal error) settles', async () => {
    // Chat-creation failure: enqueueMessage would restart a loop whose
    // runOneRound early-returns on `!this.chat`, silently consuming the
    // message and settling FAILED → IDLE (erasing the failure state).
    //
    // 日本語
    // チャット作成の失敗: enqueueMessage を呼ぶと実行ループが再開するが、runOneRound は `!this.chat` で
    // 即 return するため、メッセージが黙って消費され、状態が FAILED → IDLE に落ち着いて失敗状態が消えてしまう。
    const agent = makeFailedAgent('Failed to create chat session');
    const { app, probeActions } = renderQueuedFailedAgent();
    await seedAndQueue(probeActions, agent);

    expect(agent.enqueueMessage).not.toHaveBeenCalled();
    expect(app.lastFrame()).toContain('a:[]');
  });

  it('drops the queue without delivering when a FAILED agent whose round merely errored settles', async () => {
    // Recoverable flavor (lastRoundError set, error undefined). Tempting to
    // deliver — core's unguarded enqueueMessage does restart the run loop —
    // but at the FAILED settle the backend's one-shot watcher already ran
    // releaseAgentResources (monitor routing gone) and fired the exit
    // callback, and ArenaManager discards FAILED → RUNNING, so the revived
    // round would run outside every record (core InProcessBackend.ts /
    // ArenaManager.ts).
    //
    // 日本語
    // 回復可能なケース（lastRoundError あり、error は undefined）。配送したくなるところで、実際 core の
    // ガードの無い enqueueMessage は実行ループを再開させる。しかし FAILED に落ち着いた時点で、バックエンドの
    // 一度きりの監視処理がすでに releaseAgentResources（モニターへのルーティング撤去）を実行して終了コールバックを
    // 呼んでおり、ArenaManager も FAILED → RUNNING の遷移を破棄する。そのため再開したラウンドは
    // どこにも記録されないまま動くことになる（core の InProcessBackend.ts / ArenaManager.ts 参照）。
    const agent = makeFailedAgent(undefined);
    const { app, probeActions } = renderQueuedFailedAgent();
    await seedAndQueue(probeActions, agent);

    expect(agent.enqueueMessage).not.toHaveBeenCalled();
    expect(app.lastFrame()).toContain('a:[]');
  });
});
