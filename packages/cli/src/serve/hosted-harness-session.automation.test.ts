/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness セッション（hosted-harness-session.ts）の「自動化（automation）」機能の
// 結合テスト。自動化とは、cron 等のスケジュールで定期的にプロンプト（例: 「Run the build.」）を投入する仕組み。
// テストは supertest で実際の HTTP ルート POST /session/:id/automations/operations
// （実装: hosted-harness-session/automation-routes.ts → hosted-automation-session.ts）を叩き、
// define_schedule（定義）/ fire_run（発火）/ cancel_run（取り消し）/ retire_schedule（廃止）の応答と、
// ジャーナル（JSONL の永続イベントログ）に残るイベントを検証する。
// 主な観点:
//   1. 入力検証・エラーコードの割り当て（400 / 404 / 409 / 503 の使い分け）
//   2. 発火した実行（run）がウェイクポンプ（wake pump: ユーザー以外の契機の入力をターンとして配送する仕組み）で
//      テキストターンとして実行され、ターン結果から run が settled（決着）すること
//   3. ハーネスがクラッシュ・再起動（load）した後の回復動作と、二重実行が起きないこと
// 共通のモック・サーバー起動処理は hosted-harness-session.test-helper.ts と
// hosted-harness-session-wake.test-helper.ts にある。
import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  AUTOMATION_ID,
  AUTOMATION_SLOT,
  automationDefinition,
  fireBody,
  mockBrokerBroker,
  prewriteAutomationCrashedTurnSession,
  prewriteAutomationSession,
} from './hosted-harness-session-wake.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { ManagedSessionWritesStoppedError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedAutomationSession } from './hosted-automation-session.js';
import { automationRunId } from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';

