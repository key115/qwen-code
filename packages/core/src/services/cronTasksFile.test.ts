// 【補足】このファイルの役割: cronTasksFile.ts（永続 cron タスクファイル `scheduled_tasks.json` の
// 読み書き・検証・ロック・削除墓標 `.deletions`）の単体テスト。
// - 実ファイルシステムを使い、Storage.setRuntimeBaseDir() で保存先を一時ディレクトリへ差し替える
//   （本物の ~/.qwen を汚さないため）。
// - node:fs/promises の access / rename だけをフック可能なラッパーに差し替え、
//   「チェックとリネームの隙間に別プロセスが割り込む」競合状態を決定的に再現する。
// - 検証の柱: (1) 壊れたファイルを空扱いせず例外にする fail-closed の読み取り、
//   (2) 実行履歴リング（runs）の純粋関数、(3) ロックによる直列化と古いロックの奪取、
//   (4) 削除世代（deletion generation）の観測と、それが失われた場合の検出。
// 実装の呼び出し元は cronScheduler.ts や packages/cli/src/serve/routes/scheduled-tasks.ts。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CronTaskDeletionObservation,
  DurableCronTask,
} from './cronTasksFile.js';
import {
  addCronTask,
  annotateCronRunSession,
  appendCronRun,
  cronTaskSessionDeletionId,
  cronTaskLegacyDeletionId,
  generateCronTaskId,
  getCronFilePath,
  isCronTaskDeletionObservationIntact,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  MAX_TASK_RUNS,
  readCronTasks,
  removeCronTasks,
  taskHasLegacyCondition,
  updateCronTasks,
  withTaskGate,
  writeCronTasks,
} from './cronTasksFile.js';
import { Storage } from '../config/storage.js';
import { getProjectHash } from '../utils/paths.js';

/** Writes `raw` to `file`, creating its parent dir. （`raw` を `file` に書き込む。親ディレクトリも作成する） */
async function seedFile(file: string, raw: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, raw);
}

/** Seeds the on-disk tasks file directly, creating its (now hashed) dir. （タスクファイルを直接仕込む。保存先はプロジェクトのハッシュ名ディレクトリ） */
const seedTasksFile = (projectRoot: string, raw: string) =>
  seedFile(getCronFilePath(projectRoot), raw);

// Hook for the stale-lock race test: runs just before the implementation
// renames a stale update lock aside, so a test can interleave a competing
// takeover between the stat and the rename. Pass-through while null.
//
// 日本語
// 古いロックの競合テスト用フック: 実装が古い更新ロックを脇へ rename する直前に呼ばれるので、
// テストは stat と rename の間に「別プロセスによるロック奪取」を割り込ませられる。null の間は素通し。
// 【補足】vi.hoisted() を使うのは、vi.mock() のファクトリーがファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため。通常の const だとファクトリー実行時点でまだ初期化されていない。
// accessHook も同様で、removeCronTasks がファイル存在確認（access）した直後に割り込むために使う。
const renameHook = vi.hoisted(() => ({
  current: null as ((src: string) => Promise<void>) | null,
}));
const accessHook = vi.hoisted(() => ({
  current: null as ((target: string) => Promise<void>) | null,
}));

// 【補足】node:fs/promises をモジュールごとモックするが、access と rename 以外は本物
// （importOriginal で取得した actual）をそのまま使う部分モック。フックが設定されていれば
// 本物の処理の前に await し、テスト側が任意のタイミングで割り込めるようにしている。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: (async (...args: Parameters<typeof actual.access>) => {
      if (accessHook.current) await accessHook.current(String(args[0]));
      return actual.access(...args);
    }) as typeof actual.access,
    rename: (async (
      src: Parameters<typeof actual.rename>[0],
      dst: Parameters<typeof actual.rename>[1],
    ) => {
      if (renameHook.current) await renameHook.current(String(src));
      return actual.rename(src, dst);
    }) as typeof actual.rename,
  };
});

// 【補足】テスト用の最小限の有効なタスクを作るファクトリー。overrides で一部フィールドだけ上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」（Java には無い TypeScript のユーティリティ型）。
function makeTask(overrides?: Partial<DurableCronTask>): DurableCronTask {
  return {
    id: 'test001',
    cron: '*/5 * * * *',
    prompt: 'echo hello',
    recurring: true,
    createdAt: 1718000000000,
    lastFiredAt: null,
    ...overrides,
  };
}

