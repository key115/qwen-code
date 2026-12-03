/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regression suite for #13847: a Harness crash inside a batch with no
 * Runtime work must not permanently block the lead Session.
 *
 * A background `agent` launch is a journal-only commit: `startChildRun`
 * writes the child run record, but the Turn commits no checkpoint naming
 * the batch — `commitAwaitRuntimeBatch` runs only when `bindings.length`
 * is non-zero (hosted-workspace-tool-turn.ts), and the agent-wait
 * checkpoint of #13769 covers foreground waits only. A crash after
 * `startChildRun` commits and before the Turn's next checkpoint therefore
 * parks the Turn at a model-start phase (`model_output_committed` in
 * `default` approval mode, `before_model` in `yolo` — and, where no wait
 * ever checkpointed the Turn, a runnable checkpoint that names no Turn).
 *
 * Before the fix the real takeover path `recoverHostedRuntimeTurn`
 * declined that park (`model_start`, or `unresolved_after_settle` when
 * the checkpoint never bound the Turn), forever: the coordinator ended
 * the Turn `managed_runtime_recovery_blocked`, the input stayed
 * unsettled, and every later load of the lead answered 409
 * `hosted_turn_recovery_required`. The fix settles instead: the journal
 * proves the open round holds only journal-only calls, so the takeover
 * answers the owed calls by their own evidence (the committed
 * `startChildRun` as started, never as never run), writes the Turn's
 * cancelled terminal so the input settles, and answers `inapplicable` —
 * the pre-G3 "no Runtime work owed" the plain attach already pays.
 *
 * Each arm below drives ONLY production modules (local journal store,
 * `createManagedHarnessHandle`, `HostedChildAgentSession.admit` — the
 * real `startChildRun` commit — and `recoverHostedRuntimeTurn` — the
 * real takeover classification), staging the exact durable state the
 * physical rig produced. The pins assert the crash state, the settle's
 * durable consequences, and the takeover's outcome on every repeated
 * redrive.
 *
 * 日本語
 * #13847 の回帰テストスイート: Runtime（ワーカー）側の作業を含まないバッチの途中で
 * Harness（ターン実行エンジン）がクラッシュしても、リード Session を恒久的に
 * ブロックしてはならない。
 *
 * バックグラウンド `agent` の起動はジャーナルへのコミットだけで完結する
 * （journal-only）: `startChildRun` は child_run レコードを書くが、Turn はそのバッチを
 * 指すチェックポイントをコミットしない。`commitAwaitRuntimeBatch` が走るのは
 * `bindings.length` が 0 でないときだけ（hosted-workspace-tool-turn.ts）であり、
 * #13769 の agent-wait チェックポイントはフォアグラウンドの待機しか対象にしない。
 * そのため `startChildRun` のコミット後、Turn の次のチェックポイント前にクラッシュすると、
 * Turn はモデル開始フェーズに留まる（`default` 承認モードでは `model_output_committed`、
 * `yolo` では `before_model`。さらに待機が一度も Turn をチェックポイントしていなければ、
 * Turn を指さない runnable チェックポイント）。
 *
 * 修正前は、本物の引き継ぎ（takeover）経路 `recoverHostedRuntimeTurn` がこの停留状態を
 * 拒否（`model_start`、またはチェックポイントが Turn に束縛されていなければ
 * `unresolved_after_settle`）し続けた。コーディネーターは Turn を
 * `managed_runtime_recovery_blocked` で終了し、入力は未確定のまま残り、以後リードを
 * ロードするたびに 409 `hosted_turn_recovery_required` が返った。修正では代わりに確定
 * （settle）させる: 開いているラウンドに journal-only の呼び出ししかないことを
 * ジャーナルが証明するので、引き継ぎ処理は未回答の呼び出しにそれぞれの証拠に基づいて
 * 回答し（コミット済みの `startChildRun` は「開始済み」とし、「一度も実行されていない」
 * とは決して言わない）、入力が確定するよう Turn のキャンセル終端を書き込み、
 * `inapplicable`（G3 以前の「Runtime 作業の負債なし」、通常の attach が既に返す値）を返す。
 *
 * 以下の各ケースは本番モジュールだけを動かす（ローカルジャーナルストア、
 * `createManagedHarnessHandle`、`HostedChildAgentSession.admit` = 本物の
 * `startChildRun` コミット、`recoverHostedRuntimeTurn` = 本物の引き継ぎ判定）。
 * 実機検証で生じた永続状態をそのまま再現し、クラッシュ状態・確定処理の永続的な結果・
 * 繰り返し再駆動（redrive）したときの引き継ぎ結果を固定（pin）する。
 *
 * 【補足】このファイルの役割: packages/cli/src/serve/hosted-runtime-recovery.ts の
 * recoverHostedRuntimeTurn() に対する回帰テスト。テストの基本形は
 * 「open('boot-1', true) で新規セッションを作りクラッシュ直前の状態を作って close →
 * open('boot-2', false) で別ワーカーとして開き直す（= 再起動後の代替 Harness）→
 * takeover() で回復させ結果を検証」。正常に確定できるケース（default / yolo / initial /
 * unbound / plan approval）と、証拠が足りず拒否を維持すべきケース（write_file、
 * 必要な funnel が無い agent / workflow / task_create / team_plan_approval）を両方持つ。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import { recoverHostedRuntimeTurn } from './hosted-runtime-recovery.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedTeamSession } from './hosted-team-session.js';
