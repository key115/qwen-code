/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TypeScript 側のリモートジャーナルクライアント（http-managed-session-store.ts）と
// 記録上限（managed-session-records.ts の MANAGED_SESSION_LIMITS / MANAGED_SESSION_EVENT_KINDS）が、
// Java 製ストア（packages/managed-agent-server）と同じ契約を守っているかを、共有フィクスチャ
// contracts/managed-session-store-v1.fixtures.json で検証する。Java 側では
// ManagedSessionStoreContractFixtureTest.java が同じフィクスチャを読む。
// 言語間で HTTP ヘッダー名・上限値・バイト列・ダイジェスト・エラー分類がずれる（language drift）のを防ぐのが目的。
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  createHttpManagedSessionStores,
  HTTP_MANAGED_SESSION_STORE_CONTRACT,
  type ManagedSessionStoreHttpError,
} from './http-managed-session-store.js';
import {
  MANAGED_SESSION_EVENT_KINDS,
  MANAGED_SESSION_LIMITS,
} from './managed-session-records.js';

// 【補足】フィクスチャ JSON の型。JSON.parse の結果（any 相当）に `as ContractFixture` で型を付けて扱う
// （実行時の検証はしない。Java のキャストと違い、TypeScript の as は型チェック上の宣言にすぎない）。
interface ContractFixture {
  contractVersion: number;
  headers: {
    tenant: string;
    writerToken: string;
  };
  limits: {
    maxInlineResourceBytes: number;
    maxResourcesPerTransaction: number;
    maxTransactionBytes: number;
    maxTransactionEvents: number;
    maxJsonDepth: number;
    maxEventBytes: number;
    maxCommitMarkerBytes: number;
    minimumWriterTokenLength: number;
    maximumWriterTokenLength: number;
    minimumLeaseDurationMs: number;
    maximumLeaseDurationMs: number;
  };
  eventKinds: string[];
  sessionKey: {
    tenantId: string;
    workspaceId: string;
    sessionId: string;
  };
  resources: Array<{
    resourceId: string;
    kind: string;
    schemaVersion: number;
    utf8: string;
    bytesBase64: string;
    byteLength: number;
    digest: string;
  }>;
  genesisTransaction: {
    records: unknown[];
    jsonl: string;
    recordBytesBase64: string;
    byteLength: number;
    recordDigest: string;
    expectedRequest: Record<string, unknown>;
  };
  errors: Record<string, { status: number; code: string }>;
}

