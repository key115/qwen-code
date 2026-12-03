/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regression tests for #10069 — a follow-up accepted and shown as queued
 * while a teammate is busy must survive teammate tab switches. The layout
 * renders AgentComposer with `key={activeView}`, so switching tabs unmounts
 * the composer; any queue held only in local component state is discarded
 * and the message is never delivered.
 *
 * Also covers #10148 -- delivery must not depend on the keyed composer
 * being mounted: queued follow-ups are flushed when the agent settles to
 * idle even while the user is on another teammate tab, and the queue is
 * dropped at every terminal status (COMPLETED/CANCELLED/FAILED — a FAILED
 * agent has already been released by the backend's one-shot terminal
 * watcher, so delivery would revive it outside ArenaManager's records;
 * see the gate in AgentViewContext).
 *
 * 日本語
 * #10069 の回帰テスト: チームメイト（エージェント）が処理中のときに受け付けられ「キュー待ち」と表示された
 * 追加メッセージ（follow-up）は、チームメイトのタブを切り替えても失われてはならない。レイアウトは
 * AgentComposer を `key={activeView}` 付きで描画するので、タブを切り替えると入力欄（composer）が
 * アンマウントされる。キューをコンポーネントのローカル状態だけで持っていると破棄され、メッセージは届かなくなる。
 *
 * #10148 もカバーする -- 配信は key 付きの composer がマウントされていることに依存してはならない:
 * ユーザーが別のチームメイトのタブにいても、エージェントがアイドルになった時点でキュー済みの追加メッセージを
 * 送り出す。また、すべての終了状態（COMPLETED/CANCELLED/FAILED）でキューは破棄される（FAILED のエージェントは
 * バックエンドの一回限りの終了監視によって既に解放されているので、配信すると ArenaManager の記録の外で
 * 復活させてしまう。AgentViewContext 内のゲート処理を参照）。
 *
 * 【補足】このファイルの役割: AgentComposer.tsx（エージェントタブの入力欄）と AgentViewContext.tsx
 * （タブ横断でキューを保持する Provider）が協調して、処理中に送られた追加メッセージを
 * 「キューに保存 → アイドルになったら agent.enqueueMessage() で 1 回だけ配信」することを検証する。
 */

import { render } from 'ink-testing-library';
import { StrictMode, useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentStatus,
  ApprovalMode,
  type AgentInteractive,
} from '@qwen-code/qwen-code-core';
import {
  AgentViewProvider,
  useAgentViewActions,
  useAgentViewState,
} from '../../contexts/AgentViewContext.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useAgentStreamingState } from '../../hooks/useAgentStreamingState.js';
import { usePreferredEditor } from '../../hooks/usePreferredEditor.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { StreamingState } from '../../types.js';
import { useTextBuffer } from '../shared/text-buffer.js';
import { AgentComposer } from './AgentComposer.js';

// Captures the onSubmit handler of the most recently rendered composer
// input so tests can submit messages without driving real keypresses.
//
// 日本語
// 最後に描画された入力欄の onSubmit ハンドラを捕まえておき、実際のキー入力を使わずにテストから
// メッセージを送信できるようにする。
const submitCapture = vi.hoisted(() => ({
  current: undefined as ((text: string) => void) | undefined,
}));

// 【補足】以下は composer が依存する Context/Hook の自動モックと、入力欄（BaseTextInput）・読み込み表示・フッターの差し替え。
// BaseTextInput の偽物は何も描画せず、受け取った onSubmit を submitCapture に保存するだけ。
vi.mock('../../contexts/ConfigContext.js');
vi.mock('../../hooks/useAgentStreamingState.js');
vi.mock('../../hooks/useKeypress.js');
vi.mock('../../hooks/usePreferredEditor.js');
vi.mock('../../hooks/useTerminalSize.js');
vi.mock('../shared/text-buffer.js');
vi.mock('../BaseTextInput.js', () => ({
  BaseTextInput: (props: { onSubmit: (text: string) => void }) => {
    submitCapture.current = props.onSubmit;
    return null;
  },
}));
vi.mock('../LoadingIndicator.js', () => ({ LoadingIndicator: () => null }));
vi.mock('./AgentFooter.js', () => ({ AgentFooter: () => null }));

// 【補足】エージェントが「応答中（処理中）」であることを表すストリーミング状態。この間に送信されたメッセージはキューに入る。
const BUSY = {
  status: AgentStatus.RUNNING,
  streamingState: StreamingState.Responding,
  isInputActive: true,
  elapsedTime: 0,
  lastPromptTokenCount: 0,
};

