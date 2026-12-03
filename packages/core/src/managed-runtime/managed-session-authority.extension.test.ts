/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Stage H 拡張レコード（主に monitor_run = 監視（ウォッチ）実行）を
// LocalManagedSessionAuthority.commitExtensionRecord() でコミットしたときの共通規則を検証する、
// 拡張レコード全般の中心的なテスト。主な検証内容:
//   - 契約フィクスチャ（contracts/managed-extension-projection-v1.fixtures.json）のチェーンを
//     Java 側（ManagedExtensionRecordStoreTest）と同じく受理／拒否し、同じタスク投影になること
//   - リビジョンチェーン（開始・後継）規則、形式不正・古い／他セッションのコマンドの事前拒否
//   - コマンド識別子・アクター・入力の検査がすべて本体公開「前」に行われること（孤立本体を残さない）
//   - 入力（input）と起床（wake）の同一トランザクションコミット、リプレイ、再オープン時の復元
// 被テスト本体: ./managed-session-authority.ts、投影: ./managed-extension-projection.ts、
// 操作許可: ./managed-operation-grant-gate.ts。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import {
  LocalManagedSessionAuthority,
  ManagedSessionConflictError,
  type ManagedSessionInputRequest,
} from './managed-session-authority.js';
import {
  MANAGED_EXTENSION_RECORD_BODIES,
  managedExtensionRecordKey,
  type ManagedTaskProjection,
} from './managed-extension-projection.js';
import { ManagedOperationGrantGate } from './managed-operation-grant-gate.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

const chainRules = vi.hoisted(() => ({ lenient: false }));

// Lets a test write revisions that do not chain, as a log written under
// looser rules would hold them.
//
// 日本語
// より緩い規則の下で書かれたログが保持しうるような、チェーンにならないリビジョンを
// テストが書けるようにする。
// 【補足】chainRules.lenient を true にすると monitor_run の isSuccessor（後継判定）が常に true を
// 返す。vi.hoisted() で作るのは、巻き上げられる vi.mock ファクトリから参照するため。
// なお MANAGED_EXTENSION_RECORD_BODIES は monitor_run だけを持つ形に差し替えられている点に注意。
vi.mock('./managed-extension-projection.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-extension-projection.js')>();
  const monitor = actual.MANAGED_EXTENSION_RECORD_BODIES.monitor_run!;
  return {
    ...actual,
    MANAGED_EXTENSION_RECORD_BODIES: {
      monitor_run: {
        ...monitor,
        isSuccessor: (previous: unknown, next: unknown) =>
          chainRules.lenient || monitor.isSuccessor(previous, next),
      },
    },
  };
});

// monitor_run is enabled by H3's slice (#13856), so this suite commits
// through the real gate with no per-test switch — no registered domain
// stays closed to refuse (#13930 R1-65).
//
// 日本語
// monitor_run は H3 のスライス（#13856）で有効化されているので、このスイートはテストごとの
// 切り替えスイッチなしに本物のゲートを通してコミットする — 拒否すべき未開放の登録ドメインは
// もう残っていない（#13930 R1-65）。

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  chainRules.lenient = false;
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
// createHarness は LIFE が参照する固定リソースも先に配置しておく（publishLifeRefs）。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-ext-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const harness: Harness = {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    now: 1_000,
  };
  await publishLifeRefs(harness);
  return harness;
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

// 【補足】ランタイム結合のダミー値。BINDING_2 はランタイム喪失後に再構築された別の結合。
const BINDING_1 = { runtimeBindingId: 'binding-1', generation: '1' };
const BINDING_2 = { runtimeBindingId: 'binding-2', generation: '2' };

function run(overrides: Record<string, unknown>) {
  return {
    state: 'admitted',
    reason: null,
    definition: null,
    executionCallId: 'call-monitor-1',
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: 'intent',
    runtime: null,
    delivery: null,
    ...overrides,
  };
}

// 【補足】monitor_run レコード本体の雛形。maxEvents / idleTimeoutMs / debounceMs は監視の上限・
// アイドルタイムアウト・デバウンス間隔、observationSequence / lastObservationRef は最新の観測、
// notifiedThrough は親へ通知済みの観測番号。
function monitor(
  runOverrides: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    monitorId: 'monitor-1',
    ownerScopeId: 'scope-main',
    commandRef: ref('args-monitor-1', 'managed-tool-args'),
    maxEvents: 100,
    idleTimeoutMs: 60_000,
    debounceMs: 1000,
    startReceiptRef: null,
    observationSequence: 0,
    lastObservationRef: null,
    notifiedThrough: 0,
    stopReason: null,
    outputRef: null,
    run: run(runOverrides),
    ...overrides,
  };
}

/** Content the constant LIFE refs describe, exactly as read() verifies. （定数 LIFE の参照が記述する内容。read() が検証するとおりの値） */
const REF_BYTES = Buffer.alloc(64, 0);
const REF_DIGEST = createHash('sha256').update(REF_BYTES).digest('hex');

function ref(resourceId: string, kind: string): ManagedSessionDurableRef {
  return {
    resourceId,
    kind,
    schemaVersion: 1,
    byteLength: REF_BYTES.byteLength,
    digest: REF_DIGEST,
  };
}

const RECEIPT_1 = ref('receipt-1', 'managed-runtime-receipt');
const RECEIPT_2 = ref('receipt-2', 'managed-runtime-receipt');
const OBSERVATION_1 = ref('observation-1', 'managed-monitor-observation');

/**
 * A watch that starts, observes once, loses its Runtime and is rebuilt —
 * the static chain main's suite composes from; the bytes each ref names
 * live in the store, seeded per harness, so commit-time closure reads
 * them back exactly as the closure rule demands.
 *
 * 日本語
 * 起動し、1 回観測し、ランタイムを失って再構築される監視 — main 側のスイートが組み立てに使う
 * 静的なチェーン。各参照が指すバイト列はハーネスごとにストアへ配置されるので、コミット時の
 * 閉包検査は閉包規則が要求するとおりにそれらを読み戻せる。
 * 【補足】7 リビジョン: admitted → dispatch_started → running（起動受領）→ 観測 1 →
 * recovery_blocked（runtime_lost）→ running（BINDING_2 で再構築、degraded と投影）→ cancelled。
 */
