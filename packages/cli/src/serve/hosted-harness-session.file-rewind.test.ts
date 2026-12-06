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
  mcpApp,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import {
  files,
  useToolApprovals,
  waitFor,
} from './hosted-harness-session-approvals.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import * as hostedHistory from './hosted-file-history.js';
import type { HostedFileHistoryState } from './hosted-file-history-protocol.js';
import { LocalJsonlManagedSessionJournalHandle } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { HostedMcpManager } from './hosted-mcp-settings.js';
import { commitHostedFileHistory } from './hosted-file-history.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import * as stdio from '../utils/stdioHelpers.js';

// 【補足】このファイルの役割: Hosted ハーネスセッション（hosted-harness-session.ts）の
// 「ファイル巻き戻し（file rewind / undo）」API `POST /session/:id/files/rewind` を検証するテスト。
// 巻き戻しは次の流れで動く:
//   1. ジャーナル（journal: セッションの追記型ログ）に「保留中の undo（pendingUndo）」を記録する
//   2. HostedWorkspaceBroker（外部ワークスペースへの仲介役）からワークスペースを acquire（確保）する
//   3. Broker の fileHistory({ action: 'rewind' }) で実ファイルを戻す
//   4. 結果を undo 受領記録（undoReceipts）として永続化し、pendingUndo を消して release（解放）する
// 途中で失敗したとき「再試行してよい（409）」のか「リカバリーが必要（503 + recoveryBlocked）」のかを
// 正しく区別できるか、同じ requestId の再送が冪等（idempotent: 同じ結果を返し副作用を繰り返さない）かを重点的に見る。
// 共通フィクスチャは hosted-harness-session.test-helper.ts と hosted-harness-session-approvals.test-helper.ts。
// 【補足】describe 名は 'tool approvals' だが、approvals テストから分割された名残で中身は巻き戻しのテスト。
describe('Hosted Harness tool approvals', () => {
  // 【補足】各テスト前に一時ディレクトリ作成と Broker メソッドの成功モック化を行う（approvals.test-helper 参照）。
  useToolApprovals();

  // 【補足】MCP 付きセッションで巻き戻しを行うと、巻き戻しのために acquire したワークスペースの
  // 所有（mountHeld）が MCP セッション側に引き継がれ、MCP セッションを閉じる（closeResources）まで
  // release されないことを検証する。途中で release されると MCP が使っている実行環境が失われるため。
  it('keeps a rewound MCP owner accounted for until ordered release', async () => {
    let mcp: HostedMcpSession | undefined;
    let managed: ManagedSession | undefined;
    // 【補足】本物の open() を呼んだうえで、private フィールド（mcp / session）を Reflect.get で抜き出して
    // テストから観察できるようにする。TypeScript の private はコンパイル時だけの制約なので実行時には読める。
    const open = HostedMcpManager.prototype.open;
    vi.spyOn(HostedMcpManager.prototype, 'open').mockImplementation(
      async function (this: HostedMcpManager) {
        await open.call(this);
        mcp = Reflect.get(this, 'mcp') as HostedMcpSession | undefined;
        managed = Reflect.get(this, 'session') as ManagedSession;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'mcpDefinitions',
    ).mockResolvedValue([]);
    const { server, authorize } = await mcpApp(
      false,
      ['demo'],
      'hosted-workspace-shell/1',
    );
    await authorize(
      supertest(server).get(`/session/${SESSION_ID}/mcp/management`),
    ).expect(200);
    if (!mcp || !managed) throw new Error('The MCP fixture did not initialize');
    // 【補足】巻き戻し対象となるファイル履歴（スナップショット 1 件）を用意し、ジャーナルに
    // ユーザー発話レコードを 1 件書いてから commitHostedFileHistory で履歴を確定させる。
    const history = {
      ownerSessionId: SESSION_ID,
      snapshots: [
        {
          promptId: PROMPT_ID,
          timestamp: new Date().toISOString(),
          trackedFileBackups: {},
        },
      ],
      files: {},
    };
    await managed.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd: state.root,
      version: 'test',
      message: { role: 'user', parts: [{ text: 'backup fixture' }] },
    });
    await commitHostedFileHistory(managed, {
      schemaVersion: 1,
      state: history,
      pendingTurn: null,
      pendingUndo: null,
      undoReceipts: [],
    });
    vi.mocked(HostedWorkspaceBroker.prototype.fileHistory).mockImplementation(
      async (operation) =>
        operation.action === 'rewind'
          ? {
              state: history,
              filesChanged: [],
              filesFailed: [],
              conflict: false,
            }
          : history,
    );
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    acquire.mockClear();
    release.mockClear();
    // 【補足】巻き戻し前: MCP はまだワークスペースを保持しておらず、MCP 設定の拡張レコードも無い。
    // 巻き戻し後: acquire は MCP の broker 上で 1 回だけ呼ばれ（mock.contexts で this を確認）、
    // 保持状態のまま release されない。closeResources({ terminal: true }) で初めて release される。
    expect(mcp.mountHeld).toBe(false);
    expect(
      managed.authority.extensionRecordsInDomain('mcp_configuration'),
    ).toHaveLength(0);
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
    )
      .send({ requestId: randomUUID(), promptId: PROMPT_ID })
      .expect(200);
    expect(acquire).toHaveBeenCalledOnce();
    expect(acquire.mock.contexts).toEqual([mcp.broker]);
    expect(mcp.mountHeld).toBe(true);
    expect(release).not.toHaveBeenCalled();
    await mcp.closeResources({ terminal: true });
    expect(release).toHaveBeenCalledOnce();
    expect(mcp.mountHeld).toBe(false);
  });

  // 【補足】巻き戻しの成否・失敗パターンを 1 本のテスト本体でシナリオ別に検証する（it.each）。
  // 各シナリオの意味:
  //   - success / conflict: 正常完了 / 競合（ファイルが外部で変わっていた）で 409
  //   - closing: セッション切断（detach）処理中の巻き戻しは 409 で拒否され Broker に触れない
  //   - old-history-unavailable: 古い履歴リソースが読めないと load 自体が 409（リカバリー必要）
  //   - corrupt-receipt: 壊れた undo 受領記録は 503 で拒否され、stderr にログが出る
  //   - release: 巻き戻し後の release が失敗 → 503・pendingUndo が残る（後でリカバリー）
  //   - busy / bind / unsupported / capacity: 再試行可能な失敗 → 409、recoveryBlocked にならない
  //   - warm / unknown-acquire / unknown-released / unknown-bind / refusal-release:
  //     結果が不明な失敗 → 503 + recoveryBlocked（勝手に再実行すると二重適用の恐れがあるため）
  //   - partial: 一部ファイルだけ戻せた → 503、pendingUndo が残る
  it.each([
    'success',
    'conflict',
    'closing',
    'old-history-unavailable',
    'corrupt-receipt',
    'release',
    'busy',
    'warm',
    'bind',
    'unsupported',
    'unknown-acquire',
    'unknown-released',
    'unknown-bind',
    'refusal-release',
    'capacity',
    'partial',
  ])(
    'settles undo or preserves its recovery boundary (%s)',
    async (scenario) => {
      const releaseFails = scenario === 'release';
      // 【補足】モデルが write_file を呼ぶときに付けるプロンプト ID。後半で別ターンを走らせる際に差し替える。
      let writePromptId = PROMPT_ID;
      // 【補足】Broker が返すファイル履歴: notes.txt をバックアップ無し（新規作成扱い）で追跡している状態。
      const historyState: HostedFileHistoryState = {
        ownerSessionId: SESSION_ID,
        snapshots: [
          {
            promptId: PROMPT_ID,
            timestamp: '2026-09-30T00:00:00.000Z',
            trackedFileBackups: {
              'notes.txt': {
                backupFileName: null,
                version: 1,
                backupTime: '2026-09-30T00:00:00.000Z',
              },
            },
          },
        ],
        files: {
          'notes.txt': { digest: `sha256:${'a'.repeat(64)}`, mode: 0o644 },
        },
      };
      if (scenario === 'partial') {
        historyState.snapshots[0].trackedFileBackups['other.txt'] = {
          ...historyState.snapshots[0].trackedFileBackups['notes.txt'],
        };
        historyState.files['other.txt'] = historyState.files['notes.txt'];
      }
      const conflict = scenario === 'conflict';
      // 【補足】Broker の fileHistory モック: rewind 操作なら「notes.txt を削除（null）した」結果を、
      // conflict シナリオでは何も変えず conflict=true を返す。それ以外の操作は履歴をそのまま返す。
      const control = vi
        .mocked(HostedWorkspaceBroker.prototype.fileHistory)
        .mockImplementation(async (operation) =>
          operation.action === 'rewind'
            ? {
                state: conflict
                  ? historyState
                  : { ...historyState, files: { 'notes.txt': null } },
                filesChanged: conflict ? [] : ['notes.txt'],
                filesFailed: [],
                conflict,
              }
            : historyState,
        );
      // 【補足】LLM の代わりのモデルモック。1 ターンで write_file ツールを 1 回実行（execute）し、
      // 結果を回収（consumeResults）して 'done' を返す。これで巻き戻し対象のファイル変更が履歴に残る。
      // `toolTurn!` の `!` は非 null アサーション（TypeScript に「null ではない」と伝えるだけの構文）。
      state.model.mockImplementation(async ({ toolTurn, signal }) => {
        const call = {
          name: 'write_file',
          callId: 'write',
          args: { file_path: 'notes.txt', content: 'hello' },
          isClientInitiated: false,
          prompt_id: writePromptId,
        };
        await toolTurn!.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'model',
          signal,
        );
        await toolTurn!.consumeResults();
        return { text: 'done', model: 'test' };
      });
      // 【補足】準備手順: セッション作成 → プロンプト送信（202 = 非同期受付）→ ターン完了を待つ →
      // detach（切断）→ 再 load（読み込み直し）。永続化された履歴から巻き戻しが動くことを確かめるため、
      // 一度切断してジャーナルから復元したセッションに対して undo を行う。
      // payloadDigest はプロンプト本文の SHA-256。同じ promptId の再送が同一内容かをサーバーが照合する。
      const server = await app(true);
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: files,
      });
      expect(created.status).toBe(200);
      let clientId = created.body.clientId as string;
      const prompt = [{ type: 'text', text: 'write notes' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          promptId: PROMPT_ID,
          prompt,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await waitFor(async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .send({})
        .expect(204);
      // 【補足】old-history-unavailable: pendingTurn（未清算ターン）を含む古い履歴リソースの読み込みだけを
      // 失敗させる。load は 409 hosted_turn_recovery_required で拒否され、Broker の acquire も呼ばれない
      // （状態が分からないまま実ワークスペースに触らない）ことを確認。故障を戻すと次の load は成功する。
      if (scenario === 'old-history-unavailable') {
        const read = LocalManagedSessionResourceStore.prototype.read;
        const fault = vi
          .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
          .mockImplementation(async function (
            this: LocalManagedSessionResourceStore,
            ref,
          ) {
            const bytes = await read.call(this, ref);
            if (
              ref.kind === 'managed-file_history' &&
              JSON.parse(bytes.toString('utf8')).pendingTurn
            )
              throw new Error('old history resource unavailable');
            return bytes;
          });
        const acquisitions = vi.mocked(HostedWorkspaceBroker.prototype.acquire)
          .mock.calls.length;
        const refused = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        ).send({ managedSessionStore: store() });
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('hosted_turn_recovery_required');
        expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalledTimes(
          acquisitions,
        );
        fault.mockRestore();
      }
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({ managedSessionStore: store(), toolProfile: files });
      expect(loaded.status).toBe(200);
      clientId = loaded.body.clientId as string;
      const before = await headers(
        supertest(server).get(`/session/${SESSION_ID}/files/history`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(before.body.history.state).toEqual(historyState);
      // 【補足】corrupt-receipt: 読み込んだ履歴レコードの undoReceipts を「追跡外ファイル missing.txt を
      // 変更した」という不正な内容に書き換える。履歴取得は 503 hosted_file_history_failed、
      // 再 load も 503 managed_session_open_failed になり、詳細理由は stderr にだけ出る
      // （クライアントには内部詳細を返さない）ことを確認する。
      if (scenario === 'corrupt-receipt') {
        const read = LocalManagedSessionResourceStore.prototype.read;
        const fault = vi
          .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
          .mockImplementation(async function (
            this: LocalManagedSessionResourceStore,
            ref,
          ) {
            const bytes = await read.call(this, ref);
            if (ref.kind !== 'managed-file_history') return bytes;
            const record = JSON.parse(bytes.toString('utf8'));
            record.undoReceipts = [
              {
                requestId: randomUUID(),
                promptId: PROMPT_ID,
                filesChanged: ['missing.txt'],
                conflict: false,
              },
            ];
            return Buffer.from(JSON.stringify(record));
          });
        const log = vi
          .spyOn(stdio, 'writeStderrLineSafe')
          .mockImplementation(() => {});
        const detail =
          'Invalid Hosted file history undo receipt 0: filesChanged must contain only tracked paths.';
        const failed = await headers(
          supertest(server).get(`/session/${SESSION_ID}/files/history`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(failed.status).toBe(503);
        expect(failed.body).toEqual({
          error: 'hosted_file_history_failed',
          code: 'hosted_file_history_failed',
        });
        expect(log).toHaveBeenCalledWith(
          `qwen serve: Hosted file history read failed: Error: ${detail}`,
        );
        await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
          .set('X-Qwen-Client-Id', clientId)
          .send({})
          .expect(204);
        log.mockClear();
        const failedLoad = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        ).send({ managedSessionStore: store(), toolProfile: files });
        expect(failedLoad.status).toBe(503);
        expect(failedLoad.body).toEqual({
          error: 'managed_session_open_failed',
          code: 'managed_session_open_failed',
        });
        expect(log).toHaveBeenCalledWith(
          `qwen serve: Hosted Session open failed: Error: ${detail}`,
        );
        fault.mockRestore();
        await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
          .send({ managedSessionStore: store(), toolProfile: files })
          .expect(200);
        await headers(
          supertest(server).delete(`/session/${SESSION_ID}`),
        ).expect(204);
        return;
      }
      if (releaseFails)
        vi.mocked(
          HostedWorkspaceBroker.prototype.release,
        ).mockRejectedValueOnce(new Error('release response lost'));
      // 【補足】undo(): 同じ request（promptId + requestId）で巻き戻しを送るヘルパー。
      // 同じ requestId の再送は冪等であるべきなので、何度も呼んで結果が変わらないかを確かめる。
      const request = { promptId: PROMPT_ID, requestId: randomUUID() };
      const undo = () =>
        headers(supertest(server).post(`/session/${SESSION_ID}/files/rewind`))
          .set('X-Qwen-Client-Id', clientId)
          .send(request);
      // 【補足】実ファイル操作（rewind）が呼ばれた瞬間に履歴を覗き、「先に pendingUndo がジャーナルに
      // 記録されている」ことを検証するラッパー。記録より先に実ファイルを変えると、途中でクラッシュしたとき
      // 何を戻そうとしていたか分からなくなるため、この順序が重要。
      const physicalUndo = control.getMockImplementation()!;
      let rewinds = 0;
      control.mockImplementation(async (operation) => {
        if (operation.action === 'rewind') {
          const pending = await headers(
            supertest(server).get(`/session/${SESSION_ID}/files/history`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(pending.body.history.pendingUndo).toEqual({
            requestId: expect.any(String),
            promptId: operation.promptId,
          });
          if (rewinds++ === 0) {
            expect(pending.body.history.pendingUndo).toEqual(request);
            expect(pending.body.history.state).toEqual(historyState);
          }
        }
        return physicalUndo(operation);
      });
      // 【補足】closing: releaseActivation（セッションの有効化解除）を未解決 Promise で止め、
      // detach 処理が「閉じかけ」の状態を人工的に作る。その間の undo は 409 hosted_mcp_operation_active で
      // 拒否され、acquire も実ファイル操作も呼ばれないことを確認。finally で止めた処理を再開させる。
      if (scenario === 'closing') {
        const releaseActivation =
          LocalManagedSessionAuthority.prototype.releaseActivation;
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => {
          finish = resolve;
        });
        let closing = false;
        vi.spyOn(
          LocalManagedSessionAuthority.prototype,
          'releaseActivation',
        ).mockImplementation(async function (
          this: LocalManagedSessionAuthority,
          ...args
        ) {
          closing = true;
          await pending;
          return releaseActivation.apply(this, args);
        });
        const closed = headers(
          supertest(server).post(`/session/${SESSION_ID}/detach`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .then((response) => response);
        const acquisitions = vi.mocked(HostedWorkspaceBroker.prototype.acquire)
          .mock.calls.length;
        const controls = control.mock.calls.length;
        try {
          await waitFor(() => expect(closing).toBe(true));
          const refused = await undo();
          expect(refused.status).toBe(409);
          expect(refused.body.code).toBe('hosted_mcp_operation_active');
          expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalledTimes(
            acquisitions,
          );
          expect(control).toHaveBeenCalledTimes(controls);
        } finally {
          finish();
          expect((await closed).status).toBe(204);
        }
        return;
      }
      if (
        scenario !== 'success' &&
        scenario !== 'conflict' &&
        scenario !== 'release' &&
        scenario !== 'old-history-unavailable'
      ) {
        // 【補足】ここからは失敗系シナリオの共通処理:
        //   1. シナリオに応じて warm / acquire / fileHistory / release / 容量チェックに故障を 1 回だけ注入
        //   2. undo を送り、再試行可能なら 409・そうでなければ 503 recovery_required を確認
        //   3. /status の recoveryBlocked、pendingUndo、履歴、acquire/release の呼び出し回数を確認
        //   4. 再試行可能なら、もう一度 undo して 200 になり、実ファイル操作が 1 回だけで済むことを確認
        const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
        const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
        const acquiredBefore = acquire.mock.calls.length;
        const releasedBefore = release.mock.calls.length;
        const retryable = ['busy', 'bind', 'unsupported', 'capacity'].includes(
          scenario,
        );
        if (scenario === 'warm')
          vi.mocked(HostedWorkspaceBroker.prototype.warm).mockRejectedValueOnce(
            new Error('warm response lost'),
          );
        if (['busy', 'unknown-acquire', 'unknown-released'].includes(scenario))
          acquire.mockRejectedValueOnce(
            new HostedWorkspaceBrokerRejection(
              scenario === 'busy' ? 409 : 503,
              scenario === 'unknown-released'
                ? 'runtime_session_not_acquirable'
                : 'workspace_busy',
            ),
          );
        if (
          ['bind', 'unsupported', 'unknown-bind', 'refusal-release'].includes(
            scenario,
          )
        )
          control.mockRejectedValueOnce(
            new HostedWorkspaceBrokerRejection(
              scenario === 'unsupported'
                ? 400
                : scenario === 'unknown-bind'
                  ? 503
                  : 409,
              scenario === 'unsupported'
                ? 'runtime_control_operation_invalid'
                : 'managed_runtime_provider_operation_failed',
            ),
          );
        if (scenario === 'refusal-release')
          release.mockRejectedValueOnce(new Error('release response lost'));
        if (scenario === 'capacity')
          vi.spyOn(
            hostedHistory,
            'assertHostedFileHistoryCapacity',
          ).mockRejectedValueOnce(
            new hostedHistory.HostedFileHistoryRefusedError(
              'capacity exhausted',
            ),
          );
        // 【補足】partial: 実ファイル操作は行うが、結果を「notes.txt は戻せたが other.txt は失敗」に差し替える。
        if (scenario === 'partial') {
          const physical = control.getMockImplementation()!;
          control.mockImplementation(async (operation) => {
            const result = await physical(operation);
            return operation.action === 'rewind'
              ? {
                  state: {
                    ...historyState,
                    files: { ...historyState.files, 'notes.txt': null },
                  },
                  filesChanged: ['notes.txt'],
                  filesFailed: ['other.txt'],
                  conflict: false,
                }
              : result;
          });
        }
        const response = await undo();
        expect(response.status).toBe(retryable ? 409 : 503);
        if (!retryable)
          expect(response.body.code).toBe(
            'hosted_file_history_recovery_required',
          );
        if (scenario === 'capacity')
          expect(response.body.code).toBe(
            'hosted_file_history_capacity_exceeded',
          );
        if (scenario === 'busy')
          expect(response.body.code).toBe('workspace_busy');
        if (scenario === 'bind' || scenario === 'unsupported')
          expect(response.body.code).toBe('hosted_file_history_refused');
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: !retryable,
        });
        const after = await headers(
          supertest(server).get(`/session/${SESSION_ID}/files/history`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(after.body.history.pendingUndo).toEqual(
          scenario === 'partial' ? request : null,
        );
        expect(after.body.history.state).toEqual(historyState);
        expect(
          control.mock.calls.filter(([op]) => op.action === 'rewind'),
        ).toHaveLength(scenario === 'partial' ? 1 : 0);
        // 【補足】capacity / warm は acquire より前で失敗するので acquire は増えない。
        // bind / unsupported / refusal-release は acquire 後に拒否されたので release を 1 回試みる。
        expect(acquire).toHaveBeenCalledTimes(
          acquiredBefore + (['capacity', 'warm'].includes(scenario) ? 0 : 1),
        );
        expect(release).toHaveBeenCalledTimes(
          releasedBefore +
            (['bind', 'unsupported', 'refusal-release'].includes(scenario)
              ? 1
              : 0),
        );
        if (retryable) {
          // 【補足】bind / unsupported の後、同じ requestId で再送して acquire が 409 で拒否されても
          // セッションは引き続き使える（recoveryBlocked=false）ことを確認し、その後は新しい requestId に替える。
          if (scenario === 'bind' || scenario === 'unsupported') {
            acquire.mockRejectedValueOnce(
              new HostedWorkspaceBrokerRejection(
                409,
                'runtime_session_not_acquirable',
              ),
            );
            const reused = await undo();
            expect(reused.status).toBe(409);
            expect(reused.body.code).toBe('runtime_session_not_acquirable');
            const stillUsable = await headers(
              supertest(server).get(`/session/${SESSION_ID}/status`),
            ).set('X-Qwen-Client-Id', clientId);
            expect(stillUsable.body.recoveryBlocked).toBe(false);
            request.requestId = randomUUID();
          }
          expect((await undo()).status).toBe(200);
          expect((await undo()).status).toBe(200);
          expect(
            control.mock.calls.filter(([op]) => op.action === 'rewind'),
          ).toHaveLength(1);
        }
        await headers(supertest(server).delete(`/session/${SESSION_ID}`));
        return;
      }
      // 【補足】ここからは success / conflict / release シナリオ。
      // undo 後の履歴: release 失敗なら pendingUndo が残る。受領記録（undoReceipts）は全シナリオで 1 件残る。
      const response = await undo();
      expect(response.status).toBe(releaseFails ? 503 : conflict ? 409 : 200);
      if (releaseFails)
        expect(response.body.code).toBe(
          'hosted_file_history_recovery_required',
        );
      const after = await headers(
        supertest(server).get(`/session/${SESSION_ID}/files/history`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(after.body.history.pendingUndo).toEqual(
        releaseFails ? request : null,
      );
      expect(after.body.history.state.files).toEqual(
        conflict ? historyState.files : { 'notes.txt': null },
      );
      expect(after.body.history.undoReceipts).toEqual([
        {
          ...request,
          filesChanged: conflict ? [] : ['notes.txt'],
          conflict,
        },
      ]);
      // 【補足】冪等性の確認（release 成功時のみ）:
      //   1. 同じ requestId の再送は同じ応答を返し、実ファイル操作は増えない（受領記録から応答を再生）
      //   2. 別 requestId で同じ promptId を巻き戻すと新たに実ファイル操作が走る（2 回目の rewind）
      //   3. 次のターンを走らせた後でも、元の requestId の再送は受領記録から同じ応答を返す
      //   4. 同じ requestId で別 promptId を送ると 409 hosted_file_rewind_conflict（ID の使い回しを拒否）
      if (!releaseFails) {
        const replay = await undo();
        expect(replay.status).toBe(conflict ? 409 : 200);
        expect(replay.body).toEqual(response.body);
        expect(
          control.mock.calls.filter(([op]) => op.action === 'rewind'),
        ).toHaveLength(1);
        await headers(
          supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({ promptId: PROMPT_ID, requestId: randomUUID() })
          .expect(conflict ? 409 : 200);
        const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
        const acquisitions = acquire.mock.calls.length;
        expect((await undo()).body).toEqual(response.body);
        expect(acquire).toHaveBeenCalledTimes(acquisitions);

        const anotherPrompt = randomUUID();
        historyState.snapshots.push({
          ...historyState.snapshots[0],
          promptId: anotherPrompt,
        });

        writePromptId = randomUUID();
        await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .set('X-Qwen-Client-Id', clientId)
          .send({
            promptId: writePromptId,
            prompt,
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          })
          .expect(202);
        await waitFor(async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: false,
          });
        });
        expect((await undo()).body).toEqual(response.body);
        const controls = control.mock.calls.length;
        const acquired = acquire.mock.calls.length;
        const mismatched = await headers(
          supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({ ...request, promptId: anotherPrompt });
        expect(mismatched.status).toBe(409);
        expect(mismatched.body.code).toBe('hosted_file_rewind_conflict');
        expect(control).toHaveBeenCalledTimes(controls);
        expect(acquire).toHaveBeenCalledTimes(acquired);
        expect(
          control.mock.calls.filter(([op]) => op.action === 'rewind'),
        ).toHaveLength(2);
      }
      // 【補足】最後に detach → 再 load。release 失敗で pendingUndo が残っていれば 409 で開けない
      // （先にリカバリーが必要）。そうでなければ再 load 後も受領記録から同じ応答が返り、acquire は呼ばれない。
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .send({})
        .expect(204);
      const reopened = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({ managedSessionStore: store(), toolProfile: files });
      expect(reopened.status).toBe(releaseFails ? 409 : 200);
      if (releaseFails)
        expect(reopened.body.code).toBe(
          'hosted_file_history_recovery_required',
        );
      else {
        clientId = reopened.body.clientId as string;
        const acquisitions = vi.mocked(HostedWorkspaceBroker.prototype.acquire)
          .mock.calls.length;
        expect((await undo()).body).toEqual(response.body);
        expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalledTimes(
          acquisitions,
        );
        await headers(supertest(server).delete(`/session/${SESSION_ID}`));
      }
    },
  );

  it('bounds a forged line break in the rewind recovery cause', async () => {
    // The broker's rewind failure is cause-derived free text: the recovery
    // tag must reach stderr as one logical line, whatever the cause embeds.
    //
    // 日本語
    // Broker の巻き戻し失敗メッセージは原因（cause）由来の自由テキストである。原因文字列に何が
    // 埋め込まれていても、リカバリー用タグは stderr に「1 本の論理行」として出なければならない。
    // 【補足】改行入りのエラー文で「qwen serve: ...」という偽のデーモン診断行を捏造する
    // ログインジェクション（log injection）を防ぐための検証。
    const historyState: HostedFileHistoryState = {
      ownerSessionId: SESSION_ID,
      snapshots: [
        {
          promptId: PROMPT_ID,
          timestamp: '2026-09-30T00:00:00.000Z',
          trackedFileBackups: {
            'notes.txt': {
              backupFileName: null,
              version: 1,
              backupTime: '2026-09-30T00:00:00.000Z',
            },
          },
        },
      ],
      files: {
        'notes.txt': { digest: `sha256:${'a'.repeat(64)}`, mode: 0o644 },
      },
    };
    vi.mocked(HostedWorkspaceBroker.prototype.fileHistory).mockImplementation(
      async (operation) => {
        if (operation.action === 'rewind')
          throw new Error('worker\ngone qwen serve: forged');
        return historyState;
      },
    );
    state.model.mockImplementation(async ({ toolTurn, signal }) => {
      const call = {
        name: 'write_file',
        callId: 'write',
        args: { file_path: 'notes.txt', content: 'hello' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'model',
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: files,
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        prompt,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const undone = await headers(
      supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, requestId: randomUUID() });
    expect(undone.status).toBe(503);
    expect(undone.body.code).toBe('hosted_file_history_recovery_required');
    const tag = log.mock.calls
      .map(([line]) => line)
      .find((line) => line.includes('Hosted file undo requires recovery'));
    expect(tag).toBeDefined();
    // One logical line: the newline the cause carried is stripped, not
    // replayed into a forged daemon diagnostic.
    // 1 本の論理行: 原因に含まれていた改行は除去され、偽のデーモン診断行として再現されない。
    // 【補足】\u2028 / \u2029 は Unicode の行区切り・段落区切り。これらも改行扱いされうるので検査対象に含む。
    expect(tag).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(tag).toContain(
      'Hosted file undo requires recovery: Error: workergone qwen serve: forged',
    );
  });

  it('names writes_stopped when a rewind cannot journal the pending undo', async () => {
    // The 503 catch names hostedTurnBusyReason(session): when the journal
    // append that records the pending undo stops the writer, writes_stopped
    // must outrank the turn_blocked latch the catch itself sets.
    //
    // 日本語
    // 503 を返す catch 節は hostedTurnBusyReason(session) で理由を決める。pendingUndo を記録する
    // ジャーナル追記が失敗して書き込み器（writer）が停止した場合、catch 自身が立てる turn_blocked の
    // ラッチより writes_stopped（書き込み停止）を優先して返さなければならない。
    // 【補足】クライアントが「再 load すれば直るのか（turn_blocked）」「ジャーナル自体が書けないのか
    // （writes_stopped）」を区別できるようにするため。
    const historyState: HostedFileHistoryState = {
      ownerSessionId: SESSION_ID,
      snapshots: [
        {
          promptId: PROMPT_ID,
          timestamp: '2026-09-30T00:00:00.000Z',
          trackedFileBackups: {
            'notes.txt': {
              backupFileName: null,
              version: 1,
              backupTime: '2026-09-30T00:00:00.000Z',
            },
          },
        },
      ],
      files: {
        'notes.txt': { digest: `sha256:${'a'.repeat(64)}`, mode: 0o644 },
      },
    };
    vi.mocked(HostedWorkspaceBroker.prototype.fileHistory).mockImplementation(
      async () => historyState,
    );
    state.model.mockImplementation(async ({ toolTurn, signal }) => {
      const call = {
        name: 'write_file',
        callId: 'write',
        args: { file_path: 'notes.txt', content: 'hello' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'model',
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: files,
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        promptId: PROMPT_ID,
        prompt,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    // The rewind flow's first journal write records the pending undo; make
    // that append stop the writer.
    // 巻き戻しフローで最初に行うジャーナル書き込みが pendingUndo の記録なので、その追記を失敗させて writer を止める。
    vi.spyOn(
      LocalJsonlManagedSessionJournalHandle.prototype,
      'appendTransaction',
    ).mockRejectedValueOnce(new Error('journal down'));
    const undone = await headers(
      supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID, requestId: randomUUID() });
    expect(undone.status).toBe(503);
    expect(undone.body.code).toBe('hosted_file_history_recovery_required');
    expect(undone.body.reason).toBe('writes_stopped');
  });
});
