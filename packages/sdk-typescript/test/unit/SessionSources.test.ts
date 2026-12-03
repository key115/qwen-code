import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import {
  asKnownDaemonEvent,
  reduceDaemonSessionEvent,
  createDaemonSessionViewState,
} from '../../src/daemon/events.js';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '../../src/daemon/ui/index.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: セッションの「ソース（sources）」機能 —— セッションに紐づけた参照資料
// （URL など。例: 要件定義ページ）の一覧・追加/更新・削除 —— を SDK 側から検証するユニットテスト。
// - 1 本目: DaemonClient の listSessionSources / upsertSessionSource / removeSessionSource が
//   ACP トランスポート使用時でも JSON-RPC ではなく素の REST（transport.restFetch）で送られること。
// - 2 本目: デーモンから届く `source_changed` イベントが「再取得してね」という無効化（invalidation）通知として
//   扱われ、会話画面に吹き出し（transcript block）を作らないこと。
// 関連: packages/sdk-typescript/src/daemon/DaemonClient.ts, src/daemon/events.ts, src/daemon/ui/index.ts

describe('session sources', () => {
  // 【補足】ACP（JSON-RPC）トランスポートを使っていても、sources 系 API は REST 専用エンドポイントなので
  // transport.fetch（JSON-RPC 変換経路）ではなく transport.restFetch（素の HTTP fetch）を使うべき。
  // また第 3 引数のクライアント ID が `x-qwen-client-id` ヘッダーとして毎回付くこと（どのクライアントの
  // 操作かをデーモンが識別するため）、セッション ID・ソース ID の `/` が URL エンコード（%2F）されることも確認する。
  // これが崩れると、ACP 接続時に sources API が存在しない JSON-RPC メソッドへ送られて失敗する。
  it('uses owner-routed REST and bound client identity with an ACP transport', async () => {
    // 【補足】restFetch に渡された URL と RequestInit を記録するだけのモック。常に成功レスポンスを返す。
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const restFetch = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({ revision: 1, sources: [], removed: true }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    );
    // 【補足】ACP-over-HTTP トランスポートを模したオブジェクト。fetch は呼ばれないこと（not.toHaveBeenCalled）を
    // 後で確認するためにモック関数 vi.fn() にしてある。
    const transport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: false,
      connected: true,
      restFetch,
      fetch: vi.fn(),
      subscribeEvents: vi.fn(),
      dispose: vi.fn(),
    };
    const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
    const input = {
      title: 'Requirements',
      locator: { type: 'url' as const, url: 'https://example.com/#section' },
    };
    await client.listSessionSources('session/1', 'client-1');
    await client.upsertSessionSource('session/1', input, 'client-1');
    await client.removeSessionSource('session/1', 'source/1', 'client-1');
    expect(transport.fetch).not.toHaveBeenCalled();
    expect(calls.map((call) => call.url)).toEqual([
      'http://daemon/session/session%2F1/sources',
      'http://daemon/session/session%2F1/sources',
      'http://daemon/session/session%2F1/sources/source%2F1',
    ]);
    expect(
      calls.map((call) =>
        new Headers(call.init?.headers).get('x-qwen-client-id'),
      ),
    ).toEqual(['client-1', 'client-1', 'client-1']);
    expect(calls[1]?.init?.body).toBe(JSON.stringify(input));
    expect(calls[2]?.init?.method).toBe('DELETE');
  });

  // 【補足】`source_changed` イベントの扱いを確認する:
  // 1. asKnownDaemonEvent が既知のイベント型として認識する。
  // 2. normalizeDaemonEvent が UI 用の `session.source.changed` に正規化する。
  // 3. transcript（会話表示）の reducer に通しても blocks は空のまま（吹き出しを作らない）で、
  //    lastEventId だけ進む（再接続時の再送位置を正しく保つため）。
  // 4. セッションビュー reducer で「既知だが未処理」のカウントが増えない。
  // 5. sessionId 欠落や revision が不正（文字列・負数・小数）なデータは捨てられる（空配列）。
  it('recognizes invalidation and never creates conversation bubbles', () => {
    const event = {
      type: 'source_changed',
      id: 7,
      data: { sessionId: 'session-a', revision: 2 },
    };
    expect(asKnownDaemonEvent(event)?.type).toBe('source_changed');
    const normalized = normalizeDaemonEvent(event);
    expect(normalized).toMatchObject([
      { type: 'session.source.changed', sessionId: 'session-a', revision: 2 },
    ]);
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState(),
      normalized,
    );
    expect(state.blocks).toEqual([]);
    expect(state.lastEventId).toBe(7);
    expect(
      reduceDaemonSessionEvent(createDaemonSessionViewState(), event)
        .unrecognizedKnownEventCount,
    ).toBe(0);
    expect(normalizeDaemonEvent({ ...event, data: { revision: 2 } })).toEqual(
      [],
    );
    for (const revision of ['invalid', -1, 1.5]) {
      expect(
        normalizeDaemonEvent({
          ...event,
          data: { sessionId: 'session-a', revision },
        }),
      ).toEqual([]);
    }
  });
});
