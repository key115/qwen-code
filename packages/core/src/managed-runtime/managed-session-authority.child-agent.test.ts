/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 子エージェント（サブエージェント）実行を表す child_run レコード
// （kind: 'child_agent' / 'workflow'）と、親セッションが子の結果を受け取ったことを表す
// child_acceptance レコードを LocalManagedSessionAuthority でコミットしたときの規則を検証するテスト。
// 主な検証: ライフサイクルのチェーンとタスク投影、受領（acceptance）と子実行の結合規則
// （スコープ・結果バージョン・完了呼び出し・結果/受領ダイジェスト）、配送状態
// （accepted / consumed / unknown / rejected）と受領レコードの前後関係、参照リソースの閉包、
// 種別ゲート（kind gate）が投入時のみに効き、リプレイ時には再実行されないこと。
// 実運用の書き込み元: packages/cli/src/serve/hosted-child-agent-session.ts。
// シェル種別は managed-session-authority.child-run.test.ts 側でテストしている。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { managedExtensionRecordKey } from './managed-extension-projection.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { type ManagedSessionDurableRef } from './managed-session-records.js';

// The H4b/H3 enablement gates are real in this suite: `child_acceptance`
// sits in the plain enabled list and the kind gate admits `child_agent`,
// `shell` (#13856) and, with the workflow runtime slice (#13803),
// `workflow`, so no mock is needed to run commits. The flag below narrows
// the `workflow` kind for exactly the R1-14 window.
//
// 日本語
// このスイートでは H4b/H3 の有効化ゲートは本物: `child_acceptance` は通常の有効リストにあり、
// 種別ゲートは `child_agent`、`shell`（#13856）、そしてワークフロー実行時スライス（#13803）により
// `workflow` を受け入れるので、コミットを実行するためのモックは不要。下のフラグは
// R1-14 の期間に限って `workflow` 種別を狭める（拒否させる）ためのもの。
// 【補足】vi.hoisted() で作ったフラグは、巻き上げられる vi.mock ファクトリ内から参照できる。
// managed-session-records.js の assertManagedSessionChildRunKindEnabled だけを差し替え、
// フラグが立っている間は workflow を拒否する。
const enablement = vi.hoisted(() => ({ workflowNarrowed: false }));

vi.mock('./managed-session-records.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-session-records.js')>();
  return {
    ...actual,
    assertManagedSessionChildRunKindEnabled: (kind: string) => {
      if (kind === 'workflow' && enablement.workflowNarrowed) {
        // R1-14: refuse just this kind for the narrowing window — the whole
        // point of the blocker's witness is that a persisted workflow
        // record outlives its own later submission refusal.
        // 日本語
        // R1-14: 狭める期間だけこの種別を拒否する — ブロッカーの証人（witness）の要点は、
        // 永続化済みの workflow レコードが、後から投入が拒否されるようになっても生き残ること。
        // 【補足】存在しない種別名を本物の関数に渡すことで、本物と同じエラーを投げさせている。
        actual.assertManagedSessionChildRunKindEnabled('unsettled-kind');
        return;
      }
      actual.assertManagedSessionChildRunKindEnabled(kind);
    },
  };
});

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  enablement.workflowNarrowed = false;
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

// 【補足】テスト用環境（一時ディレクトリ・リソースストア・疑似時計 now）。本番の Harness とは別物。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-agent-'));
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
// options.create === false なら既存ジャーナルを再オープンする（復旧の模擬）。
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

const BINDING_1 = { runtimeBindingId: 'binding-1', generation: '1' };

interface ChildRefs {
  readonly input: ManagedSessionDurableRef;
  readonly result: ManagedSessionDurableRef;
  readonly receipt: ManagedSessionDurableRef;
}

// The writer-side closure reads every reference a body names, so the test
// publishes real content and builds records from the returned refs. The
// result and receipt double as the acceptance's: the parent-held copies are
// the same bytes, so the digests bind.
// 日本語
// 書き込み側の閉包検査は本体が指すすべての参照を読み込むので、テストは実際の内容を公開し、
// 返された参照からレコードを組み立てる。結果（result）と受領（receipt）は受領レコード
// （acceptance）側でも兼用する: 親が保持するコピーは同じバイト列なので、ダイジェストが一致する。
async function publishRefs(harness: Harness): Promise<ChildRefs> {
  return {
    input: await harness.store.publish(
      'managed-input',
      Buffer.from('{"prompt":"audit the diff"}', 'utf8'),
    ),
    result: await harness.store.publish(
      'managed-child-result',
      Buffer.from('{"summary":"clean"}', 'utf8'),
    ),
    receipt: await harness.store.publish(
      'managed-runtime-receipt',
      Buffer.from('{"outcome":"settled"}', 'utf8'),
    ),
  };
}