// 【補足】エージェントが「アイドル（待機中）」であることを表す状態。この状態で送信すると即座に配信される。
const IDLE = {
  status: AgentStatus.IDLE,
  streamingState: StreamingState.Idle,
  isInputActive: true,
  elapsedTime: 0,
  lastPromptTokenCount: 0,
};

/** （訳）Ink がスケジュール済みの effect / 状態更新を処理し終えるまで待つ。 */
// 【補足】setImmediate は Node.js のイベントループで「現在の I/O 処理の後」にコールバックを実行する関数。
// それを Promise で包んで 1 ティック待つことで、React の更新が反映された後の状態を検査できる。
/** Let ink flush scheduled effects/state updates. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

// 【補足】AgentInteractive（対話型サブエージェント。packages/core 側）の偽物。enqueueMessage が呼ばれたか
// （= メッセージが実際に配信されたか）を各テストで確認する。
function makeFakeAgent(): AgentInteractive {
  return {
    enqueueMessage: vi.fn(),
    cancelCurrentRound: vi.fn(),
    getError: vi.fn(),
    getLastRoundError: vi.fn(),
    getCore: () => ({
      modelConfig: {},
      runtimeContext: {
        getApprovalMode: () => ApprovalMode.DEFAULT,
        setApprovalMode: vi.fn(),
      },
    }),
  } as unknown as AgentInteractive;
}

describe('Agent View queued follow-ups (#10069, #10148)', () => {
  let agentA: AgentInteractive;
  let agentB: AgentInteractive;
  // 【補足】エージェントごとのストリーミング状態を保持する Map。useAgentStreamingState のモックがここを参照するので、
  // テストから set() するだけでエージェントの状態（処理中/アイドル/終了）を切り替えられる。
  const streamingByAgent = new Map<AgentInteractive, typeof IDLE>();

  // Mirrors DefaultAppLayout: AgentComposer is keyed by the active view,
  // so switching tabs unmounts and remounts the composer from scratch.
  //
  // 日本語
  // DefaultAppLayout と同じ構造: AgentComposer はアクティブなビューを key にしているので、
  // タブを切り替えると composer はアンマウントされ、ゼロから再マウントされる。
  // 【補足】Harness は初回に 2 体のエージェント（agent-a / agent-b）を AgentViewProvider に登録する。
  function Harness({ view }: { view: string }) {
    const { agents } = useAgentViewState();
    const { registerAgent } = useAgentViewActions();

    useEffect(() => {
      if (!agents.has('agent-a')) {
        registerAgent('agent-a', agentA, 'qwen', 'cyan');
      }
      if (!agents.has('agent-b')) {
        registerAgent('agent-b', agentB, 'qwen', 'blue');
      }
    }, [agents, registerAgent]);

    return agents.has(view) ? (
      <AgentComposer key={view} agentId={view} />
    ) : null;
  }

  // 【補足】StrictMode で包むのは、開発時に effect が 2 回実行される React の挙動でも二重配信しないことを確かめるため。【推測】
  const view = (name: string) => (
    <StrictMode>
      <AgentViewProvider>
        <Harness view={name} />
      </AgentViewProvider>
    </StrictMode>
  );

  // 【補足】指定したタブを開いて描画し、effect と状態更新を 2 ティック分流す。
  const renderWithView = async (name: string) => {
    const app = render(view(name));
    await tick();
    await tick();
    return app;
  };

  // 【補足】rerender でタブを切り替える（同じタブ名なら単に再描画）。
  const switchTo = async (
    app: ReturnType<typeof render>,
    name: string,
  ): Promise<void> => {
    app.rerender(view(name));
    await tick();
    await tick();
  };

  // 【補足】各テスト前にモック・キュー・エージェントを作り直し、ストリーミング状態は既定でアイドルにする。
  beforeEach(() => {
    vi.clearAllMocks();
    streamingByAgent.clear();
    submitCapture.current = undefined;
    agentA = makeFakeAgent();
    agentB = makeFakeAgent();

    vi.mocked(useConfig).mockReturnValue({
      getContentGeneratorConfig: () => undefined,
    } as never);
    vi.mocked(usePreferredEditor).mockReturnValue(undefined);
    vi.mocked(useTerminalSize).mockReturnValue({ columns: 80, rows: 24 });
    vi.mocked(useTextBuffer).mockReturnValue({
      text: '',
      allVisualLines: [''],
      visualCursor: [0, 0],
    } as never);
    vi.mocked(useAgentStreamingState).mockImplementation(
      (agent: AgentInteractive | undefined) =>
        (agent && streamingByAgent.get(agent)) || IDLE,
    );
  });

  // 【補足】処理中に送ったメッセージがキュー表示され、タブを往復しても残り、アイドルになったら 1 回だけ配信されることを確認。
  it('keeps a queued follow-up across tab switches and delivers it exactly once', async () => {
    streamingByAgent.set(agentA, BUSY);
    const app = await renderWithView('agent-a');

    // Submit while agent-a is busy — accepted and shown as queued.
    // 訳: agent-a が処理中に送信する — 受け付けられ、キュー待ちとして表示される。
    expect(submitCapture.current).toBeDefined();
    submitCapture.current!('follow-up for later');
    await switchTo(app, 'agent-a');
    expect(app.lastFrame()).toContain('follow-up for later');
    expect(agentA.enqueueMessage).not.toHaveBeenCalled();

    // Switch to teammate B, then back to A (layout key remounts composer).
    // 訳: チームメイト B に切り替えてから A に戻る（レイアウトの key により composer が再マウントされる）。
    await switchTo(app, 'agent-b');
    await switchTo(app, 'agent-a');

    // The accepted message must still be queued for agent-a.
    // 訳: 受け付けたメッセージは agent-a 用のキューにまだ残っていなければならない。
    expect(app.lastFrame()).toContain('follow-up for later');
    expect(agentA.enqueueMessage).not.toHaveBeenCalled();

    // Agent-a settles to idle — the queued message is delivered once.
    // 訳: agent-a がアイドルになる — キューのメッセージが 1 回だけ配信される。
    streamingByAgent.set(agentA, IDLE);
    await switchTo(app, 'agent-a');
    expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(agentA.enqueueMessage).toHaveBeenCalledWith('follow-up for later');
    expect(app.lastFrame()).not.toContain('follow-up for later');

    // A later re-render must not re-deliver the message.
    // 訳: その後に再描画しても、メッセージを再配信してはならない。
    await switchTo(app, 'agent-a');
    expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】ユーザーが別タブ（B）にいる間に A がアイドルになっても、A のタブに戻るのを待たずに配信されることを確認。
  it('delivers queued follow-ups while the user is on another tab (#10148)', async () => {
    streamingByAgent.set(agentA, BUSY);
    const app = await renderWithView('agent-a');

    submitCapture.current!('follow-up while away');
    await switchTo(app, 'agent-a');
    expect(app.lastFrame()).toContain('follow-up while away');

    // The user keeps working on teammate B while A finishes its round.
    // 訳: A が処理を終える間、ユーザーはチームメイト B で作業を続けている。
    await switchTo(app, 'agent-b');
    streamingByAgent.set(agentA, IDLE);
    await switchTo(app, 'agent-b');

    // Delivery must not wait for the user to revisit A's tab: A's composer
    // is unmounted here, only the provider persists (#10148).
    //
    // 日本語
    // 配信はユーザーが A のタブを再訪するのを待ってはならない: ここでは A の composer はアンマウントされており、
    // 残っているのは Provider だけ（#10148）。
    expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(agentA.enqueueMessage).toHaveBeenCalledWith('follow-up while away');

    // Revisiting A later must not re-deliver.
    // 訳: 後で A を再訪しても再配信してはならない。
    await switchTo(app, 'agent-a');
    expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(app.lastFrame()).not.toContain('follow-up while away');
  });

  // Every terminal status is terminal for delivery. For FAILED in
  // particular: the backend has already released the agent's resources at
  // the FAILED settle (core InProcessBackend.ts) and ArenaManager discards
  // FAILED → RUNNING, so the queued follow-ups must be dropped, not
  // delivered to a revived round nobody records.
  //
  // 日本語
  // すべての終了状態は配信にとっても「終わり」である。特に FAILED について: バックエンドは FAILED で確定した時点で
  // エージェントのリソースを既に解放しており（core の InProcessBackend.ts）、ArenaManager は FAILED → RUNNING
  // の遷移を捨てる。そのためキュー済みの追加メッセージは、誰も記録しない復活したラウンドに配信するのではなく、
  // 破棄しなければならない。
  // 【補足】delivered はすべて false。$status はテスト名に status の値を埋め込む vitest の書式。
  it.each([
    { status: AgentStatus.COMPLETED, delivered: false },
    { status: AgentStatus.CANCELLED, delivered: false },
    { status: AgentStatus.FAILED, delivered: false },
  ])(
    'handles the queue when the agent reaches $status (#10148)',
    async ({ status, delivered }) => {
      streamingByAgent.set(agentA, BUSY);
      const app = await renderWithView('agent-a');

      submitCapture.current!('queued at terminal');
      await switchTo(app, 'agent-a');
      expect(app.lastFrame()).toContain('queued at terminal');

      // The agent reaches the terminal status while the user is on B.
      // 訳: ユーザーが B にいる間に、エージェントが終了状態に達する。
      await switchTo(app, 'agent-b');
      streamingByAgent.set(agentA, {
        status,
        streamingState: StreamingState.Idle,
        isInputActive: false,
        elapsedTime: 0,
        lastPromptTokenCount: 0,
      });
      await switchTo(app, 'agent-b');

      if (delivered) {
        expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
        expect(agentA.enqueueMessage).toHaveBeenCalledWith(
          'queued at terminal',
        );
      } else {
        expect(agentA.enqueueMessage).not.toHaveBeenCalled();
      }

      // Either way the queue is cleared — no permanent "queued" display.
      // 訳: いずれにせよキューはクリアされる — 「キュー待ち」表示がずっと残ることはない。
      await switchTo(app, 'agent-a');
      expect(app.lastFrame()).not.toContain('queued at terminal');
      expect(agentA.enqueueMessage).toHaveBeenCalledTimes(delivered ? 1 : 0);
    },
  );

  // 【補足】複数の追加メッセージがキューにあると、改行で連結した 1 つのプロンプトとしてまとめて配信されることを確認。
  it('joins multiple queued follow-ups into one prompt after a tab switch', async () => {
    streamingByAgent.set(agentA, BUSY);
    const app = await renderWithView('agent-a');

    submitCapture.current!('first follow-up');
    await switchTo(app, 'agent-a');
    submitCapture.current!('second follow-up');
    await switchTo(app, 'agent-a');
    expect(app.lastFrame()).toContain('first follow-up');
    expect(app.lastFrame()).toContain('second follow-up');

    await switchTo(app, 'agent-b');
    await switchTo(app, 'agent-a');

    streamingByAgent.set(agentA, IDLE);
    await switchTo(app, 'agent-a');
    expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(agentA.enqueueMessage).toHaveBeenCalledWith(
      'first follow-up\nsecond follow-up',
    );
  });

  // 【補足】再描画を挟まずに 2 回送信しても（同じバッチ内）、2 つ目が 1 つ目を上書きせず両方キューに残ることを確認。
  it('keeps both submits when two land in one batch while busy', async () => {
    streamingByAgent.set(agentA, BUSY);
    const app = await renderWithView('agent-a');

    // Two submits dispatched before the composer re-renders (e.g. two Enter
    // presses in one stdin chunk): the second must not replace the first.
    //
    // 日本語
    // composer が再描画される前に 2 回の送信が発行される（例: 1 つの stdin チャンクに Enter が 2 回含まれる）。
    // 2 つ目が 1 つ目を置き換えてはならない。
    // 【補足】状態更新を「前の値を上書き」で書くと 2 つ目が 1 つ目を消してしまうため、関数形式の更新が必要になる典型例。
    submitCapture.current!('same-batch one');
    submitCapture.current!('same-batch two');
    await switchTo(app, 'agent-a');

    expect(app.lastFrame()).toContain('same-batch one');
    expect(app.lastFrame()).toContain('same-batch two');

    streamingByAgent.set(agentA, IDLE);
    await switchTo(app, 'agent-a');
    expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(agentA.enqueueMessage).toHaveBeenCalledWith(
      'same-batch one\nsame-batch two',
    );
  });

  // 【補足】チームメイトがアイドルなら、キューを経由せず即座に配信され、キュー待ち表示も出ないことを確認。
  it('still enqueues immediately when the teammate is idle', async () => {
    streamingByAgent.set(agentA, IDLE);
    const app = await renderWithView('agent-a');

    submitCapture.current!('hello');
    await switchTo(app, 'agent-a');
    expect(agentA.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(agentA.enqueueMessage).toHaveBeenCalledWith('hello');
    expect(app.lastFrame()).not.toContain('hello');
  });
});
