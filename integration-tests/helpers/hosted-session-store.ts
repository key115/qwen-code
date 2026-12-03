/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted モードの daemon（qwen serve）が使う「managed セッションストア」の
// HTTP API（/internal/managed-session-store/v1/sessions/{id}/...）を、ローカル一時ディレクトリ上の
// JSONL ジャーナルとリソースファイルで代替するテスト用の偽サーバー（fixture）。本番では Spring 製の
// managed-agent-server が MySQL 上で同じ API を提供する。
// 呼び出し元: integration-tests/managed-loop/hosted.test.ts と integration-tests/cli/hosted-harness-process.test.ts
// （startHostedSessionStore() で起動し、baseUrl を daemon に渡し、終了後に scan()/readResource()/failures で検証する）。
// 各ルートで writer token・writerGeneration・期待リビジョン等の前提条件を assert で厳密に確認し、違反は
// 500 応答と failures への記録になる（テスト側で failures が空であることを確認する）。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  LocalJsonlManagedSessionJournalHandle,
  LocalJsonlManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type {
  ManagedSessionJournalHandle,
  ManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import { HOSTED_STORE_PREFIX } from '../scratch-dir.js';

// An HTTP transport fixture, not a substitute for the Spring/MySQL slice.
// （HTTP トランスポート用の fixture であり、Spring/MySQL 部分の代わりではない。）
// 【補足】supportedStorageVersion は writers:acquire/renew 応答で daemon に伝えるストレージ版数（既定 2）。
// 4 を指定すると、コミットされたリソースの種類に応じて restore 応答の storageVersion を 3/4 へ引き上げる。
export async function startHostedSessionStore(
  sessionId: string,
  options: { supportedStorageVersion?: 2 | 4 } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), HOSTED_STORE_PREFIX));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId,
  };
  const transcriptPath = path.join(root, `${sessionId}.jsonl`);
  // This transport fixture retains the HTTP journal's native transaction shape.
  // （この fixture は HTTP ジャーナル本来のトランザクション形状を保持する。）
  // 【補足】ジャーナル（イベントの追記ログ）の実体は core の LocalJsonlManagedSessionJournalHandle で、
  // SessionWriterLease（ファイルロックによる単一ライター保証）を取得して開く。
  const journal: ManagedSessionJournalStore = {
    open: async (request) =>
      new LocalJsonlManagedSessionJournalHandle(
        await SessionWriterLease.acquire({
          runtimeBaseDir: root,
          sessionId,
          transcriptPath,
          takeoverPolicy: 'certified',
          lockSchema: { schemaVersion: 3, formatVersion: 1 },
        }),
        request.sessionKey,
        true,
      ),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  // 【補足】fixture の状態:
  // - refs: resourceId → ローカルに保存したリソースの参照（GET /resources/{id} で返すため）
  // - transactions: コミット済みトランザクションの記録（journalRevision はこの配列長）
  // - failures: 失敗したリクエストのメッセージ（テストが空であることを確認する）
  // - pending: 処理中のリクエスト Promise（close() で全完了を待つ）
  // - handle/writerToken/writerId/writerGeneration: 現在アタッチ中のライター（acquire ごとに世代が進む）
  // - seals: writers:seal（ライターの封印＝切り離し）が呼ばれた回数
  const refs = new Map<string, ManagedSessionDurableRef>();
  const transactions: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  const pending = new Set<Promise<void>>();
  let handle: ManagedSessionJournalHandle | undefined;
  let writerToken: string | undefined;
  let writerId: string | undefined;
  let writerGeneration = 0;
  let seals = 0;
  let storageVersion = 1;
  // 【補足】JSONL ジャーナルを読み直し、確定済み sequence・最後のコミットマーカーのダイジェスト等を得る。
  const scan = () =>
    LocalJsonlManagedSessionJournalStore.read({
      transcriptPath,
      sessionKey,
      runtimeBaseDir: root,
    });
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // 【補足】各リクエストを async IIFE で処理し、例外は下の catch で 500 応答に変換する。
    // 共通チェック: パスがこのセッション配下であること、テナントヘッダー、ボディ（またはクエリ）の workspaceId。
    const request = (async () => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const prefix = `/internal/managed-session-store/v1/sessions/${sessionId}`;
      assert(
        url.pathname.startsWith(`${prefix}/`),
        `expected a path under ${prefix}/`,
      );
      assert.equal(req.headers['x-qwen-tenant-id'], sessionKey.tenantId);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(
        Buffer.concat(chunks).toString() || '{}',
      ) as Record<string, unknown>;
      assert.equal(
        body.workspaceId ?? url.searchParams.get('workspaceId'),
        sessionKey.workspaceId,
      );
      const route = url.pathname.slice(prefix.length);
      const json = (value: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(value));
      };
      // 【補足】ライター取得: 既に別ライターがアタッチ中なら 409 writer_busy。そうでなければ
      // トークン・writerId を記録してジャーナルを開き、世代（writerGeneration）を 1 進める。
      // 取得以外のルートでは、ヘッダーのライタートークンが現在のライターと一致することを要求する。
      if (route === '/writers:acquire') {
        if (handle) {
          res.statusCode = 409;
          json({
            error: { code: 'writer_busy', message: 'writer still attached' },
          });
          return;
        }
        writerToken = String(req.headers['x-qwen-managed-writer-token']);
        writerId = String(body.writerId);
        handle = await journal.open({ sessionKey });
        writerGeneration++;
      } else {
        // Compare without echoing either token into the failure.
        // （失敗メッセージにどちらのトークンも出さずに比較する。）
        assert(
          req.headers['x-qwen-managed-writer-token'] === writerToken,
          handle
            ? 'the writer token does not match the attached writer'
            : 'no writer is attached',
        );
      }
      // 【補足】head はジャーナルの現在位置。daemon はこれを楽観的排他（期待リビジョン・期待 sequence）に使う。
      const current = await scan();
      const head = {
        writerGeneration,
        journalRevision: transactions.length,
        committedSequence: current.committed,
        lastCommitDigest: current.lastMarkerDigest,
        activationEpoch: current.activation?.epoch ?? 0,
      };
      if (route === '/writers:acquire' || route === '/writers:renew') {
        json({
          ...head,
          leaseUntil: Date.now() + Number(body.leaseMillis),
          supportedStorageVersion: options.supportedStorageVersion ?? 2,
        });
        // 【補足】以下 3 ルート（claim/authorize/approval）は最小限の固定応答を返す（未処理メッセージ無し、
        // 実行許可、承認モード default）。ライター ID と世代の一致だけは検証する。
      } else if (route === '/user-messages:claim') {
        assert.equal(req.method, 'POST');
        assert(handle);
        assert.equal(body.writerId, writerId);
        assert.equal(body.writerGeneration, writerGeneration);
        json([]);
      } else if (route === '/execution:authorize') {
        assert.equal(req.method, 'POST');
        assert(handle);
        assert.equal(body.writerId, writerId);
        assert.equal(body.writerGeneration, writerGeneration);
        json({ authorized: true });
      } else if (route === '/approval:query') {
        assert.equal(req.method, 'POST');
        assert(handle);
        assert.equal(body.writerId, writerId);
        assert.equal(body.writerGeneration, writerGeneration);
        json({ mode: 'default', revision: 0 });
      } else if (route === '/restore') {
        json({
          ...head,
          state: 'ACTIVE',
          storageVersion,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        });
        // 【補足】トランザクションのコミット:
        // 1. 世代・期待ジャーナルリビジョン・期待 committed sequence が現在と一致するか検証（楽観的排他）。
        // 2. 同梱リソース（bytesBase64 付き）をローカルに公開し、digest/byteLength を照合。既存参照は存在だけ確認。
        // 3. レコード本体（JSONL）の SHA-256 を recordDigest と照合し、ジャーナルに追記。
        // 4. 読み直して未確定行が無く、lastSequence と commitDigest が一致することを確認して記録する。
      } else if (
        route === '/transactions:commit' ||
        route === '/transactions:commit-v2'
      ) {
        assert(handle);
        assert.equal(body.writerGeneration, writerGeneration);
        assert.equal(body.expectedJournalRevision, transactions.length);
        assert.equal(body.expectedCommittedSequence, current.committed);
        for (const resource of body.resources as Array<
          ManagedSessionDurableRef & { bytesBase64?: string }
        >) {
          if (resource.bytesBase64 !== undefined) {
            const local = await resources.publish(
              resource.kind,
              Buffer.from(resource.bytesBase64, 'base64'),
            );
            assert.equal(local.digest, resource.digest);
            assert.equal(local.byteLength, resource.byteLength);
            refs.set(resource.resourceId, local);
          } else {
            assert(refs.has(resource.resourceId));
          }
        }
        const bytes = Buffer.from(String(body.recordBytesBase64), 'base64');
        assert.equal(
          createHash('sha256').update(bytes).digest('hex'),
          body.recordDigest,
        );
        await handle.appendTransaction(
          bytes
            .toString()
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line) as unknown),
        );
        const committed = await scan();
        assert.equal(committed.uncommitted, 0);
        assert.equal(committed.committed, body.lastSequence);
        assert.equal(committed.lastMarkerDigest, body.commitDigest);
        transactions.push({
          ...body,
          journalRevision: transactions.length + 1,
          byteLength: bytes.length,
          recordEncoding: 'identity',
        });
        // 【補足】ストレージ版数 4 対応時: 実行診断リソースが来たら版数 4、モデル使用量 v2 系の
        // リソースが来たら少なくとも 3 に上げる（restore 応答に反映される）。
        if (options.supportedStorageVersion === 4) {
          const kinds = (body.resources as ManagedSessionDurableRef[]).map(
            (resource) => resource.kind,
          );
          if (kinds.includes('managed-execution-diagnostics'))
            storageVersion = 4;
          else if (
            kinds.some((kind) =>
              [
                'managed-hosted-model-usage-v2',
                'managed-hook-model-usage-v2',
                'managed-session-model-stats',
              ].includes(kind),
            )
          )
            storageVersion = Math.max(storageVersion, 3);
        }
        json({
          ...body,
          journalRevision: transactions.length,
          committedSequence: committed.committed,
        });
        // 【補足】afterRevision 以降のトランザクションを最大 100 件ずつページングして返す。
      } else if (route === '/transactions') {
        const after = Number(url.searchParams.get('afterRevision'));
        const page = transactions.slice(after, after + 100);
        json({
          transactions: page,
          nextRevision: after + page.length,
          hasMore: after + page.length < transactions.length,
        });
      } else if (route.startsWith('/resources/')) {
        const ref = refs.get(route.slice('/resources/'.length));
        assert(ref);
        res.setHeader('X-Qwen-Resource-Kind', ref.kind);
        res.setHeader('X-Qwen-Resource-Schema-Version', ref.schemaVersion);
        res.setHeader('X-Qwen-Resource-Digest', ref.digest);
        res.end(await resources.read(ref));
        // 【補足】ライターを封印: ジャーナルハンドルを閉じて切り離し、次の acquire を受け付けられるようにする。
      } else if (route === '/writers:seal') {
        assert(handle);
        await handle.abort();
        handle = undefined;
        seals++;
        json({ writerGeneration, state: 'SEALED' });
      } else {
        throw new Error(`Unexpected Store route: ${route}`);
      }
    })().catch((error: unknown) => {
      // Name the request, so that a failure shows which call went wrong.
      // （どの呼び出しが失敗したか分かるよう、リクエストを名前付きで記録する。）
      failures.push(`${req.method} ${req.url}: ${String(error)}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'fixture_error', message: String(error) },
        }),
      );
    });
    // 【補足】処理中リクエストを追跡し、完了したら集合から外す（void は Promise を意図的に待たない印）。
    pending.add(request);
    void request.then(() => pending.delete(request));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  // 【補足】返り値: baseUrl（daemon に渡すストア URL）、scan/readResource（永続化内容の検証用）、
  // failures、seals（getter で常に最新値）、close()（サーバー停止 → 処理中リクエスト完了待ち →
  // ジャーナルを閉じる → 一時ディレクトリ削除）。
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    sessionKey,
    scan,
    readResource: (ref: ManagedSessionDurableRef) => {
      const local = refs.get(ref.resourceId);
      assert(local);
      return resources.read(local);
    },
    failures,
    get seals() {
      return seals;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all(pending);
      await handle?.abort();
      handle = undefined;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