// The dispatched definition pin the contract requires from the dispatch on.
// 契約が dispatch 以降に要求する、ディスパッチ済み定義のピン（どの定義のどのリビジョンで動くか）。
const DEFINITION_PIN = {
  definitionId: 'agent-def-1',
  definitionRevision: 1,
  definitionDigest: 'f'.repeat(64),
};

// 【補足】子エージェント用の run（実行状態）の雛形。既定は admitted / intent、配送（delivery）は
// セッション宛てで planned（未配送）。
function runBlock(overrides: Record<string, unknown>) {
  return {
    state: 'admitted',
    reason: null,
    definition: DEFINITION_PIN,
    executionCallId: 'call-agent-1',
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: 'intent',
    runtime: null,
    delivery: { target: 'session', state: 'planned' },
    ...overrides,
  };
}

// 【補足】child_run（kind: 'child_agent'）レコード本体の雛形。depth 1（親直下の子）、
// completion 'sent'（結果をメッセージとして送る方式。'tool' ならツール呼び出しの結果として返す）、
// 共有ワークスペースで実行。runOverrides / overrides で一部を上書きする。
function childAgent(
  refs: ChildRefs,
  runOverrides: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    kind: 'child_agent',
    childRunId: 'run-1',
    ownerScopeId: 'scope-main',
    rootSessionId: sessionId,
    depth: 1,
    completion: 'sent',
    inputRef: refs.input,
    workspaceMode: 'shared',
    workingDirectory: '.',
    childSessionId: null,
    predecessorChildRunId: null,
    resultVersion: 1,
    resultRef: null,
    terminalReceiptRef: null,
    stopReason: null,
    stopRequested: false,
    run: runBlock(runOverrides),
    ...overrides,
  };
}

/** A sent-completion child that dispatches, attaches and settles. （sent 完了方式の子が、ディスパッチ・接続・決着するまで） */
// 【補足】6 リビジョンの遷移列: [0] admitted → [1] running/dispatch_started → [2] running_attached
// （子セッション確定）→ [3] settled（結果・終了受領あり、配送 accepting）→ [4] 配送 accepted →
// [5] 配送 consumed。[4][5] は対応する child_acceptance のリビジョンが先に必要。
function life(refs: ChildRefs) {
  return [
    childAgent(refs, {}),
    childAgent(refs, {
      state: 'running',
      execution: 'dispatch_started',
      dispatchId: 'dispatch-1',
      runtime: BINDING_1,
    }),
    childAgent(
      refs,
      {
        state: 'running',
        execution: 'running_attached',
        dispatchId: 'dispatch-1',
        runtime: BINDING_1,
      },
      { childSessionId: 'session-child' },
    ),
    childAgent(
      refs,
      {
        state: 'settled',
        execution: 'settled',
        dispatchId: 'dispatch-1',
        runtime: BINDING_1,
        delivery: { target: 'session', state: 'accepting' },
      },
      {
        childSessionId: 'session-child',
        stopReason: 'completed',
        resultRef: refs.result,
        terminalReceiptRef: refs.receipt,
      },
    ),
    childAgent(
      refs,
      {
        state: 'settled',
        execution: 'settled',
        dispatchId: 'dispatch-1',
        runtime: BINDING_1,
        delivery: { target: 'session', state: 'accepted' },
      },
      {
        childSessionId: 'session-child',
        stopReason: 'completed',
        resultRef: refs.result,
        terminalReceiptRef: refs.receipt,
      },
    ),
    childAgent(
      refs,
      {
        state: 'settled',
        execution: 'settled',
        dispatchId: 'dispatch-1',
        runtime: BINDING_1,
        delivery: { target: 'session', state: 'consumed' },
      },
      {
        childSessionId: 'session-child',
        stopReason: 'completed',
        resultRef: refs.result,
        terminalReceiptRef: refs.receipt,
      },
    ),
  ];
}

// A workflow child's pin names the workflow revision it runs, from launch.
// ワークフロー子のピンは、起動時から実行するワークフローのリビジョンを指す。
const WORKFLOW_PIN = {
  definitionId: 'workflow-review',
  definitionRevision: 3,
  definitionDigest: '9'.repeat(64),
};

/** The same lifecycle as {@link life}, as a workflow child (H4c). （{@link life} と同じライフサイクルを、ワークフロー子として表したもの） */
function workflowLife(refs: ChildRefs) {
  return life(refs).map((record) => ({
    ...record,
    kind: 'workflow',
    run: { ...record.run, definition: WORKFLOW_PIN },
  }));
}

/** A valid background-Shell launch body, for kind-gate and cross-kind cases. （種別ゲートや種別をまたぐケース用の、正しいバックグラウンドシェル起動本体） */
function shellRun(refs: ChildRefs, runOverrides: Record<string, unknown> = {}) {
  return {
    kind: 'shell',
    shellId: 'run-1',
    ownerScopeId: 'scope-main',
    commandRef: refs.input,
    startReceiptRef: null,
    outputRef: null,
    stopReason: null,
    stopRequested: false,
    exitCode: null,
    exitSignal: null,
    run: {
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
      ...runOverrides,
    },
  };
}

