/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regression tests for #10211: the initial teammate round can complete
 * (final round text + IDLE) before TeamManager.setupEventBridge attaches,
 * because spawnTeammate awaits backend.spawnAgent() first and the emitter
 * does not buffer events for late subscribers. The leader must still
 * receive the initial round's result exactly once.
 *
 * 日本語
 * #10211 の回帰テストです。spawnTeammate は先に backend.spawnAgent() の完了を待ち、イベント発行元は後から購読する相手のためにイベントを保持しません。そのため TeamManager.setupEventBridge の接続前に初回のチームメイトのラウンドが完了し、最終テキストと IDLE がすでに発行される場合があります。その場合もリーダーは初回の結果をちょうど 1 回受け取る必要があります。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { TeamCoordinationHarness } from './test-utils/coordination-harness.js';
import type { FakeAgent } from './test-utils/fake-agent.js';
import { Storage } from '../../config/storage.js';
import { AgentStatus } from '../runtime/agent-types.js';
import { AgentEventType } from '../runtime/agent-events.js';
import { TeamEventType, type MessageSentEvent } from './team-events.js';

vi.mock('../../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/storage.js')>();
  let mockGlobalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => mockGlobalDir,
      __setMockGlobalDir: (dir: string) => {
        mockGlobalDir = dir;
      },
    },
  };
});

function setMockDir(dir: string): void {
  (
    Storage as unknown as {
      __setMockGlobalDir: (d: string) => void;
    }
  ).__setMockGlobalDir(dir);
}

/** Let queued fire-and-forget coordination work settle. （完了を待たずに起動したキュー内の連携処理が落ち着くまで待ちます。） */
async function settleAsyncWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function runUntilLeaderMessages(
  h: TeamCoordinationHarness,
  expectedCount: number,
  action: () => Promise<unknown>,
) {
  const emitter = h.teamManager.getEventEmitter();
  let observedCount = 0;
  let resolveMessages!: () => void;
  const messagesSent = new Promise<void>((resolve) => {
    resolveMessages = resolve;
  });
  const onMessageSent = (event: MessageSentEvent) => {
    if (event.to !== 'leader') return;
    observedCount += 1;
    if (observedCount === expectedCount) resolveMessages();
  };
  emitter.on(TeamEventType.MESSAGE_SENT, onMessageSent);

  try {
    await action();
    await messagesSent;
    return h.teamManager.getLeaderMessages();
  } finally {
    emitter.off(TeamEventType.MESSAGE_SENT, onMessageSent);
  }
}

/** Emit one ROUND_TEXT event the way AgentCore does at the end of a turn. （ターン終了時の AgentCore と同じ方法で ROUND_TEXT イベントを 1 件発行します。） */
function emitRound(agent: FakeAgent, text: string, round = 1, thought = '') {
  agent.getEventEmitter().emit(AgentEventType.ROUND_TEXT, {
    subagentId: agent.agentId,
    round,
    text,
    thoughtText: thought,
    timestamp: Date.now(),
  });
}

/** onStart script for a pre-attach initial round: RUNNING, texts, IDLE. （接続前に終わる初回ラウンド用の onStart です。RUNNING、各テキスト、IDLE の順に通知します。） */
function initialRound(...texts: string[]) {
  return (agent: FakeAgent) => {
    agent.setStatus(AgentStatus.RUNNING);
    for (const text of texts) emitRound(agent, text);
    agent.setStatus(AgentStatus.IDLE);
  };
}

/** Exactly once: after coordination settles, no further report arrives. （結果はちょうど 1 回です。連携処理が落ち着いた後は新たな報告が届きません。） */
async function expectNoMoreReports(h: TeamCoordinationHarness) {
  await settleAsyncWork();
  expect(await h.teamManager.getLeaderMessages()).toEqual([]);
}

