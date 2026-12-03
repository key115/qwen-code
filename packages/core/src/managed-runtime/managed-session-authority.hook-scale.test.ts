/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hook 実行（hook_execution）が大量に蓄積したセッションでも
// LocalManagedSessionAuthority が性能・正しさを保つことを検証するスケールテスト。
//   - 受け入れ判定が履歴全体を毎回再検証しない（索引で判定する）こと
//   - 再オープン時に各リソースを 1 回ずつ、並行数に上限を付けて読むこと
//   - 索引化された履歴からも onceKey 消費・ordinal 重複・定義ダイジェスト衝突を拒否できること
//   - 共有／後発リソースが欠落・破損していればオープンを拒否し、読み込みを残さないこと
//   - retainVerifiedResources / takeVerifiedExtensionResources() の受け渡し
// 基本的な規則は managed-session-authority.hook.test.ts。retainVerifiedResources の実運用の
// 呼び出し元は packages/cli/src/serve/hosted-harness-session/session-open.ts。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import type { HookExecution, HookRegistration } from './managed-hook-record.js';

// Counts the checks of a Hook execution body made through this module's
// exports: parses, and start and successor checks. An admission check that
// reads the Session's whole history repeats them.
//
// 日本語
// このモジュールのエクスポート経由で行われる Hook 実行本体の検査（解析、開始判定、後継判定）
// の回数を数える。セッションの全履歴を読み直すような受け入れ検査をすると、この回数が繰り返し増える。
// 【補足】vi.mock のファクトリはモジュール読み込み時（テスト実行前）に巻き上げ（hoist）られて実行
// されるため、そこから参照するカウンタも vi.hoisted() で同じタイミングに作る必要がある。
// importOriginal で本物の実装を取得し、3 つの関数だけをカウント付きのラッパーに差し替えている。
const parsed = vi.hoisted(() => ({ executions: 0 }));
vi.mock('./managed-hook-record.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-hook-record.js')>();
  return {
    ...actual,
    parseHookExecution: (value: unknown) => {
      parsed.executions++;
      return actual.parseHookExecution(value);
    },
    isHookExecutionStart: (value: unknown) => {
      parsed.executions++;
      return actual.isHookExecutionStart(value);
    },
    isHookExecutionSuccessor: (previous: unknown, next: unknown) => {
      parsed.executions++;
      return actual.isHookExecutionSuccessor(previous, next);
    },
  };
});