// 【補足】child_acceptance レコード本体の雛形。親スコープ・結果バージョン・結果内容とその
// ダイジェスト・終了受領を子実行と一致させる。deliveryState で accepted / consumed を選ぶ。
function acceptance(
  refs: ChildRefs,
  deliveryState: 'accepted' | 'consumed' = 'accepted',
  overrides: Record<string, unknown> = {},
) {
  return {
    childRunId: 'run-1',
    parentScopeId: 'scope-main',
    parentExecutionCallId: null,
    resultVersion: 1,
    contentRef: refs.result,
    contentDigest: refs.result.digest,
    terminalReceiptRef: refs.receipt,
    run: {
      state: 'settled',
      reason: null,
      definition: null,
      executionCallId: null,
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution: null,
      runtime: null,
      delivery: { target: 'session', state: deliveryState },
    },
    ...overrides,
  };
}

function command(commandId: string) {
  return {
    operation: 'acceptChildResult',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}

// 【補足】TRUSTED: コミット主体。TASK_ID: run-1 から決定的に導出されるタスク ID。
const TRUSTED = { class: 'trusted_entry' } as const;

const TASK_ID = `task_${managedExtensionRecordKey(sessionId, 'child_run', 'run-1')}`;

// 【補足】指定ドメインの本体として公開されたリソースファイル数を数える（無ければ 0）。
// 拒否されたコミットが本体を残さないことの確認に使う。
async function publishedBodies(
  harness: Harness,
  domain: string,
): Promise<number> {
  try {
    return (
      await fs.readdir(
        path.join(
          harness.runtimeBaseDir,
          'resources',
          sessionId,
          `managed-${domain}`,
        ),
      )
    ).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/** Commits the first four revisions (through the settled result). （先頭 4 リビジョン = 結果の決着までをコミットする） */
async function settleChild(
  harness: Harness,
  authority: LocalManagedSessionAuthority,
  chain: readonly unknown[],
): Promise<void> {
  for (const [index, record] of chain.slice(0, 4).entries()) {
    harness.now = 1_000 * (index + 1);
    await authority.commitExtensionRecord(
      command(`run-1:${index + 1}`),
      { domain: 'child_run', record },
      TRUSTED,
    );
  }
}

describe('managed session authority child_agent records', () => {
  // 【補足】子エージェントの 6 リビジョンをコミットし、タスク投影が pending → running/provisioning →
  // running/ready → completed と変わること、配送の accepted / consumed は対応する受領レコードの
  // リビジョンの後でしか進められないことを（正常系として）検証する。
  it('chains a child agent lifecycle and projects the child_agent task', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      const first = await authority.commitExtensionRecord(
        command('run-1:1'),
        { domain: 'child_run', record: chain[0] },
        TRUSTED,
      );
      expect(first).toMatchObject({
        domain: 'child_run',
        recordId: 'run-1',
        taskId: TASK_ID,
        revision: 1,
        receipt: { replayed: false },
      });
      expect(first.recordRef.kind).toBe('managed-child_run');
      expect(
        JSON.parse((await harness.store.read(first.recordRef)).toString()),
      ).toEqual(chain[0]);
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'child_agent',
          state: 'pending',
          runtimeState: 'unbound',
          definitionRevision: 1,
          createdAt: 1_000,
          startedAt: null,
          settledAt: null,
        },
      ]);

      harness.now = 2_000;
      await authority.commitExtensionRecord(
        command('run-1:2'),
        { domain: 'child_run', record: chain[1] },
        TRUSTED,
      );
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'child_agent',
          state: 'running',
          runtimeState: 'provisioning',
          definitionRevision: 1,
          createdAt: 1_000,
          startedAt: 2_000,
          settledAt: null,
        },
      ]);

      harness.now = 3_000;
      await authority.commitExtensionRecord(
        command('run-1:3'),
        { domain: 'child_run', record: chain[2] },
        TRUSTED,
      );
      expect(authority.taskViews()[0]).toMatchObject({
        state: 'running',
        runtimeState: 'ready',
      });

      harness.now = 4_000;
      const settled = await authority.commitExtensionRecord(
        command('run-1:4'),
        { domain: 'child_run', record: chain[3] },
        TRUSTED,
      );
      expect(settled.revision).toBe(4);
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'child_agent',
          state: 'completed',
          runtimeState: null,
          definitionRevision: 1,
          createdAt: 1_000,
          startedAt: 2_000,
          settledAt: 4_000,
        },
      ]);

      // The delivery steps follow their acceptance revisions (H4b
      // decision 7): accepted only after the acceptance record exists,
      // consumed only after its consumption commits.
      // 日本語
      // 配送の各段階は、対応する受領のリビジョンに従う（H4b 決定 7）: accepted は受領レコードが
      // 存在して初めて、consumed はその消費がコミットされて初めて可能になる。
      harness.now = 5_000;
      await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('run-1:5'),
        { domain: 'child_run', record: chain[4] },
        TRUSTED,
      );
      harness.now = 6_000;
      await authority.commitExtensionRecord(
        command('accept-1:2'),
        { domain: 'child_acceptance', record: acceptance(refs, 'consumed') },
        TRUSTED,
      );
      const consumed = await authority.commitExtensionRecord(
        command('run-1:6'),
        { domain: 'child_run', record: chain[5] },
        TRUSTED,
      );
      expect(consumed.revision).toBe(6);
      expect(await publishedBodies(harness, 'child_run')).toBe(6);
      expect(authority.taskViews()[0]).toMatchObject({
        kind: 'child_agent',
        state: 'completed',
      });
    });
  });

  // 【補足】未決着の子に stopRequested: true を記録すると、runtimeState が 'draining' と投影されることを検証。
  it('projects draining once a stop is requested of an unsettled child', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      for (const [index, record] of chain.slice(0, 3).entries()) {
        harness.now = 1_000 * (index + 1);
        await authority.commitExtensionRecord(
          command(`run-1:${index + 1}`),
          { domain: 'child_run', record },
          TRUSTED,
        );
      }
      harness.now = 4_000;
      await authority.commitExtensionRecord(
        command('run-1:4'),
        {
          domain: 'child_run',
          record: childAgent(
            refs,
            {
              state: 'running',
              execution: 'running_attached',
              dispatchId: 'dispatch-1',
              runtime: BINDING_1,
            },
            { childSessionId: 'session-child', stopRequested: true },
          ),
        },
        TRUSTED,
      );
      expect(authority.taskViews()[0]).toMatchObject({
        kind: 'child_agent',
        state: 'running',
        runtimeState: 'draining',
      });
    });
  });

  // 【補足】受領レコードは指定した子実行（childRunId）にだけ結合する: 決着済みの run-1 の結果で、
  // 未終了の兄弟 run-2 の受領を作ることはできないことを検証する。
  it('binds an acceptance to the child run it names, not its sibling', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      await authority.commitExtensionRecord(
        command('run-2:1'),
        {
          domain: 'child_run',
          record: childAgent(refs, {}, { childRunId: 'run-2' }),
        },
        TRUSTED,
      );
      // The sibling child run exists as a child_agent but has not ended:
      // an acceptance for the settled run-1 may not claim its chain.
      // 日本語
      // 兄弟の子実行は child_agent として存在するが、まだ終了していない: 決着済みの run-1 用の
      // 受領で、そのチェーンを奪うことはできない。
      await expect(
        authority.commitExtensionRecord(
          command('accept-2:1'),
          {
            domain: 'child_acceptance',
            record: acceptance(refs, 'accepted', { childRunId: 'run-2' }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('must name a run that ended with its result committed');
    });
  });

  // 【補足】受領レコードは accepted → consumed と 2 リビジョンで進み、タスクとしては投影されない
  // （taskId: null、タスクは子のもの 1 つだけ）ことを検証する。
  it('commits and consumes an acceptance without projecting a task', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      harness.now = 5_000;
      const accepted = await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      expect(accepted).toMatchObject({
        domain: 'child_acceptance',
        recordId: 'run-1',
        taskId: null,
        revision: 1,
        receipt: { replayed: false },
      });
      // The acceptance is a receipt, not a task: the child task alone shows.
      // 受領は受取記録でありタスクではない: 表示されるのは子のタスクだけ。
      expect(authority.taskViews()).toHaveLength(1);

      harness.now = 6_000;
      const consumed = await authority.commitExtensionRecord(
        command('accept-1:2'),
        { domain: 'child_acceptance', record: acceptance(refs, 'consumed') },
        TRUSTED,
      );
      expect(consumed.revision).toBe(2);
      expect(
        authority.extensionRecord('child_acceptance', 'run-1'),
      ).toMatchObject({
        revision: 2,
        operationId: 'accept-1:1',
        record: acceptance(refs, 'consumed'),
      });
      expect(await publishedBodies(harness, 'child_acceptance')).toBe(2);
    });
  });

  // 【補足】再オープン後、child_run / child_acceptance の両チェーンとタスク投影が復元されることを検証。
  it('rebuilds the chains and the task view on reopen', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      harness.now = 5_000;
      await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.taskViews()).toEqual([
          {
            taskId: TASK_ID,
            sessionId,
            kind: 'child_agent',
            state: 'completed',
            runtimeState: null,
            definitionRevision: 1,
            createdAt: 1_000,
            startedAt: 2_000,
            settledAt: 4_000,
          },
        ]);
        expect(authority.extensionRecord('child_run', 'run-1')).toMatchObject({
          revision: 4,
          operationId: 'run-1:1',
        });
        expect(
          authority.extensionRecord('child_acceptance', 'run-1'),
        ).toMatchObject({
          revision: 1,
          operationId: 'accept-1:1',
          record: acceptance(refs),
        });
      },
      { create: false },
    );
  });

  // 【補足】第 1 階層の子は rootSessionId がこのセッションでなければならず、違えば本体も公開されずに拒否される。
  it('refuses a first-level child agent rooted at another Session', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('run-1:1'),
          {
            domain: 'child_run',
            record: childAgent(refs, {}, { rootSessionId: 'session-other' }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'rootSessionId must be this Session for a first-level child',
      );
      expect(await publishedBodies(harness, 'child_run')).toBe(0);
    });
  });

  // 【補足】対応する子実行が無い受領レコードは拒否されることを検証。
  it('refuses an acceptance without its child run', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          { domain: 'child_acceptance', record: acceptance(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow('must name a child Session run of this Session');
      expect(await publishedBodies(harness, 'child_acceptance')).toBe(0);
    });
  });

  // 【補足】受領レコードが指す子実行がシェル（子セッションではない）なら拒否されることを検証。
  it('refuses an acceptance that names a shell run', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('shell-1:1'),
        { domain: 'child_run', record: shellRun(refs) },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          { domain: 'child_acceptance', record: acceptance(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow('must name a child Session run of this Session');
    });
  });

  // 【補足】子実行が結果付きで終了する前（running_attached まで）に受領を書こうとすると拒否される。
  it('refuses an acceptance before the child run ends with its result', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      for (const [index, record] of chain.slice(0, 3).entries()) {
        await authority.commitExtensionRecord(
          command(`run-1:${index + 1}`),
          { domain: 'child_run', record },
          TRUSTED,
        );
      }
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          { domain: 'child_acceptance', record: acceptance(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow('must name a run that ended with its result committed');
      expect(await publishedBodies(harness, 'child_acceptance')).toBe(0);
    });
  });

  // 【補足】受領の parentScopeId が子実行の ownerScopeId と異なる場合は拒否される。
  it('refuses an acceptance with a foreign scope', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, life(refs));
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          {
            domain: 'child_acceptance',
            record: acceptance(refs, 'accepted', {
              parentScopeId: 'scope-other',
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('must match its child run scope and result version');
    });
  });

  // 【補足】completion 'sent' の子に対する受領は呼び出し ID（parentExecutionCallId）を持ってはならない。
  it('refuses a sent-completion acceptance that names a call', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, life(refs));
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          {
            domain: 'child_acceptance',
            record: acceptance(refs, 'accepted', {
              parentExecutionCallId: 'call-agent-1',
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('must attach the completion call its child run names');
    });
  });

  // 【補足】completion 'tool' の子では、受領は元のツール呼び出し ID（call-agent-1）を指す必要があり、
  // 別の ID なら拒否、正しい ID なら受け入れられることを検証する。
  it('accepts a tool-completion acceptance with the original call only', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs).map((record) => ({
      ...(record as Record<string, unknown>),
      completion: 'tool',
    }));
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          {
            domain: 'child_acceptance',
            record: acceptance(refs, 'accepted', {
              parentExecutionCallId: 'call-wrong',
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('must attach the completion call its child run names');
      const accepted = await authority.commitExtensionRecord(
        command('accept-1:2'),
        {
          domain: 'child_acceptance',
          record: acceptance(refs, 'accepted', {
            parentExecutionCallId: 'call-agent-1',
          }),
        },
        TRUSTED,
      );
      expect(accepted.revision).toBe(1);
    });
  });

  // 【補足】同じ子の結果を異なる内容で再配送しても 2 つ目の受領にはならず、既存の受領と衝突として
  // 拒否されることを検証する。
  it('refuses a redelivery with conflicting content', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const other = await harness.store.publish(
      'managed-child-result',
      Buffer.from('{"summary":"changed"}', 'utf8'),
    );
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, life(refs));
      await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      // The restated delivery with different bytes is not a second
      // acceptance: it conflicts with the receipt already committed.
      // 日本語
      // 異なるバイト列で再提示された配送は 2 つ目の受領ではない: コミット済みの受領と衝突する。
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:2'),
          {
            domain: 'child_acceptance',
            record: acceptance(refs, 'accepted', {
              contentRef: other,
              contentDigest: other.digest,
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('must bind the result and receipt');
    });
  });

  // 【補足】結果内容が同じでも終了受領（terminalReceiptRef）が異なれば拒否される（受領は独立に結合）。
  it('binds the terminal receipt on its own', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const otherReceipt = await harness.store.publish(
      'managed-runtime-receipt',
      Buffer.from('{"outcome":"other"}', 'utf8'),
    );
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, life(refs));
      // Same content, another receipt: the receipt binds independently.
      // 内容は同じで受領が別: 受領は内容とは独立に結合される。
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          {
            domain: 'child_acceptance',
            record: acceptance(refs, 'accepted', {
              terminalReceiptRef: otherReceipt,
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('must bind the result and receipt');
    });
  });

  // 【補足】起動リビジョンの inputRef が未公開なら拒否され、本体も公開されないことを検証。
  it('closes a child agent launch over the Session resources', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const unheld = {
      ...refs.input,
      resourceId: 'input-never-published',
    };
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('run-1:1'),
          {
            domain: 'child_run',
            record: childAgent({ ...refs, input: unheld }, {}),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('resource input-never-published is not present');
      expect(await publishedBodies(harness, 'child_run')).toBe(0);
    });
  });

  // 【補足】決着リビジョンの resultRef が未公開なら、そのリビジョンだけ拒否される（それまでの 3 件は残る）。
  it('closes a settling revision over its result and receipt', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const unheld = { ...refs.result, resourceId: 'result-never-published' };
    await withAuthority(harness, async (authority) => {
      const chain = life({ ...refs, result: unheld });
      for (const [index, record] of chain.slice(0, 3).entries()) {
        await authority.commitExtensionRecord(
          command(`run-1:${index + 1}`),
          { domain: 'child_run', record },
          TRUSTED,
        );
      }
      await expect(
        authority.commitExtensionRecord(
          command('run-1:4'),
          { domain: 'child_run', record: chain[3] },
          TRUSTED,
        ),
      ).rejects.toThrow('resource result-never-published is not present');
      expect(await publishedBodies(harness, 'child_run')).toBe(3);
    });
  });

  // 【補足】決着リビジョンの terminalReceiptRef が未公開の場合も同様に拒否される。
  it('closes a settling revision over its terminal receipt', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const unheld = { ...refs.receipt, resourceId: 'receipt-never-published' };
    await withAuthority(harness, async (authority) => {
      const chain = life({ ...refs, receipt: unheld });
      for (const [index, record] of chain.slice(0, 3).entries()) {
        await authority.commitExtensionRecord(
          command(`run-1:${index + 1}`),
          { domain: 'child_run', record },
          TRUSTED,
        );
      }
      await expect(
        authority.commitExtensionRecord(
          command('run-1:4'),
          { domain: 'child_run', record: chain[3] },
          TRUSTED,
        ),
      ).rejects.toThrow('resource receipt-never-published is not present');
      expect(await publishedBodies(harness, 'child_run')).toBe(3);
    });
  });

  // 【補足】同じ commandId の受領コマンドの再送はリプレイ（revision 1, replayed: true）となり、本体は増えない。
  it('replays a repeated acceptance command with the original receipt', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, life(refs));
      await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      const replay = await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      expect(replay.revision).toBe(1);
      expect(replay.receipt.replayed).toBe(true);
      expect(await publishedBodies(harness, 'child_acceptance')).toBe(1);
    });
  });

  // 【補足】受領の contentRef が未公開なら拒否され、受領本体も公開されないことを検証。
  it('refuses an acceptance whose content was never published', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const unpublished: ManagedSessionDurableRef = {
      resourceId: 'never-published',
      kind: 'managed-child-result',
      schemaVersion: 1,
      byteLength: 2,
      digest: 'f'.repeat(64),
    };
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, life(refs));
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          {
            domain: 'child_acceptance',
            record: {
              ...acceptance(refs),
              contentRef: unpublished,
              contentDigest: unpublished.digest,
            },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        /never-published|managed-child-result|resource|reference/im,
      );
      expect(await publishedBodies(harness, 'child_acceptance')).toBe(0);
    });
  });

  // 【補足】本物の種別ゲートを通して shell と child_agent の両方を起動でき、child_acceptance も
  // 本物の有効ドメインとしてコミットできることを検証する。
  it('admits child_agent and shell bodies through the kind gate', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      // The shell kind is enabled (#13856): it commits through the same
      // real gate as the child_agent control — under its own record id,
      // since the child_agent chain below owns run-1.
      // 日本語
      // shell 種別は有効化されている（#13856）: child_agent の対照群と同じ本物のゲートを通して
      // コミットされる — ただし下の child_agent チェーンが run-1 を使うので、別のレコード ID で。
      const shellLaunch = await authority.commitExtensionRecord(
        command('shell-1:1'),
        {
          domain: 'child_run',
          record: { ...shellRun(refs), shellId: 'shell-1' },
        },
        TRUSTED,
      );
      expect(shellLaunch.revision).toBe(1);
      const launch = await authority.commitExtensionRecord(
        command('run-1:1'),
        { domain: 'child_run', record: chain[0] },
        TRUSTED,
      );
      expect(launch.revision).toBe(1);
      expect(await publishedBodies(harness, 'child_run')).toBe(2);
      // And the kind its sibling gate admitted (`child_acceptance` is real
      // on this chain, not a tolerated-unknown domain).
      // 日本語
      // そして兄弟ゲートが受け入れた種別も（`child_acceptance` はこのチェーン上で本物であり、
      // 「未知だが許容される」ドメインではない）。
      await settleChild(harness, authority, chain);
      await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      expect(await publishedBodies(harness, 'child_acceptance')).toBe(1);
    });
  });

  // 【補足】受領レコードより先に配送を accepted にしようとすると拒否されることを検証。
  it('refuses a delivery reaching accepted ahead of its acceptance record', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      await expect(
        authority.commitExtensionRecord(
          command('run-1:5'),
          { domain: 'child_run', record: chain[4] },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'reaches accepted or consumed only with its acceptance record',
      );
      expect(await publishedBodies(harness, 'child_run')).toBe(4);
    });
  });

  // 【補足】受領レコードが存在した後は、配送を unknown / rejected に戻す（撤回する）ことはできない。
  it('refuses a delivery retraction once the acceptance record exists', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      for (const state of ['unknown', 'rejected'] as const) {
        const retracting = childAgent(
          refs,
          {
            state: 'settled',
            execution: 'settled',
            dispatchId: 'dispatch-1',
            runtime: BINDING_1,
            delivery: { target: 'session', state },
          },
          {
            childSessionId: 'session-child',
            stopReason: 'completed',
            resultRef: refs.result,
            terminalReceiptRef: refs.receipt,
          },
        );
        await expect(
          authority.commitExtensionRecord(
            command(`run-1:${state}`),
            { domain: 'child_run', record: retracting },
            TRUSTED,
          ),
        ).rejects.toThrow(
          'cannot go unknown or rejected after its acceptance record',
        );
      }
      expect(await publishedBodies(harness, 'child_run')).toBe(4);
    });
  });

  // 【補足】受領レコードがまだ無ければ、配送を unknown にするリビジョンは受け入れられる。
  it('allows an unknown delivery while no acceptance record exists', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = life(refs);
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      const unknown = childAgent(
        refs,
        {
          state: 'settled',
          execution: 'settled',
          dispatchId: 'dispatch-1',
          runtime: BINDING_1,
          delivery: { target: 'session', state: 'unknown' },
        },
        {
          childSessionId: 'session-child',
          stopReason: 'completed',
          resultRef: refs.result,
          terminalReceiptRef: refs.receipt,
        },
      );
      const revised = await authority.commitExtensionRecord(
        command('run-1:5'),
        { domain: 'child_run', record: unknown },
        TRUSTED,
      );
      expect(revised.revision).toBe(5);
      expect(authority.extensionRecord('child_run', 'run-1')).toMatchObject({
        revision: 5,
        record: unknown,
      });
    });
  });
});

