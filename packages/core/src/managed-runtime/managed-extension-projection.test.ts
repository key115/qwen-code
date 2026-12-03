/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-extension-projection.ts（拡張レコードの実行状態から
// 公開用タスクビューを導出する「投影（projection）」）と managed-extension-record.ts の契約テスト。
// Java 側（managed-agent-server）と共有する契約フィクスチャ
// contracts/managed-extension-projection-v1.fixtures.json を読み込み、TypeScript 実装が
// 同じ入力に対して同じタスク ID・開始判定・タスクビュー・Broker 実行状態の解釈を返すことを
// ケースごとに（it.each で）検証する。どちらかの実装だけが変わると片方のテストが落ちる仕組み。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  MANAGED_EXTENSION_DELIVERY_TARGETS,
  MANAGED_EXTENSION_STATE_LINES,
  isExtensionRunStart,
  isExtensionRunSuccessor,
  isMonitorRunStart,
  parseExtensionRun,
} from './managed-extension-record.js';
import {
  MANAGED_EXTENSION_RECORD_BODIES,
  MANAGED_TASK_KINDS,
  MANAGED_TASK_RUNTIME_STATES,
  MANAGED_TASK_STATES,
  extensionExecutionOf,
  isExtensionDeliveryPending,
  managedExtensionRecordKey,
  managedChildTaskId,
  managedTaskId,
  projectManagedTask,
  type ManagedRuntimeExecutionView,
  type ManagedTaskProjection,
} from './managed-extension-projection.js';
import {
  MANAGED_SESSION_ENABLED_DOMAINS,
  MANAGED_SESSION_ENVELOPE_DOMAINS,
  type ManagedSessionDomain,
} from './managed-session-records.js';

// 【補足】フィクスチャ JSON の形を表す型。JSON.parse の戻り値は any 相当なので、
// `as FixtureSuite` で型を付けて以降のテストで型チェックを効かせる（実行時の検証ではない点に注意）。
// Revision は 1 回分のレコード改訂: 発生時刻・run（実行状態）・期待されるビュー・配信待ちかどうか。
interface Revision {
  readonly occurredAt: number;
  readonly run: unknown;
  readonly view: ManagedTaskProjection;
  readonly deliveryPending: boolean;
  readonly stopRequested?: boolean;
}

interface FixtureSuite {
  readonly contractVersion: 1;
  // child_run's entry is the per-kind map the body dispatches on.
  // child_run のエントリは、本体が分岐に使う「kind ごとのマップ」になっている。
  readonly recordBodies: Record<
    string,
    string | null | Record<string, string | null>
  >;
  /** The bodies H6 added to the projection contract after H4. （H4 の後、H6 で投影契約に追加された本体） */
  readonly additionalRecordBodies: Record<string, string | null>;
  readonly taskStates: readonly string[];
  readonly pendingDeliveryStates: readonly string[];
  readonly runtimeStates: readonly string[];
  readonly taskKinds: readonly string[];
  readonly taskIdCases: ReadonlyArray<{
    readonly id: string;
    readonly sessionId: string;
    readonly domain: ManagedSessionDomain;
    readonly recordId: string;
    readonly recordKey: string;
    readonly taskId: string;
  }>;
  readonly runStartCases: ReadonlyArray<{
    readonly id: string;
    readonly valid: boolean;
    readonly run: unknown;
  }>;
  readonly monitorRunStartCases: ReadonlyArray<{
    readonly id: string;
    readonly valid: boolean;
    readonly monitorRun: unknown;
  }>;
  readonly viewCases: ReadonlyArray<
    { readonly id: string } & Omit<Revision, 'view'> & {
        readonly view: ManagedTaskProjection;
      }
  >;
  readonly historyCases: ReadonlyArray<{
    readonly id: string;
    readonly revisions: readonly Revision[];
  }>;
  readonly brokerExecutionCases: ReadonlyArray<{
    readonly id: string;
    readonly state: string;
    readonly executionStatus: string | null;
    readonly dispatchGeneration: number;
    readonly execution: string;
    readonly inspection: ManagedRuntimeExecutionView;
    readonly harnessExecution: string;
  }>;
}

// 【補足】ESM では __dirname が無いため、import.meta.url → fileURLToPath → path.dirname で
// このテストファイルのディレクトリを求めてフィクスチャのパスを組み立てている。
const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'contracts',
      'managed-extension-projection-v1.fixtures.json',
    ),
    'utf8',
  ),
) as FixtureSuite;

