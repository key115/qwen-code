/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 拡張レコード（mcp_configuration = MCP サーバー接続設定、
// mcp_operation = 接続上で行う個々の操作）を LocalManagedSessionAuthority.commitExtensionRecord()
// でコミットし、ジャーナルを閉じて再オープンしても状態が正しく復元されることを検証する統合テスト。
// 主な検証内容:
//   - MCP レコードはタスクを作らない（receipt.taskId が null、taskViews() が空）
//   - 同じサーバー定義リビジョンに別のダイジェストを指す設定は拒否される
//   - 操作は「有効（active）かつ settled のコミット済み設定」に完全一致で結び付く必要がある
//   - 結果不明（outcome_unknown）の操作は再オープン後もそのまま残り、遅れて届いた結果で settled にできる
//   - 解放（releasing → drained → released）中・後は新規操作を受け付けない
// 被テスト本体: ./managed-session-authority.ts（assertExtensionRevision() 内の MCP 分岐）、
// レコード定義と遷移規則: ./managed-mcp-record.ts、投影: ./managed-extension-projection.ts。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  parseMcpConfiguration,
  parseMcpOperation,
  type McpConfiguration,
  type McpOperation,
} from './managed-mcp-record.js';

// 【補足】テストで作った一時ディレクトリ。afterEach でまとめて削除する。
const directories: string[] = [];
const sessionKey = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: '550e8400-e29b-41d4-a716-446655440001',
};
// 【補足】actor はコミットを行う主体。trusted_entry（信頼された入口）として操作許可ゲートを通す。
// `as const` はリテラル型（'trusted_entry'）のまま固定するための TypeScript 構文（Java の final より強く、
// 型そのものを値に狭める）。runtime はランタイム結合（どの実行環境で動いたか）のダミー値。
const actor = { class: 'trusted_entry' } as const;
const runtime = { runtimeBindingId: 'runtime-1', generation: '1' };
// 【補足】サーバー定義のピン（ID・リビジョン・内容ダイジェスト）。同じ ID とリビジョンに
// 別のダイジェストを付けた設定は isDefinitionPinConsistent() で矛盾とみなされる。
const definition = {
  definitionId: 'server-1',
  definitionRevision: 1,
  definitionDigest: 'b'.repeat(64),
};
// 【補足】チェーン先頭（開始リビジョン）の run。admitted（受理済み）かつ execution が intent
// （まだディスパッチしていない意図のみ）で、ランタイムや配信の情報はまだ無い。
const initialRun = {
  state: 'admitted',
  reason: null,
  definition,
  executionCallId: null,
  effectId: 'configure-1',
  dispatchId: null,
  deliveryId: null,
  execution: 'intent',
  runtime: null,
  delivery: null,
} as const;