describe('initial teammate result before event bridge attachment (#10211)', () => {
  let harness: TeamCoordinationHarness | undefined;

  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
  });

  async function createHarness(): Promise<TeamCoordinationHarness> {
    const h = await TeamCoordinationHarness.create();
    setMockDir(h.tmpDir);
    harness = h;
    return h;
  }

  it('reports final text to the leader when the initial round completes before spawnAgent resolves', async () => {
    const h = await createHarness();

    // onStart runs inside FakeBackend.spawnAgent(), i.e. before
    // TeamManager.setupEventBridge() subscribes: final round text and IDLE
    // land while spawnAgent() is still resolving (the race from the issue).
    //
    // 日本語
    // onStart は FakeBackend.spawnAgent() の中で実行されるため、
    // TeamManager.setupEventBridge() が購読する前に最終テキストと IDLE が
    // 届きます。spawnAgent() がまだ完了していない段階で起こる、Issue にある競合です。
    const messages = await runUntilLeaderMessages(h, 1, () =>
      h.spawnTeammate('worker', { onStart: initialRound('initial result') }),
    );

    expect(messages).toEqual([
      expect.objectContaining({ from: 'worker', text: 'initial result' }),
    ]);
    await expectNoMoreReports(h);
  });

  it('does not re-report the initial result when a later round completes live', async () => {
    const h = await createHarness();

    const initialMessages = await runUntilLeaderMessages(h, 1, () =>
      h.spawnTeammate('worker', {
        onStart: initialRound('initial result'),
        onMessage: (_message, agent) => emitRound(agent, 'follow-up result', 2),
      }),
    );

    expect(initialMessages).toEqual([
      expect.objectContaining({ text: 'initial result' }),
    ]);

    const followUpMessages = await runUntilLeaderMessages(h, 1, () =>
      h.teamManager.sendMessage('worker', 'next task', 'leader'),
    );

    // The live second round reports its own text exactly once; the
    // pre-attach initial result must not be reported again.
    //
    // 日本語
    // 接続後の 2 回目のラウンドは自分のテキストをちょうど 1 回報告し、
    // 接続前の初回結果は再び報告しません。
    expect(followUpMessages).toEqual([
      expect.objectContaining({ text: 'follow-up result' }),
    ]);
    await expectNoMoreReports(h);
  });

  it('does not report anything at spawn when no round ran before the bridge attached', async () => {
    const h = await createHarness();

    // Plain spawn: IDLE at attach time but no pre-attach round text. The
    // attach-time reconciliation must not invent a report.
    //
    // 日本語
    // 通常の起動です。接続時には IDLE ですが、接続前のラウンドのテキストがないため、
    // 接続時の状態の照合で架空の報告を作ってはいけません。
    await h.spawnTeammate('worker');
    await expectNoMoreReports(h);

    // The live path still works afterwards.
    //
    // 日本語
    // その後、接続した状態での通常経路が動作することも確認します。
    const messages = await runUntilLeaderMessages(h, 1, () =>
      h.teamManager.sendMessage('worker', 'task', 'leader'),
    );
    expect(messages).toEqual([
      expect.objectContaining({
        text: expect.stringContaining(
          'completed a turn without a model-visible final answer',
        ),
      }),
    ]);
  });

  it('still reports the recovered result when the teammate sent an explicit leader message pre-attach', async () => {
    const h = await createHarness();

    // The default initialTask prompt has teammates report via
    // send_message(to: "leader"), which goes through TeamManager.sendMessage
    // synchronously (no bridge needed) and marks the sender as having
    // reported explicitly. The seed must clear that flag like the live
    // onRoundText handler does, or the replayed IDLE settlement skips the
    // recovered answer and the leader gets no automatic report at all.
    //
    // 日本語
    // 既定の initialTask プロンプトでは、チームメイトに
    // send_message(to: "leader") を使って報告させます。これは同期的に TeamManager.sendMessage を
    // 経由し、イベントの橋渡しなしで、送信元が明示的に報告した印を付けます。
    // 初期値を設定する際は、接続後の onRoundText ハンドラーと同様にその印を消去します。
    // そうしないと、IDLE を再処理した際に復元した回答を飛ばし、
    // リーダーには自動報告が 1 件も届きません。
    const messages = await runUntilLeaderMessages(h, 2, () =>
      h.spawnTeammate('worker', {
        onStart: async (agent) => {
          agent.setStatus(AgentStatus.RUNNING);
          await h.teamManager.sendMessage('leader', 'progress note', 'worker');
          emitRound(agent, 'initial result');
          agent.setStatus(AgentStatus.IDLE);
        },
      }),
    );

    expect(messages).toEqual([
      expect.objectContaining({ from: 'worker', text: 'progress note' }),
      expect.objectContaining({ from: 'worker', text: 'initial result' }),
    ]);
    // Exactly once: the explicit note plus one automatic forwarding.
    //
    // 日本語
    // 明示的な連絡に加え、自動転送がちょうど 1 件届くことを確認します。
    await expectNoMoreReports(h);
  });

  it('reports the last pre-attach round text when the round had multiple turns', async () => {
    const h = await createHarness();

    // A multi-turn pre-attach round emits several ROUND_TEXT events; the
    // recovery scan walks the history backwards so the most recent non-empty
    // visible answer wins, not the earliest one.
    //
    // 日本語
    // 接続前に複数ターンを含むラウンドでは、ROUND_TEXT が数回発行されます。
    // 復元時は履歴を末尾からさかのぼり、空でない表示対象の回答のうち
    // 最も新しいものを採用します。
    const messages = await runUntilLeaderMessages(h, 1, () =>
      h.spawnTeammate('worker', {
        onStart: initialRound('early turn answer', 'final turn answer'),
      }),
    );

    expect(messages).toEqual([
      expect.objectContaining({ from: 'worker', text: 'final turn answer' }),
    ]);
    // The earlier turn text must never be reported on its own.
    //
    // 日本語
    // 古いターンのテキストだけを別に報告してはいけません。
    await expectNoMoreReports(h);
  });

  it('never reports thought-only round text, falling back to the earlier visible answer', async () => {
    const h = await createHarness();

    // AgentCore emits ROUND_TEXT whenever roundThoughtText is non-empty, so
    // a trailing thought-only event is a reachable pre-attach shape. Recovery
    // must skip it and never surface internal reasoning as the final answer.
    //
    // 日本語
    // AgentCore は roundThoughtText が空でないと ROUND_TEXT を発行するので、
    // 接続前の最後のイベントに思考部分しかない場合もあります。復元時はそのイベントを飛ばし、
    // 内部の推論を最終回答として提示しないようにします。
    const messages = await runUntilLeaderMessages(h, 1, () =>
      h.spawnTeammate('worker', {
        onStart: (agent) => {
          agent.setStatus(AgentStatus.RUNNING);
          emitRound(agent, 'visible answer');
          emitRound(agent, '', 1, 'internal reasoning about the task');
          agent.setStatus(AgentStatus.IDLE);
        },
      }),
    );

    expect(messages).toEqual([
      expect.objectContaining({ from: 'worker', text: 'visible answer' }),
    ]);
    // Nothing else, in particular no thought content, may arrive.
    //
    // 日本語
    // それ以外の内容、とりわけ思考部分は届いてはいけません。
    await expectNoMoreReports(h);
  });
});
