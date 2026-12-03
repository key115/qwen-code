import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 【補足】このファイルの役割: Java の SessionRecoveryInitialStateTest（prepareGenesis()）から node で実行され、
// Core（TypeScript 実装）が実際に作るのと同じ「初期ジャーナルのコミット一式」を生成して stdout に JSON で出す。
// 使い方: node recovery-initial-journal.mjs <sessionId>（cwd はリポジトリルート、packages/core はビルド済み前提）
// 手順:
//   1. 一時ディレクトリにローカル JSONL ジャーナルとリソースストアを作る
//   2. ジャーナルを observed でラップし、追記されるトランザクションを commits に写し取る
//      （Java 側のコミット API に送れる形式: 記録バイト列・ダイジェスト・参照リソース同梱）
//   3. セッション作成 → アクティベーション設定 → セッション名変更（renameSession）の 3 段階をコミット
//   4. ジャーナルをいったん閉じて開き直し（cold open）、コミット済みシーケンスが 2、メタデータの
//      リビジョンが 1、復元の基準（restoreBasis）が initial であることを assert で自己検証
//   5. { coldOpened: true, commits } を出力（Java 側はこれを使って回復処理の初期状態を検証する）

// 【補足】ビルド済み core の managed-runtime ディレクトリを基準 URL にして、各モジュールを動的 import する。
const core = pathToFileURL(
  path.join(process.cwd(), 'packages/core/dist/src/managed-runtime/'),
);
const { LocalManagedSessionAuthority } = await import(
  new URL('managed-session-authority.js', core)
);
const { LocalJsonlManagedSessionJournalStore } = await import(
  new URL('local-jsonl-managed-session-journal-store.js', core)
);
const { LocalManagedSessionResourceStore } = await import(
  new URL('managed-session-resources.js', core)
);
const { describeTransaction } = await import(
  new URL('http-managed-session-store.js', core)
);
const sessionKey = {
  tenantId: 'initial-tenant',
  workspaceId: 'initial-workspace',
  sessionId: process.argv[2],
};
const directory = await mkdtemp(path.join(tmpdir(), 'qwen-recovery-initial-'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
let journal;
try {
  const options = {
    runtimeBaseDir: directory,
    sessionId: sessionKey.sessionId,
    transcriptPath: path.join(directory, 'session.jsonl'),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: directory,
    sessionKey,
  });
  journal = await new LocalJsonlManagedSessionJournalStore(options).open({
    sessionKey,
  });
  // 【補足】observed は本物のジャーナルへの委譲ラッパー。appendTransaction() では本物に追記する前に
  // describeTransaction() で記述子を作り、参照リソースの中身を base64 で同梱して commits に保存する。
  // activationEpoch は直前のトランザクションの値を引き継ぐ（記述子の計算に必要）。
  const commits = [];
  let activationEpoch = 0;
  const observed = {
    sessionKey,
    read: () => journal.read(),
    async appendTransaction(records) {
      const bytes = Buffer.from(
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
      const descriptor = describeTransaction(
        records,
        bytes,
        activationEpoch,
        sessionKey,
      );
      const published = await Promise.all(
        descriptor.refs.map(async (ref) => ({
          ...ref,
          bytesBase64: (await resources.read(ref)).toString('base64'),
        })),
      );
      await journal.appendTransaction(records);
      commits.push({
        ...descriptor,
        recordBytesBase64: bytes.toString('base64'),
        recordDigest: sha256(bytes),
        resources: published,
      });
      activationEpoch = descriptor.activationEpoch;
    },
    seal: (proof) => journal.seal(proof),
    abort: () => journal.abort(),
  };
  const definitionRef = await resources.publish(
    'managed-definition',
    Buffer.from(
      JSON.stringify({ engine: 'managed', sessionId: sessionKey.sessionId }),
    ),
  );
  const rootSnapshotRef = await resources.publish(
    'managed-root',
    Buffer.from(JSON.stringify({ cwd: '/workspace' })),
  );
  const authority = await LocalManagedSessionAuthority.open({
    journal: observed,
    resources,
    sessionKey,
    cwd: '/workspace',
    version: 'hosted-harness/1',
    create: { definitionRef, rootSnapshotRef, createdBy: 'hosted-harness' },
  });
  await authority.installActivation({
    activationId: 'activation',
    workerId: 'writer',
    leaseDurationMs: 60_000,
  });
  await authority.commitDomainRecord(
    {
      operation: 'renameSession',
      commandId: 'rename',
      sessionKey,
      contentDigest: sha256('Renamed'),
    },
    {
      domain: 'session_metadata',
      content: {
        title: 'Renamed',
        titleSource: 'manual',
        managedRenameRevision: '1',
      },
    },
    { class: 'trusted_entry' },
  );
  // 【補足】ここからプロセス再起動を模擬する: 書き込み中のジャーナルを破棄し、同じファイルを開き直して
  // 新しい Authority で読み込む（create を渡さない＝既存セッションの復元）。
  await journal.abort();
  journal = await new LocalJsonlManagedSessionJournalStore(options).open({
    sessionKey,
  });
  const reopened = await LocalManagedSessionAuthority.open({
    journal,
    resources: LocalManagedSessionResourceStore.create({
      runtimeBaseDir: directory,
      sessionKey,
    }),
    sessionKey,
    cwd: '/workspace',
    version: 'hosted-harness/1',
  });
  assert.equal(reopened.committedSequence, 2);
  assert.equal(reopened.domainRecord('session_metadata').revision, 1);
  assert.equal((await reopened.restoreBundle()).restoreBasis, 'initial');
  process.stdout.write(JSON.stringify({ coldOpened: true, commits }));
} finally {
  await journal?.abort();
  await rm(directory, { recursive: true, force: true });
}
