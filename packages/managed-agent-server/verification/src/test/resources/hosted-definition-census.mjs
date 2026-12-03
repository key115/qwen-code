/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { Buffer } from 'node:buffer';

// 【補足】このファイルの役割: Java 側 ManagedSessionStoreIntegrationTest
// （acceptsClientBuiltCensusAfterTheDefinitionIsCommitted）から node で実行される生成スクリプト。
// TypeScript 実装（packages/core の managed-runtime）が作る「セッションストアへのコミット要求」を本物の
// コードで生成し、Java 側のサーバーがそれを受理するかを言語をまたいで検証するために使う。
// 使い方: node hosted-definition-census.mjs <入力 JSON> <出力 JSON>（cwd はリポジトリルート）
//   入力: [{ sessionKey, nested（agentDefinition に足す instructionsRef 等）, published（公開済みリソース） }]
//   出力: 各要素に create（セッション作成トランザクション）と later（後続の model.attempt トランザクション）を追加
// 前提: packages/core をビルド済みであること（dist/ の JS を動的 import するため）。

// 【補足】ビルド済み core のモジュールを動的 import（await import()）で読み込む。テストリソースは
// リポジトリ外の一時ディレクトリにコピーされて実行されるため、相対 import ではなく cwd からの絶対パスを
// file:// URL に変換して指定している。
const { createHttpManagedSessionStores, describeTransaction } = await import(
  pathToFileURL(
    `${process.cwd()}/packages/core/dist/src/managed-runtime/http-managed-session-store.js`,
  ).href
);
const { managedSessionEventsDigest } = await import(
  pathToFileURL(
    `${process.cwd()}/packages/core/dist/src/managed-runtime/managed-session-records.js`,
  ).href
);
const { LocalManagedSessionAuthority } = await import(
  pathToFileURL(
    `${process.cwd()}/packages/core/dist/src/managed-runtime/managed-session-authority.js`,
  ).href
);
const { LocalJsonlManagedSessionJournalStore } = await import(
  pathToFileURL(
    `${process.cwd()}/packages/core/dist/src/managed-runtime/local-jsonl-managed-session-journal-store.js`,
  ).href
);
const { SessionWriterLease } = await import(
  pathToFileURL(
    `${process.cwd()}/packages/core/dist/src/services/session-writer-lease.js`,
  ).href
);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fixtures = JSON.parse(await readFile(process.argv[2], 'utf8'));
// 【補足】フィクスチャ（セッション）ごとに次を行う:
//   1. HTTP ストアのリソースストアを用意（baseUrl は接続しないダミー。読み取りは bind() で
//      メモリ上の bytes から返すよう差し替え、publish も実通信せずに参照を得る）
//   2. エージェント定義（managed-definition）とルートスナップショット（managed-root）を公開
//   3. 一時ディレクトリでローカル JSONL ジャーナルを使って LocalManagedSessionAuthority.open() で
//      セッションを作成し、書き出された記録から create トランザクションを describeTransaction() で組み立てる
//   4. モデル呼び出しの回復情報（hosted-model-request）を公開し、model.attempt イベントと commit 記録から
//      later トランザクションを組み立てる
for (const fixture of fixtures) {
  const { sessionKey, nested, published } = fixture;
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:1',
    sessionKey,
    writerId: 'writer-a',
  });
  const resources = stores.resourceStore;
  const bytes = new Map(
    published.map((entry) => [
      entry.resourceId,
      Buffer.from(entry.bytesBase64, 'base64'),
    ]),
  );
  resources.bind({ readResource: async (ref) => bytes.get(ref.resourceId) });
  const publish = async (kind, value) => {
    const content = Buffer.from(JSON.stringify(value));
    const ref = await resources.publish(kind, content);
    bytes.set(ref.resourceId, content);
    return ref;
  };
  const definitionRef = await publish('managed-definition', {
    engine: 'managed',
    ...(Object.keys(nested).length
      ? {
          agentDefinition: {
            agentId: `agent_${'a'.repeat(32)}`,
            revision: '1',
            digest: 'b'.repeat(64),
            ...nested,
          },
        }
      : {}),
  });
  const rootSnapshotRef = await publish('managed-root', { cwd: '/workspace' });
  // 【補足】セッション作成は書き込みリース（SessionWriterLease）を取ってから行う。終了後は finally で
  // リースを解放し一時ディレクトリを削除する。refs: _refs は「refs を取り除いた残り」を得るための分割代入。
  const directory = await mkdtemp(path.join(tmpdir(), 'definition-census-'));
  const transcriptPath = path.join(directory, 'session.jsonl');
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: directory,
    sessionId: sessionKey.sessionId,
    transcriptPath,
  });
  try {
    await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    const content = await readFile(transcriptPath);
    const records = content
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const { refs: _refs, ...transaction } = describeTransaction(
      records,
      content,
      0,
      sessionKey,
    );
    fixture.create = {
      ...transaction,
      recordCount: records.length,
      recordBytesBase64: content.toString('base64'),
      recordDigest: hash(content),
    };
  } finally {
    await lease.release();
    await rm(directory, { recursive: true, force: true });
  }
  fixture.create.resources = await resources.commitResources([
    definitionRef,
    rootSnapshotRef,
  ]);
  resources.releaseCommitted(fixture.create.resources);
  // 【補足】ここから後続トランザクション（later）。モデル要求の準備済み内容と、そのダイジェストを含む
  // 回復用リソースを公開し、それを参照する model.attempt イベントを 1 件だけ持つトランザクションを作る。
  const prepared = {
    request: { model: 'fixture', contents: [], config: {} },
    history: [],
    completedToolCallIds: [],
    routeSelector: 'openai:fixture',
    providerPin: 'a'.repeat(64),
    promptTokensForClamp: 0,
  };
  const recoveryRef = await publish('hosted-model-request', {
    v: 1,
    sessionKey,
    promptId: 'prompt',
    definitionRef,
    rootSnapshotRef,
    sourceActivation: { activationId: 'activation', epoch: 1 },
    sourceBootId: 'boot',
    sourceEventEpoch: 'epoch',
    messageId: 'model-message',
    round: 0,
    throughSequence: 1,
    pendingToolResults: false,
    workspaceContext: null,
    prepared,
    requestDigest: hash(Buffer.from(JSON.stringify(prepared))),
  });
  const event = {
    v: 1,
    sequence: 1,
    eventId: 'model-event',
    sessionKey,
    kind: 'model.attempt',
    occurredAt: 1,
    subject: {
      type: 'activation',
      scopeId: 'activation',
      activationId: 'activation',
      epoch: 1,
    },
    payload: {
      attemptId: 'prompt:main:0',
      state: 'started',
      routeRef: rootSnapshotRef,
      inputCheckpointRef: null,
      usageRef: null,
      recoveryRef,
    },
  };
  const records = [
    {
      subtype: 'managed_session_event_v1',
      sessionId: sessionKey.sessionId,
      managedSession: event,
    },
    {
      subtype: 'managed_session_commit_v1',
      sessionId: sessionKey.sessionId,
      managedSession: {
        transactionId: 'later',
        commandId: 'later',
        operation: 'model.attempt',
        contentDigest: 'a'.repeat(64),
        firstSequence: 1,
        lastSequence: 1,
        eventCount: 1,
        eventsDigest: managedSessionEventsDigest([event]),
        previousCommitDigest: null,
      },
    },
  ];
  const recordBytes = Buffer.from(
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
  );
  const { refs: _refs, ...transaction } = describeTransaction(
    records,
    recordBytes,
    0,
    sessionKey,
  );
  fixture.later = {
    ...transaction,
    recordCount: records.length,
    recordBytesBase64: recordBytes.toString('base64'),
    recordDigest: hash(recordBytes),
    resources: await resources.commitResources([recoveryRef]),
  };
}
await writeFile(process.argv[3], JSON.stringify(fixtures));
