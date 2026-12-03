/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// Java の CsiNativeFinalOutputProofTest（verification/src/test/java/.../runtimebroker/）が使うフィクスチャ
// csi-native-final-output-fixture.json を作るための生成スクリプト（結果は標準出力に JSON で出す）。
// 1. 既存フィクスチャ csi-native-read-continuation-fixture.json の先頭 18 トランザクションを読み込み、
//    メモリ上のジャーナル・リソースストアとして再現する（SQL や HTTP は使わない）。
// 2. packages/core/dist の本番実装（LocalManagedSessionAuthority など）でそのジャーナルを開き、
//    「モデルの最終出力を確定する」1 ターン分の処理（試行開始 → delta → 完了 → 結果消費）を実行する。
// 3. その間に追記されたトランザクションを記録して出力する。
// 時計は固定値（instant）にして、実行するたびに同じバイト列が得られるようにしている。
// 【補足】実行はリポジトリのルートで `node <このファイル>` を想定（パスが process.cwd() 基準のため）。
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

// 【補足】packages/core/dist/src 配下のビルド済みモジュールを動的 import するヘルパー。
const load = (name) =>
  import(pathToFileURL(`${process.cwd()}/packages/core/dist/src/${name}.js`));
const { LocalManagedSessionAuthority } = await load(
  'managed-runtime/managed-session-authority',
);
const { ManagedHookActivationController } = await load(
  'managed-runtime/managed-hook-activation',
);
const { ManagedSessionRecordSink } = await load(
  'managed-runtime/managed-session-record-sink',
);
const { scanManagedSessionJournal } = await load(
  'managed-runtime/managed-session-storage',
);
const { describeTransaction, collectNestedResourceRefs } = await load(
  'managed-runtime/http-managed-session-store',
);
const { createManagedHarnessHandle } = await load(
  'managed-runtime/managed-harness-factory',
);
const { TurnBudget } = await load('core/turn-budget');
// 【補足】シード（起点データ）: 既存の Read 継続フィクスチャ。セッション作成 + 先頭 18 件を
// 連結してジャーナルのバイト列（JSONL）にし、同梱されたリソース本体を bodies に登録する。
const seed = JSON.parse(
  await readFile(
    'packages/managed-agent-server/verification/src/test/resources/csi-native-read-continuation-fixture.json',
    'utf8',
  ),
);
const seedTransactions = seed.transactions.slice(0, 18);
let journalBytes = Buffer.concat(
  [seed.sessionCreate, ...seedTransactions].map((tx) =>
    Buffer.from(tx.recordBytesBase64, 'base64'),
  ),
);
const bodies = new Map();
for (const tx of [seed.sessionCreate, ...seedTransactions]) {
  for (const ref of tx.resources) {
    if (ref.bytesBase64)
      bodies.set(ref.resourceId, Buffer.from(ref.bytesBase64, 'base64'));
  }
}
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
// 【補足】メモリ上のリソースストア。publish は新しい ID で本体を保存して参照（ref）を返し、
// read はバイト長と SHA-256 ダイジェストを照合してから本体を返す（改ざん・取り違え検知）。
const resources = {
  async publish(kind, bytes) {
    const resourceId = randomUUID();
    bodies.set(resourceId, bytes);
    return {
      resourceId,
      kind,
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: hash(bytes),
    };
  },
  async read(ref) {
    const bytes = bodies.get(ref.resourceId);
    if (!bytes || bytes.length !== ref.byteLength || hash(bytes) !== ref.digest)
      throw new Error('Fixture resource differs');
    return bytes;
  },
};
// 【補足】メモリ上のジャーナル。本番の HTTP ジャーナルストアと同じインターフェース（read / appendTransaction /
// seal / abort）を最小限で実装する。
// appendTransaction では:
// 1. レコード列を JSONL にして describeTransaction()（本番の HTTP ストアと同じ関数）でメタデータを作る
// 2. 参照リソースを入れ子も含めて辿り（pending をスタックにした深さ優先探索）、本体を base64 で同梱する
// 3. 本番のコミット要求と同じ形のオブジェクトを transactions に残し、ジャーナルのバイト列に追記する
// expectedJournalRevision が 19 から始まるのは、シードの 18 件の次のリビジョンだから。
const transactions = [];
const journal = {
  sessionKey: seed.sessionKey,
  async read() {
    return scanManagedSessionJournal(journalBytes, seed.sessionKey);
  },
  async appendTransaction(records) {
    const before = await this.read();
    const bytes = Buffer.from(
      records.map((row) => JSON.stringify(row) + '\n').join(''),
    );
    const { refs, ...descriptor } = describeTransaction(
      records,
      bytes,
      1,
      seed.sessionKey,
    );
    const closure = new Map();
    const pending = [...refs];
    while (pending.length) {
      const ref = pending.pop();
      if (closure.has(ref.resourceId)) continue;
      const body = await resources.read(ref);
      closure.set(ref.resourceId, {
        ...ref,
        bytesBase64: body.toString('base64'),
      });
      pending.push(...collectNestedResourceRefs(ref, body));
    }
    transactions.push({
      workspaceId: seed.sessionKey.workspaceId,
      writerId: seed.writerId,
      writerGeneration: 1,
      expectedJournalRevision: 19 + transactions.length,
      expectedCommittedSequence: before.committed,
      ...descriptor,
      recordCount: records.length,
      recordBytesBase64: bytes.toString('base64'),
      recordDigest: hash(bytes),
      resources: [...closure.values()],
    });
    journalBytes = Buffer.concat([journalBytes, bytes]);
  },
  async seal() {},
  async abort() {},
};
// 【補足】固定時刻。Date.now 自体も差し替え、本番コード内部の時刻取得も含めて決定的にする。
// finally で必ず元に戻す。
const instant = 1791518307000;
const realNow = Date.now;
Date.now = () => instant;
try {
  const authority = await LocalManagedSessionAuthority.open({
    journal,
    sessionKey: seed.sessionKey,
    cwd: seed.cwd,
    version: 'hosted-harness/1',
    resources,
    now: () => instant,
  });
  // 【補足】シードに含まれる現在のアクティベーションを使い、セッション（authority + resources + sink）を組み立てる。
  // sink は会話記録の読み書き窓口で、書き込みは harness クラスの操作として扱われる。
  const { activationId, epoch } = authority.currentActivation;
  const activation = { activationId, epoch };
  const session = { authority, resources, activation };
  session.sink = new ManagedSessionRecordSink(authority, resources, () => ({
    class: 'harness',
    activation,
  }));
  const projected = await session.sink.project();
  const input = authority
    .eventsInSequenceRange(1, authority.committedSequence)
    .find((event) => event.kind === 'input.accepted');
  const promptId = input.payload.inputId;
  const messageId = randomUUID();
  const text = 'Original complete output';
  // 【補足】確定させるアシスタント応答。約 34000 文字の思考（thought）、本文テキスト、画像（inlineData）を含め、
  // 大きな・多様なパーツが最終出力として正しく扱われるかを確認できるようにしている。
  const record = {
    ...authority.recordEnvelope,
    uuid: messageId,
    parentUuid: projected.at(-1).uuid,
    sessionId: seed.sessionKey.sessionId,
    timestamp: new Date(instant).toISOString(),
    type: 'assistant',
    daemonPromptId: promptId,
    model: 'owned-model',
    message: {
      role: 'model',
      parts: [
        {
          text: '思考'.repeat(17000),
          thought: true,
          thoughtSignature: 'original-signature',
        },
        { text },
        { inlineData: { mimeType: 'image/png', data: 'AQID' } },
      ],
    },
  };
  // 【補足】1 ターン分の流れ:
  // 1. ターン予算（TurnBudget）を結び付け、メインのモデル試行を開始（beginMainAttempt は完了関数を返す）
  // 2. 本文テキストの message.delta イベントを追記
  // 3. complete() で出力を確定。2 回呼ぶのは、同じ確定を繰り返しても重複コミットされない（冪等）ことを確かめるため【推測】
  // 4. ハーネスで実行結果の消費と継続状態の確定を行う
  await new ManagedHookActivationController(session).runTurn(
    promptId,
    async (scope) => {
      await scope.bindBudget(new TurnBudget());
      const complete = await scope.beginMainAttempt(record.model);
      await authority.appendExecutionEvent(
        {
          operation: 'assistantDelta',
          commandId: `assistant-delta:${promptId}:${messageId}:1`,
          sessionKey: seed.sessionKey,
          contentDigest: hash(Buffer.from(text)),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `assistant-delta:${promptId}:${messageId}:1`,
          sessionKey: seed.sessionKey,
          kind: 'message.delta',
          occurredAt: instant,
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            activationId: activation.activationId,
            epoch: activation.epoch,
          },
          payload: { messageId, turnId: promptId, role: 'assistant', text },
        }),
        { class: 'harness', activation },
      );
      const usage = [
        {
          promptTokenCount: 7,
          candidatesTokenCount: 30,
          thoughtsTokenCount: 4,
          totalTokenCount: 37,
          cachedContentTokenCount: 0,
        },
      ];
      await complete(true, usage, record);
      await complete(true, usage, record);
      const harness = createManagedHarnessHandle(session);
      await harness.consumeRuntimeResults();
      await harness.settleConsumedRuntimeContinuation();
    },
  );
  process.stdout.write(
    JSON.stringify(
      {
        provenance:
          'Actual built TypeScript authority/model completion and descriptors; original Read fixture prefix, memory journal/resources and fixed clock. No SQL, process takeover or C8 acceptance.',
        seedPrefixTransactions: 18,
        transactions,
      },
      null,
      2,
    ) + '\n',
  );
} finally {
  Date.now = realNow;
}
