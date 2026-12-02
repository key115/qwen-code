/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktree リセット（git worktree の所有権を古いセッションから置き換え先の
// セッションへ移管する処理）でブリッジが提供する部品の検証。呼び出し元は
// packages/cli/src/serve/routes/session.ts の worktree リセットのルートで、次のメソッドを使う:
//   - setSessionResetPending / clearSessionResetPending: 移管中にプロンプトや書き込み系操作の受け付けを
//     同期的に拒否（SessionResetPendingError）する「受付バリア」の設定・解除。
//   - clearSessionWorktree: 古いセッションのメモリ上の worktree 関連付けを外す。
//   - severSessionClients: 古いセッションに残ったクライアントをすべて切り離し、アイドルクローズさせる。
// あわせて、移管前提条件の判定（セッションが静止しているか）に使われる hasActivePrompt が、
// 「保留（parked）された復元時の質問プロンプト」を実行中として数えることも検証する。
// 実装は packages/acp-bridge/src/session-control-plane.ts。
import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { InitializeResponse } from '@agentclientprotocol/sdk';
import {
  makeBridge,
  makeChannel,
  WS_A,
  WS_B,
  type ChannelHandle,
} from './internal/testUtils.js';
import {
  SessionNotFoundError,
  SessionResetPendingError,
} from './bridgeErrors.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY,
} from './bridgeTypes.js';

// 【補足】外部から resolve できる Promise（Deferred パターン）を作るヘルパー。
// 偽エージェントの session/load 応答などを任意のタイミングまで保留するのに使う。
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A child that negotiated active-work reporting (mirrors bridge.test.ts). （アクティブ作業の報告（active-work heartbeat）を取り決めた子プロセスの initialize 応答。bridge.test.ts と同じ形） */
function activeWorkInitializeResponse(): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'active-work-agent', version: '0' },
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
    },
  };
}

// 【補足】子プロセス側から「アクティブ作業のスナップショット」通知（ACTIVE_WORK_NOTIFICATION_METHOD）を送る。
// holds はセッションが保持している作業（例: バックグラウンドシェル）の一覧で、空ならアイドルクローズの候補になる。
// seq は通知の連番（古い通知を無視するために使われる【推測】）。
async function sendActiveWorkSnapshot(
  handle: ChannelHandle,
  seq: number,
  sessions: Array<{
    sessionId: string;
    holds: Array<{ category: string; id: string }>;
  }>,
): Promise<void> {
  await handle.agentConnection.extNotification(
    ACTIVE_WORK_NOTIFICATION_METHOD,
    { v: ACTIVE_WORK_HEARTBEAT_VERSION, seq, sessions },
  );
}

