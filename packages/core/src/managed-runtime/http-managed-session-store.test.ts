/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: http-managed-session-store.ts（Managed Session のジャーナルと
// リソースをリモート HTTP ストアに保存するクライアント）の大規模な単体テスト。
// - 本物の Java ストアの代わりに、ファイル末尾の FakeManagedSessionStore（メモリ上の偽サーバー）を
//   fetchFn として注入し、createHttpManagedSessionStores() の挙動を HTTP レベルで検証する。
// - 主な検証テーマ: ライター・リース（writer lease）の取得/更新/封印（seal）、アクティベーション
//   ・リース更新と再取得（reacquire）の競合、リトライ（一時的 5xx・テナントガード競合・応答喪失）と
//   共有タイムアウト予算、コミットとリソース閉包（closure）、OSS 外部化、ジャーナル読み取り時の
//   改ざん/不整合検出（fail closed）、コールドリストア（cold restore）、メモリ/自動化/承認ポリシー等の
//   付随ルート。
// - 多くのテストで vi.useFakeTimers() により時刻とタイマーを手動で進め、レース条件を再現している。
// - ファイル末尾には collectNestedResourceRefs() 単体の describe もある。
// 関連: managed-session-assembly.ts（openManagedSession）、managed-session-storage.ts、
// managed-session-records.ts、managed-session-store-contract.test.ts（共通契約テスト）。
import { createHash, randomUUID } from 'node:crypto';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openManagedSession } from './managed-session-assembly.js';
import { ManagedHookActivationController } from './managed-hook-activation.js';
import { enableManagedSessionDiagnostics } from './managed-session-diagnostics.js';
import { enableManagedExecutionDiagnostics } from './managed-execution-diagnostics.js';
import {
  ManagedSessionMessageProjection,
  projectManagedSessionRecords,
} from './managed-session-message-projection.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
  collectNestedResourceRefs,
  createHttpManagedSessionStores,
  readOnlyManagedSessionSnapshot,
  type HttpManagedSessionStores,
} from './http-managed-session-store.js';
import type { McpConfiguration } from './managed-mcp-record.js';
import type { HookExecution, HookRegistration } from './managed-hook-record.js';
import {
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionAppendUnsettledError,
  managedSessionEventRefs,
  managedSessionEventsDigest,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
} from './managed-session-records.js';
import {
  ManagedSessionCommitRejectedError,
  scanManagedSessionJournal,
  type ManagedSessionActivationLease,
} from './managed-session-storage.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
} from './managed-session-records.js';
import {
  createInitialHarnessCheckpoint,
  encodeHarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import { MANAGED_TOOL_RESULT_KINDS } from './managed-tool-result.js';

// monitor_run is enabled by H3; the Stage H case below runs ahead of it.
// monitor_run ドメインは H3 で有効化される予定だが、下の Stage H のケースはそれより先に動かす。
// 【補足】そのため assertManagedSessionDomainEnabled をモックし、monitor_run だけ有効判定を
// スキップする（他のドメインは本物の判定に委譲）。vi.mock はファイル先頭に巻き上げ（hoist）られ、
// import より前に適用される。importOriginal で本物のモジュールを取得し一部だけ差し替える部分モック。
vi.mock('./managed-session-records.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-session-records.js')>();
  return {
    ...actual,
    assertManagedSessionDomainEnabled: (
      domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
    ) => {
      if (domain !== 'monitor_run') {
        actual.assertManagedSessionDomainEnabled(domain);
      }
    },
  };
});

// The Stage H golden case needs the IDs a writer draws to repeat.
// Stage H のゴールデン（期待出力固定）ケースでは、ライターが生成する ID が毎回同じである必要がある。
// 【補足】ids.fixed を true にしている間だけ randomUUID() を連番の決定的 UUID に置き換える。
// vi.hoisted() は vi.mock のファクトリーより前に評価される値を作るための仕組みで、
// 巻き上げられた vi.mock から参照できるようにするために必要。
const ids = vi.hoisted(() => ({ fixed: false, next: 0 }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: () =>
      ids.fixed
        ? `00000000-0000-4000-8000-${String(++ids.next).padStart(12, '0')}`
        : actual.randomUUID(),
  };
});

// 【補足】全テスト共通のセッションキー（テナント/ワークスペース/セッション）と、ライタートークン。
// TOKEN_A / TOKEN_B は 32 文字の資格情報で、別ライター（別プロセス）を表現するのに使い分ける。
const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};
const TOKEN_A = 'a'.repeat(32);
const TOKEN_B = 'b'.repeat(32);

describe('HTTP Managed Session store', () => {
  // 【補足】テスト中に作る一時ディレクトリの一覧（afterEach で削除する想定）。
  const temporaryDirectories: string[] = [];

  // 【補足】個人メモリ（/memory:query）は、ライター取得前は拒否され、取得後はライター ID・世代・
  // ワークスペースで範囲付け（scope）されて送られることを検証。プロバイダー選択子などの余計な
  // フィールドを送らないことも、本文の完全一致（toEqual）で確認している。
  it('scopes personal memory operations to the acquired writer and never sends provider selectors', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/memory:query')
        ? jsonResponse({
            status: 'found',
            memoryId: 'entry',
            content: 'synthetic',
          })
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const query = {
        operation: 'get' as const,
        inputId: 'input',
        callId: 'call',
        memoryId: 'entry',
      };
      await expect(stores.memory(query)).rejects.toThrow();
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.memory(query)).resolves.toMatchObject({
        status: 'found',
      });
      const requests = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/memory:query'),
      );
      expect(requests).toHaveLength(1);
      const init = requests[0]![1];
      expect(JSON.parse(String(init?.body))).toEqual({
        ...query,
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
      });
      expect(
        new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
      ).toBe(TOKEN_A);
      expect(new Headers(init?.headers).get('X-Qwen-Tenant-Id')).toBe(
        SESSION_KEY.tenantId,
      );
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】メモリ書き込み（remember）の応答が失われた（fetch が TypeError）場合、
  // 二重書き込みを避けるため自動リトライせず、1 回だけ送って TransportError を返すことを検証。
  it('does not automatically retry a personal memory write after a lost reply', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/memory:query'))
        throw new TypeError('lost memory reply');
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(
        stores.memory({
          operation: 'remember',
          inputId: 'input',
          callId: 'call',
          content: 'synthetic',
        }),
      ).rejects.toBeInstanceOf(ManagedSessionStoreTransportError);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/memory:query'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    ['synthetic-private-invalid-json', 'invalid JSON'],
    ['x'.repeat(65537), 'byte limit'],
    // 【補足】不正 JSON と 64KiB 超過の応答それぞれで、エラーに理由は含めるが応答本文そのものは
    // 含めない（秘匿情報を漏らさない＝redact）ことを検証。it.each は Java の @ParameterizedTest に相当。
  ])(
    'bounds and redacts invalid personal memory responses',
    async (body, reason) => {
      const server = new FakeManagedSessionStore();
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) =>
          requestUrl(input).endsWith('/memory:query')
            ? new Response(body, { headers: { 'Cache-Control': 'no-store' } })
            : server.fetch(input, init),
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const failure = await stores
          .memory({ operation: 'binding' })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).not.toContain(body);
        expect(String(failure)).toContain(reason);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // 【補足】/loop（固定間隔の自動化）の create / list / retire ルートのテスト群。
  // automation はサーバーの応答形（snake_case）、parsedAutomation はクライアントが変換した後の形。
  describe('fixed-interval loop automation routes', () => {
    const automation = {
      id: 'asch_abc',
      object: 'automation',
      session_id: SESSION_KEY.sessionId,
      definition_revision: 1,
      digest: `sha256:${'b'.repeat(64)}`,
      goal: 'watch the build',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      session_mode: 'persistent',
      overlap: 'skip',
      catch_up: 'none',
      catch_up_limit: null,
      enabled: true,
      state: 'active',
      created_at: 1,
      updated_at: 1,
      gate: null,
      gate_status: null,
    };
    const parsedAutomation = {
      id: 'asch_abc',
      sessionId: SESSION_KEY.sessionId,
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'watch the build',
      state: 'active',
      enabled: true,
    };
    const openStores = (fetchFn: typeof fetch) =>
      createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });

    // 【補足】作成リクエストがライター束縛（writerId・世代）付きの本文と、呼び出し側が渡した
    // 冪等性キー（Idempotency-Key）ヘッダーで送られることを検証。
    it('creates a definition with the writer binding and the derived Idempotency-Key', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/automations:create')
          ? jsonResponse({ body: automation, replayed: false })
          : server.fetch(input, init),
      );
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const definition = {
          cron: '*/5 * * * *',
          prompt: 'check the build',
          session_mode: 'persistent' as const,
        };
        const result = await stores.automationsCreate(
          definition,
          'loop:call-1:create',
        );
        expect(result).toEqual({
          automation: parsedAutomation,
          replayed: false,
        });
        const requests = fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/automations:create'),
        );
        expect(requests).toHaveLength(1);
        const init = requests[0]![1];
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          definition,
        });
        expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(
          'loop:call-1:create',
        );
      } finally {
        await stores.stopLocal();
      }
    });

    // 【補足】作成の応答が失われてもクライアント自身はリトライしない（1 回だけ送る）ことを検証。
    // 再実行は上位が同じ冪等性キーで行い、サーバー側で重複作成を防ぐ設計。
    it('does not retry a create whose reply was lost; the re-drive reuses the key', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (requestUrl(input).endsWith('/automations:create'))
          throw new TypeError('lost create reply');
        return server.fetch(input, init);
      });
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await expect(
          stores.automationsCreate(
            {
              cron: '*/5 * * * *',
              prompt: 'check the build',
              session_mode: 'persistent',
            },
            'loop:call-1:create',
          ),
        ).rejects.toBeInstanceOf(ManagedSessionStoreTransportError);
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/automations:create'),
          ),
        ).toHaveLength(1);
      } finally {
        await stores.stopLocal();
      }
    });

    // 【補足】一覧取得が cursor / limit を送り、has_more / next_cursor を camelCase に変換して返すことを検証。
    it('lists a page of the bound Session definitions with the cursor contract', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/automations:list')
          ? jsonResponse({
              object: 'list',
              data: [automation],
              has_more: true,
              next_cursor: 'cursor-2',
            })
          : server.fetch(input, init),
      );
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const page = await stores.automationsList('cursor-1', 100);
        expect(page).toEqual({
          data: [parsedAutomation],
          hasMore: true,
          nextCursor: 'cursor-2',
        });
        const requests = fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/automations:list'),
        );
        expect(requests).toHaveLength(1);
        expect(JSON.parse(String(requests[0]![1]?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          cursor: 'cursor-1',
          limit: 100,
        });
      } finally {
        await stores.stopLocal();
      }
    });

    // 【補足】退役（retire）も作成と同様にライター束縛と冪等性キーで送られ、replayed（再送扱い）が
    // 結果に反映されることを検証。
    it('retires a definition with the writer binding and the derived Idempotency-Key', async () => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/automations:retire')
          ? jsonResponse({
              body: { ...automation, state: 'retired' },
              replayed: true,
            })
          : server.fetch(input, init),
      );
      const stores = openStores(fetchFn);
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const result = await stores.automationsRetire(
          'asch_abc',
          'loop:call-2:retire',
        );
        expect(result).toEqual({
          automation: { ...parsedAutomation, state: 'retired' },
          replayed: true,
        });
        const requests = fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/automations:retire'),
        );
        expect(requests).toHaveLength(1);
        const init = requests[0]![1];
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          automationId: 'asch_abc',
        });
        expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(
          'loop:call-2:retire',
        );
      } finally {
        await stores.stopLocal();
      }
    });
  });

  // 【補足】モデル設定（API キーを含みうる秘匿情報）は、ライター取得前と不正なダイジェスト指定では
  // 送信前に拒否し、正しい sha256 ダイジェストを expectedDigest として束縛して問い合わせることを検証。
  // 第 2 引数 'legacy-close' で kind が付くことも確認している。
  it('reads a model configuration only with an acquired writer and a bound digest', async () => {
    const server = new FakeManagedSessionStore();
    const digest = `sha256:${'a'.repeat(64)}`;
    const response = { digest, config: { api_key: 'synthetic-key' } };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/model-config:query')
        ? jsonResponse(response)
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await expect(stores.modelConfig(digest)).rejects.toThrow();
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.modelConfig('invalid')).rejects.toThrow();
      await expect(stores.modelConfig(digest)).resolves.toEqual(response);
      const requests = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/model-config:query'),
      );
      expect(requests).toHaveLength(1);
      const init = requests[0]![1];
      expect(JSON.parse(String(init?.body))).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        expectedDigest: digest,
      });
      expect(
        new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
      ).toBe(TOKEN_A);
      await stores.modelConfig(digest, 'legacy-close');
      expect(
        JSON.parse(String(fetchFn.mock.calls.at(-1)?.[1]?.body)),
      ).toMatchObject({ kind: 'legacy-close', expectedDigest: digest });
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    [
      'synthetic-secret-invalid-json',
      'Model configuration response is invalid JSON.',
    ],
    ['x'.repeat(17000), 'Model configuration response exceeds its byte limit.'],
    // 【補足】モデル設定応答が不正 JSON / サイズ超過のとき、定型メッセージで失敗し、
    // 応答本文（秘密を含みうる）をエラー文字列に含めないことを検証。
  ])(
    'bounds and redacts an invalid private model response',
    async (body, message) => {
      const server = new FakeManagedSessionStore();
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) =>
          requestUrl(input).endsWith('/model-config:query')
            ? new Response(body, { headers: { 'Cache-Control': 'no-store' } })
            : server.fetch(input, init),
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        const failure = await stores
          .modelConfig(`sha256:${'a'.repeat(64)}`)
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain(message);
        expect(String(failure)).not.toContain(body);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // 【補足】応答ボディの読み取り中にストリームが例外を出す場合、読み取り系として計 3 回試行し、
  // 最終的に TransportError に分類しつつ、下層の例外メッセージを露出しないことを検証。
  it('retries and classifies private model response stream failures without exposing transport details', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/model-config:query')
        ? new Response(
            new ReadableStream({
              pull() {
                throw new TypeError('synthetic-private-transport-detail');
              },
            }),
            { headers: { 'Cache-Control': 'no-store' } },
          )
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const failure = await stores
        .modelConfig(`sha256:${'a'.repeat(64)}`)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ManagedSessionStoreTransportError);
      expect(String(failure)).not.toContain(
        'synthetic-private-transport-detail',
      );
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/model-config:query'),
        ),
      ).toHaveLength(3);
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】キューに溜まったユーザーメッセージの取得（claim）が、現在のライター束縛・promptId・
  // initialOnly フラグ付きで送られ、応答がそのまま返ることを検証（initialOnly の両値で実行）。
  it.each([false, true])(
    'claims user messages with the current writer and initialOnly=%s',
    async (initialOnly) => {
      const server = new FakeManagedSessionStore();
      const messages = [
        {
          id: 'umsg_1',
          revision: 2,
          input: [{ type: 'text', text: 'guidance' }],
        },
      ];
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/user-messages:claim')
          ? jsonResponse(messages)
          : server.fetch(input, init),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await expect(
          stores.claimUserMessages('prompt-a', initialOnly),
        ).resolves.toEqual(messages);
        const [, init] = fetchFn.mock.calls.find(([input]) =>
          requestUrl(input).endsWith('/user-messages:claim'),
        )!;
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          promptId: 'prompt-a',
          initialOnly,
        });
        expect(
          new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
        ).toBe(TOKEN_A);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // 【補足】後方互換: ルート自体を知らない古いストア（404 not_found）なら空配列として扱うが、
  // 404 でもセッション不在（session_not_found）や 409（フェンスによる拒否）は隠さずエラーにすることを検証。
  it('keeps old stores compatible without hiding a fenced queue refusal', async () => {
    const server = new FakeManagedSessionStore();
    let status = 404;
    let code = 'not_found';
    const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
      requestUrl(input).endsWith('/user-messages:claim')
        ? jsonResponse({ error: { code, message: 'unavailable' } }, status)
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.claimUserMessages('prompt-a')).resolves.toEqual([]);
      code = 'session_not_found';
      await expect(stores.claimUserMessages('prompt-a')).rejects.toBeInstanceOf(
        ManagedSessionStoreHttpError,
      );
      status = 409;
      await expect(stores.claimUserMessages('prompt-a')).rejects.toBeInstanceOf(
        ManagedSessionStoreHttpError,
      );
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    { mode: 'default', revision: 0 },
    { mode: 'auto-edit', revision: 2 },
    {
      mode: 'auto',
      revision: 4,
      permissionRules: { allow: ['Read'], ask: ['Bash(git push*)'], deny: [] },
    },
    { mode: 'yolo', revision: 3 },
    null,
    // 【補足】承認ポリシー（approval mode と permissionRules）の問い合わせが POST・ライター資格情報付きで
    // 送られ、正常な選択はそのまま、null は undefined（未設定）として返ることを検証。
  ])(
    'queries the current approval policy with the active writer credential: %j',
    async (selection) => {
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/approval:query')
          ? jsonResponse(selection)
          : server.fetch(input, init),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await expect(stores.approvalSelection()).resolves.toEqual(
          selection ?? undefined,
        );
        const [, init] = fetchFn.mock.calls.find(([input]) =>
          requestUrl(input).endsWith('/approval:query'),
        )!;
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
        });
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Qwen-Tenant-Id')).toBe(SESSION_KEY.tenantId);
        expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it.each([
    {},
    { mode: 'AUTO', revision: 1 },
    { mode: 'auto', revision: 0 },
    {
      mode: 'default',
      revision: 1,
      permissionRules: { allow: ['Read(./secret)'], ask: [], deny: [] },
    },
    {
      mode: 'default',
      revision: 0,
      permissionRules: { allow: ['Read'], ask: [], deny: [] },
    },
    { mode: 'yolo', revision: -1 },
    { mode: 'yolo', revision: '1' },
    { mode: 'yolo', revision: Number.MAX_SAFE_INTEGER + 1 },
    { mode: 'yolo', revision: 1, extra: true },
    // 【補足】不正な承認ポリシー（大文字モード、非 default での revision 0、パス付きルール、
    // 負数・文字列・安全整数超過の revision、未知フィールド）をすべて拒否する（fail closed）ことを検証。
    // 権限を緩める方向に誤解釈しないための安全側の検証。
  ])('fails closed on malformed approval policy %j', async (selection) => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) =>
        requestUrl(input).endsWith('/approval:query')
          ? jsonResponse(selection)
          : server.fetch(input, init),
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.approvalSelection()).rejects.toThrow(
        'approval selection',
      );
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】承認ポリシー問い合わせへの 409 writer_conflict（ライターが締め出された）を握りつぶさず、
  // status と remoteCode を持つエラーとして呼び出し元へ伝播することを検証。
  it('propagates an approval-query writer fencing refusal', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) =>
        requestUrl(input).endsWith('/approval:query')
          ? jsonResponse(
              {
                error: {
                  code: 'managed_session_writer_conflict',
                  message: 'writer fenced',
                },
              },
              409,
            )
          : server.fetch(input, init),
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.approvalSelection()).rejects.toMatchObject({
        status: 409,
        remoteCode: 'managed_session_writer_conflict',
      });
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】同じ偽サーバー・同じ一時ディレクトリに対して、ライター ID / トークンを変えながら
  // openManagedSession() でセッションを開く関数を返すヘルパー（クロージャー）。
  // 'harness-a' のときだけ定義・ルートスナップショットを公開して新規作成（create）し、
  // それ以外のライターは既存セッションを引き継ぐ（再オープン）扱いになる。
  async function createSessionOpener(server: FakeManagedSessionStore) {
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    return async (writerId: string, writerToken: string) => {
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId,
        writerToken,
        fetchFn: server.fetch,
      });
      const create =
        writerId === 'harness-a'
          ? {
              definitionRef: await stores.resourceStore.publish(
                'managed-session-definition',
                Buffer.from('{}', 'utf8'),
              ),
              rootSnapshotRef: await stores.resourceStore.publish(
                'managed-session-root-snapshot',
                Buffer.from('{}', 'utf8'),
              ),
              createdBy: 'test',
            }
          : undefined;
      return openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath,
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: writerId,
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        ...(create === undefined ? {} : { create }),
      });
    };
  }

  // 【補足】エージェント定義（definition）が入れ子で参照する instructions / skills リソースが、
  // (1) 作成時の最初のコミットに同梱され、(2) 後のコミットでも「既存リソース」として
  // （bytesBase64 無しの参照のみで）閉包に含まれ続け、(3) 別ライター（harness-b）で
  // 再オープンしても読めることを検証。定義がステージ領域から外れた後も参照が落ちないことが要点。
  it.each(['instructions', 'skills', 'both'])(
    'includes nested %s after the definition leaves the staged transaction closure',
    async (extensions) => {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'definition-closure-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: server.fetch,
      });
      const instructionsBytes = Buffer.from('Definition instructions');
      const skillsBytes = Buffer.from(
        JSON.stringify([
          { name: 'review', description: 'Review', body: 'Read the diff.' },
        ]),
      );
      const instructionsRef = await stores.resourceStore.publish(
        'managed-agent-instructions',
        instructionsBytes,
      );
      const skillsRef = await stores.resourceStore.publish(
        'managed-agent-skills',
        skillsBytes,
      );
      const nested = [
        ...(extensions !== 'skills' ? [instructionsRef] : []),
        ...(extensions !== 'instructions' ? [skillsRef] : []),
      ];
      const definitionRef = await stores.resourceStore.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            agentDefinition: {
              agentId: `agent_${'a'.repeat(32)}`,
              revision: '1',
              digest: 'b'.repeat(64),
              ...(extensions !== 'skills' ? { instructionsRef } : {}),
              ...(extensions !== 'instructions' ? { skillsRef } : {}),
            },
          }),
        ),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-root',
        Buffer.from('{}'),
      );
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      expect(server.commits[0]?.['resources']).toEqual(
        expect.arrayContaining(
          nested.map((ref) => expect.objectContaining(ref)),
        ),
      );
      const recoveryRef = await session.resources.publish(
        'hosted-model-request',
        Buffer.from(
          JSON.stringify({
            v: 1,
            sessionKey: SESSION_KEY,
            promptId: 'prompt',
            definitionRef,
            rootSnapshotRef,
          }),
        ),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'model.attempt',
          commandId: 'model-1',
          sessionKey: SESSION_KEY,
          contentDigest: 'e'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'model-1',
          sessionKey: SESSION_KEY,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          payload: {
            attemptId: 'prompt:main:0',
            routeRef: rootSnapshotRef,
            inputCheckpointRef: null,
            state: 'started',
            usageRef: null,
            recoveryRef,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      expect(server.commits.at(-1)?.['resources']).toEqual(
        expect.arrayContaining([
          expect.objectContaining(definitionRef),
          ...nested.map((ref) => expect.objectContaining(ref)),
        ]),
      );
      for (const ref of [definitionRef, ...nested])
        expect(
          (
            server.commits.at(-1)?.['resources'] as Array<
              Record<string, unknown>
            >
          ).find((entry) => entry['resourceId'] === ref.resourceId),
        ).not.toHaveProperty('bytesBase64');
      await session.close();
      const restored = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn: server.fetch,
      });
      await restored.journalStore.open({ sessionKey: SESSION_KEY });
      for (const ref of nested)
        expect(await restored.resourceStore.read(ref)).toEqual(
          ref === instructionsRef ? instructionsBytes : skillsBytes,
        );
    },
  );

  // 【補足】各テスト後にモック（vi.spyOn 等）を元に戻し、作成した一時ディレクトリを並列で削除する。
  // splice(0) で配列を空にしつつ中身を取り出している。
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  // 【補足】CSI ファイル退役プロファイル（toolProfile: 'csi-files-retirement/1'）の定義で
  // セッションを作成し、LocalManagedSessionAuthority を開いてアクティベーションを install するまでを
  // 行う起動ヘルパー。ライター・リースは 1000ms と短くし、リース失効系のテストを組みやすくしている。
  // fetchFn を差し替えると、特定ルートの応答を握りつぶす・遅らせるなどの障害注入ができる。
  async function bootOriginalCsiAuthority(
    server: FakeManagedSessionStore,
    fetchFn = server.fetch,
  ) {
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const definitionRef = await stores.resourceStore.publish(
      'managed-definition',
      Buffer.from(
        JSON.stringify({
          engine: 'managed',
          sessionId: SESSION_KEY.sessionId,
          toolProfile: 'csi-files-retirement/1',
        }),
      ),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-root',
      Buffer.from('{"cwd":"/workspace"}'),
    );
    const authority = await LocalManagedSessionAuthority.open({
      journal,
      resources: stores.resourceStore,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'hosted-harness/1',
      create: { definitionRef, rootSnapshotRef, createdBy: 'hosted-harness' },
    });
    await authority.installActivation({
      activationId: randomUUID(),
      workerId: 'harness-a',
      leaseDurationMs: 60_000,
    });
    return { stores, authority, journal };
  }

  // 【補足】サーバーが activationLeaseRenewal 能力を持つ場合、アクティベーション更新は
  // ジャーナルへのコミットではなく /writers:renew に同乗する「コンパクト更新」になる。
  // 100 回更新してもコミット数・committedSequence が増えない（アイドル時のジャーナル肥大を防ぐ）こと、
  // 再オープンしたオーソリティにも最新のアクティベーション状態が復元されることを検証。
  it('bounds idle activation renewal journal growth', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const { stores, authority } = await bootOriginalCsiAuthority(server);
    try {
      const initialTransactions = server.commits.length;
      const initialSequence = authority.committedSequence;
      const initialExpiry = authority.currentActivation!.expiresAt;
      for (let renewal = 1; renewal <= 100; renewal++) {
        await authority.renewActivation({
          leaseDurationMs: 60_000 + renewal,
        });
      }
      expect(authority.currentActivation!.expiresAt).toBeGreaterThan(
        initialExpiry,
      );
      expect(server.commits.length).toBe(initialTransactions);
      expect(authority.committedSequence).toBe(initialSequence);
      expect(authority.currentActivation!.renewalSeq).toBe(100);
      const restored = await LocalManagedSessionAuthority.open({
        journal: await stores.journalStore.open({ sessionKey: SESSION_KEY }),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        resources: stores.resourceStore,
      });
      expect(restored.currentActivation).toEqual(authority.currentActivation);
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】コンパクト更新の応答（acknowledgement）が失われると結果不明（AppendUnsettledError）になるが、
  // 次の更新呼び出しでサーバー側の状態を突き合わせて決着（settle）させ、renewalSeq が二重に進まず 1 のまま
  // 正しく返り、書き込み停止にもならないことを検証。
  it('returns the settled active compact renewal after a lost acknowledgement', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    let dropAcknowledgements = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (
        dropAcknowledgements &&
        requestUrl(input).endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        throw new TypeError('lost activation renewal acknowledgement');
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      const initial = authority.currentActivation!;
      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      dropAcknowledgements = false;
      const renewed = await authority.renewActivation({
        leaseDurationMs: 120_000,
      });
      expect(authority.currentActivation).toMatchObject({
        activationId: initial.activationId,
        epoch: initial.epoch,
        phase: 'active',
        renewalSeq: 1,
      });
      expect(authority.currentActivation!.expiresAt).toBeGreaterThan(
        initial.expiresAt,
      );
      expect(authority.writesStopped).toBe(false);
      expect(server.commits).toHaveLength(2);
      expect(renewed).toEqual(authority.currentActivation);
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】応答喪失で未決着のコンパクト更新が残ったまま releaseActivation() を呼んだ場合、
  // 先にその更新を決着させ、release イベントにはサーバーが実際に延長した expiresAt が記録されることを検証。
  // 決着前の古い有効期限で release を書くと、整合しない履歴になるため。
  it('settles a compact renewal with a lost acknowledgement before releasing the activation', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    let dropAcknowledgements = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (
        dropAcknowledgements &&
        requestUrl(input).endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        throw new TypeError('lost activation renewal acknowledgement');
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect(server.commits).toHaveLength(2);
      expect(authority.currentActivation!.renewalSeq).toBe(0);
      dropAcknowledgements = false;
      await authority.releaseActivation();
      expect(authority.currentActivation!.phase).toBe('released');
      const release = server.storedTransactions.at(-1)!;
      const event = JSON.parse(
        Buffer.from(String(release['recordBytesBase64']), 'base64')
          .toString('utf8')
          .split('\n')[0],
      );
      expect(event.managedSession.payload.expiresAt).toBe(
        authority.currentActivation!.expiresAt,
      );
      expect(authority.currentActivation!.expiresAt).toBeGreaterThan(
        Date.now() + 100_000,
      );
      expect(server.commits).toHaveLength(3);
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】ヘッドが返すアクティベーション・リースは、ジャーナル全体を読んだときだけ適用され
  // （maxBytes で途中までしか読まない prefix 読み取りでは renewalSeq 0 のまま）、
  // 別の activationId を名乗るリースが返ってきたら衝突として読み取りを拒否することを検証。
  it('refuses a restored compact lease for a different activation or a journal prefix', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const { stores, authority } = await bootOriginalCsiAuthority(server);
    try {
      await authority.renewActivation({ leaseDurationMs: 120_000 });
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const complete = await journal.read();
      const prefix = await journal.read({ maxBytes: complete.committedBytes });
      expect(prefix.activation!.renewalSeq).toBe(0);
      expect(complete.activation!.renewalSeq).toBe(1);
      server.headOverrides['activationLease'] = {
        ...complete.activation,
        activationId: 'foreign',
      };
      await expect(journal.read()).rejects.toThrow(
        'activation lease conflicts',
      );
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    'workspace_lifecycle_admission_closed',
    'workspace_lifecycle_claim_fenced',
    // 【補足】ワークスペースのライフサイクル操作（受付終了・クレームによるフェンス）による 409 は
    // 「ロールバック可能な非コミット」であり、書き込み停止や封印をせず、解除後の再試行で更新できることを検証。
  ])('keeps compact renewal writable after rollbackable %s', async (code) => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    let refuse = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (
        refuse &&
        requestUrl(input).endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        return jsonResponse(
          { error: { code, message: 'Lifecycle claim pending.' } },
          409,
        );
      return server.fetch(input, init);
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionCommitRejectedError);
      expect(authority.writesStopped).toBe(false);
      expect(server.sealCount).toBe(0);
      refuse = false;
      await authority.renewActivation({ leaseDurationMs: 120_000 });
      expect(authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】更新リクエスト送信中にリースが失効した（時刻を 300_001ms 進めて 409 を返す）場合、
  // その回は未決着エラーになるが、次の更新でライターを再取得（reacquire）して続行でき、
  // 封印もされないことを検証。Date.now を spyOn で差し替えて時刻を制御している。
  it('reacquires a compact renewal lease that expires while the request is in flight', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let lapse = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (
        lapse &&
        requestUrl(input).endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      ) {
        lapse = false;
        now += 300_001;
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'Lease expired in flight.',
            },
          },
          409,
        );
      }
      return server.fetch(input, init);
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await expect(
        authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect(authority.writesStopped).toBe(false);
      await authority.renewActivation({ leaseDurationMs: 120_000 });
      expect(authority.currentActivation!.renewalSeq).toBe(1);
      expect(server.commits).toHaveLength(2);
      expect(server.sealCount).toBe(0);
    } finally {
      await stores.stopLocal();
    }
  });

  // reacquireWriter clears the grant for the whole /writers:acquire round
  // trip. A seal that starts inside that window must wait for the acquire
  // and seal the grant handed back, instead of reading the gap as "never
  // held a writer" and leaving the late lease live.
  //
  // 日本語
  // reacquireWriter は /writers:acquire の往復の間ずっとグラントを空にしている。
  // その間に始まった seal（封印）は、空白を「一度もライターを持たなかった」と解釈して遅れて届く
  // リースを生きたまま放置するのではなく、acquire の完了を待ち、返ってきたグラントを封印しなければならない。
  // 【補足】このテストは acquire を保留（hold）させた状態で close() を呼び、acquire を解放した後に
  // 遅れたグラントが封印されることを確認する。
  it('holds a close open until the deferred acquire answers, then seals the late grant', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    let closing: Promise<void> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      // The parked acquire owns the grant-less window.
      // 保留中の acquire が「グラントの無い時間帯」を占有している。
      expect(rig.grant()).toBeUndefined();
      let closed = false;
      closing = rig.stores.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toBe(false);
      expect(rig.server.sealCount).toBe(0);
      rig.releaseAcquire();
      await closing;
      expect(rig.server.sealCount).toBe(1);
      expect(rig.journal.writerSealed).toBe(true);
    } finally {
      rig.releaseAcquire();
      rig.release();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // stopLocal() holds the client open for the whole acquire round trip, so
  // the late grant it waited for arrives on a client that has already
  // stopped. Sealing it is refused locally, so `reacquireWriter` restores the
  // expired grant it replaced: nothing adopts the late grant, and the next
  // renewal must not be scheduled against it.
  //
  // 日本語
  // stopLocal() は acquire の往復の間ずっとクライアントを開いたまま待つため、待っていた遅いグラントは
  // すでに停止したクライアントに届く。その封印はローカルで拒否されるので、`reacquireWriter` は
  // 置き換え前の失効済みグラントを元に戻す。遅いグラントを採用するものは無く、次の更新をそれに対して
  // スケジュールしてはならない。
  it('holds a local stop open until the deferred acquire answers and does not resume renewal', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    let stopping: Promise<void> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      // The stop below rejects this renewal, and fake timers flush the
      // microtask queue before the `finally` handler is attached. Attach one
      // now so the rejection is never unhandled; the assertions below still
      // read the settled promise.
      // 下の stop がこの更新を reject させるが、フェイクタイマーは `finally` のハンドラーが付く前に
      // マイクロタスクキューを流してしまう。未処理の reject（unhandled rejection）にならないよう、
      // ここで先に catch を付けておく。下のアサーションは決着済みの Promise をそのまま読む。
      void renewal.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      let stopped = false;
      stopping = rig.stores.stopLocal().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      // The stop does not resolve before the parked acquire does.
      // 保留中の acquire が完了するまで stop は完了しない。
      expect(stopped).toBe(false);
      const sealsWhileWaiting = rig.server.sealCount;
      const renewalsWhileWaiting = rig.observed.ordinaryRenewals;
      rig.releaseAcquire();
      await stopping;
      expect(stopped).toBe(true);
      // A locally stopped client seals nothing: stopLocal is a local close,
      // and the lease it waited for is left to lapse on the Store.
      // ローカルで停止したクライアントは何も封印しない。stopLocal はローカルな close であり、
      // 待っていたリースは Store 上で自然に失効するのに任せる。
      expect(rig.server.sealCount).toBe(sealsWhileWaiting);
      await expect(renewal).rejects.toThrow('locally stopped');
      // The expired grant is back, not a writer-less client: the late grant
      // was acquired for a client that stopped meanwhile, so `sealGrant()`
      // refused it locally and `reacquireWriter`'s catch restored the grant
      // it replaced. That is why the lease below is `bootLeaseUntil` and not
      // the late grant's `bootLeaseUntil + 300_001`.
      // 戻っているのは失効済みグラントであり、ライター無しのクライアントではない。遅いグラントは
      // その間に停止したクライアントのために取得されたので、`sealGrant()` がローカルで拒否し、
      // `reacquireWriter` の catch が置き換え前のグラントを復元した。だから下のリースは
      // 遅いグラントの `bootLeaseUntil + 300_001` ではなく `bootLeaseUntil` になる。
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.bootLeaseUntil);
      // No renewal timer survives the stop, so the late grant is not kept
      // alive.
      // stop 後に生き残る更新タイマーは無いので、遅いグラントが延命されることもない。
      await vi.advanceTimersByTimeAsync(rig.observed.bootLeaseUntil);
      expect(rig.observed.ordinaryRenewals).toBe(renewalsWhileWaiting);
    } finally {
      rig.releaseAcquire();
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // joinOriginalCsiWriter refuses while an acquire is parked: it stops the
  // renewal timer and joins the current one, so handing back a writer it
  // never joined would let the retirement fence a lease that is still being
  // minted. Nor may the refusal be permanent: once the acquire answers, the
  // client holds its grant and the join must report the real reason the late
  // grant cannot retire instead of the stale "unresolved authority".
  //
  // 日本語
  // acquire が保留中の間、joinOriginalCsiWriter は拒否する。join は更新タイマーを止めて現在の更新に
  // 合流するので、合流していないライターを返すと、退役（retirement）処理がまだ発行途中のリースを
  // フェンスしてしまう。かといって拒否が永続してもいけない。acquire が応答すればクライアントは
  // グラントを持つので、join は古い「unresolved authority」ではなく、遅いグラントが退役できない
  // 本当の理由を報告しなければならない。
  it('refuses the original CSI writer join while a deferred acquire is in flight', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      await expect(rig.stores.csiRetirement.joinWriter()).rejects.toThrow(
        'unresolved authority',
      );
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      // The deferred acquire bumped the writer generation, so the client now
      // holds a grant retirement cannot prepare. Asserting the re-join
      // rejects on that reason proves the refusal above did not latch a
      // permanently poisoned join.
      // 遅れた acquire がライター世代を上げたので、クライアントは退役準備のできないグラントを持つ。
      // 再 join がその理由で reject されることを確認すれば、上の拒否が join を恒久的に壊れた状態に
      // 固定（latch）していないことの証明になる。
      await expect(rig.stores.csiRetirement.joinWriter()).rejects.toThrow(
        'original CSI writer cannot prepare retirement',
      );
    } finally {
      rig.releaseAcquire();
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // A failed re-acquisition must put the expired grant back: dropping it
  // would turn the next settlement into a writer-less client that fences a
  // log the Store never actually took away.
  // 再取得に失敗したら失効済みグラントを戻さなければならない。捨ててしまうと、次の決着処理が
  // ライター無しのクライアントとなり、Store が実際には取り上げていないログをフェンス（締め出し）してしまう。
  // 【補足】acquire を 409 で拒否させ、エラーが呼び出し元に届くこととグラントの復元を確認する。
  it('restores the expired grant and surfaces the failure when the acquire is refused', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const originalFetch = rig.server.fetch.getMockImplementation()!;
    let refuseAcquire = false;
    rig.server.fetch.mockImplementation(async (input, init) => {
      if (refuseAcquire && requestUrl(input).endsWith('/writers:acquire'))
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer lease was taken by another boot.',
            },
          },
          409,
        );
      return originalFetch(input, init);
    });
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      refuseAcquire = true;
      await expect(
        rig.authority.renewActivation({ leaseDurationMs: 120_000 }),
      ).rejects.toBeInstanceOf(ManagedSessionStoreHttpError);
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      // The expired grant is back, not a writer-less client.
      // 戻っているのは失効済みグラントであり、ライター無しのクライアントではない。
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.bootLeaseUntil);
    } finally {
      rig.release();
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // Boots a writer whose ordinary renewals after boot are processed by the
  // Store but have their answers held until release(); with refuseRenewal
  // the held answer is a refusal instead, and the request never reaches the
  // Store. The refusal is a 409 writer conflict or, with another
  // refusalStatus, that status as Store unavailable. It records the leases
  // the Store granted, counts the ordinary renewals and acquires the client
  // sends after boot and, optionally, holds those acquires too. It also
  // counts the renewal timers the client arms, and which of them are
  // retries. With fenceActivationRenewal, activation renewals after boot
  // meet the lifecycle claim fence without reaching the Store; acquires and
  // ordinary renewals are not fenced.
  //
  // 日本語
  // 起動後の通常のリース更新は Store で処理されるが、その応答を release() まで保留するライターを起動する。
  // refuseRenewal を指定すると保留される応答は拒否になり、リクエストは Store に届かない。拒否は
  // 409 writer conflict、または refusalStatus を指定した場合はそのステータスの「Store 利用不可」になる。
  // Store が付与したリースを記録し、起動後にクライアントが送る通常更新と acquire の回数を数え、
  // オプションで acquire も保留する。さらにクライアントが仕掛けた更新タイマーの数と、そのうち
  // リトライであるものを数える。fenceActivationRenewal を指定すると、起動後のアクティベーション更新は
  // Store に届かずライフサイクル・クレームのフェンスに当たる（acquire と通常更新はフェンスされない）。
  // 【補足】戻り値の「rig（試験装置）」には、内部のグラント・タイマーを覗く関数、保留を解除する
  // release() / releaseAcquire()、観測値 observed、reacquireWriter のスパイなどが入っている。
  // Promise の resolve 関数を外に持ち出して「ゲート」として使うのは、非同期の進行を手動で制御する定石。
  async function bootWithHeldRenewalAnswer(options: {
    holdAcquires: boolean;
    refuseRenewal?: boolean;
    refusalStatus?: number;
    fenceActivationRenewal?: boolean;
  }) {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const observed = {
      bootLeaseUntil: 0,
      renewedLeaseUntil: 0,
      ordinaryRenewals: 0,
      refusedRenewals: 0,
      acquiresAfterBoot: 0,
    };
    let booted = false;
    const gates: { renewal?: Promise<void> } = {};
    let releaseRenewal = () => {};
    let releaseAcquire!: () => void;
    const acquireGate = new Promise<void>((resolve) => {
      releaseAcquire = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/lifecycle:authorize')) return jsonResponse({});
      if (url.endsWith('/writers:acquire') && booted) {
        observed.acquiresAfterBoot++;
        if (options.holdAcquires) await acquireGate;
      }
      if (
        options.fenceActivationRenewal &&
        booted &&
        url.endsWith('/writers:renew') &&
        JSON.parse(String(init?.body)).activation
      )
        return jsonResponse(
          {
            error: {
              code: 'workspace_lifecycle_claim_fenced',
              message: 'A lifecycle claim holds this Session.',
            },
          },
          409,
        );
      const ordinaryRenewal =
        gates.renewal !== undefined &&
        url.endsWith('/writers:renew') &&
        !JSON.parse(String(init?.body)).activation;
      if (ordinaryRenewal) observed.ordinaryRenewals++;
      if (ordinaryRenewal && options.refuseRenewal) {
        observed.refusedRenewals++;
        await gates.renewal;
        const status = options.refusalStatus ?? 409;
        return jsonResponse(
          status === 409
            ? {
                error: {
                  code: 'managed_session_writer_conflict',
                  message: 'The writer lease has lapsed.',
                },
              }
            : {
                error: {
                  code: 'store_unavailable',
                  message: 'The Session Store is unavailable.',
                },
              },
          status,
        );
      }
      const response = await server.fetch(input, init);
      if (url.endsWith('/writers:acquire') && !booted)
        observed.bootLeaseUntil = (await response.clone().json()).leaseUntil;
      if (ordinaryRenewal) {
        observed.renewedLeaseUntil = (await response.clone().json()).leaseUntil;
        await gates.renewal;
      }
      return response;
    });
    const { stores, authority, journal } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    booted = true;
    gates.renewal = new Promise<void>((resolve) => {
      releaseRenewal = resolve;
    });
    // The client is a plain field of the journal store; spying on it is the
    // only way to see that the lapse was handled while the answer was held,
    // and reading its grant and timer the only way to see which grant object
    // it holds and whether a renewal is armed.
    // クライアントはジャーナルストアの素のフィールドなので、応答保留中に失効が処理されたことを
    // 見るにはスパイするしかない。また、どのグラントオブジェクトを保持しているか、更新が仕掛けられて
    // いるかを知るには、そのグラントとタイマーを直接読むしかない。
    // 【補足】`as unknown as {...}` は型を無理やり付け替える二段キャストで、private 相当の内部
    // フィールドにテストから触るための手段（Java のリフレクションに近い用途）。
    const client = (
      stores.journalStore as unknown as {
        client: {
          reacquireWriter(): Promise<void>;
          scheduleRenewal(retrying?: boolean): void;
          grant?: { leaseUntil: number };
          renewTimer?: unknown;
        };
      }
    ).client;
    const reacquire = vi.spyOn(client, 'reacquireWriter');
    const scheduleRenewal = client.scheduleRenewal.bind(client);
    const armed = { timers: 0, retries: 0 };
    let afterNextArm: (() => void) | undefined;
    vi.spyOn(client, 'scheduleRenewal').mockImplementation((retrying) => {
      scheduleRenewal(retrying);
      if (client.renewTimer === undefined) return;
      armed.timers++;
      if (retrying) armed.retries++;
      const after = afterNextArm;
      afterNextArm = undefined;
      after?.();
    });
    return {
      server,
      stores,
      authority,
      journal,
      grant: () => client.grant,
      renewTimer: () => client.renewTimer,
      armed,
      scheduleRenewal: (retrying?: boolean) => client.scheduleRenewal(retrying),
      // Runs once, synchronously, right after the next timer is armed and
      // before scheduleRenewal returns to the client.
      // 次にタイマーが仕掛けられた直後、scheduleRenewal がクライアントへ戻る前に、同期的に 1 回だけ実行される。
      afterNextArm: (run: () => void) => {
        afterNextArm = run;
      },
      observed,
      reacquire,
      release: () => releaseRenewal(),
      releaseAcquire: () => releaseAcquire(),
    };
  }

  // HostedShellLifecycleRecoveryIT spring-kill: an ordinary renewal was in
  // flight when the grant it was renewing lapsed. The activation renewal saw
  // the lapsed grant and reacquired the writer after that renewal answered,
  // dropping the fresh grant; while the acquire was held by the Store, every
  // lifecycle call failed locally with "writer is not active".
  //
  // 日本語
  // HostedShellLifecycleRecoveryIT の spring-kill シナリオ: 通常のリース更新が送信中に、それが更新しようと
  // していたグラントが失効した。アクティベーション更新は失効したグラントを見て、その更新が応答した後に
  // ライターを再取得し、新しく更新されたグラントを捨ててしまった。acquire が Store に保留されている間、
  // すべてのライフサイクル呼び出しがローカルで「writer is not active」として失敗していた。
  // 【補足】修正後は、待っていた更新がリースを前に進めていればそのグラントを保持し、
  // acquire を送らない（acquiresAfterBoot が 0）ことを検証する。
  it('keeps the grant an in-flight renewal refreshed instead of reacquiring the writer', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      // The scheduled ordinary renewal lands on the Store; its answer is held.
      // スケジュールされた通常更新が Store に届く。その応答は保留される。
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      // The grant the client holds lapses while that answer is in flight,
      // but the lease the Store just renewed has not.
      // 応答が届く前にクライアントが持つグラントは失効するが、Store が今更新したリースはまだ有効。
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      expect(rig.observed.renewedLeaseUntil).toBeGreaterThan(Date.now());
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      await expect(rig.stores.authorizeLifecycle()).resolves.toBeUndefined();
      rig.releaseAcquire();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】待っていた通常更新の応答が届いた時点で、そのリースも既に失効していた場合は、
  // 保持せずに再取得（acquire 1 回）することを検証。上のテストと対になる境界ケース。
  it('still reacquires when the renewal it waited for answers with a lease already lapsed', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // By the time the held answer arrives, the lease the Store granted in
      // it has lapsed too (a lease ending now counts as lapsed).
      // 保留された応答が届く頃には、その中で Store が与えたリースも失効している
      // （ちょうど今終わるリースも失効扱い）。
      vi.setSystemTime(rig.observed.renewedLeaseUntil);
      rig.release();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】通常更新が拒否された場合、待機中に壁時計（wall clock）が巻き戻って失効グラントが
  // 有効に見えても、拒否された更新はグラントを置き換えていないので再取得することを検証。
  // 「今有効に見えるか」ではなく「更新でリースが前進したか」で判断する設計を確かめている。
  it('still reacquires after a refused renewal when the clock steps back during it', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      refuseRenewal: true,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      // The scheduled ordinary renewal is on its way to a refusal.
      // スケジュールされた通常更新は拒否に向かっている。
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // A wall-clock step back makes the lapsed grant look live again; the
      // refused renewal did not replace it, so it is still reacquired.
      // 壁時計が巻き戻ると失効グラントが再び有効に見えるが、拒否された更新はそれを置き換えて
      // いないので、やはり再取得される。
      vi.setSystemTime(rig.observed.bootLeaseUntil - 1000);
      rig.release();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】拒否待ちの間にジャーナル読み取りがグラントを作り直す（別オブジェクトだが同じ失効リース）
  // ケースでも、オブジェクトの同一性ではなくリースの前進で判定し、再取得することを検証。
  it('still reacquires after a refused renewal when a journal read copies the lapsed lease into a new grant', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      refuseRenewal: true,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      const lapsed = rig.grant();
      // After a wall-clock step back, a journal read re-baselines the grant
      // onto the head while the refusal is held: a new grant object that
      // carries the lapsed lease, which now looks live. Only the check that
      // the lease moved forward tells it apart from a renewed grant. The step
      // leaves more than leaseDurationMs / 3 on that lease, so the read does
      // not renew, which would wait on the held refusal.
      // 壁時計が巻き戻った後、拒否が保留されている間にジャーナル読み取りがグラントをヘッドに合わせて
      // 再設定（re-baseline）する。これは失効リースを持つ新しいグラントオブジェクトで、今は有効に見える。
      // 更新済みグラントと区別できるのは「リースが前進したか」のチェックだけ。巻き戻し幅はリースに
      // leaseDurationMs / 3 より多くの残りを残すので、読み取りは更新を行わない（行うと保留中の拒否を待ってしまう）。
      vi.setSystemTime(rig.observed.bootLeaseUntil - 1000);
      await rig.journal.read();
      expect(rig.grant()).not.toBe(lapsed);
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.bootLeaseUntil);
      rig.release();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // Holds every seal the client sends. answer(index) passes that seal on to
  // the Store. With a status, optionally with its code, it refuses the seal
  // without reaching the Store. With 'unreadable' the Store seals but its
  // receipt names another writer generation, and with 'lost' the Store
  // seals but the answer never reaches the client.
  //
  // 日本語
  // クライアントが送る seal をすべて保留する。answer(index) はその seal を Store に通す。
  // ステータス（任意でコードも）を渡すと、Store に届けずにその seal を拒否する。
  // 'unreadable' では Store は封印するが受領証が別のライター世代を名乗り、
  // 'lost' では Store は封印するが応答がクライアントに届かない。
  // 【補足】既存の fetch 実装（getMockImplementation）を serve として退避し、seal 以外はそれに委譲する
  // デコレーター的な差し替え。Answer はユニオン型で、数値・オブジェクト・文字列リテラル・undefined を受け付ける。
  function holdSeals(server: FakeManagedSessionStore) {
    const serve = server.fetch.getMockImplementation()!;
    type Answer =
      | number
      | { status: number; code: string }
      | 'unreadable'
      | 'lost'
      | undefined;
    const held: Array<(answer?: Answer) => void> = [];
    server.fetch.mockImplementation(async (input, init) => {
      if (!requestUrl(input).endsWith('/writers:seal'))
        return serve(input, init);
      const status = await new Promise<Answer>((resolve) => {
        held.push(resolve);
      });
      if (status === undefined) return serve(input, init);
      if (status === 'unreadable') {
        await serve(input, init);
        return jsonResponse({
          writerGeneration: 999,
          state: 'SEALED',
          replayed: false,
        });
      }
      if (status === 'lost') {
        await serve(input, init);
        throw new TypeError('fetch failed');
      }
      const refusal =
        typeof status === 'number'
          ? {
              status,
              code:
                status === 409
                  ? 'managed_session_writer_conflict'
                  : 'store_unavailable',
            }
          : status;
      return jsonResponse(
        {
          error: { code: refusal.code, message: 'The seal was not applied.' },
        },
        refusal.status,
      );
    });
    return {
      held: () => held.length,
      answer: (index: number, answer?: Answer) => held[index]?.(answer),
      answerAll: () => held.forEach((answer) => answer()),
    };
  }

  // A Hosted Session with a lifecycle closes without waiting for an
  // activation renewal in flight, so a seal can be on its way while that
  // renewal replaces a lapsed lease. The Store gives a sealed head a new
  // writer generation on acquire, so an acquire that reaches it after the
  // seal would reopen the Session behind the seal under a lease nobody
  // renews. A seal that has already answered is safe: acquireWriter refuses
  // a sealed client.
  //
  // 日本語
  // ライフサイクルを持つ Hosted Session は、送信中のアクティベーション更新を待たずに close するため、
  // その更新が失効リースを置き換えている間に seal が送信中ということがありうる。Store は封印された
  // ヘッドに対する acquire で新しいライター世代を与えるので、seal の後に Store に届いた acquire は、
  // 誰も更新しないリースの下で、封印の裏でセッションを再オープンしてしまう。既に応答済みの seal なら
  // 安全（acquireWriter は封印済みクライアントを拒否する）。
  // 【補足】このテストは、再取得の待機中に開始した seal が送信中の間は acquire を送らず、
  // seal 完了後の更新は「already opened or sealed」で失敗することを検証する。
  it('does not reacquire the writer while a seal that started during its wait is in flight', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      refuseRenewal: true,
    });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      closing = rig.authority.close();
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(1);
      expect(rig.server.state).toBe('ACTIVE');
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(0);
      await closing;
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      rig.release();
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】上と同様だが、seal（close）がアクティベーション更新より先に始まっているケース。
  it('does not reacquire the writer while a seal that started before it is in flight', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      // The lease lapses before the scheduled renewal runs, and the seal
      // is on its way when the activation renewal sees the lapse.
      // スケジュールされた更新が走る前にリースが失効し、アクティベーション更新が失効に気づいた時点で
      // seal は送信中になっている。
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      expect(seals.held()).toBe(1);
      expect(rig.server.state).toBe('ACTIVE');
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(0);
      await closing;
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】先の seal を待っている間に 2 つ目の seal が始まった場合、先の seal が拒否されても
  // 2 つ目が決着するまで再取得を始めないことを検証。
  it('waits for a seal that starts while it waits on an earlier one', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let firstClose: Promise<unknown> | undefined;
    let secondClose: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      firstClose = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      secondClose = rig.authority.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      // The Store refuses the first seal, which alone would let the
      // reacquire go ahead; the second is still on its way.
      // Store は 1 つ目の seal を拒否する（それだけなら再取得を進めてよい）が、2 つ目はまだ送信中。
      seals.answer(0, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(firstClose).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(1);
      await secondClose;
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await firstClose?.catch(() => undefined);
      await secondClose?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】最後に始まった seal だけでなく、送信中のすべての seal を待つことを検証。
  // 後の seal が拒否されても、先の seal が応答喪失（'lost'）で終われば結果不明のまま再取得しない。
  it('waits for every seal in flight, not only the last one to start', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let firstClose: Promise<unknown> | undefined;
    let secondClose: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      firstClose = rig.authority.close();
      secondClose = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      // The later seal is refused first, while the earlier one is still on
      // its way and then lands without an answer.
      // 後の seal が先に拒否され、その間先の seal はまだ送信中で、その後応答なしで（Store には）着地する。
      seals.answer(1, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(secondClose).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      seals.answer(0, 'lost');
      await expect(firstClose).rejects.toThrow();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await firstClose?.catch(() => undefined);
      await secondClose?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】Store が明確に拒否した seal は「封印されていない」と確定するので、
  // セッションは使える状態のまま、失効リースを再取得で置き換えてよいことを検証。
  it('reacquires the writer after a seal the Store refused', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(1);
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      // A refusal says this seal did not land, so the Session stays usable
      // and the lapsed lease is replaced. (The fake Store does not fence the
      // acquire that follows the way a lifecycle claim would.)
      // 拒否はこの seal が着地しなかったことを意味するので、セッションは使えるままで、失効リースは
      // 置き換えられる。（偽 Store は、ライフサイクル・クレームのように後続の acquire をフェンスはしない。）
      seals.answer(0, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(closing).rejects.toThrow();
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
      expect(rig.authority.writerSealed).toBe(false);
      expect(rig.server.state).toBe('ACTIVE');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】seal が拒否以外（5xx・429・応答喪失）で失敗した場合は封印されたか不明なので、
  // 更新は未決着エラーで止まり再取得しないこと、後の close() で同じ世代のまま封印をやり直せることを検証。
  // `as const` で配列要素をリテラル型（503 | 500 | 429 | 'lost'）として扱わせている。
  it.each([503, 500, 429, 'lost'] as const)(
    'stays unsettled without reacquiring after a seal that failed without a refusal (%s)',
    async (failure) => {
      vi.useFakeTimers();
      const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
      const seals = holdSeals(rig.server);
      let closing: Promise<unknown> | undefined;
      let renewal: Promise<unknown> | undefined;
      try {
        vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
        closing = rig.authority.close();
        renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
        await vi.advanceTimersByTimeAsync(0);
        expect(seals.held()).toBe(1);
        // Without a refusal it stays open whether the Store sealed the head,
        // so an acquire could reopen the Session behind a seal that landed.
        // 拒否でない限り Store がヘッドを封印したかどうかは未確定なので、acquire すると着地済みの
        // seal の裏でセッションを再オープンしてしまう恐れがある。
        seals.answer(0, failure);
        await expect(closing).rejects.toThrow();
        await expect(renewal).rejects.toBeInstanceOf(
          ManagedSessionAppendUnsettledError,
        );
        expect(rig.observed.acquiresAfterBoot).toBe(0);
        // A later close seals the head with the same writer generation.
        // 後の close が同じライター世代でヘッドを封印する。
        const retry = rig.authority.close();
        await vi.advanceTimersByTimeAsync(0);
        expect(seals.held()).toBe(2);
        seals.answer(1);
        await retry;
        expect(rig.server.state).toBe('SEALED');
        expect(rig.observed.acquiresAfterBoot).toBe(0);
      } finally {
        seals.answerAll();
        await closing?.catch(() => undefined);
        await renewal?.catch(() => undefined);
        await rig.stores.stopLocal();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】seal の受領証が別世代を名乗るなど読めない場合も「封印されていない」とは言えないので、
  // 未決着のまま再取得しないことを検証。
  it('stays unsettled without reacquiring after a seal whose answer could not be read', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(1);
      // The Store sealed the head, but the client cannot read that from the
      // receipt; only a refusal from the Store says nothing was sealed.
      // Store はヘッドを封印したが、クライアントは受領証からそれを読み取れない。
      // 「何も封印されていない」と言えるのは Store からの拒否だけ。
      seals.answer(0, 'unreadable');
      await expect(closing).rejects.toThrow(
        'seal receipt does not match the active writer.',
      );
      expect(rig.server.state).toBe('SEALED');
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】不明確に失敗した seal の後、再度の seal に writer conflict（409）が返れば、ヘッドは既に
  // この世代を離れていると確定するので、再取得してよいことを検証。
  it('reacquires the writer once a writer conflict answers a seal after one that failed without a refusal', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      seals.answer(0, 503);
      await expect(closing).rejects.toThrow();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      // A writer conflict comes after the Store replays a seal that landed,
      // so the head has left this writer generation, no seal of it can still
      // decide the Session, and the lapsed lease can be replaced. (The Java Store answers one only once the head has
      // moved past this generation; the fake Store answers what it is told.)
      // writer conflict は、Store が着地済みの seal をリプレイした後に返るので、ヘッドはこのライター世代を
      // 離れており、この世代のどの seal ももはやセッションの行方を決められない。よって失効リースは置き換えてよい。
      // （Java の Store はヘッドがこの世代を越えて初めてこれを返す。偽 Store は指示されたとおりに返すだけ。）
      closing = rig.authority.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      seals.answer(1, 409);
      await expect(closing).rejects.toThrow();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await renewal;
      expect(rig.observed.acquiresAfterBoot).toBe(1);
      expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
      expect(rig.server.state).toBe('ACTIVE');
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】上と対照的に、2 回目の seal をライフサイクル・ゲート（claim_fenced）が拒否した場合は、
  // 1 回目の seal の成否について何も分からないので、未決着のまま再取得しないことを検証。
  it('stays unsettled when a gate refuses the seal after one that failed without a refusal', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let closing: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      closing = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      seals.answer(0, 503);
      await expect(closing).rejects.toThrow();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      // A lifecycle fence refuses before the Store would replay a seal that
      // landed, so it says nothing about the first one.
      // ライフサイクルのフェンスは、Store が着地済みの seal をリプレイするより前に拒否するので、
      // 1 つ目の seal については何も教えてくれない。
      closing = rig.authority.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      seals.answer(1, {
        status: 409,
        code: 'workspace_lifecycle_claim_fenced',
      });
      await expect(closing).rejects.toThrow();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
    } finally {
      seals.answerAll();
      await closing?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】いずれかの seal が成功応答した時点でクライアントは封印済みとなり、その後に先の seal が
  // 失敗しても再取得はしない（更新は「already opened or sealed」）ことを検証。
  it('refuses to reacquire once a seal answered, even if an earlier seal fails afterwards', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: false });
    const seals = holdSeals(rig.server);
    let firstClose: Promise<unknown> | undefined;
    let secondClose: Promise<unknown> | undefined;
    let renewal: Promise<unknown> | undefined;
    try {
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      firstClose = rig.authority.close();
      secondClose = rig.authority.close();
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(seals.held()).toBe(2);
      seals.answer(1);
      await secondClose;
      // The earlier seal fails without a definite answer only after the
      // client is sealed, which already settles the writer's end.
      // 先の seal が明確な応答なしに失敗するのはクライアントが封印された後であり、ライターの終了は既に確定している。
      seals.answer(0, 503);
      await expect(firstClose).rejects.toThrow();
      await expect(renewal).rejects.toThrow(
        'the HTTP Managed Session writer is already opened or sealed.',
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.server.state).toBe('SEALED');
    } finally {
      seals.answerAll();
      await firstClose?.catch(() => undefined);
      await secondClose?.catch(() => undefined);
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // reacquireWriter stops the renewal timer before it waits; when it keeps
  // the grant, only the renewal that refreshed it re-armed the timer. An
  // activation renewal that the lifecycle claim then fences must leave the
  // timer armed, as it does for a grant whose lease never lapsed. A real
  // claim would also fence the ordinary renewals; the case only looks at
  // whether the client sends the next one.
  //
  // 日本語
  // reacquireWriter は待機前に更新タイマーを止める。グラントを保持する場合、タイマーを再設定したのは
  // それをリフレッシュした更新だけ。その後ライフサイクル・クレームにフェンスされたアクティベーション更新は、
  // リースが一度も失効しなかったグラントの場合と同じく、タイマーを仕掛けたままにしなければならない。
  // 本物のクレームなら通常更新もフェンスするが、このケースはクライアントが次の更新を送るかだけを見る。
  it('keeps renewing the kept grant after the activation renewal meets the claim fence', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: false,
      fenceActivationRenewal: true,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.ordinaryRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      rig.release();
      await expect(renewal).rejects.toBeInstanceOf(
        ManagedSessionCommitRejectedError,
      );
      expect(rig.observed.acquiresAfterBoot).toBe(0);
      expect(rig.grant()?.leaseUntil).toBe(rig.observed.renewedLeaseUntil);
      // Nothing renewed on the way, so the next renewal can only come from
      // the timer, and it has to go out before the kept lease ends.
      // 途中で何も更新していないので、次の更新はタイマーからしか来ない。そしてそれは保持したリースが
      // 終わる前に送られなければならない。
      expect(rig.observed.ordinaryRenewals).toBe(1);
      await vi.advanceTimersByTimeAsync(
        rig.observed.renewedLeaseUntil - Date.now() - 1,
      );
      expect(rig.observed.ordinaryRenewals).toBe(2);
    } finally {
      rig.release();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // reacquireWriter has dropped the grant for an acquire the Store holds,
  // after the wait re-armed the timer at most 500 ms out. No renewal may be
  // armed or fire until the acquire answers: renewWriter() would find no
  // grant, and its requireGrant() would throw out of the timer callback as
  // an uncaught exception. Once the acquire and the activation renewal have
  // answered, a timer is armed again.
  //
  // 日本語
  // reacquireWriter は Store が保留している acquire のためにグラントを捨てており、待機中にタイマーが
  // 最大 500ms 先に再設定されている。acquire が応答するまで、どの更新も仕掛けられたり発火したりしては
  // ならない。renewWriter() はグラントを見つけられず、その requireGrant() がタイマーのコールバックから
  // 捕捉されない例外（uncaught exception）として投げてしまうため。acquire とアクティベーション更新が
  // 応答した後は、再びタイマーが仕掛けられる。
  // 【補足】下の 3 つのテストで共通に使うアサーション・ヘルパー。
  // `Awaited<ReturnType<typeof f>>` は「async 関数 f の戻り値 Promise の中身の型」を取り出す型演算。
  async function expectNoRenewalWhileAcquireHeld(
    rig: Awaited<ReturnType<typeof bootWithHeldRenewalAnswer>>,
    renewal: Promise<unknown>,
  ) {
    expect(rig.observed.acquiresAfterBoot).toBe(1);
    expect(rig.grant()).toBeUndefined();
    expect(rig.renewTimer()).toBeUndefined();
    // A renewal asked for now must not arm either. One that the timer
    // joined after a lifecycle authority change can fail only after the
    // drop, and its transient-error handler then asks for a retry.
    // 今要求された更新も仕掛けてはならない。ライフサイクル・オーソリティの変更後にタイマーが合流した更新は、
    // グラントが捨てられた後に初めて失敗しうるもので、その一時エラーハンドラーがリトライを要求してくる。
    rig.scheduleRenewal(true);
    expect(rig.renewTimer()).toBeUndefined();
    const timerError = await vi.advanceTimersByTimeAsync(600).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(timerError).toBeUndefined();
    rig.releaseAcquire();
    await renewal;
    expect(rig.authority.currentActivation!.renewalSeq).toBe(1);
    expect(rig.renewTimer()).toBeDefined();
  }

  // 【補足】503 による更新リトライが仕掛けられた後に再取得へ進むケースで、acquire 保留中に
  // タイマーが残らない（＝グラント無しでの更新による例外が起きない）ことを検証。
  it('leaves no renewal timer armed while the acquire that replaces a lapsed grant is held, after a renewal retry was armed', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({
      holdAcquires: true,
      refuseRenewal: true,
      refusalStatus: 503,
    });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.observed.refusedRenewals).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // The timer started this renewal, so the 503 schedules a retry before
      // reacquireWriter resumes. After a wall-clock step back the lapsed
      // lease looks live, so that retry is armed, 500 ms out (1000 ms left
      // on the lease, less 500). The refusal did not move the lease, so the
      // grant is still dropped for an acquire. The fake Store's 300 s leases
      // put the clock far past the request's own 30 s retry budget, so the
      // request gives up on the 503 at once instead of retrying it.
      // この更新はタイマーが開始したものなので、503 は reacquireWriter が再開する前にリトライを予約する。
      // 壁時計が巻き戻ると失効リースが有効に見えるので、そのリトライは 500ms 先に仕掛けられる
      // （リース残り 1000ms から 500 を引いた値）。拒否はリースを前進させていないので、グラントはやはり
      // acquire のために捨てられる。偽 Store のリースは 300 秒なので時計はリクエスト自身の 30 秒の
      // リトライ予算をはるかに超えており、リクエストは 503 をリトライせず即座に諦める。
      vi.setSystemTime(rig.observed.bootLeaseUntil - 1000);
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.armed.retries).toBe(1);
      await expectNoRenewalWhileAcquireHeld(rig, renewal);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】更新は成功したが、返ってきたリースが失効済みリースより前に終わる（前進していない）ケースで、
  // 同様に acquire 保留中にタイマーが残らないことを検証。
  it('leaves no renewal timer armed while the acquire that replaces a lapsed grant is held, after a renewal answered with an earlier lease', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      // The wall clock steps back a second just before the scheduled
      // renewal, so the fake Store renews to a lease that ends before the
      // boot lease; its answer is held. (A real Store keeps the later of the
      // two and answers with the boot lease itself. Either way the lease
      // does not move past the lapsed one.)
      // スケジュールされた更新の直前に壁時計が 1 秒巻き戻るので、偽 Store は起動時リースより前に終わる
      // リースへ更新し、その応答は保留される。（本物の Store は両者の遅い方を保持し、起動時リースそのものを
      // 返す。どちらにせよリースは失効済みリースを越えて前進しない。）
      vi.setSystemTime(Date.now() - 1000);
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      expect(rig.observed.renewedLeaseUntil).toBeLessThan(
        rig.observed.bootLeaseUntil,
      );
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // After another step back the renewed lease looks live when its
      // answer arrives, so the renewal arms the next one, 500 ms out (1000
      // ms left on the lease, less 500). That lease did not move past the
      // lapsed one, so the grant is still dropped for an acquire.
      // もう一度巻き戻すと、応答が届いた時点で更新後リースが有効に見えるので、更新処理は次の更新を
      // 500ms 先に仕掛ける（リース残り 1000ms から 500 を引いた値）。そのリースは失効済みリースを越えて
      // いないので、グラントはやはり acquire のために捨てられる。
      vi.setSystemTime(rig.observed.renewedLeaseUntil - 1000);
      const armedBefore = rig.armed.timers;
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.armed.timers - armedBefore).toBe(1);
      expect(rig.armed.retries).toBe(0);
      await expectNoRenewalWhileAcquireHeld(rig, renewal);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】更新後リースは前進したが、応答到着とほぼ同時（残り 1ms）に終わってしまうケース。
  // afterNextArm でタイマー設定直後に時計を 1ms 進め、ちょうど失効する境界を作っている。
  it('leaves no renewal timer armed while the acquire that replaces a lapsed grant is held, after a renewed lease ended as its answer arrived', async () => {
    vi.useFakeTimers();
    const rig = await bootWithHeldRenewalAnswer({ holdAcquires: true });
    let renewal: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(rig.server.renewCount).toBe(1);
      vi.setSystemTime(rig.observed.bootLeaseUntil + 1);
      renewal = rig.authority.renewActivation({ leaseDurationMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.reacquire).toHaveBeenCalledTimes(1);
      // The renewed lease moved past the lapsed one and has 1 ms left when
      // its answer arms the next renewal, 250 ms out (the floor). The clock,
      // moving only forward, crosses that millisecond before reacquireWriter
      // checks the lease, so it has lapsed and the grant is dropped for an
      // acquire.
      // 更新後リースは失効済みリースを越えて前進しており、その応答が次の更新を仕掛ける時点で残り 1ms。
      // 次の更新は 250ms 先（下限値）に仕掛けられる。時計は前にしか進まず、reacquireWriter がリースを
      // 確認する前にその 1ms を越えるので、リースは失効しており、グラントは acquire のために捨てられる。
      expect(rig.observed.renewedLeaseUntil).toBeGreaterThan(
        rig.observed.bootLeaseUntil,
      );
      vi.setSystemTime(rig.observed.renewedLeaseUntil - 1);
      rig.afterNextArm(() => vi.setSystemTime(rig.observed.renewedLeaseUntil));
      const armedBefore = rig.armed.timers;
      rig.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(rig.armed.timers - armedBefore).toBe(1);
      expect(rig.armed.retries).toBe(0);
      await expectNoRenewalWhileAcquireHeld(rig, renewal);
    } finally {
      rig.release();
      rig.releaseAcquire();
      await renewal?.catch(() => undefined);
      await rig.stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】ホスト型ハーネスの所有権解放（quiesce-ownership → release-ownership）の検証。
  // quiesce がライター束縛付きで送られること、release の応答が失われた後は書き込み不可になり、
  // 全く同じ（凍結された）リクエストで再試行すると成功すること、その間に acquire や seal をしないこと、
  // operationId を変えた再試行は「identity changed」で拒否されることを確認する。
  it('retries the frozen ownership release after a lost acknowledgement without reacquiring', async () => {
    const server = new FakeManagedSessionStore();
    const attempts: Array<Record<string, unknown>> = [];
    const quiesces: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/writers:quiesce-ownership')) {
        quiesces.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return jsonResponse({ state: 'QUIESCING' });
      }
      if (!requestUrl(input).endsWith('/writers:release-ownership'))
        return server.fetch(input, init);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      attempts.push(body);
      server.state = 'SEALED';
      if (attempts.length === 1)
        throw new TypeError('Lost release acknowledgement');
      return jsonResponse({
        format: 'qwen-hosted-harness-release/1',
        state: 'RELEASED',
        ...SESSION_KEY,
        operationId: body['operationId'],
        instanceId: body['instanceId'],
        bootId: body['bootId'],
        placementEpoch: body['placementEpoch'],
        writerGeneration: body['writerGeneration'],
        journalRevision: body['journalRevision'],
        commitProof: body['commitProof'],
        committedSequence: (
          body['commitProof'] as { lastCommitSequence: number }
        ).lastCommitSequence,
      });
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await stores.quiesceOwnership({
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
      });
      expect(quiesces).toEqual([
        {
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
          instanceId: 'pod-a',
          bootId: 'harness-a',
          placementEpoch: 1,
        },
      ]);
      await authority.releaseActivation();
      const request = {
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
        operationId: randomUUID(),
        commitProof: authority.commitProof,
      };
      const acquisitions = server.fetch.mock.calls.filter(([url]) =>
        requestUrl(url).endsWith('/writers:acquire'),
      ).length;
      await expect(stores.releaseOwnership(request)).rejects.toThrow(
        'Lost release acknowledgement',
      );
      await expect(stores.assertWritable()).rejects.toThrow(
        'ownership release',
      );
      const receipt = await stores.releaseOwnership(request);
      expect(receipt.state).toBe('RELEASED');
      expect(attempts[1]).toEqual(attempts[0]);
      expect(
        server.fetch.mock.calls.filter(([url]) =>
          requestUrl(url).endsWith('/writers:acquire'),
        ).length,
      ).toBe(acquisitions);
      expect(server.sealCount).toBe(0);
      await expect(
        stores.releaseOwnership({ ...request, operationId: randomUUID() }),
      ).rejects.toThrow('identity changed');
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】suspensionPlacementRelease 能力があるサーバーでは、wake 付きの seal（close）の後でも
  // 保持しているグラントで配置（placement）の解放ができることを検証。
  it('releases a quiesced placement with the retained grant after a wake seal', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.suspensionPlacementRelease = true;
    const releases: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/writers:quiesce-ownership')) {
        return jsonResponse({ state: 'QUIESCING' });
      }
      if (requestUrl(input).endsWith('/writers:release-ownership')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        releases.push(body);
        return jsonResponse({
          format: 'qwen-hosted-harness-release/1',
          state: 'RELEASED',
          ...SESSION_KEY,
          operationId: body['operationId'],
          instanceId: body['instanceId'],
          bootId: body['bootId'],
          placementEpoch: body['placementEpoch'],
          writerGeneration: body['writerGeneration'],
          journalRevision: body['journalRevision'],
          commitProof: body['commitProof'],
          committedSequence: (
            body['commitProof'] as { lastCommitSequence: number }
          ).lastCommitSequence,
        });
      }
      return server.fetch(input, init);
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      expect(stores.supportsSuspensionPlacementRelease()).toBe(true);
      await stores.quiesceOwnership({
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
      });
      await authority.releaseActivation();
      await authority.close({ pending: false, dueAt: 0 });
      const receipt = await stores.releaseOwnership({
        instanceId: 'pod-a',
        bootId: 'harness-a',
        placementEpoch: 1,
        operationId: randomUUID(),
        commitProof: authority.commitProof,
      });

      expect(receipt.state).toBe('RELEASED');
      expect(releases).toHaveLength(1);
      expect(server.sealCount).toBe(1);
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】CSI 退役（original CSI release）の準備の検証。送信中のアクティベーション更新コミットを
  // ゲートで止めた状態で prepareOriginalCsiRelease() を呼ぶと、新たな更新は「admission is closed」で拒否され、
  // 進行中の更新の完了を待ってから release 用のコミット本文を 1 つだけ組み立てる（HTTP 送信も追記もしない）。
  // 準備結果は何度呼んでも同一で、release イベントの expiresAt は更新後の値、境界リソースの内容も整合し、
  // 以降は通常の書き込み・close が「最終境界を所有している」として拒否されることを確認する。
  it('joins the queued original renewal and stages one exact release without HTTP or append', async () => {
    const server = new FakeManagedSessionStore();
    let enterRenewal!: () => void;
    let finishRenewal!: () => void;
    const entered = new Promise<void>((resolve) => {
      enterRenewal = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (
        requestUrl(input).endsWith('/transactions:commit') &&
        JSON.parse(String(init?.body)).operation === 'renewActivation'
      ) {
        enterRenewal();
        await gate;
      }
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      const renewal = authority.renewActivation({ leaseDurationMs: 90_000 });
      await entered;
      const preparation = authority.prepareOriginalCsiRelease();
      await expect(
        authority.renewActivation({ leaseDurationMs: 60_000 }),
      ).rejects.toThrow('admission is closed');
      finishRenewal();
      const renewed = await renewal;
      const records = await preparation;
      await stores.csiRetirement.joinWriter();
      const count = fetchFn.mock.calls.length;
      const commits = server.commits.length;
      const prepared = await stores.csiRetirement.prepare(records);
      expect(await authority.prepareOriginalCsiRelease()).toBe(records);
      expect(await stores.csiRetirement.prepare(records)).toEqual(prepared);
      expect(fetchFn).toHaveBeenCalledTimes(count);
      expect(server.commits).toHaveLength(commits);
      expect(authority.currentActivation).toEqual(renewed);
      const bytes = Buffer.from(prepared.commitBodyBase64, 'base64');
      expect(prepared.preparedCommitSha256).toBe(
        createHash('sha256').update(bytes).digest('hex'),
      );
      const body = JSON.parse(bytes.toString('utf8'));
      const lines = Buffer.from(body.recordBytesBase64, 'base64')
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(body).toMatchObject({
        operation: 'releaseActivation',
        writerGeneration: 1,
        activationEpoch: 1,
        expectedCommittedSequence: authority.committedSequence,
        latestCheckpointResourceId: null,
        recordCount: 2,
        eventCount: 1,
      });
      expect(lines[0].managedSession.payload.expiresAt).toBe(
        renewed!.expiresAt,
      );
      expect(lines[1].parentUuid).toBe(lines[0].uuid);
      expect(body.resources).toHaveLength(1);
      const boundary = JSON.parse(
        Buffer.from(body.resources[0].bytesBase64, 'base64').toString('utf8'),
      );
      expect(boundary).toMatchObject({
        committedSequence: authority.committedSequence,
        lastRecordUuid: lines[0].parentUuid,
      });
      await expect(stores.assertWritable()).rejects.toThrow(
        'writer renewal is closed',
      );
      await expect(authority.close()).rejects.toThrow(
        'owns the final boundary',
      );
      await expect(stores.close()).rejects.toThrow('owns the final boundary');
      expect(server.sealCount).toBe(0);
    } finally {
      finishRenewal();
      await stores.stopLocal();
    }
  });

  // 【補足】csiRetirement.joinWriter() が、送信中のライター・リース更新（/writers:renew）の完了を待って
  // 合流し、グラントを無効化せず、その後の更新も再スケジュールしない（5 秒進めても更新は 1 回のまま）ことを検証。
  it('joins the actual writer renewal successfully without disabling its grant or rescheduling', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (requestUrl(input).endsWith('/writers:renew')) await gate;
      return response;
    });
    const { stores, authority } = await bootOriginalCsiAuthority(
      server,
      fetchFn,
    );
    try {
      await vi.advanceTimersByTimeAsync(500);
      let joined = false;
      const pending = stores.csiRetirement.joinWriter().then(() => {
        joined = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(joined).toBe(false);
      finishRenewal();
      await pending;
      const records = await authority.prepareOriginalCsiRelease();
      await expect(
        stores.csiRetirement.prepare(records),
      ).resolves.toHaveProperty('commitBodyBase64');
      await vi.advanceTimersByTimeAsync(5000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(1);
      expect(server.sealCount).toBe(0);
    } finally {
      finishRenewal();
      await stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】スケジュール済みの更新が失敗し、その Promise が「実行中スロット」から外れた後でも、
  // joinWriter() がその失敗を保持して HttpError として報告する（成功扱いしない）ことを検証。
  it('retains a failed scheduled writer renewal after its promise leaves the active slot', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>((input, init) =>
      requestUrl(input).endsWith('/writers:renew')
        ? Promise.resolve(jsonResponse({ code: 'renewal_refused' }, 409))
        : server.fetch(input, init),
    );
    const { stores } = await bootOriginalCsiAuthority(server, fetchFn);
    try {
      await vi.advanceTimersByTimeAsync(500);
      await expect(stores.csiRetirement.joinWriter()).rejects.toBeInstanceOf(
        ManagedSessionStoreHttpError,
      );
      expect(server.sealCount).toBe(0);
    } finally {
      await stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】CSI アプリケーション退役の complete() は、状態取得（GET csi-retirement）で既に CUT 段階と分かれば
  // finalize だけを送り、ライター取得も準備もせずに DRAINED まで進めることを検証。
  // 退役は SETTLING → FROZEN → CUT → DRAINED の段階を progressVersion 1〜4 で進む。
  it('retries a saved cut through read-only status without acquiring or preparing a writer', async () => {
    const retirementId = randomUUID();
    const status = {
      format: 'qwen-csi-application-retirement/1',
      retirementId,
      stage: 'CUT',
      progressVersion: 3,
      frozenRequestSha256: 'a'.repeat(64),
      cutSha256: 'b'.repeat(64),
      finalizeReceiptSha256: null,
    };
    const fetchFn = vi.fn<typeof fetch>(async (input) =>
      jsonResponse(
        requestUrl(input).includes('/csi-retirement:finalize')
          ? {
              ...status,
              stage: 'DRAINED',
              progressVersion: 4,
              finalizeReceiptSha256: 'c'.repeat(64),
            }
          : status,
      ),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await expect(
        stores.csiRetirement.complete(retirementId),
      ).resolves.toMatchObject({ stage: 'DRAINED' });
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(
        fetchFn.mock.calls.map(([input]) =>
          new URL(requestUrl(input)).pathname.split('/').at(-1),
        ),
      ).toEqual(['csi-retirement', 'csi-retirement:finalize']);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    ['FROZEN', 'CUT', 'frozenRequestSha256'],
    ['FROZEN', 'DRAINED', 'frozenRequestSha256'],
    ['CUT', 'DRAINED', 'frozenRequestSha256'],
    ['CUT', 'DRAINED', 'cutSha256'],
    // 【補足】段階を進めた応答で、保存済みのハッシュ（frozenRequestSha256 / cutSha256）が
    // 変わっていたら「saved progress が変わった」として拒否することを検証（改ざん・取り違え検出）。
  ])(
    'refuses %s → %s when the saved %s changes',
    async (initialStage, nextStage, changedField) => {
      const retirementId = randomUUID();
      const initial = {
        format: 'qwen-csi-application-retirement/1',
        retirementId,
        stage: initialStage,
        progressVersion: initialStage === 'FROZEN' ? 2 : 3,
        frozenRequestSha256: 'a'.repeat(64),
        cutSha256: initialStage === 'FROZEN' ? null : 'b'.repeat(64),
        finalizeReceiptSha256: null,
      };
      const next = {
        ...initial,
        stage: nextStage,
        progressVersion: nextStage === 'CUT' ? 3 : 4,
        cutSha256: 'b'.repeat(64),
        finalizeReceiptSha256: nextStage === 'DRAINED' ? 'c'.repeat(64) : null,
        [changedField]: 'd'.repeat(64),
      };
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        jsonResponse(
          init?.method === 'GET'
            ? initial
            : requestUrl(input).includes('/csi-retirement:cut')
              ? next
              : {
                  ...next,
                  stage: 'DRAINED',
                  progressVersion: 4,
                  finalizeReceiptSha256: 'c'.repeat(64),
                },
        ),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).rejects.toThrow('status changed its saved progress');
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(fetchFn.mock.calls.map(([, init]) => init?.method)).toEqual([
          'GET',
          'POST',
        ]);
        expect(requestUrl(fetchFn.mock.calls[1]![0])).toContain(
          initialStage === 'FROZEN'
            ? '/csi-retirement:cut'
            : '/csi-retirement:finalize',
        );
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // 【補足】cut の応答は正しくても、最後の finalize 応答でハッシュが変わっていれば拒否することを検証。
  // また cut / finalize リクエストが、それまでに確認したハッシュを本文に載せて送ることも確認する。
  it.each(['frozenRequestSha256', 'cutSha256'])(
    'refuses a final %s change after a matching cut response',
    async (changedField) => {
      const retirementId = randomUUID();
      const frozen = {
        format: 'qwen-csi-application-retirement/1',
        retirementId,
        stage: 'FROZEN',
        progressVersion: 2,
        frozenRequestSha256: 'a'.repeat(64),
        cutSha256: null,
        finalizeReceiptSha256: null,
      };
      const cut = {
        ...frozen,
        stage: 'CUT',
        progressVersion: 3,
        cutSha256: 'b'.repeat(64),
      };
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        jsonResponse(
          init?.method === 'GET'
            ? frozen
            : requestUrl(input).includes('/csi-retirement:cut')
              ? cut
              : {
                  ...cut,
                  stage: 'DRAINED',
                  progressVersion: 4,
                  finalizeReceiptSha256: 'c'.repeat(64),
                  [changedField]: 'd'.repeat(64),
                },
        ),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).rejects.toThrow('status changed its saved progress');
        expect(fetchFn).toHaveBeenCalledTimes(3);
        expect(
          JSON.parse(String(fetchFn.mock.calls[1]![1]?.body)),
        ).toMatchObject({
          frozenRequestSha256: 'a'.repeat(64),
        });
        expect(
          JSON.parse(String(fetchFn.mock.calls[2]![1]?.body)),
        ).toMatchObject({
          cutSha256: 'b'.repeat(64),
        });
      } finally {
        await stores.stopLocal();
      }
    },
  );

  it.each([
    { stages: ['FROZEN', 'CUT', 'DRAINED'] },
    { stages: ['FROZEN', 'DRAINED'] },
    { stages: ['DRAINED'] },
    // 【補足】現在の段階（FROZEN / CUT 済み / DRAINED 済み）に応じて、必要な残りのコマンドだけを送り、
    // ライターを取得せずに DRAINED まで完了させることを検証。`$stages` はオブジェクト引数の値をタイトルに埋め込む記法。
  ])(
    'completes matching $stages without acquiring a writer',
    async ({ stages }) => {
      const retirementId = randomUUID();
      let index = 0;
      const fetchFn = vi.fn<typeof fetch>(async () => {
        const stage = stages[index++];
        return jsonResponse({
          format: 'qwen-csi-application-retirement/1',
          retirementId,
          stage,
          progressVersion:
            ['SETTLING', 'FROZEN', 'CUT', 'DRAINED'].indexOf(stage!) + 1,
          frozenRequestSha256: 'a'.repeat(64),
          cutSha256: stage === 'FROZEN' ? null : 'b'.repeat(64),
          finalizeReceiptSha256: stage === 'DRAINED' ? 'c'.repeat(64) : null,
        });
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).resolves.toEqual({
          format: 'qwen-csi-application-retirement/1',
          retirementId,
          stage: 'DRAINED',
          progressVersion: 4,
          frozenRequestSha256: 'a'.repeat(64),
          cutSha256: 'b'.repeat(64),
          finalizeReceiptSha256: 'c'.repeat(64),
        });
        expect(fetchFn).toHaveBeenCalledTimes(stages.length);
        expect(
          fetchFn.mock.calls.map(([input]) =>
            new URL(requestUrl(input)).pathname.split('/').at(-1),
          ),
        ).toEqual(
          stages.length === 3
            ? [
                'csi-retirement',
                'csi-retirement:cut',
                'csi-retirement:finalize',
              ]
            : stages.length === 2
              ? ['csi-retirement', 'csi-retirement:cut']
              : ['csi-retirement'],
        );
        expect(fetchFn.mock.calls[0]![1]?.method).toBe('GET');
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // 【補足】コマンドの応答で段階が後退（FROZEN → SETTLING）した場合、次のコマンドを送る前に拒否することを検証。
  it('refuses backwards progress before another retirement command', async () => {
    const retirementId = randomUUID();
    const frozen = {
      format: 'qwen-csi-application-retirement/1',
      retirementId,
      stage: 'FROZEN',
      progressVersion: 2,
      frozenRequestSha256: 'a'.repeat(64),
      cutSha256: null,
      finalizeReceiptSha256: null,
    };
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) =>
      jsonResponse(
        init?.method === 'GET'
          ? frozen
          : {
              ...frozen,
              stage: 'SETTLING',
              progressVersion: 1,
              frozenRequestSha256: null,
            },
      ),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await expect(stores.csiRetirement.complete(retirementId)).rejects.toThrow(
        'status changed its saved progress',
      );
      expect(fetchFn).toHaveBeenCalledTimes(2);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    ['SETTLING', 2],
    ['FROZEN', 1],
    ['CUT', 4],
    ['DRAINED', 3],
    // 【補足】段階と progressVersion が対応しない（不完全な）状態応答は、何も進めずに GET 1 回だけで拒否することを検証。
  ])(
    'refuses %s status at progress version %s before advancing',
    async (stage, progressVersion) => {
      const retirementId = randomUUID();
      const fetchFn = vi.fn<typeof fetch>(async () =>
        jsonResponse({
          format: 'qwen-csi-application-retirement/1',
          retirementId,
          stage,
          progressVersion,
          frozenRequestSha256: stage === 'SETTLING' ? null : 'a'.repeat(64),
          cutSha256: ['CUT', 'DRAINED'].includes(stage) ? 'b'.repeat(64) : null,
          finalizeReceiptSha256: stage === 'DRAINED' ? 'c'.repeat(64) : null,
        }),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        await expect(
          stores.csiRetirement.complete(retirementId),
        ).rejects.toThrow('progress is incomplete');
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(fetchFn.mock.calls[0][1]?.method).toBe('GET');
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // 【補足】HTTP ストアを作り、定義とルートスナップショットを公開して openManagedSession() で
  // 新規セッションを開く起動ヘルパー。allowInsecureHttp: true で非ループバックの http URL を許可している。
  // requestTimeoutMs を渡すとリクエストごとのタイムアウトを変えられる（タイムアウト系テスト用）。
  async function bootStoresAndSession(
    server: FakeManagedSessionStore,
    requestTimeoutMs?: number,
  ): Promise<{
    stores: ReturnType<typeof createHttpManagedSessionStores>;
    session: Awaited<ReturnType<typeof openManagedSession>>;
  }> {
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });
    return { stores, session };
  }

  // 【補足】サスペンド（中断）時の seal に、次回起床（wake）の情報（リビジョン・pending・dueAt）を
  // 刻印することを検証。supportsWakeDispatch() はサーバーのグラント能力をそのまま反映する。
  it.each([false, true])(
    'stamps a clean suspension seal with its wake projection (wakeDispatch=%s)',
    async (wakeDispatch) => {
      const server = new FakeManagedSessionStore();
      server.wakeDispatch = wakeDispatch;
      const { stores, session } = await bootStoresAndSession(server);
      expect(stores.supportsWakeDispatch()).toBe(wakeDispatch);
      await session.authority.close({ pending: true, dueAt: 1234 });
      expect(server.sealBodies.at(-1)?.['wake']).toEqual({
        revision: server.storedTransactions.length,
        pending: true,
        dueAt: 1234,
      });
    },
  );

  // 【補足】actionParking 能力がある場合、承認待ちなどで「駐車（park）」したターンの証明書
  // （promptId・wakeAt・approvalRevision）が seal の wake に載ることを検証。
  it('carries the action-parking capability and seal certificate', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.actionParking = true;
    const { stores, session } = await bootStoresAndSession(server);
    expect(stores.supportsActionParking()).toBe(true);
    await session.authority.close({
      pending: false,
      dueAt: 0,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345, approvalRevision: 7 },
    });
    expect(server.sealBodies.at(-1)?.['wake']).toEqual({
      revision: server.storedTransactions.length,
      pending: false,
      dueAt: 0,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345, approvalRevision: 7 },
    });
  });

  // 【補足】backgroundActionParking 能力は後から（次の更新 assertWritable() で）有効になり、
  // バックグラウンド保持（backgroundHeld）と駐車証明書を同時に seal に載せられることを検証。
  it('carries a park certificate beside a background hold', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.actionParking = true;
    const { stores, session } = await bootStoresAndSession(server);
    expect(stores.supportsBackgroundActionParking()).toBe(false);
    server.backgroundActionParking = true;
    await stores.assertWritable();
    expect(stores.supportsBackgroundActionParking()).toBe(true);
    await session.authority.close({
      pending: false,
      dueAt: 0,
      backgroundHeld: true,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345 },
    });
    expect(server.sealBodies.at(-1)?.['wake']).toEqual({
      revision: server.storedTransactions.length,
      pending: false,
      dueAt: 0,
      backgroundHeld: true,
      parkedTurn: { promptId: 'prompt-1', wakeAt: 2345 },
    });
  });

  // 【補足】wake によって開始されたターン（owner: 'wake'）の駐車証明書が、wake のクレーム
  // （pending: true, dueAt）と一緒に seal に載ることを検証。wakeActionParking 能力が必要。
  it("carries a wake-started Turn's park certificate with its wake claim", async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    server.actionParking = true;
    const { stores, session } = await bootStoresAndSession(server);
    expect(stores.supportsWakeActionParking()).toBe(false);
    server.wakeActionParking = true;
    await stores.assertWritable();
    expect(stores.supportsWakeActionParking()).toBe(true);
    await session.authority.close({
      pending: true,
      dueAt: 2345,
      parkedTurn: {
        promptId: 'monitor-1:notify:1',
        wakeAt: 2345,
        owner: 'wake',
      },
    });
    expect(server.sealBodies.at(-1)?.['wake']).toEqual({
      revision: server.storedTransactions.length,
      pending: true,
      dueAt: 2345,
      parkedTurn: {
        promptId: 'monitor-1:notify:1',
        wakeAt: 2345,
        owner: 'wake',
      },
    });
  });

  // 【補足】引数なしの通常の close() では、seal 本文に wake フィールドを付けないことを検証。
  it('sends no wake stamp on a bare seal', async () => {
    const server = new FakeManagedSessionStore();
    server.wakeDispatch = true;
    const { session } = await bootStoresAndSession(server);
    await session.authority.close();
    expect(server.sealBodies.at(-1)).not.toHaveProperty('wake');
  });

  // 【補足】能力フラグは起動時に固定ではなく、通常のリース更新のたびにグラント応答から更新される
  // （有効化も無効化も反映される）ことを検証。サーバーのローリング更新に追従するため。
  it('refreshes grant capabilities on every ordinary writer renewal', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsWakeDispatch()).toBe(false);
      expect(stores.supportsActionParking()).toBe(false);
      server.wakeDispatch = true;
      server.actionParking = true;
      await stores.assertWritable();
      expect(stores.supportsWakeDispatch()).toBe(true);
      expect(stores.supportsActionParking()).toBe(true);
      server.wakeDispatch = false;
      server.actionParking = false;
      await stores.assertWritable();
      expect(stores.supportsWakeDispatch()).toBe(false);
      expect(stores.supportsActionParking()).toBe(false);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  // 【補足】suspensionPlacementRelease 能力も同様にグラント更新ごとに反映されることを検証。
  it('refreshes the suspension placement-release capability with the grant', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsSuspensionPlacementRelease()).toBe(false);
      server.suspensionPlacementRelease = true;
      await stores.assertWritable();
      expect(stores.supportsSuspensionPlacementRelease()).toBe(true);
      server.suspensionPlacementRelease = false;
      await stores.assertWritable();
      expect(stores.supportsSuspensionPlacementRelease()).toBe(false);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  // 【補足】アクティベーション更新（/writers:renew に activation 同乗）の応答からも能力が更新されることを検証。
  it('refreshes the wake-dispatch capability on an activation renewal', async () => {
    const server = new FakeManagedSessionStore();
    server.activationLeaseRenewal = true;
    const { stores, authority } = await bootOriginalCsiAuthority(server);
    try {
      expect(stores.supportsWakeDispatch()).toBe(false);
      expect(stores.supportsActionParking()).toBe(false);
      server.wakeDispatch = true;
      server.actionParking = true;
      await authority.renewActivation({ leaseDurationMs: 60_000 });
      expect(stores.supportsWakeDispatch()).toBe(true);
      expect(stores.supportsActionParking()).toBe(true);
    } finally {
      await stores.stopLocal();
    }
  });

  // 【補足】モデル診断（model statistics）を有効にしたセッションで、ターン内のメイン試行
  // （model.attempt）が HTTP ストア経由でコミットされ、output_committed 状態になることを検証。
  it('commits model statistics', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsModelDiagnostics()).toBe(true);
      await enableManagedSessionDiagnostics(session);
      await new ManagedHookActivationController(session).runTurn(
        'diagnostics-turn',
        async (scope) => {
          const complete = await scope.beginMainAttempt('model');
          await complete(true, []);
        },
      );
      const event = session.authority.lastEventOfKind('model.attempt')!;
      expect(event.payload['state']).toBe('output_committed');
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  // 【補足】実行診断（execution diagnostics）を有効にすると、関数呼び出しを含むアシスタント・メッセージの
  // コミットイベントに diagnosticsRef（診断リソースへの参照）が付くことを検証。
  it('commits execution diagnostics', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      expect(stores.supportsExecutionDiagnostics()).toBe(true);
      await enableManagedExecutionDiagnostics(session);
      const record = {
        uuid: 'activity-request',
        parentUuid: null,
        sessionId: SESSION_KEY.sessionId,
        timestamp: new Date().toISOString(),
        type: 'assistant' as const,
        cwd: '/workspace',
        version: 'test',
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call', name: 'read_file', args: {} } },
          ],
        },
      };
      await session.sink.write(record);
      expect(
        session.authority.lastEventOfKind('message.committed')?.payload[
          'diagnosticsRef'
        ],
      ).toBeDefined();
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  // 【補足】診断コミットを含むセッションを閉じた後、同じサーバーで新たに起動（コールドリストア）しても
  // 診断を再有効化でき、続けてメッセージを書き込めることを検証。
  it('continues writing and cold restores after diagnostics commits', async () => {
    const server = new FakeManagedSessionStore();
    const first = await bootStoresAndSession(server);
    try {
      await enableManagedSessionDiagnostics(first.session);
      await new ManagedHookActivationController(first.session).runTurn(
        'diagnostics-before-promotion',
        async (scope) => {
          const complete = await scope.beginMainAttempt('model');
          await complete(true, []);
        },
      );
      await appendMessage(
        first.session,
        1,
        await first.session.resources.publish('managed-message', MESSAGE_BODY),
      );
    } finally {
      await first.session.close().catch(() => undefined);
    }
    const second = await bootStoresAndSession(server);
    try {
      await enableManagedSessionDiagnostics(second.session);
      expect(second.stores.supportsModelDiagnostics()).toBe(true);
      await appendMessage(
        second.session,
        2,
        await second.session.resources.publish('managed-message', MESSAGE_BODY),
      );
      expect(
        second.session.authority.lastEventOfKind('message.committed')?.payload[
          'messageId'
        ],
      ).toBe('m-2');
    } finally {
      await second.session.close();
    }
  });

  // 【補足】範囲指定のアシスタント・メッセージ撤回（message.retracted / assistantRetract）が
  // ちょうど 1 コミットとしてストアに送られることを検証。
  it('commits a bounded retraction through the recovery commit route', async () => {
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const before = server.commits.length;
      await session.authority.appendExecutionEvent(
        {
          operation: 'assistantRetract',
          commandId: 'bounded',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'bounded',
          sessionKey: SESSION_KEY,
          kind: 'message.retracted',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          payload: {
            messageId: 'message',
            turnId: 'turn',
            fromSequence: 1,
            sourceBootId: 'boot',
            sourceEventEpoch: 'epoch',
            throughSequence: 1,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      expect(server.commits.length).toBe(before + 1);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  // A committed message body must be the reader-facing record the cold
  // projection will replay: the commit-time fence refuses anything else.
  // コミットされるメッセージ本文は、コールド・プロジェクション（cold projection）が再生する
  // 読み手向けレコードそのものでなければならない。コミット時のフェンスはそれ以外を拒否する。
  const MESSAGE_BODY = Buffer.from(
    JSON.stringify({
      uuid: 'rec-message-1',
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-09-01T10:00:00.000Z',
      type: 'user',
      cwd: '/workspace',
      version: 'test',
      message: { role: 'user', parts: [{ text: 'hi' }] },
    }),
    'utf8',
  );

  // 【補足】index 番目のユーザーメッセージ（message.committed イベント）を追記するヘルパー。
  // 第 2 引数のコールバックは、オーソリティが割り当てたシーケンス番号を受け取ってイベントを組み立てる。
  // parentMessageId で直前のメッセージに連結し、会話の鎖を作る。
  async function appendMessage(
    session: Awaited<ReturnType<typeof openManagedSession>>,
    index: number,
    contentRef: ManagedSessionDurableRef,
    operation = 'message.commit',
  ): Promise<void> {
    await session.authority.appendExecutionEvent(
      {
        operation,
        commandId: `m-${index}`,
        sessionKey: SESSION_KEY,
        contentDigest: 'e'.repeat(64),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `message:m-${index}`,
        sessionKey: SESSION_KEY,
        kind: 'message.committed',
        occurredAt: index,
        subject: {
          type: 'activation',
          scopeId: session.activation.activationId,
          activationId: session.activation.activationId,
          epoch: session.activation.epoch,
        },
        payload: {
          messageId: `m-${index}`,
          role: 'user',
          contentRef,
          parentMessageId: index === 1 ? null : `m-${index - 1}`,
        },
      }),
      {
        class: 'harness',
        activation: session.activation,
      },
    );
  }

  // 【補足】ツール公開（publication）の受領証検証が、managed-tool-publications のセッション別パスに
  // ライター資格情報付きの POST で送られること、許可されていないオーナーパスは送信前に拒否することを検証。
  it('verifies committed publication receipts with the scoped Session writer', async () => {
    const server = new FakeManagedSessionStore();
    const request = { executionCallId: 'execution-1', historyRevision: 7 };
    const verified = vi.fn();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        const url = new URL(requestUrl(input));
        if (!url.pathname.endsWith('/receipts/verify'))
          return server.fetch(input, init);
        verified();
        expect(url.pathname).toBe(
          `/internal/managed-tool-publications/v1/sessions/${SESSION_KEY.sessionId}/receipts/verify`,
        );
        expect(url.searchParams.get('workspaceId')).toBe(
          SESSION_KEY.workspaceId,
        );
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Qwen-Tenant-Id')).toBe(SESSION_KEY.tenantId);
        expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual(request);
        return jsonResponse(request);
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(
        stores.publication.request('/receipts/verify', request),
      ).resolves.toEqual(request);
      expect(verified).toHaveBeenCalledOnce();
      await expect(
        stores.publication.request('/receipts/other', request),
      ).rejects.toThrow('owner path is invalid');
    } finally {
      await stores.close();
    }
  });

  // 【補足】セキュリティ: トークンが平文で流れないよう、ループバック（127.x / localhost / ::1）以外への
  // http:// は allowInsecureHttp を明示しない限り生成時に拒否することを検証。
  // 127.example.com のような「127 で始まるだけの外部ホスト」も拒否される点が要注意。
  it('refuses plaintext http on non-loopback hosts without an opt-in', () => {
    const options = {
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: (async () => jsonResponse({})) as typeof fetch,
    };
    for (const baseUrl of [
      'http://session-store.test',
      'http://203.0.113.10:8080',
      'http://[fd00::1]:8080',
      'http://127.example.com:8080',
    ]) {
      expect(() =>
        createHttpManagedSessionStores({ ...options, baseUrl }),
      ).toThrow(/plaintext HTTP/);
    }
    for (const baseUrl of [
      'http://127.0.0.1:8080',
      'http://127.1:8080',
      'http://localhost:8080',
      'http://broker.localhost',
      'http://[::1]:8080',
      'https://broker.example.com',
    ]) {
      expect(() =>
        createHttpManagedSessionStores({ ...options, baseUrl }),
      ).not.toThrow();
    }
    expect(() =>
      createHttpManagedSessionStores({
        ...options,
        baseUrl: 'http://session-store.test',
        allowInsecureHttp: true,
      }),
    ).not.toThrow();
  });

  // 【補足】ライフサイクル操作（削除・クローズ等）の認可は、setLifecycleAuthority() で設定した
  // 操作 ID とクレーム世代をヘッダーに載せて lifecycle:authorize へ送り、解除後は通常の execution:authorize に
  // 戻ることを検証。どの場合もライター ID・世代の束縛は維持される。
  it('scopes lifecycle authorization to the current claim and preserves writer identity', async () => {
    const server = new FakeManagedSessionStore();
    const observed: Array<{
      path: string;
      claim: string | null;
      operation: string | null;
    }> = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'https://session-store.test',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        const url = new URL(requestUrl(input));
        if (!url.pathname.endsWith(':authorize'))
          return server.fetch(input, init);
        const headers = new Headers(init?.headers);
        expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
        expect(JSON.parse(String(init?.body))).toMatchObject({
          workspaceId: SESSION_KEY.workspaceId,
          writerId: 'harness-a',
          writerGeneration: 1,
        });
        observed.push({
          path: url.pathname.split('/').at(-1)!,
          claim: headers.get('X-Qwen-Lifecycle-Claim-Generation'),
          operation: headers.get('X-Qwen-Lifecycle-Operation-Id'),
        });
        return jsonResponse({});
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      stores.setLifecycleAuthority({
        operationId: 'delete-original',
        claimGeneration: 1,
      });
      await stores.authorizeLifecycle('delete');
      stores.setLifecycleAuthority({
        operationId: 'delete-original',
        claimGeneration: 2,
      });
      await stores.authorizeLifecycle();
      stores.setLifecycleAuthority();
      await stores.authorizeOrdinary();
      expect(observed).toEqual([
        {
          path: 'lifecycle:authorize',
          operation: 'delete-original',
          claim: '1',
        },
        {
          path: 'lifecycle:authorize',
          operation: 'delete-original',
          claim: '2',
        },
        { path: 'execution:authorize', operation: null, claim: null },
      ]);
    } finally {
      await stores.close();
    }
  });

  // 【補足】後始末（cleanup）の認可は、元のライターのリースが失効していても、封印済みでも、
  // 更新（renew）せずにそのままの世代で行えることを検証。一方 'delete' のような操作では更新が必要で、
  // 失効時は更新エラー、封印後は「writer is not active」で拒否される。
  // vi.useFakeTimers の toFake: ['Date'] は Date だけを偽装し、setTimeout 等は本物のまま使う指定。
  it('authorizes cleanup with the original expired or sealed writer without renewing it', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000, toFake: ['Date'] });
    const server = new FakeManagedSessionStore();
    const authorize = vi.fn();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'https://session-store.test',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        const path = new URL(requestUrl(input)).pathname;
        if (path.endsWith('/writers:renew'))
          throw new Error('Original writer lease expired');
        if (path.endsWith('/lifecycle:authorize')) {
          authorize();
          expect(JSON.parse(String(init?.body))).toEqual({
            workspaceId: SESSION_KEY.workspaceId,
            writerId: 'harness-a',
            writerGeneration: 1,
          });
          const headers = new Headers(init?.headers);
          expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(TOKEN_A);
          expect(headers.get('X-Qwen-Lifecycle-Operation-Id')).toBe(
            'delete-original',
          );
          expect(headers.get('X-Qwen-Lifecycle-Claim-Generation')).toBe('2');
          return jsonResponse({});
        }
        return server.fetch(input, init);
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      vi.setSystemTime(1_790_000_400_000);
      stores.setLifecycleAuthority({
        operationId: 'delete-original',
        claimGeneration: 2,
      });
      await stores.authorizeLifecycle();
      expect(authorize).toHaveBeenCalledTimes(1);
      await expect(stores.authorizeLifecycle('delete')).rejects.toThrow(
        'Original writer lease expired',
      );
      expect(authorize).toHaveBeenCalledTimes(1);
      await stores.close();
      await stores.authorizeLifecycle();
      expect(authorize).toHaveBeenCalledTimes(2);
      await expect(stores.authorizeLifecycle('delete')).rejects.toThrow(
        'writer is not active',
      );
      expect(authorize).toHaveBeenCalledTimes(2);
    } finally {
      await stores.close();
      vi.useRealTimers();
    }
  });

  it.each([
    ['ordinary', false],
    ['previous', false],
    ['same', false],
    ['ordinary', true],
    // 【補足】送信中の更新が古いクレーム（なし / 前世代 / 同世代）で行われている間にクレームが変わった場合、
    // 新しいクレームで改めて更新し直す（同じ世代なら合流するだけ）ことを検証。refused=true では
    // 新クレームでの更新がフェンスされ、その 409 が呼び出し元に届くことも確認する。
  ] as const)(
    'rechecks a changed claim after an in-flight %s renewal (refused=%s)',
    async (previous, refused) => {
      const server = new FakeManagedSessionStore();
      const claims: Array<string | null> = [];
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'https://session-store.test',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) => {
          if (requestUrl(input).endsWith('/writers:renew')) {
            const headers = new Headers(init?.headers);
            claims.push(headers.get('X-Qwen-Lifecycle-Claim-Generation'));
            if (claims.length === 1) await barrier;
            else if (refused)
              return jsonResponse(
                {
                  error: {
                    code: 'workspace_lifecycle_claim_fenced',
                    message: 'The lifecycle claim is fenced.',
                  },
                },
                409,
              );
          }
          return server.fetch(input, init);
        },
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        if (previous !== 'ordinary')
          stores.setLifecycleAuthority({
            operationId: 'delete',
            claimGeneration: previous === 'same' ? 2 : 1,
          });
        const old = stores.assertWritable();
        await vi.waitFor(() => expect(claims).toHaveLength(1));
        stores.setLifecycleAuthority({
          operationId: 'delete',
          claimGeneration: 2,
        });
        const current = stores.assertWritable();
        release();
        await old;
        if (refused)
          await expect(current).rejects.toMatchObject({
            status: 409,
            remoteCode: 'workspace_lifecycle_claim_fenced',
          });
        else await current;
        expect(claims).toEqual(
          previous === 'same'
            ? ['2']
            : [previous === 'ordinary' ? null : '1', '2'],
        );
      } finally {
        release();
        await stores.close();
      }
    },
  );

  // 【補足】送信中の通常更新がクレーム設定後にフェンスされても、ライフサイクル認可は新しいクレームで
  // 更新し直してから lifecycle:authorize を送ることを検証。
  it('renews under a newly set claim when the in-flight ordinary renewal is fenced', async () => {
    const server = new FakeManagedSessionStore();
    const claims: Array<string | null> = [];
    const authorized: Array<string | null> = [];
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'https://session-store.test',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (requestUrl(input).endsWith('/writers:renew')) {
          const headers = new Headers(init?.headers);
          claims.push(headers.get('X-Qwen-Lifecycle-Claim-Generation'));
          if (claims.length === 1) {
            await barrier;
            // The close was admitted while this ordinary renewal was in
            // flight, so the store fences it on arrival.
            // この通常更新の送信中に close が受理されたので、ストアは到着時にこれをフェンスする。
            return jsonResponse(
              {
                error: {
                  code: 'workspace_lifecycle_claim_fenced',
                  message: 'Workspace lifecycle recovery is blocked.',
                },
              },
              409,
            );
          }
        }
        if (requestUrl(input).endsWith('/lifecycle:authorize')) {
          const headers = new Headers(init?.headers);
          authorized.push(headers.get('X-Qwen-Lifecycle-Claim-Generation'));
          return jsonResponse({});
        }
        return server.fetch(input, init);
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const ordinary = stores.assertWritable();
      await vi.waitFor(() => expect(claims).toHaveLength(1));
      stores.setLifecycleAuthority({
        operationId: 'close',
        claimGeneration: 1,
      });
      const lifecycle = stores.authorizeLifecycle('close');
      release();
      await expect(ordinary).rejects.toMatchObject({
        status: 409,
        remoteCode: 'workspace_lifecycle_claim_fenced',
      });
      await lifecycle;
      expect(claims).toEqual([null, '1']);
      expect(authorized).toEqual(['1']);
    } finally {
      release();
      await stores.close();
    }
  });

  // 【補足】ツール結果リソース（toolResultResources）は、ジャーナルコミットを待たずに
  // /tool-results:publish へ即時公開されること（ライタートークン・世代付き、指定 resourceId を使用）を検証。
  // あわせて、通常のリソースストアでは種類ごとのインライン上限を超えても拒否せず OSS 外部化で保存できること、
  // toolResultResources がサポート外の kind やサイズ超過を拒否することも確認する。
  it('publishes bounded tool output immediately under the original writer grant', async () => {
    const server = new FakeManagedSessionStore();
    let publication: Record<string, unknown> | undefined;
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!requestUrl(input).endsWith('/tool-results:publish'))
          return server.fetch(input, init);
        expect(
          new Headers(init?.headers).get('X-Qwen-Managed-Writer-Token'),
        ).toBe(TOKEN_A);
        publication = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const { resourceId, kind, schemaVersion, byteLength, digest } =
          publication;
        return jsonResponse({
          resourceId,
          kind,
          schemaVersion,
          byteLength,
          digest,
        });
      },
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      const bytes = Buffer.alloc(1024 * 1024, 0x91);
      const ref = await stores.toolResultResources.publish(
        'managed-tool-result-content',
        bytes,
        'segment-id',
      );
      expect(publication).toMatchObject({
        resourceId: 'segment-id',
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        byteLength: bytes.length,
        bytesBase64: bytes.toString('base64'),
      });
      expect(ref.byteLength).toBe(bytes.length);
      expect(server.commits).toHaveLength(0);
      // Over-cap resources externalize over the OSS routes under the same
      // writer grant instead of rejecting; the cold reads below prove the
      // bytes landed server-side without a journal commit.
      // 上限を超えたリソースは拒否されず、同じライター・グラントの下で OSS ルート経由で外部化される。
      // 下のコールド読み取りは、ジャーナルコミット無しでバイトがサーバー側に届いたことを証明する。
      const ordinary = await stores.resourceStore.publish('ordinary', bytes);
      expect(ordinary.byteLength).toBe(bytes.length);
      expect((await stores.toolResultResources.read(ordinary)).byteLength).toBe(
        bytes.length,
      );
      const checkpoint = await stores.resourceStore.publish(
        'managed-checkpoint',
        Buffer.alloc(MANAGED_SESSION_LIMITS.maxEventBytes, 0x61),
      );
      expect((await stores.resourceStore.read(checkpoint)).byteLength).toBe(
        MANAGED_SESSION_LIMITS.maxEventBytes,
      );
      const oversizedCheckpoint = await stores.resourceStore.publish(
        'managed-checkpoint',
        Buffer.alloc(MANAGED_SESSION_LIMITS.maxEventBytes + 1),
      );
      expect(oversizedCheckpoint.byteLength).toBe(
        MANAGED_SESSION_LIMITS.maxEventBytes + 1,
      );
      expect(
        (await stores.toolResultResources.read(oversizedCheckpoint)).byteLength,
      ).toBe(MANAGED_SESSION_LIMITS.maxEventBytes + 1);
      const attachment = await stores.resourceStore.publish(
        'managed-input',
        Buffer.alloc(7 * 1024 * 1024, 0x61),
      );
      expect((await stores.resourceStore.read(attachment)).byteLength).toBe(
        7 * 1024 * 1024,
      );
      const oversizedInput = await stores.resourceStore.publish(
        'managed-input',
        Buffer.alloc(8 * 1024 * 1024 + 1),
      );
      expect(oversizedInput.byteLength).toBe(8 * 1024 * 1024 + 1);
      expect(
        (await stores.toolResultResources.read(oversizedInput)).byteLength,
      ).toBe(8 * 1024 * 1024 + 1);
      const snapshot = await stores.resourceStore.publish(
        'hosted-model-request',
        Buffer.alloc(9 * 1024 * 1024, 0x61),
      );
      expect((await stores.resourceStore.read(snapshot)).byteLength).toBe(
        9 * 1024 * 1024,
      );
      const oversizedSnapshot = await stores.resourceStore.publish(
        'hosted-model-request',
        Buffer.alloc(32 * 1024 * 1024 + 1),
      );
      expect(oversizedSnapshot.byteLength).toBe(32 * 1024 * 1024 + 1);
      expect(
        (await stores.toolResultResources.read(oversizedSnapshot)).byteLength,
      ).toBe(32 * 1024 * 1024 + 1);
      expect(server.commits).toHaveLength(0);
      await expect(
        stores.toolResultResources.publish('ordinary', bytes),
      ).rejects.toThrow('Unsupported');
      await expect(
        stores.toolResultResources.publish(
          'managed-tool-result-content',
          Buffer.alloc(bytes.length + 1),
        ),
      ).rejects.toThrow('Unsupported');
      await stores.assertWritable();
      expect(
        server.fetch.mock.calls.some(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toBe(true);
    } finally {
      await stores.close();
    }
  });

  // 【補足】公開の受領証が要求と異なる resourceId などのメタデータを返したら、それをステージせず
  // 「different metadata」で拒否することを検証（サーバーの取り違えを検出）。
  it('refuses a changed durable publication receipt rather than staging it', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!requestUrl(input).endsWith('/tool-results:publish'))
          return server.fetch(input, init);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          resourceId: 'other',
          kind: body['kind'],
          schemaVersion: 1,
          byteLength: body['byteLength'],
          digest: body['digest'],
        });
      },
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      await expect(
        stores.toolResultResources.publish(
          'managed-tool-result-content',
          Buffer.from('bytes'),
          'original',
        ),
      ).rejects.toThrow('different metadata');
      expect(server.commits).toHaveLength(0);
    } finally {
      await stores.close();
    }
  });

  // 【補足】ツール受領証のコミット（/receipts/commit）が 429 busy で拒否された場合、
  // 全く同じトランザクション本文で再送し、結果として recordToolResult が 1 回だけコミットされることを検証。
  it('retries a busy receipt commit with the original transaction', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const requests: Array<Record<string, unknown>> = [];
    let outcomeRef: ManagedSessionDurableRef;
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!new URL(requestUrl(input)).pathname.endsWith('/receipts/commit'))
          return server.fetch(input, init);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push(body);
        if (requests.length === 1)
          return jsonResponse(
            { error: { code: 'managed_tool_publication_busy' } },
            429,
          );
        const committed = await server.fetch(
          `http://127.0.0.1:8080/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}/transactions:commit`,
          init,
        );
        return jsonResponse({
          ...(await committed.json()),
          historyRevision: body['lastSequence'],
          toolOutcomeRef: outcomeRef,
        });
      },
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{}'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{}'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    try {
      outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}'),
      );
      stores.publication.rememberAdmission('publication-a', outcomeRef);
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-a',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:a',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-a',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'recordToolResult',
        ),
      ).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it.each([
    // The first refusal lands ~200 ms before the shared budget ends. A gate
    // that infers the spend from wall-clock time alone throws here and the
    // second fetch never happens (#13800 R2-2).
    // 最初の拒否は共有予算が尽きる約 200ms 前に届く。経過時間を壁時計だけから推定するゲートは
    // ここで例外を投げ、2 回目の fetch が行われない（#13800 R2-2）。
    ['a contended refusal near the deadline', 'contended'],
    // A stall that alone burns the whole request budget used to leave the
    // earned restart with an already-expired timeout (#13800 R2-2).
    // それ単独でリクエスト予算を使い切る停滞は、以前は得られた再起動（restart）に
    // 既に期限切れのタイムアウトを渡してしまっていた（#13800 R2-2）。
    // 【補足】どちらのケースでも、公開コミットが 1 回だけ再起動され、同一トランザクションで成功することを検証する。
    ['a first attempt that stalls until its deadline', 'stall'],
  ] as const)(
    'restarts a publication commit after %s',
    async (_label, firstAttempt) => {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'managed-http-store-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const requests: Array<Record<string, unknown>> = [];
      let outcomeRef: ManagedSessionDurableRef;
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        requestTimeoutMs: 1_200,
        fetchFn: async (input, init) => {
          if (!new URL(requestUrl(input)).pathname.endsWith('/receipts/commit'))
            return server.fetch(input, init);
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          requests.push(body);
          if (requests.length === 1) {
            if (firstAttempt === 'stall') {
              // Never answers: only the request's own timeout ends it.
              // 決して応答しない。終わらせるのはリクエスト自身のタイムアウトだけ。
              await abortableDelay(60_000, init?.signal);
            }
            await abortableDelay(1_000, init?.signal);
            return jsonResponse(
              { error: { code: 'tenant_guard_contended', message: 'held' } },
              503,
            );
          }
          // The restart honours its signal like a real fetch, so one issued
          // with the spent shared deadline as its timeout aborts before this
          // answer arrives.
          // 再起動されたリクエストは本物の fetch と同様にシグナルに従うので、使い切った共有期限を
          // タイムアウトとして発行されたものは、この応答が届く前に中断（abort）される。
          await abortableDelay(100, init?.signal);
          const committed = await server.fetch(
            `http://127.0.0.1:8080/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}/transactions:commit`,
            init,
          );
          return jsonResponse({
            ...(await committed.json()),
            historyRevision: body['lastSequence'],
            toolOutcomeRef: outcomeRef,
          });
        },
      });
      const definitionRef = await stores.resourceStore.publish(
        'managed-session-definition',
        Buffer.from('{}'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}'),
      );
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      try {
        outcomeRef = await session.resources.publish(
          'managed-tool-outcome',
          Buffer.from('{}'),
        );
        stores.publication.rememberAdmission('publication-a', outcomeRef);
        await session.authority.appendExecutionEvent(
          {
            operation: 'recordToolResult',
            commandId: 'receipt-a',
            sessionKey: SESSION_KEY,
            contentDigest: 'a'.repeat(64),
          },
          (sequence) => ({
            v: 1,
            sequence,
            eventId: 'receipt:a',
            sessionKey: SESSION_KEY,
            kind: 'tool.receipt',
            occurredAt: 1,
            payload: {
              executionCallId: 'execution-a',
              toolOutcomeRef: outcomeRef,
              resultRef: null,
              resources: [],
              historyRevision: sequence,
            },
          }),
          { class: 'trusted_entry' },
        );
        expect(requests).toHaveLength(2);
        expect(requests[1]).toEqual(requests[0]);
        expect(
          server.commits.filter(
            (commit) => commit['operation'] === 'recordToolResult',
          ),
        ).toHaveLength(1);
      } finally {
        await session.close();
      }
    },
  );

  it.each([
    'uncommitted-503',
    'lost-commit-response',
    'lost-response-body',
    'permanent-409',
    'exhausted-503',
    'changed-receipt',
    'invalid-json',
    'lifecycle-403',
    'lifecycle-409',
    'uncertain-lifecycle-403',
    'ordinary-lifecycle-409',
    'uncertain-ordinary-lifecycle-409',
    // 【補足】アクティベーション install コミットに様々な障害を注入し、結果ごとの扱いを検証する表駆動テスト。
    // - recoverable（未コミット 503・応答喪失・本文途中切断）: 同一トランザクションを再送して 1 回だけ
    //   コミットし、フック処理は 1 回だけ実行、書き込みは継続できる。
    // - refused（ライフサイクルによる 403/409）: ロールバック可能な非コミット。同じ位置で再送を試み、
    //   書き込み停止にはならず、後の再試行で成功する。
    // - exhausted-503: 結果不明（unknown outcome）だがジャーナルは生きており、再試行で書ける。
    // - その他（恒久 409・受領証の改ざん・不正 JSON・結果不明のライフサイクル拒否）: 書き込み停止
    //   （writes stopped）に落とし、以後のターンも拒否する（fail closed）。
    // 再送する場合は常に最初と同一の本文（トランザクション ID 等）であることも確認している。
  ])(
    'preserves activation transaction identity and failure fencing after %s',
    async (failure) => {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'managed-http-store-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const requests: string[] = [];
      const recoverable =
        failure === 'uncommitted-503' ||
        failure === 'lost-commit-response' ||
        failure === 'lost-response-body';
      const refused =
        failure === 'lifecycle-403' ||
        failure === 'lifecycle-409' ||
        failure === 'ordinary-lifecycle-409';
      const ordinaryLifecycle = failure.includes('ordinary-lifecycle-409');
      const uncertainLifecycle =
        failure === 'uncertain-lifecycle-403' ||
        failure === 'uncertain-ordinary-lifecycle-409';
      let armed = false;
      let replay: unknown;
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: async (input, init) => {
          if (armed && requestUrl(input).endsWith('/transactions:commit')) {
            const body = JSON.parse(String(init?.body)) as Record<
              string,
              unknown
            >;
            if (body['operation'] === 'installActivation') {
              requests.push(String(init?.body));
              if (ordinaryLifecycle)
                expect(
                  new Headers(init?.headers).has(
                    'X-Qwen-Lifecycle-Operation-Id',
                  ),
                ).toBe(false);
              if (refused || uncertainLifecycle)
                return jsonResponse(
                  {
                    error: {
                      message: 'Lifecycle authorization revoked',
                      code: ordinaryLifecycle
                        ? 'workspace_lifecycle_admission_closed'
                        : failure === 'lifecycle-409'
                          ? 'workspace_lifecycle_authorization_revoked'
                          : 'workspace_access_denied',
                    },
                  },
                  uncertainLifecycle && requests.length === 1
                    ? 503
                    : ordinaryLifecycle || failure === 'lifecycle-409'
                      ? 409
                      : 403,
                );
              if (failure === 'permanent-409' || failure === 'exhausted-503')
                return jsonResponse(
                  { error: { code: 'commit_rejected' } },
                  failure === 'permanent-409' ? 409 : 503,
                );
              if (failure === 'changed-receipt') {
                const receipt = (await (
                  await server.fetch(input, init)
                ).json()) as Record<string, unknown>;
                return jsonResponse({ ...receipt, transactionId: 'different' });
              }
              if (failure === 'invalid-json')
                return new Response('{', {
                  headers: { 'Cache-Control': 'no-store' },
                });
              if (requests.length === 1) {
                if (failure === 'uncommitted-503')
                  return jsonResponse(
                    { error: { code: 'temporary_failure' } },
                    503,
                  );
                replay = await (await server.fetch(input, init)).json();
                if (failure === 'lost-response-body')
                  return new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.error(
                          new TypeError('Response stream terminated'),
                        );
                      },
                    }),
                    { headers: { 'Cache-Control': 'no-store' } },
                  );
                throw new TypeError('Commit response lost');
              }
              armed = false;
              if (replay !== undefined) return jsonResponse(replay);
            }
          }
          return server.fetch(input, init);
        },
      });
      const definitionRef = await stores.resourceStore.publish(
        'managed-session-definition',
        Buffer.from('{}'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}'),
      );
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      try {
        if ((refused || uncertainLifecycle) && !ordinaryLifecycle)
          stores.setLifecycleAuthority({
            operationId: 'lifecycle',
            claimGeneration: 1,
          });
        armed = true;
        const controller = new ManagedHookActivationController(session);
        const run = vi.fn(async () => 'completed');
        const operation = controller.runHookOperation(
          {
            operationId: 'notification',
            occurrenceId: 'notification',
            originTurnId: null,
          },
          run,
        );
        if (recoverable) {
          await expect(operation).resolves.toBe('completed');
          expect(run).toHaveBeenCalledOnce();
          expect(requests).toHaveLength(2);
          const transaction = JSON.parse(requests[0]) as Record<
            string,
            unknown
          >;
          expect(
            server.commits.filter(
              (commit) =>
                commit['transactionId'] === transaction['transactionId'],
            ),
          ).toHaveLength(1);
          expect(session.authority.writesStopped).toBe(false);
          expect(session.authority.currentActivation).toMatchObject({
            ...session.activation,
            phase: 'active',
            epoch: 3,
          });
          expect(session.authority.currentActivationSubject?.type).not.toBe(
            'hook_operation',
          );
          await expect(
            controller.runTurn('next-turn', async () => 'accepted'),
          ).resolves.toBe('accepted');
        } else if (refused) {
          await expect(operation).rejects.toThrow();
          expect(run).not.toHaveBeenCalled();
          expect(requests).toHaveLength(2);
          expect(JSON.parse(requests[1])).toMatchObject({
            firstSequence: JSON.parse(requests[0]).firstSequence,
            previousCommitDigest: JSON.parse(requests[0]).previousCommitDigest,
          });
          expect(session.authority.writesStopped).toBe(false);
          armed = false;
          if (ordinaryLifecycle)
            stores.setLifecycleAuthority({
              operationId: 'lifecycle',
              claimGeneration: 1,
            });
          await expect(
            controller.runHookOperation(
              {
                operationId: 'notification-retry',
                occurrenceId: 'notification-retry',
                originTurnId: null,
              },
              run,
            ),
          ).resolves.toBe('completed');
          expect(run).toHaveBeenCalledOnce();
        } else if (failure === 'exhausted-503') {
          // An exhausted 503 is an unknown outcome, not a dead journal: the
          // Store settles it against the durable head, and the retry below
          // proves the log is still writable.
          // リトライを使い果たした 503 は「結果不明」であって「死んだジャーナル」ではない。Store が永続化
          // されたヘッドと突き合わせて決着させ、下の再試行がログはまだ書き込み可能であることを証明する。
          await expect(operation).rejects.toThrow(
            'session log append outcome is unknown',
          );
          expect(run).not.toHaveBeenCalled();
          expect(requests.length).toBeGreaterThanOrEqual(3);
          expect(session.authority.writesStopped).toBe(false);
          armed = false;
          await expect(
            controller.runHookOperation(
              {
                operationId: 'notification-retry',
                occurrenceId: 'notification-retry',
                originTurnId: null,
              },
              run,
            ),
          ).resolves.toBe('completed');
          expect(run).toHaveBeenCalledOnce();
        } else {
          await expect(operation).rejects.toThrow('writes stopped');
          expect(run).not.toHaveBeenCalled();
          expect(requests).toHaveLength(
            failure === 'exhausted-503' ? 3 : uncertainLifecycle ? 2 : 1,
          );
          expect(session.authority.writesStopped).toBe(true);
          await expect(controller.runTurn('next-turn', run)).rejects.toThrow(
            'current Session activation',
          );
        }
        if (!refused && failure !== 'exhausted-503')
          expect(requests.every((body) => body === requests[0])).toBe(true);
      } finally {
        await session.close();
      }
    },
  );

  // 【補足】HTTP ストアの基本ライフサイクルを通しで検証する重要テスト:
  // 1. 作成時、session.create（定義・ルートスナップショットのバイトを同梱）と installActivation の
  //    2 コミットが、期待リビジョン・シーケンス付きで送られる。
  // 2. 別セッション/別テナントを名乗るレコードの追記は送信前に「different session」で拒否される。
  // 3. メッセージをコミットしてもローカルのトランスクリプトファイル（JSONL）は作られない（ENOENT）。
  // 4. 別ライター（harness-b）が同じセッションを開くと、同時 open は同一インスタンスを共有し、
  //    ジャーナルからメッセージを復元（projection）でき、新しいアクティベーション（epoch 2）を install する。
  it('commits staged resources and restores without a local transcript', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    const firstStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await firstStores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await firstStores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );

    const first = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: firstStores.journalStore,
      resourceStore: firstStores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });

    expect(server.commits[0]).toMatchObject({
      expectedJournalRevision: 0,
      expectedCommittedSequence: 0,
      operation: 'session.create',
      firstSequence: 0,
      lastSequence: 0,
      eventCount: 0,
      activationEpoch: 0,
      recordCount: 2,
    });
    expect(server.commits[0]?.['resources']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: definitionRef.resourceId,
          bytesBase64: Buffer.from('{"model":"test"}').toString('base64'),
        }),
        expect.objectContaining({
          resourceId: rootSnapshotRef.resourceId,
          bytesBase64: Buffer.from('{"version":1,"messages":[]}').toString(
            'base64',
          ),
        }),
      ]),
    );
    expect(server.commits[1]).toMatchObject({
      expectedJournalRevision: 1,
      expectedCommittedSequence: 0,
      operation: 'installActivation',
      firstSequence: 1,
      lastSequence: 1,
      eventCount: 1,
      activationEpoch: 1,
      recordCount: 2,
    });
    const genesisRecords = Buffer.from(
      String(server.commits[0]?.['recordBytesBase64']),
      'base64',
    )
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
    const foreignHeader = genesisRecords[1] as {
      managedSession: { sessionKey: { sessionId: string } };
    };
    foreignHeader.managedSession.sessionKey.sessionId =
      '550e8400-e29b-41d4-a716-446655440001';
    const firstJournal = await firstStores.journalStore.open({
      sessionKey: SESSION_KEY,
    });
    await expect(
      firstJournal.appendTransaction(genesisRecords),
    ).rejects.toThrow(/different session/);
    expect(server.commits).toHaveLength(2);
    foreignHeader.managedSession.sessionKey.sessionId = SESSION_KEY.sessionId;
    (foreignHeader as unknown as { sessionId: string }).sessionId =
      '550e8400-e29b-41d4-a716-446655440001';
    await expect(
      firstJournal.appendTransaction(genesisRecords),
    ).rejects.toThrow(/different session/);
    expect(server.commits).toHaveLength(2);
    const record = {
      uuid: 'record-user-1',
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-09-22T00:00:00.000Z',
      type: 'user' as const,
      cwd: '/workspace',
      version: 'test',
      message: { role: 'user' as const, parts: [{ text: 'restore me' }] },
    };
    await new ManagedSessionMessageProjection(
      first.authority,
      first.resources,
    ).commit(
      {
        operation: 'message.commit',
        commandId: 'message-1',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      },
      { record },
      {
        class: 'harness',
        activation: first.activation,
      },
    );
    const messageCommitCount = server.commits.length;
    const foreignEventRecords = Buffer.from(
      String(server.commits.at(-1)?.['recordBytesBase64']),
      'base64',
    )
      .toString('utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
    const foreignEvent = foreignEventRecords[0] as {
      managedSession: { sessionKey: { tenantId: string } };
    };
    foreignEvent.managedSession.sessionKey.tenantId = 'tenant-b';
    await expect(
      firstJournal.appendTransaction(foreignEventRecords),
    ).rejects.toThrow(/different session/);
    expect(server.commits).toHaveLength(messageCommitCount);
    await expect(stat(transcriptPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await first.close();
    const committedBeforeRestore = server.commits.length;
    const secondStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-b',
      writerToken: TOKEN_B,
      fetchFn: server.fetch,
    });
    const [reader, repeatedReader] = await Promise.all([
      secondStores.journalStore.open({ sessionKey: SESSION_KEY }),
      secondStores.journalStore.open({ sessionKey: SESSION_KEY }),
    ]);
    expect(repeatedReader).toBe(reader);
    const scan = await reader.read();
    await expect(
      projectManagedSessionRecords({
        scan,
        resources: secondStores.resourceStore,
      }),
    ).resolves.toEqual([record]);
    const restored = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-b',
      activationLeaseDurationMs: 60_000,
      journalStore: secondStores.journalStore,
      resourceStore: secondStores.resourceStore,
    });

    expect(server.transactionReads).toBeGreaterThan(0);
    expect(server.commits).toHaveLength(committedBeforeRestore + 1);
    expect(server.commits.at(-1)).toMatchObject({
      operation: 'installActivation',
      activationEpoch: 2,
    });
    expect(restored.activation.epoch).toBe(2);
    expect(await restored.authority.restoreBundle()).toMatchObject({
      sessionKey: SESSION_KEY,
      recoveryStatus: 'ok',
    });
    await restored.close();
  });

  // 【補足】ツール承認要求（requestToolAction）のコミットが、options とそこから参照される入力だけを
  // 同梱し、無関係にステージされた入力は送らないことを検証。さらに、コミット済み内容から読み取り専用
  // スナップショット（readOnlyManagedSessionSnapshot）を組み立て、options → input の参照を辿って入力を読めること、
  // 無関係な入力は「missing」になることも確認する。
  it('commits Action input before a checkpoint without uploading unrelated staged input', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-action-input-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{}'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{}'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    try {
      const inputRef = await session.resources.publish(
        'managed-tool-input',
        Buffer.from('{"input":"approved"}'),
      );
      const unrelated = await session.resources.publish(
        'managed-tool-input',
        Buffer.from('{"input":"unrelated"}'),
      );
      const optionsRef = await session.resources.publish(
        'managed-action-options',
        Buffer.from(JSON.stringify({ v: 2, inputRef })),
      );
      await session.authority.requestToolAction(
        {
          operation: 'requestToolAction',
          commandId: 'approval-first',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        {
          requestId: 'approval-first',
          kind: 'permission',
          inputRevision: 1,
          optionsRef,
        },
        { class: 'harness', activation: session.activation },
      );
      expect(session.authority.latestCheckpoint).toBeUndefined();
      const resources = server.commits.at(-1)!['resources'] as Array<{
        resourceId: string;
        bytesBase64?: string;
      }>;
      expect(resources.map(({ resourceId }) => resourceId).sort()).toEqual(
        [optionsRef.resourceId, inputRef.resourceId].sort(),
      );
      expect(
        resources.find(({ resourceId }) => resourceId === inputRef.resourceId)
          ?.bytesBase64,
      ).toBe(Buffer.from('{"input":"approved"}').toString('base64'));
      expect(
        resources.some(({ resourceId }) => resourceId === unrelated.resourceId),
      ).toBe(false);

      // The read-only snapshot inspector walks the same options -> input edge.
      // Without it the committed input is enumerated but never referenced, so
      // restoring a Session that raised a native approval would fail closed.
      // 読み取り専用スナップショットの検査器も同じ options → input の辺を辿る。これが無いと、
      // コミット済みの入力は列挙されるが参照されないことになり、ネイティブ承認を出したセッションの
      // 復元が fail closed（安全側で失敗）してしまう。
      const snapshotResources = new Map<
        string,
        {
          ref: ManagedSessionDurableRef;
          bytesBase64: string;
          referencedRevisions: number[];
        }
      >();
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          const resource = snapshotResources.get(ref.resourceId) ?? {
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [],
          };
          resource.referencedRevisions.push(index + 1);
          snapshotResources.set(ref.resourceId, resource);
        }
      }
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const snapshot = readOnlyManagedSessionSnapshot({
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources: [...snapshotResources.values()],
      });
      await expect(snapshot.resources.read(inputRef)).resolves.toEqual(
        Buffer.from('{"input":"approved"}'),
      );
      await expect(snapshot.resources.read(unrelated)).rejects.toThrow(
        'Managed Session Store: snapshot resource is missing.',
      );
    } finally {
      await session.close();
    }
  });

  // 【補足】チェックポイントのコミットは、チェックポイント本体とそれが依存する API 履歴だけを送り、
  // 未使用のリソースは送らないことを検証。後続の turn.settled イベントが古いチェックポイントを参照すると、
  // その依存も含めて再び閉包に入ること、読み取り専用スナップショットが追加の HTTP 無しで読めること、
  // 別ライターでのコールドリストアでチェックポイント状態と履歴が読め、未使用リソースは 404 になることも確認する。
  it('commits only checkpoint resources and their dependencies for a cold owner', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-'),
    );

    temporaryDirectories.push(runtimeBaseDir);
    const transcriptPath = path.join(runtimeBaseDir, 'session.jsonl');
    const firstStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await firstStores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await firstStores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );

    const first = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: firstStores.journalStore,
      resourceStore: firstStores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });

    const historyBytes = Buffer.from(
      '[{"role":"user","parts":[{"text":"earlier context"}]}]',
    );
    const historyRef = await first.resources.publish(
      'managed-api-history',
      historyBytes,
    );
    const unusedRef = await first.resources.publish(
      'managed-api-history',
      Buffer.from('[]'),
    );
    const checkpoint = createInitialHarnessCheckpoint({
      sessionKey: SESSION_KEY,
      checkpointId: 'ckpt-2',
      coveredSequence: 1,
      activationId: first.activation.activationId,
      turnId: null,
      promptId: null,
      definitionRevision: definitionRef.resourceId,
      configRevision: rootSnapshotRef.resourceId,
      inputDigest: definitionRef.digest,
      previousCheckpointId: null,
    });
    const state = encodeHarnessCheckpointV1({
      ...checkpoint,
      resume: { ...checkpoint.resume, apiHistoryRef: historyRef },
    });
    await first.authority.commitCheckpoint(
      {
        operation: 'commitCheckpoint',
        commandId: 'test-checkpoint',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      },
      { state, boundary: null },
      { class: 'harness', activation: first.activation },
    );
    const checkpointRef = first.authority.latestCheckpoint!.stateRef;
    const committedResources = server.commits.at(-1)!['resources'] as Array<{
      resourceId: string;
    }>;
    expect(
      committedResources.map(({ resourceId }) => resourceId).sort(),
    ).toEqual([checkpointRef.resourceId, historyRef.resourceId].sort());
    // The turn.settled fence reads the result body back, so the event must
    // carry a genuine reader-facing record; the old checkpoint rides in
    // pendingOwnersRef to prove a later commit ships a previously committed
    // resource.
    // turn.settled のフェンスは結果本文を読み返すので、イベントは本物の読み手向けレコードを持たねばならない。
    // 古いチェックポイントは pendingOwnersRef に載せ、後のコミットが以前コミット済みのリソースも
    // 送ることを証明する。
    const turnResultRef = await first.resources.publish(
      'managed-turn-result',
      Buffer.from(
        JSON.stringify({
          uuid: 'record-turn-old-root',
          parentUuid: null,
          sessionId: SESSION_KEY.sessionId,
          timestamp: '2026-09-22T00:00:01.000Z',
          type: 'system',
          subtype: 'turn_result',
          cwd: '/workspace',
          version: 'test',
          systemPayload: {
            promptId: 'old-root',
            state: 'completed',
            stopReason: 'end_turn',
          },
        }),
        'utf8',
      ),
    );
    await first.authority.appendExecutionEvent(
      {
        operation: 'referenceOldCheckpoint',
        commandId: 'old-root',
        sessionKey: SESSION_KEY,
        contentDigest: 'd'.repeat(64),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: 'old-root',
        sessionKey: SESSION_KEY,
        kind: 'turn.settled',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: first.activation.activationId,
          ...first.activation,
        },
        payload: {
          turnId: 'old-root',
          outcome: 'completed',
          stopReason: 'end_turn',
          resultRef: turnResultRef,
          usageRef: null,
          pendingOwnersRef: checkpointRef,
        },
      }),
      { class: 'harness', activation: first.activation },
    );
    const referencedResources = server.commits.at(-1)!['resources'] as Array<{
      resourceId: string;
    }>;
    // The settled Turn carries the checkpoint, the checkpoint's own api
    // history dependency, and the payload-referenced result record a cold
    // projection replays.
    // 決着したターンは、チェックポイント、チェックポイント自身の API 履歴依存、そしてコールド・
    // プロジェクションが再生するペイロード参照の結果レコードを運ぶ。
    expect(
      referencedResources.map(({ resourceId }) => resourceId).sort(),
    ).toEqual(
      [
        checkpointRef.resourceId,
        historyRef.resourceId,
        turnResultRef.resourceId,
      ].sort(),
    );
    const snapshotResources = new Map<
      string,
      {
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }
    >();
    for (const [index, commit] of server.commits.entries()) {
      for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
        const ref = {
          resourceId: raw.resourceId,
          kind: raw.kind,
          schemaVersion: raw.schemaVersion,
          byteLength: raw.byteLength,
          digest: raw.digest,
        };
        const resource = snapshotResources.get(ref.resourceId) ?? {
          ref,
          bytesBase64: (await first.resources.read(ref)).toString('base64'),
          referencedRevisions: [],
        };
        resource.referencedRevisions.push(index + 1);
        snapshotResources.set(ref.resourceId, resource);
      }
    }
    const transactions = server.commits.map((commit, index) => ({
      ...commit,
      journalRevision: index + 1,
      recordEncoding: 'identity',
      byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
        .length,
    }));
    const fetchCount = server.fetch.mock.calls.length;
    const snapshot = readOnlyManagedSessionSnapshot({
      format: 'qwen-csi-receipt-checkpoint-snapshot/1',
      sessionKey: SESSION_KEY,
      head: {
        state: 'ACTIVE',
        writerGeneration: 1,
        journalRevision: transactions.length,
        committedSequence: first.authority.committedSequence,
        lastCommitDigest: first.authority.commitProof.committedPrefixHash,
        activationEpoch: first.activation.epoch,
        latestCheckpointResourceId: checkpointRef.resourceId,
        compactedThroughRevision: 0,
        recoveryStatus: 'READY',
        recoveryDetailCode: null,
      },
      transactions,
      resources: [...snapshotResources.values()],
    });
    expect((await snapshot.journal.read()).committed).toBe(
      first.authority.committedSequence,
    );
    expect(await snapshot.resources.read(historyRef)).toEqual(historyBytes);
    expect(server.fetch.mock.calls.length).toBe(fetchCount);
    await first.close();

    const secondStores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-b',
      writerToken: TOKEN_B,
      fetchFn: server.fetch,
    });
    const restored = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-b',
      activationLeaseDurationMs: 60_000,
      journalStore: secondStores.journalStore,
      resourceStore: secondStores.resourceStore,
    });
    try {
      await expect(restored.authority.readCheckpointState()).resolves.toEqual(
        state,
      );
      await expect(restored.resources.read(historyRef)).resolves.toEqual(
        historyBytes,
      );
      await expect(restored.resources.read(unusedRef)).rejects.toMatchObject({
        status: 404,
        remoteCode: 'managed_session_resource_not_found',
      });
    } finally {
      await restored.close();
    }
  });

  // 【補足】Java ストアの構造化エラー（{error:{code,message,...}}）を ManagedSessionStoreHttpError に
  // 変換し、status・remoteCode・message・route・details を保持しつつ、ライタートークンを
  // エラー文字列に含めないことを検証。
  it('surfaces structured Java errors without exposing the token', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: 'managed_session_writer_conflict',
            message: 'The Managed Session has another writer.',
            request_id: 'request-2',
          },
        },
        409,
      ),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });

    const error = await stores.journalStore
      .open({ sessionKey: SESSION_KEY })
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject<Partial<ManagedSessionStoreHttpError>>({
      status: 409,
      remoteCode: 'managed_session_writer_conflict',
      message: 'The Managed Session has another writer.',
      // Review #14522: the refusing route travels in its own field — the
      // public message is shared across server predicates.
      // レビュー #14522: 拒否したルートは専用フィールドで運ぶ（公開メッセージはサーバー側の
      // 複数の判定条件で共通なので、メッセージからは区別できない）。
      route: 'POST /writers:acquire',
    });
    expect((error as ManagedSessionStoreHttpError).details).toEqual({
      request_id: 'request-2',
    });
    expect(String(error)).not.toContain(TOKEN_A);
  });

  it('pairs the refused writer grant with the store head on a conflict', async () => {
    // Review #14522 discriminator: a writer-conflict refusal must carry,
    // in fields only, the grant this writer presented and the store-head
    // verdict at the same instant — never the lease token.
    // レビュー #14522 の判別テスト: writer conflict の拒否には、このライターが提示したグラントと、
    // 同時点のストア・ヘッドの判定を、フィールドとしてのみ載せなければならない。リーストークンは決して載せない。
    // 【補足】writerRefusalContext に writerId・グラント世代・ヘッド世代・リビジョン・状態が入ることを確認する。
    const leaseUntil = Date.now() + 60_000;
    const head = {
      state: 'ACTIVE',
      writerGeneration: 2,
      journalRevision: 5,
      committedSequence: 5,
      lastCommitDigest: null,
      activationEpoch: 0,
      latestCheckpointResourceId: null,
      compactedThroughRevision: 0,
      recoveryStatus: 'READY',
      recoveryDetailCode: null,
    };
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes('/writers:acquire')) {
          return jsonResponse({
            writerGeneration: 1,
            leaseUntil,
            journalRevision: 5,
            committedSequence: 5,
            lastCommitDigest: null,
            activationEpoch: 0,
          });
        }
        if (url.includes('/writers:renew')) {
          return jsonResponse(
            {
              error: {
                code: 'managed_session_writer_conflict',
                message:
                  'The Managed Session writer grant is stale or unavailable.',
              },
            },
            409,
          );
        }
        if (url.includes('/restore')) {
          return jsonResponse(head);
        }
        throw new Error(
          `unexpected store call: ${init?.method ?? 'GET'} ${url}`,
        );
      });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const refused = await stores
      .assertWritable()
      .catch((cause: unknown) => cause);
    expect(refused).toMatchObject<Partial<ManagedSessionStoreHttpError>>({
      status: 409,
      remoteCode: 'managed_session_writer_conflict',
      route: 'POST /writers:renew',
    });
    const context = (refused as ManagedSessionStoreHttpError)
      .writerRefusalContext;
    expect(context).toBeDefined();
    expect(context).toContain('writerId=harness-a');
    expect(context).toContain('grantGeneration=1');
    expect(context).toContain('headGeneration=2');
    expect(context).toContain('headRevision=5');
    expect(context).toContain('state=ACTIVE');
    expect(context ?? '').not.toContain(TOKEN_A);
    expect(String(refused)).not.toContain(TOKEN_A);
    await stores.close().catch(() => undefined);
  });

  // 【補足】公開ルートの拒否エンベロープから、スカラー値（文字列・数値・真偽値）の追加フィールドだけを
  // details に残し、入れ子オブジェクト・配列・null は捨てることを検証。code と message しか無い場合は details 無し。
  it('carries the scalar fields of a publication refusal envelope', async () => {
    const server = new FakeManagedSessionStore();
    let grants = 0;
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: async (input, init) => {
        if (!new URL(requestUrl(input)).pathname.endsWith('/grants'))
          return server.fetch(input, init);
        if (++grants === 1)
          return jsonResponse(
            { error: { code: 'invalid_request', message: 'invalid' } },
            400,
          );
        return jsonResponse(
          {
            error: {
              code: 'managed_tool_publication_capacity_exhausted',
              message:
                'Tool publication reservation refused at the active_captures limit',
              request_id: 'request-1',
              limit: 'active_captures',
              admits: 2,
              retryable: false,
              nested: { admits: 9 },
              list: [9],
              missing: null,
            },
          },
          429,
        );
      },
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      // An envelope with nothing beyond its code and message has no details.
      // code と message 以外に何も無いエンベロープには details が付かない。
      const invalid = await stores.publication
        .request('/grants', { operation: 'reserve' })
        .catch((cause: unknown) => cause);
      expect(invalid).toMatchObject({
        status: 400,
        remoteCode: 'invalid_request',
      });
      expect((invalid as ManagedSessionStoreHttpError).details).toBeUndefined();
      const error = await stores.publication
        .request('/grants', { operation: 'reserve' })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ManagedSessionStoreHttpError);
      expect(error).toMatchObject<Partial<ManagedSessionStoreHttpError>>({
        status: 429,
        remoteCode: 'managed_tool_publication_capacity_exhausted',
        message:
          'Tool publication reservation refused at the active_captures limit',
      });
      expect((error as ManagedSessionStoreHttpError).details).toEqual({
        request_id: 'request-1',
        limit: 'active_captures',
        admits: 2,
        retryable: false,
      });
    } finally {
      await stores.close();
    }
  });

  // 【補足】リカバリー停止（blockRecovery: 実行結果が不明なので自動復旧を止める）が、現在のライター世代で
  // /recovery:block に永続化されることを検証。`handle.blockRecovery?.(...)` はメソッドが存在するときだけ
  // 呼ぶオプショナル呼び出し。
  it('persists a fenced recovery block through the active writer', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const handle = await stores.journalStore.open({ sessionKey: SESSION_KEY });

    await handle.blockRecovery?.({
      status: 'BLOCKED_EXECUTION',
      detailCode: 'runtime_execution_outcome_unknown',
    });

    expect(server.recoveryBlocks).toEqual([
      {
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        recoveryStatus: 'BLOCKED_EXECUTION',
        recoveryDetailCode: 'runtime_execution_outcome_unknown',
      },
    ]);
    await stores.close();
  });

  // 【補足】リカバリーがブロックされた後の close() は、アクティベーション境界（release 等）を
  // コミットせず、seal だけを行うことを検証。ブロック後にジャーナルを進めないため。
  it('seals without committing an activation boundary after recovery is blocked', async () => {
    const server = new FakeManagedSessionStore();
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-store-blocked-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: {
        definitionRef,
        rootSnapshotRef,
        createdBy: 'test',
      },
    });
    await session.authority.blockRecovery({
      status: 'BLOCKED_EXECUTION',
      detailCode: 'runtime_execution_outcome_unknown',
    });
    const committedBeforeClose = server.commits.length;

    await session.close();

    expect(server.commits).toHaveLength(committedBeforeClose);
    expect(server.sealCount).toBe(1);
  });

  // 【補足】アクティベーション更新コミットが一時障害（503 / 応答喪失）で HTTP リトライ予算を使い切っても、
  // 書き込み停止にならず、障害解消後に同じトランザクションで回復し、同じアクティベーションのまま
  // 入力（submitInput）を受け付けられることを検証。console.info は調査用の観測値出力。
  // フェイクタイマーで 21 秒・44 秒と進めて、定期更新のタイミングを再現している。
  it.each(['uncommitted-503', 'lost-ack'])(
    'recovers activation renewal after its HTTP retry budget is exhausted (%s)',
    async (failure) => {
      vi.useFakeTimers({ now: 1_790_000_000_000 });
      const server = new FakeManagedSessionStore();
      const originalFetch = server.fetch.getMockImplementation()!;
      const failedRequests: string[] = [];
      let unavailable = false;
      let lostReceipt: unknown;
      server.fetch.mockImplementation(async (input, init) => {
        if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'renewActivation' && unavailable) {
            failedRequests.push(String(init?.body));
            if (failure === 'lost-ack') {
              lostReceipt ??= await (await originalFetch(input, init)).json();
              throw new TypeError('Activation commit acknowledgement lost');
            }
            return jsonResponse(
              {
                error: {
                  code: 'store_unavailable',
                  message: 'temporary outage',
                },
              },
              503,
            );
          }
          if (
            lostReceipt !== undefined &&
            String(init?.body) === failedRequests[0]
          ) {
            return jsonResponse(lostReceipt);
          }
        }
        return originalFetch(input, init);
      });
      const { stores, session } = await bootStoresAndSession(server);
      try {
        const originalActivation = session.authority.currentActivation!;
        const contentRef = await stores.resourceStore.publish(
          'managed-input',
          Buffer.from('after-transient-outage'),
        );
        unavailable = true;
        await vi.advanceTimersByTimeAsync(21_000);
        expect(failedRequests).toHaveLength(3);
        expect(new Set(failedRequests).size).toBe(1);
        unavailable = false;
        await vi.advanceTimersByTimeAsync(44_000);
        const outcome = await session.authority
          .submitInput(
            {
              operation: 'submitInput',
              commandId: 'after-transient-outage',
              sessionKey: SESSION_KEY,
              contentDigest: createHash('sha256')
                .update('after-transient-outage')
                .digest('hex'),
            },
            {
              inputId: 'after-transient-outage',
              turnId: 'after-transient-outage',
              source: 'web_shell',
              contentRef,
              deadline: null,
              admissionRef: contentRef,
              wakeReason: 'input',
            },
          )
          .then(
            (value) => ({ value, error: undefined }),
            (error: unknown) => ({
              value: undefined,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        const observation = {
          failure,
          failedActivationRequests: failedRequests.length,
          writerRenewals: server.renewCount,
          writesStopped: session.authority.writesStopped,
          activationIdUnchanged:
            session.authority.currentActivation?.activationId ===
            originalActivation.activationId,
          originalActivationExpiry: originalActivation.expiresAt,
          currentActivationExpiry:
            session.authority.currentActivation?.expiresAt,
          now: Date.now(),
          inputAccepted: session.authority
            .readEvents()
            .filter(
              (event) =>
                event.kind === 'input.accepted' &&
                event.payload['inputId'] === 'after-transient-outage',
            ).length,
          submitError: outcome.error,
        };
        console.info('ACTIVATION_RENEWAL_OUTAGE_OBSERVATION', observation);
        expect(server.renewCount).toBeGreaterThan(0);
        expect(observation).toMatchObject({
          writesStopped: false,
          activationIdUnchanged: true,
          inputAccepted: 1,
          submitError: undefined,
        });
        expect(observation.currentActivationExpiry).toBeGreaterThan(
          observation.now,
        );
        expect(outcome.value).toMatchObject({ replayed: false });
        const transaction = JSON.parse(failedRequests[0]) as Record<
          string,
          unknown
        >;
        expect(
          server.commits.filter(
            (commit) => commit['commandId'] === transaction['commandId'],
          ),
        ).toEqual([transaction]);
      } finally {
        await session.close().catch(() => undefined);
        await stores.close().catch(() => undefined);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】テナントガードの競合（503 tenant_guard_contended）が続き、共有の競合予算を使い切った
  // アクティベーション更新は contentionExhausted として失敗し、書き込み停止になること、その後は予算を
  // 開き直して再送し続けない（試行回数が増えない・再取得も seal もしない）ことを検証。
  it('does not reopen a spent tenant guard budget for activation renewal', async () => {
    const startedAt = 1_790_000_000_000;
    vi.useFakeTimers({ now: startedAt });
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1200);
    const originalFetch = server.fetch.getMockImplementation()!;
    const attempts: Array<{ at: number; body: string }> = [];
    const renewal = vi.spyOn(session.authority, 'renewActivation');
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          attempts.push({ at: Date.now(), body: String(init?.body) });
          return jsonResponse(
            { error: { code: 'tenant_guard_contended', message: 'held' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    try {
      await vi.advanceTimersByTimeAsync(22_000);
      await expect(renewal.mock.results[0]?.value).rejects.toMatchObject({
        status: 503,
        remoteCode: 'tenant_guard_contended',
        contentionExhausted: true,
      });
      expect(session.authority.writesStopped).toBe(true);
      expect(attempts.length).toBeGreaterThan(3);
      expect(attempts.length).toBeLessThanOrEqual(6);
      expect(new Set(attempts.map((attempt) => attempt.body)).size).toBe(1);
      expect(attempts.at(-1)!.at - (startedAt + 20_000)).toBeLessThanOrEqual(
        1200,
      );
      const spentAttempts = attempts.length;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(attempts).toHaveLength(spentAttempts);
      expect(server.renewCount).toBe(0);
      expect(server.sealCount).toBe(0);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】ガード応答が遅い、またはタイムアウトの後にガード競合が返るケースで、内部のガード・リトライが
  // 無い限りアクティベーション更新の競合処理を再起動しない（試行は 1〜2 回で打ち切り）ことを検証。
  // expect.soft はその場で失敗しても後続のアサーションを続ける「ソフトアサーション」。
  it.each(['slow-first-guard', 'timeout-then-guard'])(
    'does not restart activation contention without an internal guard retry (%s)',
    async (failure) => {
      const startedAt = 1_790_000_000_000;
      vi.useFakeTimers({ now: startedAt });
      const server = new FakeManagedSessionStore();
      const originalFetch = server.fetch.getMockImplementation()!;
      const attempts: Array<{ at: number; body: string }> = [];
      server.fetch.mockImplementation(async (input, init) => {
        const url = requestUrl(input);
        if (/\/transactions:commit(?:-v2)?$/.test(url)) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'renewActivation') {
            attempts.push({ at: Date.now(), body: String(init?.body) });
            if (failure === 'slow-first-guard') {
              await new Promise((resolve) => setTimeout(resolve, 1100));
            } else if (attempts.length === 1) {
              await new Promise((resolve) => setTimeout(resolve, 1200));
              throw new DOMException('request budget elapsed', 'TimeoutError');
            }
            return jsonResponse(
              { error: { code: 'tenant_guard_contended', message: 'held' } },
              503,
            );
          }
        }
        const response = await originalFetch(input, init);
        if (/\/writers:(?:acquire|renew)$/.test(url)) {
          return jsonResponse({
            ...(await response.json()),
            leaseUntil: Date.now() + 60_000,
          });
        }
        return response;
      });
      const { stores, session } = await bootStoresAndSession(server, 1200);
      const renewal = vi.spyOn(session.authority, 'renewActivation');
      try {
        await vi.advanceTimersByTimeAsync(24_000);
        const after24s = {
          attempts: attempts.length,
          writesStopped: session.authority.writesStopped,
        };
        await vi.advanceTimersByTimeAsync(41_000);
        console.info('ACTIVATION_CONTENTION_WITHOUT_GUARD_RETRY', {
          failure,
          after24s,
          totalAttempts: attempts.length,
          firstAttemptMs: attempts[0]!.at - startedAt,
          lastAttemptMs: attempts.at(-1)!.at - startedAt,
          writesStopped: session.authority.writesStopped,
        });
        await expect(renewal.mock.results[0]?.value).rejects.toMatchObject({
          status: 503,
          remoteCode: 'tenant_guard_contended',
        });
        expect.soft(after24s.writesStopped).toBe(true);
        expect
          .soft(attempts.length)
          .toBe(failure === 'slow-first-guard' ? 1 : 2);
        expect(new Set(attempts.map((attempt) => attempt.body)).size).toBe(1);
        expect(
          server.fetch.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:acquire'),
          ),
        ).toHaveLength(1);
        expect(server.sealCount).toBe(0);
      } finally {
        await stores.close().catch(() => undefined);
        await vi.advanceTimersByTimeAsync(2000);
        await session.close().catch(() => undefined);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】遅延したアクティベーション更新コミットの応答が、その間に並行して行われたライター・リース
  // 更新（より新しいリース）を古い値で上書きしないことを検証。後のジャーナル読み取りが新しいリースを使い、
  // 余計な更新や再取得をしないことで確認する。
  it('preserves a newer writer lease when a delayed activation commit returns', async () => {
    const startedAt = 1_790_000_000_000;
    vi.useFakeTimers({ now: startedAt });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let waiting = false;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          waiting = true;
          await commitGate;
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(waiting).toBe(true);
      expect(server.renewCount).toBe(0);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(server.renewCount).toBe(1);
      releaseCommit();
      await vi.advanceTimersByTimeAsync(0);
      expect(session.authority.writesStopped).toBe(false);
      expect(session.authority.currentActivation?.renewalSeq).toBe(1);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'renewActivation',
        ),
      ).toHaveLength(1);
      // The initial lease expired at +300s; the concurrent renewal granted
      // +330s. A read at +305s must use that newer grant without renewing.
      // 初期リースは +300 秒で失効し、並行した更新は +330 秒を付与した。+305 秒の読み取りは
      // 更新せずにその新しいグラントを使わなければならない。
      vi.setSystemTime(startedAt + 305_000);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await journal.read();
      expect(server.renewCount).toBe(1);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
      const renewals = server.fetch.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/writers:renew'),
      );
      expect(
        renewals.map(([, init]) => JSON.parse(String(init?.body))),
      ).toMatchObject([{ writerId: 'harness-a', writerGeneration: 1 }]);
    } finally {
      releaseCommit();
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】アクティベーション更新が恒久的なフェンス（409 writer_conflict）を受けたら書き込みを停止し、
  // 以後ライター・リースの維持（keepalive 更新）もアクティベーション更新も止めることを検証。
  // 無駄なリクエストを打ち続けない／他ライターを妨げないため。seal もしない（状態は ACTIVE のまま）。
  it('stops writer keepalive after a permanent fence', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let activationRequests = 0;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (/\/transactions:commit(?:-v2)?$/.test(url)) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          activationRequests++;
          return jsonResponse(
            {
              error: {
                code: 'managed_session_writer_conflict',
                message: 'permanent-fence',
              },
            },
            409,
          );
        }
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      await vi.advanceTimersByTimeAsync(21_000);
      expect(session.authority.writesStopped).toBe(true);
      const stoppedAt = {
        renewals: server.renewCount,
        activationRequests,
      };
      await vi.advanceTimersByTimeAsync(90_000);
      expect(server.renewCount).toBe(stoppedAt.renewals);
      expect(activationRequests).toBe(stoppedAt.activationRequests);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
      expect(server.sealCount).toBe(0);
      expect(server.state).toBe('ACTIVE');
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】ストア障害（全ルート 503）がライター・リース（50 秒）より長く続いても書き込み停止にならず、
  // 復旧後にライターを再取得（re-attest）してアクティベーションを維持し、メッセージを書き込めることを検証。
  it('re-attests after an outage outlasts the writer lease', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(session.authority.writesStopped).toBe(false);
      unavailable = false;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(session.authority.writesStopped).toBe(false);
      expect(session.authority.currentActivation?.phase).toBe('active');
      // The outage's failed re-acquisitions come first; the recovered one is
      // what moved the writer generation.
      // 障害中に失敗した再取得が先に来て、ライター世代を進めたのは回復後の再取得である。
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ).length,
      ).toBeGreaterThanOrEqual(2);
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(
        session,
        session.authority.committedSequence + 1,
        messageRef,
      );
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'message.commit',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】障害中、アクティベーション更新コミットが実はストアに着地していたのに応答だけ失われた場合、
  // 復旧後に settlePendingAppend() で決着させると、その 1 件を自分のコミットとして採用し
  // （committedSequence +1、renewalSeq 1）、重複コミットせずに以後の書き込みを続けられることを検証。
  it('settles a renewal that landed before its acknowledgement was lost', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let loseFirstAck = true;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        if (
          loseFirstAck &&
          /\/transactions:commit(?:-v2)?$/.test(url) &&
          (JSON.parse(String(init?.body)) as Record<string, unknown>)[
            'operation'
          ] === 'renewActivation'
        ) {
          loseFirstAck = false;
          await originalFetch(input, init);
        }
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const committedBefore = session.authority.committedSequence;
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(session.authority.writesStopped).toBe(false);
      unavailable = false;
      // Let any in-flight settle poll finish, then settle on demand; assert
      // before the renewed lease expires again so a second, legitimate
      // renewal stays outside the window.
      // 送信中の決着ポーリングを終わらせてから、明示的に決着させる。更新されたリースが再び失効する前に
      // アサーションし、2 回目の正当な更新が検査範囲に入らないようにする。
      await vi.advanceTimersByTimeAsync(500);
      await session.authority.settlePendingAppend();
      expect(session.authority.writesStopped).toBe(false);
      expect(session.authority.committedSequence).toBe(committedBefore + 1);
      expect(session.authority.currentActivation?.renewalSeq).toBe(1);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'renewActivation',
        ),
      ).toHaveLength(1);
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(session, committedBefore + 2, messageRef);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'message.commit',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】上と同じ状況で、リプレイ状態を読む呼び出し元（ファネルの新しいエントリー）が、
  // 読む前に settlePendingAppend() で保留中の追記を決着させられることを検証。
  it('settles a pending append on demand before a caller reads replay state', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let loseFirstAck = true;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        if (
          loseFirstAck &&
          /\/transactions:commit(?:-v2)?$/.test(url) &&
          (JSON.parse(String(init?.body)) as Record<string, unknown>)[
            'operation'
          ] === 'renewActivation'
        ) {
          loseFirstAck = false;
          await originalFetch(input, init);
        }
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const committedBefore = session.authority.committedSequence;
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(session.authority.writesStopped).toBe(false);
      unavailable = false;
      // Let any in-flight settle poll finish first: it rides the serial
      // queue, and under fake timers it only completes when timers advance.
      // まず送信中の決着ポーリングを終わらせる。それは直列キューに乗っており、フェイクタイマー下では
      // タイマーを進めたときにしか完了しない。
      await vi.advanceTimersByTimeAsync(500);
      // The funnel's new entry settles on demand before it reads replay.
      // ファネル（入口）の新しいエントリーは、リプレイ状態を読む前に必要に応じて決着させる。
      await session.authority.settlePendingAppend();
      expect(session.authority.writesStopped).toBe(false);
      expect(session.authority.committedSequence).toBe(committedBefore + 1);
      expect(session.authority.currentActivation?.renewalSeq).toBe(1);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'renewActivation',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】結果不明だった追記の位置に、自分のものではない（ダイジェストが異なる）トランザクションが
  // 入っていた場合、他ライターがログを延長したと判断して書き込みを停止（フェンス）し、
  // その後リースの更新も止めることを検証。
  it("fences a journal whose append position holds another writer's transaction", async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let loseFirstAck = true;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        if (
          loseFirstAck &&
          /\/transactions:commit(?:-v2)?$/.test(url) &&
          (JSON.parse(String(init?.body)) as Record<string, unknown>)[
            'operation'
          ] === 'renewActivation'
        ) {
          loseFirstAck = false;
          await originalFetch(input, init);
        }
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      unavailable = false;
      // The revision our renewal occupied now holds a different transaction,
      // as if another writer had extended the log while ours was unknown.
      // 自分の更新が占めたはずのリビジョンに、別のトランザクションが入っている。
      // 自分の結果が不明な間に、別のライターがログを延長したかのような状況。
      server.editStoredTransaction(server.storedTransactions.length - 1, {
        recordDigest: 'f'.repeat(64),
      });
      await vi.advanceTimersByTimeAsync(500);
      await session.authority.settlePendingAppend().catch(() => undefined);
      expect(session.authority.writesStopped).toBe(true);
      // A fenced log must not keep extending the lease it just acquired:
      // the takeover this error asks for can only start once it lapses.
      // フェンスされたログは、取得したばかりのリースを延長し続けてはならない。
      // このエラーが求める引き継ぎ（takeover）は、そのリースが失効して初めて始められるため。
      const renewalsAtFence = server.renewCount;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(server.renewCount).toBe(renewalsAtFence);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】ドメインレコード（goal_state）のコミットが着地後に応答だけ失われても、同じ呼び出しの中で
  // 決着して成功として返ること、同じコマンドの再実行は 2 つ目の本文を公開せずリプレイ（replayed: true）と
  // して同じリソース参照を返すことを検証。冪等性（同一 commandId で 1 回だけコミット）の確認。
  it('replays a landed domain record before publishing a second body', async () => {
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let failing = true;
    let landedOnce = false;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (failing && body['operation'] === 'recordGoalState') {
          if (!landedOnce) {
            landedOnce = true;
            await originalFetch(input, init);
          }
          return jsonResponse(
            { error: { code: 'store_unavailable', message: 'ack lost' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const command = {
        operation: 'recordGoalState',
        commandId: 'goal-lost-ack',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      };
      const request = {
        domain: 'goal_state' as const,
        content: { record: JSON.parse(MESSAGE_BODY.toString('utf8')) },
      };
      // Same-call settlement proves the lost acknowledgement landed on this
      // call, so the caller observes a successful commit.
      // 同じ呼び出し内での決着により、失われた応答のコミットがこの呼び出しで着地したと証明できるので、
      // 呼び出し元からは成功したコミットとして見える。
      await expect(
        session.authority.commitDomainRecord(command, request, {
          class: 'trusted_entry',
        }),
      ).resolves.toMatchObject({ receipt: { replayed: false } });
      failing = false;
      const replayed = await session.authority.commitDomainRecord(
        command,
        request,
        { class: 'trusted_entry' },
      );
      expect(replayed.receipt.replayed).toBe(true);
      const committed = server.commits.find(
        (commit) => commit['operation'] === 'recordGoalState',
      );
      const record = (
        committed?.['resources'] as Array<Record<string, unknown>>
      ).find((resource) => resource['kind'] === 'managed-goal_state');
      expect(replayed.recordRef.resourceId).toBe(record?.['resourceId']);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'recordGoalState',
        ),
      ).toHaveLength(1);
    } finally {
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
    }
  });

  // 【補足】拡張レコード（MCP 設定。契約フィクスチャ JSON を使用）でも同様に、着地済みのコミットを
  // 本文を作り直さずにリプレイし、コミットが 1 回だけであることを検証。
  it('replays a landed extension record before rebuilding its body', async () => {
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let failing = true;
    let landedOnce = false;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (failing && body['operation'] === 'commitMcpConfiguration') {
          if (!landedOnce) {
            landedOnce = true;
            await originalFetch(input, init);
          }
          return jsonResponse(
            { error: { code: 'store_unavailable', message: 'ack lost' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const template = JSON.parse(
        readFileSync(
          new URL(
            './contracts/managed-mcp-record-v1.fixtures.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ).templates.mcp_configuration;
      const command = {
        operation: 'commitMcpConfiguration',
        commandId: 'configure-lost-ack',
        sessionKey: SESSION_KEY,
        contentDigest: 'a'.repeat(64),
      };
      // Same-call settlement proves the lost acknowledgement landed on this
      // call, so the caller observes a successful commit.
      // 同じ呼び出し内での決着により、失われた応答のコミットがこの呼び出しで着地したと証明できるので、
      // 呼び出し元からは成功したコミットとして見える。
      await expect(
        session.authority.commitExtensionRecord(
          command,
          { domain: 'mcp_configuration', record: template },
          { class: 'trusted_entry' },
        ),
      ).resolves.toMatchObject({ receipt: { replayed: false } });
      failing = false;
      await expect(
        session.authority.commitExtensionRecord(
          command,
          { domain: 'mcp_configuration', record: template },
          { class: 'trusted_entry' },
        ),
      ).resolves.toMatchObject({ receipt: { replayed: true } });
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'commitMcpConfiguration',
        ),
      ).toHaveLength(1);
    } finally {
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
    }
  });

  // 【補足】決着処理中のヘッド読み取り（/restore）の間にリースが失効して 409 になっても、
  // ライターを再取得して決着を完了し、書き込みを続けられることを検証。
  it('re-acquires when the read grant lapses during settlement', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let duringSettlement = false;
    let lapsedRead = false;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (duringSettlement && !lapsedRead && url.includes('/restore')) {
        lapsedRead = true;
        vi.setSystemTime(Date.now() + 60_000);
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'lease lapsed during the read',
            },
          },
          409,
        );
      }
      if (unavailable) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      unavailable = false;
      duringSettlement = true;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(lapsedRead).toBe(true);
      expect(session.authority.writesStopped).toBe(false);
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(
        session,
        session.authority.committedSequence + 1,
        messageRef,
      );
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // A claim fenced refusal reaches an ordinary write that was sent before
  // the Harness set the lifecycle claim; it is a non-commit either way.
  // クレームによるフェンス拒否は、ハーネスがライフサイクル・クレームを設定する前に送られた通常の書き込みにも
  // 届く。どちらにせよ非コミット（コミットされていない）である。
  // 【補足】ライフサイクル/コンテキスト圧縮の認可取り消しなど、ロールバック可能な 409 拒否の後でも
  // 書き込み停止にならず、ライター更新を続け、再試行でコミットできる（再取得・seal はしない）ことを検証。
  it.each([
    ['workspace_lifecycle_admission_closed', 'message.commit'],
    ['workspace_lifecycle_claim_fenced', 'message.commit'],
    ['context_compression_authorization_revoked', 'contextCompression'],
    ['workspace_unavailable', 'contextCompression'],
  ])(
    'keeps writer renewal after a rollbackable %s append rejection (%s)',
    async (code, operation) => {
      vi.useFakeTimers({ now: 1_790_000_000_000 });
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const originalFetch = server.fetch.getMockImplementation()!;
      let refused = false;
      server.fetch.mockImplementation(async (input, init) => {
        if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === operation && !refused) {
            refused = true;
            return jsonResponse(
              {
                error: {
                  code,
                  message: 'temporarily held by lifecycle',
                },
              },
              409,
            );
          }
        }
        return originalFetch(input, init);
      });
      try {
        const messageRef = await stores.resourceStore.publish(
          'managed-message',
          MESSAGE_BODY,
        );
        await expect(
          appendMessage(session, 1, messageRef, operation),
        ).rejects.toThrow(ManagedSessionCommitRejectedError);
        expect(session.authority.writesStopped).toBe(false);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(server.renewCount).toBe(1);
        await appendMessage(session, 2, messageRef, operation);
        expect(session.authority.writesStopped).toBe(false);
        expect(
          server.commits.filter((commit) => commit['operation'] === operation),
        ).toHaveLength(1);
        expect(
          server.fetch.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:acquire'),
          ),
        ).toHaveLength(1);
        expect(server.sealCount).toBe(0);
      } finally {
        await session.close().catch(() => undefined);
        await stores.close().catch(() => undefined);
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】アクティベーション更新が障害でリトライ中でも、ライターが明示的に封印（close）されたら
  // リトライを止め、以後は更新も再取得もしないことを検証。
  it('stops activation retries when its writer is explicitly sealed', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeManagedSessionStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let activationRequests = 0;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'renewActivation') {
          activationRequests++;
          return jsonResponse(
            { error: { code: 'store_unavailable', message: 'outage' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      await vi.advanceTimersByTimeAsync(21_000);
      expect(activationRequests).toBe(3);
      expect(session.authority.writesStopped).toBe(false);
      await stores.close();
      expect(server.sealCount).toBe(1);
      expect(server.state).toBe('SEALED');
      await vi.advanceTimersByTimeAsync(90_000);
      expect(activationRequests).toBe(3);
      expect(session.authority.writesStopped).toBe(true);
      expect(server.renewCount).toBe(0);
      expect(
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
    } finally {
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】ライター・リースのバックグラウンド更新が 503 障害で失敗しても（個々のリクエストのリトライを
  // 使い切った場合も含め）、更新スケジュールを諦めずに続け、障害解消後に更新が成功することを検証。
  it.each([false, true])(
    'keeps background renewal after an outage (request retries exhausted=%s)',
    async (exhausted) => {
      vi.useFakeTimers();
      const server = new FakeManagedSessionStore();
      let unavailable = true;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (requestUrl(input).endsWith('/writers:renew') && unavailable) {
          return jsonResponse(
            {
              error: { code: 'store_unavailable', message: 'temporary outage' },
            },
            503,
          );
        }
        return server.fetch(input, init);
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        leaseDurationMs: 1000,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await vi.advanceTimersByTimeAsync(500);
        if (exhausted) await vi.advanceTimersByTimeAsync(1000);
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:renew'),
          ).length,
        ).toBeGreaterThanOrEqual(exhausted ? 3 : 1);
        unavailable = false;
        await vi.advanceTimersByTimeAsync(1500);
        expect(server.renewCount).toBeGreaterThan(0);
      } finally {
        await stores.close();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】403 / 409 による明確な更新拒否はリトライしない（10 秒経っても更新は 1 回だけ）ことを検証。
  it.each([403, 409])(
    'does not retry a refused writer renewal (%s)',
    async (status) => {
      vi.useFakeTimers();
      const server = new FakeManagedSessionStore();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) =>
        requestUrl(input).endsWith('/writers:renew')
          ? jsonResponse(
              { error: { code: 'writer_refused', message: 'refused' } },
              status,
            )
          : server.fetch(input, init),
      );
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        leaseDurationMs: 1000,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).endsWith('/writers:renew'),
          ),
        ).toHaveLength(1);
      } finally {
        await stores.close();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】障害中の更新リトライは、元のグラントのリース期限（ここでは 2 秒）を過ぎたら止まり、
  // 勝手に再取得もしないことを検証。
  it('stops outage retries when the original writer grant expires', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith('/writers:renew')) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await server.fetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 2000,
        });
      }
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      requestTimeoutMs: 100,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await vi.advanceTimersByTimeAsync(5000);
      const renewals = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).endsWith('/writers:renew'),
      ).length;
      expect(renewals).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(renewals);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】stopLocal() は送信中の更新の完了を待って合流し、封印せずにローカルだけ停止することを検証。
  // 停止後は書き込み・close が「locally stopped」で拒否され、更新も再開しないが、
  // ステージ済みリソースはまだ読める（失われない）。
  it('stops locally by joining renewal without sealing or losing staged resources', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (requestUrl(input).endsWith('/writers:renew')) await gate;
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(journal.writerSealed).toBe(false);
      const bytes = Buffer.from('{"retained":true}');
      const ref = await stores.resourceStore.publish('managed-input', bytes);
      await vi.advanceTimersByTimeAsync(500);
      let joined = false;
      const stopped = stores.stopLocal().then(() => {
        joined = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(joined).toBe(false);
      finishRenewal();
      await stopped;
      expect(journal.writerSealed).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(stores.assertWritable()).rejects.toThrow('locally stopped');
      await expect(stores.close()).rejects.toThrow('locally stopped');
      expect(journal.writerSealed).toBe(false);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(1);
      expect(server.sealCount).toBe(0);
      expect(await stores.resourceStore.read(ref)).toEqual(bytes);
    } finally {
      finishRenewal();
      await stores.stopLocal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】送信中の更新と seal が競合した場合、更新の完了後に更新タイマーを再開せず、
  // seal 完了で writerSealed になることを検証（封印後に更新が走らない）。
  it('does not restart renewal while an in-flight renewal races sealing', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    let finishSeal!: () => void;
    const renewalGate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const sealGate = new Promise<void>((resolve) => {
      finishSeal = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetch(input, init);
      if (requestUrl(input).endsWith('/writers:renew')) await renewalGate;
      if (requestUrl(input).endsWith('/writers:seal')) await sealGate;
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(journal.writerSealed).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(
        fetchFn.mock.calls.some(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toBe(true);
      const closing = stores.close();
      finishRenewal();
      await vi.advanceTimersByTimeAsync(0);
      expect(server.sealCount).toBe(1);
      expect(journal.writerSealed).toBe(false);
      finishSeal();
      await closing;
      expect(journal.writerSealed).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(1);
    } finally {
      finishRenewal();
      finishSeal();
      await stores.close();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】seal の受領証が不正（世代不一致・状態が SEALED でない・不正 JSON）なら封印済み扱いにせず、
  // 後の close() でやり直せる（2 回目で SEALED になる）ことを検証。
  it.each(['mismatched generation', 'unsealed state', 'invalid JSON'])(
    'keeps the external writer unsealed after a seal receipt with %s',
    async (failure) => {
      const server = new FakeManagedSessionStore();
      let invalidReceipt = true;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        const response = await server.fetch(input, init);
        if (!requestUrl(input).endsWith('/writers:seal') || !invalidReceipt)
          return response;
        if (failure === 'invalid JSON') {
          return new Response('not JSON', {
            headers: response.headers,
          });
        }
        return jsonResponse({
          ...(await response.json()),
          ...(failure === 'mismatched generation'
            ? { writerGeneration: 2 }
            : { state: 'ACTIVE' }),
        });
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        const journal = await stores.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        expect(journal.writerSealed).toBe(false);
        await expect(stores.close()).rejects.toThrow(
          failure === 'invalid JSON'
            ? 'invalid JSON'
            : 'seal receipt does not match the active writer',
        );
        expect(journal.writerSealed).toBe(false);
        invalidReceipt = false;
        await stores.close();
        expect(journal.writerSealed).toBe(true);
        expect(server.sealCount).toBe(2);
      } finally {
        await stores.stopLocal();
      }
    },
  );

  // Regression for R1-38: a failed close-time seal must not keep the grant
  // on the renewal cadence. The backend re-issues the same writer generation
  // to a same-credential re-acquire during a live lease (the replay branch in
  // ManagedSessionStore.acquireWriter), so a stale client still renewing
  // would seal the journal out from under the freshly re-attached session.
  // The grant simply lapses; a later close() still retries the seal, which
  // the backend accepts without a live lease.
  //
  // 日本語
  // R1-38 の回帰テスト: close 時の seal が失敗しても、グラントを更新サイクルに残してはならない。
  // バックエンドはリース有効中の同一資格情報による再取得に同じライター世代を再発行する
  // （ManagedSessionStore.acquireWriter の replay 分岐）ので、更新を続ける古いクライアントが、
  // 新たに再接続したセッションの足元でジャーナルを封印してしまう。グラントは単に失効させる。
  // 後の close() は seal を再試行し、バックエンドは有効なリース無しでもそれを受け付ける。
  it('lets a same-credential re-attach keep writing after a close-time seal failure', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    const options = {
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    } as const;
    const first = createHttpManagedSessionStores(options);
    const second = createHttpManagedSessionStores(options);
    try {
      const firstJournal = await first.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(firstJournal.writerSealed).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(server.renewCount).toBe(1);

      server.sealFailuresRemaining = 1;
      await expect(first.close()).rejects.toThrow('backend down');
      expect(firstJournal.writerSealed).toBe(false);
      expect(server.sealCount).toBe(1);
      expect(server.state).toBe('ACTIVE');
      // `first` is the only writer in this window, so any renewal here is
      // the failed close's cadence surviving; the later assertions cannot
      // see it, because both stores share one writer identity (review round
      // 2, R2-10).
      // この時間帯のライターは `first` だけなので、ここで更新が起きれば失敗した close の更新サイクルが
      // 生き残っているということ。後のアサーションでは両ストアが 1 つのライター ID を共有するため
      // それを見分けられない（レビュー第 2 回、R2-10）。
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.renewCount).toBe(1);

      // The broker redrives the attach with byte-identical credentials; the
      // backend replays the live lease and hands over the same generation.
      // ブローカーがバイト単位で同一の資格情報で接続をやり直す。バックエンドは有効なリースを
      // リプレイし、同じ世代を引き渡す。
      const secondJournal = await second.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(server.replayedGrants).toBe(1);

      // No renewal cadence survives the failed close: nothing seals the
      // journal from the stale client while the re-attached one works.
      // 失敗した close の後に更新サイクルは残らない。再接続した側が作業している間に、
      // 古いクライアントがジャーナルを封印することはない。
      await vi.advanceTimersByTimeAsync(400_000);
      expect(server.sealCount).toBe(1);
      expect(server.state).toBe('ACTIVE');
      await expect(secondJournal.read()).resolves.toBeDefined();

      // The lapsed grant stays sealable by its own writer, so a caller that
      // retries close() still converges the journal to SEALED.
      // 失効したグラントは自身のライターによってまだ封印可能なので、close() を再試行する呼び出し元は
      // ジャーナルを最終的に SEALED へ収束させられる。
      await first.close();
      expect(firstJournal.writerSealed).toBe(true);
      expect(server.state).toBe('SEALED');
    } finally {
      await first.close().catch(() => undefined);
      await second.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
  // 【補足】封印後に到着した更新がストアにフェンス（409）されても、それを未処理の reject
  // （unhandledRejection）として漏らさず内部で握りつぶすことを検証。process.on でグローバルな
  // unhandledRejection イベントを監視している。
  it('swallows a renewal the Store fences after its writer sealed', async () => {
    vi.useFakeTimers();
    const server = new FakeManagedSessionStore();
    let finishRenewal!: () => void;
    const renewalGate = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    let fencedRenewals = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const renewal = requestUrl(input).endsWith('/writers:renew');
      if (renewal) await renewalGate;
      const response = await server.fetch(input, init);
      if (renewal && response.status === 409) fencedRenewals++;
      return response;
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      leaseDurationMs: 1000,
      fetchFn,
    });
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await vi.advanceTimersByTimeAsync(500);
      const closing = stores.close();
      await vi.advanceTimersByTimeAsync(0);
      finishRenewal();
      await closing;
      await vi.advanceTimersByTimeAsync(0);
      expect(fencedRenewals).toBe(1);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      finishRenewal();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  // 【補足】以下はリトライ方針のテスト群。読み取り（GET /restore）は、通信エラー（TypeError）と
  // 一時的 5xx を合わせて最大 3 回まで試行し、3 回目で成功すればそのまま読めることを検証。
  it('retries journal reads through a transport failure and a transient 5xx', async () => {
    const server = new FakeManagedSessionStore();
    const failures = [
      new TypeError('fetch failed'),
      jsonResponse({ error: { code: 'boom', message: 'stored' } }, 503),
    ];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?') && failures.length > 0) {
        const failure = failures.shift()!;
        if (failure instanceof Error) throw failure;
        return failure;
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await handle.read();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(3);
    } finally {
      await stores.close();
    }
  });

  // 【補足】500/502/503/504 のいずれも一時的エラーとして扱い、2 回失敗しても 3 回目で回復することを検証。
  it.each([500, 502, 503, 504])(
    'recovers a journal read through two transient %i answers',
    async (status) => {
      const server = new FakeManagedSessionStore();
      let dropped = 2;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (requestUrl(input).includes('/restore?') && dropped > 0) {
          dropped--;
          return jsonResponse(
            { error: { code: 'boom', message: 'stored' } },
            status,
          );
        }
        return server.fetch(input, init);
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://session-store.test',
        allowInsecureHttp: true,
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn,
      });
      try {
        const handle = await stores.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        await handle.read();
        expect(
          fetchFn.mock.calls.filter(([input]) =>
            requestUrl(input).includes('/restore?'),
          ),
        ).toHaveLength(3);
      } finally {
        await stores.close();
      }
    },
  );

  // 【補足】一時的エラーが続いて 3 回とも失敗したら、最後の応答の status・remoteCode・details を持つ
  // HttpError を投げ、メッセージにパスと試行回数（failed after 3 attempts）を含めることを検証。
  // read() を 3 回呼ぶので fetch は合計 9 回になる。
  it('answers the last consecutive transient read failure with the path and attempt count', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        return jsonResponse(
          { error: { code: 'boom', message: 'stored', request_id: 'r-3' } },
          503,
        );
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).rejects.toThrow(ManagedSessionStoreHttpError);
      await expect(handle.read()).rejects.toMatchObject({
        status: 503,
        remoteCode: 'boom',
        details: { request_id: 'r-3' },
      });
      await expect(handle.read()).rejects.toThrow(
        /GET \/restore\?[^ ]* failed after 3 attempts/,
      );
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(9);
    } finally {
      await stores.close();
    }
  });

  // 【補足】テナントガード競合（tenant_guard_contended）は通常の試行上限（3 回）とは別枠で、
  // 1 リクエストの時間予算内なら上限を超えてリトライする（ここでは 6 回目で成功）ことを検証。
  it('keeps retrying a contended tenant guard past the attempt cap within one request budget', async () => {
    const server = new FakeManagedSessionStore();
    let contended = 5;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?') && contended > 0) {
        contended--;
        return jsonResponse(
          { error: { code: 'tenant_guard_contended', message: 'held' } },
          503,
        );
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).resolves.toBeDefined();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(6);
    } finally {
      await stores.close();
    }
  });

  // 【補足】ガード競合のリトライを使った後でも、通常の一時エラー用のリトライ枠は残っていること、
  // さらにバックオフ時間はガード分を含む総試行回数ではなく一時エラーの回数で伸びることを（経過時間で）検証。
  it('keeps the transient retry allowance after spending guard retries', async () => {
    const server = new FakeManagedSessionStore();
    let contended = 4;
    let dropped = 2;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?')) {
        if (contended > 0) {
          contended--;
          return jsonResponse(
            { error: { code: 'tenant_guard_contended', message: 'held' } },
            503,
          );
        }
        if (dropped > 0) {
          dropped--;
          throw new TypeError('fetch failed');
        }
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const started = Date.now();
      await expect(handle.read()).resolves.toBeDefined();
      const elapsedMs = Date.now() - started;
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(7);
      // Four 250 ms guard pauses, then the two transient backoffs at
      // their first and second steps (~200 ms and ~400 ms): about 1.7 s.
      // Scaling the transient backoff by the total attempt count instead
      // would sleep ~1.0 s and ~1.2 s there, about 3.3 s in all (#13800
      // R2-6).
      // 250ms のガード待ちが 4 回、その後一時エラーのバックオフが 1 段目・2 段目（約 200ms と約 400ms）で
      // 合計約 1.7 秒。もし一時エラーのバックオフを総試行回数で伸ばすと、そこでそれぞれ約 1.0 秒と約 1.2 秒
      // 待ち、全体で約 3.3 秒になってしまう（#13800 R2-6）。
      expect(elapsedMs).toBeLessThan(2_600);
    } finally {
      await stores.close();
    }
  });

  // 【補足】通常はリトライしない POST（/recovery:block）でも、ガード競合はストアがロールバック済み
  // （何も適用されていない）と分かっているので安全にリトライできる、ということを検証。
  it('retries a contended guard on a non-retryable POST because the store rolled it back', async () => {
    const server = new FakeManagedSessionStore();
    let contended = 4;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/recovery:block') && contended > 0) {
        contended--;
        return jsonResponse(
          { error: { code: 'tenant_guard_contended', message: 'held' } },
          503,
        );
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await stores.assertWritable();
      await handle.blockRecovery!({
        status: 'BLOCKED_RESOURCE',
        detailCode: 'managed_session_test',
      });
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/recovery:block'),
        ),
      ).toHaveLength(5);
    } finally {
      await stores.close();
    }
  });

  // 【補足】イベント取り込み（/events:ingest。ストリーミング出力のバッチ送信）がライター束縛付きで送られ、
  // カーソル不一致の 409 では details.cursor を返すこと、封印後は通常のバッチは拒否されるが
  // 駐車マーカー（end: 'parked'）だけは送れることを検証。
  it('pushes ingest batches as the writer and allows only the park marker after the seal', async () => {
    const server = new FakeManagedSessionStore();
    const ingested: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).endsWith('/events:ingest')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        ingested.push(body);
        if (body['afterSequence'] === 9)
          return jsonResponse(
            {
              error: {
                code: 'managed_event_ingest_cursor_mismatch',
                message: 'behind',
                cursor: 2,
              },
            },
            409,
          );
        return jsonResponse({
          cursor: body['throughSequence'],
          leaseRenewAfterMillis: 20_000,
          terminal: body['end'] === undefined,
        });
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    const request = {
      eventEpoch: 'epoch_1',
      turnId: 'turn_1',
      promptId: 'prompt-1',
      afterSequence: 0,
      throughSequence: 2,
      events: [{ v: 1, id: 1, type: 'session_update', data: {} }],
    };
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await stores.assertWritable();
    await expect(stores.ingestEvents(request)).resolves.toEqual({
      cursor: 2,
      leaseRenewAfterMillis: 20_000,
      terminal: true,
    });
    expect(ingested[0]).toMatchObject({
      workspaceId: SESSION_KEY.workspaceId,
      writerId: 'harness-a',
      writerGeneration: expect.any(Number),
      ...request,
    });
    expect(ingested[0]).not.toHaveProperty('end');
    await expect(
      stores.ingestEvents({ ...request, afterSequence: 9 }),
    ).rejects.toMatchObject({
      remoteCode: 'managed_event_ingest_cursor_mismatch',
      details: { cursor: 2 },
    });

    await stores.close();
    await expect(stores.ingestEvents(request)).rejects.toThrow(
      'writer is not active',
    );
    await expect(
      stores.ingestEvents({ ...request, end: 'parked' }),
    ).resolves.toMatchObject({ cursor: 2, terminal: false });
    expect(ingested.at(-1)).toMatchObject({ end: 'parked' });
  });

  // 【補足】ガード競合が続く場合は、リクエストのタイムアウト（1.5 秒）付近で諦めることを検証。
  // 早すぎる打ち切りも検出できるよう、下限（1.2 秒以上）も確認している。
  it('gives up on a persistently contended guard at the request deadline', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        return jsonResponse(
          { error: { code: 'tenant_guard_contended', message: 'held' } },
          503,
        );
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
      requestTimeoutMs: 1_500,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const started = Date.now();
      await expect(handle.read()).rejects.toMatchObject({
        status: 503,
        remoteCode: 'tenant_guard_contended',
      });
      // The guard retries run until less than one 250 ms pause of the
      // 1 500 ms budget remains, so the give-up lands at about 1 250 ms:
      // pin it from below too, or a client that quits early stays green.
      // ガード・リトライは 1500ms の予算のうち 250ms の待ち 1 回分未満しか残らなくなるまで続くので、
      // 諦めるのは約 1250ms 時点。下からも固定しておかないと、早く諦めるクライアントでもテストが通ってしまう。
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_200);
      expect(Date.now() - started).toBeLessThan(1_500 + 1_000);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ).length,
      ).toBeGreaterThan(3);
    } finally {
      await stores.close();
    }
  });

  // 【補足】通信エラーが 3 回続いた場合は TransportError として、パスと試行回数入りのメッセージで失敗することを検証。
  it('answers the last consecutive transport failure with the path and attempt count', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        throw new TypeError('fetch failed');
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).rejects.toThrow(
        ManagedSessionStoreTransportError,
      );
      await expect(handle.read()).rejects.toThrow(
        /GET \/restore\?[^ ]* failed after 3 attempts/,
      );
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(6);
    } finally {
      await stores.close();
    }
  });

  // 【補足】200 応答の本文がストリーム途中で切れた（ReadableStream が error）読み取りも、
  // 通信エラーとしてリトライすることを検証。
  it('retries a journal read whose response body drops mid-stream', async () => {
    const server = new FakeManagedSessionStore();
    let dropped = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (dropped && requestUrl(input).includes('/restore?')) {
        dropped = false;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"part'));
              controller.error(new TypeError('terminated'));
            },
          }),
          {
            status: 200,
            headers: {
              'Cache-Control': 'no-store',
              'Content-Type': 'application/json',
            },
          },
        );
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await handle.read();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(2);
    } finally {
      await stores.close();
    }
  });

  // 【補足】リソース（バイナリ）読み取りでも、途中切断した本文をリトライし、2 回目で完全なバイトを返すことを検証。
  // ここでは偽サーバーを使わず、acquire / seal / resources だけに応答する最小の fetch を用意している。
  it('retries a resource read whose response body drops mid-stream', async () => {
    const bytes = Buffer.from('{"captured":true}');
    const ref = {
      resourceId: 'segment-mid-stream',
      kind: 'managed-tool-result-content',
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
    let dropped = true;
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith('/writers:acquire'))
        return jsonResponse({
          writerGeneration: 1,
          leaseUntil: Date.now() + 300_000,
          journalRevision: 0,
          committedSequence: 0,
          activationEpoch: 0,
        });
      if (url.endsWith('/writers:seal'))
        return jsonResponse({
          writerGeneration: 1,
          state: 'SEALED',
          replayed: false,
        });
      if (url.includes('/resources/')) {
        if (dropped) {
          dropped = false;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(bytes.subarray(0, 4));
                controller.error(new TypeError('terminated'));
              },
            }),
            {
              status: 200,
              headers: {
                'Cache-Control': 'no-store',
                'Content-Type': 'application/octet-stream',
              },
            },
          );
        }
        return new Response(bytes, {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'Content-Type': 'application/octet-stream',
            'X-Qwen-Resource-Kind': ref.kind,
            'X-Qwen-Resource-Schema-Version': String(ref.schemaVersion),
            'X-Qwen-Resource-Digest': ref.digest,
          },
        });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(stores.resourceStore.read(ref)).resolves.toEqual(bytes);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/resources/'),
        ),
      ).toHaveLength(2);
    } finally {
      await stores.close();
    }
  });

  // 【補足】応答が永遠に返らない（abort されるまで待つ）読み取りが、requestTimeoutMs（60ms）程度で
  // 打ち切られ、全体として 1 タイムアウト分を大きく超えて待たないことを検証。
  it('blocks a wedged read for no longer than one requestTimeoutMs', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>((input, init) =>
      requestUrl(input).includes('/restore?')
        ? new Promise<Response>((_resolve, reject) => {
            const signal = (init as RequestInit | undefined)?.signal;
            signal?.addEventListener('abort', () =>
              reject(signal.reason as Error),
            );
          })
        : server.fetch(input, init),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      requestTimeoutMs: 60,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const started = Date.now();
      await expect(handle.read()).rejects.toThrow(
        ManagedSessionStoreTransportError,
      );
      await expect(handle.read()).rejects.toThrow(/GET \/restore\?/);
      const elapsed = Date.now() - started;
      // One wedged read must settle near one timeout, never three: the
      // deadline-boundary guard races the libuv timer, so a sub-millisecond
      // early abort can add one doomed ~1ms attempt plus backoff; bound the
      // result by the guarantee, not an exact count.
      // 1 回の固まった読み取りは 1 タイムアウト付近で決着すべきで、3 回分かかってはならない。
      // 期限境界のガードは libuv のタイマーと競合するので、1ms 未満早い中断で、必ず失敗する ~1ms の試行と
      // バックオフが 1 回分増えることがある。正確な回数ではなく保証している範囲で結果を縛る。
      expect(elapsed).toBeLessThan(900);
      const restores = fetchFn.mock.calls.filter(([input]) =>
        requestUrl(input).includes('/restore?'),
      );
      expect(restores.length).toBeGreaterThanOrEqual(1);
      expect(restores.length).toBeLessThanOrEqual(3);
    } finally {
      await stores.close();
    }
  });

  // 【補足】404 のような明確な拒否ステータスの読み取りはリトライしない（1 回のみ）ことを検証。
  it('does not retry a read answered with a refusal status', async () => {
    const server = new FakeManagedSessionStore();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (requestUrl(input).includes('/restore?'))
        return jsonResponse(
          { error: { code: 'managed_session_not_found', message: 'gone' } },
          404,
        );
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(handle.read()).rejects.toThrow(ManagedSessionStoreHttpError);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).includes('/restore?'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close();
    }
  });

  // 【補足】冪等なリース更新は送信途中の通信エラーでリトライするが、状態を変える書き込み系 POST
  // （/recovery:block など）は二重適用の恐れがあるので通信エラーでリトライしないことを検証。
  it('retries a lease renewal dropped mid-flight but never a commit', async () => {
    const server = new FakeManagedSessionStore();
    let dropRenew = true;
    let dropBlock = true;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (dropRenew && url.endsWith('/writers:renew')) {
        dropRenew = false;
        throw new TypeError('fetch failed');
      }
      if (dropBlock && url.endsWith('/recovery:block')) {
        dropBlock = false;
        throw new TypeError('fetch failed');
      }
      return server.fetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn,
    });
    try {
      const handle = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await stores.assertWritable();
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:renew'),
        ),
      ).toHaveLength(2);
      await expect(
        handle.blockRecovery!({
          status: 'BLOCKED_RESOURCE',
          detailCode: 'managed_session_test',
        }),
      ).rejects.toThrow(ManagedSessionStoreTransportError);
      expect(
        fetchFn.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/recovery:block'),
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close();
    }
  });

  // 【補足】Stage H（拡張レコード: monitor_run・MCP 設定・フック登録/実行）の統合テスト。
  // 1. レコード本文の中でだけ参照されるリソース（引数・カタログ・メッセージ・プラン）が、レコードと一緒に
  //    コミットの resources に同梱され、無関係な孤児リソースは送られないこと。
  // 2. コミット済み内容から組み立てた読み取り専用スナップショットで、それらを（チャンク part も含め）読めること。
  // 3. 別ライター（harness-b）で再オープンしたとき、タスクビュー・拡張レコード・参照先リソースが
  //    コールドに復元でき、孤児リソースは 404 になること。
  it('commits the resources a Stage H record names and rebuilds it cold', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const first = await open('harness-a', TOKEN_A);
    const commandRef = await first.resources.publish(
      'managed-tool-args',
      Buffer.from('{"command":"tail -f build.log"}', 'utf8'),
    );
    const start = {
      monitorId: 'monitor-1',
      ownerScopeId: 'scope-main',
      commandRef,
      maxEvents: 100,
      idleTimeoutMs: 60_000,
      debounceMs: 0,
      startReceiptRef: null,
      observationSequence: 0,
      lastObservationRef: null,
      notifiedThrough: 0,
      stopReason: null,
      outputRef: null,
      run: {
        state: 'admitted',
        reason: null,
        definition: null,
        executionCallId: 'call-monitor-1',
        effectId: null,
        dispatchId: null,
        deliveryId: null,
        execution: 'intent',
        runtime: null,
        delivery: null,
      },
    };
    const committed = await first.authority.commitExtensionRecord(
      {
        operation: 'commitMonitorRun',
        commandId: 'monitor-1:1',
        sessionKey: SESSION_KEY,
        contentDigest: 'e'.repeat(64),
      },
      { domain: 'monitor_run', record: start },
      { class: 'trusted_entry' },
    );
    // The args are named only inside the body, and still travel with it.
    // 引数リソースは本文の中でしか参照されていないが、それでも本文と一緒に送られる。
    expect(server.commits.at(-1)?.['resources']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: committed.recordRef.resourceId,
          kind: 'managed-monitor_run',
          bytesBase64: expect.any(String),
        }),
        expect.objectContaining({
          resourceId: commandRef.resourceId,
          bytesBase64: Buffer.from('{"command":"tail -f build.log"}').toString(
            'base64',
          ),
        }),
      ]),
    );
    const mcpTemplate = JSON.parse(
      readFileSync(
        new URL(
          './contracts/managed-mcp-record-v1.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ).templates.mcp_configuration as McpConfiguration;
    const commitMcp = (commandId: string, record: unknown) =>
      first.authority.commitExtensionRecord(
        {
          operation: 'commitMcpConfiguration',
          commandId,
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        { domain: 'mcp_configuration', record },
        { class: 'trusted_entry' },
      );
    await commitMcp('configure-1', mcpTemplate);
    const dispatched = {
      ...mcpTemplate,
      run: {
        ...mcpTemplate.run,
        state: 'running',
        execution: 'dispatch_started',
        runtime: { runtimeBindingId: 'binding', generation: '1' },
      },
    };
    await commitMcp('configure-dispatch', dispatched);
    const catalogRef = await first.resources.publish(
      'mcp-catalog',
      Buffer.from('{"tools":[]}'),
    );
    const configured = {
      ...dispatched,
      catalogRef,
      catalogRevision: 1,
      connectionGeneration: 1,
      run: { ...dispatched.run, state: 'settled', execution: 'settled' },
    };
    await commitMcp('configure-settled', configured);
    expect(server.commits.at(-1)?.['resources']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          resourceId: catalogRef.resourceId,
          bytesBase64: Buffer.from('{"tools":[]}').toString('base64'),
        }),
      ]),
    );
    const hookTemplates = JSON.parse(
      readFileSync(
        new URL(
          './contracts/managed-hook-record-v1.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ).templates as {
      hook_registration: HookRegistration;
      hook_execution: HookExecution;
    };
    const registration = { ...hookTemplates.hook_registration, catalogRef };
    const commitHook = (
      commandId: string,
      domain: 'hook_registration' | 'hook_execution',
      record: unknown,
    ) =>
      first.authority.commitExtensionRecord(
        {
          operation: 'commitHookRecord',
          commandId,
          sessionKey: SESSION_KEY,
          contentDigest: 'b'.repeat(64),
        },
        { domain, record },
        { class: 'trusted_entry' },
      );
    for (const state of ['admitted', 'running', 'settled'] as const)
      await commitHook(`register-${state}`, 'hook_registration', {
        ...registration,
        run: { ...registration.run, state },
      });
    const orphanRef = await first.resources.publish(
      'untrusted-user-object',
      Buffer.from('{}'),
    );
    const messageCases = [
      [{ role: 'user', content: 'small snapshot' }],
      [{ role: 'user', content: '😀'.repeat(40_000) }],
    ];
    for (const [index, messages] of messageCases.entries()) {
      const bytes = Buffer.from(JSON.stringify(messages));
      const parts: ManagedSessionDurableRef[] = [];
      if (bytes.length > 60 * 1024) {
        for (let offset = 0; offset < bytes.length; offset += 60 * 1024)
          parts.push(
            await first.resources.publish(
              'managed-hook-message-part',
              bytes.subarray(offset, offset + 60 * 1024),
            ),
          );
      }
      const messagesRef = await first.resources.publish(
        parts.length ? 'managed-hook-message-chunks' : 'managed-hook-messages',
        parts.length ? Buffer.from(JSON.stringify({ parts })) : bytes,
      );
      const planRef = await first.resources.publish(
        'managed-hook-plan',
        Buffer.from(
          JSON.stringify({
            input: { userObject: orphanRef },
            messagesRef,
          }),
        ),
      );
      const executionId = `messages-${index}`;
      await commitHook(executionId, 'hook_execution', {
        ...hookTemplates.hook_execution,
        hookExecutionId: executionId,
        occurrenceId: executionId,
        planRef,
        inputRef: catalogRef,
        onceKey: null,
        run: { ...hookTemplates.hook_execution.run, effectId: executionId },
      });
      const uploaded = server.commits.at(-1)!['resources'] as Array<{
        resourceId: string;
      }>;
      expect(uploaded.map((ref) => ref.resourceId)).toEqual(
        expect.arrayContaining([
          planRef.resourceId,
          messagesRef.resourceId,
          ...parts.map((ref) => ref.resourceId),
        ]),
      );
      expect(uploaded.map((ref) => ref.resourceId)).not.toContain(
        orphanRef.resourceId,
      );
      const snapshotResources = new Map<
        string,
        {
          ref: ManagedSessionDurableRef;
          bytesBase64: string;
          referencedRevisions: number[];
        }
      >();
      for (const [revision, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const { resourceId, kind, schemaVersion, byteLength, digest } = raw;
          const ref = { resourceId, kind, schemaVersion, byteLength, digest };
          const resource = snapshotResources.get(resourceId) ?? {
            ref,
            bytesBase64: (await first.resources.read(ref)).toString('base64'),
            referencedRevisions: [],
          };
          resource.referencedRevisions.push(revision + 1);
          snapshotResources.set(resourceId, resource);
        }
      }
      const transactions = server.commits.map((commit, revision) => ({
        ...commit,
        journalRevision: revision + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: first.authority.committedSequence,
          lastCommitDigest: first.authority.commitProof.committedPrefixHash,
          activationEpoch: first.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources: [...snapshotResources.values()],
      };
      const snapshot = readOnlyManagedSessionSnapshot(snapshotInput);
      expect((await snapshot.journal.read()).committed).toBe(
        first.authority.committedSequence,
      );
      expect(await snapshot.resources.read(messagesRef)).toEqual(
        await first.resources.read(messagesRef),
      );
      for (const part of parts)
        expect(await snapshot.resources.read(part)).toEqual(
          await first.resources.read(part),
        );
      expect(() =>
        readOnlyManagedSessionSnapshot({
          ...snapshotInput,
          resources: [
            ...snapshotInput.resources,
            {
              ref: orphanRef,
              bytesBase64: Buffer.from('{}').toString('base64'),
              referencedRevisions: [transactions.length],
            },
          ],
        }),
      ).toThrow('snapshot resource enumeration conflicts.');
    }
    const views = first.authority.taskViews();
    expect(views).toHaveLength(1);
    await first.close();

    const restored = await open('harness-b', TOKEN_B);
    expect(restored.authority.taskViews()).toEqual(views);
    expect(
      restored.authority.extensionRecordsInDomain('mcp_configuration')[0],
    ).toMatchObject({
      task: null,
      record: configured,
    });
    expect(await restored.resources.read(catalogRef)).toEqual(
      Buffer.from('{"tools":[]}'),
    );
    expect(
      restored.authority.extensionRecord('monitor_run', 'monitor-1'),
    ).toMatchObject({ revision: 1, recordRef: committed.recordRef });
    for (const [index, messages] of messageCases.entries()) {
      const execution = restored.authority.extensionRecord(
        'hook_execution',
        `messages-${index}`,
      )!.record as HookExecution;
      const plan = JSON.parse(
        (await restored.resources.read(execution.planRef)).toString(),
      ) as { messagesRef: ManagedSessionDurableRef };
      let bytes = await restored.resources.read(plan.messagesRef);
      if (plan.messagesRef.kind === 'managed-hook-message-chunks') {
        const manifest = JSON.parse(bytes.toString()) as {
          parts: ManagedSessionDurableRef[];
        };
        bytes = Buffer.concat(
          await Promise.all(
            manifest.parts.map((ref) => restored.resources.read(ref)),
          ),
        );
      }
      expect(JSON.parse(bytes.toString('utf8'))).toEqual(messages);
    }
    await expect(restored.resources.read(orphanRef)).rejects.toMatchObject({
      status: 404,
    });
    await restored.close();
  });

  it('writes the Stage H transactions that the Java store replays', async () => {
    // ManagedSessionStoreIntegrationTest sends these requests to the Java
    // Session store, which must accept them and project the same tasks.
    // ManagedSessionStoreIntegrationTest（Java 側）はこれらのリクエストを Java の Session Store に送り、
    // Store はそれを受け入れて同じタスクを投影（project）できなければならない。
    // 【補足】TypeScript と Java の契約をそろえるゴールデン（期待値固定）テスト。ID と時刻を固定して
    // 決定的なコミット列を作り、フィクスチャ JSON と完全一致を確認する。環境変数 QWEN_WRITE_GOLDEN=1 で
    // 実行するとフィクスチャを再生成する。
    const fixture = new URL(
      './contracts/managed-extension-journal-v1.fixtures.json',
      import.meta.url,
    );
    vi.useFakeTimers({ now: 1_790_000_000_000, toFake: ['Date'] });
    ids.fixed = true;
    ids.next = 0;
    try {
      const server = new FakeManagedSessionStore();
      const runtimeBaseDir = await mkdtemp(
        path.join(tmpdir(), 'managed-http-golden-'),
      );
      temporaryDirectories.push(runtimeBaseDir);
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: server.fetch,
      });
      const session = await openManagedSession({
        runtimeBaseDir,
        sessionId: SESSION_KEY.sessionId,
        transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        workerId: 'harness-a',
        activationLeaseDurationMs: 60_000,
        journalStore: stores.journalStore,
        resourceStore: stores.resourceStore,
        create: {
          definitionRef: await stores.resourceStore.publish(
            'managed-session-definition',
            Buffer.from('{}', 'utf8'),
          ),
          rootSnapshotRef: await stores.resourceStore.publish(
            'managed-session-root-snapshot',
            Buffer.from('{}', 'utf8'),
          ),
          createdBy: 'test',
        },
      });
      const command = (commandId: string) => ({
        operation: 'commitMonitorRun',
        commandId,
        sessionKey: SESSION_KEY,
        contentDigest: 'e'.repeat(64),
      });
      const start = {
        monitorId: 'monitor-1',
        ownerScopeId: 'scope-main',
        commandRef: await session.resources.publish(
          'managed-tool-args',
          Buffer.from('{"command":"tail -f build.log"}', 'utf8'),
        ),
        maxEvents: 100,
        idleTimeoutMs: 60_000,
        debounceMs: 0,
        startReceiptRef: null,
        observationSequence: 0,
        lastObservationRef: null,
        notifiedThrough: 0,
        stopReason: null,
        outputRef: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: null,
          executionCallId: 'call-monitor-1',
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'intent',
          runtime: null,
          delivery: null,
        },
      };
      await session.authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: start },
        { class: 'trusted_entry' },
      );
      vi.setSystemTime(1_790_000_001_000);
      // The second revision also queues a notification, so its transaction
      // holds the record event, the input and the wake.
      // 2 番目のリビジョンは通知もキューに積むので、そのトランザクションにはレコードイベント・入力・
      // wake（起床）が含まれる。
      await session.authority.commitExtensionRecord(
        command('monitor-1:2'),
        {
          domain: 'monitor_run',
          record: {
            ...start,
            run: {
              ...start.run,
              execution: 'dispatch_started',
              runtime: { runtimeBindingId: 'binding-1', generation: '1' },
            },
          },
          input: {
            inputId: 'monitor-1:notify:1',
            turnId: 'monitor-1:notify:1',
            source: 'monitor',
            contentRef: await session.resources.publish(
              'managed-input',
              Buffer.from('{"text":"build.log changed"}', 'utf8'),
            ),
            deadline: null,
            admissionRef: await session.resources.publish(
              'managed-admission',
              Buffer.from('{}', 'utf8'),
            ),
            wakeReason: 'input',
          },
        },
        { class: 'trusted_entry' },
      );
      vi.setSystemTime(1_790_000_002_000);
      // A free-form cancel target names the five ref fields in a json
      // position: the writer must not collect it, and the oracle below
      // answers from the writer's own contract, so the two cannot drift.
      // 自由形式のキャンセル対象は json 位置に 5 つの参照フィールドを持つ。ライターはそれを収集しては
      // ならず、下のオラクルはライター自身の契約から答えるので、両者がずれることはない。
      await session.authority.appendExecutionEvent(
        {
          operation: 'requestCancel',
          commandId: 'cancel-1',
          sessionKey: SESSION_KEY,
          contentDigest: 'e'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'cancel:req-1',
          sessionKey: SESSION_KEY,
          kind: 'cancel.requested',
          occurredAt: 1_790_000_002_000,
          payload: {
            requestId: 'req-1',
            target: {
              resourceId: 'not-a-ref',
              kind: 'not-a-ref-kind',
              schemaVersion: 1,
              byteLength: 2,
              digest: 'not-a-digest',
            },
            reason: 'user asked',
            requestedBy: 'test',
          },
        }),
        { class: 'trusted_entry' },
      );
      const written = {
        contractVersion: 1,
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        commits: server.commits,
        tasks: session.authority.taskViews(),
      };
      await session.close();
      if (process.env['QWEN_WRITE_GOLDEN'] === '1') {
        writeFileSync(fixture, `${JSON.stringify(written, null, 2)}\n`);
      }
      // Every ref a commit's own records declare must ship in that commit's
      // resources. This reads the writer's output rather than the fixture, so
      // regenerating the golden cannot launder a ref-collection regression
      // into a pass. One-directional by design: resources also carries the
      // transitive closure of refs nested inside resource bodies.
      // コミット自身のレコードが宣言するすべての参照は、そのコミットの resources に含まれていなければならない。
      // これはフィクスチャではなくライターの出力を読むので、ゴールデンを再生成しても参照収集の退行を
      // 合格にすり替えることはできない。意図的に一方向のみ: resources にはリソース本文内に入れ子になった
      // 参照の推移的閉包（transitive closure）も含まれる。
      for (const commit of written.commits) {
        const declared = refsDeclaredBy(String(commit['recordBytesBase64']));
        const shipped = new Set(
          (commit['resources'] as ManagedSessionDurableRef[]).map(
            (ref) => ref.resourceId,
          ),
        );
        for (const ref of declared) {
          expect(shipped.has(ref.resourceId)).toBe(true);
        }
      }
      expect(written).toEqual(JSON.parse(readFileSync(fixture, 'utf8')));
    } finally {
      ids.fixed = false;
      vi.useRealTimers();
    }
  });

  // 【補足】cancel.requested の target（自由形式 json）に参照と同じ形の値があっても、
  // スキーマで宣言された位置ではないので収集せず、resources が空のままコミットされることを検証。
  it('commits a cancel.requested whose free-form target names the five ref fields', async () => {
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      // The target is a well-formed ref in a free-form json position: only a
      // harvester that collects refs beyond the schema-declared positions
      // would ship it, and this assertion fails on exactly that widening.
      // target は自由形式の json 位置にある正しい形の参照。スキーマ宣言位置以外の参照まで集める収集器だけが
      // これを送ってしまい、このアサーションはまさにその拡大で失敗する。
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'requestCancel',
          commandId: 'cancel-1',
          sessionKey: SESSION_KEY,
          contentDigest: 'd'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'cancel:req-1',
          sessionKey: SESSION_KEY,
          kind: 'cancel.requested',
          occurredAt: 1,
          payload: {
            requestId: 'req-1',
            target: { ...outcomeRef },
            reason: 'user asked',
            requestedBy: 'test',
          },
        }),
        { class: 'trusted_entry' },
      );
      const commit = server.commits.at(-1);
      expect(commit).toMatchObject({ operation: 'requestCancel' });
      expect(commit?.['resources']).toEqual([]);
    } finally {
      await session.close();
    }
  });

  // 【補足】既存トランスクリプトの上で再オープンする場合のヘッダーが参照する「ベース・トランスクリプト証明
  // （baseTranscriptProof）」が、定義・ルートスナップショットと合わせて genesis コミットに同梱される
  // （resources が 3 件）ことを検証。
  it('commits the base transcript proof a reopen-over-existing-transcript header names', async () => {
    const server = new FakeManagedSessionStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    try {
      const definitionRef = await stores.resourceStore.publish(
        'managed-session-definition',
        Buffer.from('{}', 'utf8'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}', 'utf8'),
      );
      const proofRef = await stores.resourceStore.publish(
        'managed-transcript-proof',
        Buffer.from('proof', 'utf8'),
      );
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      // A replacement writer adopting a sealed session reopens over the base
      // transcript and its header names the proof; no writer in this repo
      // emits one yet, so the genesis records are written by hand.
      // 封印済みセッションを引き継ぐ交代ライターは、ベース・トランスクリプトの上で再オープンし、そのヘッダーが
      // 証明を参照する。このリポジトリのライターはまだそれを出力しないので、genesis レコードは手書きする。
      await journal.appendTransaction([
        {
          uuid: 'record-engine',
          parentUuid: null,
          sessionId: SESSION_KEY.sessionId,
          timestamp: '2026-09-22T00:00:00.000Z',
          type: 'system',
          subtype: 'session_execution_engine',
          cwd: '/workspace',
          version: 'test',
          systemPayload: { version: 1, engine: 'managed' },
        },
        {
          uuid: 'record-header',
          parentUuid: 'record-engine',
          sessionId: SESSION_KEY.sessionId,
          timestamp: '2026-09-22T00:00:00.000Z',
          type: 'system',
          subtype: 'managed_session_header_v1',
          cwd: '/workspace',
          version: 'test',
          managedSession: {
            formatVersion: 1,
            minimumReader: 'managed-session/1',
            sessionKey: SESSION_KEY,
            engine: 'managed',
            definitionRef,
            rootSnapshotRef,
            createdBy: 'test',
            baseTranscriptProof: proofRef,
          },
        },
      ]);
      expect(server.commits).toHaveLength(1);
      expect(server.commits[0]).toMatchObject({ operation: 'session.create' });
      const resources = server.commits[0]?.['resources'] as Array<
        Record<string, unknown>
      >;
      expect(resources).toHaveLength(3);
      expect(resources.map((resource) => resource['resourceId'])).toEqual(
        expect.arrayContaining([
          definitionRef.resourceId,
          rootSnapshotRef.resourceId,
          proofRef.resourceId,
        ]),
      );
    } finally {
      await stores.close();
    }
  });

  // 【補足】ブロックされたシェル実行の受領証（resultRef が null）でも、受領証の resources にだけ載っている
  // マニフェストがコミットに同梱されることを検証。
  it('commits the manifest a blocked tool receipt carries only in its resources', async () => {
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      // A blocked Shell capture commits its receipt with resultRef null, so
      // the manifest reaches the store only through the receipt's resources.
      // ブロックされたシェルのキャプチャは resultRef を null として受領証をコミットするので、
      // マニフェストがストアに届く経路は受領証の resources だけである。
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      const manifestRef = await session.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.manifest,
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-blocked',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:blocked',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-blocked',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [manifestRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      const commit = server.commits.at(-1);
      expect(commit).toMatchObject({ operation: 'recordToolResult' });
      expect(
        (commit?.['resources'] as Array<Record<string, unknown>>).map(
          (resource) => resource['resourceId'],
        ),
      ).toContain(manifestRef.resourceId);
    } finally {
      await session.close();
    }
  });

  it('still inspects a snapshot whose manifest names an unstaged page (#13930 R1-43)', async () => {
    // A manifest committed before the closure edge shipped names page
    // envelopes the store never uploaded. The read-side walk drops the
    // dangling page ref instead of ruling the whole snapshot corrupt —
    // remove the tolerance and the construction below throws.
    // 閉包の辺（manifest → page）が導入される前にコミットされたマニフェストは、ストアにアップロードされて
    // いないページ・エンベロープを参照している。読み取り側の走査は、スナップショット全体を破損と判定せず、
    // ぶら下がったページ参照を落とす。この許容を外すと、下のスナップショット構築が例外を投げる。
    // 【補足】後方互換（旧形式データの読み取り）を守るための回帰テスト。
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const pageRef = await session.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.page,
        Buffer.from('abc', 'utf8'),
      );
      const manifest = Buffer.from(
        JSON.stringify({
          toolResult: 'managed-tool-result/1',
          type: 'manifest',
          tenantId: 'tenant',
          sessionId: 'session',
          turnId: 'turn',
          executionCallId: 'execution',
          callId: 'call',
          invocationDigest: `sha256:${'a'.repeat(64)}`,
          bindingGeneration: '1',
          captureId: 'capture',
          revision: 1,
          executionStatus: 'success',
          exitCode: 0,
          signal: null,
          captureScope: 'process_pipes',
          capturePolicy: 'complete_required',
          captureStatus: 'complete',
          captureReason: null,
          upstreamTruncated: false,
          contents: [
            {
              streamId: 'stdout',
              role: 'stdout',
              mimeType: 'application/octet-stream',
              state: 'sealed',
              byteLength: 3,
              digest: 'b'.repeat(64),
              missingRanges: [],
              body: {
                pages: [{ ref: pageRef, segmentCount: 1, byteLength: 3 }],
              },
            },
            {
              streamId: 'stderr',
              role: 'stderr',
              mimeType: 'application/octet-stream',
              state: 'sealed',
              byteLength: 0,
              digest: 'c'.repeat(64),
              missingRanges: [],
              body: { pages: [] },
            },
          ],
        }),
        'utf8',
      );
      const manifestRef = await session.resources.publish(
        MANAGED_TOOL_RESULT_KINDS.manifest,
        manifest,
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-paged',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:paged',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-paged',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [manifestRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      // Build the snapshot rows exactly the way the writer shipped them,
      // then drop the page body — the pre-closure-edge shape.
      // ライターが送ったとおりにスナップショットの行を組み立て、その後ページ本文を落とす
      // （閉包の辺が導入される前の形）。
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resources = [] as Array<{
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }>;
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          resources.push({
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [index + 1],
          });
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources,
      };
      const snapshot = readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== pageRef.resourceId,
        ),
      });
      expect(await snapshot.resources.read(manifestRef)).toEqual(
        await session.resources.read(manifestRef),
      );
      // Reading the absent page honestly reports its absence; the load
      // just no longer condemns the entire snapshot for it.
      // 欠けたページを読むと正直に不在を報告する。ただ、ロード時にそれを理由にスナップショット全体を
      // 不正と判定しなくなっただけ。
      await expect(snapshot.resources.read(pageRef)).rejects.toThrow(
        'snapshot resource is missing.',
      );
      // The tolerance is page-scoped: the manifest itself is a direct
      // reference of the receipt event, so dropping it is condemned by the
      // direct-reference guard before the walk ever runs.
      // 許容はページに限定される。マニフェスト自体は受領証イベントの直接参照なので、それを落とすと
      // 走査が始まる前に直接参照のガードによって不正と判定される。
      expect(() =>
        readOnlyManagedSessionSnapshot({
          ...snapshotInput,
          resources: snapshotInput.resources.filter(
            ({ ref }) => ref.resourceId !== manifestRef.resourceId,
          ),
        }),
      ).toThrow('snapshot direct resource reference is missing.');
    } finally {
      await session.close();
    }
  });

  // 【補足】上のページ版と同じく、旧形式の拡張バンドルが未アップロードの contributions を参照していても
  // スナップショットを検査（読み取り）できることを検証する後方互換テスト。
  it('still inspects a snapshot whose bundle names an unstaged contributions child (R3-1)', async () => {
    // A bundle committed before the contributions closure edge shipped names
    // a contributions child the store never uploaded. The read-side walk drops
    // the dangling contributions ref instead of ruling the whole snapshot
    // corrupt — remove the tolerance and the construction below throws.
    // contributions の閉包の辺が導入される前にコミットされたバンドルは、ストアにアップロードされていない
    // contributions 子リソースを参照している。読み取り側の走査は、スナップショット全体を破損と判定せず、
    // ぶら下がった contributions 参照を落とす。この許容を外すと、下の構築が例外を投げる。
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const contributionsRef = await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from(JSON.stringify({ parts: [] }), 'utf8'),
      );
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef }] }),
          'utf8',
        ),
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-bundle',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:bundle',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-bundle',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [bundleRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      // Build the snapshot rows exactly the way the writer shipped them,
      // then drop the contributions body — the pre-closure-edge shape.
      // ライターが送ったとおりにスナップショットの行を組み立て、その後 contributions 本文を落とす
      // （閉包の辺が導入される前の形）。
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resources = [] as Array<{
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }>;
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          resources.push({
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [index + 1],
          });
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources,
      };
      const snapshot = readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== contributionsRef.resourceId,
        ),
      });
      expect(await snapshot.resources.read(bundleRef)).toEqual(
        await session.resources.read(bundleRef),
      );
      // Reading the absent contributions honestly reports its absence; the
      // load just no longer condemns the entire snapshot for it.
      // 欠けた contributions を読むと正直に不在を報告する。ただ、ロード時にそれを理由にスナップショット
      // 全体を不正と判定しなくなっただけ。
      await expect(snapshot.resources.read(contributionsRef)).rejects.toThrow(
        'snapshot resource is missing.',
      );
      // The tolerance is contributions-scoped: the bundle itself is a direct
      // reference of the receipt event, so dropping it is condemned by the
      // direct-reference guard before the walk ever runs.
      // 許容は contributions に限定される。バンドル自体は受領証イベントの直接参照なので、それを落とすと
      // 走査が始まる前に直接参照のガードによって不正と判定される。
      expect(() =>
        readOnlyManagedSessionSnapshot({
          ...snapshotInput,
          resources: snapshotInput.resources.filter(
            ({ ref }) => ref.resourceId !== bundleRef.resourceId,
          ),
        }),
      ).toThrow('snapshot direct resource reference is missing.');
    } finally {
      await session.close();
    }
  });

  // 【補足】コミット側の後方互換テスト: 閉包が永続化済みの旧形式バンドルに到達しても、未アップロードの
  // contributions 子で失敗せず、バンドルは含めて子だけを除外してコミットできることを検証。
  it('commits a closure reaching a persisted legacy bundle whose contributions child was never staged (R6-1)', async () => {
    // The commit-side counterpart of the read-side tolerance: a later commit
    // whose closure reaches a legacy bundle must not abort on the bundle's
    // never-uploaded contributions child. Remove the skip and this throws
    // 'Resource not found.' instead of resolving.
    // 読み取り側の許容に対応するコミット側の対策: 閉包が旧形式（legacy）バンドルに到達する後のコミットは、
    // そのバンドルの一度もアップロードされていない contributions 子リソースで中断してはならない。
    // スキップを外すと、成功する代わりに「Resource not found.」を投げる。
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const contributionsRef = await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from(JSON.stringify({ parts: [] }), 'utf8'),
      );
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef }] }),
          'utf8',
        ),
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-legacy-bundle',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:legacy-bundle',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-legacy-bundle',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [bundleRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      // Simulate the pre-closure-edge shape: the persisted bundle names a
      // contributions child the store never uploaded.
      // 閉包の辺が導入される前の形を再現する: 永続化済みのバンドルが、ストアにアップロードされていない
      // contributions 子リソースを参照している。
      (
        server as unknown as { resources: Map<string, unknown> }
      ).resources.delete(contributionsRef.resourceId);
      // A later commit whose closure reaches the legacy bundle resolves and
      // keeps the bundle in the census; the absent child is dropped, not fatal.
      // 閉包が旧形式バンドルに到達する後のコミットは成功し、バンドルは集計（census）に残る。
      // 欠けた子リソースは落とされるだけで、致命的エラーにはならない。
      const census = await (
        stores.resourceStore as unknown as {
          commitResources(
            refs: readonly ManagedSessionDurableRef[],
          ): Promise<Array<{ resourceId: string }>>;
        }
      ).commitResources([bundleRef]);
      const ids = census.map((resource) => resource.resourceId);
      expect(ids).toContain(bundleRef.resourceId);
      expect(ids).not.toContain(contributionsRef.resourceId);
    } finally {
      await session.close();
    }
  });

  // 【補足】contributions マニフェストが未アップロードの part を参照する旧形式スナップショットも検査でき、
  // part を読むと不在エラーになるがマニフェストは読めることを検証。
  it('inspects a snapshot whose contributions manifest names an unstaged part (R7-1)', async () => {
    // Entrance 1: pre-edge snapshots hold the contributions manifest but never
    // its part rows. The inspection walk must degrade the absent part, not
    // condemn the snapshot; a directly declared missing ref stays fatal.
    // 入口 1: 辺の導入前のスナップショットは contributions マニフェストを持つが、その part 行は持たない。
    // 検査の走査は欠けた part を（不在として）格下げ扱いにし、スナップショットを不正と判定してはならない。
    // 直接宣言された参照の欠落は引き続き致命的。
    const server = new FakeManagedSessionStore();
    const { session } = await bootStoresAndSession(server);
    try {
      const partRef = await session.resources.publish(
        'managed-extension-contributions-part',
        Buffer.from('{}', 'utf8'),
      );
      const contributionsRef = await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from(JSON.stringify({ parts: [partRef] }), 'utf8'),
      );
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef }] }),
          'utf8',
        ),
      );
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'receipt-legacy-part',
          sessionKey: SESSION_KEY,
          contentDigest: 'a'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:legacy-part',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-legacy-part',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [bundleRef],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resources = [] as Array<{
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }>;
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
          const ref = {
            resourceId: raw.resourceId,
            kind: raw.kind,
            schemaVersion: raw.schemaVersion,
            byteLength: raw.byteLength,
            digest: raw.digest,
          };
          resources.push({
            ref,
            bytesBase64: (await session.resources.read(ref)).toString('base64'),
            referencedRevisions: [index + 1],
          });
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources,
      };
      // Drop only the part body — the manifest and bundle remain.
      // part の本文だけを落とす（マニフェストとバンドルは残る）。
      const snapshot = readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== partRef.resourceId,
        ),
      });
      expect(await snapshot.resources.read(contributionsRef)).toEqual(
        await session.resources.read(contributionsRef),
      );
      await expect(snapshot.resources.read(partRef)).rejects.toThrow(
        'snapshot resource is missing.',
      );
    } finally {
      await session.close();
    }
  });

  // 【補足】ステージ済み（未コミット）の旧形式バンドルについても、欠けた子を除外してコミットできることを検証。
  it('commits a staged legacy bundle whose contributions child was never uploaded (R7-1)', async () => {
    // Entrance 2: hosted-extension-session re-publishes the active bundle on
    // every apply, so the bundle is STAGED while its legacy contributions child
    // was never uploaded. The staged arm must degrade the absent child too.
    // 入口 2: hosted-extension-session は apply のたびにアクティブなバンドルを公開し直すので、バンドルは
    // ステージ（STAGED）状態なのに、その旧形式の contributions 子リソースは一度もアップロードされていない。
    // ステージ済みの分岐でも、欠けた子リソースを格下げ扱いにしなければならない。
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const absentChild: ManagedSessionDurableRef = {
        resourceId: 'legacy-contributions-never-uploaded',
        kind: 'managed-extension-contributions',
        schemaVersion: 1,
        byteLength: 2,
        digest: 'a'.repeat(64),
      };
      // Stage the bundle naming the absent child; do not commit it first.
      // 欠けた子を参照するバンドルをステージする。先にコミットはしない。
      const bundleRef = await stores.resourceStore.publish(
        'managed-extension-config-bundle',
        Buffer.from(
          JSON.stringify({ packages: [{ contributionsRef: absentChild }] }),
          'utf8',
        ),
      );
      const census = await (
        stores.resourceStore as unknown as {
          commitResources(
            refs: readonly ManagedSessionDurableRef[],
          ): Promise<Array<{ resourceId: string }>>;
        }
      ).commitResources([bundleRef]);
      const ids = census.map((resource) => resource.resourceId);
      expect(ids).toContain(bundleRef.resourceId);
      expect(ids).not.toContain(absentChild.resourceId);
    } finally {
      await session.close();
    }
  });

  // 【補足】config_install レコードの閉包に関する総合テスト:
  // 1. 永続化済みレコードに対する commitResources() が、レコードが参照するバンドル・ルートスナップショット・
  //    stage ack まで閉包に含めること。
  // 2. 修正前の形（コミットの resources にレコード本体しか無く、子リソースが欠けている）のスナップショットでも
  //    読み取り専用スナップショットとして読め、欠けた子は「missing」として報告されること。
  // 3. ネイティブ・スナップショット経由で別ライターがジャーナルを復元すると、通常の読み取りと同じ結果になること。
  it('keeps pre-fix config_install snapshots readable and commits a persisted record closure', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    let recovered: HttpManagedSessionStores | undefined;
    try {
      const bundleRef = await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from('{}', 'utf8'),
      );
      const rootSnapshotRef = await session.resources.publish(
        'managed-extension-root',
        Buffer.from('{}', 'utf8'),
      );
      const stageAckRefs = await Promise.all([
        session.resources.publish(
          'managed-extension-stage-ack',
          Buffer.from('{"stage":"host"}', 'utf8'),
        ),
        session.resources.publish(
          'managed-extension-stage-ack',
          Buffer.from('{"stage":"runtime"}', 'utf8'),
        ),
      ]);
      const operationId = randomUUID();
      const content = {
        kind: 'hosted-extension-config',
        formatVersion: 1,
        command: {
          operationId,
          actorKey: 'b'.repeat(64),
          expectedRevision: 0,
          extensions: [],
        },
        mode: 'apply',
        phaseOperationId: operationId,
        configRevision: 1,
        previousConfigRevision: 0,
        phase: 'preparing',
        previousBundleRef: null,
        restoresBundleRef: null,
        bundleRef,
        rootSnapshotRef,
        stageAckRefs: [],
        enableAckRefs: [],
        error: null,
      } as const;
      const preparingReceipt = await session.authority.commitDomainRecord(
        {
          operation: 'extensionConfig.apply.preparing',
          commandId: operationId,
          sessionKey: SESSION_KEY,
          contentDigest: 'c'.repeat(64),
        },
        { domain: 'config_install', content },
        { class: 'trusted_entry' },
      );
      const receipt = await session.authority.commitDomainRecord(
        {
          operation: 'extensionConfig.apply.prepared',
          commandId: operationId,
          sessionKey: SESSION_KEY,
          contentDigest: 'c'.repeat(64),
        },
        {
          domain: 'config_install',
          content: {
            ...content,
            phase: 'prepared',
            stageAckRefs,
          },
        },
        { class: 'trusted_entry' },
      );
      expect(receipt.recordRef.kind).toBe('managed-config_install');

      // After the domain commit releases its staged rows, this call exercises
      // the persisted arm gated by isReferenceContainer.
      // ドメインコミットがステージ済みの行を解放した後なので、この呼び出しは isReferenceContainer で
      // 制御される「永続化済み」側の分岐を実行する。
      interface CommittingResourceStore {
        commitResources(
          refs: readonly ManagedSessionDurableRef[],
        ): Promise<Array<{ resourceId: string }>>;
      }
      // The public fixture type exposes publish/read only; this test pins the
      // store's private commit walk through its checked-in contract.
      // 公開されているフィクスチャ型は publish / read しか見せないので、このテストはストアの非公開の
      // コミット走査を、リポジトリに置かれた契約（インターフェース）を通して固定する。
      const committingStore =
        stores.resourceStore as unknown as CommittingResourceStore;
      const census = await committingStore.commitResources([receipt.recordRef]);
      expect(census.map((resource) => resource.resourceId)).toEqual(
        expect.arrayContaining([
          receipt.recordRef.resourceId,
          bundleRef.resourceId,
          rootSnapshotRef.resourceId,
          ...stageAckRefs.map((ref) => ref.resourceId),
        ]),
      );

      // A later transaction directly carries one child, proving a child first
      // committed after the record's revision does not condemn the old edge.
      // 後のトランザクションが子の 1 つを直接運ぶ。レコードのリビジョンより後に初めてコミットされた子が、
      // 古い辺を不正と判定させないことを証明する。
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from('{}', 'utf8'),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: 'config-install-late-child',
          sessionKey: SESSION_KEY,
          contentDigest: 'd'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'receipt:config-install-late-child',
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: 'execution-config-install-late-child',
            toolOutcomeRef: outcomeRef,
            resultRef: null,
            resources: [stageAckRefs[0]],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );

      const configRecordByOperation = new Map([
        ['extensionConfig.apply.preparing', preparingReceipt.recordRef],
        ['extensionConfig.apply.prepared', receipt.recordRef],
      ]);
      for (const commit of server.commits) {
        const recordRef = configRecordByOperation.get(
          String(commit['operation']),
        );
        if (recordRef === undefined) continue;
        commit['resources'] = (
          commit['resources'] as Array<Record<string, unknown>>
        ).filter((resource) => resource['resourceId'] === recordRef.resourceId);
      }
      for (const ref of [bundleRef, rootSnapshotRef, stageAckRefs[1]!]) {
        server.deleteResource(ref);
      }

      const transactions = server.commits.map((commit, index) => ({
        ...commit,
        journalRevision: index + 1,
        recordEncoding: 'identity',
        byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
          .length,
      }));
      const resourcesById = new Map<
        string,
        {
          ref: ManagedSessionDurableRef;
          bytesBase64: string;
          referencedRevisions: number[];
        }
      >();
      for (const [index, commit] of server.commits.entries()) {
        for (const raw of commit['resources'] as Array<
          Record<string, unknown>
        >) {
          const ref = {
            resourceId: String(raw['resourceId']),
            kind: String(raw['kind']),
            schemaVersion: Number(raw['schemaVersion']),
            byteLength: Number(raw['byteLength']),
            digest: String(raw['digest']),
          };
          const bytesBase64 = (await session.resources.read(ref)).toString(
            'base64',
          );
          const row = resourcesById.get(ref.resourceId);
          if (row === undefined) {
            resourcesById.set(ref.resourceId, {
              ref,
              bytesBase64,
              referencedRevisions: [index + 1],
            });
          } else {
            row.referencedRevisions.push(index + 1);
          }
        }
      }
      const snapshotInput = {
        format: 'qwen-csi-receipt-checkpoint-snapshot/1',
        sessionKey: SESSION_KEY,
        head: {
          state: 'ACTIVE',
          writerGeneration: 1,
          journalRevision: transactions.length,
          committedSequence: session.authority.committedSequence,
          lastCommitDigest: session.authority.commitProof.committedPrefixHash,
          activationEpoch: session.activation.epoch,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        },
        transactions,
        resources: [...resourcesById.values()],
      };
      const snapshot = readOnlyManagedSessionSnapshot(snapshotInput);
      expect(await snapshot.resources.read(receipt.recordRef)).toEqual(
        await session.resources.read(receipt.recordRef),
      );
      expect(await snapshot.resources.read(stageAckRefs[0]!)).toEqual(
        await session.resources.read(stageAckRefs[0]!),
      );
      await expect(snapshot.resources.read(stageAckRefs[1]!)).rejects.toThrow(
        'snapshot resource is missing.',
      );

      const expected = await (
        await stores.journalStore.open({ sessionKey: SESSION_KEY })
      ).read();
      const fixture = nativeSnapshotFixture(
        server,
        server.storedTransactions.length,
      );
      await stores.stopLocal();
      recovered = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn: fixture.fetchFn,
      });
      const journal = await recovered.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      expect(await journal.read()).toEqual(expected);
    } finally {
      await recovered?.stopLocal().catch(() => undefined);
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
    }
  });

  // 【補足】偽サーバーの先頭 coverage 件のトランザクションから「ネイティブ・ジャーナル・スナップショット」
  // （ページごとに前ページのダイジェストで連鎖したハッシュチェーン＋マニフェスト）を組み立て、
  // それを返す fetch を作るヘルパー。/restore?includeNativeSnapshot=true にスナップショット記述子を付け、
  // /journal-snapshots/{id}/pages でページを 1 件ずつ返す。スナップショットが覆う範囲のトランザクションを
  // 通常ルートで読もうとしたら例外にして、クライアントが本当にスナップショットを使ったことを保証する。
  // rewritePage() は特定ページを書き換え、後続ページのダイジェスト連鎖を張り直す（改ざんテスト用）。
  function nativeSnapshotFixture(
    server: FakeManagedSessionStore,
    coverage: number,
    snapshotId = 'snapshot-a',
  ) {
    const pages: Array<{
      journalRevision: number;
      resource: ManagedSessionDurableRef;
      bytesBase64: string;
    }> = [];
    const resources = new Set<string>();
    let previous: string | null = null;
    let checkpoint: string | null = null;
    for (const transaction of server.storedTransactions.slice(0, coverage)) {
      const commit = server.commits.find(
        (value) => value['transactionId'] === transaction['transactionId'],
      )!;
      const census: Array<Record<string, unknown>> = (
        commit['resources'] as Array<Record<string, unknown>>
      ).map(({ bytesBase64: _bytes, ...ref }) => ({
        ...ref,
        bytesBase64: null,
      }));
      for (const ref of census) resources.add(String(ref['resourceId']));
      const bytes: Buffer = Buffer.from(
        JSON.stringify({
          journalRevision: transaction['journalRevision'],
          previousPageDigest: previous,
          transaction,
          resources: census,
        }),
      );
      previous = createHash('sha256').update(bytes).digest('hex');
      checkpoint =
        (transaction['latestCheckpointResourceId'] as string) ?? checkpoint;
      pages.push({
        journalRevision: Number(transaction['journalRevision']),
        bytesBase64: bytes.toString('base64'),
        resource: {
          resourceId: `native-page-${pages.length}`,
          kind: 'managed-native-journal-snapshot-page',
          schemaVersion: 1,
          byteLength: bytes.length,
          digest: previous,
        },
      });
    }
    const last = server.storedTransactions[coverage - 1]!;
    const snapshot: Record<string, unknown> = {
      format: 'qwen-managed-native-session-snapshot/1',
      payloadFormat: 'committed-prefix-v1',
      ...SESSION_KEY,
      snapshotId,
      coveredJournalRevision: coverage,
      committedSequence: last['lastSequence'],
      lastCommitDigest: last['commitDigest'] ?? null,
      activationEpoch: last['activationEpoch'],
      latestCheckpointResourceId: checkpoint,
      pageCount: coverage,
      resourceCount: resources.size,
      lastPageDigest: previous,
    };
    const manifestBytes = Buffer.from(JSON.stringify(snapshot));
    const descriptor = {
      snapshot,
      manifest: {
        resourceId: 'native-manifest',
        kind: 'managed-native-journal-snapshot',
        schemaVersion: 1,
        byteLength: manifestBytes.length,
        digest: createHash('sha256').update(manifestBytes).digest('hex'),
      },
      replayed: false,
    };
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(requestUrl(input));
      if (url.pathname.endsWith('/restore')) {
        const response = await server.fetch(input, init);
        return jsonResponse({
          ...(await response.json()),
          latestCheckpointResourceId: checkpoint,
          ...(url.searchParams.get('includeNativeSnapshot') === 'true'
            ? { nativeSnapshot: descriptor }
            : {}),
        });
      }
      if (url.pathname.includes('/journal-snapshots/')) {
        expect(url.pathname).toContain(
          `/journal-snapshots/${encodeURIComponent(snapshotId)}/pages`,
        );
        const after = Number(url.searchParams.get('afterRevision'));
        const selected = pages.slice(after, after + 1);
        return jsonResponse({
          pages: selected,
          nextRevision: after + selected.length,
          hasMore: after + selected.length < pages.length,
        });
      }
      if (
        url.pathname.endsWith('/transactions') &&
        Number(url.searchParams.get('afterRevision')) < coverage
      ) {
        throw new Error('snapshot prefix transactions must not be read');
      }
      return server.fetch(input, init);
    });
    function rewritePage(
      index: number,
      change: (page: Record<string, unknown>) => void,
    ) {
      const page = JSON.parse(
        Buffer.from(pages[index]!.bytesBase64, 'base64').toString('utf8'),
      ) as Record<string, unknown>;
      change(page);
      for (let at = index; at < pages.length; at++) {
        const body =
          at === index
            ? page
            : (JSON.parse(
                Buffer.from(pages[at]!.bytesBase64, 'base64').toString('utf8'),
              ) as Record<string, unknown>);
        if (at > index)
          body['previousPageDigest'] = pages[at - 1]!.resource.digest;
        const bytes = Buffer.from(JSON.stringify(body));
        pages[at]!.bytesBase64 = bytes.toString('base64');
        pages[at]!.resource = {
          ...pages[at]!.resource,
          byteLength: bytes.length,
          digest: createHash('sha256').update(bytes).digest('hex'),
        };
      }
      snapshot['lastPageDigest'] = pages.at(-1)!.resource.digest;
    }
    return { descriptor, pages, fetchFn, rewritePage };
  }

  it.each([
    [1, 'snapshot-a'],
    [2, 'snapshot-a'],
    [2, 'cafe\u0301'],
    // 【補足】ネイティブ・スナップショットで先頭部分を、残り（連続した末尾）を通常のトランザクション読み取りで
    // 復元し、従来の読み取りと同じ結果になることを検証。最初の /restore だけが includeNativeSnapshot を要求する。
    // 'café'（結合文字を含む ID）は URL エンコードが正しく行われるかの確認。
  ] as const)(
    'restores a native prefix of %s revisions using snapshot %s and the contiguous tail',
    async (coverage, snapshotId) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const legacy = await (
        await stores.journalStore.open({ sessionKey: SESSION_KEY })
      ).read();
      const fixture = nativeSnapshotFixture(server, coverage, snapshotId);
      await stores.stopLocal();
      const recovered = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn: fixture.fetchFn,
      });
      try {
        const journal = await recovered.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        expect(await journal.read()).toEqual(legacy);
        const reads = fixture.fetchFn.mock.calls.map(([url]) =>
          requestUrl(url),
        );
        const restores = reads.filter((url) => url.includes('/restore?'));
        expect(
          new URL(restores[0]!).searchParams.get('includeNativeSnapshot'),
        ).toBe('true');
        expect(
          new URL(restores.at(-1)!).searchParams.has('includeNativeSnapshot'),
        ).toBe(false);
        expect(reads.some((url) => url.includes('/journal-snapshots/'))).toBe(
          true,
        );
        expect(
          reads.filter((url) => url.includes('/transactions?')),
        ).toHaveLength(coverage === server.storedTransactions.length ? 0 : 1);
      } finally {
        await recovered.stopLocal();
        await session.close().catch(() => undefined);
      }
    },
  );

  // 【補足】スナップショットの最終ページを読んだ後の 2 回目の /restore で、ライター世代が上がっていた
  // （別ライターに乗っ取られた）場合は、読み取りを「this writer では読めない」として拒否することを検証。
  it('refuses a writer takeover after the last snapshot page was read', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const fixture = nativeSnapshotFixture(
      server,
      server.storedTransactions.length,
    );
    await stores.stopLocal();
    let restores = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const response = await fixture.fetchFn(input, init);
      if (requestUrl(input).includes('/restore') && ++restores === 2) {
        const head = await response.json();
        return jsonResponse({
          ...head,
          writerGeneration: head.writerGeneration + 1,
        });
      }
      return response;
    });
    const recovered = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-b',
      writerToken: TOKEN_B,
      fetchFn,
    });
    try {
      const journal = await recovered.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).rejects.toThrow(
        'restore head is not readable by this writer',
      );
      expect(restores).toBe(2);
      expect(server.storedTransactions).toHaveLength(2);
    } finally {
      await recovered.stopLocal();
      await session.close().catch(() => undefined);
    }
  });

  it.each([
    'format',
    'scope',
    'coverage',
    'page-count',
    'final-digest',
    'resource-count',
    'page-digest',
    'page-kind',
    'page-chain',
    'resource-census',
    'transaction-revision',
    'cursor',
    'resource-missing',
    // 【補足】ネイティブ・スナップショットの様々な破損（形式・スコープ・範囲・ページ数・ダイジェスト・
    // ハッシュチェーン・リソース集計・リビジョン・カーソル・リソース欠落）を検出して読み取りを拒否し、
    // 通常のトランザクション読み取りへフォールバックしない（=破損を黙って回避しない）ことを検証。
    // maxBytes 付きの部分読み取りでも同様で、何もコミットしないことも確認する。
  ])(
    'refuses native snapshot %s corruption without fallback, including maxBytes reads',
    async (damage) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const fixture = nativeSnapshotFixture(
        server,
        server.storedTransactions.length,
      );
      const manifest = fixture.descriptor.snapshot;
      if (damage === 'format') manifest['payloadFormat'] = 'unknown';
      if (damage === 'scope') manifest['tenantId'] = 'another-tenant';
      if (damage === 'coverage')
        manifest['coveredJournalRevision'] =
          Number(manifest['coveredJournalRevision']) + 1;
      if (damage === 'page-count') manifest['pageCount'] = 0;
      if (damage === 'final-digest')
        manifest['lastPageDigest'] = '0'.repeat(64);
      if (damage === 'resource-count') manifest['resourceCount'] = 0;
      if (damage === 'page-digest')
        fixture.pages[0]!.resource = {
          ...fixture.pages[0]!.resource,
          digest: '0'.repeat(64),
        };
      if (damage === 'page-kind')
        fixture.pages[0]!.resource = {
          ...fixture.pages[0]!.resource,
          kind: 'ordinary',
        };
      if (damage === 'page-chain')
        fixture.rewritePage(1, (page) => {
          page['previousPageDigest'] = '0'.repeat(64);
        });
      if (damage === 'resource-census')
        fixture.rewritePage(0, (page) => {
          page['resources'] = [];
        });
      if (damage === 'transaction-revision')
        fixture.rewritePage(0, (page) => {
          (page['transaction'] as Record<string, unknown>)['journalRevision'] =
            99;
        });
      await stores.stopLocal();
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (
          damage === 'resource-missing' &&
          requestUrl(input).includes('/resources/')
        )
          return jsonResponse(
            { error: { code: 'missing', message: 'missing' } },
            404,
          );
        const response = await fixture.fetchFn(input, init);
        if (
          damage === 'cursor' &&
          requestUrl(input).includes('/journal-snapshots/')
        )
          return jsonResponse({ ...(await response.json()), nextRevision: 0 });
        return response;
      });
      const recovered = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-b',
        writerToken: TOKEN_B,
        fetchFn,
      });
      try {
        const journal = await recovered.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        const commits = server.commits.length;
        await expect(journal.read({ maxBytes: 1 })).rejects.toThrow();
        expect(server.commits).toHaveLength(commits);
        expect(
          fetchFn.mock.calls.some(([url]) =>
            requestUrl(url).includes('/transactions?'),
          ),
        ).toBe(false);
      } finally {
        await recovered.stopLocal();
        await session.close().catch(() => undefined);
      }
    },
  );

  // 【補足】以下はジャーナル読み取りの整合性検証（fail closed）テスト群。
  // ここでは、ヘッドがライター自身の既知のコミット位置より後退していたら拒否し、グラントもその
  // 後退したヘッドに合わせ直さない（2 回目も拒否・トランザクションを読みに行かない）ことを検証。
  it("rejects a restore head regressed below the writer's committed position", async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      // The honest head reads fine, then the server forgets a commit.
      // 正直なヘッドは問題なく読め、その後サーバーがコミットを 1 つ忘れる。
      await expect(journal.read()).resolves.toBeDefined();
      server.headOverrides['journalRevision'] = 0;
      server.headOverrides['committedSequence'] = 0;
      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      // The grant is not re-baselined onto a regressed head.
      // グラントは後退したヘッドに合わせ直されない。
      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      expect(server.transactionReads).toBe(1);
    } finally {
      await session.close();
    }
  });

  // 【補足】リビジョンとシーケンスのどちらか一方だけが後退した場合も拒否することを検証。
  it.each(['journalRevision', 'committedSequence'] as const)(
    'rejects a restore head regressed only in %s',
    async (override) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      try {
        const journal = await stores.journalStore.open({
          sessionKey: SESSION_KEY,
        });
        // The honest head reads fine, then the server regresses one counter.
        // 正直なヘッドは問題なく読め、その後サーバーがカウンターの 1 つを後退させる。
        await expect(journal.read()).resolves.toBeDefined();
        server.headOverrides[override] = 0;
        await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      } finally {
        await session.close();
      }
    },
  );

  // 【補足】ページとヘッドが互いに整合した形で過去の状態へ巻き戻された（ダイジェストや連続性の検査では
  // 見抜けない）場合でも、ライター自身のコミット位置との比較で拒否し続け、上書きを解除すれば再び読めることを検証。
  it('does not re-baseline the grant onto a self-consistent regressed head', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await appendMessage(session, 1, messageRef);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).resolves.toBeDefined();

      // Roll the server back to the create commit, consistently: page and
      // head agree on the prefix, so no digest or contiguity check can
      // refuse it — only the writer's own committed position can.
      // サーバーを create コミットの時点まで整合的に巻き戻す。ページとヘッドが先頭部分で一致するので、
      // ダイジェストや連続性の検査では拒否できない。拒否できるのはライター自身のコミット位置だけ。
      const first = server.storedTransactions[0]!;
      server.pageOverrides['transactions'] = [first];
      server.pageOverrides['nextRevision'] = 1;
      server.pageOverrides['hasMore'] = false;
      server.headOverrides['journalRevision'] = first['journalRevision'];
      server.headOverrides['committedSequence'] = first['lastSequence'];
      server.headOverrides['lastCommitDigest'] = first['commitDigest'];
      server.headOverrides['activationEpoch'] = first['activationEpoch'];

      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      // A refusal that re-baselined the grant anyway would let the same
      // consistent head read through on the retry; the position must hold.
      // 拒否しつつグラントを合わせ直してしまう実装だと、再試行で同じ整合したヘッドが読めてしまう。
      // 位置は保持されなければならない。
      await expect(journal.read()).rejects.toThrow(/restore head regressed/);
      expect(server.transactionReads).toBe(1);

      delete server.pageOverrides['transactions'];
      delete server.pageOverrides['nextRevision'];
      delete server.pageOverrides['hasMore'];
      delete server.headOverrides['journalRevision'];
      delete server.headOverrides['committedSequence'];
      delete server.headOverrides['lastCommitDigest'];
      delete server.headOverrides['activationEpoch'];
      await expect(journal.read()).resolves.toBeDefined();
    } finally {
      await session.close();
    }
  });

  // 【補足】1 ページ 100 件を超えるジャーナル（107 トランザクション）を、ページングで 2 回取得して
  // 正しく復元できることを検証。
  it('restores a journal spanning more than one transaction page', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    for (let index = 1; index <= 105; index++) {
      await appendMessage(session, index, messageRef);
    }
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const scan = await journal.read();
    expect(scan.committed).toBe(session.authority.committedSequence);
    // 107 transactions over a 100-per-page limit takes two page fetches.
    // 1 ページ 100 件の上限で 107 トランザクションを読むには、ページ取得が 2 回必要。
    expect(server.transactionReads).toBe(2);
    await session.close();
  });

  // 【補足】保存されたトランザクションの journalRevision が連番でない（欠番・飛び番）なら拒否することを検証。
  it('rejects a journal whose stored revisions are not contiguous', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await expect(journal.read()).resolves.toBeDefined();
    server.editStoredTransaction(1, { journalRevision: 42 });
    await expect(journal.read()).rejects.toThrow(/not contiguous/);
    await session.close();
  });

  // 【補足】トランザクション本文のバイトがメタデータの recordDigest（SHA-256）と一致しなければ拒否することを検証。
  it('rejects a journal whose transaction bytes do not match their metadata', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await expect(journal.read()).resolves.toBeDefined();
    server.editStoredTransaction(0, { recordDigest: '0'.repeat(64) });
    await expect(journal.read()).rejects.toThrow(/do not match their metadata/);
    await session.close();
  });

  it.each([
    ['committedSequence', 99],
    ['lastCommitDigest', 'a'.repeat(64)],
    ['activationEpoch', 7],
    // 【補足】読み込んだトランザクション列の結果（シーケンス・最終コミットダイジェスト・エポック）が
    // ヘッドの値と食い違う場合に拒否することを検証。
  ])(
    'rejects a journal that does not match the durable head (%s=%s)',
    async (key, value) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).resolves.toBeDefined();
      server.headOverrides[key] = value;
      await expect(journal.read()).rejects.toThrow(
        /do not match the durable head/,
      );
      await session.close();
    },
  );

  it.each([
    ['recoveryStatus', 'BLOCKED_RESOURCE'],
    ['state', 'SEALED'],
    ['writerGeneration', 2],
    ['compactedThroughRevision', 1],
    // 【補足】ヘッドがリカバリー停止中・封印済み・別ライター世代・圧縮済み（compacted）など、
    // このライターが扱えない状態なら読み取りを拒否することを検証。
  ])(
    'rejects a restore head not addressable by this writer (%s=%s)',
    async (key, value) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      await expect(journal.read()).resolves.toBeDefined();
      server.headOverrides[key] = value;
      await expect(journal.read()).rejects.toThrow(
        /not readable by this writer/,
      );
      await session.close();
    },
  );

  // 【補足】メタデータ（eventsDigest など）とレコード内容の不一致を検出して拒否することを検証。
  it('rejects stored transaction metadata that disagrees with its records', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    await expect(journal.read()).resolves.toBeDefined();
    // The metadata/records equality runs after the byte/digest check, so a
    // eventsDigest tamper — not a byte tamper — is what reaches it.
    // メタデータとレコードの等価性検査はバイト/ダイジェスト検査の後に走るので、そこまで到達するのは
    // バイトの改ざんではなく eventsDigest の改ざんである。
    server.editStoredTransaction(0, { eventsDigest: '1'.repeat(64) });
    await expect(journal.read()).rejects.toThrow(
      /metadata does not match its records/,
    );
    await session.close();
  });

  // 【補足】ページが「これ以上無い（hasMore: false）」と言うのにヘッドはまだ先にある場合、
  // 履歴を黙って切り詰めずに失敗させることを検証。
  it('rejects when a page reports no more while the head is still ahead', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    await appendMessage(
      session,
      1,
      await stores.resourceStore.publish('managed-message', MESSAGE_BODY),
    );
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    // A real (non-empty) page that claims to end the journal while the head
    // says otherwise must fail the read, not silently truncate history.
    // 実際の（空でない）ページがジャーナルの終わりを主張しているのにヘッドがそうでないと言うなら、
    // 履歴を黙って切り詰めるのではなく、読み取りを失敗させなければならない。
    server.pageOverrides['hasMore'] = false;
    server.headOverrides['journalRevision'] = 99;
    await expect(journal.read()).rejects.toThrow(
      /ended before the journal head/,
    );
    await session.close();
  });

  // 【補足】ヘッドが先にあるのに空ページが返る（進まない）場合は、無限ループを避けて拒否することを検証。
  it('rejects an empty transaction page while the journal head is ahead', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    server.pageOverrides['transactions'] = [];
    await expect(journal.read()).rejects.toThrow(/did not advance the journal/);
    await session.close();
  });

  // 【補足】ページの nextRevision が含まれるトランザクションと矛盾する場合に拒否することを検証。
  it('rejects a transaction page whose nextRevision disagrees with itself', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    server.pageOverrides['nextRevision'] = 0;
    await expect(journal.read()).rejects.toThrow(
      /nextRevision is inconsistent/,
    );
    await session.close();
  });

  // 【補足】コミット受領証が送ったトランザクション（journalRevision 等）を正しく反映していなければ拒否し、
  // 書き込み失敗ラッチ（writesStopped）を立てることを検証。
  it('rejects a commit receipt that does not echo the submitted transaction', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    server.receiptOverrides['journalRevision'] = 42;
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
      /receipt does not match/,
    );
    // The write-failure latch stops every later write through this authority,
    // including the release close() would commit.
    // 書き込み失敗のラッチ（latch: 一度立つと戻らないフラグ）は、このオーソリティを通る以後の
    // すべての書き込みを止める。close() がコミットするはずの release も含む。
    expect(session.authority.writesStopped).toBe(true);
    await session.close().catch(() => undefined);
  });

  it.each([
    // The verdict/mint gate (R24).
    // 判定/発行（verdict/mint）ゲート（R24）。
    'child_run_lineage_minted',
    // A session message the store's lineage refuses (H4d).
    // ストアの系譜（lineage）検査が拒否するセッションメッセージ（H4d）。
    'session_message_lineage_refused',
    // 【補足】これらの 409 はロールバック可能な拒否として扱い、書き込み停止にせず、
    // 修正した再試行は同じオーソリティでコミットできることを検証。
  ])(
    'treats the %s refusal as rollbackable and commits the corrected retry',
    async (code) => {
      const server = new FakeManagedSessionStore();
      const { stores, session } = await bootStoresAndSession(server);
      const defaultImpl = server.fetch.getMockImplementation()!;
      let armed = true;
      let attempts = 0;
      server.fetch.mockImplementation(async (input, init) => {
        if (requestUrl(input).endsWith('/transactions:commit')) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'message.commit') {
            attempts++;
            if (armed) {
              armed = false;
              return jsonResponse(
                {
                  error: {
                    code,
                    message: 'the store refused the revision',
                  },
                },
                409,
              );
            }
          }
        }
        return defaultImpl(input, init);
      });
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      // The refusal is a rollbackable non-commit, never the write failure
      // that latches the authority's log shut behind it.
      // この拒否はロールバック可能な非コミットであり、オーソリティのログを閉じてしまう書き込み失敗ではない。
      await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
        ManagedSessionCommitRejectedError,
      );
      expect(session.authority.writesStopped).toBe(false);
      // The corrected retry commits on the same resident authority.
      // 修正した再試行は、同じ常駐オーソリティ上でコミットされる。
      await appendMessage(session, 2, messageRef);
      expect(session.authority.writesStopped).toBe(false);
      expect(attempts).toBe(2);
      const landed = server.commits.filter(
        (body) => body['operation'] === 'message.commit',
      ).length;
      expect(landed).toBe(1);
      await session.close();
    },
  );

  // 【補足】MCP 設定の更新（manageMcp）は原子的（atomic）な操作なので、unsupported_feature 等の 409 拒否は
  // 「何も適用されていない」と確定でき、その前に結果不明の 503 が 0〜1 回あっても書き込み停止にならず、
  // 次の試行で正常にコミットできることを検証。flatMap でコードと試行回数の組み合わせを生成している。
  it.each(
    ['unsupported_feature', 'turn_active', 'session_context_busy'].flatMap(
      (code) =>
        [0, 1].map((uncertainAttempts) => [code, uncertainAttempts] as const),
    ),
  )(
    'keeps the MCP settings writer usable after atomic %s refusal following %i uncertain attempts',
    async (code, uncertainAttempts) => {
      const server = new FakeManagedSessionStore();
      const { session } = await bootStoresAndSession(server);
      const originalFetch = server.fetch.getMockImplementation()!;
      let refused = false;
      let attempts = 0;
      server.fetch.mockImplementation(async (input, init) => {
        if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          if (body['operation'] === 'manageMcp' && !refused) {
            if (attempts++ < uncertainAttempts)
              return jsonResponse(
                { error: { code: 'unavailable', message: 'Not committed' } },
                503,
              );
            refused = true;
            return jsonResponse(
              { error: { code, message: 'Session admission changed' } },
              409,
            );
          }
        }
        return originalFetch(input, init);
      });
      const commit = () => {
        const operationId = randomUUID();
        const pin = {
          serverId: 'docs',
          serverRevision: 1,
          definitionDigest: 'a'.repeat(64),
        };
        return session.authority.commitDomainRecord(
          {
            operation: 'manageMcp',
            commandId: operationId,
            sessionKey: SESSION_KEY,
            contentDigest: 'c'.repeat(64),
          },
          {
            domain: 'config_install',
            content: {
              kind: 'hosted-mcp-settings',
              schemaVersion: 1,
              servers: [{ ...pin, state: 'enabled' }],
              command: {
                operationId,
                actorKey: 'b'.repeat(64),
                action: 'add',
                serverId: 'docs',
                expectedRevision: 0,
                server: pin,
              },
            },
          },
          { class: 'trusted_entry' },
        );
      };
      try {
        await expect(commit()).rejects.toThrow(
          ManagedSessionCommitRejectedError,
        );
        expect(refused).toBe(true);
        expect(attempts).toBe(uncertainAttempts + 1);
        expect(session.authority.writesStopped).toBe(false);
        expect(
          session.authority.domainRecord('config_install'),
        ).toBeUndefined();
        await expect(commit()).resolves.toMatchObject({ revision: 1 });
        expect(session.authority.writesStopped).toBe(false);
      } finally {
        await session.close().catch(() => undefined);
      }
    },
  );

  // 【補足】上の特例は MCP 設定だけのもの。通常のメッセージコミットが同じ unsupported_feature で拒否された
  // 場合は従来どおり恒久的な拒否として書き込み停止にすることを検証。
  it('keeps the permanent refusal behavior for non-MCP commits with the same guard code', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const originalFetch = server.fetch.getMockImplementation()!;
    server.fetch.mockImplementation(async (input, init) => {
      if (
        /\/transactions:commit(?:-v2)?$/.test(requestUrl(input)) &&
        JSON.parse(String(init?.body)).operation === 'message.commit'
      )
        return jsonResponse(
          { error: { code: 'unsupported_feature', message: 'Refused' } },
          409,
        );
      return originalFetch(input, init);
    });
    try {
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
        ManagedSessionStoreHttpError,
      );
      expect(session.authority.writesStopped).toBe(true);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  // 【補足】コミットの外側のリトライ（最大 3 回）それぞれがガード競合用の 1.2 秒予算を作り直すのではなく、
  // 1 つの共有予算を使い切ったら終わることを、経過時間と試行回数で検証。
  it('spends one contention budget across the commit retries', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1_200);
    const defaultImpl = server.fetch.getMockImplementation()!;
    let attempts = 0;
    server.fetch.mockImplementation(async (input, init) => {
      if (requestUrl(input).endsWith('/transactions:commit')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'message.commit') {
          attempts++;
          return jsonResponse(
            {
              error: {
                code: 'tenant_guard_contended',
                message: 'held',
                request_id: 'r-4',
              },
            },
            503,
          );
        }
      }
      return defaultImpl(input, init);
    });
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    const started = Date.now();
    // A contended refusal past the shared budget is a definite non-commit,
    // not an unknown outcome: the type must stay the store's own error.
    // 共有予算を超えた競合拒否は「確実な非コミット」であって結果不明ではない。
    // 型はストア自身のエラー（HttpError）のままでなければならない。
    const failed = await appendMessage(session, 1, messageRef).catch(
      (cause: unknown) => cause,
    );
    expect(failed).toBeInstanceOf(ManagedSessionStoreHttpError);
    expect(failed).toMatchObject({
      status: 503,
      remoteCode: 'tenant_guard_contended',
    });
    expect(failed).not.toBeInstanceOf(ManagedSessionAppendUnsettledError);
    // main's scalar-envelope assertion stays: the error still carries the
    // store's request id.
    // main ブランチ側のスカラー・エンベロープのアサーションは残す。エラーは引き続きストアの request id を持つ。
    expect((failed as ManagedSessionStoreHttpError).details).toEqual({
      request_id: 'r-4',
    });
    // Each of the commit's three attempts restarting its own 1 200 ms of
    // guard retries would take ~3.6 s and ~15 fetches.
    // コミットの 3 回の試行それぞれが 1200ms 分のガード・リトライをやり直すと、約 3.6 秒・約 15 回の fetch になる。
    expect(Date.now() - started).toBeLessThan(1_200 + 1_000);
    expect(attempts).toBeLessThanOrEqual(6);
    // The failed commit latched the log shut, so closing cannot settle.
    // 失敗したコミットがログを閉じた（ラッチした）ので、close は決着できない（エラーは無視する）。
    await session.close().catch(() => undefined);
  });

  // 【補足】ガードの応答が遅く、2 回目の試行が共有期限で中断（abort）された場合、その中断で共有予算が
  // 閉じられ、外側のループが新たな試行を始めない（試行 2 回・約 1.0〜1.6 秒で終わる）ことを検証。
  it('lets a deadline abort after a slow guard answer close the shared commit budget', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1_200);
    const defaultImpl = server.fetch.getMockImplementation()!;
    let attempts = 0;
    // The guard holds its answer for 500 ms, slower than an instant 503:
    // the second attempt aborts at the shared deadline instead of
    // returning a contended refusal the outer loop would recognize.
    // ガードは応答を 500ms 保留する（即時の 503 より遅い）。そのため 2 回目の試行は、外側のループが
    // 認識できる競合拒否を返す前に、共有期限で中断される。
    server.fetch.mockImplementation(async (input, init) => {
      if (requestUrl(input).endsWith('/transactions:commit')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'message.commit') {
          attempts++;
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(
                jsonResponse(
                  {
                    error: { code: 'tenant_guard_contended', message: 'held' },
                  },
                  503,
                ),
              );
            }, 500);
            const signal = init?.signal;
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(signal.reason as Error);
            });
          });
        }
      }
      return defaultImpl(input, init);
    });
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    const started = Date.now();
    await expect(appendMessage(session, 1, messageRef)).rejects.toThrow(
      /POST \/transactions:commit failed after \d+ attempts/,
    );
    const elapsedMs = Date.now() - started;
    // The deadline abort arrives as a transport error, so the outer commit
    // loop used to restart a fresh 1 200 ms attempt behind the spent budget
    // (a third fetch at ~1 450 ms and the settle at ~1 950 ms). Once the
    // shared deadline governs restarts, the loop stops at the first abort.
    // 期限による中断は通信エラーとして届くので、以前は外側のコミットループが使い切った予算の後ろで
    // 新たに 1200ms の試行を再開していた（約 1450ms に 3 回目の fetch、約 1950ms に決着）。
    // 共有期限が再開を支配するようになってからは、ループは最初の中断で止まる。
    expect(elapsedMs).toBeGreaterThanOrEqual(1_000);
    expect(elapsedMs).toBeLessThan(1_600);
    expect(attempts).toBe(2);
    await session.close().catch(() => undefined);
  });

  // 【補足】同じ状況で、最終エラーが「ストア利用不可の通信エラー」ではなく、先に受けたガード競合
  // （503 tenant_guard_contended, contentionExhausted）として報告されることを検証。
  it('names a budget-closing slow guard after its earlier contended refusal', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server, 1_200);
    const defaultImpl = server.fetch.getMockImplementation()!;
    let attempts = 0;
    // The first attempt answers contended inside the window; the second
    // outlives the shared deadline and is aborted, so the terminal error
    // used to arrive as a transport failure that renamed the guard
    // contention an unavailable store (#13800 R1-7).
    // 1 回目の試行は時間内に競合を返し、2 回目は共有期限を超えて中断される。そのため以前は最終エラーが
    // 通信エラーとして届き、ガード競合を「ストア利用不可」と呼び変えてしまっていた（#13800 R1-7）。
    server.fetch.mockImplementation(async (input, init) => {
      if (requestUrl(input).endsWith('/transactions:commit')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body['operation'] === 'message.commit') {
          attempts++;
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(
                jsonResponse(
                  {
                    error: { code: 'tenant_guard_contended', message: 'held' },
                  },
                  503,
                ),
              );
            }, 500);
            const signal = init?.signal;
            signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(signal.reason as Error);
            });
          });
        }
      }
      return defaultImpl(input, init);
    });
    const messageRef = await stores.resourceStore.publish(
      'managed-message',
      MESSAGE_BODY,
    );
    const started = Date.now();
    const rejection = appendMessage(session, 1, messageRef);
    await expect(rejection).rejects.toMatchObject({
      status: 503,
      remoteCode: 'tenant_guard_contended',
      contentionExhausted: true,
    });
    await expect(rejection).rejects.not.toThrow(
      ManagedSessionStoreTransportError,
    );
    // Named at the deadline abort itself: the commit stops there instead
    // of the outer loop restarting until a later attempt happens to end
    // in the store's own refusal (four fetches, ~2.7 s).
    // 期限による中断そのものの時点で名前（エラー種別）を付ける。コミットはそこで止まり、外側のループが
    // たまたま後の試行でストア自身の拒否に行き着くまで再開し続ける（4 回の fetch、約 2.7 秒）ことはない。
    expect(attempts).toBe(2);
    expect(Date.now() - started).toBeLessThan(1_600);
    await session.close().catch(() => undefined);
  });

  // 【補足】コミットが参照するリソースがサーバー側に無い（409 managed_session_resource_missing）場合、
  // 型付きのエラーで報告し、失敗したコミットがステージ済みのバイトを解放しない（再送時にも本文に
  // bytesBase64 として載る）こと、ヘッドは動かずステージ済み本文もまだ読めることを検証。
  it('surfaces a typed 409 for a resource missing server-side and keeps staged bytes for retry', async () => {
    const server = new FakeManagedSessionStore();
    const { stores, session } = await bootStoresAndSession(server);
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });

    // A staged-but-never-committed body must survive the failed append.
    // ステージされたが一度もコミットされていない本文は、追記の失敗後も生き残らなければならない。
    const retryRef = await stores.resourceStore.publish(
      'managed-message',
      Buffer.from('{"retry":true}', 'utf8'),
    );
    // A staged ref the failed transaction actually carries, so the retry
    // assertion below measures bytes the commit body posts, not just
    // clear() not running.
    // 失敗したトランザクションが実際に運ぶステージ済み参照。これにより下の再送アサーションは、
    // 単に clear() が走らなかったことではなく、コミット本文が送るバイトそのものを測ることになる。
    const stagedRef = await stores.resourceStore.publish(
      'managed-session_metadata',
      Buffer.from('{"title":"t"}', 'utf8'),
    );
    const missingRef: ManagedSessionDurableRef = {
      resourceId: 'res-never-staged',
      kind: 'managed-session_metadata',
      schemaVersion: 1,
      byteLength: 2,
      digest: createHash('sha256').update('{}').digest('hex'),
    };
    const committedSoFar = session.authority.committedSequence;
    const events = [
      {
        v: 1,
        sequence: committedSoFar + 1,
        eventId: 'domain:missing:1',
        sessionKey: SESSION_KEY,
        kind: 'domain.committed' as const,
        occurredAt: 1,
        payload: {
          domain: 'session_metadata',
          version: 1,
          operationId: 'op-missing',
          recordRef: missingRef,
        },
      },
      {
        v: 1,
        sequence: committedSoFar + 2,
        eventId: 'domain:staged:2',
        sessionKey: SESSION_KEY,
        kind: 'domain.committed' as const,
        occurredAt: 2,
        payload: {
          domain: 'session_metadata',
          version: 1,
          operationId: 'op-staged',
          recordRef: stagedRef,
        },
      },
    ];
    const marker = {
      transactionId: 'txn-missing',
      commandId: 'op-missing',
      operation: 'commitDomainRecord',
      contentDigest: 'f'.repeat(64),
      firstSequence: events[0].sequence,
      lastSequence: events[1].sequence,
      eventCount: 2,
      eventsDigest: managedSessionEventsDigest(
        events.map((event) => parseManagedSessionEvent(event)),
      ),
      previousCommitDigest: session.authority.commitProof.committedPrefixHash,
    };
    const envelope = (
      subtype: string,
      managedSession: unknown,
      uuid: string,
    ) => ({
      uuid,
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'system',
      subtype,
      cwd: '/workspace',
      version: 'test',
      managedSession,
    });
    await expect(
      journal.appendTransaction([
        envelope('managed_session_event_v1', events[0], 'rec-missing-event'),
        envelope('managed_session_event_v1', events[1], 'rec-staged-event'),
        envelope('managed_session_commit_v1', marker, 'rec-missing-marker'),
      ]),
    ).rejects.toMatchObject({
      status: 409,
      remoteCode: 'managed_session_resource_missing',
    } satisfies Partial<ManagedSessionStoreHttpError>);

    // Re-post the same transaction: a failed commit must not release the
    // bytes it carries, or the retry loses them to the same 409 forever.
    // 同じトランザクションを再送する。失敗したコミットが運んでいたバイトを解放してはならない。
    // 解放すると、再送は同じ 409 で永遠に失敗し続けることになる。
    await expect(
      journal.appendTransaction([
        envelope('managed_session_event_v1', events[0], 'rec-retry-event'),
        envelope('managed_session_event_v1', events[1], 'rec-retry-event-2'),
        envelope('managed_session_commit_v1', marker, 'rec-retry-marker'),
      ]),
    ).rejects.toMatchObject({ status: 409 });
    const retried = server.commits.at(-1);
    const stagedInRetry = (
      retried?.['resources'] as Array<Record<string, unknown>>
    ).find(
      (resource) => String(resource['resourceId']) === stagedRef.resourceId,
    );
    expect(stagedInRetry?.['bytesBase64']).toBeDefined();

    // The 409 landed before anything committed, so the failed commit released
    // nothing: the head is unmoved and the previously staged body is still
    // readable.
    // 409 は何もコミットされる前に返ったので、失敗したコミットは何も解放していない。
    // ヘッドは動かず、以前ステージした本文もまだ読める。
    await expect(journal.read()).resolves.toMatchObject({
      committed: session.authority.committedSequence,
    });
    await expect(stores.resourceStore.read(retryRef)).resolves.toEqual(
      Buffer.from('{"retry":true}', 'utf8'),
    );
    await session.close();
  });

  // 【補足】インライン上限を超えるリソースの公開が、allocate → upload → finalize の 3 ルートで
  // 外部化（OSS: オブジェクトストレージ）され、ジャーナルコミット無しで読めることを検証。
  it('externalizes resources that exceed the inline limit over the OSS routes', async () => {
    const server = new FakeManagedSessionStore();
    const routes: string[] = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const pathname = new URL(requestUrl(input)).pathname;
        if (
          pathname.endsWith('/resources:allocate') ||
          pathname.endsWith(':upload') ||
          pathname.endsWith(':finalize')
        )
          routes.push(pathname);
        return server.fetch(input, init);
      }),
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      const bytes = Buffer.alloc(64 * 1024 + 1, 0x5a);
      const ref = await stores.resourceStore.publish('managed-context', bytes);
      expect(ref.byteLength).toBe(bytes.byteLength);
      expect(routes).toHaveLength(3);
      expect(routes[0]!.endsWith('/resources:allocate')).toBe(true);
      expect(routes[1]!.endsWith(`/resources/${ref.resourceId}:upload`)).toBe(
        true,
      );
      expect(routes[2]!.endsWith(`/resources/${ref.resourceId}:finalize`)).toBe(
        true,
      );
      await expect(stores.resourceStore.read(ref)).resolves.toEqual(bytes);
      expect(server.commits).toHaveLength(0);
    } finally {
      await stores.close();
    }
  });

  // 【補足】外部化の 3 リクエストの順序と中身を詳細に検証: allocate はライター識別とメタデータを本文に、
  // upload / finalize はクエリ文字列にライター識別を載せ、upload 本文は base64 のバイト、finalize は本文なし。
  it('externalizes an oversized resource through allocate, upload and finalize in order', async () => {
    const server = new FakeManagedSessionStore();
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const pathname = new URL(requestUrl(input)).pathname;
        if (
          pathname.endsWith('/resources:allocate') ||
          pathname.endsWith(':upload') ||
          pathname.endsWith(':finalize')
        )
          requests.push({
            url: requestUrl(input),
            ...(init?.body === undefined
              ? {}
              : {
                  body: JSON.parse(String(init.body)) as Record<
                    string,
                    unknown
                  >,
                }),
          });
        return server.fetch(input, init);
      }),
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      const bytes = Buffer.alloc(64 * 1024 + 1, 0x5a);
      const ref = await stores.resourceStore.publish('managed-context', bytes);
      expect(ref).toMatchObject({
        kind: 'managed-context',
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      });
      expect(requests).toHaveLength(3);
      const [allocate, upload, finalize] = requests;
      expect(
        new URL(allocate!.url).pathname.endsWith('/resources:allocate'),
      ).toBe(true);
      expect(allocate!.body).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: 1,
        resourceId: ref.resourceId,
        kind: 'managed-context',
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: ref.digest,
      });
      const uploadUrl = new URL(upload!.url);
      expect(
        uploadUrl.pathname.endsWith(`/resources/${ref.resourceId}:upload`),
      ).toBe(true);
      expect(Object.fromEntries(uploadUrl.searchParams)).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: '1',
      });
      expect(upload!.body).toEqual({ bytesBase64: bytes.toString('base64') });
      const finalizeUrl = new URL(finalize!.url);
      expect(
        finalizeUrl.pathname.endsWith(`/resources/${ref.resourceId}:finalize`),
      ).toBe(true);
      expect(Object.fromEntries(finalizeUrl.searchParams)).toEqual({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'harness-a',
        writerGeneration: '1',
      });
      expect(finalize!.body).toBeUndefined();
      // The staged ref reads back locally, and a cold read proves the bytes
      // landed server-side without a journal commit.
      // ステージ済み参照はローカルで読み戻せ、コールド読み取りでジャーナルコミット無しに
      // バイトがサーバー側へ届いていることを証明する。
      await expect(stores.resourceStore.read(ref)).resolves.toEqual(bytes);
      await expect(stores.toolResultResources.read(ref)).resolves.toEqual(
        bytes,
      );
      expect(server.commits).toHaveLength(0);
    } finally {
      await stores.close();
    }
  });

  // 【補足】外部化の各段階（allocate / upload / finalize）で 1 回だけ 500 が返っても、
  // その段階をリトライして完了できることを検証。
  it.each(['allocate', 'upload', 'finalize'])(
    'retries a transient %s failure while externalizing a resource',
    async (stage) => {
      const server = new FakeManagedSessionStore();
      let failuresRemaining = 1;
      let attempts = 0;
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: SESSION_KEY,
        writerId: 'harness-a',
        writerToken: TOKEN_A,
        fetchFn: vi.fn<typeof fetch>(async (input, init) => {
          const pathname = new URL(requestUrl(input)).pathname;
          const hit =
            stage === 'allocate'
              ? pathname.endsWith('/resources:allocate')
              : pathname.endsWith(`:${stage}`);
          if (hit) {
            attempts++;
            if (failuresRemaining > 0) {
              failuresRemaining--;
              return jsonResponse(
                {
                  error: {
                    code: 'store_unavailable',
                    message: 'backend down',
                  },
                },
                500,
              );
            }
          }
          return server.fetch(input, init);
        }),
      });
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      try {
        const bytes = Buffer.alloc(64 * 1024 + 1, 0x77);
        const ref = await stores.resourceStore.publish(
          'managed-context',
          bytes,
        );
        expect(attempts).toBe(2);
        await expect(stores.toolResultResources.read(ref)).resolves.toEqual(
          bytes,
        );
      } finally {
        await stores.close();
      }
    },
  );

  // 【補足】upload が 400 invalid_request で拒否されたら終端エラーとして扱い、リトライも finalize もしないことを検証。
  it('surfaces a 400 invalid_request from the upload route without finalizing', async () => {
    const server = new FakeManagedSessionStore();
    const routes: string[] = [];
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: vi.fn<typeof fetch>(async (input, init) => {
        const pathname = new URL(requestUrl(input)).pathname;
        if (pathname.endsWith(':upload')) {
          routes.push('upload');
          // Strip the payload so the store's base64 bounds refuse it.
          // ペイロードを取り除き、ストアの base64 検査で拒否されるようにする。
          return server.fetch(input, { ...init, body: JSON.stringify({}) });
        }
        if (pathname.endsWith(':finalize')) routes.push('finalize');
        return server.fetch(input, init);
      }),
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      await expect(
        stores.resourceStore.publish(
          'managed-context',
          Buffer.alloc(64 * 1024 + 1, 0x5a),
        ),
      ).rejects.toMatchObject({
        status: 400,
        remoteCode: 'invalid_request',
      } satisfies Partial<ManagedSessionStoreHttpError>);
      // A 400 is terminal: one upload attempt, no finalize behind it.
      // 400 は終端エラー: upload の試行は 1 回だけで、その後に finalize は続かない。
      expect(routes).toEqual(['upload']);
    } finally {
      await stores.close();
    }
  });

  // 【補足】ツール結果のチャンク・マニフェストを参照する受領証をコミットすると、全 part がアップロードされ、
  // 再オープン後に同じマニフェストを参照する受領証では part を再アップロードせず（bytesBase64 無しの参照で）
  // 再利用し、part も読めることを検証。
  it('commits and reuses every part of a private outcome manifest after reopen', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const first = await open('harness-a', TOKEN_A);
    const parts = [
      await first.resources.publish(
        'managed-tool-outcome-part',
        Buffer.alloc(60 * 1024, 0x61),
      ),
      await first.resources.publish(
        'managed-tool-outcome-part',
        Buffer.alloc(20 * 1024, 0x62),
      ),
    ];
    const ref = await first.resources.publish(
      'managed-tool-outcome-chunks',
      Buffer.from(JSON.stringify({ parts })),
    );
    async function receipt(session: typeof first, call: string) {
      await session.authority.appendExecutionEvent(
        {
          operation: 'recordToolResult',
          commandId: call,
          sessionKey: SESSION_KEY,
          contentDigest: ref.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `tool-receipt:${call}`,
          sessionKey: SESSION_KEY,
          kind: 'tool.receipt',
          occurredAt: 1,
          payload: {
            executionCallId: call,
            toolOutcomeRef: ref,
            resultRef: null,
            resources: [],
            historyRevision: sequence,
          },
        }),
        { class: 'trusted_entry' },
      );
    }
    try {
      await receipt(first, 'first-call');
      const uploaded = server.commits.at(-1)?.['resources'] as Array<
        ManagedSessionDurableRef & { bytesBase64?: string }
      >;
      expect(uploaded.map((item) => item.resourceId).sort()).toEqual(
        [ref, ...parts].map((item) => item.resourceId).sort(),
      );
      expect(
        uploaded.every(
          (item) =>
            item.bytesBase64 !== undefined && item.byteLength <= 64 * 1024,
        ),
      ).toBe(true);
    } finally {
      await first.close();
    }
    const reopened = await open('harness-b', TOKEN_B);
    try {
      await receipt(reopened, 'second-call');
      const reused = server.commits.at(-1)?.['resources'] as Array<
        ManagedSessionDurableRef & { bytesBase64?: string }
      >;
      expect(reused.map((item) => item.resourceId).sort()).toEqual(
        [ref, ...parts].map((item) => item.resourceId).sort(),
      );
      expect(reused.every((item) => item.bytesBase64 === undefined)).toBe(true);
      for (const part of parts) {
        expect((await reopened.resources.read(part)).byteLength).toBe(
          part.byteLength,
        );
      }
    } finally {
      await reopened.close();
    }
  });

  // 【補足】巨大なメッセージがマニフェスト＋複数 part のチャンクに分割され、各 part がインライン上限以下で
  // トランザクションと一緒に送られること、読み取り専用スナップショットでは欠落・バイト矛盾を検出すること、
  // コールド再オープン後に元のレコードとして投影（projection）できることを検証。
  it('commits an oversized message as chunks and projects it after a cold reopen', async () => {
    const server = new FakeManagedSessionStore();
    const open = await createSessionOpener(server);
    const first = await open('harness-a', TOKEN_A);
    const record = {
      uuid: 'record-assistant-big',
      parentUuid: null,
      sessionId: SESSION_KEY.sessionId,
      timestamp: '2026-09-22T00:00:00.000Z',
      type: 'assistant' as const,
      cwd: '/workspace',
      version: 'test',
      message: {
        role: 'model' as const,
        parts: [{ text: '长回答'.repeat(25_000) }],
      },
    };
    await new ManagedSessionMessageProjection(
      first.authority,
      first.resources,
    ).commit(
      {
        operation: 'message.commit',
        commandId: 'message-big',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      },
      { record },
      { class: 'harness', activation: first.activation },
    );
    const uploaded = server.commits.at(-1)?.['resources'] as Array<{
      resourceId: string;
      kind: string;
      bytesBase64?: string;
    }>;
    const manifests = uploaded.filter(
      (resource) => resource.kind === 'managed-message-chunks',
    );
    const parts = uploaded.filter(
      (resource) => resource.kind === 'managed-message-part',
    );
    expect(manifests).toHaveLength(1);
    expect(parts.length).toBeGreaterThan(1);
    // Every part travels with the transaction, each under the inline limit.
    // すべての part はトランザクションと一緒に送られ、それぞれインライン上限以下に収まる。
    for (const part of parts) {
      expect(
        Buffer.from(String(part.bytesBase64), 'base64').byteLength,
      ).toBeLessThanOrEqual(64 * 1024);
    }
    const snapshotResources = new Map<
      string,
      {
        ref: ManagedSessionDurableRef;
        bytesBase64: string;
        referencedRevisions: number[];
      }
    >();
    for (const [index, commit] of server.commits.entries()) {
      for (const raw of commit['resources'] as ManagedSessionDurableRef[]) {
        const { resourceId, kind, schemaVersion, byteLength, digest } = raw;
        const ref = { resourceId, kind, schemaVersion, byteLength, digest };
        const resource = snapshotResources.get(resourceId) ?? {
          ref,
          bytesBase64: (await first.resources.read(ref)).toString('base64'),
          referencedRevisions: [],
        };
        resource.referencedRevisions.push(index + 1);
        snapshotResources.set(resourceId, resource);
      }
    }
    const transactions = server.commits.map((commit, index) => ({
      ...commit,
      journalRevision: index + 1,
      recordEncoding: 'identity',
      byteLength: Buffer.from(String(commit['recordBytesBase64']), 'base64')
        .length,
    }));
    const snapshotInput = {
      format: 'qwen-csi-receipt-checkpoint-snapshot/1',
      sessionKey: SESSION_KEY,
      head: {
        state: 'ACTIVE',
        writerGeneration: 1,
        journalRevision: transactions.length,
        committedSequence: first.authority.committedSequence,
        lastCommitDigest: first.authority.commitProof.committedPrefixHash,
        activationEpoch: first.activation.epoch,
        latestCheckpointResourceId: null,
        compactedThroughRevision: 0,
        recoveryStatus: 'READY',
        recoveryDetailCode: null,
      },
      transactions,
      resources: [...snapshotResources.values()],
    };
    const fetchCount = server.fetch.mock.calls.length;
    const snapshot = readOnlyManagedSessionSnapshot(snapshotInput);
    await expect(
      projectManagedSessionRecords({
        scan: await snapshot.journal.read(),
        resources: snapshot.resources,
      }),
    ).resolves.toEqual([record]);
    expect(server.fetch.mock.calls.length).toBe(fetchCount);
    const partId = parts[0].resourceId;
    expect(() =>
      readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.filter(
          ({ ref }) => ref.resourceId !== partId,
        ),
      }),
    ).toThrow('snapshot resource is missing.');
    expect(() =>
      readOnlyManagedSessionSnapshot({
        ...snapshotInput,
        resources: snapshotInput.resources.map((resource) => {
          if (resource.ref.resourceId !== partId) return resource;
          const bytes = Buffer.from(resource.bytesBase64, 'base64');
          bytes[0] ^= 1;
          return { ...resource, bytesBase64: bytes.toString('base64') };
        }),
      }),
    ).toThrow('snapshot resource bytes conflict.');
    await first.close();

    const second = await open('harness-b', TOKEN_B);
    const projected = await new ManagedSessionMessageProjection(
      second.authority,
      second.resources,
    ).project();
    expect(projected).toEqual([record]);
    await second.close();
  });
});

// 【補足】FakeManagedSessionStore: Java 製の Managed Session Store（バックエンド）の振る舞いを
// メモリ上で再現するテスト用の偽サーバー。テストは createHttpManagedSessionStores() に
// `fetchFn: server.fetch` を渡し、本物の HTTP 通信の代わりにこのクラスへリクエストを流す。
// - 対応ルート: /writers:acquire（ライター取得）, /writers:renew（リース更新）,
//   /writers:seal（封印）, /restore（ヘッド読み取り）, /recovery:block, /transactions（ページ読み取り）,
//   /transactions:commit(-v2)（コミット）, /resources:allocate・:upload・:finalize（OSS 外部化）,
//   /resources/{id}（リソース読み取り）。
// - 各フラグ（activationLeaseRenewal, wakeDispatch, actionParking など）はグラント（grant）応答に
//   載せる「能力（capability）」で、テストごとに true にしてクライアントの分岐を切り替える。
// - headOverrides / pageOverrides / receiptOverrides は応答の一部を上書きし、改ざん・不整合な
//   サーバー応答に対するクライアントの検証（fail closed）を試すために使う。
// - commits / sealBodies / recoveryBlocks / renewCount などは送信内容の記録で、アサーションに使う。
// Java の ArrayList を公開フィールドにしたテスト用スパイに近い役割。
class FakeManagedSessionStore {
  activationLeaseRenewal = false;
  wakeDispatch = false;
  actionParking = false;
  backgroundActionParking = false;
  wakeActionParking = false;
  suspensionPlacementRelease = false;
  readonly sealBodies: Array<Record<string, unknown>> = [];
  private activationLease?: ManagedSessionActivationLease;
  readonly commits: Array<Record<string, unknown>> = [];
  readonly recoveryBlocks: Array<Record<string, unknown>> = [];
  readonly headOverrides: Record<string, unknown> = {};
  readonly pageOverrides: Record<string, unknown> = {};
  readonly receiptOverrides: Record<string, unknown> = {};
  transactionReads = 0;
  sealCount = 0;
  renewCount = 0;
  sealFailuresRemaining = 0;

  editStoredTransaction(index: number, patch: Record<string, unknown>): void {
    Object.assign(this.transactions[index]!, patch);
  }

  deleteResource(ref: ManagedSessionDurableRef): void {
    this.resources.delete(ref.resourceId);
  }

  /** The stored transaction records, for a test that rebuilds a page. （保存済みトランザクションのレコード。ページを組み直すテストで使う） */
  get storedTransactions(): ReadonlyArray<Record<string, unknown>> {
    return this.transactions;
  }

  // 【補足】偽サーバーの入口。vi.fn でラップしているので、テスト側は
  // `server.fetch.mock.calls` で送られたリクエストを後から検査できる。
  // 先頭でテナント ID・ライタートークン・Accept ヘッダーを毎回 expect しており、
  // クライアントがどのルートでも認証ヘッダーを付け忘れないことも同時に検証している。
  // その後 URL のセッション以降の部分（suffix）でルートを振り分ける。
  readonly fetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(requestUrl(input));
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Qwen-Tenant-Id')).toBe(SESSION_KEY.tenantId);
    expect(headers.get('X-Qwen-Managed-Writer-Token')).toMatch(/^[ab]{32}$/);
    const suffix = url.pathname.slice(
      url.pathname.indexOf('/internal/managed-session-store/v1/sessions/') +
        `/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}`
          .length,
    );
    const resourceMutation =
      suffix.startsWith('/resources/') &&
      (suffix.endsWith(':upload') || suffix.endsWith(':finalize'));
    expect(headers.get('Accept')).toBe(
      suffix.startsWith('/resources/') && !resourceMutation
        ? 'application/octet-stream, application/json'
        : 'application/json',
    );
    if (suffix === '/writers:acquire') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const token = headers.get('X-Qwen-Managed-Writer-Token');
      // The real backend re-issues the same writer generation to a
      // same-credential acquire while the lease is live
      // (ManagedSessionStore.acquireWriter's replay branch); only a lapsed
      // lease or a sealed head bumps the generation.
      //
      // 日本語
      // 本物のバックエンドは、リースが有効な間に同じ資格情報で acquire されると同じライター世代
      // （writer generation）を再発行する（ManagedSessionStore.acquireWriter の replay 分岐）。
      // 世代が上がるのは、リースが失効しているか、ヘッドが封印（sealed）されている場合だけ。
      if (
        this.state === 'ACTIVE' &&
        Date.now() < this.leaseUntil &&
        body['writerId'] === this.writerId &&
        token === this.writerToken
      ) {
        this.replayedGrants++;
        this.leaseUntil = Math.max(this.leaseUntil, Date.now() + 300_000);
        return jsonResponse({ ...this.grant(), replayed: true });
      }
      this.writerGeneration++;
      this.state = 'ACTIVE';
      this.leaseUntil = Date.now() + 300_000;
      this.writerId = String(body['writerId']);
      this.writerToken = token;
      return jsonResponse(this.grant());
    }
    if (suffix === '/writers:renew') {
      // The real backend refuses to renew a lapsed lease
      // (ManagedSessionStore.requireWriter with requireUnexpired); the seal
      // endpoint below intentionally keeps accepting one.
      //
      // 日本語
      // 本物のバックエンドは失効したリースの更新を拒否する
      // （ManagedSessionStore.requireWriter の requireUnexpired）。一方、下の seal エンドポイントは
      // 意図的に失効リースでも受け付け続ける。
      // 【補足】activation 付きの更新は「アクティベーション・リース」も延長する。ジャーナル全体を
      // scanManagedSessionJournal で読み直して現在のアクティベーション状態と照合し、
      // activationId / epoch / renewalSeq（直前と同じか +1 のみ許可）が合わなければ 409 を返す。
      if (Date.now() >= this.leaseUntil) {
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer lease has lapsed.',
            },
          },
          409,
        );
      }
      if (this.state === 'SEALED')
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message:
                'The Managed Session writer grant is stale or unavailable.',
            },
          },
          409,
        );
      this.renewCount++;
      this.leaseUntil = Date.now() + 300_000;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body['activation']) {
        const request = body['activation'] as {
          activationId: string;
          epoch: number;
          renewalSeq: number;
          leaseDurationMs: number;
        };
        const scan = scanManagedSessionJournal(
          Buffer.concat(
            this.transactions.map((transaction) =>
              Buffer.from(String(transaction['recordBytesBase64']), 'base64'),
            ),
          ),
          SESSION_KEY,
        );
        const current = this.activationLease ?? scan.activation;
        if (
          !this.activationLeaseRenewal ||
          !current ||
          scan.activation?.phase !== 'active' ||
          current.activationId !== request.activationId ||
          current.epoch !== request.epoch ||
          request.renewalSeq < current.renewalSeq ||
          request.renewalSeq > current.renewalSeq + 1
        )
          return jsonResponse(
            {
              error: {
                code: 'managed_session_activation_conflict',
                message: 'Activation changed.',
              },
            },
            409,
          );
        if (request.renewalSeq !== current.renewalSeq)
          this.activationLease = {
            activationId: request.activationId,
            epoch: request.epoch,
            renewalSeq: request.renewalSeq,
            expiresAt: Math.max(
              current.expiresAt,
              Date.now() + request.leaseDurationMs,
            ),
          };
      }
      return jsonResponse(this.grant());
    }
    // 【補足】seal はライターの終了（セッションの封印）。sealFailuresRemaining が残っている間は
    // 500 を返し、封印失敗時のクライアントの挙動をテストできるようにしている。
    if (suffix === '/writers:seal') {
      this.sealCount++;
      this.sealBodies.push(
        JSON.parse(String(init?.body)) as Record<string, unknown>,
      );
      if (this.sealFailuresRemaining > 0) {
        this.sealFailuresRemaining--;
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'backend down' } },
          500,
        );
      }
      this.state = 'SEALED';
      return jsonResponse({
        writerGeneration: this.writerGeneration,
        state: 'SEALED',
        replayed: false,
      });
    }
    if (suffix === '/restore') {
      return jsonResponse({
        ...(this.activationLease
          ? { activationLease: this.activationLease }
          : {}),
        state: this.state,
        activityDiagnostics: false,
        writerGeneration: this.writerGeneration,
        journalRevision: this.transactions.length,
        committedSequence: this.committedSequence,
        ...(this.lastCommitDigest === null
          ? {}
          : { lastCommitDigest: this.lastCommitDigest }),
        activationEpoch: this.activationEpoch,
        compactedThroughRevision: 0,
        recoveryStatus: this.recoveryStatus,
        ...(this.recoveryDetailCode === null
          ? {}
          : { recoveryDetailCode: this.recoveryDetailCode }),
        ...this.headOverrides,
      });
    }
    if (suffix === '/recovery:block') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      this.recoveryBlocks.push(body);
      this.recoveryStatus = String(body['recoveryStatus']);
      this.recoveryDetailCode = String(body['recoveryDetailCode']);
      return jsonResponse({
        writerGeneration: this.writerGeneration,
        recoveryStatus: this.recoveryStatus,
        recoveryDetailCode: this.recoveryDetailCode,
        replayed: false,
      });
    }
    // 【補足】ジャーナルのページ読み取り。afterRevision 以降を limit 件返す（ページング）。
    if (suffix === '/transactions') {
      this.transactionReads++;
      const after = Number(url.searchParams.get('afterRevision') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const transactions = this.transactions.slice(after, after + limit);
      return jsonResponse({
        transactions,
        nextRevision: after + transactions.length,
        hasMore: after + transactions.length < this.transactions.length,
        ...this.pageOverrides,
      });
    }
    if (
      suffix === '/transactions:commit' ||
      suffix === '/transactions:commit-v2'
    ) {
      // 【補足】コミット処理: (1) 同梱リソースを保存（bytesBase64 が無いものは既存であることを要求し、
      // 無ければ 409 managed_session_resource_missing）、(2) トランザクションを 1 件追記して
      // journalRevision を進め、(3) ヘッド（committedSequence / lastCommitDigest）を更新して受領証を返す。
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      this.commits.push(body);
      const resources = body['resources'] as Array<Record<string, unknown>>;
      for (const resource of resources) {
        const resourceId = String(resource['resourceId']);
        const encoded = resource['bytesBase64'];
        if (typeof encoded === 'string') {
          this.resources.set(resourceId, {
            bytes: Buffer.from(encoded, 'base64'),
            kind: String(resource['kind']),
            schemaVersion: Number(resource['schemaVersion']),
            digest: String(resource['digest']),
          });
        } else if (!this.resources.has(resourceId)) {
          return jsonResponse(
            {
              error: {
                code: 'managed_session_resource_missing',
                message: 'A referenced resource is missing.',
              },
            },
            409,
          );
        }
      }
      const journalRevision = this.transactions.length + 1;
      const recordBytes = Buffer.from(
        String(body['recordBytesBase64']),
        'base64',
      );
      this.transactions.push({
        journalRevision,
        transactionId: body['transactionId'],
        operation: body['operation'],
        commandId: body['commandId'],
        contentDigest: body['contentDigest'],
        firstSequence: body['firstSequence'],
        lastSequence: body['lastSequence'],
        eventCount: body['eventCount'],
        eventsDigest: body['eventsDigest'],
        previousCommitDigest: body['previousCommitDigest'],
        commitDigest: body['commitDigest'],
        writerGeneration: body['writerGeneration'],
        activationEpoch: body['activationEpoch'],
        latestCheckpointResourceId: body['latestCheckpointResourceId'],
        recordEncoding: 'identity',
        recordBytesBase64: body['recordBytesBase64'],
        byteLength: recordBytes.byteLength,
        recordDigest: body['recordDigest'],
      });
      this.committedSequence = Number(body['lastSequence']);
      this.lastCommitDigest = (body['commitDigest'] as string | null) ?? null;
      this.activationEpoch = Number(body['activationEpoch']);
      if (
        ['installActivation', 'renewActivation', 'releaseActivation'].includes(
          String(body['operation']),
        )
      )
        this.activationLease = undefined;
      return jsonResponse({
        journalRevision,
        transactionId: body['transactionId'],
        commandId: body['commandId'],
        operation: body['operation'],
        firstSequence: body['firstSequence'],
        lastSequence: body['lastSequence'],
        committedSequence: body['lastSequence'],
        commitDigest: body['commitDigest'],
        replayed: false,
        ...this.receiptOverrides,
      });
    }
    // 【補足】インライン上限を超える大きなリソースの「外部化（externalize）」は
    // allocate（枠の確保）→ upload（バイト送信）→ finalize（確定）の 3 段階で行う。
    if (suffix === '/resources:allocate') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (!this.externalizeGrant(url, body))
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer grant is stale or unavailable.',
            },
          },
          409,
        );
      const resourceId = String(body['resourceId']);
      this.resourceAllocations.set(resourceId, {
        kind: String(body['kind']),
        schemaVersion: Number(body['schemaVersion']),
        byteLength: Number(body['byteLength']),
        digest: String(body['digest']),
      });
      return jsonResponse({ resourceId });
    }
    if (suffix.startsWith('/resources/') && suffix.endsWith(':upload')) {
      const resourceId = decodeURIComponent(
        suffix.slice('/resources/'.length, -':upload'.length),
      );
      const allocation = this.resourceAllocations.get(resourceId);
      if (allocation === undefined || !this.externalizeGrant(url))
        return jsonResponse(
          {
            error: {
              code: 'managed_session_resource_not_found',
              message: 'Resource not found.',
            },
          },
          404,
        );
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const encoded = body['bytesBase64'];
      const bytes =
        typeof encoded === 'string' && encoded.length > 0
          ? Buffer.from(encoded, 'base64')
          : undefined;
      // The re-encode round trip rejects blank, padded or non-base64 bodies
      // without a regex that could overflow on multi-megabyte payloads.
      // デコード→再エンコードの往復比較により、空・パディング不正・非 base64 の本文を拒否する。
      // 数 MB のペイロードで（バックトラック等により）破綻しうる正規表現を使わずに済む。
      if (
        bytes === undefined ||
        bytes.toString('base64') !== encoded ||
        bytes.byteLength !== allocation.byteLength ||
        createHash('sha256').update(bytes).digest('hex') !== allocation.digest
      )
        return jsonResponse(
          {
            error: {
              code: 'invalid_request',
              message: 'bytesBase64 must carry the allocated resource bytes.',
            },
          },
          400,
        );
      this.resourceUploads.set(resourceId, bytes);
      return jsonResponse({ resourceId });
    }
    if (suffix.startsWith('/resources/') && suffix.endsWith(':finalize')) {
      const resourceId = decodeURIComponent(
        suffix.slice('/resources/'.length, -':finalize'.length),
      );
      const allocation = this.resourceAllocations.get(resourceId);
      const bytes = this.resourceUploads.get(resourceId);
      if (
        allocation === undefined ||
        bytes === undefined ||
        !this.externalizeGrant(url)
      )
        return jsonResponse(
          {
            error: {
              code: 'managed_session_resource_not_found',
              message: 'Resource not found.',
            },
          },
          404,
        );
      this.resources.set(resourceId, {
        bytes,
        kind: allocation.kind,
        schemaVersion: allocation.schemaVersion,
        digest: allocation.digest,
      });
      return jsonResponse({ resourceId });
    }
    if (suffix.startsWith('/resources/')) {
      const resourceId = decodeURIComponent(suffix.slice('/resources/'.length));
      const resource = this.resources.get(resourceId);
      if (resource === undefined) {
        return jsonResponse(
          {
            error: {
              code: 'managed_session_resource_not_found',
              message: 'Resource not found.',
            },
          },
          404,
        );
      }
      return new Response(resource.bytes, {
        status: 200,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/octet-stream',
          'X-Qwen-Resource-Kind': resource.kind,
          'X-Qwen-Resource-Schema-Version': String(resource.schemaVersion),
          'X-Qwen-Resource-Digest': resource.digest,
        },
      });
    }
    return jsonResponse(
      { error: { code: 'not_found', message: `Unknown ${suffix}` } },
      404,
    );
  });

  // 【補足】初期状態は SEALED（誰もライターを持っていない）。最初の acquire で ACTIVE・世代 1 になる。
  // TypeScript ではフィールド宣言の位置は自由で、Java と同様にコンストラクター前に初期化される。
  state = 'SEALED';
  replayedGrants = 0;
  private writerGeneration = 0;
  private leaseUntil = 0;
  private writerId: string | undefined;
  private writerToken: string | null = null;
  private committedSequence = 0;
  private lastCommitDigest: string | null = null;
  private activationEpoch = 0;
  private recoveryStatus = 'READY';
  private recoveryDetailCode: string | null = null;
  private readonly transactions: Array<Record<string, unknown>> = [];
  private readonly resources = new Map<
    string,
    {
      bytes: Buffer<ArrayBuffer>;
      kind: string;
      schemaVersion: number;
      digest: string;
    }
  >();
  private readonly resourceAllocations = new Map<
    string,
    {
      kind: string;
      schemaVersion: number;
      byteLength: number;
      digest: string;
    }
  >();
  private readonly resourceUploads = new Map<string, Buffer<ArrayBuffer>>();

  // The externalize routes carry the writer identity in the allocate body
  // and in the upload/finalize query; both must match the live grant.
  // 外部化ルートは、allocate では本文に、upload/finalize ではクエリ文字列にライター識別情報を載せる。
  // どちらも現在有効なグラント（ワークスペース・ライター ID・世代）と一致しなければならない。
  private externalizeGrant(url: URL, body?: Record<string, unknown>): boolean {
    const identity = body ?? Object.fromEntries(url.searchParams);
    return (
      this.state === 'ACTIVE' &&
      identity['workspaceId'] === SESSION_KEY.workspaceId &&
      identity['writerId'] === this.writerId &&
      Number(identity['writerGeneration']) === this.writerGeneration
    );
  }

  // 【補足】acquire / renew の応答本文（グラント）を組み立てる。能力フラグは true のときだけ
  // スプレッド構文 `...(cond ? {k: true} : {})` で載せ、古いサーバー（フィールド無し）を模している。
  private grant(): Record<string, unknown> {
    return {
      activationLeaseRenewal: this.activationLeaseRenewal,
      ...(this.wakeDispatch ? { wakeDispatch: true } : {}),
      ...(this.actionParking ? { actionParking: true } : {}),
      ...(this.backgroundActionParking
        ? { backgroundActionParking: true }
        : {}),
      ...(this.wakeActionParking ? { wakeActionParking: true } : {}),
      ...(this.suspensionPlacementRelease
        ? { suspensionPlacementRelease: true }
        : {}),
      ...(this.activationLease
        ? { activationLease: this.activationLease }
        : {}),
      writerGeneration: this.writerGeneration,
      leaseUntil: this.leaseUntil,
      journalRevision: this.transactions.length,
      committedSequence: this.committedSequence,
      ...(this.lastCommitDigest === null
        ? {}
        : { lastCommitDigest: this.lastCommitDigest }),
      activationEpoch: this.activationEpoch,
      replayed: false,
    };
  }
}

// Declared refs are the writer's contract, not a shape guess: the header's
// own fields for the genesis commit, and the schema-declared positions of
// each event after it. A ref-shaped value in a free-form json position (like
// a cancel target) is deliberately not declared — a harvester widened to
// collect it changes what the writer ships, and this oracle moves with it.
//
// 日本語
// 「宣言された参照（declared refs）」は形からの推測ではなく、ライターの契約そのもの。
// genesis コミットではヘッダー自身のフィールド、それ以降は各イベントのスキーマで宣言された位置が対象。
// 自由形式の json 位置にある参照っぽい値（キャンセル対象など）は意図的に宣言扱いしない。
// 収集器（harvester）がそれまで集めるように広げられると、ライターが送るものが変わり、
// この判定関数（オラクル）もそれに合わせて動く。
// 【補足】base64 のトランザクション本文を JSONL として 1 行ずつ解析し、ヘッダー/イベントが
// 参照するリソース（ManagedSessionDurableRef）を列挙する。コミットの resources に必要な参照が
// すべて含まれているかを検証するテストで使う。
function refsDeclaredBy(recordBytesBase64: string): ManagedSessionDurableRef[] {
  const refs: ManagedSessionDurableRef[] = [];
  for (const line of Buffer.from(recordBytesBase64, 'base64')
    .toString('utf8')
    .trimEnd()
    .split('\n')) {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record['subtype'] === MANAGED_SESSION_HEADER_SUBTYPE) {
      const header = parseManagedSessionHeader(record['managedSession']);
      refs.push(header.definitionRef, header.rootSnapshotRef);
      if (header.baseTranscriptProof !== undefined) {
        refs.push(header.baseTranscriptProof);
      }
    } else if (record['subtype'] === MANAGED_SESSION_EVENT_SUBTYPE) {
      refs.push(
        ...managedSessionEventRefs(
          parseManagedSessionEvent(record['managedSession']),
        ),
      );
    }
  }
  return refs;
}

// 【補足】中断シグナル（AbortSignal）に反応する sleep。本物の fetch のように、タイムアウト等で
// abort されたら待機を打ち切って reject する「応答の遅いサーバー」を模すのに使う。
function abortableDelay(
  ms: number,
  signal?: AbortSignal | null,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    });
  });
}

// 【補足】fetch の第 1 引数（文字列 / URL / Request のユニオン型）から URL 文字列を取り出す。
// typeof と instanceof による型の絞り込み（narrowing）で各ケースを分けている。
function requestUrl(input: URL | RequestInfo): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

// 【補足】JSON 本文の Response を作るヘルパー。クライアントは Cache-Control: no-store を
// 要求するため、偽サーバー・テスト内の差し替え応答ともにこのヘッダーを付けている。
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
    },
  });
}

// 【補足】collectNestedResourceRefs() の単体テスト群。この関数は、あるリソース本文の中に
// 入れ子で含まれる他リソースへの参照を列挙し、コミット時に「一緒に送るべきリソースの閉包
// （closure）」を求めるのに使われる（http-managed-session-store.ts 内のコミット処理から呼ばれる）。
// 漏れがあると、再オープンした読み手が参照先を 404 で読めなくなるため、種類ごとに検証している。
describe('collectNestedResourceRefs', () => {
  // 【補足】指定 kind・seed から、ダイジェストとバイト長が整合したダミー参照を作るヘルパー。
  function closureRef(kind: string, seed: string): ManagedSessionDurableRef {
    const bytes = Buffer.from(seed, 'utf8');
    return {
      kind,
      resourceId: crypto.randomUUID(),
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  // 【補足】ファイル履歴（file_history）の CSI 退役プロファイル（schemaVersion 2）では、
  // preparation 配下だけを辿って入力・ツール定義・前任レコードの参照を（重複なく 3 件）集めることを検証。
  // 通常の履歴（preparation 無し・旧バージョン・別プロファイル）では何も集めないことも確認する。
  it('includes private file history admission refs by walking only preparation', () => {
    const ref = closureRef('managed-file_history', 'prepared');
    const inputRef = closureRef('managed-tool-input', 'input');
    const toolDefinitionRef = closureRef(
      'managed-tool-definition',
      'definition',
    );
    // A prepared record's previousRecordRef and preparation.intentRef denote
    // one resource: SQL admission requires both to equal the predecessor's
    // file-history ref, and reads that ref from this transaction.
    // prepared 状態のレコードの previousRecordRef と preparation.intentRef は同一リソースを指す。
    // SQL 側の受け入れ判定（admission）は両方が前任のファイル履歴参照と等しいことを要求し、
    // その参照をこのトランザクションから読む。
    const predecessorRef = closureRef('managed-file_history', 'predecessor');
    const body = {
      schemaVersion: 2,
      profile: 'csi-files-retirement/1',
      previousRecordRef: predecessorRef,
      preparation: {
        stage: 'prepared',
        intentRef: predecessorRef,
        invocations: [
          { inputRef, toolDefinitionRef },
          { inputRef, toolDefinitionRef },
        ],
      },
    };
    const nested = collectNestedResourceRefs(
      ref,
      Buffer.from(JSON.stringify(body)),
    );
    expect(nested).toHaveLength(3);
    expect(nested).toEqual(
      expect.arrayContaining([inputRef, toolDefinitionRef, predecessorRef]),
    );
    for (const ordinary of [
      { snapshots: [] },
      { ...body, preparation: null },
      { ...body, schemaVersion: 1 },
      { ...body, profile: 'ordinary' },
    ]) {
      expect(
        collectNestedResourceRefs(ref, Buffer.from(JSON.stringify(ordinary))),
      ).toEqual([]);
    }
  });

  // 【補足】拡張機能のバンドル → contributions マニフェスト → part という 2 段の参照を
  // それぞれ 1 段ずつ辿れることを検証。
  it('closes over extension package contributions and their parts', () => {
    const partRef = closureRef('managed-extension-contributions-part', 'part');
    const contributionsRef = closureRef(
      'managed-extension-contributions',
      'manifest',
    );
    expect(
      collectNestedResourceRefs(
        contributionsRef,
        Buffer.from(JSON.stringify({ parts: [partRef] })),
      ),
    ).toEqual([partRef]);

    const bundleRef = closureRef('managed-extension-config-bundle', 'bundle');
    expect(
      collectNestedResourceRefs(
        bundleRef,
        Buffer.from(
          JSON.stringify({
            packages: [{ contributionsRef }],
          }),
        ),
      ),
    ).toEqual([contributionsRef]);
  });

  it('closes over a config_install record and every resource it names', () => {
    // The leak: RESOURCE_REF_PATHS declares six edges for this kind and the
    // cold-load RESTORE_CONTAINER_KINDS queue descends into it, but this walk
    // answered [] — so the commit shipped the record without the bundle,
    // root snapshot and acknowledgements it names, and a reopened reader
    // found the record and 404'd on the hop the MCP settings history and the
    // package selection both walk.
    //
    // 日本語
    // 過去の漏れ: RESOURCE_REF_PATHS はこの kind に 6 本の辺を宣言し、コールドロード時の
    // RESTORE_CONTAINER_KINDS キューもここへ降りていくのに、この走査は [] を返していた。
    // そのためコミットはレコードだけを送り、そこが指すバンドル・ルートスナップショット・
    // 確認応答（ack）を送らなかった。再オープンした読み手はレコードは見つけるが、MCP 設定履歴と
    // パッケージ選択がどちらも辿る次の参照で 404 になっていた。
    const ref = closureRef('managed-config_install', 'record');
    const predecessorRef = closureRef('managed-config_install', 'predecessor');
    const bundleRef = closureRef('managed-extension-config-bundle', 'bundle');
    const previousBundleRef = closureRef(
      'managed-extension-config-bundle',
      'previous-bundle',
    );
    const restoresBundleRef = closureRef(
      'managed-extension-config-bundle',
      'restores-bundle',
    );
    const rootSnapshotRef = closureRef('managed-extension-root', 'root');
    const stageAckRef = closureRef('managed-extension-stage-ack', 'stage');
    const enableAckRef = closureRef('managed-extension-enable-ack', 'enable');
    const nested = collectNestedResourceRefs(
      ref,
      Buffer.from(
        JSON.stringify({
          kind: 'hosted-extension-config',
          revision: 2,
          previousRecordRef: predecessorRef,
          bundleRef,
          previousBundleRef,
          restoresBundleRef,
          rootSnapshotRef,
          stageAckRefs: [stageAckRef],
          enableAckRefs: [enableAckRef],
        }),
      ),
    );
    // previousRecordRef is excluded: re-closing the chain would grow linearly
    // (R1-2), and a pre-fix predecessor's children were never persisted (R1-1).
    // previousRecordRef は除外する。チェーンを毎回閉じ直すと線形に増え続け（R1-2）、
    // また修正前の前任レコードの子リソースはそもそも永続化されていない（R1-1）ため。
    expect(nested).toHaveLength(6);
    expect(nested).toEqual(
      expect.arrayContaining([
        bundleRef,
        previousBundleRef,
        restoresBundleRef,
        rootSnapshotRef,
        stageAckRef,
        enableAckRef,
      ]),
    );
    expect(nested).not.toEqual(expect.arrayContaining([predecessorRef]));
    // The first revision names no predecessor and no restore target; its own
    // edges still ship.
    // 最初のリビジョンは前任も復元対象も持たないが、自身の辺（バンドル・ルートスナップショット）は送られる。
    const first = collectNestedResourceRefs(
      closureRef('managed-config_install', 'first'),
      Buffer.from(
        JSON.stringify({
          kind: 'hosted-extension-config',
          revision: 1,
          previousRecordRef: null,
          bundleRef,
          rootSnapshotRef,
          stageAckRefs: [],
          enableAckRefs: [],
        }),
      ),
    );
    expect(first).toEqual(expect.arrayContaining([bundleRef, rootSnapshotRef]));
    expect(first).toHaveLength(2);
  });

  // 【補足】本文が null のような不正な config_install レコードに対し、素の TypeError ではなく
  // 意味の分かるメッセージで例外を投げることを検証。
  it('labels a malformed config_install record instead of throwing a TypeError', () => {
    expect(() =>
      collectNestedResourceRefs(
        closureRef('managed-config_install', 'malformed'),
        Buffer.from('null', 'utf8'),
      ),
    ).toThrow(/config install record must be an object/);
  });

  // 【補足】壊れたファイル履歴（null / 不正 JSON）を「参照なし（[]）」として黙って通さず、
  // 例外で拒否することを検証。黙って空にすると必要なリソースが送られない恐れがあるため。
  it('refuses a malformed file history record instead of collapsing its closure', () => {
    const ref = closureRef('managed-file_history', 'malformed');
    expect(() =>
      collectNestedResourceRefs(ref, Buffer.from('null', 'utf8')),
    ).toThrow(/file history must be an object/);
    expect(() =>
      collectNestedResourceRefs(ref, Buffer.from('{', 'utf8')),
    ).toThrow(/record is not valid JSON/);
  });

  // 【補足】ツール結果（outcome）のチャンク・マニフェストから全 part を集めること、および
  // part 数が不正（0・1・上限超過）、未知フィールド、別 kind の part を含むマニフェストを拒否することを検証。
  it('closes over every private outcome part and rejects malformed manifests', () => {
    const ref = closureRef('managed-tool-outcome-chunks', 'manifest');
    const parts = [
      closureRef('managed-tool-outcome-part', 'first'),
      closureRef('managed-tool-outcome-part', 'second'),
    ];
    expect(
      collectNestedResourceRefs(ref, Buffer.from(JSON.stringify({ parts }))),
    ).toEqual(parts);
    for (const manifest of [
      { parts: [] },
      { parts: [parts[0]] },
      { parts: Array(70).fill(parts[0]) },
      { parts, foreign: true },
      { parts: [parts[0], { ...parts[1], kind: 'managed-message-part' }] },
    ]) {
      expect(() =>
        collectNestedResourceRefs(ref, Buffer.from(JSON.stringify(manifest))),
      ).toThrow();
    }
  });

  it('closes over attachment refs embedded in a managed-input envelope (R8 P1)', () => {
    // The leak: the commit uploaded the envelope but never the attachment
    // bytes it admits — a reopened reader found the envelope and 404'd on
    // its attachments.
    // 過去の漏れ: コミットはエンベロープ（envelope）はアップロードしたが、それが受け入れた
    // 添付ファイルのバイトを送っていなかった。再オープンした読み手はエンベロープを見つけても
    // 添付で 404 になった。
    // 【補足】omitted（大きすぎて省略）の添付は ref を持たないので対象外になる。
    const envelopeRef = closureRef('managed-input', 'envelope');
    const attachmentRef = closureRef('managed-channel-attachment', 'bytes-1');
    const secondAttachmentRef = closureRef(
      'managed-channel-attachment',
      'bytes-2',
    );
    const envelope = Buffer.from(
      JSON.stringify({
        v: 1,
        inputId: 'chin-a',
        attachments: [
          {
            fileName: 'a.txt',
            mimeType: 'text/plain',
            byteLength: 7,
            ref: attachmentRef,
          },
          {
            fileName: 'b.png',
            mimeType: 'image/png',
            byteLength: 9,
            digest: 'x'.repeat(64),
            ref: secondAttachmentRef,
          },
          { fileName: 'huge.mov', omitted: 'too_large' },
        ],
      }),
      'utf8',
    );
    const nested = collectNestedResourceRefs(envelopeRef, envelope);
    expect(nested.map((ref) => ref.resourceId).sort()).toEqual(
      [attachmentRef.resourceId, secondAttachmentRef.resourceId].sort(),
    );
    expect(
      nested.every((ref) => ref.kind === 'managed-channel-attachment'),
    ).toBe(true);
  });

  // 【補足】添付エンベロープ形式ではない managed-input 本文（単なるテキスト）は、
  // エラーにせず参照なしとして扱うことを検証。
  it('keeps a managed-input body it cannot represent out of the closure', () => {
    const envelopeRef = closureRef('managed-input', 'plain-string-body');
    expect(
      collectNestedResourceRefs(
        envelopeRef,
        Buffer.from('{"text":"<task-notification />"}', 'utf8'),
      ),
    ).toEqual([]);
  });

  it('closes over the page envelopes a result manifest names (#13856)', () => {
    // The gap the B2 rig arm proved: the walker traversed checkpoints and
    // records but never the manifest → page hop, so a staged page envelope
    // never reached the commit's resource closure and the Artifact's read
    // chain 404'd on it.
    // B2 リグ（検証環境）で判明した穴: 走査はチェックポイントとレコードは辿るが、
    // マニフェスト → ページの一段を辿っていなかった。そのためステージ済みのページ・エンベロープが
    // コミットのリソース閉包に入らず、Artifact の読み取りチェーンがそこで 404 になった。
    const pageRef = closureRef('managed-tool-result-page', 'page-envelope');
    const manifestRef = closureRef('managed-tool-result-manifest', 'manifest');
    const manifest = Buffer.from(
      JSON.stringify({
        toolResult: 'managed-tool-result/1',
        type: 'manifest',
        tenantId: 'tenant',
        sessionId: 'session',
        turnId: 'turn',
        executionCallId: 'execution',
        callId: 'call',
        invocationDigest: `sha256:${'a'.repeat(64)}`,
        bindingGeneration: '1',
        captureId: 'capture',
        revision: 1,
        executionStatus: 'success',
        exitCode: 0,
        signal: null,
        captureScope: 'process_pipes',
        capturePolicy: 'complete_required',
        captureStatus: 'complete',
        captureReason: null,
        upstreamTruncated: false,
        contents: [
          {
            streamId: 'stdout',
            role: 'stdout',
            mimeType: 'application/octet-stream',
            state: 'sealed',
            byteLength: 3,
            digest: 'b'.repeat(64),
            missingRanges: [],
            body: {
              pages: [{ ref: pageRef, segmentCount: 1, byteLength: 3 }],
            },
          },
          {
            streamId: 'stderr',
            role: 'stderr',
            mimeType: 'application/octet-stream',
            state: 'sealed',
            byteLength: 0,
            digest: 'c'.repeat(64),
            missingRanges: [],
            body: { pages: [] },
          },
        ],
      }),
      'utf8',
    );
    const nested = collectNestedResourceRefs(manifestRef, manifest);
    expect(nested).toEqual([pageRef]);
  });
});