// 【補足】describe 名は他の hosted-harness-session.*.test.ts と共通（元は 1 ファイルだったものを分割した名残と【推測】）。
// useHostedTextSession() が beforeEach / afterEach（一時ディレクトリ作成・セッション削除・モック復元）を登録する。
describe('Hosted Harness no-tool session', () => {
  useHostedTextSession();

  // 【補足】自動化 API の一連の流れ（入力検証 → 定義 → 発火 → ターン実行 → 決着 → 廃止）と、
  // ジャーナルに残る記録を 1 本のシナリオで検証する。
  it('defines, fires and settles an automation run through the operations route', async () => {
    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    // 【補足】セッション作成時に払い出されたクライアント ID をヘッダーに付ける＝「アタッチ済みクライアント」として呼ぶ。
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId as string);
    // 【補足】operations ルートを呼ぶヘルパー。operationId は冪等キー（同じ操作の再送を識別する ID）で、
    // ここでは毎回ランダムにしている。同じ内容の操作は operationId が違っても「内容で」再生（replay）されるかを後で確認する。
    const operations = (body: Record<string, unknown>) =>
      authorize(
        supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
      ).send({ operationId: randomUUID(), ...body });
    // The route is the attached client's, like every Session mutation.
    // このルートも他のセッション変更系ルートと同じく、アタッチ済みクライアント専用。
    // 【補足】X-Qwen-Client-Id が無い呼び出しは、セッションが見つからない扱い（404）になる。
    const unattached = await headers(
      supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
    ).send({
      operationId: randomUUID(),
      kind: 'define_schedule',
      scheduleId: AUTOMATION_ID,
      definition: automationDefinition,
    });
    expect(unattached.status).toBe(404);
    // Malformed operations never reach the funnel.
    // 形式不正な操作は「ファネル（funnel: 操作を受け付けてコミットする共通の処理経路）」に到達しない。
    // 【補足】operationId 欠落 → 400 invalid_automation_operation。以降の expect も同様に 400 になるケース:
    //   - scheduleId の形式不正（'asch_' + 32 桁でない）/ definition 欠落 / 未知の kind
    //   - occurrenceKey（発火スロット）が空文字 / trigger と occurrenceKey の組み合わせ不正（scheduled 用スロットに webhook）
    //   - definitionRevision が 0
    const noOperationId = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
    ).send({
      kind: 'define_schedule',
      scheduleId: AUTOMATION_ID,
      definition: automationDefinition,
    });
    expect(noOperationId.status).toBe(400);
    expect(noOperationId.body.code).toBe('invalid_automation_operation');
    expect(
      (
        await operations({
          kind: 'define_schedule',
          scheduleId: 'asch_nope',
          definition: automationDefinition,
        })
      ).status,
    ).toBe(400);
    expect(
      (await operations({ kind: 'define_schedule', scheduleId: AUTOMATION_ID }))
        .status,
    ).toBe(400);
    expect(
      (await operations({ kind: 'noop', scheduleId: AUTOMATION_ID })).status,
    ).toBe(400);
    expect(
      (await operations({ ...fireBody(1, ''), scheduleId: AUTOMATION_ID }))
        .status,
    ).toBe(400);
    expect(
      (await operations(fireBody(1, AUTOMATION_SLOT, 'webhook'))).status,
    ).toBe(400);
    expect((await operations({ ...fireBody(0) })).status).toBe(400);
    // An instant the turn text cannot render must die at admission, as a
    // request-shape error — not as a post-claim RangeError re-classified.
    // ターン本文として描画できない時刻（firedAt）は、受付（admission）の時点でリクエスト形式エラーとして落とすこと。
    // 実行を確保（claim）した後に RangeError が起きて、それを別の分類に付け替えるような形にしてはいけない。
    // 【補足】Number.MAX_SAFE_INTEGER ミリ秒は Date で表現できない（Invalid Date）ため、ターン本文の日時文字列を作れない。
    const unrenderable = await operations({
      ...fireBody(),
      firedAt: Number.MAX_SAFE_INTEGER,
    });
    expect(unrenderable.status).toBe(400);
    expect(unrenderable.body.code).toBe('invalid_automation_operation');
    // Nothing defined yet: a fire is not found, not a 503.
    // まだ何も定義していないので、発火は 503 ではなく 404（not found）になる。
    const missing = await operations(fireBody());
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('automation_not_found');
    // The mode gate and the contract answer their own codes.
    // モードのゲートと契約（contract）は、それぞれ専用のエラーコードを返す。
    // 【補足】sessionMode: 'per_run'（実行ごとに新規セッション）はこの環境では無効 → 409 automation_mode_disabled。
    const perRun = await operations({
      kind: 'define_schedule',
      scheduleId: AUTOMATION_ID,
      definition: { ...automationDefinition, sessionMode: 'per_run' },
    });
    expect(perRun.status).toBe(409);
    expect(perRun.body.code).toBe('automation_mode_disabled');
    // A gate the shell checks refuse is a pre-commit refusal of its own, so
    // the control plane can release the caller's key.
    // シェル検査で拒否されるゲート（gate）は、それ自体がコミット前の拒否なので、
    // コントロールプレーン（control plane: 上位の管理サーバー）は呼び出し側のキーを解放できる。
    // 【補足】gate は実行前に評価するシェルコマンド。末尾 '&'（バックグラウンド実行）は禁止 → 400 automation_gate_invalid。
    const backgrounded = await operations({
      kind: 'define_schedule',
      scheduleId: AUTOMATION_ID,
      definition: { ...automationDefinition, gate: 'sleep 5 &' },
    });
    expect(backgrounded.status).toBe(400);
    expect(backgrounded.body.code).toBe('automation_gate_invalid');
    // 【補足】cron の時フィールドが 25（範囲外）→ 400 invalid_automation_operation。
    const badCron = await operations({
      kind: 'define_schedule',
      scheduleId: AUTOMATION_ID,
      definition: { ...automationDefinition, cron: '0 25 * * *' },
    });
    expect(badCron.status).toBe(400);
    expect(badCron.body.code).toBe('invalid_automation_operation');
    // Define: 202 with the committed definition; the same content replays.
    // 定義: コミットされた定義付きで 202 を返す。同じ内容の再送は再生（replay）される。
    // 【補足】202 Accepted の本文 state: 'settled' は「操作自体は決着済み」の意味。schedule.state: 'admitted' は受付済みの定義。
    const defined = await operations({
      kind: 'define_schedule',
      scheduleId: AUTOMATION_ID,
      definition: automationDefinition,
    });
    expect(defined.status).toBe(202);
    expect(defined.body).toMatchObject({
      state: 'settled',
      replayed: false,
      schedule: {
        scheduleId: AUTOMATION_ID,
        revision: 1,
        definitionRevision: 1,
        goal: 'Nightly build',
        sessionMode: 'persistent',
        targetSessionId: SESSION_ID,
        overlap: 'skip',
        catchUp: 'none',
        catchUpLimit: null,
        enabled: true,
        state: 'admitted',
      },
    });
    expect(typeof defined.body.operationId).toBe('string');
    const replayedDefine = await operations({
      kind: 'define_schedule',
      scheduleId: AUTOMATION_ID,
      definition: automationDefinition,
    });
    expect(replayedDefine.status).toBe(202);
    expect(replayedDefine.body.replayed).toBe(true);
    // 【補足】存在しない定義リビジョン 2 を指定した発火は 409 automation_revision_stale（古い/不一致のリビジョン）。
    const stale = await operations(fireBody(2));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('automation_revision_stale');
    // Fire: the run dispatches with its input; the wake pump delivers it
    // as a text turn while the Session idles; the run settles from the
    // turn's own result.
    // 発火: run はその入力（input）付きでディスパッチされる。ウェイクポンプはセッションがアイドルの間に
    // それをテキストターンとして配送し、run はターン自身の結果から決着（settle）する。
    // 【補足】run ID は 'arun_' + 64 桁の16進（スケジュール ID と occurrenceKey から決定的に導出 = automationRunId()）、
    // 入力 ID は `${runId}:input`。同じ fire を再送すると replayed=true で現在の run 状態が返るので、
    // vi.waitFor でそれをポーリングして settled になるのを待つ。
    const fired = await operations(fireBody());
    expect(fired.status).toBe(202);
    expect(fired.body.replayed).toBe(false);
    expect(fired.body.run).toMatchObject({
      scheduleId: AUTOMATION_ID,
      definitionRevision: 1,
      occurrenceKey: AUTOMATION_SLOT,
      state: 'running',
      execution: 'dispatch_started',
    });
    const runId = fired.body.run.automationRunId as string;
    expect(runId).toMatch(/^arun_[0-9a-f]{64}$/);
    expect(fired.body.inputId).toBe(`${runId}:input`);
    await vi.waitFor(
      async () => {
        const again = await operations(fireBody());
        expect(again.status).toBe(202);
        expect(again.body.replayed).toBe(true);
        expect(again.body.run.state).toBe('settled');
        expect(again.body.run.execution).toBe('settled');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    // 【補足】モデル（state.model = runHostedHarnessTextTurn のモック）はちょうど 1 回呼ばれ、
    // プロンプトには「Scheduled automation: <goal>」の見出しと、末尾に定義の prompt 本文が入っていること。
    expect(state.model).toHaveBeenCalledTimes(1);
    const modelInput = state.model.mock.calls[0]![0] as {
      promptId?: string;
      prompt?: string;
    };
    expect(modelInput.promptId).toBe(`${runId}:input`);
    expect(modelInput.prompt).toContain('Scheduled automation: Nightly build');
    expect(modelInput.prompt?.endsWith('Run the build.')).toBe(true);
    const status = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    );
    expect(status.body).toMatchObject({
      hasActivePrompt: false,
      recoveryBlocked: false,
    });
    // Retire: a new occurrence is refused, the settled one still replays.
    // 廃止（retire）: 新しい発火（occurrence）は拒否されるが、既に決着した発火は引き続き再生できる。
    const retired = await operations({
      kind: 'retire_schedule',
      scheduleId: AUTOMATION_ID,
    });
    expect(retired.status).toBe(202);
    expect(retired.body.schedule).toMatchObject({
      revision: 2,
      state: 'cancelled',
      enabled: false,
    });
    const late = await operations(fireBody(2, 'manual:late', 'manual'));
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('automation_retired');
    expect((await operations(fireBody())).body.run.state).toBe('settled');
    // 【補足】DELETE でセッションを閉じてから、ジャーナルファイルを直接読んで永続記録を検証する。
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    // Claim, dispatch, settle: three run revisions, and the automation
    // input's turn settled by the pump, not by the close path.
    // 確保（claim）・ディスパッチ（dispatch）・決着（settle）で run のリビジョンは 3 つ。
    // そして自動化入力のターンは、close 経路ではなくポンプによって決着していること。
    // 【補足】domain.committed は拡張ドメイン（ここでは automation_run）のレコード更新イベント。
    // operationId が `${runId}:1..3` の 3 件だけ＝二重のディスパッチや決着が無いことの確認。
    expect(
      journal.events
        .filter(
          (event) =>
            event.kind === 'domain.committed' &&
            event.payload['domain'] === 'automation_run',
        )
        .map((event) => event.payload['operationId']),
    ).toEqual([`${runId}:1`, `${runId}:2`, `${runId}:3`]);
    const settled = journal.events.filter(
      (event) =>
        event.kind === 'turn.settled' &&
        event.payload['turnId'] === `${runId}:input`,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload['outcome']).toBe('completed');
  });

  // 【補足】cancel_run が「対象の発火（occurrence）」だけを中断し、同じスケジュールの後続の発火は
  // 通常どおり実行されることを検証する。
  it('cancels only the active automation occurrence and preserves later runs', async () => {
    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const operations = (body: Record<string, unknown>) =>
      headers(
        supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
      )
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send({ operationId: randomUUID(), ...body });
    // 【補足】指定 occurrenceKey の run を取り消すヘルパー。automationRunId はスケジュール ID と occurrenceKey から計算する。
    const cancel = (occurrenceKey = AUTOMATION_SLOT) =>
      operations({
        kind: 'cancel_run',
        scheduleId: AUTOMATION_ID,
        occurrenceKey,
        automationRunId: automationRunId(AUTOMATION_ID, occurrenceKey),
      });
    // 【補足】occurrenceKey が空 → 400。存在しない発火（manual:missing）の取り消し → 404。
    expect(
      (
        await operations({
          kind: 'cancel_run',
          scheduleId: AUTOMATION_ID,
          occurrenceKey: '',
          automationRunId: automationRunId(AUTOMATION_ID, AUTOMATION_SLOT),
        })
      ).status,
    ).toBe(400);
    expect((await cancel('manual:missing')).status).toBe(404);
    // 【補足】最初のモデル呼び出しを「中断（abort）されるまで終わらない」ように差し替える。
    // signal はターンに渡された中断シグナル（AbortSignal）で、取り消しがそれを abort するかを観察する。
    // finish は finally で必ず呼び、テスト失敗時もぶら下がった Promise を残さない。
    let signal!: AbortSignal;
    let finish!: () => void;
    state.model.mockImplementationOnce(
      (input) =>
        new Promise((_resolve, reject) => {
          signal = input.signal;
          finish = () => reject(new DOMException('Cancelled', 'AbortError'));
          signal.addEventListener('abort', finish, { once: true });
        }),
    );
    try {
      expect(
        (
          await operations({
            kind: 'define_schedule',
            scheduleId: AUTOMATION_ID,
            definition: automationDefinition,
          })
        ).status,
      ).toBe(202);
      expect((await operations(fireBody())).status).toBe(202);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(1), {
        timeout: settleTimeoutMs(),
      });
      expect(signal.aborted).toBe(false);
      // 【補足】occurrenceKey と automationRunId が食い違う取り消しは 400。実行中のターンは中断されない。
      expect(
        (
          await operations({
            kind: 'cancel_run',
            scheduleId: AUTOMATION_ID,
            occurrenceKey: AUTOMATION_SLOT,
            automationRunId: automationRunId(AUTOMATION_ID, 'manual:other'),
          })
        ).status,
      ).toBe(400);
      expect(signal.aborted).toBe(false);
      // 【補足】正しい取り消しは 202 を返し、実行中ターンの AbortSignal が即座に abort される。
      expect((await cancel()).status).toBe(202);
      expect(signal.aborted).toBe(true);
      // 【補足】run は cancelled に決着し、取り消しを再送しても同じ結果（cancelled）が返る（冪等）。
      await vi.waitFor(
        async () =>
          expect((await operations(fireBody())).body.run.state).toBe(
            'cancelled',
          ),
        { timeout: settleTimeoutMs() },
      );
      expect((await cancel()).body.run.state).toBe('cancelled');
      // 【補足】取り消しはスケジュール自体を無効化しない: 同じ定義の再送は revision 1・enabled のまま再生される。
      expect(
        (
          await operations({
            kind: 'define_schedule',
            scheduleId: AUTOMATION_ID,
            definition: automationDefinition,
          })
        ).body.schedule,
      ).toMatchObject({ enabled: true, revision: 1 });
      // 【補足】別の発火（manual:later）は普通に実行・決着し、その後に取り消しても settled のまま変わらない。
      expect(
        (await operations(fireBody(1, 'manual:later', 'manual'))).status,
      ).toBe(202);
      await vi.waitFor(
        async () =>
          expect(
            (await operations(fireBody(1, 'manual:later', 'manual'))).body.run
              .state,
          ).toBe('settled'),
        { timeout: settleTimeoutMs() },
      );
      expect((await cancel('manual:later')).body.run.state).toBe('settled');
      expect(state.model).toHaveBeenCalledTimes(2);
    } finally {
      // 【補足】アサーション失敗時でもモデルの保留 Promise を解放する。
      finish?.();
    }
  });

  // 【補足】フォアグラウンド（ユーザーのプロンプト）実行中にキューに積まれた自動化 run を 1 つだけ取り消しても、
  // フォアグラウンドのターンも、兄弟（sibling）の run も中断されないことを検証する。
  it('cancels one queued automation without aborting foreground or sibling work', async () => {
    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId as string);
    const operations = (body: Record<string, unknown>) =>
      authorize(
        supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
      ).send({ operationId: randomUUID(), ...body });
    // 【補足】最初のモデル呼び出し（フォアグラウンド）を finish() が呼ばれるまで保留させる。
    let signal!: AbortSignal;
    let finish!: () => void;
    state.model.mockImplementationOnce(
      (input) =>
        new Promise((resolve) => {
          signal = input.signal;
          finish = () =>
            resolve({ text: 'foreground done', model: 'test-model' });
        }),
    );
    // 【補足】payloadDigest はプロンプト JSON の SHA-256。サーバー側で本文の改ざん・取り違えを検出するための値。
    const prompt = [{ type: 'text', text: 'foreground held' }];
    const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    try {
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(1), {
        timeout: settleTimeoutMs(),
      });
      expect(
        (
          await operations({
            kind: 'define_schedule',
            scheduleId: AUTOMATION_ID,
            definition: automationDefinition,
          })
        ).status,
      ).toBe(202);
      // 【補足】フォアグラウンド実行中なので、2 つの発火（AUTOMATION_SLOT と manual:sibling）はキューで待つ。
      expect((await operations(fireBody())).status).toBe(202);
      expect(
        (await operations(fireBody(1, 'manual:sibling', 'manual'))).status,
      ).toBe(202);
      expect(
        (
          await operations({
            kind: 'cancel_run',
            scheduleId: AUTOMATION_ID,
            occurrenceKey: AUTOMATION_SLOT,
            automationRunId: automationRunId(AUTOMATION_ID, AUTOMATION_SLOT),
          })
        ).status,
      ).toBe(202);
      // 【補足】キュー中の run の取り消しは、実行中フォアグラウンドの signal を abort せず、モデル呼び出しも増えない。
      expect(signal.aborted).toBe(false);
      expect(state.model).toHaveBeenCalledTimes(1);
      // 【補足】フォアグラウンドを完了させるとポンプが動き出す。取り消された run は「未開始が証明済み」
      // （not_started_proven）で cancelled、兄弟 run は実行されて settled。モデル呼び出しは合計 2 回。
      finish();
      await vi.waitFor(
        async () => {
          expect((await operations(fireBody())).body.run).toMatchObject({
            state: 'cancelled',
            execution: 'not_started_proven',
          });
          expect(
            (await operations(fireBody(1, 'manual:sibling', 'manual'))).body.run
              .state,
          ).toBe('settled');
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model).toHaveBeenCalledTimes(2);
      expect(signal.aborted).toBe(false);
    } finally {
      finish?.();
    }
  });

  // 【補足】ジャーナルに永続化された「キュー中 run の取り消し要求」が、load 時にモデルを呼ばずに消化されること。
  // prewriteAutomationSession の第 3 引数 true で、発火直後に requestCancel まで書き込んでおく。
  it('consumes a durable queued automation cancel on load without a model call', async () => {
    await prewriteAutomationSession(undefined, undefined, true);
    const server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
    });
    expect(loaded.status).toBe(200);
    await vi.waitFor(
      async () => {
        const replay = await headers(
          supertest(server).post(
            `/session/${SESSION_ID}/automations/operations`,
          ),
        )
          .set('X-Qwen-Client-Id', loaded.body.clientId as string)
          .send({ operationId: randomUUID(), ...fireBody() });
        expect(replay.body.run).toMatchObject({
          state: 'cancelled',
          execution: 'not_started_proven',
        });
      },
      { timeout: settleTimeoutMs() },
    );
    expect(state.model).not.toHaveBeenCalled();
  });

  // A prewrite whose journal carries one parked harness prompt beside the
  // queued automation input: the parked prompt keeps the wake pump blocked
  // on load (recovery verdict), like prewriteMonitorSession's do.
  // 事前書き込み（prewrite）: ジャーナルには、キュー中の自動化入力と並んで、停止（park）中のハーネス
  // プロンプトが 1 つある。そのパークされたプロンプトのせいで、load 時にウェイクポンプがブロックされたままになる
  // （回復判定 = recovery verdict による）。prewriteMonitorSession の場合と同じ。
  // 【補足】戻り値は自動化の入力 ID（= ターン ID）。サーバーを起動する前に Session Store へ直接書き込むので、
  // テストはその後の load で「起動時の回復動作」を検証できる。
  async function prewriteAutomationParkedSession(): Promise<string> {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const journalStore = new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: state.root,
      sessionId: SESSION_ID,
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore,
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
              hookCatalog: hookPin,
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    try {
      // The parked prompt: an input that never ran a turn, so the Session
      // opens recovery-blocked and its wake pump does not start.
      // パークされたプロンプト: ターンを一度も実行していない入力。これがあるとセッションは回復ブロック
      // （recovery-blocked）状態で開かれ、ウェイクポンプは開始しない。
      // 【補足】source: 'hosted-harness' はユーザープロンプト由来の入力を表す（自動化やモニター由来ではない）。
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: 'prompt-1',
          sessionKey: key,
          contentDigest: 'a'.repeat(64),
        },
        {
          inputId: 'prompt-1',
          turnId: 'prompt-1',
          source: 'hosted-harness',
          contentRef: await managed.resources.publish(
            'managed-input',
            Buffer.from('[{"type":"text","text":"hi"}]', 'utf8'),
          ),
          admissionRef: await managed.resources.publish(
            'managed-admission',
            Buffer.from('{}', 'utf8'),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
      // 【補足】パークされたプロンプトの後ろに、自動化の定義と発火（＝キュー中の自動化入力）を書き込む。
      const automations = new HostedAutomationSession(
        {
          authority: managed.authority,
          resources: managed.resources,
          sink: managed.sink,
        },
        key,
      );
      await automations.define({
        scheduleId: AUTOMATION_ID,
        operationId: randomUUID(),
        definition: automationDefinition,
      });
      const fired = await automations.fire({
        scheduleId: AUTOMATION_ID,
        definitionRevision: 1,
        occurrenceKey: AUTOMATION_SLOT,
        trigger: 'scheduled',
        firedAt: Date.parse('2026-03-08T07:00:05Z'),
      });
      return fired.inputId;
    } finally {
      await managed.close().catch(() => undefined);
    }
  }

  it('reopens over a queued automation input as idle and runs it', async () => {
    // The Harness died between the dispatch and the turn: the input sits
    // accepted in the journal. On load it is nobody's parked Turn — the
    // pump delivers it — exactly like a monitor notification.
    // ハーネスがディスパッチとターンの間で死んだ: 入力はジャーナル上で受理済み（accepted）のまま残っている。
    // load 時、それは誰かのパークされたターンではない — ポンプが配送する — モニター通知とまったく同じ扱い。
    const turnId = await prewriteAutomationSession();
    const server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    // 【補足】recoveryRequired が無い＝回復待ちでブロックされていない。
    expect(loaded.body.recoveryRequired).toBeUndefined();
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(1), {
      timeout: settleTimeoutMs(),
      interval: 50,
    });
    expect(
      (state.model.mock.calls[0]![0] as { promptId?: string }).promptId,
    ).toBe(turnId);
    await vi.waitFor(
      async () => {
        const again = await authorize(
          supertest(server).post(
            `/session/${SESSION_ID}/automations/operations`,
          ),
        ).send({ operationId: randomUUID(), ...fireBody() });
        expect(again.status).toBe(202);
        expect(again.body.run.state).toBe('settled');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    const status = await authorize(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    );
    expect(status.body).toMatchObject({
      hasActivePrompt: false,
      recoveryBlocked: false,
    });
    // A user prompt is admitted right after: the queued input never
    // blocked the Session.
    // その直後にユーザープロンプトが受理される: キュー中の入力はセッションを一度もブロックしていない。
    const prompt = [{ type: 'text', text: 'hi' }];
    const answered = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    ).send({
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    });
    expect(answered.status).toBe(202);
    await vi.waitFor(
      async () => {
        expect(state.model).toHaveBeenCalledTimes(2);
        const idle = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(idle.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
  });

  // 【補足】Workspace ツールプロファイル（hosted-workspace-files/1）付きのセッションは、load 時に
  // Workspace 復元の検証器（restore verifier: ジャーナルが参照するレコード・リソースを全て読めるか確認する）を通る。
  // 自動化のレコードを含むジャーナルでも、その検証が通って再オープンできることを確認する。
  it('loads an automation-carrying journal through the Workspace restore verifier', async () => {
    const automationTurn = await prewriteAutomationSession(
      'hosted-workspace-files/1',
    );
    expect(automationTurn).toContain('arun_');
    // 【補足】外部ワークスペース（Broker）の warm（事前起動）だけ成功扱いにする。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    // The verifier's domain list now reads the schedule and run records,
    // their prompt and input resources — or the session never reopens.
    // 検証器のドメイン一覧は、スケジュールと run のレコード、およびそのプロンプト・入力リソースも読むように
    // なった — そうでなければセッションは二度と再オープンしない。
    expect(loaded.status).toBe(200);
    expect(loaded.body.recoveryRequired).toBeUndefined();
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    const replayed = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
    ).send({ operationId: randomUUID(), ...fireBody() });
    expect(replayed.status).toBe(202);
    expect(replayed.body.replayed).toBe(true);
    expect(replayed.body.run.state).toBe('running');
    await vi.waitFor(
      async () => {
        const settled = await authorize(
          supertest(server).post(
            `/session/${SESSION_ID}/automations/operations`,
          ),
        ).send({ operationId: randomUUID(), ...fireBody() });
        expect(settled.status).toBe(202);
        expect(settled.body.run.state).toBe('settled');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
  });

  // 【補足】自動化ターンの実行中にハーネスがクラッシュした（transcript にユーザー記録だけ残る）状態から load すると、
  // 実際に何が起きたか分からないので、run は failed / outcome_unknown、ターンは error で決着する。
  // 永続化済みの取り消し要求があっても（cancel=true）、実行は始まっていた可能性があるため結果は同じ。モデルは再実行しない。
  it.each([false, true])(
    'settles a crashed automation as failed/unknown with durable cancel=%s',
    async (cancel) => {
      const inputId = await prewriteAutomationCrashedTurnSession(cancel);
      mockBrokerBroker();
      const server = await app(true);
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({ managedSessionStore: store() });
      expect(loaded.status).toBe(200);
      const authorize = (request: supertest.Test) =>
        headers(request).set(
          'X-Qwen-Client-Id',
          loaded.body.clientId as string,
        );
      await vi.waitFor(
        async () => {
          const replayed = await authorize(
            supertest(server).post(
              `/session/${SESSION_ID}/automations/operations`,
            ),
          ).send({ operationId: randomUUID(), ...fireBody() });
          expect(replayed.status).toBe(202);
          expect(replayed.body.run.state).toBe('failed');
          expect(replayed.body.run.execution).toBe('outcome_unknown');
        },
        { timeout: settleTimeoutMs(), interval: 50 },
      );
      await vi.waitFor(async () => {
        const journal = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        });
        const settled = journal.events.filter(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === inputId,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]!.payload['outcome']).toBe('error');
      });
      expect(state.model).not.toHaveBeenCalled();
      await headers(supertest(server).delete(`/session/${SESSION_ID}`));
    },
  );

  // 【補足】クラッシュしたターンの決着が「ブロック解除」も兼ねており、再読み込み無しで次の発火を受け付け、
  // さらに再 load しても同じクラッシュが再びブロックせず、次の発火が 1 回だけ実行されることを検証する。
  it('settles, consumes and unblocks on a crash, and later fires run once', async () => {
    await prewriteAutomationCrashedTurnSession();
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    // The crashed wake turn settles failed/unknown first.
    // クラッシュしたウェイクターンが、まず failed / unknown で決着する。
    await vi.waitFor(
      async () => {
        const replayed = await authorize(
          supertest(server).post(
            `/session/${SESSION_ID}/automations/operations`,
          ),
        ).send({ operationId: randomUUID(), ...fireBody() });
        expect(replayed.status).toBe(202);
        expect(replayed.body.run.state).toBe('failed');
        expect(replayed.body.run.execution).toBe('outcome_unknown');
      },
      { timeout: settleTimeoutMs() },
    );
    const crashed = automationRunId(AUTOMATION_ID, AUTOMATION_SLOT);
    // The settlement of that crash is also its release: once settled and
    // consumed, the Session takes the next fire without a reload.
    // そのクラッシュの決着は同時に解放（release）でもある: 決着して消化されれば、
    // セッションは再読み込み無しで次の発火を受け付ける。
    // 【補足】zombieRun は新しいスロットの run ID。名前は「クラッシュ後に二重実行されうる run」を見張る意図と【推測】。
    const slot = 'schedule:2026-03-08T11:00:00Z';
    const zombieRun = automationRunId(AUTOMATION_ID, slot);
    await vi.waitFor(
      async () => {
        const accepted = await authorize(
          supertest(server).post(
            `/session/${SESSION_ID}/automations/operations`,
          ),
        ).send({ operationId: randomUUID(), ...fireBody(1, slot) });
        expect(accepted.status).toBe(202);
      },
      { timeout: settleTimeoutMs() },
    );
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    let journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    expect(
      journal.events.some(
        (event) =>
          event.kind === 'turn.settled' &&
          event.payload['turnId'] === `${crashed}:input`,
      ),
    ).toBe(true);
    // Reload: the same crash no longer re-blocks, and the slot fires.
    // 再読み込み: 同じクラッシュはもう再ブロックしない。そしてスロットは発火する。
    // 【補足】DELETE はポンプの処理中だと 409 になりうるため、204 になるまで最大 15 秒リトライする。
    await vi.waitFor(
      async () => {
        const closed = await headers(
          supertest(server).delete(`/session/${SESSION_ID}`),
        );
        expect(closed.status).toBe(204);
      },
      { timeout: 15_000 },
    );
    const reloaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(reloaded.status).toBe(200);
    const authorizeReloaded = (request: supertest.Test) =>
      headers(request).set(
        'X-Qwen-Client-Id',
        reloaded.body.clientId as string,
      );
    const fired = await authorizeReloaded(
      supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
    ).send({ operationId: randomUUID(), ...fireBody(1, slot) });
    expect(fired.status).toBe(202);
    expect(fired.body.replayed).toBe(true);
    // 【補足】新スロットの run リビジョンはちょうど 3 件（claim / dispatch / settle）= 再 load 後に二重実行されていない。
    journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    expect(
      journal.events
        .filter(
          (event) =>
            event.kind === 'domain.committed' &&
            String(event.payload['operationId']).startsWith(`${zombieRun}:`),
        )
        .map((event) => event.payload['operationId']),
    ).toEqual([`${zombieRun}:1`, `${zombieRun}:2`, `${zombieRun}:3`]);
  }, 45_000);

  // 【補足】ユーザーのパークされたプロンプトが残っている限り、新しい発火は（DELETE → 再 load を挟んでも）
  // 409 hosted_session_blocked で拒否され、run レコードが一切コミットされないことを検証する。
  it('still refuses a fire while a parked block persists, even after the close path', async () => {
    await prewriteAutomationParkedSession();
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    expect(loaded.body.recoveryRequired).toBe(true);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    // The parked prompt keeps the Session blocked: a fresh fire is refused
    // before it could commit a run that cannot start.
    // パークされたプロンプトがセッションをブロックし続ける: 新しい発火は、開始できない run をコミットしてしまう前に拒否される。
    const slot = 'schedule:2026-03-08T11:00:00Z';
    const refused = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
    ).send({ operationId: randomUUID(), ...fireBody(1, slot) });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_session_blocked');
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const zombieRun = automationRunId(AUTOMATION_ID, slot);
    expect(
      (
        await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: key,
        })
      ).events.some(
        (event) =>
          event.kind === 'domain.committed' &&
          String(event.payload['operationId']).startsWith(`${zombieRun}:`),
      ),
    ).toBe(false);
    // The close path settles inputs only of the monitor/automation
    // sources, and the pinned prompt here is a user record: it keeps the
    // Session parked across a reload, and every fire keeps answering 409
    // instead of committing anything.
    // close 経路が決着させるのはモニター／自動化ソースの入力だけで、ここで固定されたプロンプトはユーザーの記録。
    // したがって再読み込みをまたいでもセッションはパークされたままで、どの発火もコミットせず 409 を返し続ける。
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
    const reloaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(reloaded.status).toBe(200);
    const authorizeReloaded = (request: supertest.Test) =>
      headers(request).set(
        'X-Qwen-Client-Id',
        reloaded.body.clientId as string,
      );
    const refusedAgain = await authorizeReloaded(
      supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
    ).send({ operationId: randomUUID(), ...fireBody(1, slot) });
    expect(refusedAgain.status).toBe(409);
    expect(refusedAgain.body.code).toBe('hosted_session_blocked');
    expect(
      (
        await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: key,
        })
      ).events.some(
        (event) =>
          event.kind === 'domain.committed' &&
          String(event.payload['operationId']).startsWith(`${zombieRun}:`),
      ),
    ).toBe(false);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】ポンプが動けないまま残った自動化入力を、DELETE（close 経路）がモデルを呼ばずに決着させること。
  it('settles a pending automation input model-free on the close path', async () => {
    const turnId = await prewriteAutomationParkedSession();
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    expect(loaded.body.recoveryRequired).toBe(true);
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
    // Only DELETE's own settle may speak for an input that never ran: the
    // parked prompt kept the wake pump blocked, and the close path settled
    // it model-free, cancelling the run with its execution proven never to
    // have started.
    // 実行されなかった入力について結論を出してよいのは DELETE 自身の決着処理だけ: パークされたプロンプトが
    // ウェイクポンプをブロックしていたので、close 経路がモデル無しでそれを決着させ、
    // 「実行が一度も始まっていないことが証明済み」として run を取り消す。
    // 【補足】ターンは outcome: cancelled / stopReason: session_closing で決着する。
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const settled = journal.events.filter(
      (event) =>
        event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toMatchObject({
      outcome: 'cancelled',
      stopReason: 'session_closing',
    });
    // 【補足】セッションを直接開き直し、HostedAutomationSession から run レコードを読んで cancelled / not_started_proven を確認する。
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
    });
    try {
      const automations = new HostedAutomationSession(
        {
          authority: managed.authority,
          resources: managed.resources,
          sink: managed.sink,
        },
        {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      );
      const run = automations
        .runs()
        .find((each) => each.occurrenceKey === AUTOMATION_SLOT);
      expect(run?.run.state).toBe('cancelled');
      expect(run?.run.execution).toBe('not_started_proven');
    } finally {
      await managed.close().catch(() => undefined);
    }
  });

  // 【補足】ウェイクで実行された自動化ターンでモデルが例外を投げた場合、ウェイク実行側の catch で
  // run が failed（execution は settled = 結果は確定している）として決着すること。
  it('settles a failed automation run from its turn error through the wake runner catch', async () => {
    await prewriteAutomationSession();
    const server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    // 【補足】次のモデル呼び出しだけ同期的に例外を投げさせる。
    state.model.mockImplementationOnce(() => {
      throw new Error('model exploded');
    });
    await vi.waitFor(
      async () => {
        const replayed = await authorize(
          supertest(server).post(
            `/session/${SESSION_ID}/automations/operations`,
          ),
        ).send({ operationId: randomUUID(), ...fireBody() });
        expect(replayed.status).toBe(202);
        expect(replayed.body.run.state).toBe('failed');
        expect(replayed.body.run.execution).toBe('settled');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】Session Store の一時障害で発火が失敗したら、再試行可能な 503 を返し、
  // 障害回復後の再送で同じ run が（新規作成ではなく）続きから実行されることを検証する。
  it('answers a fire that lost its store with a retryable 503, and fires after recovery', async () => {
    await prewriteAutomationSession();
    const server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    const operations = (body: Record<string, unknown>) =>
      authorize(
        supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
      ).send({ operationId: randomUUID(), ...body });
    // The queued slot from the prewrite settles first, so nothing but the
    // fire under test reads the store once the fault is armed.
    // 事前書き込みしたキュー中スロットを先に決着させる。そうすれば障害を仕掛けた後にストアを読むのは
    // テスト対象の発火だけになる。
    await vi.waitFor(
      async () => {
        expect((await operations(fireBody())).body.run.state).toBe('settled');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    // 【補足】リソースストアの read を 1 回だけ 503（store_unavailable）で失敗させる＝ストアの一時障害を模擬。
    const read = vi
      .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
      .mockRejectedValueOnce(
        new ManagedSessionStoreHttpError(
          503,
          'store_unavailable',
          'store down',
        ),
      );
    const slot = 'schedule:2026-03-08T09:00:00Z';
    const refused = await operations(fireBody(1, slot));
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('automation_operation_failed');
    read.mockRestore();
    // The transient fault never settled the occurrence: the claim
    // committed, so the re-drive dispatches that same run.
    // 一時的な障害は発火を決着させていない: claim はコミット済みなので、再送（re-drive）はその同じ run をディスパッチする。
    const recovered = await operations(fireBody(1, slot));
    expect(recovered.status).toBe(202);
    expect(recovered.body.replayed).toBe(true);
    const runId = recovered.body.run.automationRunId as string;
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    // 【補足】この時点で run リビジョンは claim（:1）と dispatch（:2）の 2 件のみ。決着（:3）はこの後ポンプが付ける。
    expect(
      journal.events
        .filter(
          (event) =>
            event.kind === 'domain.committed' &&
            event.payload['domain'] === 'automation_run' &&
            String(event.payload['operationId']).startsWith(`${runId}:`),
        )
        .map((event) => event.payload['operationId']),
    ).toEqual([`${runId}:1`, `${runId}:2`]);
    await vi.waitFor(
      async () => {
        expect((await operations(fireBody(1, slot))).body.run.state).toBe(
          'settled',
        );
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  // 【補足】ジャーナルの書き込み者（writer）が停止している状態の操作は、再試行可能な 503 として返すこと。
  it('answers an operation against a dead journal writer with a retryable 503', async () => {
    await prewriteAutomationSession();
    const server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    const operations = (body: Record<string, unknown>) =>
      authorize(
        supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
      ).send({ operationId: randomUUID(), ...body });
    await vi.waitFor(
      async () => {
        expect((await operations(fireBody())).body.run.state).toBe('settled');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    // WritesStoppedError extends ManagedSessionRecordError: reordering the
    // arm below the plain-record arm would flip the answer to 400 — and
    // the scanner would record the slot skipped forever.
    // WritesStoppedError は ManagedSessionRecordError を継承している: 下のエラー分岐を、通常のレコードエラーの
    // 分岐より後ろに並べ替えると答えが 400 に変わってしまい、スキャナはそのスロットを永久に「スキップ済み」と記録してしまう。
    // 【補足】TypeScript/JavaScript の instanceof はサブクラスにも一致するため、判定の順序が結果を左右する（Java の catch 順と同じ注意点）。
    const read = vi
      .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
      .mockRejectedValueOnce(
        new ManagedSessionWritesStoppedError(new Error('writer died')),
      );
    const slot = 'schedule:2026-03-08T09:00:00Z';
    const refused = await operations(fireBody(1, slot));
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('automation_operation_failed');
    read.mockRestore();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });
});