describe('managed-extension-projection/1 fixtures', () => {
  // 【補足】hosted_harness_release（Store が所有するハーネスのリリース受領記録）は
  // 呼び出し側から扱えないこと（本体登録にも、有効ドメインにも、エンベロープドメインにも含まれない）を検証する。
  it('keeps Store-owned Harness release receipts unavailable to callers', () => {
    expect(MANAGED_EXTENSION_RECORD_BODIES).not.toHaveProperty(
      'hosted_harness_release',
    );
    expect(MANAGED_SESSION_ENABLED_DOMAINS).not.toContain(
      'hosted_harness_release',
    );
    expect(MANAGED_SESSION_ENVELOPE_DOMAINS).not.toContain(
      'hosted_harness_release',
    );
  });

  // 【補足】レコード本体ごとのタスク種別、タスク状態、ランタイム状態、タスク種別一覧、
  // 「配信待ち（pending delivery）」とみなされる配信状態の集合が、フィクスチャと完全一致することを検証する。
  // 配信状態は全ターゲット × 全状態の組み合わせで run を作り、isExtensionDeliveryPending() で判定して集める。
  it('pins the record bodies, task states and outbox states', () => {
    expect(fixtures.contractVersion).toBe(1);
    expect(
      Object.fromEntries(
        Object.entries(MANAGED_EXTENSION_RECORD_BODIES).map(
          ([domain, body]) => [
            domain,
            // child_run's task kind follows the body's own kind; every other
            // body is a constant or projects no task at all. The probing
            // record carries managed identity field names, so a mapping
            // that regressed into reading one cannot answer constant-by-luck.
            //
            // 日本語
            // child_run のタスク種別は本体自身の kind に従う。それ以外の本体は定数を返すか、
            // タスクをまったく投影しない。探査用レコードには管理用の識別子フィールド名を入れてあるので、
            // 誤ってそれらを読むように退行したマッピングが「たまたま定数と一致」して通ることはない。
            domain === 'child_run'
              ? {
                  shell: body?.taskKindOf({ kind: 'shell' }),
                  child_agent: body?.taskKindOf({ kind: 'child_agent' }),
                  workflow: body?.taskKindOf({ kind: 'workflow' }),
                }
              : body?.taskKindOf({
                  configurationId: 'probe',
                  registrationId: 'probe',
                  occurrenceId: 'probe',
                  serverId: 'probe',
                }),
          ],
        ),
      ),
    ).toEqual({
      ...fixtures.recordBodies,
      ...fixtures.additionalRecordBodies,
    });
    expect([...MANAGED_TASK_STATES]).toEqual(fixtures.taskStates);
    expect([...MANAGED_TASK_RUNTIME_STATES].sort()).toEqual(
      fixtures.runtimeStates,
    );
    expect([...MANAGED_TASK_KINDS].sort()).toEqual(fixtures.taskKinds);
    const pending = new Set<string>();
    for (const [target, states] of Object.entries(
      MANAGED_EXTENSION_DELIVERY_TARGETS,
    )) {
      for (const state of states) {
        const run = parseExtensionRun({
          state: 'settled',
          reason: null,
          definition: null,
          executionCallId: null,
          effectId: null,
          dispatchId: null,
          deliveryId: target === 'channel' ? 'delivery-1' : null,
          execution: null,
          runtime: null,
          delivery: { target, state },
        });
        if (isExtensionDeliveryPending(run)) pending.add(state);
      }
    }
    expect([...pending].sort()).toEqual(fixtures.pendingDeliveryStates);
  });

  // 【補足】有効ドメインが「本体を持つもの」と「エンベロープ経由のもの」にちょうど二分されることを検証する。
  it('partitions the enabled domains between the bodies and the envelope list', () => {
    // Every enabled domain commits either through the envelope path (the
    // list) or through a Stage H body. monitor_run is enabled AND carries
    // a body, so the body check excludes it — the partition still stands
    // over the enabled names only (#13930 R1-44).
    //
    // 日本語
    // 有効なドメインはすべて、エンベロープ経路（一覧）か Stage H の本体のどちらかでコミットされる。
    // monitor_run は有効でかつ本体も持つので、本体チェックで除外される。
    // それでも有効なドメイン名に限ってみれば分割は成り立つ（#13930 R1-44）。
    const bodied = new Set(Object.keys(MANAGED_EXTENSION_RECORD_BODIES));
    expect(
      MANAGED_SESSION_ENABLED_DOMAINS.filter((domain) => !bodied.has(domain)),
    ).toEqual(MANAGED_SESSION_ENVELOPE_DOMAINS);
  });

  // 【補足】本体を持つドメインがエンベロープ一覧にも載っている不整合な構成では、
  // managed-extension-projection.ts のモジュール読み込み自体が失敗する（安全装置）ことを検証する。
  // vi.resetModules() でモジュールキャッシュを捨て、vi.doMock() で managed-session-records.js を
  // 差し替えてから動的 import する。finally で必ずモックを外し、他テストへの影響を防ぐ。
  it('refuses to load over a body registered for an envelope domain', async () => {
    // The tripwire runs once, at module load, over the real registry, so
    // the test rebuilds the module graph around a registry whose envelope
    // list names a body-bearing domain.
    //
    // 日本語
    // この仕掛け（tripwire）はモジュール読み込み時に実際のレジストリに対して 1 度だけ動くので、
    // テストでは「エンベロープ一覧に本体を持つドメインが含まれる」レジストリでモジュールグラフを組み直す。
    vi.resetModules();
    vi.doMock('./managed-session-records.js', async () => {
      const actual = await vi.importActual<
        typeof import('./managed-session-records.js')
      >('./managed-session-records.js');
      return {
        ...actual,
        MANAGED_SESSION_ENVELOPE_DOMAINS: [
          ...actual.MANAGED_SESSION_ENVELOPE_DOMAINS,
          'monitor_run',
        ],
      };
    });
    try {
      await expect(import('./managed-extension-projection.js')).rejects.toThrow(
        /stay out of the envelope/,
      );
    } finally {
      vi.doUnmock('./managed-session-records.js');
      vi.resetModules();
    }
  });

  // 【補足】フィクスチャの各 *Cases 一覧について、一覧の顔ぶれが期待どおりであること、
  // 空でないこと、ケース ID が一覧内で重複しないことを検証する（フィクスチャ自体の健全性チェック）。
  it('keeps every case id unique', () => {
    const lists = Object.entries(fixtures).filter(([name]) =>
      name.endsWith('Cases'),
    );
    // The name set pins the lists the fixture must carry, so deleting one
    // or adding another is loud, and no replayed list may be empty (an
    // it.each over an empty list registers zero tests).
    //
    // 日本語
    // 名前の集合でフィクスチャが持つべき一覧を固定するので、一覧の削除や追加は必ず検出される。
    // また再生する一覧は空であってはならない（空の一覧に対する it.each はテストを 1 件も登録しない）。
    expect(lists.map(([name]) => name).sort()).toEqual([
      'brokerExecutionCases',
      'historyCases',
      'monitorChainCases',
      'monitorChainRejectCases',
      'monitorRunStartCases',
      'runStartCases',
      'taskIdCases',
      'viewCases',
    ]);
    for (const [, list] of lists) {
      const cases = list as ReadonlyArray<{ readonly id: string }>;
      expect(cases.length).toBeGreaterThan(0);
      const ids = cases.map((each) => each.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  // 【補足】以下の it.each はフィクスチャのケースを 1 件ずつテストとして登録する。`$id` はテスト名に
  // ケースの id を埋め込む vitest の書式。
  // taskIdCases: (セッション ID, ドメイン, レコード ID) → レコードキー → タスク ID の導出が Java と一致するか。
  it.each(fixtures.taskIdCases)('derives the task id: $id', (each) => {
    const key = managedExtensionRecordKey(
      each.sessionId,
      each.domain,
      each.recordId,
    );
    expect(key).toBe(each.recordKey);
    expect(managedTaskId(key)).toBe(each.taskId);
    if (each.domain === 'child_run') {
      expect(managedChildTaskId(each.sessionId, each.recordId)).toBe(
        each.taskId,
      );
    }
  });

  // 【補足】runStartCases: 実行状態（run）がレコードの正当な開始状態かの判定が一致するか。
  it.each(fixtures.runStartCases)('judges a run start: $id', (each) => {
    expect(isExtensionRunStart(each.run)).toBe(each.valid);
  });

  // 【補足】monitorRunStartCases: モニター実行の開始判定が、単体関数とレジストリ経由の両方で一致するか。
  it.each(fixtures.monitorRunStartCases)(
    'judges a monitor start: $id',
    (each) => {
      expect(isMonitorRunStart(each.monitorRun)).toBe(each.valid);
      expect(
        MANAGED_EXTENSION_RECORD_BODIES.monitor_run?.isStart(each.monitorRun),
      ).toBe(each.valid);
    },
  );

  // 【補足】viewCases: 前回ビューなし（null）の状態から 1 回分の改訂を投影したタスクビューと、
  // 配信待ち判定が期待どおりか。
  it.each(fixtures.viewCases)('projects one revision: $id', (each) => {
    const run = parseExtensionRun(each.run);
    expect(
      projectManagedTask(
        null,
        run,
        each.occurredAt,
        each.stopRequested ?? false,
      ),
    ).toEqual(each.view);
    expect(isExtensionDeliveryPending(run)).toBe(each.deliveryPending);
  });

  // 【補足】run の状態遷移表で後継状態を持たない（終端の）状態すべてについて、投影結果に
  // settledAt（確定時刻）が付き、runtimeState が null（ランタイムから切り離し）になることを検証する。
  it('settles and unbinds every run state whose line ends', () => {
    // The projection's terminal set is the run line's own: a run state
    // whose successors are empty must stamp `settledAt` and no runtime.
    // The execution proven to have ended carries the state, so only the
    // terminality of the line itself can force the runtime out — without
    // it the assertion short-circuits on `execution === null`.
    //
    // 日本語
    // 投影における終端状態の集合は、run の状態ライン自身の終端と同じである。後継が空の run 状態は
    // `settledAt` を刻み、ランタイムを持ってはならない。ここでは実行（execution）を「終了済み」と
    // 明示した run を使うので、ランタイムを外す理由になり得るのはライン自体の終端性だけになる。
    // そうしないと `execution === null` の分岐で判定が短絡し、終端性の検証にならない。
    for (const [state, successors] of Object.entries(
      MANAGED_EXTENSION_STATE_LINES.run.transitions,
    )) {
      if (successors.length > 0) continue;
      const run = parseExtensionRun({
        state,
        reason: null,
        definition: null,
        executionCallId: 'call-1',
        effectId: null,
        dispatchId: null,
        deliveryId: null,
        execution: 'settled',
        runtime: null,
        delivery: null,
      });
      const view = projectManagedTask(null, run, 1_000);
      expect(view.settledAt).not.toBeNull();
      expect(view.runtimeState).toBeNull();
    }
  });

  // 【補足】historyCases: 改訂の連続（履歴）を順に投影し、各改訂が前の run の正当な後継であること、
  // 各時点のビューが期待どおりで、ビューのキー集合が増減していないことを検証する。
  // previous（前回のビュー）を引き継ぐことで、createdAt / startedAt などの保持も確認できる。
  it.each(fixtures.historyCases)('projects a history: $id', (each) => {
    const [first, ...later] = each.revisions;
    expect(isExtensionRunStart(first.run)).toBe(true);
    // The projection adds or drops no field: its own record components.
    // 投影はフィールドを追加も削除もしない（ビュー自身の構成要素だけを持つ）。
    const VIEW_KEYS = [
      'createdAt',
      'definitionRevision',
      'runtimeState',
      'settledAt',
      'startedAt',
      'state',
    ] as const;
    let previous: ManagedTaskProjection | null = null;
    let previousRun: unknown = null;
    for (const revision of [first, ...later]) {
      if (previousRun !== null) {
        expect(isExtensionRunSuccessor(previousRun, revision.run)).toBe(true);
      }
      const run = parseExtensionRun(revision.run);
      expect(Object.keys(revision.view).sort()).toEqual([...VIEW_KEYS]);
      const view = projectManagedTask(previous, run, revision.occurredAt);
      expect(view).toEqual(revision.view);
      expect(isExtensionDeliveryPending(run)).toBe(revision.deliveryPending);
      previous = view;
      previousRun = revision.run;
    }
  });

  // Java maps the Broker state; the Harness sees only what the Broker's HTTP
  // API reports for it, which the Broker's own contract test pins to these
  // cases.
  //
  // 日本語
  // Broker の状態をマッピングするのは Java 側である。ハーネス（TypeScript 側）が見るのは
  // Broker の HTTP API が報告する内容だけで、それは Broker 自身の契約テストがこれらのケースに固定している。
  it.each(fixtures.brokerExecutionCases)(
    'reads what the Broker reports for a $id execution',
    (each) => {
      expect(extensionExecutionOf(each.inspection)).toBe(each.harnessExecution);
    },
  );

  // The wire folds a claimed but unsent dispatch into `executing` and
  // carries no dispatch generation, so the record reading of Java diverges
  // from the wire reading in exactly these two cases.
  //
  // 日本語
  // ワイヤー形式は「確保済みだが未送信」のディスパッチを `executing` にまとめてしまい、
  // ディスパッチ世代（generation）も運ばない。そのため Java によるレコードの解釈と
  // ワイヤーの解釈がずれるのは、ちょうどこの 2 ケースだけである。
  it('reads the Broker as Java does except where the wire hides a claim or a generation', () => {
    expect(
      fixtures.brokerExecutionCases
        .filter((each) => each.harnessExecution !== each.execution)
        .map((each) => each.id),
    ).toEqual(['dispatching', 'settled-cancelled-unclaimed']);
  });
});
