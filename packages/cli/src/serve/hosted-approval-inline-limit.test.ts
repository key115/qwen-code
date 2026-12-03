/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import {
  createHttpManagedSessionStores,
  HTTP_MANAGED_SESSION_STORE_CONTRACT,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  resolveHostedAction,
} from './hosted-tool-approval.js';
import { slowHostBudgetMs } from '../test-utils/slow-test-host.js';

// 【補足】このファイルの役割: ホスト型ワークスペースのツール承認（native approval）が、
// リモート HTTP ストアの「インラインリソース上限」（HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes、
// 64 KiB）ぎりぎりの大きなツール引数でも最後まで完了することを検証する。
// 本番の Managed Agent ではリソース（メッセージ、ツール入力、承認オプション、継続計画など）が HTTP ストアに
// 保存され、上限を超えると（外部ストレージ未設定なら）保存自体が失敗する。上限付近で承認フローが
// 壊れないこと、および上限を超えそうな「継続計画（continuation plan）」は作らずに諦めることを固定する。
// テスト対象: ./hosted-workspace-tool-turn.ts の HostedWorkspaceToolTurn、承認 API: ./hosted-tool-approval.ts。

// The observed chain is a serial run of fsync-backed publishes and journal
// commits; a fixed 10s budget flaked on a loaded runner (#14084, #15176).
// 観測対象の処理連鎖は、fsync で永続化されるリソース公開とジャーナルのコミットを直列に行うもの。
// 固定 10 秒の待ち時間では負荷の高い CI ランナーで不安定に失敗した（#14084, #15176）。
// 【補足】slowHostBudgetMs(速いホスト用, 遅いホスト用) は実行環境に応じてどちらかの値を返す。
const WAIT_TIMEOUT_MS = slowHostBudgetMs(10_000, 45_000);
const TEST_TIMEOUT_MS = slowHostBudgetMs(30_000, 75_000);

