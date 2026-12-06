/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスセッションの「引き継ぎ（takeover）後の継続（continue）」を検証するテスト。
// 引き継ぎとは、ツール実行の途中で所有プロセスが落ちて未決着（パーキング）のまま残ったターンを、
// 別の世代（bootId）のハーネスが Session Store から読み込み（POST /session/:id/load）、
// POST /session/:id/managed-runtime/continue（または cancel）で再開・決着させる流れのこと。
// 主な検証観点:
//   - 回復ブロック（recoveryBlocked）状態と Runtime リース（lease、Workspace Runtime の占有権）の返却タイミング
//   - continue 時に組み立てる会話履歴（history）と再開用ツール結果（resumeFromToolResults）の正しさ
//   - 回復 ID（checkpointId / activationId）の照合と不一致時の拒否
// 対象の実装は packages/cli/src/serve/hosted-harness-session.ts と hosted-workspace-tool-turn.ts など。
// 共通部品は hosted-harness-session.test-helper.ts と hosted-harness-session-takeover.test-helper.ts
// （parkToolTurn でパーキング状態を作り、loadReplacement で別 bootId のサーバーに読み込ませる）。
// 【補足】Broker（HostedWorkspaceBroker）は外部のワークスペース実行基盤への HTTP クライアントで、
// テストでは prototype のメソッドを vi.spyOn でモックし、ネットワークなしで成功・失敗を再現している。

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  domainEnablement,
  enforceInlineResourceLimit,
  expectFullStreamedAnswer,
  headers,
  runnerApiHistory,
  settleTimeoutMs,
  state,
  store,
  wakeDeps,
  writeCancelledGroupWithLegacySnapshot,
  writeSettledToolHistory,
} from './hosted-harness-session.test-helper.js';
import {
  BOOT_ID_2,
  CALL,
  FILE_PROFILE,
  acquireSpy,
  loadReplacement,
  parkToolTurn,
  replacementApp,
  replacementHeaders,
  spyOnAcquire,
  storeFor,
  useRuntimeTakeover,
} from './hosted-harness-session-takeover.test-helper.js';
import { createHash } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import * as hostedHistory from './hosted-file-history.js';
import * as modelRecovery from './hosted-model-recovery.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
  HostedWorkspaceBrokerTransportError,
} from './hosted-workspace-broker.js';
import {
  HostedToolRecoveryRequiredError,
  hostedRuntimeSessionId,
} from './hosted-workspace-tool-turn.js';
import * as stdio from '../utils/stdioHelpers.js';