describe('cronTasksFile', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-test-'));
    // Durable tasks live under the user runtime dir, not the working tree.
    // Redirect that base into the test temp dir so the per-project hash dir
    // lands under tmpDir instead of the real ~/.qwen.
    //
    // 日本語
    // 永続タスクは作業ツリーではなくユーザーの実行時ディレクトリに置かれる。その基準を
    // テスト用一時ディレクトリへ差し替え、プロジェクトごとのハッシュ名ディレクトリが本物の ~/.qwen
    // ではなく tmpDir 配下にできるようにする。
    Storage.setRuntimeBaseDir(tmpDir);
  });

  // 【補足】フックと保存先の差し替えを毎回元に戻し、テスト間で状態が漏れないようにする。
  afterEach(async () => {
    renameHook.current = null;
    accessHook.current = null;
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】ID だけ違うタスク群を書き込む／読み出して ID 一覧を返す小さなヘルパー。
  const writeIds = (...ids: string[]) =>
    writeCronTasks(
      tmpDir,
      ids.map((id) => makeTask({ id })),
    );
  const readIds = async () => (await readCronTasks(tmpDir)).map((t) => t.id);

  // 【補足】タスクファイルがプロジェクトの作業ツリー内ではなく、ユーザーの実行時ディレクトリ
  // （~/.qwen/tmp/<project-hash>/）に置かれることを検証。リポジトリにコミットされて
  // プロンプトインジェクションの入口になるのを防ぐ設計の確認。
  describe('getCronFilePath', () => {
    it('resolves to the per-project runtime dir, not the working tree', () => {
      const file = getCronFilePath('/project');
      expect(file).toBe(
        path.join(
          Storage.getGlobalTempDir(),
          getProjectHash('/project'),
          'scheduled_tasks.json',
        ),
      );
      // Crucially, not in the project working tree.
      // 重要: プロジェクトの作業ツリー内ではないこと。
      expect(file.startsWith('/project')).toBe(false);
      expect(file).not.toContain(`${path.sep}.qwen${path.sep}scheduled_tasks`);
    });
  });

  // 【補足】削除墓標のキー（通常のタスク ID、`session:` 付きセッションキー、JSON 配列形式の
  // 所有者キー、`legacy:` 付きキー）が互いに衝突しないことを検証。衝突すると、別のタスクの削除を
  // 誤って「このタスクが削除された」と判定してしまう。
  describe('deletion guard ids', () => {
    it('does not collide ordinary, owner, session or tagged guards', () => {
      const composite = JSON.stringify(['session-a', 'shared']);
      const ids = [
        'ordinary',
        composite,
        'session:session-a',
        'legacy:"ordinary"',
      ];
      const guards = [
        composite,
        cronTaskSessionDeletionId('session-a'),
        ...ids.map(cronTaskLegacyDeletionId),
      ];

      expect(new Set(guards).size).toBe(guards.length);
      expect(guards).toHaveLength(6);
      expect(cronTaskLegacyDeletionId('ordinary')).toBe('ordinary');
      expect(cronTaskLegacyDeletionId(composite)).toBe(
        `legacy:${JSON.stringify(composite)}`,
      );
      expect(cronTaskLegacyDeletionId('legacy:"ordinary"')).toBe(
        'legacy:' + JSON.stringify('legacy:"ordinary"'),
      );
    });
  });

  // 【補足】readCronTasks の検証。正しいデータは往復（write → read）で同一になること、
  // 不正なデータはファイル単位で例外にすること（一部だけ捨てて読み込まない）を確かめる。
  describe('readCronTasks', () => {
    const seedTask = (fields: object) =>
      seedTasksFile(tmpDir, JSON.stringify([{ ...makeTask(), ...fields }]));
    const expectInvalidEntry = () =>
      expect(readCronTasks(tmpDir)).rejects.toThrow(/Invalid task entry/);
    async function expectRoundTrip(overrides: Partial<DurableCronTask>) {
      const task = makeTask(overrides);
      await writeCronTasks(tmpDir, [task]);
      expect(await readCronTasks(tmpDir)).toEqual([task]);
    }

    it('returns [] when file does not exist', async () => {
      expect(await readCronTasks(tmpDir)).toEqual([]);
    });

    it.each([42, null])('rejects a non-string runId: %j', async (runId) => {
      await seedTask({ runs: [{ at: 1, runId }] });
      await expectInvalidEntry();
    });

    it('accepts a string runId', async () => {
      await seedTask({ runs: [{ at: 1, runId: 'natural-run' }] });
      expect((await readCronTasks(tmpDir))[0]?.runs?.[0]?.runId).toBe(
        'natural-run',
      );
    });

    // A file that exists but doesn't parse must throw, not read as an
    // empty schedule: [] would let a reload reconcile every loaded job
    // away and let the next write clobber the user's recoverable file.
    //
    // 日本語
    // 存在するのにパースできないファイルは、空のスケジュールとして読まず例外にしなければならない:
    // [] を返すと、リロード時に読み込み済みのジョブが全部削除扱いに整合（reconcile）され、
    // 次の書き込みでユーザーが手で復旧できたはずのファイルを上書きしてしまう。
    it('throws for malformed JSON', async () => {
      await seedTasksFile(tmpDir, 'NOT JSON{{{');
      await expect(readCronTasks(tmpDir)).rejects.toThrow(/Malformed JSON/);
    });

    it('throws for non-array JSON', async () => {
      await seedTasksFile(tmpDir, '{"foo":1}');
      await expect(readCronTasks(tmpDir)).rejects.toThrow(/JSON array/);
    });

    it('throws for invalid task entries', async () => {
      const data = [
        makeTask(),
        { id: 'bad', missing: 'fields' },
        makeTask({ id: 'good2' }),
      ];
      await seedTasksFile(tmpDir, JSON.stringify(data));
      await expectInvalidEntry();
    });

    it('throws for non-finite timestamps', async () => {
      // JSON.parse turns -1e999 into -Infinity — typeof number, but it
      // poisons date math downstream (new Date(-Infinity).toISOString()
      // throws mid-load). Must be rejected like any other corrupt field.
      //
      // 日本語
      // JSON.parse は -1e999 を -Infinity に変換する。typeof は number だが、後続の日付計算を壊す
      // （new Date(-Infinity).toISOString() は読み込み途中で例外を投げる）。他の壊れたフィールドと同様に拒否する。
      const raw = (createdAt: string, lastFiredAt: string) =>
        `[{"id":"t1","cron":"* * * * *","prompt":"p","recurring":true,` +
        `"createdAt":${createdAt},"lastFiredAt":${lastFiredAt}}]`;
      await seedTasksFile(tmpDir, raw('-1e999', 'null'));
      await expectInvalidEntry();
      await seedTasksFile(tmpDir, raw(`${Date.now()}`, '1e999'));
      await expectInvalidEntry();
    });

    it('reads valid tasks', async () => {
      const task = makeTask();
      await seedTasksFile(tmpDir, JSON.stringify([task]));
      const result = await readCronTasks(tmpDir);
      expect(result).toEqual([task]);
    });

    it('round-trips the optional name/enabled fields', () =>
      expectRoundTrip({ name: 'Weekly digest', enabled: false }));

    it('round-trips optional channel delivery metadata', () =>
      expectRoundTrip({
        delivery: {
          kind: 'channel',
          target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
        },
      }));

    // 【補足】配送先（delivery）メタデータの不正パターン: channelName の位置が違う、未知の type（topic）、
    // 未対応の threadId を含む。it.each は配列の各要素で同じテストを繰り返す（%# は要素番号）。
    it.each([
      {
        kind: 'channel',
        channelName: 'dingtalk',
        target: { type: 'user', id: 'user-1' },
      },
      {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'topic', id: 'topic-1' },
      },
      {
        kind: 'channel',
        target: {
          channelName: 'dingtalk',
          type: 'user',
          id: 'user-1',
          threadId: 'thread-1',
        },
      },
    ])('rejects malformed delivery metadata %#', async (delivery) => {
      await seedTask({ delivery });
      await expectInvalidEntry();
    });

    it('accepts legacy tasks with no name/enabled fields', async () => {
      // A task written before the fields existed must still read back. （フィールド追加前に書かれたタスクも読めなければならない）
      const legacy = makeTask();
      await seedTasksFile(tmpDir, JSON.stringify([legacy]));
      const result = await readCronTasks(tmpDir);
      expect(result[0]!.name).toBeUndefined();
      expect(result[0]!.enabled).toBeUndefined();
    });

    // 【補足】ゲート（gate: 発火前に実行して配信可否を決めるスクリプト）とその状態・実行履歴が
    // 往復できること。withTaskGate は gate と同じ値を condition（古いバージョン向けのヒューズ）にも書く。
    it('round-trips a gate, its status and a gated run', async () => {
      const gated = withTaskGate(
        makeTask({
          gateStatus: {
            lastAt: 1718000240000,
            lastOutcome: 'delivered',
            quietSinceDelivery: 0,
            lastDeliveredAt: 1718000240000,
            consecutiveFailures: 0,
          },
          runs: [{ at: 1718000240000, kind: 'scheduled', gate: 'delivered' }],
        }),
        './probe.sh',
      );
      await seedTasksFile(tmpDir, JSON.stringify([gated]));
      const [result] = await readCronTasks(tmpDir);
      expect(result).toMatchObject({
        gate: './probe.sh',
        condition: './probe.sh',
        gateStatus: { lastOutcome: 'delivered' },
        runs: [{ gate: 'delivered' }],
      });
    });

    it('treats the downgrade fuse as a gate, not as a legacy precondition', () => {
      const gated = withTaskGate(makeTask(), './probe.sh');
      expect(gated.condition).toBe('./probe.sh');
      expect(taskHasLegacyCondition(gated)).toBe(false);
      // Removing the gate removes the fuse with it, so this version does not
      // withhold the task as legacy afterwards.
      // ゲートを外すとヒューズ（condition）も一緒に外れるので、このバージョンがその後タスクを
      // 旧形式として保留することはない。
      const cleared = withTaskGate(gated, undefined);
      expect(cleared).not.toHaveProperty('gate');
      expect(cleared).not.toHaveProperty('condition');
      // A fuse written by this version but read by an older one stays a
      // legacy condition there: a bare `condition` is still fail-closed here.
      // このバージョンが書いたヒューズを古いバージョンが読むと旧前提条件として扱われる:
      // gate の無い素の `condition` は、このバージョンでも安全側（発火しない）に倒される。
      // 【補足】これにより古いバイナリへダウングレードしても、ゲートを無視して無条件に発火することがない。
      expect(
        taskHasLegacyCondition({
          ...makeTask(),
          condition: './probe.sh',
        } as DurableCronTask),
      ).toBe(true);
    });

    // 【補足】ゲート関連フィールドの不正値（空文字、非文字列、未知の結果値）はファイル全体の読み込みエラーになる。
    it.each([
      ['rejects an empty gate', { gate: '' }],
      ['rejects a non-string gate', { gate: 7 }],
      [
        'rejects a gate status with an unknown outcome',
        {
          gateStatus: {
            lastAt: 1718000240000,
            lastOutcome: 'maybe',
            quietSinceDelivery: 0,
            consecutiveFailures: 0,
          },
        },
      ],
      [
        'rejects a run entry with an unknown gate outcome',
        { runs: [{ at: 1718000240000, gate: 'skipped' }] },
      ],
    ])('%s', async (_label, over) => {
      await seedTasksFile(tmpDir, JSON.stringify([{ ...makeTask(), ...over }]));
      await expect(readCronTasks(tmpDir)).rejects.toThrow();
    });

    // 【補足】各フィールドの型違反（name が文字列でない、enabled が真偽値でない等）を一括で検証する。
    it.each([
      ['rejects a task whose name is not a string', { name: 123 }],
      ['rejects a task whose enabled is not a boolean', { enabled: 'yes' }],
      [
        'rejects a non-boolean session ownership marker',
        { sessionId: 'sess-1', sessionOwnedByTask: 'yes' },
      ],
      ['rejects an unknown session mode', { sessionMode: 'new' }],
      ['rejects a task whose runs is not an array', { runs: 'nope' }],
      [
        'rejects a run entry whose kind is not a string',
        { runs: [{ at: 1718000240000, kind: 7 }] },
      ],
      [
        'rejects a run entry whose withheld is not a boolean',
        { runs: [{ at: 1718000240000, withheld: 'yes' }] },
      ],
    ])('%s', async (_title, fields) => {
      await seedTask(fields);
      await expectInvalidEntry();
    });

    it('round-trips per-run session mode and dispatch failures', () =>
      expectRoundTrip({
        sessionMode: 'per_run',
        modelServiceId: 'qwen-max(openai)',
        groupId: 'group-1',
        runs: [
          { at: 1718000240000, kind: 'scheduled', sessionDispatchFailed: true },
        ],
      }));

    // 【補足】ルーティング ID が上限長を超える、または改行（制御文字）を含む場合は拒否する。
    // 改行を許すとログや出力に偽の行（'qwen serve: forged'）を差し込めてしまうため。
    it.each(['modelServiceId', 'groupId'] as const)(
      'rejects an unsafe %s',
      async (field) => {
        for (const value of [
          'x'.repeat(MAX_CRON_TASK_ROUTING_ID_LENGTH + 1),
          'value\nqwen serve: forged',
        ]) {
          await seedTask({ sessionMode: 'per_run', [field]: value });
          await expectInvalidEntry();
        }
      },
    );

    it('strips routing fields from a persistent task instead of failing the file', async () => {
      // A version downgrade or hand edit can strand routing fields on a
      // non-per-run task. They are inert without per-run dispatch, so read
      // normalizes them away — the same normalization the PATCH route applies
      // on write — rather than making the whole schedule unreadable.
      //
      // 日本語
      // バージョンのダウングレードや手編集で、per_run でないタスクにルーティング用フィールドが
      // 取り残されることがある。per-run ディスパッチが無ければ効果が無いので、読み込み時に取り除いて
      // 正規化する（PATCH ルートが書き込み時に行うのと同じ正規化）。スケジュール全体を読めなくはしない。
      await seedTask({
        sessionMode: 'persistent',
        modelServiceId: 'qwen-max(openai)',
        groupId: 'group-1',
      });

      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).not.toHaveProperty('modelServiceId');
      expect(tasks[0]).not.toHaveProperty('groupId');
      expect(tasks[0]?.sessionMode).toBe('persistent');
    });

    // 129–256 characters: session creation always allowed these, so the task
    // file must too, or a valid session model id could never be scheduled.
    // 129〜256 文字: セッション作成では以前からこの長さを許していたので、タスクファイルも許さなければ
    // 有効なセッションのモデル ID がスケジュールできなくなる。
    it('accepts a routing id within the shared session cap', () =>
      expectRoundTrip({
        sessionMode: 'per_run',
        modelServiceId: 'm'.repeat(200),
        groupId: 'g'.repeat(200),
      }));

    it('round-trips the optional runs history', () =>
      expectRoundTrip({
        lastFiredAt: 1718000300000,
        runs: [
          { at: 1718000240000, kind: 'scheduled' },
          { at: 1718000300000, kind: 'catch-up' },
        ],
      }));

    it('accepts a run entry with no kind (defaults on read)', async () => {
      await seedTask({ runs: [{ at: 1718000240000 }] });
      const result = await readCronTasks(tmpDir);
      expect(result[0]!.runs).toEqual([{ at: 1718000240000 }]);
    });

    it('rejects a run entry with a non-finite/absent timestamp', async () => {
      await seedTask({ runs: [{ kind: 'scheduled' }] });
      await expectInvalidEntry();
      // -Infinity (from -1e999) is typeof number but not finite — must reject. （-1e999 由来の -Infinity は number 型だが有限でないので拒否する）
      await seedTasksFile(
        tmpDir,
        `[{"id":"t1","cron":"* * * * *","prompt":"p","recurring":true,` +
          `"createdAt":1718000000000,"lastFiredAt":null,"runs":[{"at":-1e999}]}]`,
      );
      await expectInvalidEntry();
    });

    it('round-trips a run entry with the legacy withheld marker', () =>
      expectRoundTrip({
        lastFiredAt: 1718000300000,
        runs: [{ at: 1718000300000, kind: 'scheduled', withheld: true }],
      }));
  });

  // 【補足】実行履歴リング（runs）に 1 件追加する純粋関数 appendCronRun の検証:
  // 時刻順の挿入、undefined を空配列扱い、入力を変更しない（イミュータブル）、上限 MAX_TASK_RUNS で古い順に捨てる。
  describe('appendCronRun', () => {
    it('keeps the ring in time order when an older slot is booked late', () => {
      // A gated fire is booked when its gate settles, under its own slot,
      // after a manual run booked meanwhile.
      // ゲート付きの発火はゲートの結果が確定した時点で、自分のスロット時刻で記録される。
      // その間に手動実行が先に記録されていても、履歴は時刻順に並ぶ必要がある。
      const runs = appendCronRun(
        appendCronRun([{ at: 60_000, kind: 'scheduled' }], {
          at: 150_500,
          kind: 'manual',
        }),
        { at: 120_000, kind: 'scheduled', gate: 'delivered' },
      );
      expect(runs.map((run) => run.at)).toEqual([60_000, 120_000, 150_500]);
    });

    it('appends newest-last, treating absent history as empty', () => {
      const once = appendCronRun(undefined, { at: 1, kind: 'scheduled' });
      expect(once).toEqual([{ at: 1, kind: 'scheduled' }]);
      const twice = appendCronRun(once, { at: 2, kind: 'catch-up' });
      expect(twice).toEqual([
        { at: 1, kind: 'scheduled' },
        { at: 2, kind: 'catch-up' },
      ]);
    });

    it('is pure — does not mutate the input array', () => {
      const input = [{ at: 1, kind: 'scheduled' as const }];
      const result = appendCronRun(input, { at: 2 });
      expect(input).toEqual([{ at: 1, kind: 'scheduled' }]);
      expect(result).toHaveLength(2);
    });

    it('caps at MAX_TASK_RUNS, dropping the oldest', () => {
      let runs: ReturnType<typeof appendCronRun> = [];
      for (let i = 0; i < MAX_TASK_RUNS + 5; i++) {
        runs = appendCronRun(runs, { at: i });
      }
      expect(runs).toHaveLength(MAX_TASK_RUNS);
      // Oldest five dropped: the window is the last MAX_TASK_RUNS entries. （最古の 5 件が捨てられ、末尾 MAX_TASK_RUNS 件が残る）
      expect(runs[0]!.at).toBe(5);
      expect(runs[runs.length - 1]!.at).toBe(MAX_TASK_RUNS + 4);
    });
  });

  // 【補足】per_run モードで、発火時刻に対応する実行記録へ「実際に実行されたセッション ID」と
  // 「新規セッション作成の失敗」を書き込む annotateCronRunSession の検証。
  describe('annotateCronRunSession', () => {
    const task = makeTask({
      runs: [
        { at: 1, kind: 'scheduled', sessionId: 'controller' },
        { at: 2, kind: 'scheduled' },
      ],
    });

    it('stamps the fresh session onto the run fired at that minute', () => {
      const next = annotateCronRunSession(task, 2, { sessionId: 'child-1' });
      expect(next.runs).toEqual([
        { at: 1, kind: 'scheduled', sessionId: 'controller' },
        { at: 2, kind: 'scheduled', sessionId: 'child-1' },
      ]);
      // Pure — the stored task and its runs are untouched. （純粋関数: 保存済みタスクとその runs は変更されない）
      expect(task.runs![1]).toEqual({ at: 2, kind: 'scheduled' });
    });

    it('records a failed dispatch with the session that ran it instead', () => {
      const failed = annotateCronRunSession(task, 1, {
        sessionId: 'controller',
        dispatchFailed: true,
      });
      expect(failed.runs![0]).toEqual({
        at: 1,
        kind: 'scheduled',
        sessionId: 'controller',
        sessionDispatchFailed: true,
      });
      // A later success clears the marker and replaces the session. （後で成功すれば失敗マーカーは消え、セッション ID も置き換わる）
      const recovered = annotateCronRunSession(failed, 1, {
        sessionId: 'child-2',
      });
      expect(recovered.runs![0]).toEqual({
        at: 1,
        kind: 'scheduled',
        sessionId: 'child-2',
      });
    });

    // 【補足】一致する実行が無いときは同一参照（toBe）を返すこと。呼び出し側は参照の同一性で
    // 「変更なし＝書き込み不要」を判断するため重要。
    it('returns the task unchanged when no run matches', () => {
      expect(annotateCronRunSession(task, 3, { sessionId: 'x' })).toBe(task);
      const bare = makeTask();
      expect(annotateCronRunSession(bare, 1, { sessionId: 'x' })).toBe(bare);
    });
  });

  // 【補足】writeCronTasks の検証。特にシンボリックリンクを経由して外部ファイルを上書きしない
  // （アトミック書き込みでリンク自体を置き換える）というセキュリティ上の性質を確認する。
  describe('writeCronTasks', () => {
    const readFileJson = async () =>
      JSON.parse(await fs.readFile(getCronFilePath(tmpDir), 'utf-8'));

    it('creates the tasks dir if missing', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      expect(await readFileJson()).toHaveLength(1);
    });

    it('overwrites existing file', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      await writeCronTasks(tmpDir, []);
      expect(await readFileJson()).toEqual([]);
    });

    it('replaces a symlink at the tasks path instead of writing through it', async () => {
      // A pre-placed symlink at the tasks path (e.g. a tampered runtime dir)
      // must be replaced, not written through to clobber its target.
      // タスクファイルの位置に事前に置かれたシンボリックリンク（例: 改ざんされた実行時ディレクトリ）は、
      // リンク先へ書き込んで上書きするのではなく、リンク自体を置き換えなければならない。
      await fs.mkdir(path.dirname(getCronFilePath(tmpDir)), {
        recursive: true,
      });
      const outside = path.join(tmpDir, 'outside.txt');
      await fs.writeFile(outside, 'PROTECTED');
      await fs.symlink(outside, getCronFilePath(tmpDir));

      await writeCronTasks(tmpDir, [makeTask()]);

      // Target untouched; the tasks path is now a regular file with the tasks. （リンク先は無傷で、タスクファイルの位置は今やタスクが入った通常ファイルになっている）
      expect(await fs.readFile(outside, 'utf-8')).toBe('PROTECTED');
      expect((await fs.lstat(getCronFilePath(tmpDir))).isSymbolicLink()).toBe(
        false,
      );
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });
  });

  describe('addCronTask', () => {
    it('appends to existing tasks', async () => {
      await writeIds('first');
      await addCronTask(tmpDir, makeTask({ id: 'second' }));
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(2);
      expect(tasks[1]!.id).toBe('second');
    });

    // 【補足】同じ ID のタスクを追加すると例外になり、既存タスクが重複・上書きされないこと。
    it('rejects an id collision without duplicating the existing task', async () => {
      await addCronTask(tmpDir, makeTask({ id: 'shared-id' }));

      await expect(
        addCronTask(tmpDir, makeTask({ id: 'shared-id', prompt: 'other' })),
      ).rejects.toThrow('scheduled task id already exists: shared-id');
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.prompt).toBe('echo hello');
    });

    it('creates file when none exists', async () => {
      await addCronTask(tmpDir, makeTask());
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });
  });

  describe('removeCronTasks', () => {
    it('removes tasks by id', async () => {
      await writeIds('keep', 'remove');
      await removeCronTasks(tmpDir, ['remove']);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.id).toBe('keep');
    });

    it('handles missing ids gracefully', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      await removeCronTasks(tmpDir, ['nonexistent']);
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });

    it('returns the number of tasks removed', async () => {
      await writeIds('a', 'b');
      expect(await removeCronTasks(tmpDir, ['a', 'b', 'missing'])).toBe(2);
      expect(await removeCronTasks(tmpDir, ['a'])).toBe(0);
    });

    it('leaves no trace when nothing matches', async () => {
      // A miss must not create the tasks dir or touch a lock file. （一致が無ければタスクディレクトリを作らず、ロックファイルにも触れない）
      expect(await removeCronTasks(tmpDir, ['ghost'])).toBe(0);
      await expect(
        fs.stat(path.dirname(getCronFilePath(tmpDir))),
      ).rejects.toThrow();
    });

    // 【補足】競合状態の再現: removeCronTasks はまずロック無しでファイルの存在を確認（access）し、
    // 一致が無ければ早期に抜ける最適化がある。その確認の直後に別の書き手が 'restored' を書き戻した場合でも、
    // ロック下で再読み込みして確実に削除することを検証する。
    // 手順: 1) access フックで停止 → 2) その間に 'restored' を書き込む → 3) 停止を解除 → 4) 削除件数 1 を確認。
    it('removes a task restored after the initial file check', async () => {
      const filePath = getCronFilePath(tmpDir);
      await writeIds('keep');
      let releaseAccess!: () => void;
      let markAccessed!: () => void;
      const accessed = new Promise<void>((resolve) => {
        markAccessed = resolve;
      });
      accessHook.current = async (target) => {
        if (target !== filePath) return;
        accessHook.current = null;
        markAccessed();
        await new Promise<void>((resolve) => {
          releaseAccess = resolve;
        });
      };

      const removal = removeCronTasks(tmpDir, ['restored']);
      await accessed;
      await writeIds('keep', 'restored');
      releaseAccess();

      expect(await removal).toBe(1);
      expect(await readIds()).toEqual(['keep']);
    });
  });

  // 【補足】UUID 形式のセッション ID は小文字に正規化されるが、UUID でない ID（旧形式やエージェント
  // アリーナ用の `<uuid>-agent-A`）は大文字小文字を区別したまま残すこと。
  it('canonicalizes UUID deletion keys while keeping legacy and Arena IDs distinct', () => {
    const uuid = 'ABCDEF12-3456-4789-ABCD-123456789ABC';
    expect(cronTaskSessionDeletionId(uuid)).toBe(
      `session:${uuid.toLowerCase()}`,
    );
    expect(cronTaskSessionDeletionId('legacy-A')).not.toBe(
      cronTaskSessionDeletionId('legacy-a'),
    );
    expect(cronTaskSessionDeletionId(`${uuid}-agent-A`)).toBe(
      `session:${uuid}-agent-A`,
    );
  });

  // 【補足】updateCronTasks（ロック付き read-modify-write）の検証。削除墓標ファイル `.deletions` の
  // 世代管理、破損時の再構築、プロセス間ロック、競合時の安全性を中心に確認する。
  describe('updateCronTasks', () => {
    // 【補足】`.deletions` サイドカーファイルの JSON 形（テストで直接読むための型）。
    // entries は [タスク ID, 削除世代番号] の組の配列。
    type DeletionState = {
      version: number;
      incarnation: string;
      watermark: number;
      evictedThrough: number;
      historyLost: boolean;
      entries: Array<[string, number]>;
    };
    const statePath = () => `${getCronFilePath(tmpDir)}.deletions`;
    const readState = async () =>
      JSON.parse(await fs.readFile(statePath(), 'utf8')) as DeletionState;
    // 【補足】クラッシュしたプロセスが残したような「古い」ロックファイルを作る。mtime を 60 秒前にして
    // 期限切れ（stale）と判定されるようにする。
    const seedStaleLock = async () => {
      const lockPath = `${getCronFilePath(tmpDir)}.lock`;
      await seedFile(lockPath, '99999');
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(lockPath, past, past);
      return lockPath;
    };

    // 【補足】墓標は最大 10,000 件。旧形式（version 2）を読み込んで新形式（version 3）へ移行しつつ、
    // 上限超過時は最古のエントリを追い出し、その世代番号を evictedThrough に記録する。
    // 追い出された ID（old-0）を再削除しても、古い世代番号を再利用せず新しい番号（3）を払い出すことを確認。
    it('bounds deletion generations without reusing an evicted generation', async () => {
      await writeCronTasks(tmpDir, []);
      await seedFile(
        statePath(),
        JSON.stringify({
          version: 2,
          watermark: 1,
          entries: Array.from({ length: 10_000 }, (_, index) => [
            `old-${index}`,
            1,
          ]),
        }),
      );

      expect(await removeCronTasks(tmpDir, ['newest'])).toBe(0);
      let state = await readState();
      expect(state.version).toBe(3);
      expect(state.incarnation).toBe('v2');
      expect(state.evictedThrough).toBe(1);
      expect(state.historyLost).toBe(false);
      expect(state.entries).toHaveLength(10_000);
      expect(state.entries.at(-1)).toEqual(['newest', 2]);
      expect(state.entries.some(([id]) => id === 'old-0')).toBe(false);

      expect(await removeCronTasks(tmpDir, ['old-0'])).toBe(0);
      state = await readState();
      expect(state.entries).toHaveLength(10_000);
      expect(state.entries.at(-1)).toEqual(['old-0', 3]);
      expect(state.watermark).toBe(3);
      expect(state.evictedThrough).toBe(1);
    });

    it('rebuilds a corrupt deletion sidecar instead of failing the update', async () => {
      // The tick's fire/removal persist rides on this path, so a torn sidecar
      // (the atomic write's in-place fallback can leave one after a crash)
      // must not veto the tasks write, or the removal is lost and the
      // one-shot wedges as a zombie. The state is rebuilt from empty; a
      // pre-corruption generation an in-flight restore observed can no
      // longer match, so the restore declines safely.
      //
      // 日本語
      // スケジューラーの tick による発火／削除の永続化はこの経路に乗っているので、途中で切れた
      // サイドカー（アトミック書き込みのその場上書きフォールバックがクラッシュ後に残しうる）が
      // タスクの書き込みを拒否してはならない。拒否すると削除が失われ、ワンショットタスクがゾンビとして
      // 居座る。状態は空から再構築される。破損前の世代を観測していた進行中の復元処理は、もはや
      // 一致しなくなるので安全に復元を見送る。
      // 【補足】再構築したことは historyLost: true として記録される。
      await writeIds('task-1');
      await seedFile(statePath(), JSON.stringify({ version: 1, entries: [] }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        expect(await removeCronTasks(tmpDir, ['task-1'])).toBe(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('.deletions'),
        );
      } finally {
        warn.mockRestore();
      }

      expect(await readCronTasks(tmpDir)).toEqual([]);
      expect(await readState()).toEqual({
        version: 3,
        incarnation: expect.any(String),
        watermark: 1,
        evictedThrough: 0,
        historyLost: true,
        entries: [['task-1', 1]],
      });
    });

    // 【補足】isCronTaskDeletionObservationIntact の総合シナリオ。「観測 → 何か起きる → 再観測」を繰り返し、
    // 次の 3 つの履歴喪失（破損による再構築、上限超過の追い出し、サイドカー削除）を「変化あり」と判定し、
    // 無関係な ID の削除だけなら「変化なし」と判定することを確認する。
    // observe() は updateCronTasks の observeDeletionIds / onDeletionGenerations で現在の世代を取得するヘルパー。
    it('treats lost deletion history from corrupt rebuild, eviction, or sidecar removal as changed while keeping intact controls valid', async () => {
      const observe = async (ids: string[]) => {
        let observation: CronTaskDeletionObservation | undefined;
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          observeDeletionIds: ids,
          onDeletionGenerations: (generations, history) => {
            observation = { generations, history };
          },
        });
        return observation;
      };

      await writeIds('target', 'other');
      const atEnoent = await observe(['target']);
      expect(atEnoent?.history).toEqual({
        incarnation: null,
        watermark: 0,
        evictedThrough: 0,
        historyLost: false,
      });

      // Intact no-delete and unrelated-delete controls stay valid. （削除なし・無関係な削除という正常系の対照ケースは「変化なし」のまま）
      expect(
        isCronTaskDeletionObservationIntact(
          atEnoent,
          await observe(['target']),
          ['target'],
        ),
      ).toBe(true);
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['other'],
      });
      const afterUnrelated = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(atEnoent, afterUnrelated, [
          'target',
        ]),
      ).toBe(true);

      // Corrupt rebuild after deleting target rejects both ENOENT and pre-rebuild observations. （target 削除後に破損→再構築されると、ファイル未作成時点・再構築前のどちらの観測も否定される）
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['target'],
      });
      await seedFile(statePath(), '{corrupt');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          deletionIds: ['unrelated-after-corrupt'],
        });
      } finally {
        warn.mockRestore();
      }
      const afterRebuild = await observe(['target']);
      expect(afterRebuild?.generations.get('target')).toBe(0);
      expect(
        isCronTaskDeletionObservationIntact(atEnoent, afterRebuild, ['target']),
      ).toBe(false);
      expect(
        isCronTaskDeletionObservationIntact(afterUnrelated, afterRebuild, [
          'target',
        ]),
      ).toBe(false);

      // New observations taken after rebuild still allow intact unrelated deletes. （再構築後に取り直した観測なら、無関係な削除は引き続き「変化なし」）
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['unrelated-2'],
      });
      const afterPostRebuildUnrelated = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(
          afterRebuild,
          afterPostRebuildUnrelated,
          ['target'],
        ),
      ).toBe(true);

      // Evicting target past the 10,000-entry cap rejects pre-eviction observations. （10,000 件の上限を超えて target が追い出されると、追い出し前の観測は否定される）
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['target'],
      });
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: Array.from({ length: 10_000 }, (_, i) => `evict-${i}`),
      });
      const afterEviction = await observe(['target']);
      expect(afterEviction?.generations.get('target')).toBe(0);
      expect(
        isCronTaskDeletionObservationIntact(
          afterPostRebuildUnrelated,
          afterEviction,
          ['target'],
        ),
      ).toBe(false);

      // An observation taken after eviction still allows a newer unrelated delete. （追い出し後に取った観測なら、その後の無関係な削除は許容される）
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['unrelated-after-eviction'],
      });
      const afterPostEvictionUnrelated = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(
          afterEviction,
          afterPostEvictionUnrelated,
          ['target'],
        ),
      ).toBe(true);

      // Removing the sidecar file invalidates any prior non-ENOENT observation. （サイドカーファイルを削除すると、ファイルが存在した時点の観測はすべて無効になる）
      await fs.rm(statePath(), { force: true });
      const afterSidecarRemoved = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(
          afterPostEvictionUnrelated,
          afterSidecarRemoved,
          ['target'],
        ),
      ).toBe(false);
    });

    it('skips the deletion observation when the sidecar is unreadable', async () => {
      // "Unknown" must not be fabricated into "never deleted" (generation 0):
      // with no observation recorded, a consumer declines to restore.
      // 「不明」を「一度も削除されていない」（世代 0）にでっち上げてはならない:
      // 観測が記録されなければ、利用側は復元を見送る。
      await writeIds('task-1');
      await seedFile(statePath(), '{torn');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const onDeletionGenerations = vi.fn();
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          observeDeletionIds: ['task-1'],
          onDeletionGenerations,
        });

        expect(onDeletionGenerations).not.toHaveBeenCalled();
        // The tasks file itself is untouched and still readable. （タスクファイル自体は手付かずで、引き続き読める）
        expect(await readCronTasks(tmpDir)).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    // 【補足】削除世代がメモリではなくファイルで共有されることの検証。vi.resetModules() で
    // モジュールを読み直し「別プロセス」を模擬して削除し、元のモジュールから世代 0 → 1 の変化が見えることを確認する。
    it('shares deletion generations across module instances', async () => {
      const taskId = 'cross-process-delete';
      const observedGeneration = async () => {
        let generation: number | undefined;
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          observeDeletionIds: [taskId],
          onDeletionGenerations: (generations) => {
            generation = generations.get(taskId);
          },
        });
        return generation;
      };
      await writeIds(taskId);
      const beforeDelete = await observedGeneration();

      vi.resetModules();
      const { Storage: otherStorage } = await import('../config/storage.js');
      otherStorage.setRuntimeBaseDir(tmpDir);
      try {
        const otherProcess = await import('./cronTasksFile.js');
        expect(await otherProcess.removeCronTasks(tmpDir, [taskId])).toBe(1);
      } finally {
        otherStorage.setRuntimeBaseDir(null);
      }

      const afterDelete = await observedGeneration();
      expect(beforeDelete).toBe(0);
      expect(afterDelete).toBe(1);
    });

    it('applies the mutation in a single read-modify-write', async () => {
      await writeIds('a', 'b');
      await updateCronTasks(tmpDir, (tasks) =>
        tasks
          .filter((t) => t.id !== 'b')
          .map((t) => ({ ...t, lastFiredAt: 9999999 })),
      );
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.id).toBe('a');
      expect(tasks[0]!.lastFiredAt).toBe(9999999);
    });

    // 【補足】10 件の addCronTask を Promise.all で同時に走らせても、ミューテックス＋ロックで直列化されるため
    // 1 件も失われない（後勝ちの上書きが起きない）ことを確認。
    it('does not lose mutations under concurrent updates', async () => {
      const ids = Array.from({ length: 10 }, (_, i) => `task-${i}`);
      await Promise.all(ids.map((id) => addCronTask(tmpDir, makeTask({ id }))));
      expect((await readIds()).sort()).toEqual([...ids].sort());
    });

    // 【補足】mutate が入力配列をそのまま返したら書き込みを省略すること。mtime を過去にしておき、
    // 更新されていないことで確認する。不要な書き込みは他セッションのファイル監視による無駄なリロードを招く。
    it('skips the write when mutate returns the input unchanged', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      const filePath = getCronFilePath(tmpDir);
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(filePath, past, past);

      await updateCronTasks(tmpDir, (tasks) => tasks);

      const stat = await fs.stat(filePath);
      expect(stat.mtimeMs).toBeLessThan(Date.now() - 30_000);
    });

    // 【補足】assertCanCommit は「書き込む直前」に呼ばれる呼び出し元のガード。例外を投げたら
    // 書き込みは行われない（例: スケジューラーの世代が既に閉じられた後の古い更新を捨てる）。
    it('checks the caller guard at the commit boundary', async () => {
      await writeIds('existing');
      const assertCanCommit = vi.fn(() => {
        throw new Error('generation closed');
      });

      await expect(
        updateCronTasks(
          tmpDir,
          (tasks) => [...tasks, makeTask({ id: 'stale' })],
          { assertCanCommit },
        ),
      ).rejects.toThrow('generation closed');

      expect(assertCanCommit).toHaveBeenCalledOnce();
      expect(await readIds()).toEqual(['existing']);
    });

    // 【補足】クラッシュしたプロセスが残した古いロックは奪取され、更新が永久に止まらないこと。
    it('steals a stale update lock left by a crashed holder', async () => {
      await seedStaleLock();
      await addCronTask(tmpDir, makeTask());
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });

    // 【補足】壊れたファイルの上では更新を拒否し、手で復旧できる内容を上書きしないこと。
    it('refuses to clobber a malformed file', async () => {
      await seedTasksFile(tmpDir, 'NOT JSON{{{');
      await expect(
        updateCronTasks(tmpDir, (tasks) => tasks.filter(() => true)),
      ).rejects.toThrow(/Malformed JSON/);
      // The corrupted (hand-recoverable) content survives untouched. （壊れた＝手で復旧可能な内容は手付かずのまま残る）
      expect(await fs.readFile(getCronFilePath(tmpDir), 'utf-8')).toBe(
        'NOT JSON{{{',
      );
    });

    it('refuses to clobber a file with invalid task entries', async () => {
      const raw = JSON.stringify([makeTask(), { id: 'bad' }]);
      await seedTasksFile(tmpDir, raw);
      await expect(
        updateCronTasks(tmpDir, (tasks) => [
          ...tasks,
          makeTask({ id: 'new-task' }),
        ]),
      ).rejects.toThrow(/Invalid task entry/);
      expect(await fs.readFile(getCronFilePath(tmpDir), 'utf-8')).toBe(raw);
    });

    // 【補足】古いロック奪取の競合: 実装は「stat で古いと判定 → 脇へ rename → 移動したものが新しければ link で戻す」。
    // rename の直前に別プロセスが新しいロックを作った場合、それを壊さず元に戻し、更新はそのロックが
    // 解放されるまで待機し続けることを検証する。
    it('does not displace a fresh lock created after the stale inspection', async () => {
      const lockPath = await seedStaleLock();

      // Between the stat seeing a stale lock and the rename-aside, a
      // competing process clears the stale lock and creates a fresh one.
      // stat が古いロックを見てから脇へ rename するまでの間に、競合するプロセスが古いロックを消して
      // 新しいロックを作る。
      renameHook.current = async (src) => {
        if (src !== lockPath) return;
        renameHook.current = null;
        await fs.rm(lockPath, { force: true });
        await fs.writeFile(lockPath, '88888'); // fresh mtime — live holder （mtime が新しい＝生きている保持者）
      };

      const update = updateCronTasks(tmpDir, (tasks) => [
        ...tasks,
        makeTask({ id: 'after-race' }),
      ]);

      // The yanked fresh lock must be restored, not destroyed, and the
      // update must stay blocked behind it.
      // 横取りされた新しいロックは破棄されずに元へ戻され、更新はその後ろで待たされ続けなければならない。
      await vi.waitFor(async () => {
        expect(await fs.readFile(lockPath, 'utf-8')).toBe('88888');
        const entries = await fs.readdir(path.dirname(lockPath));
        expect(entries.filter((e) => e.includes('.lock.stale.'))).toEqual([]);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await fs.readFile(lockPath, 'utf-8')).toBe('88888');

      // The live holder releases; the blocked update proceeds. （生きている保持者がロックを解放すると、待っていた更新が進む）
      await fs.unlink(lockPath);
      await update;
      expect(await readIds()).toContain('after-race');
    });
  });

  describe('generateCronTaskId', () => {
    it('returns an 8-character base36 id', () => {
      expect(generateCronTaskId()).toMatch(/^[a-z0-9]{8}$/);
    });

    it('is very unlikely to collide across calls', () => {
      const ids = new Set(
        Array.from({ length: 200 }, () => generateCronTaskId()),
      );
      // 36^8 space — 200 draws essentially never collide (P ~ 1e-8). Assert
      // near-uniqueness with a tiny margin so this can't flake.
      // 36^8 の空間から 200 個引いてもまず衝突しない（確率 約 1e-8）。わずかな余裕を持たせて
      // 「ほぼ一意」を確認し、テストが不安定（flaky）にならないようにする。
      expect(ids.size).toBeGreaterThan(195);
    });
  });
});
