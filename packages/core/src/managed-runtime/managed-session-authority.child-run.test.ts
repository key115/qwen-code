/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: child_run ドメインのうち「シェル（kind: 'shell'）」種別の
// Stage H レコードを LocalManagedSessionAuthority.commitExtensionRecord() でコミットしたときの
// リビジョンチェーン規則とタスク投影（taskViews() の background_shell）を検証するテスト。
// 実運用の書き込み元: packages/cli/src/serve/hosted-child-run-session.ts（バックグラウンド
// シェルの状態遷移を記録）。投影ロジック: ./managed-extension-projection.ts。
// 子エージェント（kind: 'session'）側は managed-session-authority.child-agent.test.ts にある。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { managedExtensionRecordKey } from './managed-extension-projection.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { type ManagedSessionDurableRef } from './managed-session-records.js';

// child_run's shell kind is enabled by the H3 enablement slice (#13856),
// so this suite commits through the real gate with no per-test switch —
// there is no closed child_run kind left to refuse (#13930 R1-65).
//
// 日本語
// child_run のシェル種別は H3 の有効化スライス（#13856）で有効になっているので、
// このスイートはテストごとの切り替えスイッチなしに本物のゲートを通してコミットする —
// 拒否されるべき未開放の child_run 種別はもう残っていない（#13930 R1-65）。

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};

// 【補足】Harness はテスト用環境（一時ディレクトリ・リソースストア・疑似時計 now）。
// now を書き換えると authority の now() が返す時刻が変わり、createdAt/startedAt/settledAt
// の投影値を決定的に検証できる。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-child-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    now: 1_000,
  };
}

// 【補足】リースを取得して authority を開き、run 実行後に必ず解放する。
// options.create === false のときは新規作成せず既存ジャーナルを読み直す（再オープン = 復旧の模擬）。
async function withAuthority<T>(
  harness: Harness,
  run: (authority: LocalManagedSessionAuthority) => Promise<T>,
  options: { create?: boolean } = {},
): Promise<T> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: harness.runtimeBaseDir,
    sessionId,
    transcriptPath: harness.transcriptPath,
  });
  try {
    const create =
      options.create === false
        ? undefined
        : {
            definitionRef: await harness.store.publish(
              'managed-definition',
              Buffer.from('{}', 'utf8'),
            ),
            rootSnapshotRef: await harness.store.publish(
              'managed-root',
              Buffer.from('{}', 'utf8'),
            ),
            createdBy: 'daemon',
          };
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: harness.store,
      now: () => harness.now,
      ...(create === undefined ? {} : { create }),
    });
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】ランタイム結合（どの実行環境のどの世代に紐付いているか）を表すダミー値。
const BINDING_1 = { runtimeBindingId: 'binding-1', generation: '1' };

interface ShellRefs {
  readonly args: ManagedSessionDurableRef;
  readonly receipt: ManagedSessionDurableRef;
  readonly manifestA: ManagedSessionDurableRef;
  readonly manifestB: ManagedSessionDurableRef;
}

// The writer-side closure reads every reference a body names, so the test
// publishes real content and builds records from the returned refs.
// 日本語
// 書き込み側の閉包検査（closure）は本体が指すすべての参照を読み込むので、テストは
// 実際の内容を公開し、返された参照からレコードを組み立てる。
async function publishRefs(harness: Harness): Promise<ShellRefs> {
  return {
    args: await harness.store.publish(
      'managed-tool-args',
      Buffer.from('{"command":"yes"}', 'utf8'),
    ),
    receipt: await harness.store.publish(
      'managed-runtime-receipt',
      Buffer.from('{"pid":1}', 'utf8'),
    ),
    manifestA: await harness.store.publish(
      'managed-tool-result-manifest',
      Buffer.from('{"pages":1}', 'utf8'),
    ),
    manifestB: await harness.store.publish(
      'managed-tool-result-manifest',
      Buffer.from('{"pages":2}', 'utf8'),
    ),
  };
}

// 【補足】ExtensionRun（実行状態の共通部分）の雛形。既定は admitted / intent（受付直後）。
// Record<string, unknown> は「キーが文字列で値の型が不明なオブジェクト」の型（Java の
// Map<String, Object> に近い）。
function run(overrides: Record<string, unknown>) {
  return {
    state: 'admitted',
    reason: null,
    definition: null,
    executionCallId: 'call-shell-1',
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: 'intent',
    runtime: null,
    delivery: null,
    ...overrides,
  };
}

// 【補足】child_run（kind: 'shell'）レコード本体の雛形。runOverrides で run 部分を、
// overrides でシェル固有フィールド（startReceiptRef / outputRef / stopRequested 等）を上書きする。
function shell(
  refs: ShellRefs,
  runOverrides: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    kind: 'shell',
    shellId: 'shell-1',
    ownerScopeId: 'scope-main',
    commandRef: refs.args,
    startReceiptRef: null,
    outputRef: null,
    stopReason: null,
    stopRequested: false,
    exitCode: null,
    exitSignal: null,
    run: run(runOverrides),
    ...overrides,
  };
}

