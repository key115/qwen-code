/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  wakeDeps,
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
  storeFor,
  useRuntimeTakeover,
} from './hosted-harness-session-takeover.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import * as hostedHistory from './hosted-file-history.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import * as stdio from '../utils/stdioHelpers.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';

// 【補足】このファイルの役割: Hosted ハーネスセッションの「引き継ぎ（takeover）」のうち、
// 主に「キャンセル（cancel）」まわりの挙動を検証するテスト。
// 引き継ぎとは、ターン（Turn）の途中で所有プロセス（ハーネス世代）が死んだセッションを、別 bootId
// （BOOT_ID_2）の置き換えサーバーが POST /session/:id/load で読み込み、未決着のターンを決着させる仕組み。
// 主な検証観点:
//   - cancellationTakeover: true 付きの load が「所有者のいないパーキング中ターン」を CANCELLED で決着させるか
//   - 承認（approval）待ち・ツール実行中（Runtime）待ち・子エージェント待ちなど、待機の種類ごとの扱い
//   - 決着に必要なストア読み書きが失敗した場合に、決着をでっち上げず再試行可能な 409 を返すか
// 共通部品は hosted-harness-session.test-helper.ts（app/store/headers 等）と
// hosted-harness-session-takeover.test-helper.ts（parkToolTurn/loadReplacement 等）にある。
// テスト中の「R9」「P1-2」「round-N」等は、レビュー/検証ラウンドで見つかった不具合の識別子。
describe('Hosted Harness Runtime turn takeover', () => {
  // 【補足】各テスト前後の初期化・後片付け（一時ディレクトリ、モデルモック等）を登録する共通フック。
  useRuntimeTakeover();

  const CALL_B = {
    name: 'write_file',
    callId: 'call-2',
    args: { file_path: 'b.txt', content: 'y' },
    isClientInitiated: false,
    prompt_id: PROMPT_ID,
  };

  it.each([null, FILE_PROFILE])(
    'settles the cancellation of an ownerless parked Turn on the takeover load (profile=%s)',
    async (toolProfile) => {
      // Arm B: a Turn parked mid model round (the settlement write failed,
      // then its Harness generation died for good). The takeover load
      // carrying the explicit cancellation signal settles the park itself
      // — the writer fence on the load proves the producer generation is
      // dead — instead of refusing forever (round-6 wedge). With tools
      // configured but NOTHING settled (no execution ever ran, the park's
      // checkpoint names no work yet) the same split applies: tools vs the
      // Turn's unpaid Runtime work (P1-1).
      //
      // 日本語
      // アーム B: モデルのラウンド途中でパーキング（停止）したターン（決着レコードの書き込みが失敗し、
      // その後ハーネス世代が完全に死んだ）。明示的なキャンセル信号を持つ引き継ぎ load が、
      // 自らそのパーキングを決着させる — load に付く書き込みフェンス（writer fence）が、生成元の世代が
      // 死んでいることを証明するため — 永久に拒否し続ける（round-6 の固着: wedge）代わりに。
      // ツールが設定されていても何も決着していない（実行が一度も走らず、チェックポイントがまだ作業を
      // 指していない）場合も同じ切り分けが適用される: ツール側 vs ターンの未払い Runtime 作業（P1-1）。
      // 【補足】テストの流れ:
      //   1. セッション作成 → turn_result 書き込みだけ失敗させてプロンプト投入 → recoveryBlocked=true を待つ
      //   2. 元セッションを DELETE（所有者消滅）
      //   3. キャンセル信号なしの load は 409 で拒否されることを確認
      //   4. cancellationTakeover: true の load は 200 で決着し、ログに決着メッセージが出る
      //   5. /cancel は 204（もう中断するものがない）、次のプロンプトは受理され正常に完了する
      const server = await app(true);
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...(toolProfile === null ? {} : { toolProfile }),
      });
      expect(created.status).toBe(200);
      const clientId = created.body.clientId as string;
      // 【補足】レコード書き込み（ManagedSessionRecordSink.write）をスパイし、ターンの最終結果
      // （turn_result）の書き込みだけを失敗させる。他のレコードは本物の実装に委譲する。
      // これで「ターンは走ったが決着レコードが書けずパーキングした」状態を人工的に作る。
      // `function (this: ...)` は this の型注釈（TypeScript 固有。アロー関数だと this を束縛できない）。
      const originalWrite = ManagedSessionRecordSink.prototype.write;
      const write = vi
        .spyOn(ManagedSessionRecordSink.prototype, 'write')
        .mockImplementation(async function (
          this: ManagedSessionRecordSink,
          record,
        ) {
          if (record.subtype === 'turn_result')
            throw new Error('settlement unavailable');
          return originalWrite.call(this, record);
        });
      const prompt = [{ type: 'text', text: 'hello' }];
      // 【補足】プロンプト本文の SHA-256 ダイジェスト。サーバーは本文と突き合わせて改ざん/取り違えを検出する。
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      // 【補足】プロンプトは非同期に実行されるため、vi.waitFor で status をポーリングし、
      // 「実行中プロンプトなし・回復ブロック中（recoveryBlocked）」になるまで待つ。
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
      write.mockRestore();
      // 【補足】元プロセス側のセッションを閉じ、ターンの所有者がいない状態にする。
      await headers(supertest(server).delete(`/session/${SESSION_ID}`));
      // 【補足】stderr へのログ出力を握りつぶしつつ記録し、後で決着メッセージが出たかを検証する。
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});
      // Without the explicit signal the very same shape keeps the baseline
      // retriable refusal first: nothing may mint a canned CANCELLED record
      // for a wait whose owner could still exist (the collision guard).
      //
      // 日本語
      // 明示的なキャンセル信号がなければ、まったく同じ状態でもまず従来どおりの再試行可能な拒否（409）になる:
      // 所有者がまだ存在しうる待機に対して、決め打ちの CANCELLED レコードを作ってはならない（衝突ガード）。
      const parkedRefused = await replacementHeaders(
        supertest(await replacementApp()).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        passiveManagedRuntimeRecovery: true,
      });
      expect(parkedRefused.status).toBe(409);
      expect(parkedRefused.body.code).toBe('hosted_turn_recovery_required');
      // 【補足】今度はキャンセル信号（cancellationTakeover: true）付きで load する。
      // 引き継ぎ側がパーキング中ターンを CANCELLED として決着させ、200 を返すはず。
      const replacement = await replacementApp();
      const taken = await replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        passiveManagedRuntimeRecovery: true,
        cancellationTakeover: true,
      });
      expect(taken.status).toBe(200);
      expect(taken.body.recoveryRequired).toBeUndefined();
      expect(
        log.mock.calls
          .map(([line]) => line)
          .some((line) => line.includes('settles the cancelled park on load')),
      ).toBe(true);
      // The cancelled terminal is durable: the plain cancel route reads it
      // back as settled-at-tail (204, nothing left to abort), and the next
      // prompt admits — the park is closed, not hidden.
      //
      // 日本語
      // キャンセルによる終端（terminal）は永続化されている: 通常の cancel ルートは
      // 「末尾で決着済み」と読み取り（204、もう中断するものはない）、次のプロンプトも受理される —
      // パーキングは隠されたのではなく、きちんと閉じられている。
      const cancelled = await replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/cancel`),
      ).set('X-Qwen-Client-Id', taken.body.clientId as string);
      expect(cancelled.status).toBe(204);
      const fresh = [
        { type: 'text', text: 'second turn after the cancelled park' },
      ];
      const admitted = await replacementHeaders(
        supertest(replacement).post(`/session/${SESSION_ID}/prompt`),
      )
        .set('X-Qwen-Client-Id', taken.body.clientId as string)
        .send({
          prompt: fresh,
          promptId: randomUUID(),
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(fresh)).digest('hex')}`,
        });
      expect(admitted.status).toBe(202);
      await vi.waitFor(
        async () => {
          const status = await replacementHeaders(
            supertest(replacement).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', taken.body.clientId as string);
          expect(status.body.hasActivePrompt).toBe(false);
          expect(status.body.recoveryBlocked).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
    },
  );

  it.each([null, FILE_PROFILE])(
    'settles the cancellation takeover of a park that is not the first Turn (profile=%s)',
    async (toolProfile) => {
      // R9: Turn 1 completed first, so the sabotaged Turn 2 parks with
      // history behind it — a no-tool Session's restore basis is blocked
      // (history without a checkpoint) and a tool Session's checkpoint
      // names Turn 1, whose tools all settled and were consumed. Neither
      // shape owes Runtime work for a Turn that never reached a tool call;
      // the cancellation takeover settles them exactly like the
      // first-Turn park above.
      //
      // 日本語
      // R9: ターン 1 を先に完了させるので、妨害されたターン 2 は履歴を背負った状態でパーキングする —
      // ツールなしセッションでは復元基盤がブロックされ（チェックポイントのない履歴）、ツールありセッションでは
      // チェックポイントがターン 1（ツールはすべて決着・消費済み）を指す。どちらの形も、ツール呼び出しに
      // 到達しなかったターンについて Runtime 作業の未払いはないので、キャンセル引き継ぎは上の
      // 「最初のターンでのパーキング」とまったく同じように決着させる。
      // 【補足】「最初のターン」以外でも決着できることを確認する回帰テスト。
      const server = await app(true);
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...(toolProfile === null ? {} : { toolProfile }),
      });
      expect(created.status).toBe(200);
      const clientId = created.body.clientId as string;
      const first = [{ type: 'text', text: 'first turn completes' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt: first,
          promptId: randomUUID(),
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(first)).digest('hex')}`,
        })
        .expect(202);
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
      const originalWrite = ManagedSessionRecordSink.prototype.write;
      const write = vi
        .spyOn(ManagedSessionRecordSink.prototype, 'write')
        .mockImplementation(async function (
          this: ManagedSessionRecordSink,
          record,
        ) {
          if (record.subtype === 'turn_result')
            throw new Error('settlement unavailable');
          return originalWrite.call(this, record);
        });
      const prompt = [{ type: 'text', text: 'hello' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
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
      write.mockRestore();
      await headers(supertest(server).delete(`/session/${SESSION_ID}`));
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});
      const taken = await replacementHeaders(
        supertest(await replacementApp()).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        passiveManagedRuntimeRecovery: true,
        cancellationTakeover: true,
      });
      expect(taken.status).toBe(200);
      expect(taken.body.recoveryRequired).toBeUndefined();
      expect(
        log.mock.calls
          .map(([line]) => line)
          .some((line) => line.includes('settles the cancelled park on load')),
      ).toBe(true);
    },
  );

  it.each(['cancelled', 'decided'])(
    'settles a cancellation takeover whose durable approval already ended (state=%s)',
    async (durableState) => {
      // P1-2: the wait the USER owns is payable while requested; once the
      // durable record ends it, a CANCELLING takeover has only the
      // cancelled-wait answer — the approval copy the dead owner left
      // behind must not hold the session (plain attach + 409 streams
      // forever per round-7's probe).
      //
      // 日本語
      // P1-2: ユーザーが所有する待機（承認待ち）は requested の間は支払い可能（＝決着対象として扱える）だが、
      // 永続レコードがそれを終わらせた後は、キャンセル引き継ぎにとって「キャンセル済み待機」という答えしかない —
      // 死んだ所有者が残した承認のコピーがセッションを拘束してはならない
      // （round-7 の検証では、通常の attach と 409 が永遠に続いた）。
      // 【補足】action() を cancelled/decided に固定し、承認が既に終わったケースを作る。
      // キャンセル信号なしは 409、ありは 200 で決着することを確認する。
      await parkToolTurn();
      mockApprovalWaitAuthorization();
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'action',
      ).mockReturnValue({ state: durableState } as never);
      const parkedRefused = await replacementHeaders(
        supertest(await replacementApp()).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        toolProfile: FILE_PROFILE,
        passiveManagedRuntimeRecovery: true,
      });
      expect(parkedRefused.status).toBe(409);
      expect(parkedRefused.body.code).toBe('hosted_turn_recovery_required');
      const taken = await replacementHeaders(
        supertest(await replacementApp()).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        toolProfile: FILE_PROFILE,
        passiveManagedRuntimeRecovery: true,
        cancellationTakeover: true,
      });
      expect(taken.status).toBe(200);
      expect(taken.body.recoveryRequired).toBeUndefined();
    },
  );

  // A REAL checkpoint structurally read as an approval wait: the phase and
  // approval copy are overridden while identity, sequence and the rest of
  // the underlying authority pass through. The approval-only fixture clears
  // Runtime groups so its resolved checkpoint satisfies the write schema.
  //
  // 日本語
  // 本物のチェックポイントを、構造上「承認待ち」として読ませる: フェーズ（phase）と承認のコピーだけを
  // 上書きし、ID・シーケンス番号・その他の権限情報はそのまま通す。承認専用のフィクスチャでは
  // Runtime 関連のグループ（tools/runtime）をクリアし、解決後のチェックポイントが書き込みスキーマを満たすようにする。
  // 【補足】harnessRunAuthorization() は「このハーネスが今ターンを走らせてよいか」と現在のチェックポイントを
  // 返すメソッド。status が runnable のときだけ phase を await_action（承認待ち）に差し替える。
  // `as never` は型検査を黙らせるためのキャスト（テスト用の部分オブジェクトを渡すため）。
  function mockApprovalWaitAuthorization() {
    const original =
      LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
      const authorization = await original.call(this);
      if (authorization.status !== 'runnable') return authorization;
      return {
        ...authorization,
        checkpoint: {
          ...authorization.checkpoint,
          continuation: {
            ...authorization.checkpoint.continuation,
            phase: 'await_action',
          },
          approval: { state: 'requested', requestId: 'request-1' },
          tools: null,
          runtime: null,
        },
      } as never;
    });
  }

  it.each(['allow', 'deny'])(
    'settles the redriven cancellation takeover whose approval was answered since the attach (answer=%s)',
    async (optionId) => {
      // R9-2 + R9-3 (round-10/11 probes): the first takeover attaches
      // plain because the durable record says requested; the user answers
      // AFTER the attach through the real resolve route, so the
      // checkpoint copy stays the stale await_action one. The attached
      // branch never consulted the cancellation signal, and the passive
      // kernel threw the park back as an unknown phase. Now the settle
      // pays identically there, AND the wait closes with it — the SAME
      // Session's next prompt executes instead of failing its model-start
      // check on the obsolete phase.
      //
      // 日本語
      // R9-2 + R9-3（round-10/11 の検証）: 最初の引き継ぎは、永続レコードが requested なので通常どおり
      // attach する。ユーザーは attach の「後で」本物の resolve ルートから応答するため、チェックポイントの
      // コピーは古い await_action のまま残る。以前は attach 済みの分岐がキャンセル信号を見ず、
      // パッシブなカーネルが未知のフェーズとしてパーキングを突き返していた。現在はそこでも同じように
      // 決着させ、さらに待機も一緒に閉じる — 同じセッションの次のプロンプトが、古いフェーズのせいで
      // モデル開始チェックに失敗することなく実行される。
      // 【補足】流れ: パーキング → 承認待ち扱い（requested）で attach → 承認を allow/deny に変更 →
      // 同じサーバーにキャンセル信号付きで再 load（redriven load）→ 決着ログ・コミット履歴を検証。
      await parkToolTurn();
      mockApprovalWaitAuthorization();
      const action = vi
        .spyOn(LocalManagedSessionAuthority.prototype, 'action')
        .mockReturnValue({ state: 'requested' } as never);
      const { server, loaded } = await loadReplacement(true);
      expect(loaded.status).toBe(200);
      expect(loaded.body.recoveryRequired).toBeUndefined();
      // The wait the USER owns ends after the attach: the record decides,
      // the copy the dead owner left still says requested.
      //
      // 日本語
      // ユーザー所有の待機は attach の後に終わる: レコードは決定済みになるが、
      // 死んだ所有者が残したコピーはまだ requested のまま。
      action.mockReturnValue({
        state: optionId === 'allow' ? 'decided' : 'cancelled',
      } as never);
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});
      // 【補足】commitCheckpoint() をスパイしてコミットされたコマンド ID を記録する。
      // command は「固定のコマンド」か「状態から生成する関数」のどちらか（ユニオン型）なので、
      // typeof で分岐し、関数の場合はラップして生成結果の ID を拾う。本物の処理はそのまま実行する。
      const commits: string[] = [];
      const commitOriginal =
        LocalManagedSessionAuthority.prototype.commitCheckpoint;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'commitCheckpoint',
      ).mockImplementation(function (
        this: LocalManagedSessionAuthority,
        command,
        request,
        actor,
      ) {
        if (typeof command !== 'function') commits.push(command.commandId);
        return commitOriginal.call(
          this,
          typeof command === 'function'
            ? (state, coveredSequence) => {
                const assigned = command(state, coveredSequence);
                commits.push(assigned.commandId);
                return assigned;
              }
            : command,
          request,
          actor,
        );
      });
      const taken = await replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        passiveManagedRuntimeRecovery: true,
        cancellationTakeover: true,
      });
      expect(taken.status).toBe(200);
      expect(
        log.mock.calls
          .map(([line]) => line)
          .some((line) =>
            line.includes('settles the cancelled park on the redriven load'),
          ),
      ).toBe(true);
      // The same signal redriven inside the stream's landing window is a
      // re-answer, not a second settle: one Cancelled record total, and
      // no `turn:<id> is already committed` conflict in its place
      // (the round-10 minor).
      //
      // 日本語
      // ストリームの着地待ち時間内に同じ信号が再送されても、それは「再回答」であって 2 回目の決着ではない:
      // Cancelled レコードは合計 1 件だけで、代わりに `turn:<id> is already committed` の衝突も起きない
      // （round-10 の軽微な指摘）。
      // 【補足】再送に対する冪等性（idempotency）の確認。決着ログが 1 回だけ、takeover_unavailable が出ないこと。
      const raced = await replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: storeFor(BOOT_ID_2),
        passiveManagedRuntimeRecovery: true,
        cancellationTakeover: true,
      });
      expect(raced.status).toBe(200);
      expect(
        log.mock.calls
          .map(([line]) => line)
          .filter((line) =>
            line.includes('settles the cancelled park on the redriven load'),
          ),
      ).toHaveLength(1);
      expect(
        log.mock.calls
          .map(([line]) => line)
          .some((line) => line.includes('takeover_unavailable')),
      ).toBe(false);
      // The cancelled terminal is durable: the plain cancel route reads
      // settled-at-tail (204, nothing left to abort).
      //
      // 日本語
      // キャンセル終端は永続化済み: 通常の cancel ルートは「末尾で決着済み」と読む（204、中断対象なし）。
      const cancelled = await replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/cancel`),
      ).set('X-Qwen-Client-Id', taken.body.clientId as string);
      expect(cancelled.status).toBe(204);
      // And the cancelled settle closed the WAIT first: ahead of the
      // terminal record, the durable gate committed its own advance —
      // `model_output_committed`, a model-start family phase the next
      // prompt's run check accepts — so the checkpoint never dies one
      // phase behind the journal's terminal (R9-3, whose obsolete
      // `await_action` wedged the relief turn before it ever called the
      // model; the end-to-end relief-turn proof belongs to the
      // real-stack probe, whose approval-first park has no dangling
      // tool call to answer).
      //
      // 日本語
      // さらに、キャンセル決着は先に「待機」を閉じている: 終端レコードより前に、永続ゲートが自身の前進
      // — `model_output_committed`（次のプロンプトの実行チェックが受け入れる「モデル開始系」のフェーズ）—
      // をコミットしたので、チェックポイントがジャーナルの終端より 1 フェーズ遅れたまま止まることはない
      // （R9-3: 古い `await_action` のせいで、救済ターンがモデルを呼ぶ前に固着していた。
      // 救済ターンを端から端まで通す証明は実スタックの検証側が担う。そちらの承認先行パーキングには
      // 応答すべきぶら下がったツール呼び出しがないため）。
      expect(
        commits.some((id) => id.startsWith('harness:model_output_committed:')),
      ).toBe(true);
    },
  );

  it.each(['exception', 'missing_state'])(
    'refuses retriably when the wait-check reports %s, then settles on the replay',
    async (fault) => {
      // R9-5 (round-11 fault injection, both shapes): an exhausted store
      // retry used to hide as `undefined` inside the cancellation settle
      // — the cancelled terminal got minted over a wait the fault hid,
      // and the Session died on its stale checkpoint afterwards. Whether
      // the fault arrives as an exception or as the authority's own
      // blocked/missing_state verdict (its TransportError conversion
      // never throws), the answer is the same retriable refusal; once it
      // clears, the same shape settles.
      //
      // 日本語
      // R9-5（round-11 の障害注入、2 つの形の両方）: 以前は、ストアの再試行を使い切ったエラーが
      // キャンセル決着の中で `undefined` として隠れてしまい、障害で見えなくなった待機の上に
      // キャンセル終端が作られ、その後セッションは古いチェックポイントのせいで死んでいた。
      // 障害が例外として来ても、権限オブジェクト自身の blocked/missing_state 判定として来ても
      // （その TransportError 変換は例外を投げない）、答えは同じ再試行可能な拒否であり、
      // 障害が解消すれば同じ形で決着する。
      // 【補足】harnessRunAuthorization の 2 回目の呼び出しだけを失敗させ、
      // 1 回目の load は 409（何も決着しない）、2 回目の load は 200（決着）になることを確認する。
      await parkToolTurn();
      mockApprovalWaitAuthorization();
      const action = vi
        .spyOn(LocalManagedSessionAuthority.prototype, 'action')
        .mockReturnValue({ state: 'requested' } as never);
      const { server, loaded } = await loadReplacement(true);
      expect(loaded.status).toBe(200);
      expect(loaded.body.recoveryRequired).toBeUndefined();
      action.mockReturnValue({ state: 'decided' } as never);
      // The caller's wait-gate reads fine (#1); the settle's own
      // wait-check is the one that faults (#2) — mirroring the probe's
      // two faces of the same store failure.
      //
      // 日本語
      // 呼び出し側の待機ゲートの読み取り（1 回目）は正常で、決着処理自身の待機チェック（2 回目）が
      // 失敗する — 検証で見た「同じストア障害の 2 つの顔」を再現する。
      const authorizationMethod = LocalManagedSessionAuthority.prototype
        .harnessRunAuthorization as (
        this: LocalManagedSessionAuthority,
      ) => ReturnType<LocalManagedSessionAuthority['harnessRunAuthorization']>;
      let helperReads = 0;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'harnessRunAuthorization',
      ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
        helperReads += 1;
        if (helperReads === 2) {
          if (fault === 'exception') throw new Error('store transport failed');
          return { status: 'blocked', reason: 'missing_state' } as never;
        }
        return authorizationMethod.call(this);
      });
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});
      const send = () =>
        replacementHeaders(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        ).send({
          managedSessionStore: storeFor(BOOT_ID_2),
          passiveManagedRuntimeRecovery: true,
          cancellationTakeover: true,
        });
      const refused = await send();
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('hosted_turn_recovery_required');
      expect(
        log.mock.calls
          .map(([line]) => line)
          .some((line) => line.includes('settles the cancelled park')),
      ).toBe(false);
      // Nothing terminal was minted: the plain cancel still answers the
      // unsettled Turn honestly, exactly like pre-settle stock.
      //
      // 日本語
      // 終端は何も作られていない: 通常の cancel は、決着前の状態とまったく同じく、
      // 未決着のターンについて正直に（409 で）答える。
      const cancelled = await replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/cancel`),
      ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
      expect(cancelled.status).toBe(409);
      expect(cancelled.body.code).toBe('hosted_turn_recovery_required');
      // The fault gone, the same shape settles through the same annex.
      // 日本語: 障害が消えれば、同じ形が同じ付属経路（annex）を通って決着する。
      const taken = await send();
      expect(taken.status).toBe(200);
      expect(
        log.mock.calls
          .map(([line]) => line)
          .filter((line) =>
            line.includes('settles the cancelled park on the redriven load'),
          ),
      ).toHaveLength(1);
      const settled = await replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/cancel`),
      ).set('X-Qwen-Client-Id', taken.body.clientId as string);
      expect(settled.status).toBe(204);
    },
  );

  // 【補足】ツール実行中（await_runtime）でパーキングしたターンを、パッシブな引き継ぎで報告し、
  // managed-runtime/cancel ルートでキャンセルできることを検証する。
  // Broker（ワークスペースのツール実行を仲介する HostedWorkspaceBroker）の status/cancel/release をモックし、
  // cancel が呼ばれると status が settled になる「停止確認済み」の流れを模擬する。
  it('reports a parked execution passively and cancels the turn', async () => {
    await parkToolTurn();
    let stopConfirmed = false;
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockImplementation(async () => ({
        state: stopConfirmed ? 'settled' : 'prepared',
      }));
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockImplementation(async () => {
        stopConfirmed = true;
      });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    // Passive takeover adopts the original Runtime without dispatching work.
    // 日本語: パッシブな引き継ぎは、作業を送り出さずに元の Runtime をそのまま引き取る（adopt）。
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    // The owner may lose its first load reply after Harness registered it.
    // 日本語: 所有者は、ハーネスが登録した後に最初の load の応答を受け取り損ねることがある。
    // 【補足】そのため同じ load を再送しても同じ clientId が返る（冪等）ことを確認する。
    const reloaded = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.clientId).toBe(loaded.body.clientId);
    expect(acquireSpy).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
    const recovery = reloaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as {
      phase: string;
      checkpointId: string;
      activationId: string;
      executions: Array<Record<string, unknown>>;
    };
    expect(recovery.phase).toBe('await_runtime');
    expect(recovery.executions).toEqual([
      expect.objectContaining({
        outcome: 'known',
        status: { state: 'prepared' },
      }),
    ]);
    expect(status).toHaveBeenCalled();
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.accepted).toBe(true);
    expect(cancel).toHaveBeenCalledWith('66666666-6666-4666-8666-666666666666');
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    expect(transcript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    // The cancelled round's assistant functionCall must meet a journaled
    // tool_result, or the next turn's history is malformed for providers.
    //
    // 日本語
    // キャンセルされたラウンドのアシスタントの functionCall（ツール呼び出し）には、ジャーナルに記録された
    // tool_result が対応していなければならない。そうでないと、次のターンの履歴が LLM プロバイダーにとって
    // 不正な形になる（多くの API は「呼び出しに対する応答のない履歴」を拒否する）。
    const toolResults = (
      transcript.body.events as Array<{
        type: string;
        data?: {
          record?: {
            type?: string;
            message?: { parts?: Array<{ functionResponse?: { id?: string } }> };
          };
        };
      }>
    ).filter(
      (event) =>
        event.type === 'managed_journal_event' &&
        event.data?.record?.type === 'tool_result',
    );
    expect(
      toolResults.flatMap(
        (event) =>
          event.data?.record?.message?.parts?.map(
            (part) => part.functionResponse?.id,
          ) ?? [],
      ),
    ).toEqual([CALL.callId]);
    // A cancelled recovery must not wedge the session: the next turn runs.
    // 日本語: キャンセルされた回復がセッションを固着させてはならない: 次のターンは実行される。
    const nextPromptId = '44444444-4444-4444-8444-444444444444';
    const nextPrompt = [{ type: 'text', text: 'after cancel' }];
    const next = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        prompt: nextPrompt,
        promptId: nextPromptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(nextPrompt)).digest('hex')}`,
      });
    expect(next.status).toBe(202);
    await vi.waitFor(
      async () => {
        const later = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
        expect(later.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_complete',
              promptId: nextPromptId,
              data: expect.objectContaining({ stopReason: 'end_turn' }),
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    // Exactly once, across the whole lifecycle: the cancel route's own
    // release discharges the owed lease with its identity, so the teardown
    // skips what is now a redundant handback.
    //
    // 日本語
    // ライフサイクル全体でちょうど 1 回: cancel ルート自身の release が、未返却のリース（owed lease）を
    // その ID とともに返却するので、終了処理（teardown）は今や冗長になった返却（handback）を省略する。
    // 【補足】「リース（lease）」は Broker から借りた Workspace Runtime の利用権。acquire で借り、release で返す。
    // 二重返却や返却漏れがないことを release の呼び出し回数で検証している。
    expect(release).toHaveBeenCalledTimes(1);
  });

  // 【補足】cancel ルートの最初の status 読み取りが一時的な通信エラーで失敗（503）しても、
  // リースを返却せずに保持し続け（owed）、再試行で正常に決着・返却できることを検証する。
  it('keeps the lease owed when the cancel route fails transiently and settles on retry', async () => {
    await parkToolTurn();
    let released = false;
    let stopConfirmed = false;
    let failNextStatus = false;
    // Model the real Broker: once released, the same identity can never be
    // re-acquired and its reads refuse — a stray release must not stay green.
    //
    // 日本語
    // 本物の Broker を模倣する: 一度 release した ID は二度と acquire できず、読み取りも拒否される —
    // 誤った release があればテストが緑（成功）のままにならないようにするため。
    acquireSpy.mockImplementation(async () => {
      if (released)
        throw new HostedWorkspaceBrokerRejection(
          409,
          'runtime_session_not_acquirable',
        );
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async () => {
        if (released)
          throw new HostedWorkspaceBrokerRejection(
            404,
            'runtime_session_not_found',
          );
        if (failNextStatus) {
          failNextStatus = false;
          throw new Error('broker transport blip');
        }
        return { state: stopConfirmed ? 'settled' : 'prepared' };
      },
    );
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockImplementation(async () => {
        stopConfirmed = true;
      });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockImplementation(async () => {
        released = true;
      });
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as {
      checkpointId: string;
      activationId: string;
    };
    const cancelTurn = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // One transient transport failure on the cancel route's first read.
    // 日本語: cancel ルートの最初の読み取りで、一時的な通信障害を 1 回だけ起こす。
    failNextStatus = true;
    const first = await cancelTurn();
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('managed_runtime_cancel_failed');
    // The coordinator retries a failed cancel: the adopted lease must stay
    // owed, or the retried takeover can never be driven again.
    //
    // 日本語
    // コーディネーター（上位の制御側）は失敗した cancel を再試行する: 引き取ったリースは未返却のまま
    // 保持しなければならない。返却してしまうと、再試行された引き継ぎを二度と駆動できなくなる。
    expect(release).not.toHaveBeenCalled();
    const retried = await cancelTurn();
    expect(retried.status).toBe(200);
    expect(retried.body.accepted).toBe(true);
    expect(cancel).toHaveBeenCalledWith('66666666-6666-4666-8666-666666666666');
    // The only handback is the successful retry's own.
    // 日本語: 返却は、成功した再試行によるものの 1 回だけ。
    expect(release).toHaveBeenCalledTimes(1);
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    expect(transcript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】release が「想定外のコードを持つ 404」で失敗した場合、それを返却完了とみなさず、
  // リースを未返却のまま保持し、最終的に DELETE（クローズ）時に返却し直すことを検証する。
  it('keeps the lease owed when the handback 404 carries a foreign code', async () => {
    await parkToolTurn();
    // The parked execution already settled before the owner died: the
    // cancel only has to confirm it, settle the Turn, and release.
    //
    // 日本語
    // パーキングされた実行は、所有者が死ぬ前に既に決着している: cancel はそれを確認し、
    // ターンを決着させ、リースを返却するだけでよい。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    // A 404 whose code is not runtime_session_not_found — a gateway in
    // front of the Broker, or a Broker build without this route — says
    // nothing about the handback, so it must not certify one.
    //
    // 日本語
    // コードが runtime_session_not_found ではない 404 — Broker の前段にあるゲートウェイや、
    // このルートを持たない Broker のビルドが返すもの — は返却について何も語らないので、
    // 返却が完了した証拠として扱ってはならない。
    let foreign404 = true;
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockImplementation(async () => {
        if (foreign404) {
          foreign404 = false;
          throw new HostedWorkspaceBrokerRejection(
            404,
            'runtime_broker_route_not_found',
          );
        }
      });
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => undefined);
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
    // The foreign-coded 404 was not a completed handback: the failure is
    // logged and the lease stays owed for a later terminal route.
    //
    // 日本語
    // 想定外コードの 404 は返却完了ではない: 失敗はログに記録され、リースは後の終端ルートのために
    // 未返却のまま保持される。
    expect(release).toHaveBeenCalledTimes(1);
    expect(
      stderr.mock.calls
        .map(([line]) => line)
        .some((line) => line.includes('failed after the cancellation settled')),
    ).toBe(true);
    // Close is the terminal route with no later retry: it hands the owed
    // lease back itself instead of leaving the Workspace lease pinned.
    //
    // 日本語
    // クローズ（DELETE）は後続の再試行がない終端ルート: Workspace のリースを握ったままにせず、
    // 未返却のリースを自分で返却する。
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    expect(release).toHaveBeenCalledTimes(2);
  });

  // 【補足】終端レコード（turn_result）の書き込みが一度失敗しても、引き取ったリースを返却せず保持し、
  // 再送された cancel で決着・返却できること、さらに同じ cancel の再送が同じ結果を再生（replay）することを検証する。
  it('keeps the adoption owed through a failed terminal write and settles on the redriven cancel', async () => {
    await parkToolTurn();
    // The parked execution already settled before the owner died: the
    // cancel only has to confirm it, settle the Turn, and release.
    //
    // 日本語
    // パーキングされた実行は所有者の死の前に既に決着済み: cancel は確認・ターン決着・返却をするだけ。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let failTerminalWrite = false;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, record) {
        if (failTerminalWrite && record.subtype === 'turn_result') {
          failTerminalWrite = false;
          throw new Error('store hiccup');
        }
        return originalWrite.call(this, record);
      },
    );
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as {
      checkpointId: string;
      activationId: string;
    };
    const cancelTurn = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // A store hiccup on the terminal turn_result write only. Releasing the
    // adopted session before that write would leave the Turn unsettled with
    // its identity RELEASED — no retry could ever re-acquire it.
    //
    // 日本語
    // 終端の turn_result 書き込みだけでストアが一時的にしゃっくり（失敗）する。その書き込みより前に
    // 引き取ったセッションを release してしまうと、ターンは未決着のまま ID だけが RELEASED になり、
    // どの再試行もそれを再取得（re-acquire）できなくなる。
    failTerminalWrite = true;
    const first = await cancelTurn();
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('managed_runtime_cancel_failed');
    expect(release).not.toHaveBeenCalled();
    // The first attempt advanced the checkpoint before the write failed, so
    // the redriven cancel still carries the load-time snapshot. The daemon
    // never re-loads an attached Session, so the route re-admits it against
    // the current checkpoint — the owed, still-READY lease stays acquirable
    // for exactly this retry.
    //
    // 日本語
    // 最初の試行は書き込み失敗の前にチェックポイントを進めているため、再送された cancel は
    // load 時点のスナップショット（古い checkpointId）を持ったままになる。デーモンは attach 済みの
    // セッションを再 load しないので、ルートは現在のチェックポイントに対してそれを受け付け直す —
    // 未返却でまだ READY のリースは、まさにこの再試行のために取得可能なまま残っている。
    const retried = await cancelTurn();
    expect(retried.status).toBe(200);
    expect(retried.body.accepted).toBe(true);
    // The retry released once, after the terminal record landed.
    // 日本語: 再試行は、終端レコードが書き込まれた後に 1 回だけ返却した。
    expect(release).toHaveBeenCalledTimes(1);
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    expect(transcript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    // A replayed cancel replays at the admission watermark it was admitted
    // under, same as before.
    //
    // 日本語
    // 再送された cancel は、受理されたときの受付ウォーターマーク（admission watermark、イベント位置）で
    // 従来どおり再生される。
    // 【補足】lastEventId が再試行時と同じであることで、二重処理されずに同じ応答が返ったと分かる。
    const replayed = await cancelTurn();
    expect(replayed.status).toBe(200);
    expect(replayed.body.lastEventId).toBe(retried.body.lastEventId);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】引き継ぎ load の「ワークスペース書き込み可能性チェック（assertWritable）」が失敗して 409 になっても、
  // 引き取ったリースは返却せず保持し、その事実を 1 回だけログ（stays owed）に出すことを検証する。
  // state.assertWritable は test-helper が用意したモックで、1 回目（復元段階）は成功、2 回目（回復後）は失敗させる。
  it('keeps the lease owed when the takeover load cannot verify workspace writes', async () => {
    await parkToolTurn();
    let released = false;
    acquireSpy.mockImplementation(async () => {
      if (released)
        throw new HostedWorkspaceBrokerRejection(
          409,
          'runtime_session_not_acquirable',
        );
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockImplementation(async () => {
        released = true;
      });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => undefined);
    // The restore-stage write probe passes, so the passive takeover adopts
    // first; the post-recovery probe then rejects once.
    //
    // 日本語
    // 復元段階の書き込みプローブは通るので、パッシブな引き継ぎはまずリースを引き取る。
    // その後、回復後のプローブが 1 回だけ拒否する。
    state.assertWritable
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('writer lost'));
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(409);
    expect(loaded.body.code).toBe('hosted_turn_recovery_required');
    expect(stderr.mock.calls.map(([line]) => line)).toContain(
      `qwen serve: Hosted Session ${SESSION_ID} load refused (workspace_writable): Error: writer lost`,
    );
    expect(acquireSpy).toHaveBeenCalled();
    // The refusal invited a retried takeover load: the adopted lease must
    // stay owed — but never silently, since a Session closed before
    // registration leaves no route to hand it back.
    //
    // 日本語
    // この拒否は引き継ぎ load の再試行を促すものなので、引き取ったリースは未返却のまま保持する —
    // ただし黙ってではない。登録前に閉じられたセッションには返却する経路が残らないため、ログに残す。
    expect(release).not.toHaveBeenCalled();
    const owedLines = () =>
      stderr.mock.calls.filter(
        ([line]) =>
          typeof line === 'string' &&
          line.includes('stays owed') &&
          line.includes(PROMPT_ID),
      );
    expect(owedLines()).toHaveLength(1);
    // The retried takeover on the same daemon re-acquires the READY
    // identity idempotently and reports.
    //
    // 日本語
    // 同じデーモンで再試行された引き継ぎは、READY の ID を冪等に再取得し、回復情報を報告する
    // （stays owed のログは増えない）。
    const reloaded = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(reloaded.status).toBe(200);
    expect(
      reloaded.body._meta?.['qwen.daemon.managedRuntimeRecovery'],
    ).toBeDefined();
    expect(owedLines()).toHaveLength(1);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】書き込みチェックが毎回失敗し続ける場合でも、リースは決して返却せず、「未返却」の報告は
  // ID ごとに 1 回だけ行うこと。成功した load で記録がクリアされ、次の失敗では再び報告されることを検証する。
  it('records the owed adoption when every takeover load refuses the workspace writes', async () => {
    await parkToolTurn();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => undefined);
    const owedLines = () =>
      stderr.mock.calls.filter(
        ([line]) =>
          typeof line === 'string' &&
          line.includes('stays owed') &&
          line.includes(PROMPT_ID),
      );
    // The probe rejects after every adoption, on every attempt: the refusal
    // is persistent, so the same daemon keeps refusing.
    //
    // 日本語
    // プローブは毎回の試行で、引き取りの後に必ず拒否する: 拒否が持続するので、同じデーモンは拒否し続ける。
    // 【補足】probeCalls が偶数回目（＝各 load の 2 回目のチェック）のときだけ例外を投げる。
    let probeCalls = 0;
    state.assertWritable.mockImplementation(async () => {
      probeCalls += 1;
      if (probeCalls % 2 === 0) throw new Error('writer lost');
    });
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(409);
    expect(stderr.mock.calls.map(([line]) => line)).toContain(
      `qwen serve: Hosted Session ${SESSION_ID} load refused (workspace_writable): Error: writer lost`,
    );
    const second = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(second.status).toBe(409);
    // Every refused attempt re-adopts the same READY identity — never
    // releasing it, or the wedge this PR removes would reopen — while the
    // stranded adoption is reported exactly once per identity, by name.
    //
    // 日本語
    // 拒否された試行はそれぞれ同じ READY の ID を引き取り直す — 決して返却しない（返却すると、この PR が
    // 取り除いた固着が再発する）— 一方で、取り残された引き取りは ID ごとに名前付きでちょうど 1 回だけ報告される。
    expect(acquireSpy).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
    expect(owedLines()).toHaveLength(1);
    // The next successful load drains the record, so a later refusal must
    // report again rather than stay silent on a stale one.
    //
    // 日本語
    // 次に成功した load が記録を消化するので、後の拒否は古い記録を理由に黙ることなく、もう一度報告しなければならない。
    state.assertWritable.mockImplementation(async () => undefined);
    probeCalls = 0;
    const third = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(third.status).toBe(200);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    state.assertWritable.mockImplementation(async () => {
      probeCalls += 1;
      if (probeCalls % 2 === 0) throw new Error('writer lost');
    });
    probeCalls = 0;
    const fourth = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(fourth.status).toBe(409);
    expect(owedLines()).toHaveLength(2);
    // Only the successful Session's own teardown released anything.
    // 日本語: 何かを返却したのは、成功したセッション自身の終了処理だけ。
    expect(release).toHaveBeenCalledTimes(1);
  });

  // 【補足】回復したターンを continue で駆動し、モデル呼び出しを回復不能エラーで失敗させて
  // セッションを「回復ブロック中」にする。その状態の cancel は 409（turn_blocked）で拒否され、
  // リースは返却されず、最後の DELETE で 1 回だけ返却されることを検証する。
  it('keeps the lease held when the cancel meets a blocked session', async () => {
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
    // Drive the recovered turn, then flip the session blocked with an
    // unrecoverable write — same mechanism the continuation fixture uses.
    //
    // 日本語
    // 回復したターンを駆動し、回復不能な書き込みでセッションをブロック状態に切り替える —
    // 継続（continuation）用フィクスチャと同じ仕組み。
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
    // The recovery-blocked exit keeps the adopted lease held: no handback is
    // attempted there, since a successful release would persist RELEASED and
    // the next takeover's same-identity re-acquire would conflict forever.
    //
    // 日本語
    // 回復ブロックでの終了は、引き取ったリースを保持したままにする: そこでは返却を試みない。
    // 返却が成功すると RELEASED が永続化され、次の引き継ぎによる同一 ID の再取得が永遠に衝突するため。
    expect(release).not.toHaveBeenCalled();
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.code).toBe('hosted_turn_recovery_required');
    expect(cancelled.body.reason).toBe('turn_blocked');
    // The blocked refusal must not hand back an owed lease: the workspace
    // outlives this refusal, and a RELEASED identity can never be
    // re-acquired by the retirement-time retry.
    //
    // 日本語
    // ブロックによる拒否で未返却のリースを返してはならない: ワークスペースはこの拒否より長く生き続け、
    // RELEASED になった ID は、退役（retirement）時の再試行で二度と再取得できないため。
    expect(release).not.toHaveBeenCalled();
    // The close owns the adopted lease's single handback.
    // 日本語: 引き取ったリースのただ 1 回の返却は、クローズ（DELETE）が受け持つ。
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    expect(release).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じ回復 cancel が 2 本同時に届いた場合に、Broker.cancel は 1 回だけ呼ばれ、
  // 両方とも 200（同じ lastEventId）を返し、turn_complete も 1 件だけになることを検証する（並行制御の確認）。
  // 子エージェント（HostedChildAgentSession）の cancelSourcePrompt（子エージェント側を止める「フェンス」）を
  // Promise のゲートで止め、テスト側から releaseFirst/releaseSecond/releaseBroker で順番に解放して
  // 競合のタイミングを決定的に再現する。firstCompleted=true なら 1 本目が完了してから 2 本目を解放する。
  it.each([false, true])(
    'claims recovery cancellation once after concurrent child fences (first completed: %s)',
    async (firstCompleted) => {
      await parkToolTurn();
      let stopped = false;
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
        async () => ({
          state: stopped ? 'settled' : 'prepared',
        }),
      );
      const { server, loaded } = await loadReplacement(true);
      expect(loaded.status).toBe(200);
      // 【補足】wakeDeps.last は test-helper が捕捉した、直近に起動されたセッションの依存オブジェクト。
      // そこから常駐セッションを取り出し、子エージェント機能を有効化して HostedChildAgentSession を差し込む。
      // `let x!: T` の `!` は「後で必ず代入される」ことをコンパイラに伝える確定代入アサーション。
      const resident = (
        wakeDeps.last as {
          session: {
            managed: Awaited<ReturnType<typeof openManagedSession>>;
            publicChildAgentsVersion?: 1;
            childAgents?: HostedChildAgentSession;
          };
        }
      ).session;
      resident.publicChildAgentsVersion = 1;
      resident.childAgents = new HostedChildAgentSession(
        {
          authority: resident.managed.authority,
          resources: resident.managed.resources,
        },
        resident.managed.authority.sessionHeader.sessionKey,
      );
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      let releaseBroker!: () => void;
      const gates = [
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
        new Promise<void>((resolve) => {
          releaseSecond = resolve;
        }),
      ];
      const brokerGate = new Promise<void>((resolve) => {
        releaseBroker = resolve;
      });
      const original = HostedChildAgentSession.prototype.cancelSourcePrompt;
      let fenceCount = 0;
      const fence = vi
        .spyOn(HostedChildAgentSession.prototype, 'cancelSourcePrompt')
        .mockImplementation(async function (
          this: HostedChildAgentSession,
          promptId,
          commit,
        ) {
          await gates[fenceCount++];
          await original.call(this, promptId, commit);
        });
      const cancel = vi
        .mocked(HostedWorkspaceBroker.prototype.cancel)
        .mockImplementation(async () => {
          await brokerGate;
          stopped = true;
        });
      cancel.mockClear();
      const recovery = loaded.body._meta?.[
        'qwen.daemon.managedRuntimeRecovery'
      ] as {
        checkpointId: string;
        activationId: string;
      };
      const send = () =>
        replacementHeaders(
          supertest(server).post(
            `/session/${SESSION_ID}/managed-runtime/cancel`,
          ),
        )
          .set('X-Qwen-Client-Id', loaded.body.clientId as string)
          .send({
            promptId: PROMPT_ID,
            checkpointId: recovery.checkpointId,
            activationId: recovery.activationId,
          });
      const completed: supertest.Response[] = [];
      const record = (response: supertest.Response) => {
        completed.push(response);
        return response;
      };
      const first = send().then(record);
      const second = send().then(record);
      try {
        await vi.waitFor(() => expect(fence).toHaveBeenCalledTimes(2), {
          timeout: settleTimeoutMs(),
        });
        releaseFirst();
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1), {
          timeout: settleTimeoutMs(),
        });
        if (firstCompleted) {
          releaseBroker();
          await vi.waitFor(() => expect(completed).toHaveLength(1), {
            timeout: settleTimeoutMs(),
          });
          expect(completed[0].status).toBe(200);
        }
        releaseSecond();
        await vi.waitFor(
          () =>
            expect(
              completed.length > (firstCompleted ? 1 : 0) ||
                cancel.mock.calls.length > 1,
            ).toBe(true),
          {
            timeout: settleTimeoutMs(),
          },
        );
        expect(cancel).toHaveBeenCalledTimes(1);
        releaseBroker();
        const responses = await Promise.all([first, second]);
        expect(responses.map((response) => response.status)).toEqual([
          200, 200,
        ]);
        expect(responses[1].body.lastEventId).toBe(
          responses[0].body.lastEventId,
        );
        const events = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
        expect(
          events.body.events.filter(
            (event: { type: string; promptId?: string }) =>
              event.type === 'turn_complete' && event.promptId === PROMPT_ID,
          ),
        ).toHaveLength(1);
      } finally {
        releaseFirst();
        releaseSecond();
        releaseBroker();
        await Promise.allSettled([first, second]);
        await replacementHeaders(
          supertest(server).delete(`/session/${SESSION_ID}`),
        );
      }
    },
  );

  it('answers a settled cancellation even when the final handback fails', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockRejectedValueOnce(new Error('broker unreachable'))
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as {
      checkpointId: string;
      activationId: string;
    };
    const cancelTurn = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // The terminal record is durable before the handback runs, so a release
    // failure must not refuse an already-settled cancellation.
    //
    // 日本語
    // 終端レコードは返却処理の前に永続化されているので、release の失敗で既に決着した
    // キャンセルを拒否してはならない。
    const cancelled = await cancelTurn();
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.accepted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    expect(transcript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    // The admission survives the failed handback: a replay still replays at
    // its watermark, and the replay discharges the owed lease — the failed
    // handback (call 1) plus the replay's own (call 2).
    //
    // 日本語
    // 受付（admission）は返却失敗の後も生き残る: 再送は引き続きそのウォーターマークで再生され、
    // 再送が未返却のリースを返却する — 失敗した返却（1 回目）と再送自身の返却（2 回目）。
    const replayed = await cancelTurn();
    expect(replayed.status).toBe(200);
    expect(replayed.body.lastEventId).toBe(cancelled.body.lastEventId);
    expect(release).toHaveBeenCalledTimes(2);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    // The teardown must not re-release an already-discharged lease.
    // 日本語: 終了処理は、既に返却済みのリースを再度 release してはならない。
    expect(release).toHaveBeenCalledTimes(2);
  });

  // 【補足】Broker が停止を確認できない（cancel は受理したが、その後 status が読めない）場合、
  // 終端レコードを書かずに 503 を返し、ターンは実行中扱いのまま残ること。再試行で停止が確認できれば決着することを検証する。
  it('refuses to settle a cancellation the Broker never confirmed', async () => {
    await parkToolTurn();
    // The cancel is accepted but the stop can never be observed: the
    // execution state becomes unreadable right after it.
    //
    // 日本語
    // cancel 自体は受け付けられるが、停止を観測できない: 直後から実行状態が読めなくなる。
    // 【補足】status は 1 回目 prepared、2 回目 executing、以降は例外を投げる。
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'prepared' })
      .mockResolvedValueOnce({ state: 'executing' })
      .mockRejectedValue(new Error('broker gone'));
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const cancelled = await send();
    expect(cancelled.status).toBe(503);
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    // No terminal record may land while the stop is unconfirmed, and the
    // owned Turn keeps the Session refused rather than reading as settled.
    //
    // 日本語
    // 停止が未確認の間は終端レコードを書いてはならず、所有されたターンは決着済みとは読まれずに
    // セッションを拒否状態（実行中扱い）に保つ。
    expect(
      (
        transcript.body.events as Array<{ type: string; promptId?: string }>
      ).filter(
        (event) =>
          event.type === 'turn_complete' && event.promptId === PROMPT_ID,
      ),
    ).toHaveLength(0);
    const between = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(between.body.hasActivePrompt).toBe(true);
    // The coordinator's retry re-drives the same cancellation to settlement.
    // 日本語: コーディネーターの再試行が、同じキャンセルを決着まで駆動し直す。
    let stopConfirmed = false;
    status.mockImplementation(async () => ({
      state: stopConfirmed ? 'settled' : 'prepared',
    }));
    cancel.mockImplementation(async () => {
      stopConfirmed = true;
    });
    const retried = await send();
    expect(retried.status).toBe(200);
    await vi.waitFor(
      async () => {
        const later = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(later.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】2 つのツール実行（call-1=EXEC_A, call-2=EXEC_B）を持つパーキングで、
  // 1 回目の cancel で「停止を観測できなかった」実行 A を、2 回目の再試行で誤って「キャンセル済み」と
  // 認定しないこと（A は unknown、B は cancelled として記録される）を検証する。
  // 試行間で「観測できなかった実行の集合」が引き継がれていることの確認。
  it('keeps an unobserved execution honest when the retry re-reads it as stopped', async () => {
    await parkToolTurn([CALL, CALL_B]);
    const EXEC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const EXEC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    // Attempt 1: the first execution is read executing, cancelled, and then
    // its record vanishes — counted as unobserved — before the second
    // execution's still-reconcilable unknown throws the stop away,
    // discarding the counted set with the return value.
    //
    // 日本語
    // 試行 1: 最初の実行は executing と読まれ、キャンセルされ、その後レコードが消える（未観測として数えられる）。
    // その後、2 つ目の実行の「まだ照合可能な unknown」が停止処理を投げ捨て、戻り値とともに
    // 数えた集合も破棄される。
    let vanished = false;
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockImplementation(async (id) => {
        if (id === EXEC_A) return vanished ? undefined : { state: 'executing' };
        return { state: 'unknown' };
      });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      async (id) => {
        if (id === EXEC_A) vanished = true;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const first = await send();
    expect(first.status).toBe(503);
    expect(
      (
        (
          await replacementHeaders(
            supertest(server).get(`/session/${SESSION_ID}/transcript`),
          ).set('X-Qwen-Client-Id', clientId)
        ).body.events as Array<{ type: string }>
      ).filter((event) => event.type === 'turn_complete'),
    ).toHaveLength(0);
    // Attempt 2: the reclaimed record now reads as already-stopped to the
    // fresh stop, so only the carried set keeps the retry from certifying a
    // witnessed cancellation nobody observed.
    //
    // 日本語
    // 試行 2: 回収されたレコードは新しい停止処理からは「既に停止済み」と読めてしまう。そのため、
    // 引き継がれた集合だけが、誰も観測していないキャンセルを「目撃済み」と認定する再試行を防ぐ。
    status.mockImplementation(async (id) =>
      id === EXEC_B ? { state: 'settled' } : undefined,
    );
    const retried = await send();
    expect(retried.status).toBe(200);
    expect(retried.body.accepted).toBe(true);
    const settled = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    // 【補足】トランスクリプトの tool_result レコードから「callId → executionStatus」の Map を作る。
    // `as const` はタプル型 [id, status] として推論させるため（配列型に広がるのを防ぐ）。
    const outcomes = new Map(
      (settled.body.events as Array<{ data?: { record?: ChatRecord } }>)
        .flatMap((event) =>
          event.data?.record?.type === 'tool_result' &&
          event.data.record.daemonPromptId === PROMPT_ID
            ? [event.data.record]
            : [],
        )
        .map((record) => {
          const response = record.message?.parts?.[0]?.functionResponse;
          return [
            response?.id,
            (response?.response as Record<string, unknown> | undefined)?.[
              'executionStatus'
            ],
          ] as const;
        }),
    );
    expect(outcomes.get('call-1')).toBe('unknown');
    expect(outcomes.get('call-2')).toBe('cancelled');
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】決着処理自身の権限読み取り（3 回目の harnessRunAuthorization）が missing_state を返した場合、
  // 何も記録せず 503 を返し、受付も破棄されるので、再試行は「再生」ではなく停止処理からやり直すことを検証する。
  it('keeps the cancellation re-drivable when the settle cannot verify the park', async () => {
    await parkToolTurn();
    // The stop proves quickly (the execution is already settled), so only
    // the settle's own authorization read — tens of seconds after the
    // admission and stop reads — comes back non-runnable.
    //
    // 日本語
    // 停止はすぐに証明される（実行は既に決着済み）ので、受付と停止の読み取りから数十秒後に行われる
    // 決着処理自身の権限読み取りだけが runnable でない結果を返す、という状況を作る。
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValue({ state: 'settled' });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const original =
      LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
    let authorizationReads = 0;
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
      authorizationReads += 1;
      if (authorizationReads === 3)
        return { status: 'blocked', reason: 'missing_state' } as never;
      return original.call(this);
    });
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const cancelled = await send();
    // A settle that could not verify the park journaled nothing, so the
    // route must answer the retry-inviting refusal — never a 200 over a
    // terminal record the parked executions did not earn.
    //
    // 日本語
    // パーキングを検証できなかった決着処理は何もジャーナルに書いていないので、ルートは再試行を促す
    // 拒否を返さなければならない — パーキング中の実行が正当に得ていない終端レコードの上で 200 を返してはならない。
    expect(cancelled.status).toBe(503);
    expect(cancelled.body.code).toBe('managed_runtime_cancel_failed');
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      (
        transcript.body.events as Array<{ type: string; promptId?: string }>
      ).filter(
        (event) =>
          event.type === 'turn_complete' && event.promptId === PROMPT_ID,
      ),
    ).toHaveLength(0);
    const between = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(between.body.hasActivePrompt).toBe(true);
    // The admission was dropped with the failure, so the coordinator's
    // retry re-drives the stop instead of replaying a watermark — the
    // broker read proves the drive re-ran.
    //
    // 日本語
    // 受付は失敗とともに破棄されたので、コーディネーターの再試行はウォーターマークを再生するのではなく
    // 停止処理を駆動し直す — Broker の status 読み取りが呼ばれたことが、駆動が再実行された証拠になる。
    status.mockClear();
    const retried = await send();
    expect(retried.status).toBe(200);
    expect(retried.body.accepted).toBe(true);
    expect(status).toHaveBeenCalled();
    const settled = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      (
        settled.body.events as Array<{ type: string; promptId?: string }>
      ).filter(
        (event) =>
          event.type === 'turn_complete' && event.promptId === PROMPT_ID,
      ),
    ).toHaveLength(1);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】cancel に渡す checkpointId/activationId（回復の ID）が現在の回復と一致しない場合、
  // 409 hosted_recovery_identity_mismatch で拒否し、Broker.cancel も呼ばず、何も記録しないことを検証する。
  // 古い世代（epoch）からの取り違えた要求で誤ってターンを終わらせないための防御。
  it('refuses cancel with a mismatched recovery identity', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: 'ckpt-from-another-epoch',
        activationId: 'activation-from-another-epoch',
      });
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.code).toBe('hosted_recovery_identity_mismatch');
    expect(cancel).not.toHaveBeenCalled();
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      (transcript.body.events as Array<{ type: string }>).filter(
        (event) => event.type === 'turn_complete',
      ),
    ).toHaveLength(0);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】1 本目の cancel が処理中（Broker.cancel がゲートで止まっている）のときに、応答を失ったクライアントが
  // 同じ cancel を再送した場合、再送は処理中の受付に合流して 200 を返し、最終的に両者の lastEventId が一致することを検証する。
  it('replays a lost cancel admission at its watermark while it runs', async () => {
    await parkToolTurn();
    let stopConfirmed = false;
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockImplementation(async () => ({
        state: stopConfirmed ? 'settled' : 'prepared',
      }));
    // Hold the cancel's confirmation open so the replay meets it in flight.
    // 日本語: cancel の確認を開いたままにして、再送が処理中のそれに出会うようにする。
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      () => cancelGate,
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // The stop step's first status read proves the first cancel was admitted
    // (the route registers the admission before the body runs), so the replay
    // deterministically meets the in-flight admission — polling /status
    // cannot prove this once a takeover also reports the Session in flight.
    //
    // 日本語
    // 停止ステップの最初の status 読み取りが、1 本目の cancel が受け付けられたことを証明する
    // （ルートは本体の実行前に受付を登録する）。そのため再送は決定的に処理中の受付に出会う —
    // 引き継ぎ自体もセッションを処理中と報告するので、/status のポーリングではこれを証明できない。
    let stopStarted!: () => void;
    const stopStartedGate = new Promise<void>((resolve) => {
      stopStarted = resolve;
    });
    status.mockImplementation(async () => {
      stopStarted();
      return { state: stopConfirmed ? 'settled' : 'prepared' };
    });
    // supertest Test objects are lazy: only a continuation sends the request.
    // Arm the first cancel without awaiting it — its reply lands only after
    // the cancelGate below is released.
    //
    // 日本語
    // supertest の Test オブジェクトは遅延評価: then 等の継続を付けたときに初めてリクエストが送られる。
    // 1 本目の cancel を await せずに発射しておく — その応答は下の cancelGate が解放された後に届く。
    // 【補足】`void first.then(...)` は送信を開始させつつ、未処理の Promise 拒否（unhandled rejection）を防ぐため。
    const first = send();
    void first.then(
      () => undefined,
      () => undefined,
    );
    await stopStartedGate;
    const replayed = await send();
    expect(replayed.status).toBe(200);
    expect(replayed.body.accepted).toBe(true);
    stopConfirmed = true;
    releaseCancel();
    const answered = await first;
    expect(answered.status).toBe(200);
    expect(replayed.body.lastEventId).toBe(answered.body.lastEventId);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】Broker 上で実行が既に abandoned（終端的に放棄済み）の場合、回復情報にその状態がそのまま報告され、
  // cancel は Broker.cancel を呼ばずに決着でき、tool_result には「観測できなかった（unknown）」と正直に記録されることを検証する。
  it('drives a takeover cancellation over a terminally abandoned execution', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as {
      phase: string;
      checkpointId: string;
      activationId: string;
      executions: Array<Record<string, unknown>>;
    };
    // A terminally fenced record keeps its distinction — it is reported to
    // the coordinator, not folded away — and stays drivable, because the
    // stop step already accepts it as cancellation-complete.
    //
    // 日本語
    // 終端的にフェンスされたレコードは区別を保つ — 畳み込まれて消えるのではなくコーディネーターに報告される —
    // そして駆動可能なまま残る。停止ステップは既にそれを「キャンセル完了」として受け入れるため。
    expect(recovery.executions).toEqual([
      expect.objectContaining({
        outcome: 'known',
        status: { state: 'abandoned' },
      }),
    ]);
    const armed = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(armed.body.hasActivePrompt).toBe(true);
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
    expect(cancel).not.toHaveBeenCalled();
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
    expect(release).toHaveBeenCalledTimes(1);
    // The execution's stop was never observed — the durable record must say
    // so instead of certifying a cancellation nobody witnessed.
    //
    // 日本語
    // 実行の停止は一度も観測されていない — 永続レコードは、誰も目撃していないキャンセルを認定する
    // のではなく、そのこと（観測できなかった）を記録しなければならない。
    const settledTranscript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    const toolResults = (
      settledTranscript.body.events as Array<{
        data?: { record?: ChatRecord };
      }>
    ).flatMap((event) =>
      event.data?.record?.type === 'tool_result' &&
      event.data.record.daemonPromptId === PROMPT_ID
        ? [event.data.record]
        : [],
    );
    expect(toolResults).toHaveLength(1);
    const outcome = toolResults[0]?.message?.parts?.[0]?.functionResponse
      ?.response as Record<string, unknown> | undefined;
    expect(outcome?.['executionStatus']).toBe('unknown');
    expect(String(outcome?.['error'])).toContain('could not be observed');
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】再送が 200 を返した後で 1 本目の停止処理が失敗（503）した場合でも、永続的なブロックに固定されず、
  // 回復マーカーが立ったまま（ユーザー cancel・新規プロンプトは 409）で、コーディネーターの再試行で決着できることを検証する。
  it('keeps the failed stop re-drivable after a replay certified the cancel', async () => {
    await parkToolTurn();
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockImplementation(async () => ({ state: 'prepared' }));
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockImplementation(() => cancelGate);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    let stopStarted!: () => void;
    const stopStartedGate = new Promise<void>((resolve) => {
      stopStarted = resolve;
    });
    status.mockImplementation(async () => {
      stopStarted();
      return { state: 'prepared' };
    });
    // supertest requests are lazy until a continuation is attached.
    // 日本語: supertest のリクエストは、継続（then 等）を付けるまで送信されない。
    const first = send();
    void first.then(
      () => undefined,
      () => undefined,
    );
    await stopStartedGate;
    const replayed = await send();
    expect(replayed.status).toBe(200);
    expect(replayed.body.accepted).toBe(true);
    // The replay answered 200 while the first drive still ran, but the
    // first request's 503 is retry-inviting: a failure before anything
    // durable moved must stay re-drivable, never latched into a permanent
    // block the retry would meet.
    //
    // 日本語
    // 再送は 1 本目の駆動がまだ走っている間に 200 を返したが、1 本目のリクエストの 503 は再試行を促すもの:
    // 何も永続的に動いていない段階での失敗は再駆動可能なまま残らねばならず、再試行がぶつかる
    // 永続ブロックとしてラッチ（固定）されてはならない。
    status.mockRejectedValue(new Error('broker gone'));
    releaseCancel();
    const answered = await first;
    expect(answered.status).toBe(503);
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.hasActivePrompt).toBe(true);
    expect(later.body.recoveryBlocked).toBe(false);
    // The armed recovery marker is the loud signal: a user cancel and a
    // fresh prompt keep refusing while the Turn stays undriven.
    //
    // 日本語
    // 立っている回復マーカー（armed recovery marker）がはっきりした合図になる: ターンが駆動されないままの間、
    // ユーザーの cancel も新しいプロンプトも拒否され続ける。
    const userCancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/cancel`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(userCancelled.status).toBe(409);
    expect(userCancelled.body.code).toBe('hosted_turn_recovery_required');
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
    expect(prompted.status).toBe(409);
    expect(prompted.body.code).toBe('hosted_turn_active');
    // The coordinator's retry falls through the replay branch to the
    // attached-to-unsettled drive and settles the Turn.
    //
    // 日本語
    // コーディネーターの再試行は、再生（replay）の分岐を素通りして「attach 済みで未決着」の駆動に進み、ターンを決着させる。
    let stopConfirmed = false;
    status.mockImplementation(async () => ({
      state: stopConfirmed ? 'settled' : 'prepared',
    }));
    cancel.mockImplementation(async () => {
      stopConfirmed = true;
    });
    const retried = await send();
    expect(retried.status).toBe(200);
    expect(retried.body.accepted).toBe(true);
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
    const settled = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(settled.body.hasActivePrompt).toBe(false);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】停止確認とキャンセルのジャーナル記録が済んだ（チェックポイントが進んだ）後で、履歴書き込み
  // （commitDomainRecord）が失敗した場合: 応答は 503 だが、決着自体は永続化されてセッションは使える状態になり、
  // 次のプロンプトや、detach 後のコールドロードも受け付けられることを検証する。
  it('admits the post-settle failure loudly once the checkpoint has moved', async () => {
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
    // The stop already confirmed and the cancelled journal entries landed,
    // so the checkpoint has moved — and a failure from here can never be
    // re-driven against the same recovery identity again.
    //
    // 日本語
    // 停止は既に確認され、キャンセルのジャーナルエントリーも書き込まれたので、チェックポイントは進んでいる —
    // ここからの失敗は、同じ回復 ID に対して二度と再駆動できない。
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'commitDomainRecord',
    ).mockRejectedValueOnce(new Error('history write rejected'));
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(cancelled.status).toBe(503);
    // The checkpoint already moved, so the idempotent second settle inside
    // the branch acts the same retry-any-way guarantee: the cancelled
    // outcome is durable, and the Session is usable rather than armed.
    //
    // 日本語
    // チェックポイントは既に進んでいるので、分岐内の冪等な 2 回目の決着処理が、同じ「どのみち再試行する」
    // 保証の役目を果たす: キャンセルの結果は永続化され、セッションはマーカーが立った状態ではなく使用可能になる。
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.hasActivePrompt).toBe(false);
    expect(later.body.recoveryBlocked).toBe(false);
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
    // …and the retirement it skipped stays owed: the admitted prompt's
    // admission drive retires the durable marker ahead of the new Turn (the
    // close-path discharger is the sibling test's witness), so the cold
    // load is still admitted instead of refusing every later restore
    // forever.
    //
    // 日本語
    // …そして省略された退役処理（retirement）は未完了のまま残る: 受理されたプロンプトの受付処理が、
    // 新しいターンの前に永続マーカーを退役させる（クローズ経路での解消は兄弟テストが確認している）。
    // そのため、コールドロードは後のすべての復元を永遠に拒否するのではなく、受け付けられる。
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

  // 【補足】終端レコード（turn_result）の書き込み自体は成功したが、その確認応答（acknowledgement）だけが
  // 失われた場合に、回復マーカーを解除（disarm）してセッションを固着させないことを検証する。
  // write のモックは本物の書き込みを実行した後で例外を投げ、「書けたのに失敗に見える」状況を作る。
  it('disarms the marker when the terminal record committed but its acknowledgement was lost', async () => {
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
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // The terminal write commits durably and only its acknowledgement is
    // lost: the Turn IS settled, so no attached-to-unsettled retry could
    // ever re-drive — the armed marker would wedge the Session forever.
    // The fault is gated so only the recovered Turn's record loses its
    // acknowledgement; the fresh prompt below must settle cleanly.
    //
    // 日本語
    // 終端の書き込みは永続的にコミットされ、確認応答だけが失われる: ターンは「実際には」決着済みなので、
    // 「attach 済みで未決着」の再試行は二度と再駆動できない — 立ったままのマーカーはセッションを永遠に固着させてしまう。
    // 障害はフラグで制御し、回復したターンのレコードだけが確認応答を失うようにする。
    // 下の新しいプロンプトはきれいに決着しなければならない。
    let failFinalSettlement = true;
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      async function (this: ManagedSessionRecordSink, recordToWrite) {
        if (recordToWrite.subtype === 'turn_result' && failFinalSettlement) {
          await originalWrite.call(this, recordToWrite);
          throw new Error('acknowledgement lost');
        }
        return originalWrite.call(this, recordToWrite);
      },
    );
    const cancelled = await send();
    expect(cancelled.status).toBe(503);
    expect(cancelled.body.code).toBe('managed_runtime_cancel_failed');
    // The record landed durably, so the retried cancel is answered from the
    // committed watermark by the settled replay — and the marker is
    // disarmed rather than left armed on a Session nothing could clear.
    //
    // 日本語
    // レコードは永続的に書き込まれたので、再試行された cancel は決着済みの再生によって
    // コミット済みウォーターマークから応答される — そしてマーカーは、誰も解除できないセッションに
    // 立ったまま残されるのではなく、解除される。
    const retried = await send();
    expect(retried.status).toBe(200);
    expect(retried.body.accepted).toBe(true);
    const status = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(status.body.hasActivePrompt).toBe(false);
    expect(status.body.recoveryBlocked).toBe(false);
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
    // A fresh prompt is admitted over the cleanly cancelled Turn, with the
    // acknowledgement fault disarmed so the phase witnesses a clean settle.
    //
    // 日本語
    // きれいにキャンセルされたターンの上で新しいプロンプトが受理される。確認応答の障害は解除しておき、
    // この段階がきれいな決着を確認できるようにする。
    failFinalSettlement = false;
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
    // Let the admitted Turn finish before the teardown removes its root.
    // hasActivePrompt cannot see a refused settle, so the clean-settle
    // claim is witnessed on the recoveryBlocked latch it would set.
    //
    // 日本語
    // 終了処理がルートを削除する前に、受理されたターンを完了させる。hasActivePrompt では拒否された決着を
    // 見分けられないので、「きれいに決着した」ことは、失敗時に立つはずの recoveryBlocked ラッチで確認する。
    await vi.waitFor(
      async () => {
        const settled = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(settled.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const settled = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(settled.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】1 回目は終端書き込みが本当に失敗（再駆動可能）、2 回目は「書き込みは成功したが応答を失う」場合に、
  // 2 回目の失敗分岐がコミット済みの turn.settled を読み取ってマーカーを解除することを検証する。
  // phase 変数（'reject' | 'commit-then-reject' | 'clean' の文字列リテラルのユニオン型）で障害の段階を切り替える。
  it('disarms the marker when a re-driven settle noops over a record its write already committed', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // Attempt 1's terminal writes are refused without committing, so its
    // failure is genuinely re-drivable. Attempt 2's settle noops over the
    // already-resolved executions, so the drive reaches the terminal write
    // with nothing durable moved — and that write commits while losing its
    // acknowledgement. The branch that treats the failure as fully
    // re-drivable must still read the committed turn.settled and disarm,
    // or the Session wedges on a record that exists.
    //
    // 日本語
    // 試行 1 の終端書き込みはコミットされずに拒否されるので、その失敗は本当に再駆動可能。
    // 試行 2 の決着処理は既に解決済みの実行の上では何もしない（noop）ので、駆動は永続的に何も動かさないまま
    // 終端書き込みに到達する — そしてその書き込みはコミットされつつ確認応答を失う。
    // 失敗を「完全に再駆動可能」と扱う分岐でも、コミット済みの turn.settled を読み取ってマーカーを解除しなければ
    // ならない。そうしないと、実在するレコードのせいでセッションが固着する。
    let phase: 'reject' | 'commit-then-reject' | 'clean' = 'reject';
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      async function (this: ManagedSessionRecordSink, recordToWrite) {
        if (recordToWrite.subtype === 'turn_result') {
          if (phase === 'reject')
            throw new Error('terminal record write rejected');
          if (phase === 'commit-then-reject') {
            phase = 'clean';
            await originalWrite.call(this, recordToWrite);
            throw new Error('terminal record acknowledgement lost');
          }
        }
        return originalWrite.call(this, recordToWrite);
      },
    );
    const first = await send();
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('managed_runtime_cancel_failed');
    const armed = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(armed.body.hasActivePrompt).toBe(true);
    phase = 'commit-then-reject';
    const second = await send();
    expect(second.status).toBe(503);
    // The record committed, so the Session is not wedged: the marker is
    // disarmed and a fresh prompt is admitted.
    //
    // 日本語
    // レコードはコミットされたのでセッションは固着しない: マーカーは解除され、新しいプロンプトが受理される。
    const disarmed = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(disarmed.body.hasActivePrompt).toBe(false);
    expect(disarmed.body.recoveryBlocked).toBe(false);
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      (
        transcript.body.events as Array<{ type: string; promptId?: string }>
      ).filter(
        (event) =>
          event.type === 'turn_complete' && event.promptId === PROMPT_ID,
      ),
    ).toHaveLength(1);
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
    // Let the admitted Turn finish before the teardown removes its root.
    // 日本語: 終了処理がルート（作業ディレクトリ）を削除する前に、受理されたターンを完了させる。
    await vi.waitFor(
      async () => {
        const settled = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(settled.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】処理中に再送が受付を「認定（certify）」した後で、1 本目の決着後ステップ（commitDomainRecord）が
  // 失敗した場合でも、コーディネーターが待っている終端レコード（turn_complete: cancelled）は書かれることを検証する。
  it('writes the terminal record when a certified replay meets a post-settle failure', async () => {
    await parkToolTurn();
    let stopConfirmed = false;
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockImplementation(async () => ({
        state: stopConfirmed ? 'settled' : 'prepared',
      }));
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      () => cancelGate,
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    let stopStarted!: () => void;
    const stopStartedGate = new Promise<void>((resolve) => {
      stopStarted = resolve;
    });
    status.mockImplementation(async () => {
      stopStarted();
      return { state: stopConfirmed ? 'settled' : 'prepared' };
    });
    // supertest requests are lazy until a continuation is attached.
    // 日本語: supertest のリクエストは、継続（then 等）を付けるまで送信されない。
    const first = send();
    void first.then(
      () => undefined,
      () => undefined,
    );
    await stopStartedGate;
    const replayed = await send();
    expect(replayed.status).toBe(200);
    expect(replayed.body.accepted).toBe(true);
    // The replay certified this cancellation while in flight, so when a
    // post-settle step then fails, the branch that has the cancellable
    // checkpoint must still land the terminal record the coordinator is
    // streaming for at the watermark.
    //
    // 日本語
    // 再送は処理中のこのキャンセルを認定したので、その後で決着後のステップが失敗しても、
    // キャンセル可能なチェックポイントを持つ分岐は、コーディネーターがウォーターマーク位置で
    // ストリーミング待ちしている終端レコードを必ず書き込まなければならない。
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'commitDomainRecord',
    ).mockRejectedValueOnce(new Error('history write rejected'));
    stopConfirmed = true;
    releaseCancel();
    const answered = await first;
    expect(answered.status).toBe(503);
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
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.hasActivePrompt).toBe(false);
    expect(later.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】2 つのツール実行のうち、2 つ目の tool_result 書き込みだけが失敗して決着が「部分的に適用」された場合:
  // ID（チェックポイント）は既に進んでいて再駆動できないため、失敗分岐内で冪等な 2 回目の決着を完了させ、
  // 終端レコードを書いてセッションを使用可能にすることを検証する。
  it('admits a partially applied settle loudly once its identity already moved', async () => {
    await parkToolTurn([CALL, CALL_B]);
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
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // The settle moves the checkpoint one resolveAwaitRuntime at a time, so
    // failing the SECOND execution's journal write has already outgrown the
    // identity its retry would have to match — no re-drive can ever land.
    //
    // 日本語
    // 決着処理は resolveAwaitRuntime 1 回ごとにチェックポイントを進めるので、2 つ目の実行のジャーナル書き込みを
    // 失敗させた時点で、再試行が一致させるべき ID は既に過去のものになっている — どの再駆動も成功しえない。
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let toolResultWrites = 0;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, recordToWrite) {
        if (
          recordToWrite.type === 'tool_result' &&
          recordToWrite.daemonPromptId === PROMPT_ID &&
          ++toolResultWrites === 2
        )
          throw new Error('history write rejected');
        return originalWrite.call(this, recordToWrite);
      },
    );
    const cancelled = await send();
    expect(cancelled.status).toBe(503);
    let transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    // The partially settled identity still settles loudly: the second,
    // idempotent settle completes inside the failure branch, and the
    // cancelled terminal record lands.
    //
    // 日本語
    // 部分的に決着した ID でも、はっきりと決着させる: 冪等な 2 回目の決着が失敗分岐の中で完了し、
    // キャンセルの終端レコードが書き込まれる。
    await vi.waitFor(
      async () => {
        transcript = await replacementHeaders(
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
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.hasActivePrompt).toBe(false);
    expect(later.body.recoveryBlocked).toBe(false);
    // The admission stays certified, so replaying the same cancel answers
    // its recorded watermark, and the settled outcome is observable from
    // there — nothing stays armed.
    //
    // 日本語
    // 受付は認定されたまま残るので、同じ cancel の再送は記録済みのウォーターマークで応答され、
    // そこから決着結果を観測できる — マーカーが立ったまま残るものは何もない。
    const replayed = await send();
    expect(replayed.status).toBe(200);
    expect(replayed.body.accepted).toBe(true);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  // 【補足】ストアの障害が続いて部分適用の決着が完了できない場合: 503 を返して再駆動可能なまま保ち、
  // クローズ時にファイル履歴の pendingTurn マーカーを消さないこと。新しいプロセス（incarnation）で同じストアを
  // 読み込み直し、ストアが回復した後の cancel で決着できることを検証する。
  it('re-drives a partially applied settle that could not finish once the store heals', async () => {
    await parkToolTurn([CALL, CALL_B]);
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
    // The second execution's journal write refuses while the store is sick:
    // the first execution's write lands so the settle partially applies and
    // moves the checkpoint, and the idempotent second settle inside the
    // failure branch cannot finish either.
    //
    // 日本語
    // ストアが不調な間は 2 つ目の実行のジャーナル書き込みが拒否される: 1 つ目の実行の書き込みは成功するので
    // 決着は部分的に適用されてチェックポイントが進み、失敗分岐内の冪等な 2 回目の決着も完了できない。
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let failSettleWrites = false;
    let toolResultWrites = 0;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, recordToWrite) {
        if (
          failSettleWrites &&
          recordToWrite.type === 'tool_result' &&
          recordToWrite.daemonPromptId === PROMPT_ID &&
          ++toolResultWrites >= 2
        )
          throw new Error('history write rejected');
        return originalWrite.call(this, recordToWrite);
      },
    );
    const send = (snapshot: { checkpointId: string; activationId: string }) =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: snapshot.checkpointId,
          activationId: snapshot.activationId,
        });
    failSettleWrites = true;
    const cancelled = await send(recovery);
    expect(cancelled.status).toBe(503);
    expect(cancelled.body.code).toBe('managed_runtime_cancel_failed');
    // A settle that could not finish is still re-drivable: the admission is
    // dropped so the coordinator's retry re-runs the idempotent settle, and
    // the armed marker — not a permanent block — keeps the failure visible.
    //
    // 日本語
    // 完了できなかった決着はまだ再駆動可能: 受付は破棄されるのでコーディネーターの再試行が冪等な決着を
    // 再実行し、（永続ブロックではなく）立ったままのマーカーが失敗を見える状態に保つ。
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.hasActivePrompt).toBe(true);
    expect(later.body.recoveryBlocked).toBe(false);
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      (
        transcript.body.events as Array<{ type: string; promptId?: string }>
      ).filter(
        (event) =>
          event.type === 'turn_complete' && event.promptId === PROMPT_ID,
      ),
    ).toHaveLength(0);
    // The still-sick retry is admitted and re-drives into the same 503
    // rather than meeting a permanent refusal.
    //
    // 日本語
    // まだ不調なままの再試行も受理され、永続的な拒否ではなく同じ 503 へと再駆動される。
    const sickRetry = await send(recovery);
    expect(sickRetry.status).toBe(503);
    expect(sickRetry.body.code).toBe('managed_runtime_cancel_failed');
    // The Turn never settled, so its file-history marker was never owed to
    // an in-memory retry: close must not retire it — a later takeover still
    // needs the marker to reconcile the resume.
    //
    // 日本語
    // ターンは一度も決着していないので、そのファイル履歴マーカーはメモリ上の再試行に委ねられたものではない:
    // クローズでそれを退役させてはならない — 後の引き継ぎが再開を照合するためにまだマーカーを必要とする。
    // 【補足】/files/history の pendingTurn は「未決着ターンが残っている」ことを示すファイル履歴側の目印。
    const before = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(before.body.history.pendingTurn).toBe(PROMPT_ID);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    // …and a fresh incarnation over the same store still finds it — and
    // once the store heals, its re-driven cancel finishes the settle and
    // lands the terminal record.
    //
    // 日本語
    // …そして同じストア上の新しいインスタンス（incarnation）もそのマーカーを見つける — ストアが回復すれば、
    // 再駆動された cancel が決着を完了させ、終端レコードを書き込む。
    failSettleWrites = false;
    const restarted = await replacementApp();
    const reloaded = await replacementHeaders(
      supertest(restarted).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(reloaded.status).toBe(200);
    const history = await replacementHeaders(
      supertest(restarted).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', reloaded.body.clientId as string);
    expect(history.body.history.pendingTurn).toBe(PROMPT_ID);
    const healedRecovery = reloaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const healedClientId = reloaded.body.clientId as string;
    const healed = await replacementHeaders(
      supertest(restarted).post(
        `/session/${SESSION_ID}/managed-runtime/cancel`,
      ),
    )
      .set('X-Qwen-Client-Id', healedClientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: healedRecovery.checkpointId,
        activationId: healedRecovery.activationId,
      });
    expect(healed.status).toBe(200);
    expect(healed.body.accepted).toBe(true);
    const healedTranscript = await replacementHeaders(
      supertest(restarted).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', healedClientId);
    expect(healedTranscript.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    const healedStatus = await replacementHeaders(
      supertest(restarted).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', healedClientId);
    expect(healedStatus.body.hasActivePrompt).toBe(false);
    expect(healedStatus.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(restarted).delete(`/session/${SESSION_ID}`),
    );
  });

  it('re-drives a cancel that moved nothing, even with a stale recovery checkpoint', async () => {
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
    // The admission fence keys on the activation plus the unsettled Turn
    // precisely because the checkpoint may legitimately have advanced
    // underneath, so the request's load-time checkpointId may already be
    // stale here — the failure classification must key on what this drive
    // moved, never on that stale identity.
    const cancelTurn = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: 'stale-checkpoint-id',
          activationId: recovery.activationId,
        });
    // The settle's first journal write refuses: nothing durable moved, so
    // the failure must stay re-drivable however stale the checkpointId is.
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let failSettleWrites = false;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, recordToWrite) {
        if (
          failSettleWrites &&
          recordToWrite.type === 'tool_result' &&
          recordToWrite.daemonPromptId === PROMPT_ID
        )
          throw new Error('history write rejected');
        return originalWrite.call(this, recordToWrite);
      },
    );
    failSettleWrites = true;
    const first = await cancelTurn();
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('managed_runtime_cancel_failed');
    const retried = await cancelTurn();
    expect(retried.status).toBe(503);
    expect(retried.body.code).toBe('managed_runtime_cancel_failed');
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.recoveryBlocked).toBe(false);
    // Once the store heals, the same cancel re-drives to a clean settlement.
    failSettleWrites = false;
    const healed = await cancelTurn();
    expect(healed.status).toBe(200);
    expect(healed.body.accepted).toBe(true);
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
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('re-drives a cancel whose terminal record keeps failing instead of replaying a false success', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let failTerminalWrites = false;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, recordToWrite) {
        if (failTerminalWrites && recordToWrite.subtype === 'turn_result')
          return Promise.reject(new Error('terminal record write rejected'));
        return originalWrite.call(this, recordToWrite);
      },
    );
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const cancelTurn = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    // The settle lands but every terminal turn_result write is refused: the
    // admission must not stay to replay a watermark no turn_complete can
    // ever appear at — the failure stays re-drivable instead.
    failTerminalWrites = true;
    const first = await cancelTurn();
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('managed_runtime_cancel_failed');
    const retried = await cancelTurn();
    expect(retried.status).toBe(503);
    expect(retried.body.code).toBe('managed_runtime_cancel_failed');
    expect(release).not.toHaveBeenCalled();
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.recoveryBlocked).toBe(false);
    const transcript = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(
      (
        transcript.body.events as Array<{ type: string; promptId?: string }>
      ).filter(
        (event) =>
          event.type === 'turn_complete' && event.promptId === PROMPT_ID,
      ),
    ).toHaveLength(0);
    // The retry path is intact: once the store heals, the same cancel
    // re-drives the idempotent settle and lands the terminal record.
    failTerminalWrites = false;
    const healed = await cancelTurn();
    expect(healed.status).toBe(200);
    expect(healed.body.accepted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    const settled = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(settled.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'turn_complete',
          promptId: PROMPT_ID,
          data: expect.objectContaining({ stopReason: 'cancelled' }),
        }),
      ]),
    );
    // With the fault disarmed before any fresh admission, the Session is
    // fully usable again: a new prompt writes its own terminal record and
    // nothing stays blocked.
    const freshPrompt = [{ type: 'text', text: 'after the healed cancel' }];
    const freshPromptId = '66666666-6666-4666-8666-666666666666';
    const admitted = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt: freshPrompt,
        promptId: freshPromptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(freshPrompt)).digest('hex')}`,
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
              promptId: freshPromptId,
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    const idle = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(idle.body.hasActivePrompt).toBe(false);
    expect(idle.body.recoveryBlocked).toBe(false);
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
  });

  it('keeps the pending marker and refuses a fresh prompt while the cancelled Turn lacks its terminal record', async () => {
    const dropSpy = vi.spyOn(hostedHistory, 'dropPendingHostedFileHistoryTurn');
    await parkToolTurn([CALL, CALL_B]);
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
    // The first settle partially applies (its second journal write refuses
    // once) so the compensating settle completes it, but every terminal
    // turn_result write stays refused: the Turn is durably settled with no
    // terminal record.
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    let toolResultWrites = 0;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, recordToWrite) {
        if (
          recordToWrite.type === 'tool_result' &&
          recordToWrite.daemonPromptId === PROMPT_ID &&
          ++toolResultWrites === 2
        )
          throw new Error('history write rejected');
        if (recordToWrite.subtype === 'turn_result')
          return Promise.reject(new Error('terminal record write rejected'));
        return originalWrite.call(this, recordToWrite);
      },
    );
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(cancelled.status).toBe(503);
    const later = await replacementHeaders(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', clientId);
    expect(later.body.recoveryBlocked).toBe(false);
    // Without the terminal record the Turn is still owed its drive, so a
    // fresh prompt keeps refusing — and no retirement site may drop the
    // pending marker a later takeover still needs to reconcile the resume.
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
    expect(prompted.status).toBe(409);
    expect(prompted.body.code).toBe('hosted_turn_active');
    expect(dropSpy).not.toHaveBeenCalled();
    // Close owes no retirement for a Turn whose record never landed, so the
    // durable marker survives the incarnation boundary.
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    expect(dropSpy).not.toHaveBeenCalled();
    const restarted = await replacementApp();
    const reloaded = await replacementHeaders(
      supertest(restarted).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(reloaded.status).toBe(200);
    const history = await replacementHeaders(
      supertest(restarted).get(`/session/${SESSION_ID}/files/history`),
    ).set('X-Qwen-Client-Id', reloaded.body.clientId as string);
    expect(history.body.history.pendingTurn).toBe(PROMPT_ID);
    await replacementHeaders(
      supertest(restarted).delete(`/session/${SESSION_ID}`),
    );
  });

  it('keeps a re-adopted lease when an earlier handback resolves late', async () => {
    await parkToolTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'executing',
    });
    let answerFirstRelease!: () => void;
    const firstRelease = new Promise<void>((resolve) => {
      answerFirstRelease = resolve;
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockImplementationOnce(() => firstRelease)
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    // A continue naming a stale recovery identity is refused and hands the
    // adopted lease back — that handback is still in flight…
    const mismatched = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: 'checkpoint-stale',
        activationId: 'activation-stale',
      });
    expect(mismatched.status).toBe(409);
    expect(mismatched.body.code).toBe('hosted_recovery_identity_mismatch');
    expect(release).toHaveBeenCalledTimes(1);
    // …when the redriven load re-answers the recovery and re-adopts the same
    // Runtime identity. The late success from the stale handback must not
    // clear the fresh adoption's record…
    const redriven = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(redriven.status).toBe(200);
    answerFirstRelease();
    // Flush the resolved continuation before the close reads the flags.
    await new Promise((resolve) => setImmediate(resolve));
    // …or the Session's close would skip the handback the Broker still
    // needs, leaking the Workspace lease the fresh adoption holds.
    const closed = await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(closed.status).toBe(204);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('keeps a re-adopted lease when an earlier handback rejects late', async () => {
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
    let rejectFirstRelease!: (cause: unknown) => void;
    const firstRelease = new Promise<void>((_resolve, reject) => {
      rejectFirstRelease = reject;
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockImplementationOnce(() => firstRelease)
      .mockResolvedValue();
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    // A continue naming a stale recovery identity is refused and hands the
    // adopted lease back — that handback is still in flight…
    const mismatched = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: 'checkpoint-stale',
        activationId: 'activation-stale',
      });
    expect(mismatched.status).toBe(409);
    expect(mismatched.body.code).toBe('hosted_recovery_identity_mismatch');
    expect(release).toHaveBeenCalledTimes(1);
    // …when the redriven load re-answers the recovery and re-adopts the same
    // Runtime identity, bumping the lease epoch…
    const redriven = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: storeFor(BOOT_ID_2),
      toolProfile: FILE_PROFILE,
      passiveManagedRuntimeRecovery: true,
    });
    expect(redriven.status).toBe(200);
    // …and only then does the stale handback reject. Its failure must NOT
    // arm the owed flag against the fresh adoption, or the next settled
    // prompt would hand back a lease the fresh adoption still holds.
    rejectFirstRelease(
      new HostedWorkspaceBrokerRejection(
        503,
        'runtime_reconciliation_required',
      ),
    );
    // Flush the rejected continuation before the cancel reads the flags.
    await new Promise((resolve) => setImmediate(resolve));
    // The cancellation settles the Turn durably, but its marker retirement
    // fails once: the post-settle failure path answers 503 and hands
    // nothing back, so the fresh adoption's lease is still held when the
    // next prompt runs.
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
    const cancelled = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      });
    expect(cancelled.status).toBe(503);
    expect(cancelled.body.code).toBe('managed_runtime_cancel_failed');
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
    // The settled prompt is a terminal route: it must NOT have handed the
    // fresh adoption's lease back — the stale failure armed nothing.
    expect(release).toHaveBeenCalledTimes(1);
    // The close owns the fresh adoption's one handback…
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('settles the cancellation and owes the lease when its release is refused', async () => {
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
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const releaseOwners: string[] = [];
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockImplementation(async function (this: HostedWorkspaceBroker) {
        releaseOwners.push(this.runtimeSessionId);
        if (release.mock.calls.length < 4)
          throw new HostedWorkspaceBrokerRejection(
            503,
            'runtime_reconciliation_required',
          );
        throw new HostedWorkspaceBrokerRejection(
          404,
          'runtime_session_not_found',
        );
      });
    const { server, loaded } = await loadReplacement(true);
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const recovery = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    const send = () =>
      replacementHeaders(
        supertest(server).post(`/session/${SESSION_ID}/managed-runtime/cancel`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          checkpointId: recovery.checkpointId,
          activationId: recovery.activationId,
        });
    const cancelled = await send();
    // The executions were confirmed stopped, so the route settles the Turn
    // and owes the refused release instead of answering 503 for a lease the
    // Broker already fenced — and the settled-route finally leaves the owed
    // record for the later retry sites instead of racing it back-to-back.
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.accepted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('failed after the cancellation settled'),
    );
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
    // A settled prompt Turn is a retry pacing for the owed handback…
    const nextPrompt = [{ type: 'text', text: 'after the owed cancel' }];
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
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2), {
      timeout: settleTimeoutMs(),
    });
    // …and a cancel replay is one more terminal route retrying it — the
    // flag clears only on a confirmed handback, so the refusal above keeps
    // it owed throughout.
    const replayed = await send();
    expect(replayed.status).toBe(200);
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(3), {
      timeout: settleTimeoutMs(),
    });
    // The Broker then definitively forgot the session: its 404 satisfies
    // the handback instead of being retried with log noise forever.
    const nextPrompt2 = [{ type: 'text', text: 'after the broker forgot' }];
    const admitted2 = await replacementHeaders(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt: nextPrompt2,
        promptId: '44444444-4444-4444-8444-444444444444',
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(nextPrompt2)).digest('hex')}`,
      });
    expect(admitted2.status).toBe(202);
    await vi.waitFor(
      async () => {
        const transcript2 = await replacementHeaders(
          supertest(server).get(`/session/${SESSION_ID}/transcript`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(transcript2.body.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'turn_complete',
              promptId: '44444444-4444-4444-8444-444444444444',
            }),
          ]),
        );
      },
      { timeout: settleTimeoutMs() },
    );
    expect(release).toHaveBeenCalledTimes(4);
    expect(new Set(releaseOwners).size).toBe(1);
    // The 404-satisfied handback already discharged the lease, so the close
    // is one more terminal route that must NOT release again.
    await replacementHeaders(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).expect(204);
    expect(release).toHaveBeenCalledTimes(4);
  });
});
