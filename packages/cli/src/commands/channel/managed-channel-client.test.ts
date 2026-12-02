/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  HttpManagedChannelControlPlane,
  ManagedChannelClientError,
} from './managed-channel-client.js';

// 【補足】このファイルの役割: managed-channel-client.ts の HttpManagedChannelControlPlane
// （マネージドエージェントサーバーの内部 API /internal/managed-channels/v1 を呼ぶ HTTP クライアント）の単体テスト。
// 実ネットワークは使わず、fetch を差し替えて「送ったリクエスト（URL・メソッド・ヘッダー・本文）」と
// 「サーバー応答の解釈（成功時の値、不正な形式・エラー時の例外）」を検証する。
// サーバー側の受け口は packages/managed-agent-server の ManagedChannelAdapterController.java。

// 【補足】テスト用クライアントを作るヘルパー。answers は順に返す応答（status と JSON 本文）のキューで、
// 使い切った後は 200 / {} を返す。calls には実際に呼ばれた URL と RequestInit を記録する。
// fetch は依存性注入（コンストラクターの fetch オプション）で差し替えるため、グローバルの fetch はモックしない。
function client(answers: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const answer = answers.shift() ?? { status: 200, body: {} };
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'content-type': 'application/json' },
      });
    },
  ) as unknown as typeof fetch;
  return {
    calls,
    plane: new HttpManagedChannelControlPlane({
      baseUrl: 'http://127.0.0.1:4181/',
      tenantId: 'tenant-1',
      channelId: 'mail 1',
      actorId: 'owner',
      workspaceId: 'ws-1',
      cwdRelative: '.',
      fetch: fetchImpl,
    }),
  };
}