/** A Shell that starts, writes output and exits. （起動し、出力を書き、終了するシェル） */
// 【補足】正しい 6 リビジョンの遷移列: admitted/intent → running/dispatch_started →
// waiting/running_attached（起動受領）→ running（出力 A）→ waiting（出力 B）→ settled（exit 0）。
function life(refs: ShellRefs) {
  return [
    shell(refs, {}),
    shell(refs, {
      state: 'running',
      execution: 'dispatch_started',
      runtime: BINDING_1,
    }),
    shell(
      refs,
      { state: 'waiting', execution: 'running_attached', runtime: BINDING_1 },
      { startReceiptRef: refs.receipt },
    ),
    shell(
      refs,
      { state: 'running', execution: 'running_attached', runtime: BINDING_1 },
      { startReceiptRef: refs.receipt, outputRef: refs.manifestA },
    ),
    shell(
      refs,
      { state: 'waiting', execution: 'running_attached', runtime: BINDING_1 },
      { startReceiptRef: refs.receipt, outputRef: refs.manifestB },
    ),
    shell(
      refs,
      { state: 'settled', execution: 'settled', runtime: BINDING_1 },
      {
        startReceiptRef: refs.receipt,
        outputRef: refs.manifestB,
        stopReason: 'exited',
        exitCode: 0,
      },
    ),
  ];
}