const LIFE = [
  monitor({}),
  monitor({ execution: 'dispatch_started', runtime: BINDING_1 }),
  monitor(
    { state: 'running', execution: 'running_attached', runtime: BINDING_1 },
    { startReceiptRef: RECEIPT_1 },
  ),
  monitor(
    { state: 'running', execution: 'running_attached', runtime: BINDING_1 },
    {
      startReceiptRef: RECEIPT_1,
      observationSequence: 1,
      lastObservationRef: OBSERVATION_1,
    },
  ),
  monitor(
    {
      state: 'recovery_blocked',
      reason: 'runtime_lost',
      execution: 'outcome_unknown',
      runtime: BINDING_1,
    },
    {
      startReceiptRef: RECEIPT_1,
      observationSequence: 1,
      lastObservationRef: OBSERVATION_1,
    },
  ),
  monitor(
    {
      state: 'running',
      reason: 'runtime_lost',
      execution: 'running_attached',
      runtime: BINDING_2,
    },
    {
      startReceiptRef: RECEIPT_2,
      observationSequence: 1,
      lastObservationRef: OBSERVATION_1,
    },
  ),
  monitor(
    { state: 'cancelled', execution: 'settled', runtime: BINDING_2 },
    {
      startReceiptRef: RECEIPT_2,
      observationSequence: 1,
      lastObservationRef: OBSERVATION_1,
      notifiedThrough: 1,
      stopReason: 'stop_requested',
    },
  ),
];

/** The bytes LIFE's constant refs name, landed once per store root. （LIFE の定数参照が指すバイト列を、ストアのルートごとに 1 度だけ配置する） */
// 【補足】publish() を使わず、リソースファイルを直接書き込んで固定 ID の参照を成立させている。
async function publishLifeRefs(harness: Harness): Promise<void> {
  await Promise.all(
    [
      ['args-monitor-1', 'managed-tool-args'],
      ['receipt-1', 'managed-runtime-receipt'],
      ['receipt-2', 'managed-runtime-receipt'],
      ['observation-1', 'managed-monitor-observation'],
    ].map(async ([resourceId, kind]) => {
      const directory = path.join(harness.store.sessionRoot, kind!);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, resourceId!), REF_BYTES);
    }),
  );
}
interface MonitorRefs {
  readonly args: ManagedSessionDurableRef;
  readonly receipt1: ManagedSessionDurableRef;
  readonly receipt2: ManagedSessionDurableRef;
  readonly observation: ManagedSessionDurableRef;
}

// 【補足】WeakMap はキー（ここでは Harness）がガベージコレクションされるとエントリも消える Map。
// ハーネスごとに公開済み参照（の Promise）をキャッシュする。
const monitorRefsCache = new WeakMap<Harness, Promise<MonitorRefs>>();

/** Every revision of a chain cites the same refs, so publish them once per harness. （チェーンの全リビジョンが同じ参照を使うので、ハーネスごとに 1 度だけ公開する） */
function publishMonitorRefs(harness: Harness): Promise<MonitorRefs> {
  const cached = monitorRefsCache.get(harness);
  if (cached) return cached;
  const pending = (async (): Promise<MonitorRefs> => ({
    args: await harness.store.publish(
      'managed-tool-args',
      Buffer.from('{"command":"du -sh ."}', 'utf8'),
    ),
    receipt1: await harness.store.publish(
      'managed-runtime-receipt',
      Buffer.from('{"pid":7}', 'utf8'),
    ),
    receipt2: await harness.store.publish(
      'managed-runtime-receipt',
      Buffer.from('{"pid":8}', 'utf8'),
    ),
    observation: await harness.store.publish(
      'managed-monitor-observation',
      Buffer.from('{"size":1024}', 'utf8'),
    ),
  }))();
  monitorRefsCache.set(harness, pending);
  return pending;
}

/** A watch that starts, observes once, loses its Runtime and is rebuilt. （起動し、1 回観測し、ランタイムを失って再構築される監視） */
// 【補足】上の JSDoc は対応する宣言を持たない（直後は空行）。以前の monitorLife の説明が残ったものと思われる【推測】。

/** A watch's chain, identical bodies to the static LIFE every test cites. （監視のチェーン。全テストが使う静的な LIFE と同一の本体） */
async function monitorLife(harness: Harness) {
  await publishLifeRefs(harness);
  return LIFE;
}

// 【補足】commitMonitorRun 操作のコマンド。digest に 1 文字を渡し、64 回繰り返したものを
// contentDigest とする（異なる内容の同一 commandId を表現するため）。
function command(commandId: string, digest = 'd') {
  return {
    operation: 'commitMonitorRun',
    commandId,
    sessionKey,
    contentDigest: digest.repeat(64),
  };
}

/** The record a goal_state envelope carries for the reader-facing fence. （読み手側フェンスのために goal_state の封筒が運ぶレコード） */
function goalRecord(goalId: string, title: string) {
  return {
    uuid: `rec-${goalId}`,
    parentUuid: null,
    sessionId,
    timestamp: '2026-09-01T10:00:00.000Z',
    type: 'system',
    subtype: 'goal_state',
    cwd: '/workspace',
    version: 'test',
    systemPayload: { goalId, title },
  };
}

const TRUSTED = { class: 'trusted_entry' } as const;

// 【補足】LIFE の先頭 count 件（省略時は全件）を順にコミットする。`count ??= x` は
// 「count が null/undefined のときだけ x を代入する」論理 null 代入演算子。
async function commitLife(
  harness: Harness,
  authority: LocalManagedSessionAuthority,
  count?: number,
) {
  const life = await monitorLife(harness);
  count ??= life.length;
  for (let index = 0; index < count; index++) {
    harness.now = 1_000 * (index + 1);
    await authority.commitExtensionRecord(
      command(`monitor-1:${index + 1}`),
      { domain: 'monitor_run', record: life[index] },
      TRUSTED,
    );
  }
}

const TASK_ID = `task_${managedExtensionRecordKey(sessionId, 'monitor_run', 'monitor-1')}`;