describe('HttpManagedChannelControlPlane', () => {
  // 【補足】一連の正常系（register → submitInbound → claimDeliveries → receipt × 2）を順に呼び、
  // - チャネル ID がパス用に URL エンコードされること（'mail 1' → 'mail%201'）
  // - register は PUT で、本文に所有者・ワークスペース・cwd を含み、x-qwen-tenant-id ヘッダーでテナントを伝えること
  // - 各操作のエンドポイント（/inbound, /deliveries:claim, /deliveries/{id}:receipt）と、応答値の受け渡し
  // - receipt の本文に渡した値がそのまま（余分なキーなしで）送られること
  // を検証する。
  it('addresses the trusted adapter surface with the tenant header', async () => {
    const { plane, calls } = client([
      { status: 200, body: {} },
      {
        status: 200,
        body: { inputId: 'chin-1', sessionId: 's-1', replayed: true },
      },
      {
        status: 200,
        body: {
          deliveries: [
            {
              deliveryId: 'd-1',
              replyContext: { to: 'alice@example.com' },
              segments: [{ ordinal: 0, segmentId: 'd-1:0', text: 'hi' }],
            },
          ],
        },
      },
      { status: 200, body: { deliveryId: 'd-1', state: 'delivered' } },
      { status: 200, body: {} },
    ]);
    await plane.register({
      platform: 'email',
      accountId: 'agent@example.com',
      accountGeneration: 2,
      policy: {
        adapter: 'email',
        senderPolicy: 'allowlist',
        allowedSenders: ['alice@example.com'],
        dispatchMode: 'followup',
      },
    });
    expect(calls[0]).toMatchObject({
      url: 'http://127.0.0.1:4181/internal/managed-channels/v1/channels/mail%201',
      init: { method: 'PUT' },
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      platform: 'email',
      accountGeneration: 2,
      actorId: 'owner',
      workspaceId: 'ws-1',
      cwdRelative: '.',
    });
    expect(
      (calls[0]!.init.headers as Record<string, string>)['x-qwen-tenant-id'],
    ).toBe('tenant-1');
    const admitted = await plane.submitInbound({
      accountGeneration: 2,
      platformEventId: '1:2',
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: 'a',
        threadId: 't',
      },
      senderId: 'a',
      chatId: 'a',
      threadId: 't',
      subject: null,
      text: 'hello',
      attachments: [],
      replyContext: {
        to: 'a',
        threadId: 't',
        parent: '<p>',
        references: ['<p>'],
        subject: '',
      },
    });
    expect(admitted).toEqual({
      inputId: 'chin-1',
      sessionId: 's-1',
      replayed: true,
    });
    expect(calls[1]!.url).toMatch(/\/inbound$/);
    const claimed = await plane.claimDeliveries(16);
    expect(claimed).toEqual([
      {
        deliveryId: 'd-1',
        replyContext: { to: 'alice@example.com' },
        segments: [{ ordinal: 0, segmentId: 'd-1:0', text: 'hi' }],
      },
    ]);
    expect(calls[2]!.url).toMatch(/\/deliveries:claim$/);
    const settled = await plane.receipt('d-1', {
      outcome: 'accepted',
      ordinal: 0,
      providerMessageId: '<m@x>',
      acceptedAt: 5,
    });
    // The settled delivery view is the only gate for prune-on-delivered; the
    // producer must surface it, not discard it (R2-2). Returning {} reds this.
    // 配信完了後に状態を削除するかは、確定した配信情報だけで判断する。
    // 生成側はその情報を捨てずに返す必要があり、{} を返すとこのテストは失敗する（R2-2）。
    expect(settled).toMatchObject({ state: 'delivered' });
    expect(calls[3]!.url).toMatch(/\/deliveries\/d-1:receipt$/);
    expect(JSON.parse(calls[3]!.init.body as string)).toEqual({
      outcome: 'accepted',
      ordinal: 0,
      providerMessageId: '<m@x>',
      acceptedAt: 5,
    });
    await plane.receipt('d-1', { outcome: 'unknown' });
    expect(JSON.parse(calls[4]!.init.body as string)).toEqual({
      outcome: 'unknown',
    });
  });

  // 【補足】GitHub の PR 監視イベント（CI 失敗など）を注入するとき、モデルに渡すテキストには
  // リポジトリ・PR 番号・遷移種別・head SHA を含めるが、生の証拠文字列（evidence）はそのまま含めないことを検証する。
  // 外部由来の文字列をプロンプトに直接入れない（プロンプトインジェクション対策）設計の確認【推測】。
  it('injectPrEvent composes the model-facing prompt, not the raw evidence', async () => {
    const headSha = 'a'.repeat(40);
    const evidence = `CI failed on head ${headSha}. Failed checks: build.`;
    const { plane, calls } = client([{ status: 200, body: {} }]);
    await plane.injectPrEvent({
      owner: 'Owner',
      repo: 'Repo',
      prNumber: 7,
      transition: 'ci_failure',
      headSha,
      evidence,
      episode: 1,
    });
    expect(calls[0]!.url).toMatch(/\/pr-watch:inject$/);
    const body = JSON.parse(calls[0]!.init.body as string) as {
      text: string;
    };
    expect(body.text).toContain('Owner/Repo#7');
    expect(body.text).toContain('ci_failure');
    expect(body.text).toContain(headSha);
    expect(body.text).not.toContain(evidence);
  });

  // 【補足】pr-watch:list の正しい応答を、監視対象（PR とセッションのひも付け）の配列としてそのまま返すことを検証する。
  it('returns the listed pr-watch bindings', async () => {
    const { plane } = client([
      {
        status: 200,
        body: {
          bindings: [
            {
              owner: 'Owner',
              repo: 'Repo',
              prNumber: 7,
              sessionId: 'session-1',
              events: ['ci_failure', 'head_change'],
            },
          ],
        },
      },
    ]);
    await expect(plane.listPrWatchBindings()).resolves.toEqual([
      {
        owner: 'Owner',
        repo: 'Repo',
        prNumber: 7,
        sessionId: 'session-1',
        events: ['ci_failure', 'head_change'],
      },
    ]);
  });

  // 【補足】bindings が null・文字列・不正な要素（prNumber が 0、events が配列でない）を含む場合や、
  // bindings 自体がない場合に、空配列として扱わず例外にすることを検証する。
  // expect に [本文, 例外か] の組を渡しているのは、失敗時にどの入力で失敗したかをメッセージに出すため。
  it('refuses a malformed pr-watch:list answer instead of reading it as empty', async () => {
    // The adapter prunes every watch the answer omits, so coercing a bad body
    // to `[]` would wipe each persisted baseline, fired ring and pending
    // queue. Every shape below must throw out of the client.
    // アダプターは回答に含まれない監視対象をすべて削除する。
    // 壊れた本文を [] と解釈すると、保存済みの基準状態、発火履歴のリング、保留キューを消してしまう。
    // 以下の不正な形式ではすべてクライアントから例外が出る必要がある。
    for (const body of [
      { bindings: null },
      { bindings: 'Owner/Repo#7' },
      {
        bindings: [
          { owner: 'Owner', repo: 'Repo', prNumber: 7, events: ['ci_failure'] },
          { owner: 'Owner', repo: 'Repo', prNumber: 0, events: [] },
        ],
      },
      {
        bindings: [
          { owner: 'Owner', repo: 'Repo', prNumber: 7, events: 'ci_failure' },
        ],
      },
    ]) {
      const { plane } = client([{ status: 200, body }]);
      const refusal = await plane.listPrWatchBindings().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect([JSON.stringify(body), refusal instanceof Error]).toEqual([
        JSON.stringify(body),
        true,
      ]);
    }
    const { plane } = client([{ status: 200, body: {} }]);
    await expect(plane.listPrWatchBindings()).rejects.toThrow(
      'without a bindings array',
    );
  });

  // 【補足】2xx 以外の応答（ここでは 409）では、HTTP ステータスとサーバーのエラーコード
  // （channel_generation_stale = 古い世代の登録からの要求）を持つ ManagedChannelClientError を投げることを検証する。
  // `.then(成功時, 失敗時)` で例外値を取り出し、型とプロパティを個別に検査している。
  it('surfaces the server error code on a refusal', async () => {
    const { plane } = client([
      {
        status: 409,
        body: { error: { code: 'channel_generation_stale', message: 'stale' } },
      },
    ]);
    const refusal = await plane.disconnect().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(ManagedChannelClientError);
    expect(refusal).toMatchObject({
      status: 409,
      code: 'channel_generation_stale',
    });
  });

  // 【補足】destinationKey（保留中の配信台帳などを識別するキー）が、テナント・チャネルだけでなく
  // 所有者・ワークスペース・cwd を含む登録全体から作られることを検証する。
  it('destinationKey binds the full registration identity, not just tenant/channel', () => {
    const base = {
      baseUrl: 'http://127.0.0.1:4181/',
      tenantId: 'tenant-1',
      channelId: 'chan-1',
      actorId: 'owner',
      workspaceId: 'ws-1',
      cwdRelative: '.',
    };
    const key = (over: Record<string, string>) =>
      new HttpManagedChannelControlPlane({ ...base, ...over }).destinationKey;
    const original = key({});
    // Stable for the same registration (trailing slash normalized).
    // 同じ登録ならキーも同じ。
    // URL 末尾のスラッシュは正規化する。
    expect(key({ baseUrl: 'http://127.0.0.1:4181' })).toBe(original);
    // Every ownership field changes the key, so a pending ledger follows its
    // registered owner/workspace/cwd rather than replaying into a new
    // registration of the same tenant/channel.
    // 所有を表す各フィールドがキーに反映される。
    // 保留中の台帳は登録した所有者、ワークスペース、cwd にひも付き、同じテナント・チャネルの新しい登録へ誤って再送しない。
    expect(key({ actorId: 'other' })).not.toBe(original);
    expect(key({ workspaceId: 'ws-2' })).not.toBe(original);
    expect(key({ cwdRelative: 'sub' })).not.toBe(original);
    expect(key({ tenantId: 'tenant-2' })).not.toBe(original);
    expect(key({ channelId: 'chan-2' })).not.toBe(original);
  });
});