// 【補足】commitMcpRecord 操作のコマンド。commandId ごとに冪等（同じ ID の再送はリプレイ扱い）。
function command(commandId: string) {
  return {
    operation: 'commitMcpRecord',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

// 【補足】1 本のテストで、設定と操作のチェーンを 3 回のオープン（作成 → 再オープン → 最終確認）に
// またがって検証する。リース（SessionWriterLease）を解放してから開き直すことで、プロセス再起動後の
// 復旧（ジャーナルのリプレイと参照リソースの閉包検査）を模擬している。
it('reopens MCP chains and resource closure without tasks, preserves unknown operations and original bindings', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-mcp-authority-'));
  directories.push(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(
    root,
    'chats',
    `${sessionKey.sessionId}.jsonl`,
  );
  await mkdir(runtimeBaseDir, { recursive: true });
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  // 【補足】書き込みリースを取得して authority を開くヘルパー。create が true なら定義と
  // ルートスナップショットの参照を公開して新規セッションを作成し、false なら既存ジャーナルを
  // 再オープンする。`...(cond ? {...} : {})` はスプレッド構文で条件付きにプロパティを足す書き方。
  const open = async (create: boolean) => {
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources,
      ...(create
        ? {
            create: {
              definitionRef: await resources.publish(
                'definition',
                Buffer.from('{}'),
              ),
              rootSnapshotRef: await resources.publish(
                'root',
                Buffer.from('{}'),
              ),
              createdBy: 'daemon',
            },
          }
        : {}),
    });
    return { lease, authority };
  };
  const first = await open(true);
  let configuration: McpConfiguration = parseMcpConfiguration({
    configurationId: 'configure-1',
    runtimeSessionId: 'mcp:session-1',
    serverId: 'server-1',
    serverRevision: 1,
    configRevision: 1,
    catalogRevision: null,
    connectionGeneration: null,
    catalogRef: null,
    releaseState: 'active',
    run: initialRun,
  });
  let operation: McpOperation;
  try {
    // 【補足】手順 1: 設定チェーンを admitted → running（dispatch_started）→ settled と進める。
    // MCP 設定は taskKindOf が null なのでタスクを生成せず、receipt.taskId は null になる。
    const receipt = await first.authority.commitExtensionRecord(
      command('configure-1'),
      { domain: 'mcp_configuration', record: configuration },
      actor,
    );
    expect(receipt.taskId).toBeNull();
    configuration = {
      ...configuration,
      run: {
        ...configuration.run,
        state: 'running',
        execution: 'dispatch_started',
        runtime,
      },
    };
    await first.authority.commitExtensionRecord(
      command('configure-dispatch'),
      { domain: 'mcp_configuration', record: configuration },
      actor,
    );
    // 【補足】settled 時に接続世代・カタログリビジョン・カタログ本体の参照（catalogRef）が確定する。
    // catalogRef はリソースストアに公開済みである必要があり、再オープン時の閉包検査の対象になる。
    configuration = {
      ...configuration,
      connectionGeneration: 1,
      catalogRevision: 1,
      catalogRef: await resources.publish(
        'mcp-catalog',
        Buffer.from('{"tools":[]}'),
      ),
      run: { ...configuration.run, state: 'settled', execution: 'settled' },
    };
    await first.authority.commitExtensionRecord(
      command('configure-result'),
      { domain: 'mcp_configuration', record: configuration },
      actor,
    );
    // 【補足】手順 2: 同じ定義 ID・リビジョンで別ダイジェスト（'c'×64）を名乗る 2 つ目の設定は拒否される。
    // 1 つのサーバーリビジョンが 2 種類の内容を指すと、どちらで接続したか曖昧になるため。
    await expect(
      first.authority.commitExtensionRecord(
        command('configure-2'),
        {
          domain: 'mcp_configuration',
          record: {
            ...configuration,
            configurationId: 'configure-2',
            catalogRef: null,
            catalogRevision: null,
            connectionGeneration: null,
            run: {
              ...initialRun,
              effectId: 'configure-2',
              definition: { ...definition, definitionDigest: 'c'.repeat(64) },
            },
          },
        },
        actor,
      ),
    ).rejects.toThrow('two definition digests');
    // 【補足】手順 3: 設定 configure-1 の上で resource_read 操作を作る。サーバー／設定／カタログの
    // リビジョンと接続世代は、コミット済み設定と完全に一致させる必要がある。
    operation = parseMcpOperation({
      operationId: 'operation-1',
      configurationId: 'configure-1',
      serverId: 'server-1',
      serverRevision: 1,
      configRevision: 1,
      catalogRevision: 1,
      connectionGeneration: 1,
      operationKind: 'resource_read',
      argsRef: await resources.publish(
        'mcp-args',
        Buffer.from('{"uri":"mcp://file"}'),
      ),
      resultRef: null,
      cancelRequested: false,
      run: { ...initialRun, effectId: 'operation-1' },
    });
    // 【補足】catalogRevision だけ食い違う操作は「有効なコミット済み設定に結び付いていない」として拒否。
    // 古いカタログ（ツール一覧）を前提にした操作を防ぐための検査。
    await expect(
      first.authority.commitExtensionRecord(
        command('wrong-binding'),
        {
          domain: 'mcp_operation',
          record: { ...operation, catalogRevision: 2 },
        },
        actor,
      ),
    ).rejects.toThrow('active committed configuration');
    await first.authority.commitExtensionRecord(
      command('operation-1'),
      { domain: 'mcp_operation', record: operation },
      actor,
    );
    operation = {
      ...operation,
      run: {
        ...operation.run,
        state: 'running',
        execution: 'dispatch_started',
        runtime,
      },
    };
    await first.authority.commitExtensionRecord(
      command('operation-dispatch'),
      { domain: 'mcp_operation', record: operation },
      actor,
    );
    // 【補足】ディスパッチ後に結果が分からなくなった（outcome_unknown）状態を記録する。
    // recovery_blocked は「自動で再実行も確定もできず、外部からの結果待ち」を表す。
    operation = {
      ...operation,
      run: {
        ...operation.run,
        state: 'recovery_blocked',
        execution: 'outcome_unknown',
        reason: 'outcome_unknown',
      },
    };
    await first.authority.commitExtensionRecord(
      command('operation-unknown'),
      { domain: 'mcp_operation', record: operation },
      actor,
    );
    expect(first.authority.taskViews()).toEqual([]);
  } finally {
    await first.lease.release();
  }
  // 【補足】手順 4: リースを解放した後に再オープンし、ジャーナルから復元された状態を確認する。
  // タスクは無いまま、設定は 1 件、操作は recovery_blocked のまま（勝手に確定されない）であること。
  // `operation!` の `!` は非 null アサーション（TypeScript に「代入済み」と伝えるだけで実行時の効果は無い）。
  const reopened = await open(false);
  try {
    expect(reopened.authority.taskViews()).toEqual([]);
    expect(
      reopened.authority.extensionRecordsInDomain('mcp_configuration'),
    ).toHaveLength(1);
    expect(
      reopened.authority.extensionRecord('mcp_operation', 'operation-1'),
    ).toMatchObject({
      task: null,
      record: operation!,
      run: { state: 'recovery_blocked' },
    });
    // 【補足】遅れて届いた結果（resultRef）で結果不明の操作を settled にできる。
    // 結び付きの検査は開始リビジョン（previous === undefined）にだけ掛かるので、後続リビジョンは通る。
    const next = {
      ...operation!,
      resultRef: await resources.publish(
        'mcp-response',
        Buffer.from('{"contents":[{"blob":"YQ=="}]}'),
      ),
      run: {
        ...operation!.run,
        state: 'settled',
        execution: 'settled',
        reason: null,
      },
    };
    await reopened.authority.commitExtensionRecord(
      command('late-result'),
      { domain: 'mcp_operation', record: next },
      actor,
    );
    // 【補足】手順 5: 設定の解放を開始（active → releasing）。以降、drained・released でも
    // 新規操作（operation-2）は「active でない」ため拒否され続けることを確認する。
    const releasing = { ...configuration, releaseState: 'releasing' };
    await reopened.authority.commitExtensionRecord(
      command('release-intent'),
      { domain: 'mcp_configuration', record: releasing },
      actor,
    );
    const newOperation = {
      ...operation!,
      operationId: 'operation-2',
      run: { ...initialRun, effectId: 'operation-2' },
    };
    await expect(
      reopened.authority.commitExtensionRecord(
        command('operation-2'),
        { domain: 'mcp_operation', record: newOperation },
        actor,
      ),
    ).rejects.toThrow('active committed configuration');
    await reopened.authority.commitExtensionRecord(
      command('drain-receipt'),
      {
        domain: 'mcp_configuration',
        record: { ...releasing, releaseState: 'drained' },
      },
      actor,
    );
    await expect(
      reopened.authority.commitExtensionRecord(
        command('operation-after-drain'),
        { domain: 'mcp_operation', record: newOperation },
        actor,
      ),
    ).rejects.toThrow('active committed configuration');
    await reopened.authority.commitExtensionRecord(
      command('release-result'),
      {
        domain: 'mcp_configuration',
        record: { ...releasing, releaseState: 'released' },
      },
      actor,
    );
  } finally {
    await reopened.lease.release();
  }
  // 【補足】手順 6: もう一度開き直し、released の設定と settled の操作が復元され、
  // 依然としてタスクが無いことを確認する。
  const final = await open(false);
  try {
    expect(
      final.authority.extensionRecordsInDomain('mcp_configuration')[0].record,
    ).toMatchObject({ releaseState: 'released' });
    expect(
      final.authority.extensionRecordsInDomain('mcp_operation')[0].run.state,
    ).toBe('settled');
    expect(final.authority.taskViews()).toEqual([]);
  } finally {
    await final.lease.release();
  }
});