// 【補足】指定種別の本体として公開されたリソースファイル数（無ければ 0）。
async function publishedBodies(
  harness: Harness,
  kind = 'managed-monitor_run',
): Promise<number> {
  try {
    return (
      await fs.readdir(
        path.join(harness.runtimeBaseDir, 'resources', sessionId, kind),
      )
    ).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

// The same chains ManagedExtensionRecordStoreTest commits through the Java
// Session store, so both sides must project and refuse them alike.
// 日本語
// Java の Session ストアで ManagedExtensionRecordStoreTest がコミットするのと同じチェーン。
// したがって両側（TypeScript と Java）は同じように投影し、同じように拒否しなければならない。
// 【補足】Java 側は packages/managed-agent-server 配下。共有フィクスチャで実装間の一致を担保する。
const chains = JSON.parse(
  readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'contracts',
      'managed-extension-projection-v1.fixtures.json',
    ),
    'utf8',
  ),
) as {
  readonly monitorChainCases: ReadonlyArray<{
    readonly id: string;
    readonly sessionId: string;
    readonly revisions: ReadonlyArray<{
      readonly occurredAt: number;
      readonly monitorRun: { readonly monitorId: string };
      readonly view: ManagedTaskProjection;
    }>;
  }>;
  readonly monitorChainRejectCases: ReadonlyArray<{
    readonly id: string;
    readonly accepted: readonly unknown[];
    readonly next: unknown;
    readonly reuseCommandOf?: number;
  }>;
};

// Same as the Java side: fixtures cite resources by fictional identity, so
// every chain first mirrors them as real, same-kind placeholder resources —
// identity stays fixed across the chain, only lookup becomes real.
// 日本語
// Java 側と同じ: フィクスチャはリソースを架空の識別子で参照するので、各チェーンはまずそれらを
// 実在する同種のプレースホルダーリソースとして写し取る — チェーン内で識別子は固定のまま、
// 参照先の解決だけが本物になる。
// 【補足】materializeFixtureMonitorRun は 4 つの参照フィールドを、同じ (ID, 種類, ダイジェスト) に
// 対しては同じ公開済み参照へ置き換える（キャッシュで一貫性を保つ）。
const fixtureResourcesCache = new WeakMap<
  Harness,
  Map<string, Promise<ManagedSessionDurableRef>>
>();

async function materializeFixtureMonitorRun(
  harness: Harness,
  body: unknown,
): Promise<unknown> {
  const monitor = body as Record<string, unknown>;
  const cache =
    fixtureResourcesCache.get(harness) ??
    fixtureResourcesCache.set(harness, new Map()).get(harness)!;
  const next = { ...monitor };
  for (const field of [
    'commandRef',
    'startReceiptRef',
    'outputRef',
    'lastObservationRef',
  ] as const) {
    const ref = next[field];
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) continue;
    const typed = ref as Record<string, unknown>;
    const key = `${typed['resourceId']}${typed['kind']}${typed['digest']}`;
    const pending =
      cache.get(key) ??
      cache
        .set(
          key,
          (async () =>
            await harness.store.publish(
              typed['kind'] as string,
              Buffer.alloc(Number(typed['byteLength'])),
            ))(),
        )
        .get(key)!;
    next[field] = await pending;
  }
  return next;
}

describe('managed-extension-projection/1 monitor chains', () => {
  // 【補足】it.each はフィクスチャの各ケースごとにテストを生成する（$id がテスト名に入る）。
  // 各リビジョンをコミットするたびに、タスク投影がフィクスチャの view と一致することを検証する。
  it.each(chains.monitorChainCases)(
    'commits and projects: $id',
    async (each) => {
      expect(each.sessionId).toBe(sessionId);
      const harness = await createHarness();
      await withAuthority(harness, async (authority) => {
        for (const [index, revision] of each.revisions.entries()) {
          harness.now = revision.occurredAt;
          await authority.commitExtensionRecord(
            command(`chain:${index}`),
            {
              domain: 'monitor_run',
              record: await materializeFixtureMonitorRun(
                harness,
                revision.monitorRun,
              ),
            },
            TRUSTED,
          );
          const [view] = authority.taskViews();
          expect(view).toEqual({
            taskId: `task_${managedExtensionRecordKey(sessionId, 'monitor_run', revision.monitorRun.monitorId)}`,
            sessionId,
            kind: 'monitor',
            ...revision.view,
          });
        }
      });
    },
  );

  // 【補足】accepted を順にコミットした後、next が ManagedSessionRecordError で拒否され、
  // sequence が変化しないことを検証する。reuseCommandOf があれば既存のコマンド ID を
  // 別操作名で再利用するケース（コマンド ID の使い回しの拒否）。
  it.each(chains.monitorChainRejectCases)('refuses: $id', async (each) => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      for (const [index, record] of each.accepted.entries()) {
        await authority.commitExtensionRecord(
          command(`chain:${index}`),
          {
            domain: 'monitor_run',
            record: await materializeFixtureMonitorRun(harness, record),
          },
          TRUSTED,
        );
      }
      const before = authority.committedSequence;
      const next =
        each.reuseCommandOf === undefined
          ? command('chain:next')
          : {
              ...command(`chain:${each.reuseCommandOf}`),
              operation: 'reopenMonitorRun',
            };
      await expect(
        authority.commitExtensionRecord(
          next,
          {
            domain: 'monitor_run',
            record: await materializeFixtureMonitorRun(harness, each.next),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(ManagedSessionRecordError);
      expect(authority.committedSequence).toBe(before);
    });
  });
});