// 【補足】一時ディレクトリ、セッションキー、コミット主体、契約フィクスチャのテンプレート。
const directories: string[] = [];
const sessionKey = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: '550e8400-e29b-41d4-a716-446655440002',
};
const actor = { class: 'trusted_entry' } as const;
const templates = JSON.parse(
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

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/**
 * A Session with a settled catalog registration. Its resource reads can be
 * counted or failed by resource ID.
 *
 * 日本語
 * カタログ登録が settled 済みのセッションを用意する。リソースの読み込みは、リソース ID ごとに
 * 数えたり失敗させたりできる。
 * 【補足】resources は本物の LocalManagedSessionResourceStore を包んだ計測用ストアで、
 *   - reads: 読んだリソース ID の記録、failing: 読み込みを失敗させる ID の集合、
 *   - io.inFlight / io.peak: 同時読み込み数とその最大値、io.delayMs / io.slow: 人工的な遅延
 * を持つ。戻り値の settle(index) は実行 index を intent → running → settled の 3 リビジョンで
 * コミットし、最初のリビジョン（受け入れ判定）時の検査回数を返す。
 * get authority() はゲッター（Java の getter メソッドに相当）で、reopen 後の最新の authority を返す。
 */
async function history() {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-hook-scale-'));
  directories.push(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(
    root,
    'chats',
    `${sessionKey.sessionId}.jsonl`,
  );
  await mkdir(runtimeBaseDir, { recursive: true });
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  const local = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const reads: string[] = [];
  const failing = new Set<string>();
  const io = {
    inFlight: 0,
    peak: 0,
    delayMs: 0,
    slow: new Map<string, number>(),
  };
  const resources: ManagedSessionResourceStore = {
    publish: (kind, bytes) => local.publish(kind, bytes),
    read: async (ref) => {
      reads.push(ref.resourceId);
      if (failing.has(ref.resourceId))
        throw new Error(`resource ${ref.resourceId} is unavailable`);
      io.inFlight++;
      io.peak = Math.max(io.peak, io.inFlight);
      try {
        const delay = io.slow.get(ref.resourceId) ?? io.delayMs;
        if (delay > 0)
          await new Promise((resolve) => setTimeout(resolve, delay));
        return await local.read(ref);
      } finally {
        io.inFlight--;
      }
    },
  };
  let lease: SessionWriterLease | undefined;
  const release = async () => {
    await lease?.release();
    lease = undefined;
  };
  // 【補足】既存リースを解放してから新たに取得し、authority を開く。retainVerifiedResources=true なら
  // オープン時に検証したリソースを保持させ、後で takeVerifiedExtensionResources() で受け取れる。
  const open = async (create = false, retainVerifiedResources = false) => {
    await release();
    lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    try {
      return await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: '/workspace',
        version: 'test',
        resources,
        ...(retainVerifiedResources ? { retainVerifiedResources } : {}),
        ...(create
          ? {
              create: {
                definitionRef: await local.publish(
                  'definition',
                  Buffer.from('{}'),
                ),
                rootSnapshotRef: await local.publish('root', Buffer.from('{}')),
                createdBy: 'daemon',
              },
            }
          : {}),
      });
    } catch (error) {
      await release();
      throw error;
    }
  };
  // 【補足】新規セッションを作成し、commit は連番の commandId で拡張レコードをコミットするヘルパー。
  let authority = await open(true);
  let commands = 0;
  const commit = (domain: string, record: unknown) =>
    authority.commitExtensionRecord(
      {
        operation: 'commitHookRecord',
        commandId: `command-${commands++}`,
        sessionKey,
        contentDigest: 'd'.repeat(64),
      },
      { domain: domain as 'hook_execution', record },
      actor,
    );
  const catalog = await local.publish(
    'managed-hook-catalog',
    Buffer.from('{}'),
  );
  for (const state of ['admitted', 'running', 'settled'] as const)
    await commit('hook_registration', {
      ...templates.hook_registration,
      catalogRef: catalog,
      run: { ...templates.hook_registration.run, state },
    });
  let plan: ManagedSessionDurableRef = catalog;
  /**
   * Execution `index` is ordinal `index % 4` of occurrence `index / 4`,
   * which shares one plan; odd executions consume a once key. Each settles
   * through three revisions, the last naming its result.
   *
   * 日本語
   * 実行 `index` は occurrence `index / 4` の ordinal `index % 4` であり、同じ occurrence の
   * 実行は 1 つのプランを共有する。奇数番目の実行は once キーを消費する。各実行は 3 リビジョンで
   * 決着し、最後のリビジョンが結果を指す。
   * 【補足】`satisfies HookExecution` は「型を HookExecution に広げずに、適合だけを検査する」
   * TypeScript 4.9 以降の構文（Java には直接の対応物がない）。
   */
  const execution = (index: number, input: ManagedSessionDurableRef) => {
    const id = `execution-${index}`;
    return {
      ...templates.hook_execution,
      hookExecutionId: id,
      occurrenceId: `occurrence-${Math.floor(index / 4)}`,
      ordinal: index % 4,
      planRef: plan,
      inputRef: input,
      onceKey: index % 2 === 1 ? `once-${index}` : null,
      run: { ...templates.hook_execution.run, effectId: id },
    } satisfies HookExecution;
  };
  // 【補足】occurrence の先頭（index % 4 === 0）で新しいプランを公開し、入力を公開して 3 リビジョンを
  // コミットする。parsed.executions を 0 に戻してから最初のコミットを行い、その検査回数を返す。
  const settle = async (index: number) => {
    if (index % 4 === 0)
      plan = await local.publish(
        'managed-hook-plan',
        Buffer.from(JSON.stringify({ index })),
      );
    const intent = execution(
      index,
      await local.publish('managed-hook-input', Buffer.from(`{"i":${index}}`)),
    );
    parsed.executions = 0;
    await commit('hook_execution', intent);
    const admission = parsed.executions;
    await commit('hook_execution', {
      ...intent,
      run: { ...intent.run, state: 'running', execution: 'dispatch_started' },
    });
    await commit('hook_execution', {
      ...intent,
      resultRef: await local.publish(
        'managed-hook-result',
        Buffer.from(`{"r":${index}}`),
      ),
      run: { ...intent.run, state: 'settled', execution: 'settled' },
    });
    return admission;
  };
  return {
    local,
    reads,
    failing,
    io,
    settle,
    commit,
    execution: (index: number) => execution(index, catalog),
    get authority() {
      return authority;
    },
    reopen: async (retainVerifiedResources = false) => {
      authority = await open(false, retainVerifiedResources);
      return authority;
    },
    release,
  };
}

