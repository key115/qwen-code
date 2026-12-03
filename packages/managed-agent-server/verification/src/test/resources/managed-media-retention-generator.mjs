import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// 【補足】このファイルの役割: Java の SessionResourceCollectionCollectorTest から node で実行される生成スクリプト。
// 本物の TypeScript 実装（packages/core と packages/cli のビルド済み dist）でホスト型ツールターンを 1 回動かし、
// 「画像（PNG）を返すツール結果」がセッションジャーナルとチェックポイントにどう保存されるかを再現する。
// 生成したトランザクション・ツール結果（outcome）・履歴メッセージを JSON に書き出し、Java 側の
// リソース回収（collection）処理が、まだ参照されているメディアを誤って削除しないかの検証に使う。
// 使い方: node managed-media-retention-generator.mjs <tenantId> <sessionId> <出力 JSON>（cwd はリポジトリルート）

// 【補足】packages/<packageName>/dist/src/<name>.js を動的 import するヘルパー（事前ビルドが必要）。
const load = (packageName, name) =>
  import(
    pathToFileURL(
      `${process.cwd()}/packages/${packageName}/dist/src/${name}.js`,
    )
  );
const { LocalManagedSessionAuthority } = await load(
  'core',
  'managed-runtime/managed-session-authority',
);
const { scanManagedSessionJournal } = await load(
  'core',
  'managed-runtime/managed-session-storage',
);
const { describeTransaction, collectNestedResourceRefs } = await load(
  'core',
  'managed-runtime/http-managed-session-store',
);
const { createManagedHarnessHandle } = await load(
  'core',
  'managed-runtime/managed-harness-factory',
);
const { ManagedSessionRecordSink } = await load(
  'core',
  'managed-runtime/managed-session-record-sink',
);
const { HostedWorkspaceToolTurn } = await load(
  'cli',
  'serve/hosted-workspace-tool-turn',
);
const { HostedWorkspaceBroker } = await load(
  'cli',
  'serve/hosted-workspace-broker',
);
const sessionKey = {
  tenantId: process.argv[2],
  workspaceId: 'workspace-1',
  sessionId: process.argv[3],
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
// 【補足】メモリ上のリソースストア。publish で内容を保存して参照（ID・サイズ・SHA-256）を返し、
// read では参照と内容の整合性を確認してから返す。ツール結果（managed-tool-outcome）の ID だけは
// 固定値 media-outcome にして、Java 側テストから特定しやすくしている。
const bodies = new Map();
const resources = {
  async publish(kind, bytes) {
    const resourceId =
      kind === 'managed-tool-outcome'
        ? 'media-outcome'
        : `${kind}-${hash(bytes)}`;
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
      throw new Error('Native media fixture resource differs');
    return bytes;
  },
};
// 【補足】メモリ上のジャーナル（追記型の記録）。appendTransaction() は追記される記録から、
// Java 側のコミット API（commit-v2）に送る形式のトランザクションを組み立てて transactions に貯める。
// その際、記録が参照するリソースを入れ子の参照まで辿って（pending をスタックとして使う探索）
// resources に同梱する（closure＝参照の閉包）。
let journalBytes = Buffer.alloc(0);
const transactions = [];
const journal = {
  sessionKey,
  async read() {
    return scanManagedSessionJournal(journalBytes, sessionKey);
  },
  async appendTransaction(records) {
    const before = await this.read();
    const bytes = Buffer.from(
      records.map((row) => JSON.stringify(row) + '\n').join(''),
    );
    const { refs, ...descriptor } = describeTransaction(
      records,
      bytes,
      before.activation?.epoch ?? 0,
      sessionKey,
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
      workspaceId: sessionKey.workspaceId,
      writerId: 'media-writer',
      writerGeneration: 1,
      expectedJournalRevision: transactions.length,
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
// 【補足】セッションを作成し、アクティベーション（この Worker が書き込み権を持つ期間）を設定して、
// 記録の書き込み口（sink）とハーネスを用意する。now を固定値にして出力を決定的にしている。
const authority = await LocalManagedSessionAuthority.open({
  journal,
  sessionKey,
  cwd: '/workspace',
  version: 'hosted-harness/1',
  resources,
  now: () => 1792430100000,
  create: {
    definitionRef: await resources.publish(
      'managed-definition',
      Buffer.from('{}'),
    ),
    rootSnapshotRef: await resources.publish('managed-root', Buffer.from('{}')),
    createdBy: 'native-media-retention',
  },
});
const activation = await authority.installActivation({
  activationId: 'media-activation',
  workerId: 'media-worker',
  leaseDurationMs: 60_000,
});
const sink = new ManagedSessionRecordSink(authority, resources, () => ({
  class: 'harness',
  activation,
}));
const session = { authority, resources, activation, sink };
const harness = createManagedHarnessHandle(session);
await harness.ensureCheckpoint();

// Substitute only the external Runtime boundary; the ordinary Hosted turn
// owns conversion, history, outcome publication and checkpoint references.
// 差し替えるのは外部 Runtime との境界だけ。変換、履歴、結果の公開、チェックポイント参照は通常のホスト型
// ターンが担当する。
// 【補足】HostedWorkspaceBroker のプロトタイプ（Java でいうクラスのメソッド定義）を Object.assign で
// 上書きし、Worker と通信せず固定の画像結果（PNG の inlineData）を返すスタブにしている。
Object.assign(HostedWorkspaceBroker.prototype, {
  async warm() {},
  async acquire() {
    this.capability = 'native-media-capability/1';
  },
  async fileHistory() {
    return null;
  },
  async prepare() {
    return 'media-execution';
  },
  async execute() {
    return {
      executionStatus: 'success',
      responseParts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }],
    };
  },
});
// 【補足】ホスト型ツールターンを作り、read_file 呼び出し 1 件を実行する。第 5 引数のコールバックは
// メッセージ記録を sink に書き込み、その uuid を返す。
const turn = new HostedWorkspaceToolTurn(
  { baseUrl: 'http://127.0.0.1:1', token: 'native-media-runtime' },
  session,
  harness,
  'media-turn',
  async (type, parts, model) => {
    const uuid = `${type}-media-message`;
    const record = {
      uuid,
      parentUuid: null,
      sessionId: sessionKey.sessionId,
      timestamp: '2026-10-20T00:00:00Z',
      model,
      type,
      cwd: '/workspace',
      version: 'hosted-harness/1',
      daemonPromptId: 'media-turn',
      message: { role: type === 'assistant' ? 'model' : 'user', parts },
    };
    await sink.write(record);
    return uuid;
  },
  () => true,
  undefined,
  { resources, assertWritable: async () => undefined },
  undefined,
  { profile: 'hosted-workspace-shell/1' },
);
const call = {
  callId: 'media-function',
  name: 'read_file',
  args: { file_path: 'image.png' },
  isClientInitiated: false,
  prompt_id: 'media-turn',
};
await turn.execute(
  [call],
  [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
  'native-media-fixture',
  new AbortController().signal,
);
// 【補足】実行後、チェックポイントからツール結果の参照（outcomeRef）を、コミット済みトランザクションから
// tool_result の履歴メッセージを取り出し、どちらかが無ければ失敗させる。最後に出力ファイルへ書き出す。
const binding = authority.latestCheckpoint;
if (!binding) throw new Error('Hosted media did not commit its checkpoint');
const checkpoint = JSON.parse(await resources.read(binding.stateRef));
const outcomeRef = checkpoint.tools?.items[0]?.outcomeRef;
if (!outcomeRef) throw new Error('Hosted media outcome is not checkpointed');
const outcome = await resources.read(outcomeRef);
const history = transactions
  .flatMap((transaction) => transaction.resources)
  .find(
    (ref) =>
      ref.kind === 'managed-message' &&
      JSON.parse(Buffer.from(ref.bytesBase64, 'base64')).type === 'tool_result',
  );
if (!history) throw new Error('Hosted media history was not committed');
const { bytesBase64: historyBytesBase64, ...historyRef } = history;
await writeFile(
  process.argv[4],
  JSON.stringify({
    sessionKey,
    transactions,
    outcomeRef,
    outcomeBytesBase64: outcome.toString('base64'),
    historyRef,
    historyBytesBase64,
  }),
);