import {
  commitHostedFileHistory,
  readHostedFileHistory,
} from './hosted-file-history.js';
import { HARNESS_MODEL_START_PHASES } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';

// 【補足】固定 ID。PROMPT_ID は入力 ID と Turn ID を兼ね、CHILD_RUN_ID は
// 「<プロンプト ID>:<関数呼び出し ID>」形式の子エージェント実行 ID、ACTION_ID は承認待ちの
// リクエスト ID。
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';
const CHILD_RUN_ID = `${PROMPT_ID}:call-1`;
const ACTION_ID = '77777777-7777-4777-8777-777777777777';
const DIGEST = 'a'.repeat(64);

describe('hosted background launch recovery (#13847)', () => {
  let root: string;

  // 【補足】各テストの前にプロセス全体で共有されるディスパッチゲートをリセットし、
  // 一時ディレクトリを作る。テスト間で状態が漏れないようにするため。
  beforeEach(async () => {
    resetManagedRuntimeDispatchGatesForTest();
    root = await mkdtemp(path.join(tmpdir(), 'hosted-bg-launch-recovery-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】同じディレクトリ上のマネージドセッションを開くヘルパー。
  // create=true なら定義・ルートスナップショットを公開して新規作成（requireNew）、
  // false なら既存ジャーナルを読み直して再オープンする。workerId を変える
  // （'boot-1' → 'boot-2'）ことで「別プロセスが引き継いだ」状況を表す。
  async function open(workerId: string, create: boolean) {
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resourceStore = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const refs = create
      ? {
          definitionRef: await resourceStore.publish(
            'managed-definition',
            Buffer.from(
              JSON.stringify({
                engine: 'managed',
                sessionId: SESSION_ID,
                toolProfile: 'hosted-workspace-files/1',
              }),
            ),
          ),
          rootSnapshotRef: await resourceStore.publish(
            'managed-root',
            Buffer.from(JSON.stringify({ cwd: root })),
          ),
          createdBy: 'hosted-harness',
        }
      : undefined;
    return openManagedSession({
      runtimeBaseDir: root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey,
      cwd: root,
      version: 'hosted-harness/1',
      workerId,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore,
      ...(refs ? { create: refs, requireNew: true } : {}),
    });
  }

  // 【補足】ユーザー入力を 1 件受け付けさせる（submitInput）。入力本体と受付情報を
  // resources に保存し、その参照を付けて authority にコミットする。これで
  // 'input.accepted' イベントが立ち、Turn が始まる前提ができる。
  async function submitTurn(session: ManagedSession): Promise<void> {
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(
        JSON.stringify([{ type: 'text', text: 'launch a background agent' }]),
      ),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
  }

  /** The real `startChildRun` commit of the H4b background launch. （H4b のバックグラウンド起動が行う本物の `startChildRun` コミット） */
  // 【補足】HostedChildAgentSession.admit() を直接呼び、child_run レコードを
  // リビジョン 1（execution='intent'）で書き込む。これが「ジャーナルにだけ残る作業」。
  async function admitBackgroundLaunch(session: ManagedSession): Promise<void> {
    const authority = session.authority;
    const children = new HostedChildAgentSession(
      { authority, resources: session.resources },
      authority.sessionHeader.sessionKey,
    );
    await children.admit({
      childRunId: CHILD_RUN_ID,
      ownerScopeId: SESSION_ID,
      rootSessionId: SESSION_ID,
      completion: 'sent',
      description: 'investigate the flaky test',
      prompt: 'reproduce the flake and report',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-files/1',
        definitionRevision: 1,
        definitionDigest: authority.sessionHeader.definitionRef.digest,
      },
      workspaceMode: 'shared',
      workingDirectory: '.',
      executionCallId: CHILD_RUN_ID,
    });
  }

  /**
   * Drives a fresh session into the crash window of the `default` approval
   * mode arm: the batch's launch waited on approval (`await_action`), the
   * approval was granted, `resolveDurableWait` parked the Turn at
   * `model_output_committed`, `startChildRun` committed, and the owner died
   * before the Turn's next checkpoint.
   *
   * 日本語
   * 新しいセッションを `default` 承認モードのクラッシュ窓まで進める: バッチの起動は
   * 承認待ち（`await_action`）になり、承認が下り、`resolveDurableWait` が Turn を
   * `model_output_committed` に停留させ、`startChildRun` がコミットされ、
   * 所有者が Turn の次のチェックポイント前に死んだ状態。
   * 【補足】手順: 1) 入力受付 → 2) ensureRunnable → 3) assistant の関数呼び出し
   * （agent, background:true）をトランスクリプトに書く → 4) 承認待ちを永続化
   * （commitDurableWait）→ 5) 'allow' で resolveAction → 6) resolveDurableWait →
   * 7) admitBackgroundLaunch → 8) close（クラッシュ相当）。
   * withPendingHistory=true ならファイル履歴に未完了 Turn の印も残す。
   */
  async function crashAfterStartChildRunModelOutput(
    options: { withPendingHistory?: boolean } = {},
  ): Promise<void> {
    const session = await open('boot-1', true);
    try {
      const harness = createManagedHarnessHandle(session);
      await submitTurn(session);
      await harness.ensureRunnable();
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'agent',
                args: {
                  description: 'investigate the flaky test',
                  prompt: 'reproduce the flake and report',
                  background: true,
                },
              },
            },
          ],
        },
      });
      await harness.commitDurableWait(
        {
          requestId: ACTION_ID,
          kind: 'execute',
          source: 'tool_call',
          optionsRef: await session.resources.publish(
            'managed-action-options',
            Buffer.from(
              JSON.stringify({
                v: 3,
                requestId: ACTION_ID,
                turnId: PROMPT_ID,
                functionCallId: 'call-1',
                toolName: 'child_agent',
                policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
                inputRevision: 1,
                createdAt: Date.now() - 20_000,
                expiresAt: Date.now() + 3_600_000,
                options: [
                  { id: 'allow', label: 'Allow once' },
                  { id: 'deny', label: 'Deny' },
                ],
              }),
            ),
          ),
          inputRevision: 'rev-1',
          invocationRef: await session.resources.publish(
            'managed-invocation',
            Buffer.from('{"toolCallId":"call-1"}', 'utf8'),
          ),
          attemptId: 'att-1',
          routeRef: await session.resources.publish(
            'managed-route',
            Buffer.from('{"model":"qwen3-coder-plus"}', 'utf8'),
          ),
        },
        { turnId: PROMPT_ID, promptId: PROMPT_ID },
      );
      // The user allowed the launch; the wait resolves and parks the Turn
      // exactly where the physical pass found it: `model_output_committed`.
      //
      // 日本語
      // ユーザーが起動を許可したので待機が解決し、実機検証で見つかったのと同じ位置
      // `model_output_committed` に Turn が停留する。
      const decisionRef = await session.resources.publish(
        'managed-decision',
        Buffer.from('{"optionId":"allow"}', 'utf8'),
      );
      await session.authority.resolveAction(
        {
          operation: 'resolveAction',
          commandId: `resolveAction:${ACTION_ID}:decided`,
          sessionKey: session.authority.sessionHeader.sessionKey,
          contentDigest: decisionRef.digest,
        },
        { requestId: ACTION_ID, state: 'decided', decisionRef },
      );
      const resolved = await harness.resolveDurableWait();
      expect(resolved?.continuation.phase).toBe('model_output_committed');
      // The crash window: the background launch's `startChildRun` commit
      // lands as a journal-only write. No Runtime bindings exist, so the
      // Turn commits no `await_runtime` batch checkpoint; a background
      // launch takes no agent-wait checkpoint either (#13769 is
      // foreground-only).
      //
      // 日本語
      // クラッシュ窓: バックグラウンド起動の `startChildRun` コミットはジャーナルだけへの
      // 書き込みとして入る。Runtime への束縛（binding）が無いので Turn は `await_runtime`
      // バッチのチェックポイントをコミットせず、バックグラウンド起動は agent-wait
      // チェックポイントも取らない（#13769 はフォアグラウンド専用）。
      await admitBackgroundLaunch(session);
      if (options.withPendingHistory) {
        // The dead Turn's file-history marker dies with its Harness:
        // kept snapshots, owed marker — the thing the settle must clear.
        //
        // 日本語
        // 死んだ Turn のファイル履歴マーカーは Harness と一緒に取り残される:
        // スナップショットは残り、マーカーは未処理のまま。確定処理が消すべき対象。
        // 【補足】pendingTurn が残ると、そのセッションのファイル巻き戻し（undo）系の
        // 処理が「まだ進行中の Turn がある」と誤認する。
        await commitHostedFileHistory(session, {
          schemaVersion: 1,
          state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
          pendingTurn: PROMPT_ID,
          pendingUndo: null,
        });
      }
    } finally {
      // The Harness dies here: no detach, no settle, no further checkpoint.
      // ここで Harness が死ぬ: detach も確定も、それ以上のチェックポイントも無い。
      await session.close();
    }
  }

  /**
   * The `yolo` shape: no approval wait checkpoints the Turn, so the batch
   * runs at `before_model`; `startChildRun` commits; the owner dies.
   *
   * 日本語
   * `yolo`（承認なし自動実行）モードの形: 承認待ちが Turn をチェックポイントしないので
   * バッチは `before_model` で走り、`startChildRun` がコミットされ、所有者が死ぬ。
   */
  async function crashAfterStartChildRunYolo(): Promise<void> {
    const session = await open('boot-1', true);
    try {
      const harness = createManagedHarnessHandle(session);
      await submitTurn(session);
      await harness.ensureRunnable();
      // The turn engine binds the turn identity when the model round starts.
      // ターンエンジンはモデルラウンドの開始時に Turn の識別子を束縛する。
      await harness.adoptPreparedContinuation(PROMPT_ID);
      const authorization = await session.authority.harnessRunAuthorization();
      if (authorization.status !== 'runnable')
        throw new Error('the yolo arm must park runnable');
      expect(authorization.checkpoint.continuation.phase).toBe('before_model');
      // The batch's own assistant round is durable exactly as the default
      // arm's: its call is the one the settle must answer as started.
      //
      // 日本語
      // バッチ自身の assistant ラウンドは default の場合とまったく同じく永続化される。
      // その呼び出しこそ、確定処理が「開始済み」と回答すべきもの。
      await session.sink.write({
        uuid: 'assistant-yolo-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'agent',
                args: {
                  description: 'investigate the flaky test',
                  prompt: 'reproduce the flake and report',
                  background: true,
                },
              },
            },
          ],
        },
      });
      await admitBackgroundLaunch(session);
    } finally {
      await session.close();
    }
  }

  /** Pins the durable crash state every arm stages. （各ケースが作るクラッシュ時の永続状態を固定検証する） */
  // 【補足】回復前の前提条件チェック。runnable なチェックポイントがモデル開始フェーズに
  // あること、child_run がリビジョン 1・execution='intent'（未 dispatch・未 attach・結果なし）
  // であること、入力がまだ未確定であることを確認する。前提が崩れていると、後続の
  // 「確定できた」という検証が意味を失うため。
  async function expectCrashState(
    replacement: ManagedSession,
    phase: string,
    expectedTurnId: string | null = PROMPT_ID,
  ): Promise<void> {
    const authority = replacement.authority;
    const authorization = await authority.harnessRunAuthorization();
    if (authorization.status !== 'runnable')
      throw new Error(
        `the crashed park must read runnable, got ${authorization.status}`,
      );
    const checkpoint = authorization.checkpoint;
    expect(checkpoint.continuation.phase).toBe(phase);
    expect(HARNESS_MODEL_START_PHASES.has(checkpoint.continuation.phase)).toBe(
      true,
    );
    expect(checkpoint.identity.turnId).toBe(expectedTurnId);
    // The `startChildRun` journal write is durable: one child_run row at
    // revision 1 (`planned`), never dispatched, never attached, no result.
    //
    // 日本語
    // `startChildRun` のジャーナル書き込みは永続化済み: child_run 行がリビジョン 1
    // （`planned`）で 1 件あり、dispatch も attach もされておらず、結果も無い。
    const childRun = authority.extensionRecord('child_run', CHILD_RUN_ID);
    expect(childRun?.revision).toBe(1);
    const parsed = new HostedChildAgentSession(
      { authority, resources: replacement.resources },
      authority.sessionHeader.sessionKey,
    ).record(CHILD_RUN_ID);
    expect(parsed?.run.execution).toBe('intent');
    expect(parsed?.childSessionId).toBeNull();
    expect(parsed?.resultRef).toBeNull();
    // The Turn's input is still unsettled at crash time — the predicate
    // of the load route's `load refused (unsettled_input)` refusal.
    //
    // 日本語
    // クラッシュ時点で Turn の入力はまだ未確定。これはロード経路が
    // `load refused (unsettled_input)` で拒否する条件そのもの。
    expect(await unsettledTurnIds(replacement)).toContain(PROMPT_ID);
  }

  /** The load route's own unsettled-input predicate, re-derived. （ロード経路が使う未確定入力の判定を、テスト側で再導出したもの） */
  // 【補足】コミット済みイベントを先頭から走査し、'input.accepted' で Turn ID を追加、
  // 'turn.settled' で削除する。残った ID が「入力は受け付けたが Turn が終わっていない」もの。
  async function unsettledTurnIds(
    session: ManagedSession,
  ): Promise<Set<string>> {
    const unsettled = new Set<string>();
    for (const event of session.authority.eventsInSequenceRange(
      1,
      session.authority.committedSequence,
    )) {
      if (event.kind === 'input.accepted')
        unsettled.add(event.payload['turnId'] as string);
      if (event.kind === 'turn.settled')
        unsettled.delete(event.payload['turnId'] as string);
    }
    return unsettled;
  }

  /** The real takeover call: the replacement Harness, its real funnel. （本物の引き継ぎ呼び出し: 代替 Harness と、その本物の集約口） */
  // 【補足】children（子エージェントの証拠を読む funnel）だけを渡す標準形。
  async function takeover(replacement: ManagedSession) {
    return takeoverRaw(replacement, {
      children: new HostedChildAgentSession(
        {
          authority: replacement.authority,
          resources: replacement.resources,
        },
        replacement.authority.sessionHeader.sessionKey,
      ),
    });
  }

  /** Takeover with an explicit funnel set — the negative arms' own. （集約口の組を明示して引き継ぐ版。否定系ケース用） */
  // 【補足】funnels を空にしたり teams だけにしたりして、「証拠を読む手段が無ければ
  // 拒否を維持する」ことを検証するために使う。brokerOptions は到達不能なダミー URL。
  async function takeoverRaw(
    replacement: ManagedSession,
    funnels: {
      children?: HostedChildAgentSession;
      teams?: HostedTeamSession;
    },
  ) {
    return recoverHostedRuntimeTurn({
      session: replacement,
      sessionId: SESSION_ID,
      cwd: root,
      promptId: PROMPT_ID,
      brokerOptions,
      passive: false,
      ...funnels,
    });
  }

  /**
   * Stage the yolo crash window holding exactly one owed call of the
   * given tool name: the park is `before_model`, the Turn bound, and the
   * call is owed — its journal evidence never committed, so what the
   * takeover does with it is decided by the family/funnel guards alone.
   *
   * 日本語
   * 指定したツール名の未回答呼び出しをちょうど 1 件抱えた yolo のクラッシュ窓を作る:
   * 停留位置は `before_model`、Turn は束縛済み、呼び出しは未回答で、そのジャーナル上の
   * 証拠は一度もコミットされていない。したがって引き継ぎがそれをどう扱うかは、
   * ツール種別（family）と集約口（funnel）のガードだけで決まる。
   */
  async function parkYoloWithOwedCall(name: string): Promise<void> {
    const session = await open('boot-1', true);
    try {
      const harness = createManagedHarnessHandle(session);
      await submitTurn(session);
      await harness.ensureRunnable();
      await harness.adoptPreparedContinuation(PROMPT_ID);
      const authorization = await session.authority.harnessRunAuthorization();
      if (authorization.status !== 'runnable')
        throw new Error('the owed-call arm must park runnable');
      expect(authorization.checkpoint.continuation.phase).toBe('before_model');
      await session.sink.write({
        uuid: `assistant-owed-${name}`,
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [{ functionCall: { id: 'call-1', name, args: {} } }],
        },
      });
    } finally {
      await session.close();
    }
  }

  /** Pins the settle's durable consequences on every accepted arm. （確定できるケースすべてで、確定処理の永続的な結果を固定検証する） */
  // 【補足】検証内容: (1) takeover が 'inapplicable' を返す、(2) 2 回目も同じ結果（冪等）、
  // (3) 入力が確定済みになる、(4) call-1 への tool_result が「バックグラウンドで開始済み」
  // と回答され、「一度も実行されていない（never ran）」とは書かれない。
  async function expectSettledState(replacement: ManagedSession): Promise<{
    kind: string;
  }> {
    const outcome = await takeover(replacement);
    expect(outcome).toEqual({ kind: 'inapplicable' });
    // The settle is a deterministic function of the durable journal:
    // every redrive of the settled Turn answers the same inapplicable
    // and never a decline the coordinator would stamp terminally.
    //
    // 日本語
    // 確定処理は永続ジャーナルの決定的な関数である: 確定済み Turn を何度再駆動しても
    // 同じ inapplicable が返り、コーディネーターが終端として刻む拒否にはならない。
    const retry = await takeover(replacement);
    expect(retry).toEqual({ kind: 'inapplicable' });
    // The Turn's terminal landed: the cancelled turn.settled settles
    // the input, so the lead loads again and the child result relay can
    // record its attach and result.
    //
    // 日本語
    // Turn の終端が書き込まれた: キャンセルの turn.settled が入力を確定させるので、
    // リードは再びロードでき、子の結果中継（relay）も attach と結果を記録できる。
    expect(await unsettledTurnIds(replacement)).not.toContain(PROMPT_ID);
    // The interrupted call earned its own evidence's answer: started by
    // the committed startChildRun, never a fabricated never-ran.
    //
    // 日本語
    // 中断された呼び出しには、それ自身の証拠に基づく回答が付く: コミット済みの
    // startChildRun によって「開始済み」であり、でっち上げの「未実行」ではない。
    const records = (await replacement.sink.project()).filter(
      (entry) => entry.daemonPromptId === PROMPT_ID,
    );
    const fold = records.findLast(
      (entry) =>
        entry.type === 'tool_result' &&
        JSON.stringify(entry.message?.parts).includes('call-1'),
    );
    expect(fold).toBeDefined();
    const foldJson = JSON.stringify(fold?.message?.parts);
    expect(foldJson).toContain('started in the background as');
    expect(foldJson).not.toContain('never ran');
    return outcome as { kind: string };
  }

  // 【補足】回復処理に渡すワークスペースブローカーの接続設定。ポート 1 は到達不能な
  // ダミー値。【推測】このスイートのケースでは実際の通信が起きない前提。
  const brokerOptions = { baseUrl: 'http://127.0.0.1:1', token: 'test' };

  // 【補足】default 承認モードでのクラッシュ → 引き継ぎで確定できること（修正前は
  // model_start で拒否されていた）。
  it('default mode: the takeover settles the crashed background-launch batch (was: declined model_start)', async () => {
    await crashAfterStartChildRunModelOutput();
    const replacement = await open('boot-2', false);
    try {
      await expectCrashState(replacement, 'model_output_committed');
      await expectSettledState(replacement);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】yolo モード（停留位置 before_model）でも同様に確定できること。
  it('yolo mode: the takeover settles the crashed background-launch batch (was: declined model_start)', async () => {
    await crashAfterStartChildRunYolo();
    const replacement = await open('boot-2', false);
    try {
      await expectCrashState(replacement, 'before_model');
      await expectSettledState(replacement);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】入力受付直後、最初のチェックポイント（ensureRunnable）前に死んだ場合も、
  // 状態 'initial' から確定でき、再実行しても同じ結果になること。
  it('initial status: a crash before the first checkpoint settles too', async () => {
    const session = await open('boot-1', true);
    try {
      await submitTurn(session);
      // The Harness dies before ensureRunnable: no checkpoint at all —
      // the recoverer's `initial` branch used to decline this forever.
      //
      // 日本語
      // Harness が ensureRunnable の前に死ぬ: チェックポイントがまったく無い。
      // 以前は回復処理の `initial` 分岐がこれを永久に拒否していた。
      const crashed = await session.authority.harnessRunAuthorization();
      expect(crashed.status).toBe('initial');
    } finally {
      await session.close();
    }
    const replacement = await open('boot-2', false);
    try {
      const outcome = await takeover(replacement);
      expect(outcome).toEqual({ kind: 'inapplicable' });
      expect(await unsettledTurnIds(replacement)).not.toContain(PROMPT_ID);
      const retry = await takeover(replacement);
      expect(retry).toEqual({ kind: 'inapplicable' });
    } finally {
      await replacement.close();
    }
  });

  // 【補足】否定系: write_file のように Runtime 上で副作用を起こしうる呼び出しは、
  // 「止まった」「実行されなかった」を証明できないので拒否を維持し、ジャーナルにも
  // 何も書かない（書き込み前後の件数が等しいことで確認）。
  it('declines a park whose owed call is outside the journal-only family, without writing anything', async () => {
    await parkYoloWithOwedCall('write_file');
    const replacement = await open('boot-2', false);
    try {
      const before = (await replacement.sink.project()).filter(
        (entry) => entry.daemonPromptId === PROMPT_ID,
      ).length;
      const outcome = await takeover(replacement);
      // A Runtime call cannot be proven stopped or never run, so the
      // typed decline stands — no minted answer, no terminal, nothing.
      //
      // 日本語
      // Runtime 呼び出しは停止済みとも未実行とも証明できないので、型付きの拒否
      // （typed decline）がそのまま残る。作り出した回答も終端も、何も書かれない。
      expect(outcome).toEqual({ kind: 'declined', reason: 'model_start' });
      const after = (await replacement.sink.project()).filter(
        (entry) => entry.daemonPromptId === PROMPT_ID,
      ).length;
      expect(after).toBe(before);
      expect(await unsettledTurnIds(replacement)).toContain(PROMPT_ID);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】agent 呼び出しでも、子エージェントの証拠を読む children funnel が無ければ
  // 拒否を維持すること。
  it('declines a park whose owed call lacks the evidence funnel that would answer it', async () => {
    await parkYoloWithOwedCall('agent');
    const replacement = await open('boot-2', false);
    try {
      // No children funnel: the started answer cannot be proven, so the
      // takeover keeps the typed decline instead of minting a never-ran.
      //
      // 日本語
      // children の集約口が無い: 「開始済み」という回答を証明できないので、引き継ぎは
      // 「未実行」をでっち上げずに型付きの拒否を維持する。
      const outcome = await takeoverRaw(replacement, {});
      expect(outcome).toEqual({ kind: 'declined', reason: 'model_start' });
      expect(await unsettledTurnIds(replacement)).toContain(PROMPT_ID);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】workflow 呼び出しも子の台帳（children funnel）が無ければ拒否を維持すること。
  it('declines a park whose owed workflow call lacks the child ledger', async () => {
    await parkYoloWithOwedCall('workflow');
    const replacement = await open('boot-2', false);
    try {
      const outcome = await takeoverRaw(replacement, {});
      expect(outcome).toEqual({ kind: 'declined', reason: 'model_start' });
      expect(await unsettledTurnIds(replacement)).toContain(PROMPT_ID);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】チーム系ツール（task_create）は teams とコマンドジャーナル（commands）の
  // 2 つの funnel が両方必要（hosted-runtime-recovery.ts のガード参照）。teams だけでは
  // 拒否を維持すること。
  it('declines a park whose owed team call lacks one of its two evidence funnels', async () => {
    await parkYoloWithOwedCall('task_create');
    const replacement = await open('boot-2', false);
    try {
      // `teams` alone is not enough: a member board call's committed
      // evidence rides the command journal (H4e-b3), so the settle keeps
      // the typed decline until BOTH funnels are held.
      //
      // 日本語
      // `teams` だけでは不十分: メンバーのボード呼び出しのコミット済み証拠はコマンド
      // ジャーナル側に載る（H4e-b3）ため、両方の集約口がそろうまで確定処理は
      // 型付きの拒否を維持する。
      const outcome = await takeoverRaw(replacement, {
        teams: new HostedTeamSession(
          {
            authority: replacement.authority,
            resources: replacement.resources,
          },
          replacement.authority.sessionHeader.sessionKey,
        ),
      });
      expect(outcome).toEqual({ kind: 'declined', reason: 'model_start' });
      expect(await unsettledTurnIds(replacement)).toContain(PROMPT_ID);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】確定時に、死んだ Turn が残したファイル履歴の pendingTurn マーカーを
  // 消すこと（スナップショット等の state 本体は保持）。
  it('drops the dead Turn pending file-history marker when it settles', async () => {
    await crashAfterStartChildRunModelOutput({ withPendingHistory: true });
    const replacement = await open('boot-2', false);
    try {
      expect((await readHostedFileHistory(replacement))?.pendingTurn).toBe(
        PROMPT_ID,
      );
      await expectSettledState(replacement);
      const history = await readHostedFileHistory(replacement);
      expect(history?.pendingTurn).toBeNull();
      expect(history?.pendingUndo).toBeNull();
      expect(history?.state).toEqual({
        ownerSessionId: SESSION_ID,
        snapshots: [],
        files: {},
      });
    } finally {
      await replacement.close();
    }
  });

  // 【補足】性能面の回帰テスト。sink.project()（ジャーナル全体の投影＝全イベント走査）を
  // spy で数え、分類と回答で 1 回のスナップショットを共有していることを確認する。
  it('settles on one journal projection (no duplicate classify+answer walk)', async () => {
    await crashAfterStartChildRunModelOutput();
    const replacement = await open('boot-2', false);
    try {
      const projectSpy = vi.spyOn(replacement.sink, 'project');
      const outcome = await takeover(replacement);
      expect(outcome).toEqual({ kind: 'inapplicable' });
      // The settle's classification and its answer pass share the one
      // snapshot — a second full walk of the committed events was the
      // duplicate the review removed.
      //
      // 日本語
      // 確定処理の分類と回答パスは 1 つのスナップショットを共有する。コミット済み
      // イベントを 2 回全走査していたのが、レビューで取り除かれた重複。
      expect(projectSpy).toHaveBeenCalledTimes(1);
      projectSpy.mockRestore();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】team_plan_approval は teams funnel だけで証拠が読める。何もコミットされて
  // いないので「never ran（未実行）」と回答し、Turn を終わらせて確定できること。
  it('settles a park whose owed plan approval carries its own one-funnel evidence', async () => {
    await parkYoloWithOwedCall('team_plan_approval');
    const replacement = await open('boot-2', false);
    try {
      // planDecisionEvidence lives on the teams funnel alone: with it,
      // the call joins the settle family and — nothing committed — is
      // answered as never run, ending the Turn instead of declining it.
      //
      // 日本語
      // planDecisionEvidence は teams の集約口だけに存在する。それがあれば呼び出しは
      // 確定対象の種別に加わり、何もコミットされていないので「未実行」と回答され、
      // 拒否ではなく Turn の終了となる。
      const outcome = await takeoverRaw(replacement, {
        teams: new HostedTeamSession(
          {
            authority: replacement.authority,
            resources: replacement.resources,
          },
          replacement.authority.sessionHeader.sessionKey,
        ),
      });
      expect(outcome).toEqual({ kind: 'inapplicable' });
      expect(await unsettledTurnIds(replacement)).not.toContain(PROMPT_ID);
      const records = (await replacement.sink.project()).filter(
        (entry) => entry.daemonPromptId === PROMPT_ID,
      );
      const fold = records.findLast(
        (entry) =>
          entry.type === 'tool_result' &&
          JSON.stringify(entry.message?.parts).includes('call-1'),
      );
      expect(fold).toBeDefined();
      expect(JSON.stringify(fold?.message?.parts)).toContain('never ran');
    } finally {
      await replacement.close();
    }
  });

  // 【補足】上と対になる否定系: teams funnel が無ければ拒否を維持し、何も書かないこと。
  it('declines a parked plan approval without the teams evidence funnel', async () => {
    await parkYoloWithOwedCall('team_plan_approval');
    const replacement = await open('boot-2', false);
    try {
      // planDecisionEvidence rides the teams funnel alone — without it
      // the takeover cannot prove what the call committed, so the typed
      // decline stands, never a minted answer.
      //
      // 日本語
      // planDecisionEvidence は teams の集約口だけに載る。それが無いと引き継ぎは
      // 呼び出しが何をコミットしたかを証明できないので、型付きの拒否が残り、
      // 作り出した回答は決して書かれない。
      const before = (await replacement.sink.project()).filter(
        (entry) => entry.daemonPromptId === PROMPT_ID,
      ).length;
      const outcome = await takeoverRaw(replacement, {});
      expect(outcome).toEqual({ kind: 'declined', reason: 'model_start' });
      expect(await unsettledTurnIds(replacement)).toContain(PROMPT_ID);
      // The decline writes nothing: the funnel guard runs before the
      // answer pass, so no minted tool_result fold lands in the journal.
      //
      // 日本語
      // 拒否は何も書かない: 集約口のガードが回答パスより先に走るので、作り出された
      // tool_result がジャーナルに入ることはない。
      const after = (await replacement.sink.project()).filter(
        (entry) => entry.daemonPromptId === PROMPT_ID,
      ).length;
      expect(after).toBe(before);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】adoptPreparedContinuation を呼ばない＝チェックポイントの turnId が null の
  // まま死んだケース。修正前は unresolved_after_settle で拒否されていたが、確定できること。
  it('yolo unbound: the takeover settles a park whose checkpoint never bound the Turn (was: declined unresolved_after_settle)', async () => {
    const session = await open('boot-1', true);
    try {
      const harness = createManagedHarnessHandle(session);
      await submitTurn(session);
      await harness.ensureRunnable();
      // No wait ever checkpoints this Turn, so it dies unnamed: the
      // physical rig's yolo shape — declined unresolved_after_settle.
      //
      // 日本語
      // どの待機もこの Turn をチェックポイントしないので、名前（Turn ID）を持たないまま
      // 死ぬ。実機検証での yolo の形で、修正前は unresolved_after_settle で拒否された。
      const assistantUuid = 'assistant-unbound-1';
      await session.sink.write({
        uuid: assistantUuid,
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'agent',
                args: {
                  description: 'investigate the flaky test',
                  prompt: 'reproduce the flake and report',
                  background: true,
                },
              },
            },
          ],
        },
      });
      await admitBackgroundLaunch(session);
      const crashed = await session.authority.harnessRunAuthorization();
      if (crashed.status !== 'runnable')
        throw new Error('the unbound arm must park runnable');
      expect(crashed.checkpoint.identity.turnId).toBeNull();
    } finally {
      await session.close();
    }
    const replacement = await open('boot-2', false);
    try {
      await expectCrashState(replacement, 'before_model', null);
      await expectSettledState(replacement);
    } finally {
      await replacement.close();
    }
  });
});