// 【補足】34 件の実行（= 102 リビジョン、32 件のリプレイ窓を超える）を積み上げても、受け入れ時の
// 検査回数が履歴の長さに比例して増えない（index 9 と最後の 33 で同じ）こと、
// 再オープン時に各リソースを重複なく 1 回ずつ読み、同時読み込み数と検査回数に上限があることを検証する。
it('admits a Hook execution without validating the history it accumulated', async () => {
  const session = await history();
  try {
    // Crosses the 32-revision replay window and ends at ordinal 1.
    // 32 リビジョンのリプレイ窓をまたぎ、ordinal 1 で終わる。
    const executions = 34;
    let early = 0;
    for (let index = 0; index < executions; index++) {
      const admission = await session.settle(index);
      // Equal modulo 4: ordinal 1 beside a committed sibling, with a once key.
      // 4 を法として等しい: コミット済みの兄弟の横にある ordinal 1 で、once キーを持つ（同条件で比較）。
      if (index === 9) early = admission;
      if (index === executions - 1) expect(admission).toBe(early);
    }
    expect(early).toBeGreaterThan(0);

    // Reopening replays every revision once and reads every resource once.
    // 再オープンは各リビジョンを 1 回ずつリプレイし、各リソースを 1 回ずつ読む。
    session.reads.length = 0;
    session.io.peak = 0;
    parsed.executions = 0;
    const reopened = await session.reopen();
    expect(reopened.extensionRecordsInDomain('hook_execution')).toHaveLength(
      executions,
    );
    expect(session.reads.length).toBe(new Set(session.reads).size);
    // Each execution has 3 revisions, 1 input and 1 result; each occurrence
    // has a plan, plus the catalog and 3 registration revisions.
    // 日本語
    // 各実行は 3 リビジョン・1 入力・1 結果を持ち、各 occurrence は 1 プランを持つ。
    // さらにカタログと 3 つの登録リビジョンが加わる。
    expect(session.reads.length).toBe(
      executions * 5 + Math.ceil(executions / 4) + 4,
    );
    // A window of 32 revisions, each reading its record and then at most
    // three resources at once; an unbounded one reads hundreds here.
    // 日本語
    // 32 リビジョンの窓で、各リビジョンはレコードを読み、その後最大 3 つのリソースを同時に読む。
    // 上限が無いと、ここでは数百件を同時に読んでしまう。
    expect(session.io.peak).toBeLessThanOrEqual(32 * 3);
    // A bounded number per revision; reading the history at each admission
    // takes several thousand here.
    // 日本語
    // リビジョンあたりの検査回数は有界。受け入れのたびに履歴を読むと、ここでは数千回になる。
    expect(parsed.executions).toBeLessThanOrEqual(executions * 3 * 4);
  } finally {
    await session.release();
  }
});