// 【補足】パラメータ化テスト。write_file の content を 62,000 / 63,500 バイトに膨らませ、それぞれ
// 許可（allow）/ 拒否（deny）で承認する 4 通り。
//   - 62,000: ツール入力は上限内に収まり、承認の継続計画（hosted-approval-continuation）も保存できるサイズ。
//   - 63,500: ツール入力は上限内だが、入力を含む継続計画は上限を超えるため作られない
//     （承認オプションに continuationRef が付かない）。それでも承認自体は完了しなければならない。
// $padding / $decision はパラメータオブジェクトの値をテスト名に埋め込む Vitest の書式。
it.each([
  { padding: 62_000, decision: 'allow' },
  { padding: 62_000, decision: 'deny' },
  { padding: 63_500, decision: 'allow' },
  { padding: 63_500, decision: 'deny' },
])(
  'completes native approval at $padding content bytes ($decision)',
  async ({ padding, decision }) => {
    const limit = HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
    const root = await mkdtemp(path.join(tmpdir(), 'g3-approval-inline-'));
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: randomUUID(),
    };
    const promptId = randomUUID();
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: sessionKey.sessionId,
      sessionKey,
      version: 'approval-inline-test',
      workerId: 'approval-inline-test',
      activationLeaseDurationMs: 60_000,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              toolProfile: 'hosted-workspace-files/1',
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from('{}'),
        ),
        createdBy: 'approval-inline-test',
      },
    });
    // 【補足】controller はテスト終了時にターンを中断するためのもの。running はターン実行の Promise。
    const controller = new AbortController();
    let running: Promise<unknown> | undefined;
    try {
      // 【補足】ユーザー入力（プロンプト）をセッションに投入し、Turn を開始できる状態にする。
      // contentDigest は入力本文の SHA-256 で、投入内容の改ざん・取り違え検知に使われる。
      const content = Buffer.from(
        JSON.stringify([{ type: 'text', text: 'write original.txt' }]),
      );
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: promptId,
          sessionKey,
          contentDigest: createHash('sha256').update(content).digest('hex'),
        },
        {
          inputId: promptId,
          turnId: promptId,
          source: 'approval-inline-test',
          contentRef: await resources.publish('managed-input', content),
          admissionRef: await resources.publish(
            'managed-admission',
            Buffer.from('{}'),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
      const harness = createManagedHarnessHandle(session);
      await harness.ensureRunnable();
      // 【補足】本番相当の HTTP ストア。接続先 127.0.0.1:1 には実際には通信しない
      // （publish は上限チェックをしてステージングするだけなので、サイズ検査器として使う）。
      // session.resources.publish を spy で包み、すべての公開を (1) 記録 (2) HTTP ストアの上限チェックに通す
      // (3) 本物のローカルストアに保存、の順に行う。上限超過があればここで例外になりテストが失敗する。
      const remote = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:1',
        sessionKey,
        writerId: 'approval-inline-test',
      });
      const published: Array<{ kind: string; bytes: number }> = [];
      const localPublish = session.resources.publish.bind(session.resources);
      vi.spyOn(session.resources, 'publish').mockImplementation(
        async (kind, bytes) => {
          published.push({ kind, bytes: bytes.byteLength });
          await remote.resourceStore.publish(kind, bytes);
          return localPublish(kind, bytes);
        },
      );
      // 【補足】ワークスペースブローカー（実際のファイル操作を行う外部ワーカーとの窓口）をモックする。
      // warm は runtime（実行環境のバインディング情報）を設定するだけにし、prepare/execute は
      // 呼ばれた回数と引数を確認するためのモック（許可時だけ 1 回ずつ呼ばれるはず）。
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'resolveCapabilities',
      ).mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'original-binding',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'fileHistory',
      ).mockResolvedValue({
        ownerSessionId: sessionKey.sessionId,
        snapshots: [],
        files: {},
      });
      const prepare = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'prepare')
        .mockResolvedValue('original-execution');
      const execute = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'execute')
        .mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: 'file written' }],
        });
      // 【補足】テスト対象のターン。第 6 引数は「このメッセージをトランスクリプトに書いてよいか」の判定で、
      // ここでは JSON サイズが上限以下かを返す（本番の HTTP ストアの制約を模す）。
      // 最後の引数で承認モード 'default'（ツール実行ごとに承認を求める）を指定する。
      const waiters = new HostedApprovalWaiters();
      const turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
        session,
        harness,
        promptId,
        async (type, parts, model, identity) => {
          const uuid = identity?.uuid ?? randomUUID();
          await session.sink.write({
            uuid,
            parentUuid: null,
            sessionId: sessionKey.sessionId,
            timestamp: identity?.timestamp ?? new Date().toISOString(),
            type,
            model,
            cwd: root,
            version: 'approval-inline-test',
            daemonPromptId: promptId,
            message: { role: type === 'assistant' ? 'model' : 'user', parts },
          });
          return uuid;
        },
        (_type, parts) => Buffer.byteLength(JSON.stringify(parts)) <= limit,
        undefined,
        undefined,
        { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
      );
      const call = {
        name: 'write_file',
        callId: 'original-call',
        args: { file_path: 'original.txt', content: 'x'.repeat(padding) },
        isClientInitiated: false,
        prompt_id: promptId,
      };
      // 【補足】ターンを開始する（承認待ちで止まるので await しない）。.catch((cause) => cause) で
      // 例外も値として受け取り、後で「Error でないこと」を確認できるようにする。
      running = turn
        .execute(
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
          'fixture-model',
          controller.signal,
        )
        .catch((cause) => cause);
      // 【補足】セッションの実行許可（harnessRunAuthorization）をポーリングし、継続フェーズが
      // 'await_action'（ユーザーの承認待ち）になり、承認リクエストが 'requested' 状態になるまで待つ。
      let requestId = '';
      await vi.waitFor(
        async () => {
          const authorization =
            await session.authority.harnessRunAuthorization();
          expect(authorization.status).toBe('runnable');
          if (authorization.status !== 'runnable')
            throw new Error('not runnable');
          expect(authorization.checkpoint.continuation.phase).toBe(
            'await_action',
          );
          requestId = authorization.checkpoint.approval!.requestId;
          expect(session.authority.action(requestId)?.state).toBe('requested');
        },
        { timeout: WAIT_TIMEOUT_MS },
      );
      // 【補足】承認待ちの時点での検証:
      //   - 承認オプションはバージョン 3 形式。63,500 バイトの場合は継続計画への参照を持たない。
      //   - モデル応答メッセージ・ツール入力のリソースはどちらも上限以下で保存されている。
      //   - 承認前なのでワークスペース側の prepare/execute はまだ呼ばれていない。
      // `!`（非 null アサーション）は「ここでは undefined にならない」とコンパイラに伝える TypeScript の構文。
      const action = session.authority.action(requestId)!;
      const options = JSON.parse(
        (await session.resources.read(action.optionsRef!)).toString(),
      );
      expect(options.v).toBe(3);
      if (padding === 63_500)
        expect(options).not.toHaveProperty('continuationRef');
      expect(
        published.find((item) => item.kind === 'managed-message')!.bytes,
      ).toBeLessThanOrEqual(limit);
      expect(
        published.find((item) => item.kind === 'managed-tool-input')!.bytes,
      ).toBeLessThanOrEqual(limit);
      expect(prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      // 【補足】HTTP の承認 API と同じ処理で許可/拒否を送り、ターンの完了を待つ。
      await expect(
        resolveHostedAction(session, waiters, requestId, {
          optionId: decision,
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        }),
      ).resolves.toMatchObject({ status: 200 });
      // 【補足】完了後の検証: 許可ならツールが 1 回実行され、元の引数がそのまま渡り成功応答が返る。
      // 拒否なら実行されず 'owner denied' を含む応答になる。
      const result = await running;
      expect(result).not.toBeInstanceOf(Error);
      expect(prepare).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
      expect(execute).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
      if (decision === 'allow') {
        expect(JSON.parse(execute.mock.calls[0][1]).input).toEqual(call.args);
        expect(result).toMatchObject([
          {
            functionResponse: {
              id: call.callId,
              response: { executionStatus: 'success' },
            },
          },
        ]);
      } else {
        expect(JSON.stringify(result)).toContain('owner denied');
      }
      // 【補足】継続計画は 62,000 バイトのときだけ 2 回公開される（63,500 では上限超過になるので作らない）。
      // また、公開されたリソースはすべて上限以下であることを確認する。
      const plans = published.filter(
        (item) => item.kind === 'hosted-approval-continuation',
      );
      expect(plans).toHaveLength(padding === 62_000 ? 2 : 0);
      expect(published.every((item) => item.bytes <= limit)).toBe(true);
      // 【補足】ターンを締めくくった後の継続フェーズ: 許可ならツール結果まで確定した 'turn_settled'、
      // 拒否なら 'model_output_committed'（モデル出力の確定まで）で止まる。
      await turn.consumeResults();
      await turn.finish();
      expect(await session.authority.harnessRunAuthorization()).toMatchObject({
        status: 'runnable',
        checkpoint: {
          continuation: {
            phase:
              decision === 'allow' ? 'turn_settled' : 'model_output_committed',
          },
        },
      });
    } finally {
      // 【補足】成功・失敗にかかわらず、ターン中断 → 完了待ち → モック復元 → セッションを閉じる → 一時ディレクトリ削除。
      controller.abort();
      await running;
      vi.restoreAllMocks();
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  TEST_TIMEOUT_MS,
);