const fixture = JSON.parse(
  await readFile(
    new URL(
      './contracts/managed-session-store-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as ContractFixture;

// 【補足】3 つのテスト:
// 1. 'pins headers, ...': フィクスチャのヘッダー名・上限値が TS 側の定数と一致し、各 resource と
//    genesis トランザクションのバイト列（base64）・長さ・SHA-256 ダイジェストが再計算結果と一致すること。
// 2. 'serializes the golden transaction ...': fetch をモックして HTTP ストア経由で genesis トランザクションを
//    書き込み、送信された commit リクエスト本文がフィクスチャの期待値（golden）と一致すること。
// 3. 'preserves every shared Java error classification': Java が返す各エラー（HTTP ステータス + コード）が
//    ManagedSessionStoreHttpError の status / remoteCode として保持されること。
describe('Managed Session store shared contract', () => {
  it('pins headers, limits, bytes, and digests', () => {
    expect(fixture.contractVersion).toBe(1);
    // Every header and limit is read: a key nobody asserts cannot hide.
    // すべてのヘッダーと上限値を読む。どのテストも検証しないキーが紛れ込むことはできない。
    // 【補足】キー一覧を完全一致で比較するので、フィクスチャに新しいキーが追加されたらここが失敗し、
    // 検証の追加を強制できる。
    expect(Object.keys(fixture.headers).sort()).toEqual([
      'tenant',
      'writerToken',
    ]);
    expect(Object.keys(fixture.limits).sort()).toEqual([
      'maxCommitMarkerBytes',
      'maxEventBytes',
      'maxInlineResourceBytes',
      'maxJsonDepth',
      'maxResourcesPerTransaction',
      'maxTransactionBytes',
      'maxTransactionEvents',
      'maximumLeaseDurationMs',
      'maximumWriterTokenLength',
      'minimumLeaseDurationMs',
      'minimumWriterTokenLength',
    ]);
    expect(HTTP_MANAGED_SESSION_STORE_CONTRACT).toEqual({
      tenantHeader: fixture.headers.tenant,
      writerTokenHeader: fixture.headers.writerToken,
      maxInlineResourceBytes: fixture.limits.maxInlineResourceBytes,
      maxResourcesPerTransaction: fixture.limits.maxResourcesPerTransaction,
      minimumWriterTokenLength: fixture.limits.minimumWriterTokenLength,
      maximumWriterTokenLength: fixture.limits.maximumWriterTokenLength,
      minimumLeaseDurationMs: fixture.limits.minimumLeaseDurationMs,
      maximumLeaseDurationMs: fixture.limits.maximumLeaseDurationMs,
    });
    expect(MANAGED_SESSION_LIMITS.maxTransactionBytes).toBe(
      fixture.limits.maxTransactionBytes,
    );
    expect(MANAGED_SESSION_LIMITS.maxTransactionEvents).toBe(
      fixture.limits.maxTransactionEvents,
    );
    // The Java store parses record lines no deeper than the reader does.
    // Java ストアは、リーダー（TS 側）より深いネストまでレコード行をパースすることはない。
    expect(MANAGED_SESSION_LIMITS.maxJsonDepth).toBe(
      fixture.limits.maxJsonDepth,
    );
    // The per-kind line caps the Java store enforces at commit time.
    // Java ストアがコミット時に適用する、レコード種別ごとの行サイズ上限。
    expect(MANAGED_SESSION_LIMITS.maxEventBytes).toBe(
      fixture.limits.maxEventBytes,
    );
    expect(MANAGED_SESSION_LIMITS.maxCommitMarkerBytes).toBe(
      fixture.limits.maxCommitMarkerBytes,
    );
    // The event-kind vocabulary the Java store mirrors at commit time.
    // Java ストアがコミット時に同じものを持つ、イベント種別の語彙（一覧）。
    expect([...MANAGED_SESSION_EVENT_KINDS]).toEqual(fixture.eventKinds);

    for (const resource of fixture.resources) {
      const bytes = Buffer.from(resource.utf8, 'utf8');
      expect(bytes.toString('base64')).toBe(resource.bytesBase64);
      expect(bytes.byteLength).toBe(resource.byteLength);
      expect(sha256(bytes)).toBe(resource.digest);
    }

    const bytes = Buffer.from(fixture.genesisTransaction.jsonl, 'utf8');
    expect(bytes.toString('base64')).toBe(
      fixture.genesisTransaction.recordBytesBase64,
    );
    expect(bytes.byteLength).toBe(fixture.genesisTransaction.byteLength);
    expect(sha256(bytes)).toBe(fixture.genesisTransaction.recordDigest);
  });

  it('serializes the golden transaction without language drift', async () => {
    let committed: Record<string, unknown> | undefined;
    // 【補足】fetch のモック。URL パスで分岐し、ライターのリース取得（writers:acquire）→
    // トランザクションのコミット（transactions:commit、本文を committed に保存）→ ライターの封印（writers:seal）
    // の順に呼ばれる想定で応答を返す。それ以外は 404。vi.fn<typeof fetch> で fetch と同じシグネチャに型付けしている。
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(requestUrl(input)).pathname;
      if (path.endsWith('/writers:acquire')) {
        return jsonResponse({
          writerGeneration: 1,
          leaseUntil: Date.now() + 60_000,
          journalRevision: 0,
          committedSequence: 0,
          lastCommitDigest: null,
          activationEpoch: 0,
          replayed: false,
        });
      }
      if (path.endsWith('/transactions:commit')) {
        committed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          journalRevision: 1,
          ...fixture.genesisTransaction.expectedRequest,
          committedSequence: 0,
          replayed: false,
        });
      }
      if (path.endsWith('/writers:seal')) {
        return jsonResponse({
          writerGeneration: 1,
          state: 'SEALED',
          replayed: false,
        });
      }
      return jsonResponse(
        { error: { code: 'not_found', message: 'Not found.' } },
        404,
      );
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:8080',
      sessionKey: fixture.sessionKey,
      writerId: 'fixture-writer',
      writerToken: 'a'.repeat(32),
      fetchFn,
    });

    const writer = await stores.journalStore.open({
      sessionKey: fixture.sessionKey,
    });
    await writer.appendTransaction(fixture.genesisTransaction.records);
    await stores.close();

    // 【補足】toMatchObject は部分一致（期待側のキーだけ比較）。resources は順序に依存しないよう
    // arrayContaining + 件数一致で検証している。
    expect(committed).toMatchObject({
      workspaceId: fixture.sessionKey.workspaceId,
      writerId: 'fixture-writer',
      writerGeneration: 1,
      expectedJournalRevision: 0,
      expectedCommittedSequence: 0,
      ...fixture.genesisTransaction.expectedRequest,
      recordBytesBase64: fixture.genesisTransaction.recordBytesBase64,
      recordDigest: fixture.genesisTransaction.recordDigest,
    });
    const expectedResources = fixture.resources.map(
      ({ resourceId, kind, schemaVersion, byteLength, digest }) => ({
        resourceId,
        kind,
        schemaVersion,
        byteLength,
        digest,
      }),
    );
    expect(committed?.['resources']).toEqual(
      expect.arrayContaining(expectedResources),
    );
    expect(committed?.['resources']).toHaveLength(expectedResources.length);
  });

  it('preserves every shared Java error classification', async () => {
    // 【補足】エラーケースごとに、常にそのエラー応答を返す fetch でストアを作り、open() の拒否理由を確認する。
    // `.catch((cause) => cause)` で reject された値を戻り値として受け取り、例外オブジェクトを検査している。
    for (const expected of Object.values(fixture.errors)) {
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:8080',
        sessionKey: fixture.sessionKey,
        writerId: 'fixture-writer',
        writerToken: 'a'.repeat(32),
        fetchFn: vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            jsonResponse(
              { error: { code: expected.code, message: 'Fixture error.' } },
              expected.status,
            ),
          ),
      });
      const error = await stores.journalStore
        .open({ sessionKey: fixture.sessionKey })
        .catch((cause: unknown) => cause);
      expect(error).toMatchObject<Partial<ManagedSessionStoreHttpError>>({
        status: expected.status,
        remoteCode: expected.code,
      });
    }
  });
});

// 【補足】fetch の第 1 引数（string / URL / Request のユニオン型）から URL 文字列を取り出す。
// typeof と instanceof による型ガードで、各分岐の中では input の型が絞り込まれる。
function requestUrl(input: URL | RequestInfo): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

// 【補足】JSON 本文を持つ Response（Fetch API の標準クラス）を作るテスト用ヘルパー。
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
    },
  });
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