// 【補足】40 件の実行を積んだ後、稼働中（live=true）と再オープン後（live=false）の両方で、
// 索引から次の拒否が行えることを検証する: 最古の onceKey の再利用、既存 occurrence での
// ordinal 重複・イベント名変更・プラン変更・登録の差し替え、定義ダイジェストの衝突。
// さらに、1 つのコマンド ID は 1 つのレコードしか開けないことも確認する。
it('refuses consumed once keys, taken ordinals and a moved occurrence from an indexed history', async () => {
  const session = await history();
  try {
    for (let index = 0; index < 40; index++) await session.settle(index);
    const { planRef } = session.authority.extensionRecord(
      'hook_execution',
      'execution-0',
    )!.record as HookExecution;
    // A replacement catalog, which new occurrences bind to.
    // 差し替え用のカタログ。新しい occurrence はこちらに結合する。
    const replaced = {
      ...templates.hook_registration.run.definition!,
      definitionId: 'catalog-2',
    };
    for (const state of ['admitted', 'running', 'settled'] as const)
      await session.commit('hook_registration', {
        ...templates.hook_registration,
        registrationId: 'registration-2',
        catalogId: 'catalog-2',
        catalogRef: session.execution(0).inputRef,
        run: {
          ...templates.hook_registration.run,
          state,
          effectId: 'registration-2',
          definition: replaced,
        },
      });
    for (const live of [true, false]) {
      if (!live) await session.reopen();
      // The oldest once key, not only a recent one, stays consumed.
      // 最近のものだけでなく、最古の once キーも消費済みのまま保たれる。
      await expect(
        session.commit('hook_execution', {
          ...session.execution(1000),
          onceKey: 'once-1',
        }),
      ).rejects.toThrow('onceKey is already consumed');
      for (const patch of [
        { occurrenceId: 'occurrence-0', ordinal: 2, planRef },
        {
          occurrenceId: 'occurrence-0',
          ordinal: 7,
          planRef,
          eventName: 'AfterTool',
        },
        {
          occurrenceId: 'occurrence-0',
          ordinal: 7,
          planRef: session.execution(0).inputRef,
        },
        // An existing occurrence keeps its registration.
        // 既存の occurrence はその登録を保持し続ける（別登録への付け替えは不可）。
        {
          occurrenceId: 'occurrence-0',
          ordinal: 7,
          planRef,
          registrationId: 'registration-2',
          run: { ...session.execution(1000).run, definition: replaced },
        },
      ])
        await expect(
          session.commit('hook_execution', {
            ...session.execution(1000),
            ...patch,
          }),
        ).rejects.toThrow('unique ordinals');
      await expect(
        session.commit('hook_registration', {
          ...templates.hook_registration,
          registrationId: `conflicting-${live}`,
          catalogRef: session.execution(0).inputRef,
          run: {
            ...templates.hook_registration.run,
            effectId: `conflicting-${live}`,
            definition: {
              ...templates.hook_registration.run.definition!,
              definitionDigest: 'c'.repeat(64),
            },
          },
        }),
      ).rejects.toThrow('two definition digests');
    }
    // A command opens one record only, also after a reopen.
    // 1 つのコマンドが開けるレコードは 1 つだけ。再オープン後も同様。
    await expect(
      session.authority.commitExtensionRecord(
        {
          operation: 'other',
          commandId: 'command-3',
          sessionKey,
          contentDigest: 'e'.repeat(64),
        },
        { domain: 'hook_execution', record: session.execution(2000) },
        actor,
      ),
    ).rejects.toThrow('command command-3 already opened hook_execution record');
    await session.settle(1000);
    expect(
      session.authority.extensionRecord('hook_execution', 'execution-1000')
        ?.revision,
    ).toBe(3);
  } finally {
    await session.release();
  }
});

// 【補足】多数のリビジョンが共有するプランや、最後のリビジョンだけが指す結果が読めない場合、
// 再オープンが拒否され、その時点で実行中の読み込みが残らない（inFlight 0）ことを検証する。
// さらに、同じ長さで内容を改ざんするとダイジェスト不一致、削除すると 'not present' で拒否される。
it('still refuses a reopen when a shared or late resource is missing or corrupt', async () => {
  const session = await history();
  try {
    for (let index = 0; index < 12; index++) await session.settle(index);
    const record = (id: string) =>
      session.authority.extensionRecord('hook_execution', id)!
        .record as HookExecution;
    const plan = record('execution-5').planRef;
    const result = record('execution-11').resultRef!;
    await session.release();
    // A plan that every revision of four executions names, and a result
    // that only the last revision of the last execution names.
    // Other reads are slow, so some are still running when the replay meets
    // the failure; none may outlive the refused open.
    // 日本語
    // 4 つの実行の全リビジョンが指すプランと、最後の実行の最後のリビジョンだけが指す結果。
    // 他の読み込みは遅くしてあるので、リプレイが失敗に遭遇した時点でまだ実行中のものがある。
    // それらのどれも、拒否されたオープンより長く生き残ってはならない。
    session.io.delayMs = 20;
    for (const ref of [plan, result]) {
      session.failing.add(ref.resourceId);
      await expect(session.reopen()).rejects.toThrow(
        `resource ${ref.resourceId} is unavailable`,
      );
      expect(session.io.inFlight).toBe(0);
      session.failing.delete(ref.resourceId);
    }
    session.io.delayMs = 0;
    // Only the failing revision's other reference is slow.
    // 失敗するリビジョンのもう一方の参照だけを遅くする。
    session.failing.add(plan.resourceId);
    session.io.slow.set(record('execution-4').inputRef.resourceId, 100);
    await expect(session.reopen()).rejects.toThrow('is unavailable');
    expect(session.io.inFlight).toBe(0);
    session.failing.delete(plan.resourceId);
    session.io.slow.clear();
    const file = path.join(
      session.local.sessionRoot,
      plan.kind,
      plan.resourceId,
    );
    // The same length, so only the digest tells it apart.
    // 同じ長さなので、違いを見分けられるのはダイジェストだけ。
    await writeFile(file, '{"index":5}');
    await expect(session.reopen()).rejects.toThrow(
      'does not match its recorded digest',
    );
    await rm(file);
    await expect(session.reopen()).rejects.toThrow('not present');
  } finally {
    await session.release();
  }
});