describe('managed session authority Stage H records', () => {
  // 【補足】LIFE の 7 リビジョンをコミットし、タスク投影が pending/unbound → recovery_blocked/lost →
  // degraded/ready → cancelled と変わること、最新レコードと operationId が正しいことを検証する。
  it('chains monitor revisions and projects the task', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      const first = await authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: life[0] },
        TRUSTED,
      );
      expect(first).toMatchObject({
        domain: 'monitor_run',
        recordId: 'monitor-1',
        taskId: TASK_ID,
        revision: 1,
        receipt: { replayed: false },
      });
      expect(first.recordRef.kind).toBe('managed-monitor_run');
      // The resource holds exactly the closed body, with no envelope.
      // リソースには封筒なしの閉じた本体だけがそのまま入っている。
      expect(
        JSON.parse((await harness.store.read(first.recordRef)).toString()),
      ).toEqual(life[0]);
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'monitor',
          state: 'pending',
          runtimeState: 'unbound',
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: null,
          settledAt: null,
        },
      ]);

      for (let index = 1; index < life.length; index++) {
        harness.now = 1_000 * (index + 1);
        await authority.commitExtensionRecord(
          command(`monitor-1:${index + 1}`),
          { domain: 'monitor_run', record: life[index] },
          TRUSTED,
        );
        if (index === 4) {
          expect(authority.taskViews()[0]).toMatchObject({
            state: 'recovery_blocked',
            runtimeState: 'lost',
          });
        }
        if (index === 5) {
          expect(authority.taskViews()[0]).toMatchObject({
            state: 'degraded',
            runtimeState: 'ready',
          });
        }
      }
      expect(
        authority.extensionRecord('monitor_run', 'monitor-1'),
      ).toMatchObject({
        revision: life.length,
        operationId: 'monitor-1:1',
        record: life.at(-1),
      });
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'monitor',
          state: 'cancelled',
          runtimeState: null,
          definitionRevision: null,
          createdAt: 1_000,
          startedAt: 3_000,
          settledAt: 7_000,
        },
      ]);
    });
  });

  // 【補足】監視ごとに独立したチェーンを持ち、taskViews() は新しい順（同時刻ならタスク ID 降順）に並ぶ。
  it('keeps one chain per monitor and lists the newest first', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: life[0] },
        TRUSTED,
      );
      harness.now = 2_000;
      const second = await authority.commitExtensionRecord(
        command('monitor-2:1'),
        {
          domain: 'monitor_run',
          record: { ...life[0], monitorId: 'monitor-2' },
        },
        TRUSTED,
      );
      expect(second.revision).toBe(1);
      const third = await authority.commitExtensionRecord(
        command('monitor-3:1'),
        {
          domain: 'monitor_run',
          record: { ...life[0], monitorId: 'monitor-3' },
        },
        TRUSTED,
      );
      // Created at the same time, the two newest order by task ID.
      // 同時刻に作られた最新の 2 つは、タスク ID 順に並ぶ。
      const tied = [second.taskId, third.taskId].sort().reverse();
      expect(authority.taskViews().map((view) => view.taskId)).toEqual([
        ...tied,
        TASK_ID,
      ]);
    });
  });

  // 【補足】最初のリビジョンが実行の開始形（admitted / intent）でなければ拒否されることを検証。
  it('refuses a first revision that does not open its run', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      const before = authority.committedSequence;
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:1'),
          { domain: 'monitor_run', record: life[2] },
          TRUSTED,
        ),
      ).rejects.toThrow(ManagedSessionConflictError);
      expect(authority.committedSequence).toBe(before);
      expect(authority.taskViews()).toEqual([]);
    });
  });

  // 【補足】後継として成り立たないリビジョン（観測数が減る等）は 'cannot follow' で拒否される。
  it('refuses a revision that is not a successor', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await commitLife(harness, authority, 4);
      // A lost watch observes nothing, so the count cannot grow while blocked.
      // 失われた監視は何も観測しないので、ブロック中に観測数が増えることはない。
      // 【補足】ここでは観測数を 1 → 0 に戻しているため、後継判定に失敗する。
      const skipped = monitor(
        {
          state: 'recovery_blocked',
          reason: 'runtime_lost',
          execution: 'outcome_unknown',
          runtime: BINDING_1,
        },
        {
          commandRef: (await publishMonitorRefs(harness)).args,
          startReceiptRef: (await publishMonitorRefs(harness)).receipt1,
          observationSequence: 0,
          lastObservationRef: null,
        },
      );
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:5'),
          { domain: 'monitor_run', record: skipped },
          TRUSTED,
        ),
      ).rejects.toThrow(/cannot follow its revision 4/);
      expect(
        authority.extensionRecord('monitor_run', 'monitor-1')?.revision,
      ).toBe(4);
    });
  });

  // 【補足】未知のフィールド（封筒側の operationId）を含む形式不正な本体は、公開前に拒否される。
  it('refuses a malformed body before publishing it', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:1'),
          {
            domain: 'monitor_run',
            record: { ...life[0], operationId: 'envelope-field' },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(ManagedSessionRecordError);
      expect(await publishedBodies(harness)).toBe(0);
    });
  });

  // 【補足】expectedSequence が古いコマンドや、他セッションのキーを持つコマンドは公開前に拒否される。
  it('refuses a stale or foreign command before publishing it', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          { ...command('monitor-1:1'), expectedSequence: 99 },
          { domain: 'monitor_run', record: life[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(/re-read before retrying/);
      await expect(
        authority.commitExtensionRecord(
          {
            ...command('monitor-1:1'),
            sessionKey: { ...sessionKey, sessionId: 'another-session' },
          },
          { domain: 'monitor_run', record: life[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(/does not match this session/);
      expect(await publishedBodies(harness)).toBe(0);
    });
  });

  // 【補足】ストアに存在しないリソースを参照するレコードは 'is not present' で拒否される。
  it('refuses a record that cites a resource the store does not hold', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:1'),
          {
            domain: 'monitor_run',
            record: {
              ...life[0],
              commandRef: {
                resourceId: 'args-nobody-committed',
                kind: 'managed-tool-args',
                schemaVersion: 1,
                byteLength: 22,
                digest: 'b'.repeat(64),
              },
            },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/is not present/);
    });
  });
  // 【補足】コマンド識別子の形式不正（制御文字、長さ超過、不正なダイジェスト）は、拡張レコードでも
  // ドメインレコード（goal_state）でも本体公開前に拒否されることを検証する。
  it('refuses a malformed command identity before publishing it', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      // The commit marker refuses these identities too, but only after the
      // body is published, so each retry would orphan one more body.
      // 日本語
      // コミットマーカーもこれらの識別子を拒否するが、それは本体の公開後なので、
      // 再試行のたびに孤立した本体が 1 つずつ増えてしまう。だから公開前に拒否する。
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:\u0001note'),
          { domain: 'monitor_run', record: LIFE[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(
        /command\.commandId must not contain control characters/,
      );
      await expect(
        authority.commitExtensionRecord(
          command('a'.repeat(513)),
          { domain: 'monitor_run', record: LIFE[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(/command\.commandId exceeds 512 UTF-8 bytes/);
      await expect(
        authority.commitExtensionRecord(
          { ...command('monitor-1:op'), operation: 'x'.repeat(4097) },
          { domain: 'monitor_run', record: LIFE[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(/command\.operation exceeds 4096 UTF-8 bytes/);
      await expect(
        authority.commitExtensionRecord(
          { ...command('monitor-1:digest'), contentDigest: 'not-a-digest' },
          { domain: 'monitor_run', record: LIFE[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(
        /command\.contentDigest must be a lowercase SHA-256 hex digest/,
      );
      await expect(
        authority.commitDomainRecord(
          command('rename:goal\u0001'),
          {
            domain: 'goal_state',
            content: { goalId: 'goal-1', title: 'goal' },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        /command\.commandId must not contain control characters/,
      );
      expect(await publishedBodies(harness)).toBe(0);
      expect(await publishedBodies(harness, 'managed-goal_state')).toBe(0);
    });
  });
  // 【補足】不正なアクター（'authority' クラスによる要求）、不正な入力（空の inputId）、古い
  // expectedSequence を公開前に拒否すること、正常なコミットは本体を 1 つずつ公開すること、
  // 受け入れ済み入力を新しいコマンドで再投入すると事前検査（preflight）で拒否されることを検証する。
  it('refuses the actor or the input before publishing it', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:actor'),
          { domain: 'monitor_run', record: LIFE[0] },
          { class: 'authority' },
        ),
      ).rejects.toThrow(/must not be requested by authority/);
      await expect(
        authority.commitDomainRecord(
          command('rename:actor'),
          {
            domain: 'goal_state',
            content: { goalId: 'goal-1', title: 'goal' },
          },
          { class: 'authority' },
        ),
      ).rejects.toThrow(/must not be requested by authority/);
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:input'),
          {
            domain: 'monitor_run',
            record: LIFE[0],
            input: {
              inputId: '',
              turnId: 'monitor-1:input',
              source: 'monitor',
              contentRef: await harness.store.publish(
                'managed-input',
                Buffer.from('{"text":"changed"}', 'utf8'),
              ),
              deadline: null,
              admissionRef: await harness.store.publish(
                'managed-admission',
                Buffer.from('{}', 'utf8'),
              ),
              wakeReason: 'input',
            },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/inputId/);
      await expect(
        authority.commitDomainRecord(
          { ...command('rename:stale-sequence'), expectedSequence: 99 },
          {
            domain: 'goal_state',
            content: { goalId: 'goal-1', title: 'stale' },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/expectedSequence 99 does not match/);
      // Refused before publishing: no monitor or goal-state body landed.
      // 公開前に拒否されたので、monitor も goal-state も本体は 1 つも書かれていない。
      expect(await publishedBodies(harness)).toBe(0);
      expect(await publishedBodies(harness, 'managed-goal_state')).toBe(0);
      // Positive control: produced commits publish exactly one body each.
      // 陽性対照: 正しく作られたコミットは、それぞれちょうど 1 つの本体を公開する。
      await authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: LIFE[0] },
        TRUSTED,
      );
      expect(await publishedBodies(harness)).toBe(1);
      await authority.commitDomainRecord(
        command('rename:goal'),
        {
          domain: 'goal_state',
          content: { record: goalRecord('goal-1', 'grown') },
        },
        TRUSTED,
      );
      expect(await publishedBodies(harness, 'managed-goal_state')).toBe(1);
      // An accepted input commits its events once; the same input under a
      // fresh command is refused by the preflight, before the body lands.
      // 日本語
      // 受け入れられた入力はそのイベントを 1 度だけコミットする。同じ入力を新しいコマンドで
      // 送ると、本体が書かれる前に事前検査（preflight）で拒否される。
      const input: ManagedSessionInputRequest = {
        inputId: 'monitor-1:notify:1',
        turnId: 'monitor-1:notify:1',
        source: 'monitor',
        contentRef: await harness.store.publish(
          'managed-input',
          Buffer.from('{"text":"changed"}', 'utf8'),
        ),
        deadline: null,
        admissionRef: await harness.store.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        wakeReason: 'input',
      };
      await authority.commitExtensionRecord(
        command('monitor-1:2'),
        { domain: 'monitor_run', record: LIFE[1], input },
        TRUSTED,
      );
      const bodiesAfterInput = await publishedBodies(harness);
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:dup'),
          { domain: 'monitor_run', record: LIFE[2], input },
          TRUSTED,
        ),
      ).rejects.toThrow(/is already committed/);
      expect(await publishedBodies(harness)).toBe(bodiesAfterInput);
    });
  });
  // 【補足】ドメインに Stage H 本体が登録される前に（封筒形式で）コミットされた goal_state レコードが
  // あっても、後から本体が登録された状態で再オープンでき、そのレコードは「登録前のもの」として
  // 読み飛ばされる（タスクは投影されず、読み込みも 1 回だけ）ことを検証する。
  it('reopens over a record committed before its domain had a body', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      // commitDomainRecord serves the envelope domains already enabled: its
      // body is the envelope, which no closed Stage H body can parse.
      // 日本語
      // commitDomainRecord はすでに有効な封筒（envelope）型ドメインを扱う: その本体は封筒であり、
      // 閉じた Stage H 本体のパーサーでは解析できない。
      await authority.commitDomainRecord(
        command('rename:goal'),
        {
          domain: 'goal_state',
          content: { record: goalRecord('goal-1', 'pre-body') },
        },
        TRUSTED,
      );
    });
    const bodies = MANAGED_EXTENSION_RECORD_BODIES as unknown as Record<
      string,
      unknown
    >;
    bodies['goal_state'] = MANAGED_EXTENSION_RECORD_BODIES['monitor_run'];
    // The registry is mutable here only because this file's vi.mock of
    // './managed-extension-projection.js' returns a plain object literal.
    // 日本語
    // ここでレジストリを書き換えられるのは、このファイルの './managed-extension-projection.js' に
    // 対する vi.mock が普通のオブジェクトリテラルを返しているからにすぎない。
    // 【補足】vi.spyOn で store.read の呼び出し回数を記録する（実装はそのまま呼ばれる）。
    const reads = vi.spyOn(harness.store, 'read');
    try {
      await withAuthority(
        harness,
        async (authority) => {
          // The envelope is skipped as a pre-registration record; nothing
          // materializes from it.
          // 日本語
          // 封筒は登録前のレコードとして読み飛ばされ、そこからは何も具体化されない。
          expect(authority.taskViews()).toEqual([]);
          expect(reads).toHaveBeenCalledTimes(1);
        },
        { create: false },
      );
    } finally {
      delete bodies['goal_state'];
    }
  });
  // 【補足】再起動（再オープン）前後で同じタスクビュー・レコードが得られ、その際の read() 呼び出しは
  // 本体 3 件 + 閉包が指す異なるリソース 2 件（コマンド引数・起動受領）= 5 回だけであることを検証。
  it('reads each committed body once for the same views across a restart', async () => {
    const harness = await createHarness();
    const before = await withAuthority(harness, async (authority) => {
      await commitLife(harness, authority, 3);
      return {
        views: authority.taskViews(),
        extensionRecord: authority.extensionRecord('monitor_run', 'monitor-1'),
      };
    });
    const reads = vi.spyOn(harness.store, 'read');
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.taskViews()).toEqual(before.views);
        expect(
          authority.extensionRecord('monitor_run', 'monitor-1'),
        ).toMatchObject({
          recordId: before.extensionRecord!.recordId,
          revision: before.extensionRecord!.revision,
          recordRef: before.extensionRecord!.recordRef,
        });
      },
      { create: false },
    );
    // One serialized body read per committed revision — and one per
    // distinct resource the closures name, verified on the same pass.
    // 日本語
    // コミット済みリビジョンごとに直列化された本体を 1 回読む — さらに閉包が指す異なるリソースごとに
    // 1 回読み、同じ走査の中で検証する。
    expect(reads).toHaveBeenCalledTimes(5);
  });

  // 【補足】Stage H レコード用のイベント ID（'monitor_run:1' 形式）は予約されており、汎用の
  // appendExecution で別種のイベントがその ID を先取りすることはできないことを検証する。
  it('keeps the Stage H event IDs for Stage H records', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.appendExecution(
          command('squatter'),
          [
            {
              v: 1,
              sequence: authority.committedSequence + 1,
              eventId: 'monitor_run:1',
              sessionKey,
              kind: 'cancel.requested',
              occurredAt: harness.now,
              payload: {
                requestId: 'cancel-1',
                target: null,
                reason: 'user',
                requestedBy: 'user',
              },
            },
          ],
          TRUSTED,
        ),
      ).rejects.toThrow(/reserved for Stage H records/);
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:1'),
          { domain: 'monitor_run', record: life[0] },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 1 });
    });
  });

  // 【補足】監視の通知（notifiedThrough を進めるリビジョン）と同時に入力を渡すと、domain.committed /
  // input.accepted / wake.requested の 3 イベントが 1 トランザクションで書かれ、wake が入力イベントを
  // 参照（sourceEventId / requiredSequence）することを検証する。
  it('commits a notification input and its wake with the record', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await commitLife(harness, authority, 4);
      const input: ManagedSessionInputRequest = {
        inputId: 'monitor-1:notify:1',
        turnId: 'monitor-1:notify:1',
        source: 'monitor',
        contentRef: await harness.store.publish(
          'managed-input',
          Buffer.from('{"text":"changed"}', 'utf8'),
        ),
        deadline: null,
        admissionRef: await harness.store.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        wakeReason: 'input',
      };
      const notified = { ...life[3], notifiedThrough: 1 };
      const committed = await authority.commitExtensionRecord(
        command('monitor-1:notify:1'),
        { domain: 'monitor_run', record: notified, input },
        TRUSTED,
      );
      const { firstSequence, lastSequence } = committed.receipt;
      expect(lastSequence - firstSequence).toBe(2);
      const events = authority.eventsInSequenceRange(
        firstSequence,
        lastSequence,
      );
      expect(events.map((event) => event.kind)).toEqual([
        'domain.committed',
        'input.accepted',
        'wake.requested',
      ]);
      expect(events[2].payload).toMatchObject({
        sourceEventId: 'monitor-1:notify:1:accepted',
        requiredSequence: events[1].sequence,
      });
    });
  });

  // 【補足】同じコマンドの再送は本体を再公開せずにリプレイ（元の recordRef を返す）し、同じ
  // commandId で contentDigest が異なれば 'different content' で拒否されることを検証する。
  it('replays a retried command without publishing again', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await commitLife(harness, authority, 2);
      const sequence = authority.committedSequence;
      const bodies = path.join(
        harness.runtimeBaseDir,
        'resources',
        sessionId,
        'managed-monitor_run',
      );
      const published = (await fs.readdir(bodies)).length;
      const replay = await authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: life[0] },
        TRUSTED,
      );
      expect(replay).toMatchObject({
        revision: 1,
        receipt: { replayed: true },
      });
      expect(replay.recordRef).toEqual(
        authority
          .eventsInSequenceRange(1, sequence)
          .find((event) => event.kind === 'domain.committed')?.payload[
          'recordRef'
        ],
      );
      expect(authority.committedSequence).toBe(sequence);
      expect((await fs.readdir(bodies)).length).toBe(published);
      await expect(
        authority.commitExtensionRecord(
          command('monitor-1:1', 'e'),
          { domain: 'monitor_run', record: life[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(/different content/);
    });
  });

  // 【補足】汎用の appendExecution で monitor_run の domain.committed を直接書こうとしても、
  // commitExtensionRecord 経由以外は拒否される（チェーン検査の迂回を防ぐ）ことを検証する。
  it('refuses a monitor record committed around its chain', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      const recordRef = await harness.store.publish(
        'managed-monitor_run',
        Buffer.from(JSON.stringify(life[0]), 'utf8'),
      );
      await expect(
        authority.appendExecution(
          command('raw-monitor'),
          [
            {
              v: 1,
              sequence: authority.committedSequence + 1,
              eventId: 'monitor_run:1',
              sessionKey,
              kind: 'domain.committed',
              occurredAt: harness.now,
              payload: {
                domain: 'monitor_run',
                version: 1,
                operationId: 'raw-monitor',
                recordRef,
              },
            },
          ],
          TRUSTED,
        ),
      ).rejects.toThrow(/only through commitExtensionRecord/);
    });
  });

  // 【補足】有効化されていないドメイン（team_message）のレコードを汎用経路で書こうとすると、
  // 有効化ゲートで拒否され、sequence が変化しないことを検証する。
  it('refuses a record of a disabled domain on the generic paths', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      // team_message is in the domain vocabulary but neither in the plain
      // enabled list nor in this suite's extension-record body index, so
      // the generic path reaches the enablement refusal this test names
      // (child_run is per-kind exempt here). schedule was the probe until
      // H6b, then child_acceptance, monitor_run and, until H4e-b1,
      // team_state.
      // 日本語
      // team_message はドメインの語彙には含まれるが、通常の有効リストにも、このスイートの拡張レコード
      // 本体索引にも含まれないので、汎用経路はこのテストが名指しする有効化拒否に到達する
      // （child_run はここでは種別ごとに免除される）。この調査対象は H6b までは schedule、
      // その後 child_acceptance、monitor_run、そして H4e-b1 までは team_state だった。
      const recordRef = await harness.store.publish(
        'managed-team_message',
        Buffer.from('{}', 'utf8'),
      );
      const sequence = authority.committedSequence;
      await expect(
        authority.appendExecution(
          command('raw-team-message'),
          [
            {
              v: 1,
              sequence: sequence + 1,
              eventId: 'team_message-1',
              sessionKey,
              kind: 'domain.committed',
              occurredAt: harness.now,
              payload: {
                domain: 'team_message',
                version: 1,
                operationId: 'raw-team-message',
                recordRef,
              },
            },
          ],
          TRUSTED,
        ),
      ).rejects.toThrow(/not enabled for submission/);
      expect(authority.committedSequence).toBe(sequence);
    });
  });

  // 【補足】本体定義を持たないドメイン（このスイートのモックでは schedule）は 'has no Stage H record body' で拒否。
  it('refuses domains without a body', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      // This suite's registry keeps only the monitor_run body, so the
      // schedule body H6a registered is out of scope here.
      // 日本語
      // このスイートのレジストリは monitor_run の本体だけを保持するので、H6a で登録された
      // schedule の本体はここでは対象外になる。
      await expect(
        authority.commitExtensionRecord(
          command('schedule-1'),
          { domain: 'schedule', record: {} },
          TRUSTED,
        ),
      ).rejects.toThrow(/has no Stage H record body/);
    });
  });

  // 【補足】再起動後もチェーンとタスク一覧が復元され、新たな開始リビジョンは衝突として拒否、
  // 正しい後継リビジョン（6 番目）はコミットできることを検証する。
  it('rebuilds the chains and the task list after a restart', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    const before = await withAuthority(harness, async (authority) => {
      await commitLife(harness, authority, 5);
      return authority.taskViews();
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.taskViews()).toEqual(before);
        expect(
          authority.extensionRecord('monitor_run', 'monitor-1'),
        ).toMatchObject({ revision: 5, operationId: 'monitor-1:1' });
        await expect(
          authority.commitExtensionRecord(
            command('monitor-1:bad'),
            { domain: 'monitor_run', record: life[0] },
            TRUSTED,
          ),
        ).rejects.toThrow(ManagedSessionConflictError);
        harness.now = 6_000;
        const next = await authority.commitExtensionRecord(
          command('monitor-1:6'),
          { domain: 'monitor_run', record: life[5] },
          TRUSTED,
        );
        expect(next.revision).toBe(6);
        expect(authority.taskViews()[0]).toMatchObject({
          state: 'degraded',
          startedAt: 3_000,
        });
      },
      { create: false },
    );
  });

  // 【補足】コミット済み本体のリソースファイルが消えていると、再オープンが ManagedSessionRecordError で失敗する。
  it('fails to reopen when a committed body is missing', async () => {
    const harness = await createHarness();
    const recordRef = await withAuthority(harness, async (authority) => {
      await commitLife(harness, authority, 1);
      return authority.extensionRecord('monitor_run', 'monitor-1')!.recordRef;
    });
    await fs.rm(
      path.join(
        harness.runtimeBaseDir,
        'resources',
        sessionId,
        recordRef.kind,
        recordRef.resourceId,
      ),
    );
    await expect(
      withAuthority(harness, async () => undefined, { create: false }),
    ).rejects.toThrow(ManagedSessionRecordError);
  });

  // 【補足】緩い規則（chainRules.lenient）で書かれたチェーン不整合なログは、通常の規則で再オープンすると
  // 「session log is corrupt」として失敗することを検証する（ログの破損検出）。
  it('fails to reopen when committed revisions no longer chain', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      chainRules.lenient = true;
      await commitLife(harness, authority, 1);
      await authority.commitExtensionRecord(
        command('monitor-1:skip'),
        { domain: 'monitor_run', record: life[3] },
        TRUSTED,
      );
    });
    chainRules.lenient = false;
    await expect(
      withAuthority(harness, async () => undefined, { create: false }),
    ).rejects.toThrow(
      /session log is corrupt: monitor_run record monitor-1 cannot follow its revision 1/,
    );
  });

  // 【補足】issueOperationGrant() が発行する操作許可（grant: 期限付きで特定の操作フェーズを許す証明）を
  // ManagedOperationGrantGate がインストール・更新できること、同一リビジョンでは別オーナーの許可で
  // 置き換えられず、レコードの新リビジョン後なら置き換えられることを検証する。
  it('issues grants the Runtime gate installs, renews and replaces', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await commitLife(harness, authority, 5);
      const request = {
        domain: 'monitor_run' as const,
        recordId: 'monitor-1',
        ownerId: 'runtime-monitor-owner',
        workspaceGeneration: '3',
        phases: ['rebuild_watch'],
        leaseDurationMs: 30_000,
      };
      const grant = authority.issueOperationGrant(request);
      expect(grant).toMatchObject({
        sessionKey,
        operationId: 'monitor-1:1',
        domain: 'monitor_run',
        operationRevision: 5,
        resourceScope: {
          recordRef: authority.extensionRecord('monitor_run', 'monitor-1')
            ?.recordRef,
          phases: ['rebuild_watch'],
        },
        expiresAt: harness.now + 30_000,
      });
      const gate = new ManagedOperationGrantGate();
      expect(gate.install(grant)).toBe('installed');
      expect(gate.install(grant)).toBe('unchanged');
      expect(
        gate.admits(sessionKey, 'monitor-1:1', 'rebuild_watch', harness.now),
      ).toBe(true);

      harness.now += 1_000;
      expect(gate.install(authority.issueOperationGrant(request))).toBe(
        'installed',
      );
      // The authority issues another owner's grant under the same revision,
      // and the gate refuses it until the record has a new revision.
      // 日本語
      // authority は同じリビジョンのまま別オーナーの許可を発行するが、ゲートはレコードが新しい
      // リビジョンを持つまでそれを拒否する。
      const otherOwner = authority.issueOperationGrant({
        ...request,
        ownerId: 'other-owner',
      });
      expect(otherOwner.operationRevision).toBe(5);
      expect(() => gate.install(otherOwner)).toThrow(
        /cannot replace revision 5/,
      );

      harness.now = 6_000;
      await authority.commitExtensionRecord(
        command('monitor-1:6'),
        { domain: 'monitor_run', record: life[5] },
        TRUSTED,
      );
      expect(
        gate.install(
          authority.issueOperationGrant({ ...request, ownerId: 'other-owner' }),
        ),
      ).toBe('installed');
    });
  });

  // 【補足】コミットされていないレコードに対する許可の発行は拒否される。
  it('refuses a grant for a record that was never committed', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      expect(() =>
        authority.issueOperationGrant({
          domain: 'monitor_run',
          recordId: 'monitor-1',
          ownerId: 'owner',
          workspaceGeneration: '1',
          phases: ['rebuild_watch'],
          leaseDurationMs: 30_000,
        }),
      ).toThrow(/is committed/);
    });
  });

  // 【補足】1 つのコマンド ID は（操作名が違っても）1 つのレコードしか開けないことを検証する。
  it('lets a command open one record, whatever its operation name', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        { ...command('open-1'), operation: 'startMonitor' },
        { domain: 'monitor_run', record: life[0] },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('open-1'),
          {
            domain: 'monitor_run',
            record: { ...life[0], monitorId: 'monitor-2' },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/already opened monitor_run record monitor-1/);
      expect(authority.taskViews()).toHaveLength(1);
    });
  });

  // 【補足】submitInput で使ったコマンド ID を Stage H レコードの再試行として使うと
  // 'committed without a Stage H record' で拒否され、何も変化しないことを検証する。
  it('refuses a Stage H retry of a command committed without a record', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      const shared = command('shared-1');
      await authority.submitInput(shared, {
        inputId: 'shared-1',
        turnId: 'shared-1',
        source: 'user',
        contentRef: await harness.store.publish(
          'managed-input',
          Buffer.from('{"text":"hello"}', 'utf8'),
        ),
        deadline: null,
        admissionRef: await harness.store.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        wakeReason: 'input',
      });
      const sequence = authority.committedSequence;
      await expect(
        authority.commitExtensionRecord(
          shared,
          { domain: 'monitor_run', record: life[0] },
          TRUSTED,
        ),
      ).rejects.toThrow(/committed without a Stage H record/);
      expect(await publishedBodies(harness)).toBe(0);
      expect(authority.committedSequence).toBe(sequence);
      expect(authority.taskViews()).toEqual([]);
      expect(authority.extensionRecord('monitor_run', 'monitor-1')).toBe(
        undefined,
      );
    });
  });

  // 【補足】ジャーナルへの追記完了直後から、マイクロタスクを何周しても committedSequence と
  // taskViews() が常に整合している（中途半端な状態が観測されない）ことを検証する。
  // private な journal にアクセスするため `as unknown as {...}` で型を付け替えている
  // （TypeScript の型チェックを意図的に回避するテスト専用の手法）。
  it('shows the record as soon as its transaction commits', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      const journal = (
        authority as unknown as {
          journal: { appendTransaction(records: unknown[]): Promise<void> };
        }
      ).journal;
      const append = journal.appendTransaction.bind(journal);
      const seen: Array<[number, number]> = [];
      // Readers woken by the append keep reading for a few turns of the
      // microtask queue, across the point where the commit lands.
      // 日本語
      // 追記によって起こされた読み手は、コミットが反映される時点をまたいで、マイクロタスクキューの
      // 数周分にわたって読み続ける。
      // 【補足】queueMicrotask は現在の処理の直後（次のマクロタスクより前）に関数を実行させる API。
      vi.spyOn(journal, 'appendTransaction').mockImplementation(
        async (records) => {
          await append(records);
          const observe = (turns: number): void => {
            seen.push([
              authority.committedSequence,
              authority.taskViews().length,
            ]);
            if (turns > 0) queueMicrotask(() => observe(turns - 1));
          };
          queueMicrotask(() => observe(10));
        },
      );
      await authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: life[0] },
        TRUSTED,
      );
      expect(seen.map(([committed]) => committed)).toContain(1);
      for (const [committed, tasks] of seen) {
        expect(tasks).toBe(committed);
      }
    });
  });

  // 【補足】リビジョン検査を無効化して「1 コマンドで 2 レコードを開いた」ログを作ると、
  // 再オープン時にログ破損として検出されることを検証する。
  it('fails to reopen when two records share their opening command', async () => {
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        { ...command('open-1'), operation: 'startMonitor' },
        { domain: 'monitor_run', record: life[0] },
        TRUSTED,
      );
      // A writer without the one-record rule, as a log written under looser
      // rules would hold it.
      // 日本語
      // 「1 コマンド 1 レコード」規則を持たない書き手。より緩い規則で書かれたログが保持しうる状態を作る。
      // 【補足】prototype の private メソッド assertExtensionRevision を spyOn で無効化している。
      const rules = vi
        .spyOn(
          LocalManagedSessionAuthority.prototype as unknown as {
            assertExtensionRevision(): void;
          },
          'assertExtensionRevision',
        )
        .mockImplementation(() => undefined);
      await authority.commitExtensionRecord(
        command('open-1'),
        {
          domain: 'monitor_run',
          record: { ...life[0], monitorId: 'monitor-2' },
        },
        TRUSTED,
      );
      rules.mockRestore();
    });
    await expect(
      withAuthority(harness, async () => undefined, { create: false }),
    ).rejects.toThrow(
      /session log is corrupt: command open-1 already opened monitor_run record monitor-1/,
    );
  });
});

describe('reader compatibility for the H3 domains', () => {
  // 【補足】新規セッションのヘッダーには最小読み手バージョン（minimumReader）が付かないことを検証。
  it('stamps a new Session without a minimum-reader requirement', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      expect(authority.sessionHeader.minimumReader).toBeUndefined();
    });
  });

  it('admits monitor_run into the same v1 Session, enabled or not at all', async () => {
    // Every deployed reader parses monitor_run since #12837; the only gate
    // a domain ever needs is the enablement list, not a header version.
    // 日本語
    // #12837 以降、配備済みのすべての読み手は monitor_run を解析できる。ドメインに必要な
    // ゲートは有効化リストだけであり、ヘッダーのバージョンではない。
    // 【補足】同じ v1 セッションに monitor_run をコミットでき、読めることを検証する。
    const harness = await createHarness();
    const life = await monitorLife(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('monitor-1:1'),
        { domain: 'monitor_run', record: life[0] },
        TRUSTED,
      );
      expect(
        authority.extensionRecord('monitor_run', 'monitor-1')?.revision,
      ).toBe(1);
    });
  });
});
