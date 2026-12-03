/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-side-query.ts の registerHostedSideQueryRoutes() が登録する
// サイドクエリ（side query: 本線の会話とは別にモデルへ 1 回だけ問い合わせる処理、例: /btw）用
// HTTP ルートのテスト。管理サーバー側の Store（/input, /model-config, /running, /heartbeat,
// /result などの HTTP API）は fetchFn のモックで、モデル呼び出しは generate のモックで置き換え、
// 実ネットワークや実 LLM なしに次を検証する:
// - 途中経過の保存・重複投入の排除・キャンセル・同時実行数の上限（4 枠）
// - 締め切り（deadline）やハートビート失敗時の中断判断
// - claim（実行権トークン）やハーネスプロトコルヘッダーによるアクセス保護
import express from 'express';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { ContentGeneratorConfig } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { GenerateContentParameters } from '@google/genai';
import {
  createHostedHarnessContract,
  installHostedHarnessContractMiddleware,
} from './hosted-harness-contract.js';
import { registerHostedSideQueryRoutes } from './hosted-side-query.js';

// 【補足】BOOT はハーネスの起動 ID（リクエストヘッダー X-Qwen-Harness-Boot-Id と照合される）、
// DIGEST はモデル設定のダイジェスト。cleanups には各テストの settle() を積み、afterEach で
// 保留中のモデル呼び出しを必ず解放して、テスト終了後もバックグラウンド処理が残らないようにする。
const BOOT = '11111111-1111-4111-8111-111111111111';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// 【補足】テスト用の Express アプリとモック一式を作るヘルパー。options で Store 側の挙動を変える:
// - running: /running（実行権の CAS 確定）の結果を返す関数。false ならキャンセルが先に勝った扱い
// - deadline: サイドクエリの締め切り時刻（ミリ秒エポック）
// - failHeartbeats: 最初の N 回のハートビートを 503（一時障害）にする
// - heartbeatStatus: 全ハートビートを指定ステータスで返す（409 なら「もう所有者ではない」終端判定）
// 戻り値の calls は呼ばれた Store API 名の履歴、updates は /result に送られた更新内容、
// operations() は実行中のバックグラウンド処理数（beginOperation で +1、終了で -1）。
function fixture(
  options: {
    running?: () => Promise<boolean>;
    deadline?: number;
    failHeartbeats?: number;
    heartbeatStatus?: number;
  } = {},
) {
  const app = express();
  app.use(express.json());
  const contract = createHostedHarnessContract(DIGEST, BOOT, [], 'instance');
  installHostedHarnessContractMiddleware(app, contract);
  let operations = 0;
  const calls: string[] = [];
  const updates: Array<Record<string, unknown>> = [];
  const providerGates: Array<() => void> = [];
  const claim = {
    instanceId: 'instance',
    bootId: BOOT,
    generation: 1,
    token: 'private-claim-token',
  };
  const deadlineAt = options.deadline ?? Date.now() + 300_000;
  let heartbeatCount = 0;
  const body = (queryId = 'query') => ({
    queryId,
    sessionId: 'session',
    claim,
    modelConfigDigest: DIGEST,
    deadlineAt,
    store: {
      baseUrl: `http://127.0.0.1:8080/internal/managed-session-store/v1/sessions/session/side-queries/${queryId}`,
      token: 'harness-token',
      tenantId: 'tenant',
    },
  });
  // 【補足】Store API のモック。URL の最後のパス要素（input / model-config / running /
  // heartbeat / result など）で分岐して応答を返す。毎回、本文の claim とテナントヘッダーが
  // 正しく付いていることも検査している（付け忘れがあるとここで expect が失敗する）。
  const fetchFn = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname.split('/').at(-1)!;
    calls.push(path);
    const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(parsed['claim']).toEqual(claim);
    expect(new Headers(init?.headers).get('X-Qwen-Tenant-Id')).toBe('tenant');
    let result: unknown = {};
    if (path === 'input')
      result = {
        queryId: String(url).split('/').at(-2),
        tenantId: 'tenant',
        sessionId: 'session',
        workspaceId: 'workspace',
        kind: 'btw',
        question: 'side question',
        privateHistory: [],
        processingVersion: 'side-query/1',
        modelConfigDigest: DIGEST,
        deadlineAt,
        source: {
          journalRevision: 0,
          committedSequence: 0,
          lastCommitDigest: null,
          completedTurnSequence: 0,
        },
      };
    if (path === 'model-config')
      result = {
        digest: DIGEST,
        config: {
          protocol: AuthType.USE_OPENAI,
          model: 'qwen-plus',
          base_url: 'https://model.example/v1',
          api_key: 'literal-key',
          generation_config: { max_tokens: 1000 },
        },
      };
    if (path === 'running')
      result = { started: options.running ? await options.running() : true };
    if (path === 'heartbeat') {
      heartbeatCount += 1;
      const status =
        options.heartbeatStatus ??
        (heartbeatCount <= (options.failHeartbeats ?? 0) ? 503 : 200);
      if (status !== 200) {
        return new Response(
          JSON.stringify({ code: 'side_query_unavailable' }),
          {
            status,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      }
      result = { active: true };
    }
    if (path === 'result')
      updates.push(parsed['update'] as Record<string, unknown>);
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  // 【補足】モデル呼び出しのモック。まず途中経過 'partial answer' を通知し、その後は
  // providerGates に積んだ resolve が呼ばれる（= settle()）まで完了しない。
  // AbortSignal を見ないので「中断要求を無視するプロバイダー」の振る舞いを再現できる。
  const generate = vi.fn(
    async (
      _model: ContentGeneratorConfig,
      _request: GenerateContentParameters,
      _signal: AbortSignal,
      onProgress?: (text: string) => void,
    ) => {
      onProgress?.('partial answer');
      await new Promise<void>((resolve) => providerGates.push(resolve));
      return { outcome: 'success', text: 'answer' };
    },
  );
  registerHostedSideQueryRoutes(
    app,
    contract,
    {
      accepting: () => true,
      beginOperation: () => {
        operations++;
        return () => {
          operations--;
        };
      },
    },
    { fetchFn, generate },
  );
  // 【補足】post は正しいハーネスプロトコルヘッダー付きで POST するヘルパー。
  // settle は保留中のモデル呼び出しをすべて完了させ、実行中処理数が 0 に戻るまで待つ。
  const post = (path: string, payload: Record<string, unknown>) =>
    supertest(app)
      .post(path)
      .set('X-Qwen-Harness-Protocol-Version', '1')
      .set('X-Qwen-Harness-Boot-Id', BOOT)
      .send(payload);
  const settle = async () => {
    for (const resolve of providerGates.splice(0)) resolve();
    await vi.waitFor(() => expect(operations).toBe(0));
  };
  cleanups.push(settle);
  return {
    app,
    body,
    claim,
    post,
    generate,
    calls,
    updates,
    settle,
    operations: () => operations,
  };
}

describe('instance-scoped Hosted side queries', () => {
  // 【補足】モデル呼び出しが終わる前に途中経過（running + 'partial answer'）が /result に保存されること。
  // また本線の会話ジャーナル（transactions）は読まない独立した呼び出しであることも確認する。
  it('persists partial snapshots while an independent model call is still running', async () => {
    const f = fixture();
    await f.post('/side-queries', f.body());
    await vi.waitFor(
      () =>
        expect(f.updates).toContainEqual(
          expect.objectContaining({
            status: 'running',
            text: 'partial answer',
          }),
        ),
      { timeout: 2500 },
    );
    expect(f.operations()).toBe(1);
    expect(f.calls).not.toContain('transactions');
    await f.settle();
    expect(f.updates.at(-1)).toMatchObject({
      status: 'completed',
      outcome: 'success',
    });
  });
  // 【補足】同じ queryId の再投入は 202 を返すがモデルは 1 回しか呼ばない（重複排除）。
  // 202 応答後もバックグラウンド処理として数え続ける（サーバー停止時に処理中を待てるようにするため）。
  // Store API の呼び出し順（input → model-config → stage → input-ready → running）も固定で検証する。
  it('deduplicates submit and holds background operation accounting beyond 202', async () => {
    const f = fixture();
    expect((await f.post('/side-queries', f.body())).status).toBe(202);
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    expect((await f.post('/side-queries', f.body())).status).toBe(202);
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.operations()).toBe(1);
    expect(f.calls).toEqual([
      'input',
      'model-config',
      'stage',
      'input-ready',
      'running',
    ]);
    expect(
      (await f.post('/side-queries/query/status', { claim: f.claim })).body,
    ).toEqual({ queryId: 'query', state: 'running', active: true });
    await f.settle();
    expect(f.updates).toEqual([
      expect.objectContaining({
        status: 'completed',
        outcome: 'success',
        text: 'answer',
      }),
    ]);
  });

  // 【補足】/running の確定（CAS = compare-and-swap による状態遷移）の応答を保留している間に
  // キャンセルし、/running が false（キャンセルが先に確定）を返すと、モデルは一度も呼ばれないこと。
  it('does not call a provider when cancellation wins the running CAS', async () => {
    let release!: (value: boolean) => void;
    const f = fixture({
      running: () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    });
    await f.post('/side-queries', f.body());
    await vi.waitFor(() => expect(f.calls).toContain('running'));
    expect(
      (await f.post('/side-queries/query/cancel', { claim: f.claim })).status,
    ).toBe(202);
    release(false);
    await f.settle();
    expect(f.generate).not.toHaveBeenCalled();
  });

  // 【補足】同時実行は 4 枠まで。キャンセルして AbortSignal を発火させても、プロバイダーが
  // 中断を無視して実際には動き続けている間は枠を解放しない（5 件目は 503）。
  // 枠を早く解放すると、実際の同時 LLM 呼び出し数が上限を超えてしまうため。
  it('keeps cancelled abort-ignoring calls in the four-slot limit until they settle', async () => {
    const f = fixture();
    for (let i = 0; i < 4; i++)
      expect((await f.post('/side-queries', f.body(`q${i}`))).status).toBe(202);
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(4));
    const cancelled = await f.post('/side-queries/q0/cancel', {
      claim: f.claim,
    });
    expect(cancelled.body.active).toBe(true);
    expect(f.generate.mock.calls[0]?.[2].aborted).toBe(true);
    expect((await f.post('/side-queries', f.body('q4'))).status).toBe(503);
    expect(f.operations()).toBe(4);
    await f.settle();
    expect(
      f.updates.some((update) => update['outcome'] === 'interrupted'),
    ).toBe(true);
  });

  // 【補足】締め切りを 150ms 後に設定。締め切り超過で deadline_exceeded と途中テキストを記録し、
  // その後プロバイダーが遅れて成功を返しても success で上書きしないこと（結果の確定は一度きり）。
  it('retains accounting and partial text when a provider ignores its deadline abort', async () => {
    const f = fixture({ deadline: Date.now() + 150 });
    await f.post('/side-queries', f.body());
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(f.updates).toContainEqual(
        expect.objectContaining({
          outcome: 'deadline_exceeded',
          text: 'partial answer',
        }),
      ),
    );
    expect(f.operations()).toBe(1);
    expect(
      (await f.post('/side-queries/query/status', { claim: f.claim })).body
        .active,
    ).toBe(true);
    await f.settle();
    expect(f.updates.some((update) => update['outcome'] === 'success')).toBe(
      false,
    );
  });

  // 【補足】ハートビートが 1 回だけ 503 になっても一時的な障害として許容し、生成を中断せず
  // 完了（usage 情報付き）まで進むこと。
  it('settles completed when a single heartbeat fails mid-generation', async () => {
    const f = fixture({ failHeartbeats: 1 });
    await f.post('/side-queries', f.body());
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    await vi.waitFor(
      () =>
        expect(
          f.calls.filter((call) => call === 'heartbeat').length,
        ).toBeGreaterThanOrEqual(2),
      { timeout: 3500 },
    );
    await f.settle();
    expect(f.generate.mock.calls[0]?.[2].aborted).toBe(false);
    expect(f.updates.at(-1)).toMatchObject({
      status: 'completed',
      outcome: 'success',
      text: 'answer',
      usage: expect.objectContaining({ model: 'qwen-plus', purpose: 'btw' }),
    });
  });

  // 【補足】ハートビートが失敗し続ける（実装では 3 回連続）と生成を中断（abort）する。ただし中断を無視して
  // 回答が完成した場合は、その完成済みの回答を捨てずに completed として保存する。
  it('aborts generation after sustained heartbeat failures but keeps a completed answer', async () => {
    const f = fixture({ failHeartbeats: Number.MAX_SAFE_INTEGER });
    await f.post('/side-queries', f.body());
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    await vi.waitFor(
      () => expect(f.generate.mock.calls[0]?.[2].aborted).toBe(true),
      { timeout: 4500 },
    );
    await f.settle();
    expect(f.updates.at(-1)).toMatchObject({
      status: 'completed',
      outcome: 'success',
      text: 'answer',
    });
  });

  // 【補足】ハートビートが 409（終端判定: このインスタンスはもう所有者ではない）なら、
  // 再試行せず即座に中断し interrupted として確定すること。
  it('interrupts on a terminal heartbeat verdict', async () => {
    const f = fixture({ heartbeatStatus: 409 });
    await f.post('/side-queries', f.body());
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    await vi.waitFor(
      () => expect(f.generate.mock.calls[0]?.[2].aborted).toBe(true),
      { timeout: 2500 },
    );
    await f.settle();
    expect(f.updates.at(-1)).toMatchObject({
      status: 'interrupted',
      outcome: 'interrupted',
    });
  });

  // 【補足】status/cancel は claim の全項目（トークン・世代 generation など）が一致しないと 404。
  // 誤ったトークンでのキャンセルは生成を止めない（他者による不正な中断を防ぐ）。
  it('fences status/cancel with the complete query claim', async () => {
    const f = fixture();
    await f.post('/side-queries', f.body());
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    expect(
      (
        await f.post('/side-queries/query/cancel', {
          claim: { ...f.claim, token: 'wrong-token' },
        })
      ).status,
    ).toBe(404);
    expect(f.generate.mock.calls[0]?.[2].aborted).toBe(false);
    expect(
      (
        await f.post('/side-queries/query/status', {
          claim: { ...f.claim, generation: 2 },
        })
      ).status,
    ).toBe(404);
  });

  // 【補足】ハーネスプロトコル/起動 ID ヘッダーなしの要求は、ミドルウェアにより 426
  // （Upgrade Required）で拒否されること。
  it('enforces boot/protocol protection for the independent route', async () => {
    const f = fixture();
    const response = await supertest(f.app).post('/side-queries');
    expect(response.status).toBe(426);
  });
});