// 【補足】retainVerifiedResources 指定時のみ、オープン時に検証したリソースが保持され、
// takeVerifiedExtensionResources() で 1 度だけ受け取れる（2 回目は空）ことを検証する。
// 指定なしでは何も保持されない。読み込み数は 8 実行 × 5 + プラン 2 + カタログと登録 4。
it('keeps what opening verified only until a caller takes it', async () => {
  const session = await history();
  try {
    for (let index = 0; index < 8; index++) await session.settle(index);
    const reopened = await session.reopen();
    expect((await reopened.takeVerifiedExtensionResources()).size).toBe(0);
    session.reads.length = 0;
    const retained = await session.reopen(true);
    // Everything opening read, and nothing else.
    // オープン時に読んだものすべてで、それ以外は含まない。
    expect(
      [...(await retained.takeVerifiedExtensionResources()).keys()].sort(),
    ).toEqual([...new Set(session.reads)].sort());
    expect(session.reads).toHaveLength(8 * 5 + 2 + 4);
    expect((await retained.takeVerifiedExtensionResources()).size).toBe(0);
  } finally {
    await session.release();
  }
});

// 【補足】索引化してもコミット時のリソース検査は省略されないことを検証する: 一度コミットで
// 参照したリソースが後で消えると、それを参照する次のコミットは拒否される。
it('reads a committed reference again at each commit, as before', async () => {
  const session = await history();
  try {
    await session.settle(0);
    const input = await session.local.publish(
      'managed-hook-input',
      Buffer.from('{"lost":true}'),
    );
    await session.commit('hook_execution', {
      ...session.execution(1),
      inputRef: input,
    });
    // A resource lost after one commit refuses the next that names it.
    // あるコミットの後に失われたリソースは、それを指す次のコミットを拒否させる。
    await rm(
      path.join(session.local.sessionRoot, input.kind, input.resourceId),
    );
    await expect(
      session.commit('hook_execution', {
        ...session.execution(2),
        inputRef: input,
      }),
    ).rejects.toThrow('not present');
  } finally {
    await session.release();
  }
});

// 【補足】同じリソース ID を異なる記述（schemaVersion 違い）で参照するレコードがある場合、
// 再オープン時に ID だけで重複除去せず、記述ごとにストアへ判定させる（その ID を 2 回読む）
// ことを検証する。
it('lets the store judge a reopened reference that describes a verified ID differently', async () => {
  const session = await history();
  try {
    await session.settle(0);
    const input = await session.local.publish(
      'managed-hook-input',
      Buffer.from('{"shared":true}'),
    );
    await session.commit('hook_execution', {
      ...session.execution(1),
      inputRef: input,
    });
    // The local store reads no schema version, so it accepts this one.
    // ローカルストアはスキーマバージョンを読まないので、これを受け入れる。
    await session.commit('hook_execution', {
      ...session.execution(2),
      inputRef: { ...input, schemaVersion: 2 },
    });
    session.reads.length = 0;
    const reopened = await session.reopen();
    expect(reopened.extensionRecordsInDomain('hook_execution')).toHaveLength(3);
    expect(session.reads.filter((id) => id === input.resourceId)).toHaveLength(
      2,
    );
  } finally {
    await session.release();
  }
});