describe('worktree reset session transfer', () => {
  // 【補足】復元時の質問（ask_user_question）プロンプトをデーモンの整合性ゲートが保留（defer）している状態の扱い。
  describe('parked deferred restore prompt activity', () => {
    // 【補足】保留中のプロンプトは子へ未送信だが、セッション要約・ワークスペースのセッション一覧・デーモン状態スナップショットの
    // hasActivePrompt では「実行中」として報告されること、そして fireDeferredRestoreAskUserQuestionPrompt() で発火させて
    // 完了すると false に戻ること（固定フラグではなく保留状態そのものから算出されていること）を確認する。
    it('reports a parked deferred restore prompt as active in getSessionSummary', async () => {
      const handle = makeChannel({
        promptImpl: () => ({ stopReason: 'end_turn' }),
        loadSessionImpl: () => ({
          configOptions: [],
          _meta: { [DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY]: true },
        }),
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        restoreAskUserQuestion: true,
      });
      try {
        const restored = await bridge.loadSession({
          sessionId: 'reset-deferred-auq',
          workspaceCwd: WS_A,
          clientId: 'client-1',
          deferRestoreAskUserQuestionPrompt: true,
        });

        // The owner-side restore response deliberately keeps its pre-transfer
        // computation (restorePromptAdmitted || promptActive || goalTurnActive)
        // so the restore route can tell a parked prompt from a running one.
        // 日本語訳: 所有者側の復元応答は、意図的に移管前の計算式
        // （restorePromptAdmitted || promptActive || goalTurnActive）を保っている。
        // これにより、復元ルートは保留中のプロンプトと実行中のプロンプトを区別できる。
        expect(restored.hasActivePrompt).toBe(false);
        expect(handle.agent.promptCalls).toHaveLength(0);
        // The summary is the surface that must count the parked prompt as
        // in-flight: quiescence readers (reset preconditions, the Channel
        // busy probe) would otherwise relocate the session under it.
        // 日本語訳: 保留中のプロンプトを実行中として数えなければならないのは要約のほうである。
        // さもないと、静止状態を読む側（リセットの前提条件チェックや Channel のビジー確認）が、
        // プロンプトが残ったままセッションを移動させてしまう。
        expect(
          bridge.getSessionSummary(restored.sessionId).hasActivePrompt,
        ).toBe(true);
        expect(
          bridge
            .listWorkspaceSessions(WS_A)
            .find((s) => s.sessionId === restored.sessionId)?.hasActivePrompt,
        ).toBe(true);
        // The daemon status surface is what automation reads session activity
        // from; no other field on it reveals the parked prompt, so it must not
        // report the session as idle while the summary reports it active.
        // 日本語訳: デーモンの状態スナップショットは、自動化処理がセッションの活動状況を読み取る面である。
        // そこには保留中のプロンプトを示す他のフィールドが無いので、要約が実行中と報告している間に
        // アイドルと報告してはならない。
        const statusSnapshotHasActivePrompt = () =>
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === restored.sessionId)
            ?.hasActivePrompt;
        expect(statusSnapshotHasActivePrompt()).toBe(true);

        // Firing the parked prompt and letting it settle returns the summary
        // to quiescent — the parked state, not a sticky flag, drove the report.
        // 日本語訳: 保留中のプロンプトを発火させて決着させると、要約は静止状態に戻る —
        // 報告を決めていたのは固定的なフラグではなく保留状態そのものだった、ということ。
        // 【補足】`?.(...)` は任意メソッド（定義されていなければ呼ばずに undefined）を呼ぶオプショナル呼び出し。
        expect(
          bridge.fireDeferredRestoreAskUserQuestionPrompt?.(
            restored.sessionId,
            restored.clientId,
          ),
        ).toBe(true);
        await vi.waitFor(() => {
          expect(handle.agent.promptCalls).toHaveLength(1);
          expect(
            bridge.getSessionSummary(restored.sessionId).hasActivePrompt,
          ).toBe(false);
          expect(statusSnapshotHasActivePrompt()).toBe(false);
        });
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】同じセッションへの復元要求が並行した場合、後発の要求は先行（owner）の復元処理に合流（coalesce）する。
    // その合流した側（waiter）の応答では、保留中プロンプトがあるので hasActivePrompt=true になること
    // （owner 側は上のテストと同じ理由で false）を確認する。
    it('reports a parked deferred restore prompt as active to a coalesced restore waiter', async () => {
      const loadGate = deferred<void>();
      const handle = makeChannel({
        loadSessionImpl: async () => {
          await loadGate.promise;
          return {
            configOptions: [],
            _meta: { [DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY]: true },
          };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        restoreAskUserQuestion: true,
      });
      try {
        const owner = bridge.loadSession({
          sessionId: 'reset-deferred-coalesced',
          workspaceCwd: WS_A,
          clientId: 'client-1',
          deferRestoreAskUserQuestionPrompt: true,
        });
        // Same-shape restores coalesce onto the in-flight owner; the waiter
        // has no restorePromptAdmitted term of its own, so without the
        // parked-prompt term it would read the session as idle.
        // 日本語訳: 同じ形の復元要求は実行中の所有者（owner）に合流する。waiter 自身は
        // restorePromptAdmitted の項を持たないので、保留中プロンプトの項が無ければセッションを
        // アイドルと読んでしまう。
        const waiter = bridge.loadSession({
          sessionId: 'reset-deferred-coalesced',
          workspaceCwd: WS_A,
          clientId: 'client-2',
        });
        loadGate.resolve();

        const [ownerRestored, waiterRestored] = await Promise.all([
          owner,
          waiter,
        ]);
        expect(ownerRestored.hasActivePrompt).toBe(false);
        expect(waiterRestored.hasActivePrompt).toBe(true);
        expect(handle.agent.promptCalls).toHaveLength(0);
      } finally {
        await bridge.shutdown();
      }
    });
  });

  // 【補足】受付バリア（reset-pending）がプロンプト系の入口を止めることの検証。
  describe('reset-pending prompt barrier', () => {
    // 【補足】バリア設定中は sendPrompt が同期的に SessionResetPendingError を投げ、子プロセスへは何も送られないこと、
    // 解除後は通常どおり受け付けられることを確認する。
    it('throws SessionResetPendingError synchronously from sendPrompt while armed and re-admits after clear', async () => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

        // The return value reports whether a live entry exists for the id.
        // 日本語訳: 戻り値は、その ID の稼働中エントリが存在するかどうかを表す。
        expect(bridge.setSessionResetPending?.(session.sessionId)).toBe(true);

        // Admission fails closed synchronously — before the route's 202
        // contract, same as PromptQueueFullError — and nothing reaches the
        // child.
        // 日本語訳: 受け付けは同期的に安全側で失敗する（fail closed）— ルートの 202 応答の約束より前に、
        // PromptQueueFullError と同様に — そして子プロセスには何も届かない。
        // 【補足】`expect(() => ...).toThrow()` は関数を渡して同期例外を検査する書き方。
        expect(() =>
          bridge.sendPrompt(session.sessionId, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'blocked during reset' }],
          }),
        ).toThrow(SessionResetPendingError);
        expect(handle.agent.promptCalls).toHaveLength(0);

        bridge.clearSessionResetPending?.(session.sessionId);
        await expect(
          bridge.sendPrompt(session.sessionId, {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'admitted after reset completed' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        expect(handle.agent.promptCalls).toHaveLength(1);
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】アイドル中のターン途中メッセージは即座にプロンプトへ昇格するため、バリアで昇格が拒否される場合は
    // メッセージ自体も受け付けない（accepted: false、キューにも残らない）ことを確認する。
    // 受け付けたのに実行されない「宙に浮いたメッセージ」を作らないため。
    it('does not accept an idle mid-turn message it cannot start while armed', async () => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        bridge.setSessionResetPending?.(session.sessionId);

        // An idle session promotes the message into a prompt at once; when
        // the barrier refuses that prompt, the message was not taken.
        // 日本語訳: アイドルのセッションはメッセージを即座にプロンプトへ昇格させる。バリアがそのプロンプトを
        // 拒否した場合、メッセージは受け取られなかったことになる。
        expect(
          bridge.enqueueMidTurnMessage(session.sessionId, 'blocked', {
            clientId: session.clientId,
          }),
        ).toEqual({ accepted: false });
        expect(handle.agent.promptCalls).toHaveLength(0);
        expect(bridge.getMidTurnMessages(session.sessionId)).toMatchObject({
          messages: [],
        });
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】中断されたターンを再開する continueSession（信頼済みのプロンプト発生源）もバリアで止まることを確認する。
    // 子プロセスへの事前確認（sessionContinue 拡張メソッド）は行われるが、続きのプロンプトは送られない。
    // 解除後は受理され、プロンプトが 1 回送られる。
    it('blocks the trusted continueSession prompt source while armed', async () => {
      const handle = makeChannel({
        promptImpl: () => ({ stopReason: 'end_turn' }),
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionContinue) {
            return { accepted: true, interruption: 'interrupted_prompt' };
          }
          return {};
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        bridge.setSessionResetPending?.(session.sessionId);

        // continueSession admits through the same sendPrompt admission path:
        // the child-side accept/decline pre-check runs, then the barrier
        // refuses admission and no continuation turn is ever dispatched.
        // 日本語訳: continueSession は同じ sendPrompt の受け付け経路を通る: 子プロセス側の受理/辞退の
        // 事前確認は実行されるが、その後バリアが受け付けを拒否し、継続ターンは一切送出されない。
        await expect(
          bridge.continueSession(session.sessionId, {
            clientId: session.clientId,
          }),
        ).rejects.toBeInstanceOf(SessionResetPendingError);
        expect(handle.agent.extMethodCalls).toContainEqual(
          expect.objectContaining({
            method: SERVE_CONTROL_EXT_METHODS.sessionContinue,
          }),
        );
        expect(handle.agent.promptCalls).toHaveLength(0);

        bridge.clearSessionResetPending?.(session.sessionId);
        await expect(
          bridge.continueSession(session.sessionId, {
            clientId: session.clientId,
          }),
        ).resolves.toMatchObject({ accepted: true });
        await vi.waitFor(() => {
          expect(handle.agent.promptCalls).toHaveLength(1);
        });
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】稼働中エントリがまだ無いセッション ID にもバリアを張れ（戻り値 false）、後から loadSession で
    // エントリが登録されてもバリアが有効なままであることを確認する。解除は冪等（2 回呼んでも問題ない）。
    it('stays armed for an id whose entry registers after the barrier was set', async () => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        // Arming an id with no live entry returns false (no entry) but still
        // fences the id: the transfer's replacement restore registers the
        // entry later, and a prompt admitted in between would write to a
        // checkout whose ownership just moved.
        // 日本語訳: 稼働中エントリの無い ID にバリアを張ると false（エントリ無し）が返るが、その ID は
        // それでもフェンスされる: 移管処理の置き換え復元が後でエントリを登録し、その間に受け付けた
        // プロンプトは、所有権が移ったばかりのチェックアウトに書き込んでしまうため。
        expect(bridge.setSessionResetPending?.('reset-pending-restore')).toBe(
          false,
        );

        const restored = await bridge.loadSession({
          sessionId: 'reset-pending-restore',
          workspaceCwd: WS_A,
        });
        expect(() =>
          bridge.sendPrompt(restored.sessionId, {
            sessionId: restored.sessionId,
            prompt: [{ type: 'text', text: 'blocked after restore' }],
          }),
        ).toThrow(SessionResetPendingError);
        expect(handle.agent.promptCalls).toHaveLength(0);

        // Clearing is idempotent and re-admits.
        // 日本語訳: 解除は冪等で、解除後は再び受け付ける。
        bridge.clearSessionResetPending?.(restored.sessionId);
        bridge.clearSessionResetPending?.(restored.sessionId);
        await expect(
          bridge.sendPrompt(restored.sessionId, {
            sessionId: restored.sessionId,
            prompt: [{ type: 'text', text: 'admitted after clear' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
      } finally {
        await bridge.shutdown();
      }
    });
  });

  // 【補足】受付バリアがプロンプト以外の書き込み系操作も止めることの検証。
  describe('reset-pending writer barrier', () => {
    // 【補足】rewind（巻き戻し）・fork エージェント起動・branch・cd・シェルコマンド実行・メッセージグループ削除が、
    // バリア中はすべて SessionResetPendingError で拒否され、子プロセスへの拡張メソッドが一つも送られないこと、
    // 解除後は同じ rewind が受理・送出されることを確認する。
    it('fences the non-prompt writers that reach the checkout or the cwd', async () => {
      const handle = makeChannel({
        extMethodImpl: (method) => {
          if (method === SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots) {
            return {
              snapshots: [
                {
                  promptId: 'prompt-1',
                  daemonPromptId: 'daemon-reset-target',
                  turnIndex: 0,
                },
              ],
            };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.sessionRewind) {
            return { targetTurnIndex: 0, filesChanged: [], filesFailed: [] };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.sessionCd) {
            return { previousCwd: WS_A, newCwd: WS_B, warnings: [] };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.sessionForkAgent) {
            return { launched: true };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
            return { newSessionId: 'branch-1', title: 'Branch 1' };
          }
          return {};
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        sessionShellCommandEnabled: true,
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const context = { clientId: session.clientId };
        await bridge.sendPrompt(
          session.sessionId,
          {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'rewind target before reset' }],
          },
          undefined,
          { promptId: 'daemon-reset-target' },
        );
        bridge.setSessionResetPending?.(session.sessionId);

        // A rewind restores files under the session cwd, a fork agent runs its
        // tools there, a shell command executes in `effectiveCwd`, a branch
        // mutates the session's persisted history and a cd moves the session —
        // all admitted precisely in the idle state the transfer requires, so
        // all must fail closed on the barrier `sendPrompt` uses.
        // 日本語訳: rewind はセッションの cwd 配下のファイルを復元し、fork エージェントはそこでツールを実行し、
        // シェルコマンドは `effectiveCwd` で実行され、branch はセッションの永続化された履歴を書き換え、
        // cd はセッションを移動させる — いずれも移管が前提とするアイドル状態でこそ受け付けられるものなので、
        // すべて `sendPrompt` と同じバリアで安全側に失敗しなければならない。
        await expect(
          bridge.rewindSession(
            session.sessionId,
            { promptId: 'prompt-1' },
            context,
          ),
        ).rejects.toBeInstanceOf(SessionResetPendingError);
        await expect(
          bridge.launchSessionForkAgent(
            session.sessionId,
            'fork the checkout writer',
            context,
          ),
        ).rejects.toBeInstanceOf(SessionResetPendingError);
        await expect(
          bridge.branchSession(
            session.sessionId,
            { atRecordId: '11111111-1111-4111-8111-111111111111' },
            context,
          ),
        ).rejects.toBeInstanceOf(SessionResetPendingError);
        await expect(
          bridge.changeSessionCwd(session.sessionId, { path: WS_B }, context),
        ).rejects.toBeInstanceOf(SessionResetPendingError);
        await expect(
          bridge.executeShellCommand(
            session.sessionId,
            'touch written-during-transfer',
            undefined,
            context,
          ),
        ).rejects.toBeInstanceOf(SessionResetPendingError);

        await expect(
          bridge.deleteMessageGroups(
            session.sessionId,
            { snapshot: 'v1', groupIds: ['group-1'] },
            context,
          ),
        ).rejects.toBeInstanceOf(SessionResetPendingError);

        // Nothing reached the child: the refusal is at admission, not a
        // dispatched-then-failed mutation.
        // 日本語訳: 子プロセスには何も届いていない: 拒否は受け付け時点で行われており、
        // 送出してから失敗した変更ではない。
        const dispatched = handle.agent.extMethodCalls.map(
          (call) => call.method,
        );
        for (const method of [
          SERVE_STATUS_EXT_METHODS.sessionRewindSnapshots,
          SERVE_CONTROL_EXT_METHODS.sessionRewind,
          SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
          SERVE_CONTROL_EXT_METHODS.sessionBranch,
          SERVE_CONTROL_EXT_METHODS.sessionCd,
        ]) {
          expect(dispatched).not.toContain(method);
        }

        // The barrier is the only thing refusing them, and the route clears it
        // in its `finally`, so a refused writer cannot wedge past the
        // transfer: the same rewind is admitted and dispatched afterwards.
        // 日本語訳: これらを拒否しているのはバリアだけであり、ルートは `finally` でバリアを解除するので、
        // 拒否された書き込み操作が移管後まで詰まり続けることはない: 同じ rewind が後で受け付けられ送出される。
        bridge.clearSessionResetPending?.(session.sessionId);
        await expect(
          bridge.rewindSession(
            session.sessionId,
            { promptId: 'prompt-1' },
            context,
          ),
        ).resolves.toMatchObject({ targetTurnIndex: 0 });
        expect(handle.agent.extMethodCalls).toContainEqual(
          expect.objectContaining({
            method: SERVE_CONTROL_EXT_METHODS.sessionRewind,
            params: expect.objectContaining({
              sessionId: session.sessionId,
              rewindFiles: true,
            }),
          }),
        );
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】セッションの cwd で作業を開始する制御系操作（ワークフロー操作 run-saved / rerun、Goal の resume）も
    // クライアント ID なしの呼び出しを含めてバリアで拒否され、解除後は受理・送出されることを確認する。
    it('fences the control writers that start work in the session cwd', async () => {
      const handle = makeChannel({
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction) {
            return { changed: true, status: 'running', taskId: 'run-1' };
          }
          if (method === SERVE_CONTROL_EXT_METHODS.sessionGoalControl) {
            return { snapshot: { v: 2, activity: 'running', goal: null } };
          }
          return {};
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        bridge.setSessionResetPending?.(session.sessionId);

        // No client registration is needed to reach either writer: an absent
        // client-id header makes the route pass no context at all, and
        // `resolveTrustedClientId(entry, undefined)` returns without checking
        // registration. The barrier must still refuse — and for every action on
        // the method, not only the one that starts a saved workflow, because
        // `retry`/`rerun`/`resume` restart a live run through the same tool
        // registry and a goal `resume` starts a turn that never passes
        // `sendPrompt`.
        // 日本語訳: どちらの書き込み操作に到達するにもクライアント登録は不要: クライアント ID ヘッダーが無いと
        // ルートは context を一切渡さず、`resolveTrustedClientId(entry, undefined)` は登録を確認せずに返る。
        // それでもバリアは拒否しなければならない — しかも保存済みワークフローを開始するアクションだけでなく
        // このメソッドのすべてのアクションについて。`retry`/`rerun`/`resume` は同じツールレジストリを通じて
        // 稼働中の実行を再開し、Goal の `resume` は `sendPrompt` を一切通らないターンを開始するからである。
        await expect(
          bridge.controlSessionWorkflowTask(
            session.sessionId,
            'wf-1',
            'run-saved',
          ),
        ).rejects.toBeInstanceOf(SessionResetPendingError);
        await expect(
          bridge.controlSessionWorkflowTask(session.sessionId, 'wf-1', 'rerun'),
        ).rejects.toBeInstanceOf(SessionResetPendingError);
        await expect(
          bridge.controlSessionGoal(session.sessionId, {
            action: 'resume',
            expectedGoalId: 'goal-1',
            expectedRevision: 1,
          }),
        ).rejects.toBeInstanceOf(SessionResetPendingError);

        // Nothing reached the child: the refusal is at admission, not a
        // dispatched-then-failed mutation.
        // 日本語訳: 子プロセスには何も届いていない: 拒否は受け付け時点で行われており、
        // 送出してから失敗した変更ではない。
        const dispatched = handle.agent.extMethodCalls.map(
          (call) => call.method,
        );
        expect(dispatched).not.toContain(
          SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
        );
        expect(dispatched).not.toContain(
          SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
        );

        // The barrier is the only thing refusing them, and the route clears it
        // in its `finally`, so a refused control writer cannot wedge past the
        // transfer: both are admitted and dispatched afterwards.
        // 日本語訳: これらを拒否しているのはバリアだけであり、ルートは `finally` でバリアを解除するので、
        // 拒否された制御系の書き込み操作が移管後まで詰まり続けることはない: 両方とも後で受け付けられ送出される。
        const context = { clientId: session.clientId };
        bridge.clearSessionResetPending?.(session.sessionId);
        await expect(
          bridge.controlSessionWorkflowTask(
            session.sessionId,
            'wf-1',
            'run-saved',
            context,
          ),
        ).resolves.toMatchObject({ changed: true, taskId: 'run-1' });
        await expect(
          bridge.controlSessionGoal(
            session.sessionId,
            { action: 'resume', expectedGoalId: 'goal-1', expectedRevision: 1 },
            context,
          ),
        ).resolves.toMatchObject({
          snapshot: expect.objectContaining({ v: 2 }),
        });
        expect(handle.agent.extMethodCalls).toContainEqual(
          expect.objectContaining({
            method: SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
            params: expect.objectContaining({
              sessionId: session.sessionId,
              taskId: 'wf-1',
              action: 'run-saved',
            }),
          }),
        );
        expect(handle.agent.extMethodCalls).toContainEqual(
          expect.objectContaining({
            method: SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
            params: expect.objectContaining({
              sessionId: session.sessionId,
              request: expect.objectContaining({ action: 'resume' }),
            }),
          }),
        );
      } finally {
        await bridge.shutdown();
      }
    });
  });

  describe('clearSessionWorktree', () => {
    // 【補足】clearSessionWorktree() でセッション要約から worktree 関連付けが消え、セッションカタログの版番号
    // （revision。クライアントが一覧の更新を検知するのに使う）が 1 だけ上がること、関連付けが無い場合や
    // 未知の ID では何もせず版番号も上がらないことを確認する。
    it('removes the worktree association from the session summary and bumps the catalog once', async () => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const worktree = { slug: 'wt', path: '/tmp/wt', branch: 'wt-branch' };
        const session = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          worktree,
        });
        expect(bridge.getSessionSummary(session.sessionId).worktree).toEqual(
          worktree,
        );
        const v0 = bridge.getSessionCatalogVersion().revision;

        bridge.clearSessionWorktree?.(session.sessionId);
        expect(
          bridge.getSessionSummary(session.sessionId).worktree,
        ).toBeUndefined();
        expect(bridge.getSessionCatalogVersion().revision).toBe(v0 + 1);

        // No association left and unknown id: both no-ops, no further bumps.
        // 日本語訳: 関連付けが残っていない場合も未知の ID も、どちらも何もせず、版番号もそれ以上上がらない。
        bridge.clearSessionWorktree?.(session.sessionId);
        bridge.clearSessionWorktree?.('missing-session');
        expect(bridge.getSessionCatalogVersion().revision).toBe(v0 + 1);
      } finally {
        await bridge.shutdown();
      }
    });
  });

  describe('severSessionClients', () => {
    // 【補足】2 クライアントが attach しているセッションで severSessionClients() を呼ぶと、全員が切り離され、
    // 最後の切り離しで通常のアイドルクローズ（子への sessionClose）が走り、セッションが消え、
    // 空になったチャネル（子プロセス）も kill されることを確認する。戻り値 true は「切り離し完了」。
    it('detaches every registered client and lets the idle-close path remove the session', async () => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        const attacher = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(attacher.sessionId).toBe(owner.sessionId);
        expect(bridge.getSessionSummary(owner.sessionId).clientCount).toBe(2);

        const severed = await bridge.severSessionClients?.(owner.sessionId);

        // The last detach runs the natural idle-close path: the child gets
        // the ordinary sessionClose round trip, the entry leaves the
        // catalog, and the now-empty channel follows the idle policy
        // (zero-configured timeout kills it immediately in tests).
        // 日本語訳: 最後の切り離しは自然なアイドルクローズ経路を通る: 子プロセスは通常の sessionClose の
        // 往復を受け取り、エントリはカタログから外れ、空になったチャネルはアイドル時のポリシーに従う
        // （テストではタイムアウトが 0 に設定されているので即座に kill される）。
        expect(severed).toBe(true);
        expect(handle.agent.extMethodCalls).toContainEqual(
          expect.objectContaining({
            method: SERVE_CONTROL_EXT_METHODS.sessionClose,
            params: expect.objectContaining({ sessionId: owner.sessionId }),
          }),
        );
        expect(bridge.sessionCount).toBe(0);
        expect(() => bridge.getSessionSummary(owner.sessionId)).toThrow(
          SessionNotFoundError,
        );
        expect(handle.killed).toBe(true);
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】同じ clientId で再接続（2 回 attach）した場合、登録キーは 1 つだが参照カウントが 2 になる。
    // severSessionClients() が参照カウント分すべて切り離し、置き換えられた古いセッションが生き残らないことを確認する。
    it('detaches a clientId registered twice so the superseded session cannot survive', async () => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        // Reconnect shape: the client echoes the minted id, so the second
        // attach refcounts the existing registration instead of adding a key.
        // No count-based surface reveals it — clientCount counts keys, and the
        // attach ledger holds the one recorded attach (a spawn owner seeds 0).
        // 日本語訳: 再接続の形: クライアントは発行済みの ID を返送するので、2 回目の attach は新しいキーを足さずに
        // 既存の登録の参照カウントを増やす。件数ベースの表示面ではこれが見えない — clientCount はキーの数を数え、
        // attach 台帳には記録された 1 回の attach だけがある（spawn した所有者は 0 から始まる）。
        const reconnect = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          clientId: owner.clientId,
        });
        expect(reconnect.clientId).toBe(owner.clientId);
        expect(bridge.getSessionSummary(owner.sessionId).clientCount).toBe(1);
        expect(
          bridge
            .getDaemonStatusSnapshot()
            .sessions.find((s) => s.sessionId === owner.sessionId)?.attachCount,
        ).toBe(1);

        await bridge.severSessionClients?.(owner.sessionId);

        // One detach per remaining registration: the surviving refcount must
        // not hold the idle close off, or the superseded session stays live
        // and promptable after the reset route clears the barrier.
        // 日本語訳: 残っている登録ごとに 1 回ずつ切り離す: 残った参照カウントがアイドルクローズを止めてはならない。
        // さもないと、リセットのルートがバリアを解除した後も、置き換えられたセッションが稼働したまま
        // プロンプトを受け付けてしまう。
        expect(bridge.sessionCount).toBe(0);
        expect(() => bridge.getSessionSummary(owner.sessionId)).toThrow(
          SessionNotFoundError,
        );
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】未知のセッション ID では何もせず true（「エントリが無い」という終了状態は自明に満たされている）を返し、
    // 他のセッションには影響しないことを確認する。
    it('is a no-op for an unknown session id', async () => {
      const handle = makeChannel();
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

        // Nothing is registered for the id, so the reported end state (entry
        // gone) holds trivially.
        // 日本語訳: その ID には何も登録されていないので、報告される終了状態（エントリが無い）は自明に成り立つ。
        const severed = await bridge.severSessionClients?.('missing-session');

        expect(severed).toBe(true);
        expect(bridge.getSessionSummary(session.sessionId).clientCount).toBe(1);
        expect(bridge.sessionCount).toBe(1);
      } finally {
        await bridge.shutdown();
      }
    });

    // 【補足】子プロセスが作業（例: worktree 内で動く開発サーバーのバックグラウンドシェル）を保持していて、
    // 条件付きアイドルクローズ（ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM 付きの sessionClose）を拒否した場合、
    // severSessionClients() が false を返し、セッションが生き残ったことを呼び出し側が検知できることを確認する。
    it('reports a survivor when the child refuses the conditional idle close', async () => {
      const handle = makeChannel({
        initializeImpl: () => activeWorkInitializeResponse(),
        // The user is running a dev server inside the worktree: the child
        // holds a background shell and refuses the conditional close.
        // 日本語訳: ユーザーが worktree 内で開発サーバーを動かしている: 子プロセスはバックグラウンドシェルを保持し、
        // 条件付きクローズを拒否する。
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: false, holds: [{ category: 'shell', id: 'sh1' }] }
            : {},
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
      });
      try {
        const owner = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        // A fresh "no holds" snapshot so the detach path treats the session as
        // an auto-close candidate and actually asks the child: the refusal, not
        // the cache, is what defers the close.
        // 日本語訳: 新しい「保持なし」スナップショットを送り、切り離し経路がセッションを自動クローズの候補とみなして
        // 実際に子プロセスへ問い合わせるようにする: クローズを先送りさせるのはキャッシュではなく子の拒否である。
        await sendActiveWorkSnapshot(handle, 1, [
          { sessionId: owner.sessionId, holds: [] },
        ]);

        const severed = await bridge.severSessionClients?.(owner.sessionId);

        // The documented end state is not reached, and the caller must be able
        // to see that: the entry is still registered, so the superseded
        // session is alive, cwd'd inside the transferred checkout,
        // re-attachable by id and — once the route clears the barrier —
        // promptable.
        // 日本語訳: 文書化された終了状態には到達しておらず、呼び出し側はそれを知ることができなければならない:
        // エントリはまだ登録されているので、置き換えられたセッションは稼働中で、移管されたチェックアウト内に
        // cwd を持ち、ID で再 attach でき、ルートがバリアを解除すればプロンプトも受け付けてしまう。
        expect(severed).toBe(false);
        expect(handle.agent.extMethodCalls).toContainEqual(
          expect.objectContaining({
            method: SERVE_CONTROL_EXT_METHODS.sessionClose,
            params: expect.objectContaining({
              sessionId: owner.sessionId,
              [ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM]: true,
            }),
          }),
        );
        expect(bridge.sessionCount).toBe(1);
        expect(bridge.getSessionSummary(owner.sessionId).clientCount).toBe(0);
      } finally {
        await bridge.shutdown();
      }
    });
  });
});