function command(commandId: string) {
  return {
    operation: 'commitChildRun',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}

// 【補足】TRUSTED: コミット主体（信頼された入口）。TASK_ID: shell-1 から決定的に導出される
// タスク ID（managedExtensionRecordKey で sessionId・ドメイン・レコード ID から計算）。
const TRUSTED = { class: 'trusted_entry' } as const;

const TASK_ID = `task_${managedExtensionRecordKey(sessionId, 'child_run', 'shell-1')}`;

// 【補足】child_run 本体として公開されたリソースファイル数を数える。拒否されたコミットが
// 本体を残さない（公開前に拒否される）ことの確認に使う。ディレクトリが無ければ 0。
async function publishedBodies(harness: Harness): Promise<number> {
  try {
    return (
      await fs.readdir(
        path.join(
          harness.runtimeBaseDir,
          'resources',
          sessionId,
          'managed-child_run',
        ),
      )
    ).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

describe('managed session authority child_run records', () => {
  // 【補足】6 リビジョンを順にコミットし、受領情報（revision・replayed・recordRef の種類）、
  // リソースに封筒なしの本体だけが保存されること、各段階でのタスク投影
  // （pending/unbound → running/provisioning → waiting/ready → completed）を検証する。
  it('chains shell revisions and projects the task', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      const first = await authority.commitExtensionRecord(
        command('shell-1:1'),
        { domain: 'child_run', record: chain[0] },
        TRUSTED,
      );
      expect(first).toMatchObject({
        domain: 'child_run',
        recordId: 'shell-1',
        taskId: TASK_ID,
        revision: 1,
        receipt: { replayed: false },
      });
      expect(first.recordRef.kind).toBe('managed-child_run');
      // The resource holds exactly the closed body, with no envelope.
      // リソースには封筒（envelope）なしの閉じた本体だけがそのまま入っている。
      expect(
        JSON.parse((await harness.store.read(first.recordRef)).toString()),
      ).toEqual(chain[0]);
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'background_shell',
          state: 'pending',
          runtimeState: 'unbound',
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: null,
          settledAt: null,
        },
      ]);

      harness.now = 2_000;
      await authority.commitExtensionRecord(
        command('shell-1:2'),
        { domain: 'child_run', record: chain[1] },
        TRUSTED,
      );
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'background_shell',
          state: 'running',
          runtimeState: 'provisioning',
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: 2_000,
          settledAt: null,
        },
      ]);

      harness.now = 3_000;
      await authority.commitExtensionRecord(
        command('shell-1:3'),
        { domain: 'child_run', record: chain[2] },
        TRUSTED,
      );
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'background_shell',
          state: 'waiting',
          runtimeState: 'ready',
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: 2_000,
          settledAt: null,
        },
      ]);

      harness.now = 4_000;
      await authority.commitExtensionRecord(
        command('shell-1:4'),
        { domain: 'child_run', record: chain[3] },
        TRUSTED,
      );
      harness.now = 5_000;
      await authority.commitExtensionRecord(
        command('shell-1:5'),
        { domain: 'child_run', record: chain[4] },
        TRUSTED,
      );
      expect(await publishedBodies(harness)).toBe(5);

      harness.now = 6_000;
      const last = await authority.commitExtensionRecord(
        command('shell-1:6'),
        { domain: 'child_run', record: chain[5] },
        TRUSTED,
      );
      expect(last.revision).toBe(6);
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'background_shell',
          state: 'completed',
          runtimeState: null,
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: 2_000,
          settledAt: 6_000,
        },
      ]);
    });
  });

  // 【補足】4 リビジョンまでコミットして閉じ、再オープンしたときにジャーナルから
  // チェーン（最新 revision 4、operationId は最初のコマンド ID）とタスク投影が復元されることを確認。
  it('rebuilds the chain and the task view on reopen', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      for (const [index, record] of chain.slice(0, 4).entries()) {
        harness.now = 1_000 * (index + 1);
        await authority.commitExtensionRecord(
          command(`shell-1:${index + 1}`),
          { domain: 'child_run', record },
          TRUSTED,
        );
      }
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.taskViews()).toEqual([
          {
            taskId: TASK_ID,
            sessionId,
            kind: 'background_shell',
            state: 'running',
            runtimeState: 'ready',
            definitionRevision: null,
            createdAt: 1_000,
            startedAt: 2_000,
            settledAt: null,
          },
        ]);
        expect(authority.extensionRecord('child_run', 'shell-1')).toMatchObject(
          {
            revision: 4,
            operationId: 'shell-1:1',
            record: chain[3],
          },
        );
      },
      { create: false },
    );
  });

  // 【補足】stopRequested: true のリビジョンをコミットすると、runtimeState が 'draining'
  // （停止処理中）として投影されることを確認。
  it('projects draining once a stop is requested', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      for (const [index, record] of chain.slice(0, 3).entries()) {
        harness.now = 1_000 * (index + 1);
        await authority.commitExtensionRecord(
          command(`shell-1:${index + 1}`),
          { domain: 'child_run', record },
          TRUSTED,
        );
      }
      harness.now = 4_000;
      await authority.commitExtensionRecord(
        command('shell-1:4'),
        {
          domain: 'child_run',
          record: shell(
            refs,
            {
              state: 'running',
              execution: 'running_attached',
              runtime: BINDING_1,
            },
            { startReceiptRef: refs.receipt, stopRequested: true },
          ),
        },
        TRUSTED,
      );
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'background_shell',
          state: 'running',
          runtimeState: 'draining',
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: 2_000,
          settledAt: null,
        },
      ]);
    });
  });

  // 【補足】状態遷移を飛ばすリビジョンは拒否され、sequence も公開済み本体数も変わらない
  // （拒否判定がリソース公開より前に行われる）ことを検証する。
  it('refuses a revision that skips a step and commits nothing', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('shell-1:1'),
        { domain: 'child_run', record: chain[0] },
        TRUSTED,
      );
      const before = authority.committedSequence;
      // admitted/intent straight to settled skips every line step.
      // admitted/intent から一気に settled へ進むと、途中のすべての段階を飛ばすことになる。
      await expect(
        authority.commitExtensionRecord(
          command('shell-1:2'),
          {
            domain: 'child_run',
            record: shell(
              refs,
              { state: 'settled', execution: 'settled', runtime: BINDING_1 },
              {
                startReceiptRef: refs.receipt,
                stopReason: 'exited',
                exitCode: 0,
              },
            ),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/successor|must follow|revision/im);
      expect(authority.committedSequence).toBe(before);
      expect(await publishedBodies(harness)).toBe(1);
    });
  });

  // 【補足】存在しないリソース参照（never-published）を含むレコードは拒否され、本体も
  // 公開されないことを検証する（参照整合性の検査）。
  it('refuses a record whose reference was never published', async () => {
    const harness = await createHarness();
    const unpublished: ManagedSessionDurableRef = {
      resourceId: 'never-published',
      kind: 'managed-tool-args',
      schemaVersion: 1,
      byteLength: 2,
      digest: 'f'.repeat(64),
    };
    const fake: ShellRefs = {
      args: unpublished,
      receipt: unpublished,
      manifestA: unpublished,
      manifestB: unpublished,
    };
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('shell-1:1'),
          { domain: 'child_run', record: shell(fake, {}) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        /never-published|managed-tool-args|resource|reference/im,
      );
      expect(await publishedBodies(harness)).toBe(0);
    });
  });

  // 【補足】同じ commandId の再送は新規コミットせず、元の受領（revision 1, replayed: true）を
  // 返すこと（冪等性）を検証する。本体もタスクも増えない。
  it('replays a repeated command with the original receipt', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('shell-1:1'),
        { domain: 'child_run', record: chain[0] },
        TRUSTED,
      );
      const replay = await authority.commitExtensionRecord(
        command('shell-1:1'),
        { domain: 'child_run', record: chain[0] },
        TRUSTED,
      );
      expect(replay.revision).toBe(1);
      expect(replay.receipt.replayed).toBe(true);
      expect(await publishedBodies(harness)).toBe(1);
      expect(authority.taskViews()).toHaveLength(1);
    });
  });
});