describe('Hosted Harness Runtime turn takeover', () => {
  // 【補足】各テスト前後の共通初期化・後片付け（一時ディレクトリ、モデルモック、ディスパッチゲートのリセット等）を登録する。
  useRuntimeTakeover();

  // 【補足】it.each は表形式（パラメータ化）テスト。JUnit の @ParameterizedTest に相当する。
  // 「元の所有者がどんな Broker 失敗でパーキングしたか」ごとに、同一プロセス内での回復（resident recovery）が
  // 再開できるか（resumes）を検証する。
  //   - 404 runtime_session_not_found / 503 reconciliation_required / 通信エラー・タイムアウト
  //     → 一時的・再試行可能な失敗なので再開できる（resumes: true）
  //   - 409 runtime_session_busy / 分類不能な例外 → 安全に再実行できないので回復ブロックのまま（resumes: false）
  // さらに、load 直前の読み取り（findHostedCommittedModelOutput）が 1 回だけ一時失敗しても、
  // 1 回目の load が 409 で拒否され、2 回目の load で正常に回復情報が返ることも確認する。
  it.each([
    {
      failure: new HostedWorkspaceBrokerRejection(
        404,
        'runtime_session_not_found',
      ),
      resumes: true,
    },
    {
      failure: new HostedWorkspaceBrokerRejection(
        503,
        'runtime_reconciliation_required',
      ),
      resumes: true,
    },
    {
      failure: new HostedWorkspaceBrokerTransportError(
        new TypeError('fetch failed'),
      ),
      resumes: true,
    },
    {
      failure: new HostedWorkspaceBrokerTransportError(
        new DOMException('request timed out', 'TimeoutError'),
      ),
      resumes: true,
    },
    {
      failure: new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
      resumes: false,
    },
    { failure: new TypeError('unclassified tool failure'), resumes: false },
  ])(
    'gates resident recovery after $failure and a transient read failure',
    async ({ failure, resumes }) => {
      // 【補足】retainOwner=true（セッションを閉じない）・runtimeBinding=true・brokerFailure=failure で
      // パーキング状態を作る。同じサーバーに load し直す「常駐（resident）回復」のシナリオ。
      const { server, clientId } = await parkToolTurn(
        true,
        FILE_PROFILE,
        true,
        failure,
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      } as never);
      const load = () =>
        headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
          managedSessionStore: store(),
          toolProfile: FILE_PROFILE,
          driveRuntimeRecovery: true,
        });
      vi.spyOn(
        modelRecovery,
        'findHostedCommittedModelOutput',
      ).mockRejectedValueOnce(new Error('transient pre-drive read failure'));
      // 【補足】1 回目の load は上の一時的な読み取り失敗により 409（回復が必要）で拒否される。
      // 2 回目は成功し、_meta の 'qwen.daemon.managedRuntimeRecovery' に回復情報
      // （phase / checkpointId / activationId）が入る。continue ではこの ID を「回復の証明」として送り返す。
      const refused = await load();
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('hosted_turn_recovery_required');
      const loaded = await load();
      expect(loaded.status).toBe(200);
      expect(loaded.body.clientId).toBe(clientId);
      expect(loaded.body.recoveryRequired).toBe(resumes ? undefined : true);
      const recovery = loaded.body._meta?.[
        'qwen.daemon.managedRuntimeRecovery'
      ] as { phase: string; checkpointId: string; activationId: string };
      expect(recovery.phase).toBe('results_ready');
      const continued = await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
      // 【補足】再開不可のケース: continue は 409 turn_blocked で拒否され、モデルは最初の 1 回しか呼ばれない
      // （＝ツール結果を持って再度モデルを呼ぶことはしない）。再開可のケースはモデルが 2 回目に呼ばれ、ターンが決着する。
      if (!resumes) {
        expect(continued.status).toBe(409);
        expect(continued.body).toMatchObject({
          code: 'hosted_turn_recovery_required',
          reason: 'turn_blocked',
        });
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(state.model).toHaveBeenCalledTimes(1);
        return;
      }
      expect(continued.status).toBe(200);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.hasActivePrompt).toBe(false);
          expect(status.body.recoveryBlocked).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model).toHaveBeenCalledTimes(2);
      await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
        204,
      );
    },
  );

  // 【補足】引き継ぎで受け継いだ（adopt した）リースが、continue 後に再び回復ブロックになっても
  // 早まって返却（release）されないことを検証する。返却は close（DELETE）でちょうど 1 回だけ行われるべき。
  it('keeps the adopted lease when a continue meets the recovery-blocked Session', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as {
      checkpointId: string;
      activationId: string;
    };
    // Drive the recovered turn into a recovery-blocked exit: the parked Turn
    // still owns the adopted lease.
    // 回復したターンを回復ブロック状態で終わらせる。パーキングされたターンは、引き継いだリースを引き続き所有している。
    // 【補足】モデルが HostedToolRecoveryRequiredError を投げると、ターンは再びパーキング（回復ブロック）扱いになる。
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('store gone')),
    );
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // The blocked refusal keeps the lease too: the Turn is still parked, and
    // a release would persist RELEASED, wedging the next takeover's
    // same-identity re-acquire on runtime_session_not_acquirable.
    // ブロック中の拒否でもリースは保持し続ける。ターンはまだパーキング中であり、ここで返却すると RELEASED が
    // 永続化され、次の引き継ぎが同じ ID で再取得（re-acquire）しようとしたときに
    // runtime_session_not_acquirable で詰まってしまう。
    const refused = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(release).not.toHaveBeenCalled();
    // The close owns the adopted lease's single handback.
    // 引き継いだリースの唯一の返却（handback）は close が担う。
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    expect(release).toHaveBeenCalledTimes(1);
  });

  // 【補足】受理済み（admitted）の continue の途中で Broker を失った（404 runtime_session_not_found）場合に、
  // もう一度 load → continue すれば再駆動（redrive）できることを検証する。失う段階は 2 通り:
  //   - sameCheckpoint=true: Runtime の再取得（acquire）で失敗 → まだ何も進んでいないので同じ checkpoint/activation が返る
  //   - sameCheckpoint=false: 次のツール（call-2）の execute で失敗 → 新しいチェックポイントが作られる
  // 最後にモデル呼び出し回数と prepare 回数で、余計な再実行が無いことを確認する。
  it.each([
    { stage: 'reacquiring the Runtime', sameCheckpoint: true },
    { stage: 'executing the next tool', sameCheckpoint: false },
  ])(
    'redrives an admitted continuation after losing the Broker while $stage',
    async ({ sameCheckpoint }) => {
      const refusal = new HostedWorkspaceBrokerRejection(
        404,
        'runtime_session_not_found',
      );
      const { server, clientId } = await parkToolTurn(
        true,
        FILE_PROFILE,
        true,
        refusal,
      );
      const result = {
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      } as never;
      const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
      execute.mockResolvedValue(result);
      const load = () =>
        headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
          managedSessionStore: store(),
          toolProfile: FILE_PROFILE,
          driveRuntimeRecovery: true,
        });
      const loaded = await load();
      expect(loaded.status).toBe(200);
      const first = loaded.body._meta['qwen.daemon.managedRuntimeRecovery'] as {
        checkpointId: string;
        activationId: string;
      };
      const continueWith = (proof: typeof first) =>
        headers(
          supertest(server).post(
            `/session/${SESSION_ID}/managed-runtime/continue`,
          ),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({
            promptId: PROMPT_ID,
            checkpointId: proof.checkpointId,
            activationId: proof.activationId,
          });
      const nextExecution = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const nextCall = {
        ...CALL,
        callId: 'call-2',
        args: { file_path: 'b.txt', content: 'y' },
      };
      const prepare = vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare');
      prepare.mockClear().mockResolvedValue(nextExecution);
      // 【補足】sameCheckpoint なら acquire を 1 回失敗させる。そうでなければ、continue 後のモデル呼び出しで
      // 2 つ目のツール（nextCall）を実行させ、その execute と後始末の cancel を 1 回失敗させる。
      if (sameCheckpoint) {
        vi.mocked(
          HostedWorkspaceBroker.prototype.acquire,
        ).mockRejectedValueOnce(refusal);
      } else {
        execute.mockRejectedValueOnce(refusal);
        vi.spyOn(
          HostedWorkspaceBroker.prototype,
          'cancel',
        ).mockRejectedValueOnce(refusal);
        state.model.mockImplementationOnce(
          async ({ toolTurn, signal }) =>
            toolTurn!.execute(
              [nextCall],
              [
                {
                  functionCall: {
                    id: nextCall.callId,
                    name: nextCall.name,
                    args: nextCall.args,
                  },
                },
              ],
              'test-model',
              signal,
            ) as never,
        );
      }
      expect((await continueWith(first)).status).toBe(200);
      const status = () =>
        headers(supertest(server).get(`/session/${SESSION_ID}/status`)).set(
          'X-Qwen-Client-Id',
          clientId,
        );
      await vi.waitFor(
        async () => {
          expect((await status()).body).toMatchObject({
            recoveryBlocked: true,
            hasActivePrompt: false,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      const second = await load();
      expect(second.status).toBe(200);
      const proof = second.body._meta[
        'qwen.daemon.managedRuntimeRecovery'
      ] as typeof first;
      expect(proof).toMatchObject({ phase: 'results_ready' });
      if (sameCheckpoint) {
        expect(proof.checkpointId).toBe(first.checkpointId);
        expect(proof.activationId).toBe(first.activationId);
      } else {
        expect(proof.checkpointId).not.toBe(first.checkpointId);
      }
      expect(second.body.recoveryRequired).toBeUndefined();
      expect((await continueWith(proof)).status).toBe(200);
      await vi.waitFor(
        async () => {
          expect((await status()).body).toMatchObject({
            recoveryBlocked: false,
            hasActivePrompt: false,
          });
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model).toHaveBeenCalledTimes(sameCheckpoint ? 2 : 3);
      expect(prepare).toHaveBeenCalledTimes(sameCheckpoint ? 0 : 1);
      await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
        204,
      );
    },
  );

  // 【補足】「返却義務を負ったリース（owed lease）」の扱いを検証する。
  // 手順: 1) パッシブ引き継ぎで load → 2) managed-runtime/cancel でパーキングターンを決着させるが release が 503 で失敗
  //       （リースは次の終端処理で返すべき「負債」になる）→ 3) 新しいプロンプトを投入し、それも回復ブロックで終わる
  //       → 4) この時点で release が再試行されてはならない → 5) close で初めて 2 回目の release が行われる。
  it('keeps the owed lease when a fresh prompt exits recovery-blocked', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockRejectedValueOnce(
        new HostedWorkspaceBrokerRejection(
          503,
          'runtime_reconciliation_required',
        ),
      )
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(cancelled.status).toBe(200);
    // The cancelled Turn settled, but the handback was refused: the lease
    // is owed to the next terminal route.
    // キャンセルしたターンは決着したが返却は拒否された。リースは次の終端ルートに返却を委ねる（owed）状態になる。
    expect(release).toHaveBeenCalledTimes(1);
    // The fresh prompt's Turn exits recovery-blocked: the parked Turn owns
    // the owed lease now, so the settle-tail retry must NOT fire — a
    // release would persist RELEASED and wedge the later takeover's
    // same-identity re-acquire on runtime_session_not_acquirable.
    // 新しいプロンプトのターンは回復ブロックで終わる。このとき負債のリースはパーキングされたターンが所有するので、
    // 決着処理末尾（settle-tail）の再試行を発火させてはならない。返却すると RELEASED が永続化され、
    // 後の引き継ぎが同じ ID で再取得する際に runtime_session_not_acquirable で詰まる。
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('store gone')),
    );
    const nextPrompt = [{ type: 'text', text: 'blocked exit' }];
    const admitted = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt: nextPrompt,
        promptId: '55555555-5555-4555-8555-555555555555',
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(nextPrompt)).digest('hex')}`,
      });
    expect(admitted.status).toBe(202);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(release).toHaveBeenCalledTimes(1);
    // The owed lease survives to close(), whose handback is the
    // discharger of last resort — proof the blocked exit never fired it.
    // 負債のリースは close() まで残り、close の返却が最後の砦として義務を果たす。
    // （ここで 2 回目になることが、ブロック終了時に返却が発火しなかった証拠になる）
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    expect(release).toHaveBeenCalledTimes(2);
  });

  // 【補足】1 ターン内で 2 回のツールラウンド（call-a → call-b）があり、2 回目（call-b）でパーキングした場合の
  // continue を検証する。期待:
  //   - 1 回目（call-a）の結果は通常の履歴（history）に残る
  //   - パーキングしたラウンド（call-b）の結果だけが再開要求（resumeFromToolResults）になる
  //   - 過去のターン（prior-crash / prior-complete）は user→assistant→tool_result の形で履歴に残り、
  //     キャンセルされたターン（prior-cancel）は履歴から除外される
  // これが崩れるとモデルに重複・欠落したツール結果を送ってしまい、会話が壊れる。
  it('continues a turn parked in a second tool round without corrupting history', async () => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const EXEC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const EXEC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare')
      .mockResolvedValueOnce(EXEC_A)
      .mockResolvedValue(EXEC_B);
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockImplementation((id, _payload, signal) => {
        if (id === EXEC_A) {
          return Promise.resolve({
            executionStatus: 'success',
            responseParts: [{ text: 'a written' }],
          }) as never;
        }
        return signal?.aborted
          ? Promise.reject(new Error('aborted'))
          : new Promise((_, reject) =>
              signal?.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              ),
            );
      });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: FILE_PROFILE,
    });
    expect(created.status).toBe(200);
    // 【補足】作成されたセッションの ManagedSession を取り出し、過去の決着済みターンを 3 件書き込む
    // （クラッシュ中断・ユーザーキャンセル・正常完了）。履歴組み立て時の扱いの違いを後で検証するため。
    const managed = (wakeDeps.last as { session: { managed: ManagedSession } })
      .session.managed;
    for (const [id, outcome, reason] of [
      ['prior-crash', 'cancelled', 'harness_interruption'],
      ['prior-cancel', 'cancelled', 'cancelled'],
      ['prior-complete', 'completed', 'end_turn'],
    ] as const)
      await writeSettledToolHistory(managed, id, outcome, reason);
    const CALL_A = {
      name: 'write_file',
      callId: 'call-a',
      args: { file_path: 'a.txt', content: 'a' },
      isClientInitiated: false,
      prompt_id: PROMPT_ID,
    };
    const CALL_B = {
      ...CALL_A,
      callId: 'call-b',
      args: { file_path: 'b.txt', content: 'b' },
    };
    // 【補足】モデルモック: 1 回の呼び出しの中で toolTurn.execute を 2 回（call-a → call-b）呼ぶ。
    // EXEC_A は即成功、EXEC_B は中断されるまで返らないので、ターンは 2 ラウンド目で止まる。
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      await toolTurn!.execute(
        [CALL_A],
        [
          {
            functionCall: {
              id: CALL_A.callId,
              name: CALL_A.name,
              args: CALL_A.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      await toolTurn!.execute(
        [CALL_B],
        [
          {
            functionCall: {
              id: CALL_B.callId,
              name: CALL_B.name,
              args: CALL_B.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      return { text: 'unreached', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'write two files' }];
    const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    const admitted = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({ prompt, promptId: PROMPT_ID, payloadDigest });
    expect(admitted.status).toBe(202);
    // 【補足】call-b の execute が呼ばれる（＝2 ラウンド目に入った）まで待ってから cancel で「クラッシュ」させ、
    // 回復ブロック状態を確認してセッションを閉じる。その後 execute/release を成功に差し替えて引き継ぎ側で load する。
    await vi.waitFor(
      () =>
        expect(execute.mock.calls.some((call) => call[0] === EXEC_B)).toBe(
          true,
        ),
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`)).set(
      'X-Qwen-Client-Id',
      created.body.clientId as string,
    );
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId as string);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'b written' }],
    } as never);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server: replacement, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    // 【補足】回復情報の executions には両ラウンドの実行が載り、どちらも結果が判明済み（outcome: 'known'）であること。
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as {
      checkpointId: string;
      activationId: string;
      executions: Array<{ executionCallId: string; outcome: string }>;
    };
    expect(recovery.executions).toHaveLength(2);
    expect(
      recovery.executions.every((execution) => execution.outcome === 'known'),
    ).toBe(true);
    const clientId = loaded.body.clientId as string;
    const continued = await replacementHeaders(
      supertest(replacement).post(
        `/session/${SESSION_ID}/managed-runtime/continue`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const continuedCall = state.model.mock.calls.find(
      (call) =>
        (call[0] as { resumeFromToolResults?: unknown })
          .resumeFromToolResults !== undefined,
    );
    expect(continuedCall).toBeDefined();
    const input = continuedCall![0] as unknown as {
      history: ChatRecord[];
      resumeFromToolResults: unknown[];
    };
    // Round one's tool result stays in history; only the parked round's
    // result becomes the resume request. Assert on the tool_result records —
    // the assistant record carries call-a's functionCall either way.
    // 1 ラウンド目のツール結果は履歴に残り、パーキングしたラウンドの結果だけが再開要求になる。
    // assistant レコードはどちらにしても call-a の functionCall を含むので、tool_result レコードに対して検証する。
    // 【補足】continue 後のモデル呼び出し（resumeFromToolResults を持つもの）の入力を取り出して調べている。
    const historyResults = input.history.filter(
      (entry) => entry.type === 'tool_result',
    );
    for (const id of ['prior-crash', 'prior-complete'])
      expect(
        input.history
          .filter((entry) => entry.daemonPromptId === id && entry.message)
          .map((entry) => entry.type),
      ).toEqual(['user', 'assistant', 'tool_result']);
    expect(
      input.history.some((entry) => entry.daemonPromptId === 'prior-cancel'),
    ).toBe(false);
    expect(JSON.stringify(historyResults)).toContain('call-a');
    expect(JSON.stringify(historyResults)).not.toContain('call-b');
    expect(JSON.stringify(input.resumeFromToolResults)).toContain('call-b');
    expect(JSON.stringify(input.resumeFromToolResults)).not.toContain('call-a');
    await replacementHeaders(
      supertest(replacement).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】旧形式（legacy）の圧縮スナップショットに含まれる「キャンセル済みグループ」が、continue ルートで
  // モデルに送る API 履歴から除外されることを検証する（PR #15959 レビュー指摘 R3-3 の回帰テスト）。
  // writeCancelledGroupWithLegacySnapshot は prior-cancel（キャンセル）と prior-complete（完了）の
  // background-agent グループを含むスナップショットを書き込むテスト補助。
  // 前半のパーキング手順は直前のテストと同じ（2 ラウンド目で止めて引き継ぐ）。
  it('excludes a cancelled group from a legacy snapshot on the continue route (PR #15959 R3-3)', async () => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const EXEC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const EXEC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare')
      .mockResolvedValueOnce(EXEC_A)
      .mockResolvedValue(EXEC_B);
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockImplementation((id, _payload, signal) => {
        if (id === EXEC_A) {
          return Promise.resolve({
            executionStatus: 'success',
            responseParts: [{ text: 'a written' }],
          }) as never;
        }
        return signal?.aborted
          ? Promise.reject(new Error('aborted'))
          : new Promise((_, reject) =>
              signal?.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              ),
            );
      });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: FILE_PROFILE,
    });
    expect(created.status).toBe(200);
    const managed = (wakeDeps.last as { session: { managed: ManagedSession } })
      .session.managed;
    await writeCancelledGroupWithLegacySnapshot(managed);
    const CALL_A = {
      name: 'write_file',
      callId: 'call-a',
      args: { file_path: 'a.txt', content: 'a' },
      isClientInitiated: false,
      prompt_id: PROMPT_ID,
    };
    const CALL_B = {
      ...CALL_A,
      callId: 'call-b',
      args: { file_path: 'b.txt', content: 'b' },
    };
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      await toolTurn!.execute(
        [CALL_A],
        [
          {
            functionCall: {
              id: CALL_A.callId,
              name: CALL_A.name,
              args: CALL_A.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      await toolTurn!.execute(
        [CALL_B],
        [
          {
            functionCall: {
              id: CALL_B.callId,
              name: CALL_B.name,
              args: CALL_B.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      return { text: 'unreached', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'write two files' }];
    const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    const admitted = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({ prompt, promptId: PROMPT_ID, payloadDigest });
    expect(admitted.status).toBe(202);
    await vi.waitFor(
      () =>
        expect(execute.mock.calls.some((call) => call[0] === EXEC_B)).toBe(
          true,
        ),
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`)).set(
      'X-Qwen-Client-Id',
      created.body.clientId as string,
    );
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId as string);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'b written' }],
    } as never);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server: replacement, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const clientId = loaded.body.clientId as string;
    const continued = await replacementHeaders(
      supertest(replacement).post(
        `/session/${SESSION_ID}/managed-runtime/continue`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const continuedCall = state.model.mock.calls.find(
      (call) =>
        (call[0] as { resumeFromToolResults?: unknown })
          .resumeFromToolResults !== undefined,
    );
    expect(continuedCall).toBeDefined();
    const input = continuedCall![0] as unknown as {
      history: ChatRecord[];
      excludedPromptIds?: ReadonlySet<string>;
    };
    // Inspect the api history the runner would actually send: the cancelled
    // group's compressed copy must be absent while the completed group survives.
    // Skipping the continue route's normalization leaves the snapshot's legacy
    // marks unbridged, so the cancelled copy leaks into the request.
    // ランナーが実際に送る API 履歴を調べる。キャンセルされたグループの圧縮コピーは存在せず、完了したグループは
    // 残っていなければならない。continue ルートの正規化を飛ばすと、スナップショットの旧形式マークが新形式へ
    // 橋渡し（bridge）されず、キャンセル済みのコピーがリクエストに漏れ込む。
    // 【補足】runnerApiHistory はモデル入力（history と excludedPromptIds）から実際の API 送信履歴を再現するテスト補助。
    const api = JSON.stringify(runnerApiHistory(input));
    expect(api).not.toContain('prior-cancel:background-agent');
    expect(api).toContain('prior-complete:background-agent');
    await replacementHeaders(
      supertest(replacement).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】直前のテストの別経路版。continue が「チーム系の兄弟ツール呼び出し（team_create）」に応答する経路でも、
  // 履歴の再導出時に旧形式スナップショットのマークが橋渡しされ、キャンセル済みグループが API 履歴から除外されることを検証する。
  // 手順:
  //   1. shell プロファイルでセッションを作り、team_create / write_file / task_create の 3 つを並列に呼ぶ
  //   2. ManagedSessionRecordSink.write をモックし、team_create の tool_result 書き込み時に 1 回だけ例外を投げて
  //      「ハーネスが kill された」状態を再現する（これでターンが回復ブロックになる）
  //   3. 書き込みモックを戻してセッションを閉じ、置き換えサーバーで load → continue
  //   4. continue 後のモデル入力から API 履歴を再現し、prior-cancel が含まれないことを確認
  it('bridges a legacy snapshot when the continue route answers a team sibling (PR #15959 R3-3)', async () => {
    domainEnablement.childRun = true;
    try {
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
      spyOnAcquire().mockImplementation(async function (
        this: HostedWorkspaceBroker,
      ) {
        this.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      });
      vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
        '66666666-6666-4666-8666-666666666666',
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-shell/1',
          captureBytes: 1024 * 1024,
        })
        .expect(200);
      const clientId = created.body.clientId as string;
      const managed = (
        wakeDeps.last as { session: { managed: ManagedSession } }
      ).session.managed;
      await writeCancelledGroupWithLegacySnapshot(managed);
      // 【補足】元の write を退避し、条件に合わないときは originalWrite.call(this, item) で本物に委譲する
      // （部分モック。`function` 式を使うのは this を ManagedSessionRecordSink インスタンスに束縛させるため）。
      const originalWrite = ManagedSessionRecordSink.prototype.write;
      let killed = false;
      vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
        async function (this: ManagedSessionRecordSink, item) {
          if (
            !killed &&
            item.type === 'tool_result' &&
            JSON.stringify(item.message).includes('"team_create"')
          ) {
            killed = true;
            throw new Error('Harness killed');
          }
          return originalWrite.call(this, item);
        },
      );
      const later = {
        name: 'task_create',
        callId: 'call-2',
        args: { subject: 'Audit', description: 'a' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      const team = {
        name: 'team_create',
        callId: 'call-0',
        args: { team_name: 'review' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      state.model.mockImplementationOnce(
        async ({ toolTurn, signal }) =>
          toolTurn!.execute(
            [team, CALL, later],
            [team, CALL, later].map((call) => ({
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            })),
            'test-model',
            signal,
          ) as never,
      );
      const prompt = [{ type: 'text', text: 'team and a file' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.hasActivePrompt).toBe(false);
          expect(status.body.recoveryBlocked).toBe(true);
        },
        { timeout: settleTimeoutMs() },
      );
      vi.mocked(ManagedSessionRecordSink.prototype.write).mockRestore();
      expect(
        (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
          .status,
      ).toBe(204);
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      } as never);
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'workspaceContext',
      ).mockResolvedValue([]);
      const { server: replacement, loaded } = await loadReplacement(
        false,
        'hosted-workspace-shell/1',
      );
      expect(loaded.status).toBe(200);
      const recovery = loaded.body._meta?.[
        'qwen.daemon.managedRuntimeRecovery'
      ] as { checkpointId: string; activationId: string };
      let resumedInput:
        | { history?: ChatRecord[]; excludedPromptIds?: ReadonlySet<string> }
        | undefined;
      state.model.mockImplementationOnce(async (input) => {
        resumedInput = input as {
          history?: ChatRecord[];
          excludedPromptIds?: ReadonlySet<string>;
        };
        return { text: 'continued', model: 'test-model' };
      });
      const continued = await replacementHeaders(
        supertest(replacement).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
      expect(continued.status).toBe(200);
      await vi.waitFor(() => expect(resumedInput).toBeDefined(), {
        timeout: settleTimeoutMs(),
      });
      // Answering the team sibling re-derives the history; that refresh must
      // bridge the snapshot's legacy marks so the cancelled group's compressed
      // copy stays out of the api history the runner would send.
      // チームの兄弟呼び出しに応答すると履歴が再導出される。その再読み込みでもスナップショットの旧形式マークを
      // 橋渡しし、キャンセル済みグループの圧縮コピーがランナーの送る API 履歴に入らないようにしなければならない。
      const api = JSON.stringify(runnerApiHistory(resumedInput!));
      expect(api).not.toContain('prior-cancel:background-agent');
      expect(api).toContain('prior-complete:background-agent');
      await vi.waitFor(
        async () => {
          const status = await replacementHeaders(
            supertest(replacement).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      await replacementHeaders(
        supertest(replacement).delete(`/session/${SESSION_ID}`),
      );
    } finally {
      domainEnablement.childRun = true;
    }
  }, 30_000);

  // 【補足】引き継ぎ時の駆動（load 中に未決着ツールを Broker で実行し直す処理）が失敗したら、load は
  // 再試行可能な 409（reason: takeover_failed）で拒否し、かつ取得済みのリースを返却することを検証する。
  it('refuses the load with a retryable refusal when the takeover drive fails', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockRejectedValue(
      new Error('broker unreachable'),
    );
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(409);
    expect(loaded.body.code).toBe('hosted_turn_recovery_required');
    expect(loaded.body.reason).toBe('takeover_failed');
    // The takeover acquired the Runtime Session before the drive failed; the
    // refusal must hand the lease back or the Workspace stays pinned.
    // 引き継ぎは駆動が失敗する前に Runtime セッションを取得済み。拒否時にリースを返さないと、Workspace が
    // 占有されたまま（pinned）になってしまう。
    expect(release).toHaveBeenCalled();
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('refuses continue with a mismatched recovery identity', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const send = (body: Record<string, unknown>) =>
      replacementHeaders(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send(body);
    expect((await send({ promptId: PROMPT_ID })).status).toBe(400);
    expect(
      (
        await send({
          promptId: PROMPT_ID,
          checkpointId: 'ckpt-other',
          activationId: 'activation-other',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await replacementHeaders(
          supertest(server).post(
            `/session/44444444-4444-4444-8444-444444444444/managed-runtime/continue`,
          ),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({
            promptId: PROMPT_ID,
            checkpointId: 'ckpt',
            activationId: 'activation',
          })
      ).status,
    ).toBe(404);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('replays a lost continue admission at its original watermark', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const admitted = await send();
    expect(admitted.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // The turn settled by now; the coordinator's replay must still answer
    // with the admission watermark, not the current sequence.
    const replayed = await send();
    expect(replayed.status).toBe(200);
    expect(replayed.body.lastEventId).toBe(admitted.body.lastEventId);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('releases the recovered Runtime lease when the Session detaches', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    expect(release).not.toHaveBeenCalled();
    const clientId = loaded.body.clientId as string;
    const detached = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(detached.status).toBe(204);
    expect(release).toHaveBeenCalled();
  });

  it.each(['inline', 'chunked'])(
    'completes an answer (%s) and clears file history after a recovered Write continuation',
    async (storage) => {
      await parkToolTurn();
      const text =
        storage === 'chunked' ? '续接😀'.repeat(31_000) : 'hello back';
      if (storage === 'chunked') {
        await enforceInlineResourceLimit();
        state.model.mockImplementationOnce(async ({ textDeltas }) => {
          expect(textDeltas).toBeDefined();
          await textDeltas!.delta(text);
          return { text, model: 'test-model' };
        });
      }

      // The parked Write left its file-history obligation durable.
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'written' }],
      } as never);
      const { server, loaded } = await loadReplacement();
      expect(loaded.status).toBe(200);
      const clientId = loaded.body.clientId as string;
      const recovery = loaded.body._meta?.[
        'qwen.daemon.managedRuntimeRecovery'
      ] as { checkpointId: string; activationId: string };
      const historyBefore = await replacementHeaders(
        supertest(server).get(`/session/${SESSION_ID}/files/history`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(historyBefore.body.history.pendingTurn).toBe(PROMPT_ID);
      const continued = await replacementHeaders(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
      expect(continued.status).toBe(200);
      await vi.waitFor(
        async () => {
          const status = await replacementHeaders(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      const historyAfter = await replacementHeaders(
        supertest(server).get(`/session/${SESSION_ID}/files/history`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(historyAfter.body.history.pendingTurn).toBeNull();
      const transcript = await replacementHeaders(
        supertest(server).get(`/session/${SESSION_ID}/transcript?limit=256`),
      ).set('X-Qwen-Client-Id', clientId);
      if (storage === 'chunked')
        expectFullStreamedAnswer(transcript.body, text);
      // The obligation is gone: a cold load and a file tool run normally.
      await replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
      const reloaded = await replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        toolProfile: FILE_PROFILE,
      });
      expect(reloaded.status).toBe(200);
      await replacementHeaders(
        supertest(server).delete(`/session/${SESSION_ID}`),
      );
    },
  );

  it('refuses the replay of a continuation that became recovery blocked', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // The continuation hits an unrecoverable write: the Session latches
    // blocked without a terminal record.
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('store gone')),
    );
    const send = () =>
      replacementHeaders(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const admitted = await send();
    expect(admitted.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // "accepted" is the only signal the coordinator ever got, but the Turn
    // will never settle — the replay must surface the refusal instead.
    const replayed = await send();
    expect(replayed.status).toBe(409);
    expect(replayed.body.code).toBe('hosted_turn_recovery_required');
    expect(replayed.body.reason).toBe('turn_blocked');
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('leaves the continuation re-drivable when the resume meets a retryable acquisition refusal', async () => {
    // A parked read-only turn carries no file-history pendingTurn marker,
    // so the continuation's resumeCommittedResults() reaches its
    // fall-through re-acquire — the only path on which a retryable Broker
    // refusal escapes raw.
    await parkToolTurn([
      {
        name: 'read_file',
        callId: 'call-1',
        args: { file_path: 'a.txt' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      },
    ] as never);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'contents' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // The continuation's re-acquire meets a retryable busy refusal: the
    // checkpoint's Runtime receipts are still unconsumed, so the Turn must
    // stay re-drivable (recovery-blocked) rather than settle terminally.
    acquireSpy.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
    );
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    release.mockClear();
    const send = () =>
      replacementHeaders(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const continued = await send();
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // No terminal record landed: the Turn is still there to drive.
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      (
        transcript.body.events as Array<{ type: string; promptId?: string }>
      ).filter(
        (event) =>
          (event.type === 'turn_complete' || event.type === 'turn_error') &&
          event.promptId === PROMPT_ID,
      ),
    ).toHaveLength(0);
    // A replay meets the refusal rather than re-answering a certified
    // admission that will never settle.
    const replayed = await send();
    expect(replayed.status).toBe(409);
    expect(replayed.body.code).toBe('hosted_turn_recovery_required');
    // Neither the recovery-blocked drive nor the replay's refusal hands the
    // adopted lease back: a release persists RELEASED, and the same-identity
    // re-acquire the takeover below depends on would conflict with
    // runtime_session_not_acquirable forever.
    expect(release).not.toHaveBeenCalled();
    // …and a fresh incarnation can take the same Turn over: the recovery
    // report is still offered, so the drive can be retried there.
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    const { server: restarted, loaded: reloaded } = await loadReplacement();
    expect(reloaded.status).toBe(200);
    expect(
      reloaded.body._meta?.['qwen.daemon.managedRuntimeRecovery'],
    ).toBeDefined();
    await replacementHeaders(
      supertest(restarted).delete(`/session/${SESSION_ID}`),
    );
  });

  it('retires the pending marker when the compensating settle runs after a drive failure', async () => {
    // The parked write_file Turn carries a durable file-history marker; the
    // continuation never reaches its resume, so the compensating settle
    // owns the retirement.
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // The drive's first projection read fails before any resume runs, so
    // the marker is still pending when the compensating settle lands.
    vi.spyOn(
      ManagedSessionRecordSink.prototype,
      'project',
    ).mockRejectedValueOnce(new Error('projection lost'));
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // The durable record, not a spy: the marker the parked Turn left is
    // retired before the Session goes quiet.
    const history = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(history.body.history.pendingTurn).toBeNull();
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('owes the compensating retirement when its write fails, and a settled prompt retires it', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    vi.spyOn(
      ManagedSessionRecordSink.prototype,
      'project',
    ).mockRejectedValueOnce(new Error('projection lost'));
    // The compensating settle's retirement write fails once: the marker
    // stays durable-owed rather than silently dropped.
    let failHistoryCommit = true;
    const originalCommit =
      LocalManagedSessionAuthority.prototype.commitDomainRecord;
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'commitDomainRecord',
    ).mockImplementation(async function (
      this: LocalManagedSessionAuthority,
      record,
      ...rest
    ) {
      if (failHistoryCommit && record.operation === 'commitFileHistory') {
        failHistoryCommit = false;
        throw new Error('history write rejected');
      }
      return originalCommit.call(this, record, ...rest);
    });
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // The failed drop left the settled Turn's marker pending…
    const owed = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(owed.body.history.pendingTurn).toBe(PROMPT_ID);
    // …and the next settled prompt's admission drive retires it.
    const freshPrompt = [{ type: 'text', text: 'next turn' }];
    const prompted = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt: freshPrompt,
        promptId: '88888888-8888-4888-8888-888888888888',
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(freshPrompt)).digest('hex')}`,
      });
    expect(prompted.status).toBe(202);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const retired = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(retired.body.history.pendingTurn).toBeNull();
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('replays a lost continue admission while the turn still runs', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // Hold the continued Turn open so the replay meets a running one — the
    // ordinary case, since a continuation drives the model for minutes.
    let releaseModel!: () => void;
    const modelGate = new Promise<{ text: string; model: string }>(
      (resolve) => {
        releaseModel = () => resolve({ text: 'done', model: 'test-model' });
      },
    );
    state.model.mockImplementationOnce(() => modelGate);
    const send = () =>
      replacementHeaders(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const admitted = await send();
    expect(admitted.status).toBe(200);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(1), {
      timeout: settleTimeoutMs(),
    });
    const replayed = await send();
    expect(replayed.status).toBe(200);
    expect(replayed.body.lastEventId).toBe(admitted.body.lastEventId);
    expect(state.model).toHaveBeenCalledTimes(1);
    // Let the held-open continuation finish before teardown removes its root.
    releaseModel();
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('settles a raw reconciliation failure as a terminal error and keeps the Session usable', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // The continuation's reconciliation escapes resumeCommittedResults()
    // raw. The 200 is already sent and no blocked-on-recovery re-drive
    // exists on this route, so the failure must settle the Turn terminally
    // instead of blocking it forever: only an already-wrapped recovery
    // error still lands in the recovery-blocked handler.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockRejectedValueOnce(
      new Error('warm gone'),
    );
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const transcript = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_error',
              promptId: PROMPT_ID,
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.recoveryBlocked).toBe(false);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // …and the durable pending-Turn obligation retired with it: a cold load
    // after detach is admitted instead of refused forever, or one warm-up
    // failure would brick the Session's file history.
    await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    const reloaded = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
    });
    expect(reloaded.status).toBe(200);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('retires the pending marker after the compensating terminal write too', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // The first terminal turn_result write fails once, so the marker
    // retirement must ride the outer catch's compensating path — or the
    // direct-settle retirement never runs and the cold load is refused.
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let failedOnce = false;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, recordToWrite) {
        if (!failedOnce && recordToWrite.subtype === 'turn_result') {
          failedOnce = true;
          throw new Error('settle-store hiccup');
        }
        return originalWrite.call(this, recordToWrite);
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockRejectedValueOnce(
      new Error('warm gone'),
    );
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const transcript = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_error',
              promptId: PROMPT_ID,
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    const reloaded = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
    });
    expect(reloaded.status).toBe(200);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('retires the pending marker through close when the retirement write fails once', async () => {
    const dropSpy = vi.spyOn(hostedHistory, 'dropPendingHostedFileHistoryTurn');
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'commitDomainRecord',
    ).mockRejectedValueOnce(new Error('history write rejected'));
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockRejectedValueOnce(
      new Error('warm gone'),
    );
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const transcript = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_error',
              promptId: PROMPT_ID,
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    // The retirement failed at the settle point: it stays owed instead of
    // dragging the settled Turn down with it — and nothing blocks.
    await vi.waitFor(() => expect(dropSpy).toHaveBeenCalled(), {
      timeout: settleTimeoutMs(),
    });
    const settledStatus = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(settledStatus.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    // …and close retires it, so the cold load is still admitted.
    await vi.waitFor(() => expect(dropSpy).toHaveBeenCalledTimes(2), {
      timeout: settleTimeoutMs(),
    });
    const reloaded = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
    });
    expect(reloaded.status).toBe(200);
    const reloadedStatus = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', reloaded.body.clientId as string);
    expect(reloadedStatus.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it.each([
    { exit: 'DELETE', drain: true },
    // The control plane closes a bound Session through the lifecycle: its
    // effects phase retries the owed cleanup before the detach.
    { exit: 'lifecycle', drain: false },
  ])(
    'retires the owed marker before $exit hands back a cleanup-owed recovered lease',
    async ({ exit, drain }) => {
      const cleanupStates: unknown[] = [];
      const appendEvent =
        LocalManagedSessionAuthority.prototype.appendExecutionEvent;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'appendExecutionEvent',
      ).mockImplementation(async function (
        this: LocalManagedSessionAuthority,
        ...args
      ) {
        const appended = await Reflect.apply(appendEvent, this, args);
        if (args[0].operation === 'hostedCleanup')
          cleanupStates.push(
            (
              args[1] as (sequence: number) => {
                payload: Record<string, unknown>;
              }
            )(0).payload['state'],
          );
        return appended;
      });
      await parkToolTurn(false, FILE_PROFILE, true);
      // The parked owner's Runtime binding committed a real cleanup
      // obligation: its release waits on the Turn's file-history marker.
      expect(cleanupStates).toEqual(['owed']);
      let stopConfirmed = false;
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
        async () => ({ state: stopConfirmed ? 'settled' : 'prepared' }),
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
        async () => {
          stopConfirmed = true;
        },
      );
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      const { server, loaded } = await loadReplacement(true);
      expect(loaded.status).toBe(200);
      const clientId = loaded.body.clientId as string;
      const recovery = loaded.body._meta?.[
        'qwen.daemon.managedRuntimeRecovery'
      ] as { checkpointId: string; activationId: string };
      // Only the cancellation's first retirement write fails: the
      // compensating path lands turn.settled and owes the marker.
      let failHistoryCommit = true;
      const originalCommit =
        LocalManagedSessionAuthority.prototype.commitDomainRecord;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'commitDomainRecord',
      ).mockImplementation(async function (
        this: LocalManagedSessionAuthority,
        record,
        ...rest
      ) {
        if (failHistoryCommit && record.operation === 'commitFileHistory') {
          failHistoryCommit = false;
          throw new Error('history write rejected');
        }
        return originalCommit.call(this, record, ...rest);
      });
      const send = () =>
        replacementHeaders(
          supertest(server).post(
            `/session/${SESSION_ID}/managed-runtime/cancel`,
          ),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({
            promptId: PROMPT_ID,
            checkpointId: recovery.checkpointId,
            activationId: recovery.activationId,
          });
      expect((await send()).status).toBe(503);
      expect((await send()).status).toBe(200);
      // The replay's handback is refused while the marker still names the
      // Turn, so the lease stays owed into the close.
      await vi.waitFor(
        () =>
          expect(log).toHaveBeenCalledWith(
            expect.stringContaining(
              'Original file history marker is still owed',
            ),
          ),
        { timeout: settleTimeoutMs() },
      );
      expect(release).not.toHaveBeenCalled();
      if (exit === 'DELETE') {
        await replacementHeaders(
          supertest(server).delete(`/session/${SESSION_ID}`),
        ).expect(204);
      } else {
        const authority = { operationId: 'close-op', claimGeneration: 1 };
        await replacementHeaders(
          supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({
            kind: 'close',
            sessionKey: {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              sessionId: SESSION_ID,
            },
            authority,
          })
          .expect(200);
        await replacementHeaders(
          supertest(server).post(`/session/${SESSION_ID}/detach`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({ authority })
          .expect(204);
      }
      // The marker is retired first, so the obligation releases the original
      // Runtime and is confirmed: no 204 with the lease never handed back,
      // and no lifecycle refused on every retry.
      expect(release).toHaveBeenCalledOnce();
      expect(release.mock.contexts[0]).toMatchObject({
        runtimeSessionId: hostedRuntimeSessionId(PROMPT_ID),
      });
      expect(release.mock.calls[0][0]).toEqual({
        bindingId: 'binding',
        generation: '1',
        ...(drain ? { drain: true } : {}),
      });
      expect(cleanupStates).toEqual(['owed', 'confirmed']);
    },
  );

  it("retires a settled Turn's pending marker on a fresh-incarnation load", async () => {
    const dropSpy = vi.spyOn(hostedHistory, 'dropPendingHostedFileHistoryTurn');
    await parkToolTurn();
    let stopConfirmed = false;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async () => ({ state: stopConfirmed ? 'settled' : 'prepared' }),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      async () => {
        stopConfirmed = true;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // The marker retirement's durable write stays refused through the
    // cancel *and* the close, so the Session's in-memory owed flag dies
    // with it while the durable marker survives into the next incarnation.
    const commitSpy = vi
      .spyOn(LocalManagedSessionAuthority.prototype, 'commitDomainRecord')
      .mockRejectedValue(new Error('history write rejected'));
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    // The retirement failure after the settle answers a retry-inviting 503,
    // but the compensating path still lands the terminal record.
    expect(cancelled.status).toBe(503);
    await vi.waitFor(
      async () => {
        const transcript = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_complete',
              promptId: PROMPT_ID,
              data: expect.objectContaining({ stopReason: 'cancelled' }),
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    await vi.waitFor(() => expect(dropSpy).toHaveBeenCalled(), {
      timeout: settleTimeoutMs(),
    });
    // The marker is still durable before the close…
    const before = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(before.body.history.pendingTurn).toBe(PROMPT_ID);
    // …and close()'s owed retirement fails against the same refused write,
    // so the marker strands across the incarnation boundary.
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    await vi.waitFor(
      () => expect(dropSpy.mock.calls.length).toBeGreaterThan(1),
      {
        timeout: settleTimeoutMs(),
      },
    );
    commitSpy.mockRestore();
    // A fresh incarnation's load retires the settled Turn's marker instead
    // of refusing on it forever.
    const restarted = await replacementApp();
    const reloadedFresh = await replacementHeaders(
      supertest(restarted).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
    });
    expect(reloadedFresh.status).toBe(200);
    const history = await replacementHeaders(
      supertest(restarted).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', reloadedFresh.body.clientId as string);
    expect(history.body.history.pendingTurn).toBeNull();
    const freshStatus = await replacementHeaders(
      supertest(restarted).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', reloadedFresh.body.clientId as string);
    expect(freshStatus.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(restarted).delete(`/session/${SESSION_ID}`),
    );
  });

  it('retires an owed file-history marker at admission, before the next write', async () => {
    const dropSpy = vi.spyOn(hostedHistory, 'dropPendingHostedFileHistoryTurn');
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'commitDomainRecord',
    ).mockRejectedValueOnce(new Error('history write rejected'));
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockRejectedValueOnce(
      new Error('warm gone'),
    );
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    // The continuation settled as an error and owes the pending marker's
    // retirement (its retirement write was refused above).
    await vi.waitFor(
      async () => {
        const transcript = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_error',
              promptId: PROMPT_ID,
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    await vi.waitFor(() => expect(dropSpy).toHaveBeenCalled(), {
      timeout: settleTimeoutMs(),
    });
    // The drop was invoked, but the drive's busy flag clears only in its
    // finally — wait for that too, or the next /prompt can meet a 409.
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // The new Turn's write needs an execution identity of its own — the
    // parked Turn's prepare mock still answers its own id.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '99999999-9999-4999-8999-999999999999',
    );
    // A fresh prompt whose model writes a file: the owed marker must retire
    // at admission — inside the busy flag — or this Turn's first write meets
    // the durable pending marker and blocks with no terminal record.
    const nextPromptId = '55555555-5555-4555-8555-555555555555';
    const nextCall = {
      name: 'write_file',
      callId: 'call-next',
      args: { file_path: 'next.txt', content: 'y' },
      isClientInitiated: false,
      prompt_id: nextPromptId,
    };
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [nextCall],
          [
            {
              functionCall: {
                id: nextCall.callId,
                name: nextCall.name,
                args: nextCall.args,
              },
            },
          ],
          'test-model',
          signal,
        ) as never,
    );
    const nextPrompt = [{ type: 'text', text: 'write next.txt' }];
    const admitted = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt: nextPrompt,
        promptId: nextPromptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(nextPrompt)).digest('hex')}`,
      });
    expect(admitted.status).toBe(202);
    await vi.waitFor(
      async () => {
        const transcript = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_complete',
              promptId: nextPromptId,
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    const after = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(after.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('skips the file-history retirement read on a completed continuation', async () => {
    const dropSpy = vi.spyOn(hostedHistory, 'dropPendingHostedFileHistoryTurn');
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const transcript = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_complete',
              promptId: PROMPT_ID,
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    // A completed continuation already reconciled inside resumeCommittedResults:
    // the settle tail must not pay another fallible durable round trip that
    // could turn a completed answer into an error.
    expect(dropSpy).not.toHaveBeenCalled();
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('logs the root cause when the recovered continuation fails pre-wrapped', async () => {
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // The reconcile sees a file-history snapshot that drifted from the
    // durable one, so resumeCommittedResults throws an already-wrapped
    // recovery error; the route must rethrow it as-is, or the blocked log
    // line names the wrapper instead of the cause an operator needs.
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'fileHistory',
    ).mockResolvedValueOnce({
      ownerSessionId: SESSION_ID,
      snapshots: [{ filePath: 'drifted' } as never],
      files: {},
    });
    const continued = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(continued.status).toBe(200);
    await vi.waitFor(
      async () => {
        const status = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('Original file history snapshots changed.'),
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  async function loadParkedRecovery() {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    const { server, loaded } = await loadReplacement();
    expect(loaded.status).toBe(200);
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    return { server, clientId: loaded.body.clientId as string, recovery };
  }

  it('refuses continue on a profile-less Session', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({ promptId: PROMPT_ID, checkpointId: 'x', activationId: 'x' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('recovery_unsupported');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  it('names a lost authorization read on continue and hands the lease back', async () => {
    const { server, clientId, recovery } = await loadParkedRecovery();
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockRejectedValue(
      new Error(
        `journal gone\n\u2028qwen serve: forged\x1b[2J${'x'.repeat(5000)}`,
      ),
    );
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    const releasesBefore = release.mock.calls.length;
    const refused = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, ...recovery });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('authorization_unreadable');
    // Strong oracle: the exact expected full line — the newline and the
    // escape sequence are removed outright, the unsafe-class member became
    // a space, and the detail is capped at 4096 before it is interpolated;
    // the filler rides up to that cap.
    const expectedDetailPrefix = 'Error: journal gone qwen serve: forged';
    const expectedLine = `qwen serve: Hosted Session ${SESSION_ID} continue: run authorization could not be read: ${expectedDetailPrefix}${'x'.repeat(4096 - expectedDetailPrefix.length)}`;
    expect(log.mock.calls.map(([emitted]) => emitted)).toContain(expectedLine);
    const line = log.mock.calls
      .map(([emitted]) => emitted)
      .find((emitted) => emitted.includes('could not be read'));
    expect(line).toBeDefined();
    expect(line?.length).toBeLessThan(4400);
    // eslint-disable-next-line no-control-regex
    expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(line).not.toMatch(
      /[\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/,
    );
    await vi.waitFor(
      () => expect(release.mock.calls.length).toBeGreaterThan(releasesBefore),
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('names a lost authorization read on cancel and keeps the lease owed', async () => {
    const { server, clientId, recovery } = await loadParkedRecovery();
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockRejectedValue(
      new Error(
        `journal gone\n\u2028qwen serve: forged\x1b[2J${'x'.repeat(5000)}`,
      ),
    );
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    const releasesBefore = release.mock.calls.length;
    const refused = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, ...recovery });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('authorization_unreadable');
    // Strong oracle: same exact-line pin as the continue sibling — the
    // newline and the escape sequence are removed outright, the
    // unsafe-class member became a space, and the detail is capped at 4096
    // before it is interpolated.
    const expectedDetailPrefix = 'Error: journal gone qwen serve: forged';
    const expectedLine = `qwen serve: Hosted Session ${SESSION_ID} cancel: run authorization could not be read: ${expectedDetailPrefix}${'x'.repeat(4096 - expectedDetailPrefix.length)}`;
    expect(log.mock.calls.map(([emitted]) => emitted)).toContain(expectedLine);
    const line = log.mock.calls
      .map(([emitted]) => emitted)
      .find((emitted) => emitted.includes('could not be read'));
    expect(line).toBeDefined();
    expect(line?.length).toBeLessThan(4400);
    // eslint-disable-next-line no-control-regex
    expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(line).not.toMatch(
      /[\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/,
    );
    expect(release.mock.calls.length).toBe(releasesBefore);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('names a not-runnable authorization on continue and hands the lease back', async () => {
    const { server, clientId, recovery } = await loadParkedRecovery();
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'invalid_state',
      message: 'checkpoint record ckpt-1 is not valid JSON.',
    } as never);
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    const releasesBefore = release.mock.calls.length;
    const refused = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, ...recovery });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('not_runnable');
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        'continue: run authorization not runnable: invalid_state: checkpoint record ckpt-1 is not valid JSON.',
      ),
    );
    // The retry-inviting refusal on the resume path returns the adopted
    // lease now, like the authorization-unreadable twin; a retry cannot
    // otherwise re-acquire it.
    await vi.waitFor(
      () => expect(release.mock.calls.length).toBeGreaterThan(releasesBefore),
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('names a not-runnable authorization on cancel and keeps the lease owed', async () => {
    const { server, clientId, recovery } = await loadParkedRecovery();
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'invalid_state',
      message: 'checkpoint record ckpt-1 is not valid JSON.',
    } as never);
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    const releasesBefore = release.mock.calls.length;
    const refused = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, ...recovery });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('not_runnable');
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        'cancel: run authorization not runnable: invalid_state: checkpoint record ckpt-1 is not valid JSON.',
      ),
    );
    // The cancellation path keeps the adopted lease owed: nothing here is
    // terminal, and a release would persist RELEASED — the retry could
    // never re-acquire that identity.
    expect(release.mock.calls.length).toBe(releasesBefore);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('omits the absent authorization message on a not-runnable refusal', async () => {
    const { server, clientId, recovery } = await loadParkedRecovery();
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'missing_checkpoint',
    } as never);
    const refused = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, ...recovery });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('not_runnable');
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('not runnable: missing_checkpoint'),
    );
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('undefined'));
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('names a runnable but unready continuation on continue', async () => {
    const { server, clientId, recovery } = await loadParkedRecovery();
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'runnable',
      checkpoint: { continuation: { phase: 'await_runtime' } },
    } as never);
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    const releasesBefore = release.mock.calls.length;
    const refused = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, ...recovery });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('continuation_not_ready');
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('continuation not ready: phase=await_runtime'),
    );
    await vi.waitFor(
      () => expect(release.mock.calls.length).toBeGreaterThan(releasesBefore),
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('strips control characters from the blocked authorization message', async () => {
    const { server, clientId, recovery } = await loadParkedRecovery();
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    // The message is Store-influenced free text: the single-line tag must
    // strip newlines and control sequences rather than replay them.
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'invalid_state',
      message: `invalid_state\n\u2028qwen serve: forged\x1b[2J${'x'.repeat(5000)}`,
    } as never);
    for (const route of ['continue', 'cancel'] as const) {
      log.mockClear();
      const refused = await replacementHeaders(
        supertest(server).post(
          `/session/${SESSION_ID}/managed-runtime/${route}`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ promptId: PROMPT_ID, ...recovery });
      expect(refused.status).toBe(409);
      expect(refused.body.reason).toBe('not_runnable');
      // Strong oracle: the exact expected full line — the newline and the
      // escape sequence are removed outright, the unsafe-class member
      // became a space, the detail is capped at 4096 before it is
      // interpolated, and the filler rides up to that cap.
      const expectedDetailPrefix = 'invalid_state qwen serve: forged';
      const expectedLine = `qwen serve: Hosted Session ${SESSION_ID} ${route}: run authorization not runnable: invalid_state: ${expectedDetailPrefix}${'x'.repeat(4096 - expectedDetailPrefix.length)}`;
      expect(log.mock.calls.map(([emitted]) => emitted)).toContain(
        expectedLine,
      );
      const line = log.mock.calls
        .map(([emitted]) => emitted)
        .find((emitted) => emitted.includes('not runnable'));
      expect(line).toBeDefined();
      // The message is capped at 4096 characters before it is interpolated.
      expect(line?.length).toBeLessThan(4400);
      // Oracles independent of the implementation: no C0/C1 control and no
      // code point of the log-line-unsafe class may survive into the line.
      // eslint-disable-next-line no-control-regex
      expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
      expect(line).not.toMatch(
        /[\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/,
      );
    }
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });
});