describe('managed session authority workflow records (H4c, enabled by the workflow runtime slice)', () => {
  // 【補足】workflow 種別の起動が本物の種別ゲートを通り、kind 'workflow' のタスクとして投影されることを検証。
  it('admits a workflow launch through the real kind gate', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('run-1:1'),
        { domain: 'child_run', record: workflowLife(refs)[0] },
        TRUSTED,
      );
      expect(await publishedBodies(harness, 'child_run')).toBe(1);
      expect(authority.extensionRecord('child_run', 'run-1')).toMatchObject({
        revision: 1,
      });
      expect(authority.taskViews()).toMatchObject([{ kind: 'workflow' }]);
    });
  });

  // 【補足】workflow 子でも child_agent と同じ受領・消費のチェーンが成り立ち、タスクの
  // definitionRevision がピン留めしたワークフローのリビジョン（3）になること、再オープン後も復元されることを検証。
  it('chains a workflow child through acceptance and consumption, rebuilt on reopen', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = workflowLife(refs);
    const view = {
      taskId: TASK_ID,
      sessionId,
      kind: 'workflow',
      state: 'completed',
      runtimeState: null,
      // The task names the workflow revision the launch pinned.
      // タスクは、起動時にピン留めしたワークフローのリビジョンを示す。
      definitionRevision: 3,
      createdAt: 1_000,
      startedAt: 2_000,
      settledAt: 4_000,
    };
    await withAuthority(harness, async (authority) => {
      await settleChild(harness, authority, chain);
      expect(authority.taskViews()).toEqual([view]);
      harness.now = 5_000;
      await authority.commitExtensionRecord(
        command('accept-1:1'),
        { domain: 'child_acceptance', record: acceptance(refs) },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('run-1:5'),
        { domain: 'child_run', record: chain[4] },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('accept-1:2'),
        { domain: 'child_acceptance', record: acceptance(refs, 'consumed') },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('run-1:6'),
        { domain: 'child_run', record: chain[5] },
        TRUSTED,
      );
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.taskViews()).toEqual([view]);
        expect(authority.extensionRecord('child_run', 'run-1')).toMatchObject({
          revision: 6,
          record: chain[5],
        });
        expect(
          authority.extensionRecord('child_acceptance', 'run-1'),
        ).toMatchObject({ revision: 2, record: acceptance(refs, 'consumed') });
      },
      { create: false },
    );
  });

  // The H4c kind gate is submission-only by construction: reopening and
  // rebuilding a persisted journal never re-runs it — if the gate ever
  // widened, an already-committed workflow record would read as an
  // admission failure on replay.
  //
  // 日本語
  // H4c の種別ゲートは構造上「投入時のみ」に効く: 永続化済みジャーナルを再オープン・再構築する
  // 際には決して再実行されない — もしゲートの適用範囲が広がれば、コミット済みの workflow
  // レコードがリプレイ時に受け入れ失敗として読まれてしまう。
  // 【推測】「広がる」はゲートがリプレイ時にも適用されるようになることを指すと思われる。
  // 【補足】このテストはフラグでゲートを狭め、新規投入は拒否されるが既存レコードは
  // 稼働中・再オープン後ともに読める（タスクが投影され続ける）ことを確認する。
  it('keeps a committed workflow child readable after the workflow kind gate narrows', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = workflowLife(refs);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('run-1:1'),
        { domain: 'child_run', record: chain[0] },
        TRUSTED,
      );
      expect(authority.taskViews()).toMatchObject([{ kind: 'workflow' }]);
      // The gate narrows while the Session stays open: a new workflow
      // submission is refused on sight, and the persisted record still
      // projects its task. The refusal is this test's control that the
      // flag narrows anything at all — without the flag the same commit is
      // answered by the revision chain instead — so it must stay asserted;
      // the narrowed reopen below is what fails if replay re-ran the gate.
      // 日本語
      // セッションを開いたままゲートが狭まる: 新しい workflow の投入は即座に拒否され、永続化済み
      // レコードは引き続きタスクを投影する。この拒否は「フラグが実際に何かを狭めている」ことの
      // 対照確認であり — フラグが無ければ同じコミットはリビジョンチェーン側で応答される —
      // だからアサートを残しておく必要がある。リプレイがゲートを再実行していれば失敗するのは、
      // 下の狭められた状態での再オープンの方である。
      enablement.workflowNarrowed = true;
      try {
        await expect(
          authority.commitExtensionRecord(
            command('run-2:1'),
            { domain: 'child_run', record: chain[0] },
            TRUSTED,
          ),
        ).rejects.toThrow('not enabled for submission');
        expect(authority.taskViews()).toMatchObject([{ kind: 'workflow' }]);
      } finally {
        enablement.workflowNarrowed = false;
      }
    });
    // The gate holds onto nobody's durable record: a fresh authority
    // rebuilding this journal from committed bytes walks through replay
    // untouched, no matter how it updates its gate.
    // 日本語
    // ゲートは誰の永続レコードも縛らない: コミット済みのバイト列からこのジャーナルを再構築する
    // 新しい authority は、ゲートがどう更新されていようとリプレイをそのまま通過する。
    enablement.workflowNarrowed = true;
    try {
      await withAuthority(
        harness,
        async (authority) => {
          expect(authority.taskViews()).toMatchObject([{ kind: 'workflow' }]);
        },
        { create: false },
      );
    } finally {
      enablement.workflowNarrowed = false;
    }
  });

  // 【補足】workflow 子にも子セッションのコミット規則（rootSessionId、受領より先の accepted 禁止、
  // スコープ一致）がそのまま適用されることを検証する。
  it('binds a workflow child to the child Session commit rules', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const chain = workflowLife(refs);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('run-1:1'),
          {
            domain: 'child_run',
            record: { ...chain[0], rootSessionId: 'session-other' },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'rootSessionId must be this Session for a first-level child',
      );
      await settleChild(harness, authority, chain);
      await expect(
        authority.commitExtensionRecord(
          command('run-1:5'),
          { domain: 'child_run', record: chain[4] },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'reaches accepted or consumed only with its acceptance record',
      );
      await expect(
        authority.commitExtensionRecord(
          command('accept-1:1'),
          {
            domain: 'child_acceptance',
            record: acceptance(refs, 'accepted', { parentScopeId: 'scope-x' }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('must match its child run scope and result version');
      expect(await publishedBodies(harness, 'child_run')).toBe(4);
      expect(await publishedBodies(harness, 'child_acceptance')).toBe(0);
    });
  });
});
