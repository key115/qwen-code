/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: manager.ts の MemoryManager（自動メモリ機能のバックグラウンドタスクを
// スケジュール・直列化・追跡するオーケストレーター）のユニットテスト。
// 検証対象は主に次のとおり:
// - scheduleMetadataMigration（旧形式メモリのメタデータ移行）、scheduleExtract（会話からの知識抽出）と
//   そのケイデンス（何ターンごとに抽出するか）、scheduleDream / scheduleUserDream（記憶の整理統合）、
//   scheduleSkillReview（スキル自動生成レビュー）、forget / recall / getStatus / drain / cancelTask など。
// 実処理（extract.ts / dream.ts / user-dream.ts / skillReviewAgentPlanner.ts の LLM 呼び出し）は
// vi.mock で差し替え、MemoryManager の「いつ・何を・どの順で走らせるか」の制御だけを検証する。
// 本体は config/config.ts の Config.getMemoryManager() 経由で core/client.ts などから呼ばれる。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExtractResult,
  ScheduleSkillReviewParams,
  MemoryTaskRecord,
} from './manager.js';
import { globalMemoryManager, MemoryManager } from './manager.js';
import { ensureAutoMemoryScaffold } from './store.js';
import {
  getAutoMemoryMetadataPath,
  getAutoMemoryConsolidationLockPath,
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  getUserAutoMemoryMetadataPath,
} from './paths.js';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import * as metadataMigration from './metadata-migration.js';
import { ToolNames } from '../tools/tool-names.js';

// ─── Mocks ────────────────────────────────────────────────────────────────────
// 日本語: ─── モック ───

// 【補足】vi.hoisted() はこのブロックを import より前（ファイル先頭）に巻き上げて実行させる。
// vi.mock() のファクトリはモジュール読み込み時に実行されるため、そこで参照するモック関数は
// vi.hoisted() で先に作っておく必要がある。テレメトリ（利用状況ログ）送信関数を監視用モックに差し替える。
const telemetryMocks = vi.hoisted(() => ({
  logMemoryExtract: vi.fn(),
  logMemoryDream: vi.fn(),
  logMemoryMigration: vi.fn(),
}));

// 【補足】importOriginal で本物のモジュールを読み込み、スプレッド構文 `...` で全エクスポートを残したまま
// 3 つのログ関数だけを上書きする（部分モック）。
vi.mock('../telemetry/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/index.js')>()),
  logMemoryExtract: telemetryMocks.logMemoryExtract,
  logMemoryDream: telemetryMocks.logMemoryDream,
  logMemoryMigration: telemetryMocks.logMemoryMigration,
}));

// Keep the real logger surface (isEnabled/gating) and observe only `warn`, so
// the cadence loss reports can be asserted instead of vanishing into a debug
// session this suite does not bind.
//
// 日本語
// ロガーの本物のインターフェース（isEnabled や出力の有効/無効判定）は残し、`warn` だけを観測する。
// こうすることで、ケイデンスの取りこぼし（loss）報告をアサートでき、このテストスイートが
// 紐付けていないデバッグセッションに消えてしまうことを防ぐ。
const { debugWarn } = vi.hoisted(() => ({ debugWarn: vi.fn() }));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => ({
      ...actual.createDebugLogger(tag),
      warn: debugWarn,
    }),
  };
});

// 【補足】実際の LLM 呼び出しを伴う重い処理（抽出・dream・ユーザー dream・スキルレビュー）をモック化する。
// user-dream.ts と skillReviewAgentPlanner.ts は、その他のエクスポート（recordUserAutoMemoryMutation 等）は
// 本物を使うため importOriginal で部分モックにしている。
vi.mock('./extract.js', () => ({
  runAutoMemoryExtract: vi.fn(),
}));

vi.mock('./dream.js', () => ({
  runManagedAutoMemoryDream: vi.fn(),
}));

vi.mock('./user-dream.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./user-dream.js')>()),
  runManagedUserAutoMemoryDream: vi.fn(),
}));

vi.mock('./skillReviewAgentPlanner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./skillReviewAgentPlanner.js')>()),
  runSkillReviewByAgent: vi.fn(),
}));

// 【補足】vi.mock は巻き上げられるので、ここで import するとモック版が得られる。
import { runAutoMemoryExtract } from './extract.js';
import { runManagedAutoMemoryDream } from './dream.js';
import {
  recordUserAutoMemoryMutation,
  runManagedUserAutoMemoryDream,
} from './user-dream.js';
import * as userDream from './user-dream.js';
import { runSkillReviewByAgent } from './skillReviewAgentPlanner.js';
import {
  content,
  fnCall,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────
// 日本語: ─── ヘルパー ───

// 【補足】テスト用の最小限の Config モック。MemoryManager が参照するメソッドだけを vi.fn() で用意し、
// overrides で個別に差し替えられる。`as unknown as Config` は Java のキャストに近い型アサーション
// （実行時の検査はなく、コンパイラに型を信じさせるだけ）。
function makeMockConfig(overrides: Partial<Config> = {}): Config {
  return {
    getManagedAutoMemoryEnabled: vi.fn().mockReturnValue(true),
    getManagedAutoDreamEnabled: vi.fn().mockReturnValue(true),
    getMemoryRecallMode: vi.fn().mockReturnValue('legacy'),
    // On by default here: these suites exercise the migration/dream machinery
    // itself. The opted-out behaviour has its own cases below.
    // 日本語: ここでは既定で有効にする。これらのスイートは移行 / dream の仕組みそのものを検証するため。
    // オプトアウト時の振る舞いは下に専用のテストケースがある。
    getStructuredMemoryRecallEnabled: vi.fn().mockReturnValue(true),
    isTrustedFolder: vi.fn().mockReturnValue(true),
    getSessionId: vi.fn().mockReturnValue('session-1'),
    getModel: vi.fn().mockReturnValue('test-model'),
    logEvent: vi.fn(),
    ...overrides,
  } as unknown as Config;
}

// A config whose memory-pressure monitor reports `level` (or a live getter).
// 日本語: メモリ圧迫モニター（memory-pressure monitor）が `level`（または動的に値を返す getter）を報告する Config。
// 【補足】isUnderMemoryPressure() による抽出の抑制などを検証するために使う。
const pressureConfig = (
  level: string | (() => string),
  extra: Partial<Config> = {},
) =>
  makeMockConfig({
    getMemoryPressureMonitor: vi.fn().mockReturnValue({
      getPressureLevel:
        typeof level === 'function'
          ? vi.fn(level)
          : vi.fn().mockReturnValue(level),
    }),
    ...extra,
  } as Partial<Config>);

// A promise plus its resolver, for holding a mocked task in flight.
// 日本語: Promise とその resolve 関数の組。モックしたタスクを「実行中」のまま保持しておくために使う。
// 【補足】テスト側から任意のタイミングで resolve() を呼び、非同期処理の進行順序を制御する。
// `let resolve!:` の `!` は確定代入アサーション（new Promise に渡したコールバックは同期的に実行され、そこで必ず代入されるとコンパイラに伝える）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// 【補足】runAutoMemoryExtract のモック戻り値を組み立てるヘルパー。cursor は「どのセッションのどこまで
// 処理したか」を表す。processedOffset が undefined ならプロパティ自体を省く（条件付きスプレッド）。
const extractResult = (
  sessionId: string,
  touchedTopics: ExtractResult['touchedTopics'] = [],
  processedOffset?: number,
): ExtractResult => ({
  touchedTopics,
  cursor: {
    sessionId,
    ...(processedOffset === undefined ? {} : { processedOffset }),
    updatedAt: new Date().toISOString(),
  },
});

// scheduleExtract params; a string history is one user turn.
// 日本語: scheduleExtract のパラメータ。history に文字列を渡すと 1 つのユーザーターンになる。
const extractParams = (
  projectRoot: string,
  sessionId: string,
  history: string | Content[] = 'hi',
  config?: Config,
) => ({
  projectRoot,
  sessionId,
  history: typeof history === 'string' ? [userText(history)] : history,
  ...(config ? { config } : {}),
});

// 【補足】scheduleSkillReview のパラメータ。toolCallCount（ツール呼び出し回数）が threshold 以上だと
// スキルレビューが起動する。既定値（25 回・しきい値 2）はその条件を満たしている。
const reviewParams = (
  projectRoot: string,
  overrides: Partial<ScheduleSkillReviewParams> = {},
): ScheduleSkillReviewParams => ({
  projectRoot,
  sessionId: 'sess',
  history: [userText('hi')],
  toolCallCount: 25,
  threshold: 2,
  skillsModified: false,
  config: makeMockConfig(),
  ...overrides,
});

// 【補足】fiveSessions: dream の起動条件（前回 dream 以降のセッション数が既定 5 以上）を満たすための
// セッションスキャナーのスタブ。emptyDream: 何も変更しなかった dream の結果。
const fiveSessions = async () =>
  Array.from({ length: 5 }, (_, i) => `sess-${i}`);
const emptyDream = () => ({
  touchedTopics: [],
  createdEntries: 0,
  updatedEntries: 0,
  deletedEntries: 0,
  dedupedEntries: 0,
  splitEntries: 0,
  keywordBackfilled: 0,
  systemMessage: undefined,
});

// Schedules a skill review, asserts it was scheduled, returns the final record.
// 日本語: スキルレビューをスケジュールし、'scheduled' になったことを確認して、最終的なタスクレコード（の Promise）を返す。
// 【補足】`result.promise!` の `!` は非 null アサーション（null/undefined でないとコンパイラに伝える）。
function reviewToRecord(mgr: MemoryManager, params: ScheduleSkillReviewParams) {
  const result = mgr.scheduleSkillReview(params);
  expect(result.status).toBe('scheduled');
  return result.promise!;
}

// 【補足】メモリのメタデータファイル（最終 dream 時刻など）を読み込んで JSON として返す。
// 交差型 `A & B` は両方の型のメンバーを持つ型。
const readMeta = async (projectRoot: string) =>
  JSON.parse(
    await fs.readFile(getAutoMemoryMetadataPath(projectRoot), 'utf-8'),
  ) as Record<string, unknown> & {
    lastDreamAt?: string;
    lastDreamSessionId?: string;
  };

const FOO_SKILL = '---\ndescription: Foo skill\n---\n# Foo\n';

// The agent CREATES the skills at run time (they did not exist before the
// review): staging only quarantines newly-created skills, so the mock must
// write the files when invoked rather than the test pre-creating them.
//
// 日本語
// エージェントは実行時にスキルを「作成」する（レビュー前には存在しなかった）。ステージング（隔離）は
// 新規作成されたスキルだけを対象にするので、テストで事前にファイルを作るのではなく、モックが
// 呼ばれたときにファイルを書き込む必要がある。
const agentCreatesSkills = (contents: string, files: string[]) =>
  vi.mocked(runSkillReviewByAgent).mockImplementation(async () => {
    for (const f of files) {
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, contents);
    }
    return { touchedSkillFiles: files };
  });

// Per-case temp project (mocks reset first). With `memory`, managed memory is
// forced local and scaffolded (at `scaffoldAt`, else now) for the case.
//
// 日本語
// テストケースごとの一時プロジェクト（先にモックをリセットする）。`memory` を指定すると、管理メモリを
// ローカルモードに強制し、そのケース用に（`scaffoldAt` の時刻、なければ現在時刻で）雛形を作る。
// 【補足】describe の中で呼ぶと beforeEach / afterEach を登録し、パスを保持するオブジェクトを返す。
// beforeEach 実行後に値が入るので、tmp.projectRoot はテスト本体の中で参照すること。
function useTempProject(prefix: string, memory?: { scaffoldAt?: string }) {
  const tmp = { tempDir: '', projectRoot: '', skillFilePath: '' };
  beforeEach(async () => {
    vi.resetAllMocks();
    if (memory) {
      process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
      clearAutoMemoryRootCache();
    }
    tmp.tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tmp.projectRoot = path.join(tmp.tempDir, 'project');
    await fs.mkdir(tmp.projectRoot, { recursive: true });
    tmp.skillFilePath = path.join(
      tmp.projectRoot,
      '.qwen/skills/auto-skill-foo/SKILL.md',
    );
    if (memory) {
      await ensureAutoMemoryScaffold(
        tmp.projectRoot,
        memory.scaffoldAt === undefined
          ? undefined
          : new Date(memory.scaffoldAt),
      );
    }
  });
  afterEach(async () => {
    if (memory) {
      delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      clearAutoMemoryRootCache();
    }
    await fs.rm(tmp.tempDir, { recursive: true, force: true });
  });
  return tmp;
}

// 【補足】MemoryManager 全体のテスト。以下、機能ごとに describe でグループ化されている。
describe('MemoryManager', () => {
  // 【補足】メタデータ移行（旧形式のメモリファイルを構造化形式に移行するバックグラウンドタスク）の
  // スケジューリングを検証する。ドメイン（project / user / team）ごとに 1 タスクだけ走ること、
  // キャンセル、失敗時の再試行、dream の一時停止との関係などを確認する。
  describe('metadata migration scheduling', () => {
    let tempDir: string;
    let projectRoot: string;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mgr-migration-'));
      projectRoot = path.join(tempDir, 'project');
      process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'global');
      clearAutoMemoryRootCache();
      await ensureAutoMemoryScaffold(projectRoot);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      clearAutoMemoryRootCache();
      await fs.rm(tempDir, { recursive: true, force: true });
    });

    // 【補足】旧形式（legacy）のメモリファイルを作るヘルパー。frontmatter（--- で囲んだメタデータ）が
    // type だけの古い形式で、移行対象として検出される。
    async function writeLegacy(root: string, name: string): Promise<void> {
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(
        path.join(root, name),
        ['---', 'type: project', '---', 'Legacy body.'].join('\n'),
        'utf-8',
      );
    }

    // 【補足】project と user は別ドメインとして同時に移行が走れること、同一ドメインの重複スケジュールは
    // 候補スキャンもせずに 'running' でスキップされること（別インスタンスの MemoryManager からでも同様）、
    // 完了後に getStatus が completed を報告することを検証する。
    it('runs one task per domain while project and user migrate independently', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      await writeLegacy(getUserAutoMemoryRoot(), 'user.md');
      const scan = vi.spyOn(
        metadataMigration,
        'scanMemoryMetadataMigrationCandidates',
      );
      const resolvers = new Map<string, () => void>();
      vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      ).mockImplementation(
        ({ scope }) =>
          new Promise((resolve) => {
            resolvers.set(scope, () =>
              resolve({
                filesScanned: 1,
                legacyFiles: 1,
                remainingLegacyFiles: 0,
                attempted: 1,
                committed: 1,
                conflicts: 0,
                failed: 0,
                agentDurationMs: 1,
                inputTokens: 1,
                outputTokens: 1,
                totalTokens: 2,
              }),
            );
          }),
      );

      const manager = new MemoryManager();
      const config = makeMockConfig();
      const project = await manager.scheduleMetadataMigration({
        projectRoot,
        scope: 'project',
        config,
      });
      const user = await manager.scheduleMetadataMigration({
        projectRoot,
        scope: 'user',
        config,
      });

      expect(project.status).toBe('scheduled');
      expect(user.status).toBe('scheduled');
      await expect(manager.getStatus(projectRoot)).resolves.toMatchObject({
        migrationRunning: true,
        migrationTasks: expect.arrayContaining([
          expect.objectContaining({ id: project.taskId, status: 'running' }),
          expect.objectContaining({ id: user.taskId, status: 'running' }),
        ]),
      });
      const scansBeforeDuplicate = scan.mock.calls.length;
      expect(
        await manager.scheduleMetadataMigration({
          projectRoot,
          scope: 'project',
          config,
        }),
      ).toMatchObject({ status: 'skipped', skippedReason: 'running' });
      expect(scan).toHaveBeenCalledTimes(scansBeforeDuplicate);
      expect(
        await new MemoryManager().scheduleMetadataMigration({
          projectRoot,
          scope: 'user',
          config,
        }),
      ).toMatchObject({ status: 'skipped', skippedReason: 'running' });

      resolvers.get('project')?.();
      resolvers.get('user')?.();
      await manager.drain({ timeoutMs: 1000 });
      expect(manager.getTask(project.taskId!)?.status).toBe('completed');
      expect(manager.getTask(user.taskId!)?.status).toBe('completed');
      await expect(manager.getStatus(projectRoot)).resolves.toMatchObject({
        migrationRunning: false,
        migrationTasks: expect.arrayContaining([
          expect.objectContaining({ id: project.taskId, status: 'completed' }),
          expect.objectContaining({ id: user.taskId, status: 'completed' }),
        ]),
      });
    });

    // 【補足】getStatus の表示用タスク一覧は件数制限で古い実行中タスクを含まないことがあるが、
    // migrationRunning は一覧に出ないタスクも含めて true と判定することを検証する。
    it('reports a running migration outside the display task limit', async () => {
      const manager = new MemoryManager();
      const records: MemoryTaskRecord[] = Array.from(
        { length: 9 },
        (_, index) => ({
          id: `completed-${index}`,
          taskType: 'migration',
          projectRoot,
          status: 'completed',
          createdAt: `2026-01-01T00:00:${index.toString().padStart(2, '0')}.000Z`,
          updatedAt: `2026-01-01T00:00:${index.toString().padStart(2, '0')}.000Z`,
        }),
      );
      records.push({
        id: 'older-running',
        taskType: 'migration',
        projectRoot,
        status: 'running',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
      });
      vi.spyOn(manager, 'listTasksByType').mockImplementation((taskType) =>
        taskType === 'migration' ? records : [],
      );

      await expect(manager.getStatus(projectRoot)).resolves.toMatchObject({
        migrationRunning: true,
        migrationTasks: expect.not.arrayContaining([
          expect.objectContaining({ id: 'older-running' }),
        ]),
      });
    });

    // 【補足】structured モードで対象ファイルが無いとき、候補スキャンすらせず 'complete' でスキップすることを検証。
    it('skips structured migration without scanning candidates', async () => {
      const scan = vi.spyOn(
        metadataMigration,
        'scanMemoryMetadataMigrationCandidates',
      );
      const manager = new MemoryManager();

      await expect(
        manager.scheduleMetadataMigration({
          projectRoot,
          scope: 'project',
          config: makeMockConfig({
            getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
          }),
        }),
      ).resolves.toEqual({ status: 'skipped', skippedReason: 'complete' });
      expect(scan).not.toHaveBeenCalled();
    });

    // 【補足】構造化メモリプロトコルがオプトアウト（無効）なら、全スコープで 'disabled' としてスキップし、
    // スキャンもエージェント起動もしないことを検証する。
    it('skips migration entirely while the structured protocol is opted out', async () => {
      // The migration exists only to make the corpus structured-ready, so an
      // opted-out corpus must not pay for a candidate scan or a forked agent.
      // 日本語: 移行はコーパス（メモリ全体）を structured 対応にするためだけに存在するので、
      // オプトアウトしたコーパスに候補スキャンやフォークしたエージェントのコストを払わせてはならない。
      const scan = vi.spyOn(
        metadataMigration,
        'scanMemoryMetadataMigrationCandidates',
      );
      const run = vi.spyOn(metadataMigration, 'runMemoryMetadataMigration');
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const manager = new MemoryManager();
      const config = makeMockConfig({
        getStructuredMemoryRecallEnabled: vi.fn().mockReturnValue(false),
      });

      for (const scope of ['project', 'user'] as const) {
        await expect(
          manager.scheduleMetadataMigration({ projectRoot, scope, config }),
        ).resolves.toEqual({ status: 'skipped', skippedReason: 'disabled' });
      }
      expect(scan).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    });

    // 【補足】structured モードでは team スコープの旧形式ファイルもスキャンされ、移行がスケジュールされることを検証。
    it('scans team migration candidates in structured mode', async () => {
      await writeLegacy(getTeamAutoMemoryRoot(projectRoot), 'team.md');
      vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      ).mockResolvedValue({
        filesScanned: 1,
        legacyFiles: 1,
        remainingLegacyFiles: 0,
        attempted: 1,
        committed: 1,
        conflicts: 0,
        failed: 0,
        agentDurationMs: 1,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      });

      const result = await new MemoryManager().scheduleMetadataMigration({
        projectRoot,
        scope: 'team',
        config: makeMockConfig({
          getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
        }),
      });

      expect(result.status).toBe('scheduled');
      await result.promise;
    });

    // 【補足】候補スキャン「前」にドメインを確保（claim）することを検証。スキャン中に別の MemoryManager が
    // 同じドメインの移行を要求しても 'running' でスキップされ、二重起動しない。
    it('claims a migration domain before scanning candidates', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const scanCandidates =
        metadataMigration.scanMemoryMetadataMigrationCandidates;
      let releaseScan: (() => void) | undefined;
      vi.spyOn(
        metadataMigration,
        'scanMemoryMetadataMigrationCandidates',
      ).mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
        return scanCandidates(...args);
      });
      vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      ).mockResolvedValue({
        filesScanned: 1,
        legacyFiles: 1,
        remainingLegacyFiles: 0,
        attempted: 1,
        committed: 1,
        conflicts: 0,
        failed: 0,
        agentDurationMs: 1,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      });
      const config = makeMockConfig();
      const first = new MemoryManager().scheduleMetadataMigration({
        projectRoot,
        scope: 'project',
        config,
      });
      await vi.waitFor(() => expect(releaseScan).toBeDefined());

      await expect(
        new MemoryManager().scheduleMetadataMigration({
          projectRoot,
          scope: 'project',
          config,
        }),
      ).resolves.toMatchObject({
        status: 'skipped',
        skippedReason: 'running',
      });

      releaseScan?.();
      const scheduled = await first;
      await scheduled.promise;
    });

    // 【補足】候補スキャン中にキャンセル（cancelMigrations）すると、'cancelled' で終わりエージェントが起動しないこと、
    // drain() がスキャン段階も待つ対象に含めることを検証する。
    it('cancels a migration during the candidate scan and never spawns the agent', async () => {
      // The scan phase reads the whole corpus and used to run untracked:
      // cancelMigrations() had no controller to abort and drain() no promise
      // to await, so a forked migration agent could still be spawned after
      // shutdown was requested.
      //
      // 日本語
      // スキャン段階はコーパス全体を読むのに、以前は追跡されずに実行されていた: cancelMigrations() には
      // 中断すべきコントローラーがなく、drain() には待つべき Promise がなかったため、シャットダウン要求後でも
      // フォークした移行エージェントが起動しえた。
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const runMigration = vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      );
      let releaseScan: (() => void) | undefined;
      vi.spyOn(
        metadataMigration,
        'scanMemoryMetadataMigrationCandidates',
      ).mockImplementationOnce(
        () =>
          new Promise<metadataMigration.MemoryMetadataMigrationCandidate[]>(
            (resolve) => {
              releaseScan = () => resolve([]);
            },
          ),
      );
      const manager = new MemoryManager();
      const config = makeMockConfig();

      const scheduled = manager.scheduleMetadataMigration({
        projectRoot,
        scope: 'project',
        config,
      });
      await vi.waitFor(() => expect(releaseScan).toBeDefined());

      // drain() must see the scan phase, not just the forked-agent phase.
      // 日本語: drain() はフォークしたエージェントの段階だけでなく、スキャン段階も認識しなければならない。
      // 【補足】timeoutMs: 50 で false（待ちきれなかった）が返ることで、スキャンが待機対象に入っていると分かる。
      await expect(manager.drain({ timeoutMs: 50 })).resolves.toBe(false);

      manager.cancelMigrations();
      releaseScan?.();

      await expect(scheduled).resolves.toEqual({
        status: 'skipped',
        skippedReason: 'cancelled',
      });
      expect(runMigration).not.toHaveBeenCalled();
    });

    it('emits no unhandledRejection when a cancelled scan rejects', async () => {
      // The real scan rejects with AbortError when its signal fires
      // (abortSignal.throwIfAborted); the manager's task tracking must not
      // let a derivative promise turn that expected rejection into a
      // process-level unhandledRejection on top of the handled 'cancelled'
      // result.
      //
      // 日本語
      // 本物のスキャンは、シグナル発火時に AbortError で reject する（abortSignal.throwIfAborted）。
      // マネージャーのタスク追跡が派生 Promise を作ることで、この想定内の reject が、処理済みの 'cancelled' 結果に
      // 加えてプロセスレベルの unhandledRejection（未処理の Promise 拒否）になってはならない。
      // 【補足】Node.js では catch されない Promise の reject は unhandledRejection イベントになり、
      // 設定によってはプロセスが終了するため重要。
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const scan = vi
        .spyOn(metadataMigration, 'scanMemoryMetadataMigrationCandidates')
        .mockImplementation(
          (_root, _scope, abortSignal?: AbortSignal) =>
            new Promise((_resolve, reject) => {
              if (abortSignal?.aborted) {
                reject(new DOMException('aborted', 'AbortError'));
                return;
              }
              abortSignal?.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'AbortError')),
              );
            }),
        );
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const manager = new MemoryManager();
        const scheduled = manager.scheduleMetadataMigration({
          projectRoot,
          scope: 'project',
          config: makeMockConfig(),
        });
        await vi.waitFor(() => expect(scan).toHaveBeenCalled());
        manager.cancelMigrations();

        await expect(scheduled).resolves.toEqual({
          status: 'skipped',
          skippedReason: 'cancelled',
        });
        await manager.drain({ timeoutMs: 1000 });
        // unhandledRejection fires once the microtask queue has drained.
        // 日本語: unhandledRejection はマイクロタスクキューが空になってから発火する。
        // 【補足】そのため setTimeout で少し待ってから、未処理拒否が無いことを確認する。
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    // 【補足】実行中の移行を cancelTask() でキャンセルすると AbortSignal が発火し、エージェント側の reject
    // （AbortError）で状態が 'failed' に上書きされず 'cancelled' のまま残ることを検証する。
    it('cancels a running migration without overwriting the terminal state', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      let capturedSignal: AbortSignal | undefined;
      vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      ).mockImplementation(
        ({ abortSignal }) =>
          new Promise((_resolve, reject) => {
            capturedSignal = abortSignal;
            abortSignal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      );

      const manager = new MemoryManager();
      const scheduled = await manager.scheduleMetadataMigration({
        projectRoot,
        scope: 'project',
        config: makeMockConfig(),
      });

      expect(manager.cancelTask(scheduled.taskId!)).toBe(true);
      expect(capturedSignal?.aborted).toBe(true);
      await manager.drain({ timeoutMs: 1000 });
      expect(manager.getTask(scheduled.taskId!)?.status).toBe('cancelled');
    });

    // 【補足】シャットダウン時の cancelMigrations() が、全ドメインの実行中移行をまとめてキャンセルすることを検証。
    it('cancels all running migrations during shutdown', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      await writeLegacy(getUserAutoMemoryRoot(), 'user.md');
      vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      ).mockImplementation(
        ({ abortSignal }) =>
          new Promise((_resolve, reject) => {
            abortSignal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      );
      const manager = new MemoryManager();
      const config = makeMockConfig();
      const project = await manager.scheduleMetadataMigration({
        projectRoot,
        scope: 'project',
        config,
      });
      const user = await manager.scheduleMetadataMigration({
        projectRoot,
        scope: 'user',
        config,
      });

      manager.cancelMigrations();
      await manager.drain({ timeoutMs: 1000 });

      expect(manager.getTask(project.taskId!)?.status).toBe('cancelled');
      expect(manager.getTask(user.taskId!)?.status).toBe('cancelled');
    });

    // 【補足】移行エージェントが失敗するとタスクが failed として記録され、ドメインが解放されて再試行
    // （2 回目のスケジュール）が可能になることを検証する。
    it('records migration failures and releases the domain for retry', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      vi.spyOn(metadataMigration, 'runMemoryMetadataMigration')
        .mockRejectedValueOnce(new Error('agent failed'))
        .mockResolvedValueOnce({
          filesScanned: 1,
          legacyFiles: 1,
          remainingLegacyFiles: 0,
          attempted: 1,
          committed: 1,
          conflicts: 0,
          failed: 0,
          agentDurationMs: 1,
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
        });
      const manager = new MemoryManager();
      const params = {
        projectRoot,
        scope: 'project' as const,
        config: makeMockConfig(),
      };

      const first = await manager.scheduleMetadataMigration(params);
      await first.promise;
      expect(manager.getTask(first.taskId!)).toMatchObject({
        status: 'failed',
        error: 'agent failed',
      });

      const retry = await manager.scheduleMetadataMigration(params);
      expect(retry.status).toBe('scheduled');
      await retry.promise;
      expect(manager.getTask(retry.taskId!)?.status).toBe('completed');
    });

    // 【補足】it.each は同じテストを引数違い（ここでは legacy / structured の両モード）で繰り返す
    // パラメータ化テスト（JUnit の @ParameterizedTest 相当）。`%s` にモード名が入る。
    // MEMORY.md の位置にディレクトリを置いてインデックス再構築を失敗させ、ファイル移行自体は完了したのに
    // タスクが failed になる状況を作る。その後の再試行で、メタデータ生成（LLM）を再実行せずに
    // インデックスだけ修復して completed になり、以後は 'complete' でスキップされることを検証する。
    it.each(['legacy', 'structured'] as const)(
      'repairs a failed index after every file has migrated in %s mode',
      async (mode) => {
        const root = getAutoMemoryRoot(projectRoot);
        await writeLegacy(root, 'project.md');
        const index = path.join(root, 'MEMORY.md');
        await fs.rm(index, { force: true });
        await fs.mkdir(index);
        const runMigration = metadataMigration.runMemoryMetadataMigration;
        const generateMetadata = vi.fn(
          async (
            _config: Config,
            candidate: metadataMigration.MemoryMetadataMigrationCandidate,
          ) => ({
            relativePath: candidate.relativePath,
            sourceHash: candidate.sourceHash,
            name: 'Project memory',
            description: 'Project context',
            type: 'project',
            category: 'project_introduction',
            keywords: ['project context', 'memory migration'],
            usage_scenarios: ['Working on this project'],
          }),
        );
        vi.spyOn(
          metadataMigration,
          'runMemoryMetadataMigration',
        ).mockImplementation((params) =>
          runMigration({ ...params, generateMetadata }),
        );
        const manager = new MemoryManager();
        const params = {
          projectRoot,
          scope: 'project' as const,
          config: makeMockConfig(),
        };
        const first = await manager.scheduleMetadataMigration(params);
        await first.promise;
        expect(manager.getTask(first.taskId!)?.status).toBe('failed');
        expect(
          await metadataMigration.scanMemoryMetadataMigrationCandidates(
            root,
            'project',
          ),
        ).toEqual([]);
        await fs.rmdir(index);
        vi.spyOn(params.config, 'getMemoryRecallMode').mockReturnValue(mode);
        const retry = await manager.scheduleMetadataMigration(params);
        expect(retry.status).toBe('scheduled');
        await retry.promise;
        expect(manager.getTask(retry.taskId!)?.status).toBe('completed');
        expect(await fs.readFile(index, 'utf-8')).toContain('project.md');
        expect(generateMetadata).toHaveBeenCalledTimes(1);
        await expect(
          manager.scheduleMetadataMigration(params),
        ).resolves.toMatchObject({
          status: 'skipped',
          skippedReason: 'complete',
        });
      },
    );

    // 【補足】移行が例外で 3 回連続失敗したら、それ以降は 'stalled'（停滞）としてスケジュールしないことを検証
    // （毎ターン失敗するエージェントを起動し続けないため）。
    it('stops retrying migration exceptions after three failed attempts', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const run = vi
        .spyOn(metadataMigration, 'runMemoryMetadataMigration')
        .mockRejectedValue(new Error('index write failed'));
      const manager = new MemoryManager();
      const params = {
        projectRoot,
        scope: 'project' as const,
        config: makeMockConfig(),
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await manager.scheduleMetadataMigration(params);
        expect(result.status).toBe('scheduled');
        await result.promise;
        expect(manager.getTask(result.taskId!)?.status).toBe('failed');
      }
      await expect(
        manager.scheduleMetadataMigration(params),
      ).resolves.toMatchObject({ status: 'skipped', skippedReason: 'stalled' });
      expect(run).toHaveBeenCalledTimes(3);
    });

    // 【補足】旧形式ファイルが残っている間は、project / user それぞれの dream が 'migration_pending' で
    // 一時停止されることを検証（未移行のファイルを dream が書き換えると移行と競合するため【推測】）。
    it('pauses project and user dream while their legacy files remain', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      await writeLegacy(getUserAutoMemoryRoot(), 'user.md');
      const manager = new MemoryManager();
      const config = makeMockConfig();

      await expect(
        manager.scheduleDream({
          projectRoot,
          sessionId: 'session',
          config,
        }),
      ).resolves.toMatchObject({
        status: 'skipped',
        skippedReason: 'migration_pending',
      });
      await expect(
        manager.scheduleUserDream({ projectRoot, config }),
      ).resolves.toMatchObject({
        status: 'skipped',
        skippedReason: 'migration_pending',
      });
      expect(runManagedAutoMemoryDream).not.toHaveBeenCalled();
    });

    // 【補足】構造化プロトコルがオプトアウトされているときは、移行待ちによる dream の一時停止をしないことを検証。
    it('does not pause dream while the structured protocol is opted out', async () => {
      // With the protocol off the migration is never scheduled, so its
      // candidates never drain and the stall counter never advances. The
      // migration_pending gate must not fire at all in that state, or
      // consolidation would be suppressed for the life of the process.
      //
      // 日本語
      // プロトコルが無効だと移行はスケジュールされないので、候補は減らず停滞カウンターも進まない。
      // その状態では migration_pending ゲートを一切発動させてはならない。さもないと、プロセスが
      // 生きている間ずっと記憶の統合（consolidation）が抑止されてしまう。
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      await writeLegacy(getUserAutoMemoryRoot(), 'user.md');
      const scan = vi.spyOn(
        metadataMigration,
        'scanMemoryMetadataMigrationCandidates',
      );
      const dreamResult = {
        touchedTopics: [],
        createdEntries: 0,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: undefined,
      };
      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue(dreamResult);
      vi.mocked(runManagedUserAutoMemoryDream).mockResolvedValue(dreamResult);
      const manager = new MemoryManager();
      const config = makeMockConfig({
        getStructuredMemoryRecallEnabled: vi.fn().mockReturnValue(false),
      });

      const project = await manager.scheduleDream({
        projectRoot,
        sessionId: 'session',
        config,
      });
      const user = await manager.scheduleUserDream({ projectRoot, config });

      expect(project.skippedReason).not.toBe('migration_pending');
      expect(user.skippedReason).not.toBe('migration_pending');
      // Short-circuit witness: the gate must not even pay for the scan.
      // 日本語: 短絡評価の証拠: ゲートはスキャンのコストすら払ってはならない。
      expect(scan).not.toHaveBeenCalled();
      await project.promise;
      await user.promise;
    });

    // 【補足】移行候補のスキャン自体が例外を投げても、dream はスケジュールされる（fail open）ことを検証。
    it('still schedules dream when the migration candidate scan fails', async () => {
      // A trusted repo that ships .qwen/memory as a symlink makes
      // resolveTrustedMemoryRoot throw inside the scan. The gate has to fail
      // open — a root that cannot be scanned cannot be migrated either —
      // because rejecting escapes before the task record and telemetry exist,
      // and the stall counter only advances on a completed run, so the gate
      // would re-fire and re-reject on every user turn for the whole process.
      //
      // 日本語
      // .qwen/memory をシンボリックリンクとして含む信頼済みリポジトリでは、スキャン中に
      // resolveTrustedMemoryRoot が例外を投げる。ゲートはフェイルオープン（失敗時は通す）でなければならない。
      // スキャンできないルートはどのみち移行もできないし、ここで reject するとタスクレコードやテレメトリが
      // 作られる前に例外が抜けてしまう。停滞カウンターは完了した実行でしか進まないので、プロセスが続く限り
      // ユーザーのターンごとにゲートが再発動・再拒否を繰り返すことになる。
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      vi.spyOn(
        metadataMigration,
        'scanMemoryMetadataMigrationCandidates',
      ).mockRejectedValue(
        new Error('Refusing symlinked memory root or non-directory'),
      );
      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
        touchedTopics: [],
        createdEntries: 0,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: undefined,
      });
      const manager = new MemoryManager(async () => [
        's1',
        's2',
        's3',
        's4',
        's5',
        's6',
      ]);
      const config = makeMockConfig();

      const result = await manager.scheduleDream({
        projectRoot,
        sessionId: 's6',
        config,
        minHoursBetweenDreams: 0,
        minSessionsBetweenDreams: 1,
      });

      expect(result.status).toBe('scheduled');
      if (result.status === 'scheduled') {
        await result.promise;
      }
    });

    // 【補足】進捗しない（committed=0・remainingLegacyFiles が減らない）移行を 3 回で打ち切り、最後のタスクを failed とし、
    // 以後は 'stalled' でスキップすること、そして停滞後は dream がブロックされなくなることを検証する。
    it('stops rescheduling a migration that never makes progress', async () => {
      // A file the migration agent can never enrich must not spawn a forked
      // agent on every user turn: after a few consecutive non-progressing
      // runs the domain stops being scheduled, the terminal record is marked
      // failed (not 'completed'), and consolidation is no longer blocked by
      // the unmigratable candidate.
      //
      // 日本語
      // 移行エージェントが決して情報を補完できないファイルのために、ユーザーのターンごとにフォークした
      // エージェントを起動してはならない: 進捗の無い実行が数回続いたら、そのドメインはスケジュールされなくなり、
      // 最終レコードは（'completed' ではなく）failed となり、移行できない候補が記憶の統合を妨げることもなくなる。
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const nonProgressing = {
        filesScanned: 1,
        legacyFiles: 1,
        remainingLegacyFiles: 1,
        attempted: 1,
        committed: 0,
        conflicts: 1,
        failed: 0,
        agentDurationMs: 1,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      };
      const runMigration = vi
        .spyOn(metadataMigration, 'runMemoryMetadataMigration')
        .mockResolvedValue(nonProgressing);
      const manager = new MemoryManager(async () => [
        's1',
        's2',
        's3',
        's4',
        's5',
        's6',
      ]);
      const config = makeMockConfig();
      const params = { projectRoot, scope: 'project' as const, config };

      let lastTaskId: string | undefined;
      for (let i = 0; i < 3; i++) {
        const scheduled = await manager.scheduleMetadataMigration(params);
        expect(scheduled.status).toBe('scheduled');
        lastTaskId = scheduled.taskId;
        await scheduled.promise;
      }
      expect(runMigration).toHaveBeenCalledTimes(3);
      expect(manager.getTask(lastTaskId!)?.status).toBe('failed');

      await expect(manager.scheduleMetadataMigration(params)).resolves.toEqual({
        status: 'skipped',
        skippedReason: 'stalled',
      });
      expect(runMigration).toHaveBeenCalledTimes(3);

      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
        touchedTopics: [],
        createdEntries: 0,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: undefined,
      });
      const dream = await manager.scheduleDream({
        projectRoot,
        sessionId: 's6',
        config,
        minHoursBetweenDreams: 0,
        minSessionsBetweenDreams: 1,
      });
      expect(dream.status).toBe('scheduled');
      if (dream.status === 'scheduled') {
        await dream.promise;
      }
    });

    // 【補足】ファイル移行は成功したがインデックス再構築が失敗した場合、タスクは failed になるが
    // committed などの件数は保持されること、テレメトリイベントもタスクレコードと一致すること、
    // そしてこの失敗も 3 回で 'stalled' になることを検証する。
    it('preserves committed counts when the index rebuild fails', async () => {
      telemetryMocks.logMemoryMigration.mockClear();
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      ).mockResolvedValue({
        filesScanned: 1,
        legacyFiles: 1,
        remainingLegacyFiles: 0,
        attempted: 1,
        committed: 1,
        conflicts: 0,
        failed: 0,
        agentDurationMs: 1,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        indexRebuildError: 'Index rebuild failed',
      });
      const manager = new MemoryManager();
      const params = {
        projectRoot,
        scope: 'project' as const,
        config: makeMockConfig(),
      };
      const scheduled = await manager.scheduleMetadataMigration(params);

      expect(scheduled.status).toBe('scheduled');
      if (scheduled.status !== 'scheduled') return;
      const record = await scheduled.promise;
      expect(record).toMatchObject({
        status: 'failed',
        error: 'Index rebuild failed',
        metadata: {
          attempted: 1,
          committed: 1,
          remainingLegacyFiles: 0,
          indexRebuildError: 'Index rebuild failed',
        },
      });
      // The telemetry event must agree with the task record: a failed run
      // with the committed counts intact and the reason attached.
      // 日本語: テレメトリイベントはタスクレコードと一致しなければならない: committed の件数を保ったまま、
      // 理由を添えた失敗（failed）として記録される。
      expect(telemetryMocks.logMemoryMigration).toHaveBeenCalledTimes(1);
      expect(
        telemetryMocks.logMemoryMigration.mock.calls[0]?.[1],
      ).toMatchObject({
        status: 'failed',
        failure_reason: 'Index rebuild failed',
        committed: 1,
        failed: 0,
        remaining_legacy_files: 0,
      });
      for (let attempt = 1; attempt < 3; attempt++) {
        const retry = await manager.scheduleMetadataMigration(params);
        expect(retry.status).toBe('scheduled');
        await retry.promise;
      }
      await expect(manager.scheduleMetadataMigration(params)).resolves.toEqual({
        status: 'skipped',
        skippedReason: 'stalled',
      });
      expect(
        metadataMigration.runMemoryMetadataMigration,
      ).toHaveBeenCalledTimes(3);
    });

    // 【補足】移行が停滞したとき、手動 dream（/dream コマンド）に migrationStalled: true が渡されることを検証。
    it('tells the manual dream gate that the migration has stalled', async () => {
      // dream.ts owns the manual migration gate but cannot read the stall
      // counter, so the manager has to hand it over. Without the flag a
      // migration that gave up for this session leaves /dream and the daemon's
      // workspaceMemoryDream RPC refused for the life of the process, while
      // the skip message points the user at that same abandoned migration.
      //
      // 日本語
      // 手動移行ゲートは dream.ts が持っているが、dream.ts は停滞カウンターを読めないので、マネージャーが
      // 渡してやる必要がある。このフラグが無いと、このセッションで諦めた移行のせいで /dream や
      // デーモンの workspaceMemoryDream RPC がプロセスの寿命中ずっと拒否され、しかもスキップメッセージが
      // その放棄された移行を案内してしまう。
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const nonProgressing = {
        filesScanned: 1,
        legacyFiles: 1,
        remainingLegacyFiles: 1,
        attempted: 1,
        committed: 0,
        conflicts: 1,
        failed: 0,
        agentDurationMs: 1,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      };
      vi.spyOn(
        metadataMigration,
        'runMemoryMetadataMigration',
      ).mockResolvedValue(nonProgressing);
      const manager = new MemoryManager(async () => [
        's1',
        's2',
        's3',
        's4',
        's5',
        's6',
      ]);
      const config = makeMockConfig();
      const params = { projectRoot, scope: 'project' as const, config };

      for (let i = 0; i < 3; i++) {
        const scheduled = await manager.scheduleMetadataMigration(params);
        expect(scheduled.status).toBe('scheduled');
        await scheduled.promise;
      }

      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
        touchedTopics: [],
        createdEntries: 0,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: undefined,
      });
      await manager.runManualDream(projectRoot, config, 's6');

      expect(runManagedAutoMemoryDream).toHaveBeenCalledWith(
        projectRoot,
        expect.any(Date),
        config,
        undefined,
        expect.objectContaining({
          trigger: 'manual',
          migrationStalled: true,
        }),
      );
    });

    // 【補足】ユーザー層の旧形式ファイルはプロジェクト dream を止めないことを検証（スコープごとに独立）。
    it('does not pause project dream for user-scope legacy files', async () => {
      await writeLegacy(getUserAutoMemoryRoot(), 'user.md');
      const manager = new MemoryManager();

      const result = await manager.scheduleDream({
        projectRoot,
        sessionId: 'session',
        config: makeMockConfig(),
      });

      expect(result.skippedReason).not.toBe('migration_pending');
    });

    // 【補足】プロジェクト層の旧形式ファイルはユーザー dream を止めないことを検証。
    it('does not pause user dream for project-scope legacy files', async () => {
      await writeLegacy(getAutoMemoryRoot(projectRoot), 'project.md');
      const manager = new MemoryManager();

      const result = await manager.scheduleUserDream({
        projectRoot,
        config: makeMockConfig(),
      });

      expect(result.skippedReason).not.toBe('migration_pending');
    });

    // 【補足】forgetMatches() でユーザー層メモリのエントリを削除したとき、recordUserMutation() が呼ばれ
    // ユーザー dream の判定に使う「変更記録」が残ることを検証する。
    it('records a user mutation after forgetting a user-memory entry', async () => {
      const userFile = path.join(getUserAutoMemoryRoot(), 'user', 'note.md');
      await fs.mkdir(path.dirname(userFile), { recursive: true });
      await fs.writeFile(
        userFile,
        [
          '---',
          'name: User note',
          'description: User preference',
          'type: user',
          'category: communication_preference',
          'keywords:',
          '  - concise answers',
          'usage_scenarios:',
          '  - Responding to the user',
          '---',
          '',
          '# User Memory',
          '',
          '- Prefer concise answers',
          '',
        ].join('\n'),
      );
      const manager = new MemoryManager();
      const recordUserMutation = vi
        .spyOn(manager, 'recordUserMutation')
        .mockResolvedValue();
      const config = makeMockConfig();

      const result = await manager.forgetMatches(
        projectRoot,
        [
          {
            topic: 'user',
            summary: 'Prefer concise answers',
            filePath: userFile,
            entryIndex: 0,
          },
        ],
        new Date('2026-08-27T00:00:00.000Z'),
        { config },
      );

      expect(result.touchedScopes).toContain('user');
      expect(recordUserMutation).toHaveBeenCalledWith(
        projectRoot,
        config,
        expect.any(Date),
      );
    });

    // 【補足】ユーザー dream の成功（completed、メタデータに更新件数）と失敗（failed、エラー文言）が
    // タスクレコードに記録されること、失敗直後の再スケジュールは 'failure_backoff'（失敗後の待機）で
    // スキップされることを検証する。recordUserAutoMemoryMutation を 10 回呼ぶのは、ユーザー dream の起動条件
    // （未整理の変更 dirty mutations が一定数以上）を満たすため。
    it('records completed and failed User Dream tasks', async () => {
      const now = new Date('2026-08-27T00:00:00.000Z');
      for (let index = 0; index < 10; index += 1) {
        await recordUserAutoMemoryMutation(now);
      }
      vi.mocked(runManagedUserAutoMemoryDream).mockResolvedValueOnce({
        touchedTopics: ['user'],
        createdEntries: 0,
        updatedEntries: 1,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
      });
      const manager = new MemoryManager();
      const config = makeMockConfig({
        getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
      });

      const completed = await manager.scheduleUserDream({
        projectRoot,
        config,
        now,
      });
      await completed.promise;
      expect(manager.getTask(completed.taskId!)).toMatchObject({
        status: 'completed',
        metadata: { scope: 'user', updatedEntries: 1 },
      });

      for (let index = 0; index < 10; index += 1) {
        await recordUserAutoMemoryMutation(
          new Date('2026-08-28T00:00:00.000Z'),
        );
      }
      vi.mocked(runManagedUserAutoMemoryDream).mockRejectedValueOnce(
        new Error('user dream failed'),
      );
      const failed = await manager.scheduleUserDream({
        projectRoot,
        config,
        now: new Date('2026-08-29T00:00:00.000Z'),
      });
      await failed.promise;
      expect(manager.getTask(failed.taskId!)).toMatchObject({
        status: 'failed',
        error: 'user dream failed',
      });

      await expect(
        manager.scheduleUserDream({
          projectRoot,
          config,
          now: new Date('2026-08-29T00:30:00.000Z'),
        }),
      ).resolves.toEqual({
        status: 'skipped',
        skippedReason: 'failure_backoff',
      });
    });

    // 【補足】dream 自体は成功したが完了メタデータの書き込みに失敗した場合でも、タスクは completed のまま
    // （metadataWriteError を記録）であり、テレメトリの各カウンター・所要時間が正しく送られることを検証する。
    // メタデータが更新されないので次回は 'failure_backoff' になる点も確認する。
    it('keeps User Dream completed when completion metadata cannot persist', async () => {
      const now = new Date('2026-08-27T00:00:00.000Z');
      for (let index = 0; index < 10; index += 1) {
        await recordUserAutoMemoryMutation(now);
      }
      // Distinct, non-zero counters on purpose: this is the only assertion
      // in the repo on the user-dream MemoryDreamEvent payload, and a
      // 12-field literal is exactly where a transposed field lands. With
      // five of six counters at 0 a swap between two zero-valued counters
      // survives even a full-payload assertion.
      //
      // The clock is flipped from inside the dream mock, not by
      // `mockReturnValueOnce`: a once-value is consumed by whichever code
      // calls `Date.now()` first, so any timestamp added to the scheduling
      // prologue would move `startedAt` and fail `duration_ms` from inside
      // the telemetry payload, far from this setup. Holding the pre-dream
      // value at 1_000 makes `duration_ms` a property of the flip alone.
      //
      // 日本語
      // わざと互いに異なる 0 以外のカウンター値を使っている: これはリポジトリ内で唯一、ユーザー dream の
      // MemoryDreamEvent ペイロードを検証するアサーションであり、12 フィールドのリテラルはフィールドの
      // 取り違えが起きやすい箇所そのものだ。6 個中 5 個のカウンターが 0 だと、0 同士の取り違えは
      // ペイロード全体をアサートしても検出できない。
      //
      // 時計（Date.now）は `mockReturnValueOnce` ではなく dream モックの内部で切り替える: once 値は
      // 最初に `Date.now()` を呼んだコードに消費されるので、スケジューリングの前処理にタイムスタンプが
      // 追加されただけで `startedAt` がずれ、このセットアップから遠く離れたテレメトリペイロード内の
      // `duration_ms` が失敗してしまう。dream 前の値を 1_000 に固定しておけば、`duration_ms` は切り替えだけで決まる。
      // 【補足】`1_000` の `_` は数値リテラルの桁区切り（Java と同じ）。
      const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      vi.mocked(runManagedUserAutoMemoryDream).mockImplementationOnce(
        async () => {
          dateNow.mockReturnValue(1_025);
          return {
            touchedTopics: ['user', 'feedback'],
            createdEntries: 3,
            updatedEntries: 5,
            deletedEntries: 7,
            dedupedEntries: 11,
            splitEntries: 13,
            keywordBackfilled: 17,
          };
        },
      );
      vi.spyOn(userDream, 'completeUserAutoMemoryDream').mockRejectedValueOnce(
        new Error('metadata unavailable'),
      );
      const manager = new MemoryManager();
      const config = makeMockConfig({
        getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
      });
      telemetryMocks.logMemoryDream.mockClear();

      const result = await manager.scheduleUserDream({
        projectRoot,
        config,
        now,
      });
      await result.promise;
      dateNow.mockRestore();

      expect(manager.getTask(result.taskId!)).toMatchObject({
        status: 'completed',
        metadata: { metadataWriteError: 'metadata unavailable' },
      });
      expect(telemetryMocks.logMemoryDream).toHaveBeenCalledWith(
        config,
        expect.objectContaining({
          trigger: 'auto',
          scope: 'user',
          status: 'updated',
          created_entries: 3,
          updated_entries: 5,
          deleted_entries: 7,
          deduped_entries: 11,
          split_entries: 13,
          keyword_backfilled: 17,
          dirty_mutations: 10,
          scheduling_reason: 'dirty_mutations',
          touched_topics: 'user,feedback',
          touched_topics_count: 2,
          duration_ms: 25,
        }),
      );
      expect(telemetryMocks.logMemoryDream).toHaveBeenCalledTimes(1);
      await expect(
        manager.scheduleUserDream({
          projectRoot,
          config,
          now: new Date('2026-08-27T00:30:00.000Z'),
        }),
      ).resolves.toEqual({
        status: 'skipped',
        skippedReason: 'failure_backoff',
      });
    });

    // 【補足】何も統合しなかった（touchedTopics が空の）ユーザー dream が、テレメトリで 'noop' と報告されることを検証。
    it('reports a User Dream that consolidated nothing as noop', async () => {
      // Pins the `noop` arm of
      // `result.touchedTopics.length > 0 ? 'updated' : 'noop'`. Without it
      // a constant `'updated'` keeps the suite green and every
      // consolidated-nothing user dream is reported to telemetry as an
      // update, inflating the consolidation-effectiveness rate.
      //
      // 日本語
      // `result.touchedTopics.length > 0 ? 'updated' : 'noop'` の `noop` 側の分岐を固定する。これが無いと、
      // 常に `'updated'` を返す実装でもスイートが通ってしまい、何も統合しなかったユーザー dream がすべて
      // 更新としてテレメトリに報告され、統合の有効率が水増しされる。
      const now = new Date('2026-08-27T00:00:00.000Z');
      for (let index = 0; index < 10; index += 1) {
        await recordUserAutoMemoryMutation(now);
      }
      vi.mocked(runManagedUserAutoMemoryDream).mockResolvedValueOnce({
        touchedTopics: [],
        createdEntries: 0,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
      });
      const manager = new MemoryManager();
      const config = makeMockConfig({
        getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
      });
      telemetryMocks.logMemoryDream.mockClear();

      const result = await manager.scheduleUserDream({
        projectRoot,
        config,
        now,
      });
      await result.promise;

      expect(manager.getTask(result.taskId!)).toMatchObject({
        status: 'completed',
      });
      expect(telemetryMocks.logMemoryDream).toHaveBeenCalledWith(
        config,
        expect.objectContaining({
          scope: 'user',
          status: 'noop',
          touched_topics: '',
          touched_topics_count: 0,
        }),
      );
      expect(telemetryMocks.logMemoryDream).toHaveBeenCalledTimes(1);
    });

    // 【補足】キャンセル後に dream 関数が（中断を無視して）正常に値を返しても、タスクは 'cancelled' のまま
    // completed に変わらないこと、lastDreamAt が更新されないことを検証する。
    it('keeps a cancelled User Dream cancelled when the dream resolves after abort', async () => {
      // User-dream mirror of the project-dream case in `cancelTask()`
      // below. The callee can still return normally with the signal
      // already aborted: the agent reaches its goal and the cancel lands
      // during or after the apply, so `dream-operations.ts`'s per-delete
      // check is already behind it (see `does not rebuild the user index
      // after cancellation` in user-dream.test.ts). A *cancelled* agent
      // result never gets that far — the planner throws on any
      // non-`completed` status. What keeps the
      // record from flipping to `completed` is the manager's post-await
      // abort guard plus the `abortSignal.aborted && record.status ===
      // 'cancelled'` discrimination in runUserDream's catch.
      //
      // 日本語
      // 下の `cancelTask()` にあるプロジェクト dream のケースのユーザー dream 版。呼び出し先は、シグナルが
      // 既に中断済みでも正常に return しうる: エージェントが目標に到達し、適用中または適用後にキャンセルが
      // 届いた場合で、`dream-operations.ts` の削除ごとのチェックはすでに通過済みになっている
      // （user-dream.test.ts の `does not rebuild the user index after cancellation` を参照）。
      // *キャンセルされた* エージェントの結果はそこまで到達しない — プランナーは `completed` 以外の状態で
      // 例外を投げる。レコードが `completed` に変わらないよう守っているのは、マネージャーの await 後の
      // 中断チェックと、runUserDream の catch にある `abortSignal.aborted && record.status === 'cancelled'` の判別である。
      const now = new Date('2026-08-27T00:00:00.000Z');
      for (let index = 0; index < 10; index += 1) {
        await recordUserAutoMemoryMutation(now);
      }
      let resolveDreamStarted!: () => void;
      const dreamStarted = new Promise<void>((r) => {
        resolveDreamStarted = r;
      });
      vi.mocked(runManagedUserAutoMemoryDream).mockImplementationOnce(
        async (_projectRoot, _config, signal) => {
          resolveDreamStarted();
          await new Promise<void>((resolve) => {
            signal?.addEventListener('abort', () => resolve());
          });
          return {
            touchedTopics: ['user'],
            createdEntries: 0,
            updatedEntries: 1,
            deletedEntries: 0,
            dedupedEntries: 0,
            splitEntries: 0,
            keywordBackfilled: 0,
          };
        },
      );
      const manager = new MemoryManager();
      const config = makeMockConfig({
        getMemoryRecallMode: vi.fn().mockReturnValue('structured'),
      });
      telemetryMocks.logMemoryDream.mockClear();

      const result = await manager.scheduleUserDream({
        projectRoot,
        config,
        now,
      });
      const taskId = result.taskId!;
      // Wait for the dream to actually enter so the cancel does not race
      // the abort-signal capture.
      // 日本語: dream が実際に開始するのを待ち、キャンセルが中断シグナルの取得と競合（race）しないようにする。
      await dreamStarted;
      expect(manager.cancelTask(taskId)).toBe(true);
      await result.promise;

      expect(manager.getTask(taskId)).toMatchObject({ status: 'cancelled' });
      expect(telemetryMocks.logMemoryDream).toHaveBeenCalledWith(
        config,
        expect.objectContaining({ scope: 'user', status: 'cancelled' }),
      );
      expect(telemetryMocks.logMemoryDream).toHaveBeenCalledTimes(1);
      // The cancelled run must not bump lastDreamAt — that would suppress
      // the next legitimate dream for DEFAULT_USER_DREAM_MIN_HOURS.
      // (lastAttemptAt *is* set for 'cancelled' too, so this case says
      // nothing about immediate rescheduling.)
      //
      // 日本語
      // キャンセルされた実行で lastDreamAt を進めてはならない — 進めると、次の正当な dream が
      // DEFAULT_USER_DREAM_MIN_HOURS の間抑止されてしまう。
      // （'cancelled' でも lastAttemptAt は *設定される* ので、このケースは即時の再スケジュールについては何も示さない。）
      const metaRaw = await fs.readFile(
        getUserAutoMemoryMetadataPath(),
        'utf-8',
      );
      const meta = JSON.parse(metaRaw) as { lastDreamAt?: string };
      expect(meta.lastDreamAt).not.toBe('2026-08-27T00:00:00.000Z');
    });
  });

  // 【補足】search_memory ツールのターン単位の状態（同一ターン内の重複リクエスト防止、読み取り予算を使い切った
  // 本文参照 exhausted refs、会話履歴に載っている本文のバージョン）の管理を検証する。
  // コンテキストウィンドウ節約のため、同じメモリ本文を何度も履歴に載せないための仕組み。
  describe('search memory turn state', () => {
    // 【補足】同じリクエスト署名は 1 ターンに 1 回しか claim できないが、リセット（履歴圧縮 compaction 後など）すると
    // exhausted refs も claim 状態も消えて再読み込みできることを検証。
    it('allows rereads after compaction guards are reset', () => {
      const mgr = new MemoryManager();
      const signature = '{"mode":"fetch","refs":["project:a.md"]}';
      mgr.getExhaustedBodyRefsForCurrentTurn().add('project:a.md');

      expect(mgr.claimSearchMemoryRequestForCurrentTurn(signature)).toBe(true);
      expect(mgr.claimSearchMemoryRequestForCurrentTurn(signature)).toBe(false);

      mgr.resetExhaustedBodyRefsForCurrentTurn();

      expect(mgr.getExhaustedBodyRefsForCurrentTurn()).toEqual(new Set());
      expect(mgr.claimSearchMemoryRequestForCurrentTurn(signature)).toBe(true);
    });

    // 【補足】履歴に載っている本文のバージョン管理を検証: 個別退避（mtime が一致するものだけ削除）、全退避、
    // 復元（restore）時にカバレッジ情報が消えること、退避時にターン単位のガード（exhausted / claim）も解放されることを確認する。
    it('tracks resident body versions independently of read history', () => {
      const mgr = new MemoryManager();
      const versions = mgr.getBodyPresentVersionsInHistory();
      const coverage = mgr.getBodyCoverageInHistory();
      versions.set('project:one.md', 1);
      versions.set('project:two.md', 2);
      coverage.set('project:partial.md', {
        version: 3,
        total: 10,
        ranges: [{ start: 0, end: 5 }],
      });

      mgr.markMemoryBodiesEvictedFromHistory([
        { memoryRef: 'project:one.md', mtimeMs: 1 },
        { memoryRef: 'project:two.md', mtimeMs: 1 },
      ]);
      expect([...versions]).toEqual([['project:two.md', 2]]);

      mgr.markAllMemoryBodiesEvictedFromHistory();
      expect(versions.size).toBe(0);

      mgr.restoreMemoryBodiesPresentInHistory([
        { memoryRef: 'project:restored.md', mtimeMs: 3 },
      ]);
      expect([...versions]).toEqual([['project:restored.md', 3]]);
      expect(coverage.size).toBe(0);

      // Eviction must also release the turn-scoped guards that asserted the
      // evicted state, or a same-turn re-read is refused as a duplicate or
      // budget-exhausted while the body is no longer in history.
      //
      // 日本語
      // 退避（eviction）は、退避前の状態を前提にしていたターン単位のガードも解放しなければならない。
      // さもないと、本文がもう履歴に無いのに、同じターン内の再読み込みが重複または予算切れとして拒否されてしまう。
      const signature = '{"mode":"fetch","refs":["project:one.md"]}';
      versions.set('project:one.md', 1);
      versions.set('project:two.md', 2);
      mgr.getExhaustedBodyRefsForCurrentTurn().add('project:one.md');
      mgr.getExhaustedBodyRefsForCurrentTurn().add('project:two.md');
      expect(mgr.claimSearchMemoryRequestForCurrentTurn(signature)).toBe(true);
      expect(mgr.claimSearchMemoryRequestForCurrentTurn(signature)).toBe(false);

      mgr.markAllMemoryBodiesEvictedFromHistory();
      expect(mgr.getExhaustedBodyRefsForCurrentTurn()).toEqual(new Set());
      expect(mgr.claimSearchMemoryRequestForCurrentTurn(signature)).toBe(true);

      // A targeted eviction drops the exhausted claim only for refs whose
      // resident version actually left history; the rest stay guarded.
      //
      // 日本語
      // 対象を絞った退避では、常駐していたバージョンが実際に履歴から消えた参照についてだけ exhausted の
      // 宣言を外し、それ以外は保護されたままにする。
      versions.set('project:one.md', 1);
      mgr.getExhaustedBodyRefsForCurrentTurn().add('project:one.md');
      mgr.getExhaustedBodyRefsForCurrentTurn().add('project:two.md');
      mgr.markMemoryBodiesEvictedFromHistory([
        { memoryRef: 'project:one.md', mtimeMs: 1 },
      ]);
      expect(mgr.getExhaustedBodyRefsForCurrentTurn()).toEqual(
        new Set(['project:two.md']),
      );
    });

    // 【補足】履歴が増えるだけ（reconcile に空配列）の場合、部分読み込みの本文カバレッジ情報は保持されることを検証。
    it('preserves partial body coverage when history only grows', () => {
      const mgr = new MemoryManager();
      const coverage = mgr.getBodyCoverageInHistory();
      coverage.set('project:partial.md', {
        version: 3,
        total: 10,
        ranges: [{ start: 0, end: 5 }],
      });

      mgr.reconcileMemoryBodiesPresentInHistory([]);

      expect(mgr.getBodyPresentVersionsInHistory().size).toBe(0);
      expect(coverage.get('project:partial.md')).toEqual({
        version: 3,
        total: 10,
        ranges: [{ start: 0, end: 5 }],
      });
    });
  });

  // 【補足】モジュールが公開するシングルトン globalMemoryManager が MemoryManager インスタンスであることを確認。
  describe('globalMemoryManager', () => {
    it('is a MemoryManager instance', () => {
      expect(globalMemoryManager).toBeInstanceOf(MemoryManager);
    });
  });

  // 【補足】drain()（実行中タスクの完了待ち。シャットダウン時などに使う）の戻り値を検証:
  // 実行中タスクが無ければ即 true、タイムアウトしたら false。
  describe('drain()', () => {
    it('resolves true immediately when there are no in-flight tasks', async () => {
      const mgr = new MemoryManager();
      expect(await mgr.drain()).toBe(true);
    });

    // 【補足】抽出を deferred で保留させ、短いタイムアウトで false、解決後は true になることを確認。
    // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける）。
    it('resolves false when drain times out while a task is in-flight', async () => {
      const mgr = new MemoryManager();
      const extract = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockReturnValue(extract.promise);

      void mgr.scheduleExtract(extractParams('/project', 'sess'));

      expect(await mgr.drain({ timeoutMs: 20 })).toBe(false);

      extract.resolve(extractResult('sess'));
      expect(await mgr.drain()).toBe(true);
    });
  });

  // 【補足】scheduleExtract()（会話履歴からメモリへ知識を抽出するバックグラウンドタスク）の基本動作を検証する。
  describe('scheduleExtract()', () => {
    const tmp = useTempProject('mgr-extract-', {});

    // 【補足】抽出が失敗し呼び出し元がその reject を処理した場合に、内部で派生した Promise が
    // unhandledRejection を起こさないこと、かつ inFlight（実行中タスクの Map）から確実に削除されることを検証。
    it('does not emit an unhandled rejection when the caller handles a failed extraction', async () => {
      const failure = new Error('extract failed');
      const unhandled = vi.fn();
      vi.mocked(runAutoMemoryExtract).mockRejectedValueOnce(failure);
      process.on('unhandledRejection', unhandled);

      try {
        const mgr = new MemoryManager();
        await expect(
          mgr.scheduleExtract(extractParams(tmp.projectRoot, 'sess')),
        ).rejects.toBe(failure);
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(unhandled).not.toHaveBeenCalled();
        // The rejection handler must still untrack the task. Hollowing it out
        // to `() => {}` keeps the assertion above green while the settled
        // promise and its task id leak for the process lifetime — `inFlight`
        // has no other delete site and no `clear()`.
        //
        // 日本語
        // reject ハンドラーは、それでもタスクの追跡を解除しなければならない。ハンドラーを `() => {}` に
        // 空洞化しても上のアサーションは通ってしまうが、その場合は決着済みの Promise とタスク ID がプロセスの寿命中
        // リークする — `inFlight` には他に削除箇所も `clear()` も無い。
        // 【補足】private フィールドを `as unknown as {...}` で型を付け替えて覗いている（テスト専用の手法）。
        expect(
          (mgr as unknown as { inFlight: Map<string, unknown> }).inFlight.size,
        ).toBe(0);
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    // 【補足】抽出が成功するとトピックが返り、'completed' のタスクレコードが残ることを検証。
    it('runs extract and records a completed task', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue(
        extractResult('sess-1', ['user']),
      );

      const mgr = new MemoryManager();
      const result = await mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess-1'),
      );

      expect(result.touchedTopics).toEqual(['user']);
      await mgr.drain();
      const tasks = mgr.listTasksByType('extract', tmp.projectRoot);
      expect(tasks.some((t) => t.status === 'completed')).toBe(true);
    });

    // 【補足】抽出がユーザー層メモリに触れた（touchedUserScope）とき recordUserMutation() が呼ばれることを検証
    // （ユーザー dream の起動判定に使う変更カウントを増やす）。
    it('records a user mutation when extraction touches user memory', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue({
        touchedTopics: ['user'],
        touchedUserScope: true,
        cursor: { sessionId: 'sess-1', updatedAt: new Date().toISOString() },
      });
      const mgr = new MemoryManager();
      const recordUserMutation = vi
        .spyOn(mgr, 'recordUserMutation')
        .mockResolvedValue();
      const config = makeMockConfig();

      await mgr.scheduleExtract({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-1',
        config,
        history: [{ role: 'user', parts: [{ text: 'hi' }] }],
      });

      expect(recordUserMutation).toHaveBeenCalledWith(
        tmp.projectRoot,
        config,
        expect.any(Date),
      );
    });

    // 【補足】抽出結果が session_mismatch（別セッションのカーソル）でスキップされた場合、タスクが skipped として
    // 記録され、表示テキスト・メタデータ・テレメトリにスキップ理由が載ることを検証。
    it('records a session mismatch as skipped', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue({
        ...extractResult('sess-1'),
        skippedReason: 'session_mismatch',
      });
      const config = makeMockConfig();

      const mgr = new MemoryManager();
      const result = await mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess-1', 'hi', config),
      );

      expect(result.skippedReason).toBe('session_mismatch');
      expect(mgr.listTasksByType('extract', tmp.projectRoot)[0]).toMatchObject({
        status: 'skipped',
        progressText: 'Skipped: session mismatch.',
        metadata: { skippedReason: 'session_mismatch' },
      });
      const event = telemetryMocks.logMemoryExtract.mock.calls[0]?.[1] as {
        status: string;
        skipped_reason?: string;
      };
      expect(event).toMatchObject({
        status: 'skipped',
        skipped_reason: 'session_mismatch',
      });
    });

    // 【補足】会話履歴にメインエージェントがメモリファイルへ直接 write_file した呼び出しが含まれる場合、
    // 抽出を 'memory_tool' でスキップすることを検証（既に保存済みのものを二重に抽出しないため）。
    // 対象はプライベート / チームメモリの両方、および tool_call ツール経由のブリッジ呼び出し
    // （arguments がオブジェクト / JSON 文字列）を含む。表の各行は [ラベル, パス, ブリッジか, JSON 文字列か]。
    it.each([
      ['private', '.qwen/memory/user/test.md', false, false],
      ['team', '.qwen/team-memory/test.md', false, false],
      ['bridged private', '.qwen/memory/user/test.md', true, false],
      ['bridged team', '.qwen/team-memory/test.md', true, false],
      [
        'bridged private with JSON arguments',
        '.qwen/memory/user/test.md',
        true,
        true,
      ],
    ])(
      'skips extraction when history writes to a %s memory file',
      async (_label, filePath, bridged, stringified) => {
        const args = { file_path: path.join(tmp.projectRoot, filePath) };
        const call = bridged
          ? fnCall(ToolNames.TOOL_CALL, {
              name: 'write_file',
              arguments: stringified ? JSON.stringify(args) : args,
            })
          : fnCall('write_file', args);
        const mgr = new MemoryManager();
        const result = await mgr.scheduleExtract(
          extractParams(tmp.projectRoot, 'sess-1', [content('model', call)]),
        );

        expect(result.skippedReason).toBe('memory_tool');
        expect(vi.mocked(runAutoMemoryExtract)).not.toHaveBeenCalled();
      },
    );

    // 【補足】manage_memory 成功呼び出しを含む「そのターン」だけをスキップし、後続ターンを含む履歴では
    // 抽出が走ることを検証（後のターンで新たに述べられた事実を取りこぼさないため）。
    it('skips only the turn containing a successful manage_memory call', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue({
        touchedTopics: [],
        cursor: { sessionId: 'sess-1', updatedAt: new Date().toISOString() },
      });
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'Remember my unit preference.' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'manage-memory',
                name: ToolNames.MANAGE_MEMORY,
                args: { action: 'remember', content: 'Use microseconds.' },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'manage-memory',
                name: ToolNames.MANAGE_MEMORY,
                response: { output: '{"updated":1}' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'Remembered.' }] },
        { role: 'user', parts: [{ text: 'The release window is Friday.' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ];
      const mgr = new MemoryManager();
      const sameTurn = await mgr.scheduleExtract({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-1',
        history: history.slice(0, 3),
      });

      expect(sameTurn.skippedReason).toBe('memory_tool');
      expect(runAutoMemoryExtract).not.toHaveBeenCalled();
      const laterTurn = await mgr.scheduleExtract({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-1',
        history: [...history],
      });

      expect(laterTurn.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledOnce();
    });

    // 【補足】manage_memory がエラーを返した（保存されていない）場合はスキップせず抽出することを検証。
    it('does not skip extraction after manage_memory fails', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue({
        touchedTopics: [],
        cursor: { sessionId: 'sess-1', updatedAt: new Date().toISOString() },
      });
      const mgr = new MemoryManager();
      const result = await mgr.scheduleExtract({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-1',
        history: [
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'manage-memory',
                  name: ToolNames.MANAGE_MEMORY,
                  args: { action: 'remember', content: 'Use microseconds.' },
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'manage-memory',
                  name: ToolNames.MANAGE_MEMORY,
                  response: { error: 'failed' },
                },
              },
            ],
          },
        ],
      });

      expect(result.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledOnce();
    });

    // 【補足】メモリパスへの write_file が拒否された場合も抽出は走り、成功した場合はスキップされることを検証。
    it('does not skip extraction after a direct memory write is rejected', async () => {
      // Same invariant as `manage_memory` above, applied to the other arm of
      // the predicate: prior-read enforcement, a `permissions.deny` rule on a
      // memory path, EISDIR or ENOSPC all reject a `write_file` before anything
      // reaches memory, so the turn's content still needs extracting.
      //
      // 日本語
      // 上の `manage_memory` と同じ不変条件を、判定式のもう一方の分岐に適用したもの: 事前読み取りの強制、
      // メモリパスに対する `permissions.deny` ルール、EISDIR や ENOSPC はいずれも、何かがメモリに届く前に
      // `write_file` を拒否するので、そのターンの内容はやはり抽出が必要である。
      vi.mocked(runAutoMemoryExtract).mockResolvedValue({
        touchedTopics: [],
        cursor: { sessionId: 'sess-1', updatedAt: new Date().toISOString() },
      });
      const mgr = new MemoryManager();
      const rejected = await mgr.scheduleExtract({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-1',
        history: [
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'write-1',
                  name: 'write_file',
                  args: {
                    file_path: path.join(
                      tmp.projectRoot,
                      '.qwen/memory/user/test.md',
                    ),
                  },
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'write-1',
                  name: 'write_file',
                  response: { error: 'permission denied by rule' },
                },
              },
            ],
          },
        ],
      });

      expect(rejected.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledOnce();

      // Control: the same shape with a successful response still suppresses,
      // so the gate is absence-of-failure and not "always extract".
      // 日本語: 対照実験: 同じ形で成功レスポンスなら引き続き抑止される。つまりゲートは「失敗が無いこと」で
      // 判定しており、「常に抽出する」わけではない。
      vi.mocked(runAutoMemoryExtract).mockClear();
      const succeeded = await mgr.scheduleExtract({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-2',
        history: [
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'write-2',
                  name: 'write_file',
                  args: {
                    file_path: path.join(
                      tmp.projectRoot,
                      '.qwen/memory/user/test.md',
                    ),
                  },
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'write-2',
                  name: 'write_file',
                  response: { output: 'wrote file' },
                },
              },
            ],
          },
        ],
      });

      expect(succeeded.skippedReason).toBe('memory_tool');
      expect(runAutoMemoryExtract).not.toHaveBeenCalled();
    });

    // 【補足】manage_memory の forget が何も削除しなかった（removed: 0）場合はスキップせず抽出することを検証。
    // 同じターンで述べられた新しい事実（「デプロイには承認 2 件が必要」）を失わないため。
    it('does not skip extraction after a no-op manage_memory forget', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue({
        touchedTopics: [],
        cursor: { sessionId: 'sess-1', updatedAt: new Date().toISOString() },
      });
      const mgr = new MemoryManager();
      const result = await mgr.scheduleExtract({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-1',
        history: [
          {
            role: 'user',
            parts: [
              {
                text: 'Forget the old deploy rule - and note deploys now need two approvals.',
              },
            ],
          },
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'manage-memory',
                  name: ToolNames.MANAGE_MEMORY,
                  args: { action: 'forget', content: 'old deploy rule' },
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'manage-memory',
                  name: ToolNames.MANAGE_MEMORY,
                  // manage_memory reports forget success with removed: 0 when
                  // nothing matched - no error key, no throw.
                  // 日本語: manage_memory は何も一致しなかった場合も removed: 0 の成功として forget を報告する
                  // — error キーも例外も無い。
                  response: {
                    output:
                      '{"action":"forget","removed":0,"touchedScopes":[]}',
                  },
                },
              },
            ],
          },
          { role: 'model', parts: [{ text: 'Nothing matched that rule.' }] },
        ],
      });

      // A successful call does not imply a write, so skipping here would
      // silently drop the new durable fact stated in the same turn.
      // 日本語: 呼び出しが成功しても書き込みがあったとは限らないので、ここでスキップすると、
      // 同じターンで述べられた新しい永続的な事実を黙って取りこぼしてしまう。
      expect(result.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledOnce();
    });

    // 【補足】tool_call 経由でも、メモリ書き込みと無関係なツール（web_fetch）はメモリ書き込みと見なさないことを検証。
    it('does not treat an unrelated bridged call as a memory write', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue(
        extractResult('sess-1'),
      );
      const mgr = new MemoryManager();

      const file_path = path.join(tmp.projectRoot, '.qwen/memory/user/test.md');
      const call = fnCall(ToolNames.TOOL_CALL, {
        name: 'web_fetch',
        arguments: { file_path },
      });
      const result = await mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess-1', [content('model', call)]),
      );

      expect(result.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledOnce();
    });

    // 【補足】ネイティブ / ブリッジ（オブジェクト）/ ブリッジ（JSON）のいずれの形でユーザー層メモリに書き込んでも、
    // 抽出はスキップされつつ recordUserMutation() が呼ばれることを検証する。
    it.each(['native', 'bridge-object', 'bridge-json'])(
      'records a user mutation when %s history writes User Memory',
      async (mode) => {
        const mgr = new MemoryManager();
        const recordUserMutation = vi
          .spyOn(mgr, 'recordUserMutation')
          .mockResolvedValue();
        const config = makeMockConfig();
        const now = new Date('2026-08-27T00:00:00.000Z');

        const writeArgs = {
          file_path: path.join(
            getUserAutoMemoryRoot(),
            'user',
            'preference.md',
          ),
        };
        const name = mode === 'native' ? 'write_file' : ToolNames.TOOL_CALL;
        const args =
          mode === 'native'
            ? writeArgs
            : {
                name: 'write_file',
                arguments:
                  mode === 'bridge-json'
                    ? JSON.stringify(writeArgs)
                    : writeArgs,
              };

        const result = await mgr.scheduleExtract({
          projectRoot: tmp.projectRoot,
          sessionId: 'sess-1',
          config,
          now,
          history: [
            { role: 'user', parts: [{ text: 'Remember this preference.' }] },
            {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'write-user-memory',
                    name,
                    args,
                  },
                },
              ],
            },
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'write-user-memory',
                    name,
                    response: { output: 'updated' },
                  },
                },
              ],
            },
          ],
        });

        expect(result.skippedReason).toBe('memory_tool');
        expect(recordUserMutation).toHaveBeenCalledWith(
          tmp.projectRoot,
          config,
          now,
        );
      },
    );

    // 【補足】同じプロジェクトで抽出が実行中のときに来た 2 回目は 'queued' となり、1 回目の完了後に
    // 末尾の（trailing）抽出として実行されることを検証（合計 2 回呼ばれる）。
    it('queues a trailing extract when one is already running', async () => {
      const first = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract)
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(extractResult('sess-1', ['reference']));

      const mgr = new MemoryManager();
      const firstPromise = mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess-1', 'first'),
      );

      // Second call while first is in-flight — should be queued
      // 日本語: 1 回目の実行中の 2 回目の呼び出し — キューに入るはず
      const queued = await mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess-1', 'second'),
      );
      expect(queued.skippedReason).toBe('queued');

      // Resolve first so queued one can start
      // 日本語: 1 回目を解決して、キューの方が開始できるようにする
      first.resolve(extractResult('sess-1', ['user']));
      await firstPromise;
      await mgr.drain({ timeoutMs: 1_000 });

      // Both extractions should have run
      // 日本語: 両方の抽出が実行されているはず
      expect(vi.mocked(runAutoMemoryExtract)).toHaveBeenCalledTimes(2);
    });

    // 【補足】キューに入った抽出が失敗しても unhandledRejection にならず、タスクレコード（failed）と
    // テレメトリにだけ痕跡が残ることを検証する。
    it('does not emit an unhandled rejection when a queued extraction fails', async () => {
      // The queued run has no caller: scheduleExtract returned 'queued' before
      // it started, and runExtract already logged the failure and marked the
      // task failed. Its rejection must not reach the process handler.
      //
      // 日本語
      // キューに入った実行には呼び出し元がいない: scheduleExtract はそれが始まる前に 'queued' を返しており、
      // runExtract は既に失敗をログ出力してタスクを failed にしている。その reject がプロセスのハンドラーに
      // 届いてはならない。
      const failure = new Error('queued extract failed');
      const first = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract)
        .mockReturnValueOnce(first.promise)
        .mockRejectedValueOnce(failure);

      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const mgr = new MemoryManager();
        const firstPromise = mgr.scheduleExtract(
          extractParams(tmp.projectRoot, 'sess-1', 'first'),
        );
        const queued = await mgr.scheduleExtract(
          extractParams(tmp.projectRoot, 'sess-1', 'second', makeMockConfig()),
        );
        expect(queued.skippedReason).toBe('queued');

        first.resolve(extractResult('sess-1', []));
        await firstPromise;
        await mgr.drain();
        // unhandledRejection fires once the microtask queue has drained.
        // 日本語: unhandledRejection はマイクロタスクキューが空になってから発火する。
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(unhandled).not.toHaveBeenCalled();
        const tasks = mgr.listTasksByType('extract', tmp.projectRoot);
        expect(tasks.map((task) => task.status).sort()).toEqual([
          'completed',
          'failed',
        ]);
        // The record and the telemetry event are the whole trace a failed
        // queued run leaves: it has no caller to observe its rejection.
        // 日本語: キューに入った実行が失敗したときに残る痕跡は、レコードとテレメトリイベントがすべてだ:
        // その reject を観測する呼び出し元はいない。
        expect(tasks.find((task) => task.status === 'failed')?.error).toBe(
          'queued extract failed',
        );
        expect(telemetryMocks.logMemoryExtract).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ status: 'failed' }),
        );
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    // 【補足】MemoryManager のインスタンス間でタスクレコードが共有されないことを検証（テストの分離に必要）。
    it('isolates state between manager instances', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue(
        extractResult('sess-1', ['user']),
      );

      const mgrA = new MemoryManager();
      const mgrB = new MemoryManager();

      await mgrA.scheduleExtract(extractParams(tmp.projectRoot, 'sess-a'));
      await mgrA.drain();

      expect(mgrA.listTasksByType('extract', tmp.projectRoot)).toHaveLength(1);
      expect(mgrB.listTasksByType('extract', tmp.projectRoot)).toHaveLength(0);
    });
  });

  // 【補足】抽出ケイデンス（#13004）の検証。抽出エージェントが「メモリを読んだが何も保存しなかった」場合に、
  // 環境変数 QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS で指定した N ターンまで抽出をスキップする実験的機能。
  // スキップしたターンは「保留（pending / parked）」として覚えておき、後でまとめて処理（flush）する。
  // セッション切替・プロジェクトルート移動・履歴圧縮（compaction）・並行実行などのとき、
  // 保留状態を正しく破棄 / 引き継ぎし、会話内容の取りこぼしも二重抽出も起きないことを細かく検証している。
  // 【補足】用語: arm（スキップを有効化）、park（保留スナップショットを残す）、flush（保留分を抽出）、
  // epoch（破棄の世代番号）、supplement（追加分の抽出）。
  describe('scheduleExtract() cadence (#13004)', () => {
    const tmp = useTempProject('mgr-cadence-', {});
    // 【補足】ヘルパー: turns(n) は n 個のユーザーターン、turn(mgr, n) は長さ n の履歴で scheduleExtract を呼ぶ
    // （belowCompactionWarn: true＝圧縮警告しきい値より下）。engagedNoop は「抽出エージェントが動いたが何も保存しなかった」結果。
    const turns = (count: number): Content[] =>
      Array.from({ length: count }, (_, i) => userText(`turn ${i}`));
    const turn = (mgr: MemoryManager, length: number, sessionId = 'sess') =>
      mgr.scheduleExtract({
        ...extractParams(tmp.projectRoot, sessionId, turns(length)),
        belowCompactionWarn: true,
      });
    const engagedNoop = (sessionId = 'sess', processedOffset = 2) => ({
      ...extractResult(sessionId, [], processedOffset),
      extractorEngaged: true,
      madeGenuineProgress: true,
    });

    // Holds the next extraction open and resolves it with the value built from
    // the attempt that was held; the returned function lets the run land.
    // 日本語: 次の抽出を保留状態のまま開いておき、保留された試行（の引数）から組み立てた値で解決する。
    // 返り値の関数を呼ぶと実行が着地（完了）する。
    // 【補足】`Awaited<ReturnType<typeof fn>>` は「関数 fn の戻り値の Promise を剥がした型」を得る型演算。
    const holdNextExtract = <
      T extends Awaited<ReturnType<typeof runAutoMemoryExtract>>,
    >(
      build: (params: Parameters<typeof runAutoMemoryExtract>[0]) => T,
    ) => {
      const gate = deferred<T>();
      let release!: () => void;
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce((params) => {
        release = () => gate.resolve(build(params));
        return gate.promise as ReturnType<typeof runAutoMemoryExtract>;
      });
      return () => release();
    };

    // 【補足】既定ではどの抽出も「何も保存しなかった」結果を返す。processedOffset は履歴長（全部処理済み）。
    beforeEach(() => {
      vi.mocked(runAutoMemoryExtract).mockReset();
      vi.mocked(runAutoMemoryExtract).mockImplementation(async (params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    // 【補足】実験（環境変数）が無効なら毎ターン抽出することを検証（既定の振る舞いを変えないため）。
    it('runs every turn while the experiment is off', async () => {
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      await turn(mgr, 4);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    });

    // 【補足】N=2 のとき、何も保存しなかった実行の後は最大 2 ターン 'cadence' でスキップされることを検証。
    it('skips up to N turns after a run that read memory and saved nothing', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');
      await turn(mgr, 8);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[1][0].history,
      ).toHaveLength(8);
    });

    // 【補足】メモリ圧迫（memory_pressure）でスキップされたターンは、ケイデンスのスキップ予算を消費せず、
    // 武装状態も解除しないことを検証する。
    it('records a pressured turn as memory_pressure without spending cadence budget', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);

      const pressured = await mgr.scheduleExtract({
        ...extractParams(tmp.projectRoot, 'sess', turns(4)),
        config: pressureConfig('hard'),
        belowCompactionWarn: true,
      });
      expect(pressured.skippedReason).toBe('memory_pressure');

      // The arm and the budget survive: a run that could never fork must not be
      // recorded as a cadence skip, and it must not disarm the experiment.
      // 日本語: 武装状態と予算は維持される: そもそもフォークできなかった実行をケイデンスのスキップとして記録してはならず、
      // 実験を武装解除してもならない。
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');
    });

    // 【補足】ケイデンスによるスキップが、テレメトリに skipped_reason: 'cadence' として記録されることを検証。
    it('records the cadence skip in telemetry with its own reason', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const config = makeMockConfig();
      const turnWithConfig = (length: number) =>
        mgr.scheduleExtract({
          ...extractParams(tmp.projectRoot, 'sess', turns(length), config),
          belowCompactionWarn: true,
        });

      await turnWithConfig(2);
      telemetryMocks.logMemoryExtract.mockClear();
      expect((await turnWithConfig(4)).skippedReason).toBe('cadence');
      expect(telemetryMocks.logMemoryExtract).toHaveBeenCalledWith(
        config,
        expect.objectContaining({
          status: 'skipped',
          skipped_reason: 'cadence',
        }),
      );
    });

    // 【補足】メモリを保存した実行（touchedTopics あり）や、ツールを使わなかった実行（extractorEngaged なし）の後は
    // 武装しない（スキップしない）ことを検証。スキップは「読んだが保存しなかった」実行の後だけ。
    it('does not arm after a run that saved memory or used no tool', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce({
        ...engagedNoop(),
        touchedTopics: ['user'],
      });
      await turn(mgr, 2);
      vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce(
        extractResult('sess'),
      );
      await turn(mgr, 4);
      await turn(mgr, 6);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
    });

    // 【補足】未処理のエントリが次回の抽出ウィンドウ（一度に渡す履歴の範囲）からはみ出しそうなときは、
    // スキップせずに実行することを検証（スキップすると古いターンが抽出対象から外れてしまうため）。
    it("runs when unprocessed entries would leave the next run's window", async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '3');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 22)).skippedReason).toBe('cadence');
      expect((await turn(mgr, 23)).skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    });

    // 【補足】圧縮（compaction）が近いとき（belowCompactionWarn なし）は武装中でも実行し、
    // その実行が失敗したら武装解除されて次のターンも実行されることを検証。
    it('runs near compaction, and a failed run disarms', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '3');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      // No belowCompactionWarn: the turn runs although the session is armed.
      // 日本語: belowCompactionWarn が無い: セッションが武装中でもこのターンは実行される。
      vi.mocked(runAutoMemoryExtract).mockRejectedValueOnce(new Error('boom'));
      await expect(
        mgr.scheduleExtract(extractParams(tmp.projectRoot, 'sess', turns(4))),
      ).rejects.toThrow('boom');
      await turn(mgr, 6);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
    });

    // 【補足】スキップしたターンの後に長いターンが来て実行された場合、スキップした分の履歴が
    // skippedHistory として抽出に渡されることを検証。failed=true のときは、失敗後の flush でも同じく渡される。
    it.each([false, true])(
      'preserves skipped history after a long turn (failed: %s)',
      async (failed) => {
        vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
        const mgr = new MemoryManager();
        await turn(mgr, 2);
        expect((await turn(mgr, 4)).skippedReason).toBe('cadence');
        if (failed) {
          vi.mocked(runAutoMemoryExtract).mockRejectedValueOnce(
            new Error('retry'),
          );
          await expect(turn(mgr, 60)).rejects.toThrow('retry');
          await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(
            true,
          );
        } else {
          await turn(mgr, 60);
        }
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(failed ? 3 : 2);
        for (const [params] of vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.slice(1)) {
          expect(params.skippedHistory).toEqual(turns(4).slice(2));
        }
      },
    );

    // 【補足】長いターンの実行がテキストのみ（処理オフセット 2 まで＝スキップ分を処理しなかった）だった場合、
    // 次のターン（next turn）またはセッション終了時の flush（close）で、スキップ分の履歴を再試行することを検証。
    it.each(['next turn', 'close'])(
      'retries skipped history after a text-only long run on %s',
      async (boundary) => {
        vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
        const mgr = new MemoryManager();
        await turn(mgr, 2);
        expect((await turn(mgr, 4)).skippedReason).toBe('cadence');
        vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce(
          extractResult('sess', [], 2),
        );
        await turn(mgr, 60);

        if (boundary === 'close') {
          vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce(
            extractResult('sess', [], 2),
          );
          await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(
            false,
          );
          await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(
            true,
          );
        } else {
          await turn(mgr, 62);
        }
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(
          boundary === 'close' ? 4 : 3,
        );
        for (const [params] of vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.slice(1)) {
          expect(params.skippedHistory).toEqual(turns(4).slice(2));
        }
      },
    );

    // 【補足】メインエージェントがメモリに書き込む前に開始された抽出の結果では、再武装しないことを検証
    // （その抽出はメインエージェントの書き込みを知らないので「保存しなかった」とは言えない）。
    it('does not re-arm from an extraction predating a main-agent memory write', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const pending = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce(
        () => pending.promise,
      );
      const first = turn(mgr, 2);
      const wrote = await mgr.scheduleExtract({
        ...extractParams(tmp.projectRoot, 'sess', [
          ...turns(4),
          content(
            'model',
            fnCall('write_file', {
              file_path: path.join(
                tmp.projectRoot,
                '.qwen/memory/user/test.md',
              ),
            }),
          ),
        ]),
        belowCompactionWarn: true,
      });
      expect(wrote.skippedReason).toBe('memory_tool');
      pending.resolve(engagedNoop());
      await first;
      await mgr.drain();
      expect((await turn(mgr, 6)).skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    });

    // 【補足】ケイデンス状態がセッションごとに独立していることを検証（セッション a の武装が b に影響しない）。
    it('keeps cadence state per session', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2, 'a');
      await mgr.drain();
      vi.mocked(runAutoMemoryExtract).mockResolvedValue(engagedNoop('b'));
      expect((await turn(mgr, 2, 'b')).skippedReason).toBeUndefined();
    });

    // 【補足】/cd でプロジェクトルートが移動した場合、旧ルートで得た武装状態を新ルートに持ち込まないことを検証。
    it('does not carry an armed skip into a relocated project root', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const relocated = path.join(tmp.tempDir, 'relocated');
      await fs.mkdir(relocated, { recursive: true });
      // Turn 1 arms in the original root; turn 2 skips there and parks its
      // snapshot. `/cd` then relocates the root without a session switch, so
      // no discard fires: the arm was earned against the old project's memory
      // and must not suppress a turn in the new one.
      //
      // 日本語
      // ターン 1 は元のルートで武装し、ターン 2 はそこでスキップしてスナップショットを退避する。その後 `/cd` が
      // セッション切替なしでルートを移動するので、破棄は発生しない: 武装は旧プロジェクトのメモリに対して
      // 得たものであり、新プロジェクトのターンを抑止してはならない。
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');
      vi.mocked(runAutoMemoryExtract).mockClear();
      const moved = await mgr.scheduleExtract({
        ...extractParams(relocated, 'sess', turns(6)),
        belowCompactionWarn: true,
      });
      expect(moved.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledOnce();
      expect(vi.mocked(runAutoMemoryExtract).mock.calls[0][0].projectRoot).toBe(
        relocated,
      );
    });

    // 【補足】セッション切替（discardExtractCadence）が関わる両方のセッションのスキップ状態を破棄し、
    // スキップしたターンは flush されずに捨てられることを検証。
    it('drops the skip state of both sessions a switch touches', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');
      // /clear, /resume and /branch do not flush: the skipped turn is dropped
      // and the resumed id runs its next turn instead of inheriting the skip.
      // 日本語: /clear、/resume、/branch は flush しない: スキップしたターンは捨てられ、再開した ID は
      // スキップを引き継がずに次のターンを実行する。
      mgr.discardExtractCadence('other', 'sess');
      expect((await turn(mgr, 6)).skippedReason).toBeUndefined();
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    });

    // 【補足】セッション切替をまたいで実行中だった抽出の結果では、そのセッションを再武装しないことを検証（エポック比較）。
    it('does not re-arm a session from a run that was in flight across a switch', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const finish = holdNextExtract(() => engagedNoop());
      const inFlight = turn(mgr, 2);
      await vi.waitFor(() => expect(runAutoMemoryExtract).toHaveBeenCalled());
      // The switch lands while the extraction runs; the id can come back.
      // 日本語: 抽出の実行中に切替が起きる。その ID は後で戻ってくることがある。
      mgr.discardExtractCadence('sess', 'next');
      finish();
      await inFlight;
      await mgr.drain();

      expect((await turn(mgr, 4)).skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    });

    // 【補足】切替をまたいでキューに入っていた末尾（trailing）の実行の結果でも再武装しないことを検証。
    it('does not re-arm a session from a trailing run queued across a switch', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const finish = holdNextExtract(() => engagedNoop());
      const first = turn(mgr, 2);
      await vi.waitFor(() => expect(runAutoMemoryExtract).toHaveBeenCalled());
      // The turn is queued behind the in-flight run, so the epoch has to be
      // captured here: the switch lands while it waits, and `finally` only
      // starts it afterwards.
      //
      // 日本語
      // このターンは実行中の処理の後ろにキューされるので、エポックはここで取得しなければならない:
      // 待っている間に切替が起き、`finally` はその後でようやくこれを開始する。
      expect((await turn(mgr, 4)).skippedReason).toBe('queued');
      mgr.discardExtractCadence('sess', 'next');
      finish();
      await first;
      await mgr.drain();

      expect((await turn(mgr, 6)).skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
    });

    // 【補足】切替後に来た新しい要求がキュー内の古い要求を置き換えた（supersede）場合、その要求は新しいエポックに
    // 付け替えられるので、実行結果は有効に扱われ再武装される（次のターンが 'cadence' になる）ことを検証。
    it('accepts a superseded trailing run whose epoch refreshed after a switch', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      // Hold the project slot so the following turns queue behind it.
      // 日本語: プロジェクトのスロットを保持し、後続のターンがその後ろにキューされるようにする。
      const finish = holdNextExtract(() => engagedNoop());
      const held = turn(mgr, 2);
      await vi.waitFor(() =>
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1),
      );
      expect((await turn(mgr, 4)).skippedReason).toBe('queued');

      // The switch bumps the epoch and drops the session's entry; the request
      // that supersedes the queued one is re-keyed to the new epoch, so its
      // outcome still counts when it finally runs.
      //
      // 日本語
      // 切替はエポックを増やしセッションのエントリを捨てる。キュー内の要求を置き換えた要求は新しいエポックに
      // キーを付け直されるので、最終的に実行されたときその結果は引き続き有効になる。
      mgr.discardExtractCadence('sess', 'next');
      expect((await turn(mgr, 6)).skippedReason).toBe('queued');

      finish();
      await held;
      await mgr.drain();

      expect((await turn(mgr, 8)).skippedReason).toBe('cadence');
    });

    // 【補足】flush の待ち時間中にスロットが他の実行に保持され、flush 自身の期限が切れてから実行順が来た場合、
    // false を返し、取りこぼした（owed）ターン数とともに debug warn で報告することを検証。
    it('reports a flush whose own deadline expired while the slot was held', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const direct = turn(mgr, 6);
      await vi.waitFor(() =>
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2),
      );

      debugWarn.mockClear();
      // The slot is held past the flush's 1ms budget, so the run that finally
      // takes it finds its own deadline already expired.
      // 日本語: スロットが flush の 1ms の予算を超えて保持されるので、最終的にスロットを得た実行は、
      // 自身の期限がすでに切れていることに気付く。
      await expect(mgr.flushPendingExtract('sess', 1)).resolves.toBe(false);
      release();
      await direct;
      await mgr.drain();

      await vi.waitFor(() =>
        expect(debugWarn).toHaveBeenCalledWith(
          expect.stringContaining('expired before it could run'),
          expect.objectContaining({
            reason: 'flush_deadline_expired',
            owedTurns: 2,
          }),
        ),
      );
    });

    // 【補足】確定済みのスキップ基点（20）が、圧縮後の現在の履歴（8）より後ろにある場合、空のウィンドウを
    // 切り出して退避するのではなく、スキップせずに実行することを検証。
    it('runs instead of parking when the skip base already sits past live history', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '3');
      const mgr = new MemoryManager();
      await turn(mgr, 4);

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      // The held run captures the longer, pre-compaction history.
      // 日本語: 保持された実行は、より長い圧縮前の履歴を取得する。
      const direct = mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess', turns(20)),
      );
      expect((await turn(mgr, 9)).skippedReason).toBe('cadence');
      release();
      await direct;

      // A compaction-style drop of the park leaves the arm in place while the
      // settled base (20) now sits past the live history (8): the fit test's
      // negative half must refuse the park rather than slice an empty window.
      //
      // 日本語
      // 圧縮のような退避の破棄は武装状態をそのまま残す一方、確定した基点（20）は現在の履歴（8）より後ろに
      // 位置するようになる: 収まり判定の負側は、空のウィンドウを切り出すのではなく退避を拒否しなければならない。
      mgr.invalidatePendingExtract('sess');
      vi.mocked(runAutoMemoryExtract).mockClear();
      expect((await turn(mgr, 8)).skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledOnce();
    });

    // 【補足】flush は最新のスキップ済みターンを 1 回だけ抽出し、その後は忘れる（2 回目の flush では実行しない）こと、
    // また flush 後の次のターンはスキップを引き継がず抽出されることを検証。
    it('flushes the latest skipped turn once and then forgets it', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      await turn(mgr, 4);
      await turn(mgr, 6);

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[1][0].history,
      ).toHaveLength(6);
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);

      // The flush's own bypass run re-armed the cadence under this session id,
      // which `/resume` restores: the next turn must extract instead of
      // inheriting a skip from the session's earlier incarnation.
      //
      // 日本語
      // flush 自身の迂回実行（bypass run）はこのセッション ID でケイデンスを再武装しており、`/resume` はこの ID を復元する:
      // 次のターンは、セッションの以前の姿から引き継いだスキップに従うのではなく、抽出しなければならない。
      expect((await turn(mgr, 8)).skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
    });

    // 【補足】flush の実行が何も抽出しなかった（session_mismatch）場合は保留ターンを残し、false を返し、
    // 後の境界で再試行することを検証。
    it('keeps the pending turn when the flush run extracted nothing', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      // The process-global cache-safe slot belongs to another session, so the
      // bypass run returns without extracting. The boundary must not be told
      // the turns were saved.
      //
      // 日本語
      // プロセス全体で共有されるキャッシュ安全（cache-safe）スロットが別セッションのものなので、迂回実行は抽出せずに
      // 戻る。境界（boundary）に対して、ターンが保存されたと伝えてはならない。
      vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce({
        ...engagedNoop(),
        skippedReason: 'session_mismatch',
      });
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(false);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);

      // Nothing consumed the skipped turn, so a later boundary retries it.
      // 日本語: スキップしたターンを消費したものは無いので、後の境界がそれを再試行する。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[2][0].history,
      ).toHaveLength(4);
    });

    // 【補足】同じ保留ターンに対して flush が重なって呼ばれた場合、2 回目は 1 回目の実行完了を待ち、
    // 抽出が 1 回だけ行われることを検証（Promise.race で 2 回目がまだ待機中であることを確認）。
    it('makes an overlapping boundary wait for the flush already running', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
      const first = mgr.flushPendingExtract('sess', 1_000);
      const second = mgr.flushPendingExtract('sess', 1_000);
      await tick();

      // The second boundary joins the first one's run instead of passing on an
      // entry that is already being flushed.
      // 日本語: 2 回目の境界は、すでに flush 中のエントリを素通りするのではなく、1 回目の実行に合流する。
      const settled = await Promise.race([
        second.then(() => 'settled'),
        tick().then(() => 'waiting'),
      ]);
      expect(settled).toBe('waiting');
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);

      release();
      await expect(first).resolves.toBe(true);
      await expect(second).resolves.toBe(true);
      // One shared run: the same turns were not forked twice.
      // 日本語: 共有された 1 回の実行: 同じターンが 2 回フォークされることはない。
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
    });

    // 【補足】flush 前に現在のセッションが別 ID に移っていたら、保留中の実行を破棄（false を返し、以後は再試行しない）することを検証。
    it('drops the pending run once the live session moved on', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      let liveSessionId = 'sess';
      const config = {
        getSessionId: () => liveSessionId,
      } as unknown as Config;
      const liveTurn = (length: number) =>
        mgr.scheduleExtract({
          ...extractParams(tmp.projectRoot, 'sess', turns(length), config),
          belowCompactionWarn: true,
        });

      await liveTurn(2);
      expect((await liveTurn(4)).skippedReason).toBe('cadence');

      // The boundary timed out and the switch landed: `startNewSession()`
      // mutated the live Config this snapshot points at, so both sides of the
      // cache-safe mismatch guard would move together.
      //
      // 日本語
      // 境界がタイムアウトし、切替が起きた: `startNewSession()` はこのスナップショットが指している現在の Config を
      // 書き換えたので、キャッシュ安全な不一致ガードの両辺が一緒に動いてしまう。
      liveSessionId = 'next';
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(false);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);

      // The departed session's snapshot is dropped, not kept for a retry no
      // boundary will ever ask for.
      // 日本語: 去ったセッションのスナップショットは、どの境界も要求しない再試行のために残すのではなく、破棄される。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    });

    // 【補足】flush 前にセッションが /cd で別のルートに移っていたら、保留中の実行を破棄することを検証。
    it('drops the pending run once the session relocated to another root', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      let projectRoot = tmp.projectRoot;
      const config = {
        getSessionId: () => 'sess',
        getProjectRoot: () => projectRoot,
      } as unknown as Config;
      const liveTurn = (length: number) =>
        mgr.scheduleExtract({
          ...extractParams(tmp.projectRoot, 'sess', turns(length), config),
          belowCompactionWarn: true,
        });

      await liveTurn(2);
      expect((await liveTurn(4)).skippedReason).toBe('cadence');

      // `/cd` relocated the live Config this snapshot points at. The fork's
      // conversation comes from the session's cache-safe capture, not from
      // the snapshot's history, so replaying it would read the new project's
      // turns against the old project's memory and write into the old
      // project's memory from them.
      //
      // 日本語
      // `/cd` が、このスナップショットが指している現在の Config を移動させた。フォークの会話はスナップショットの
      // 履歴ではなくセッションのキャッシュ安全なキャプチャから来るので、それを再生すると、新プロジェクトのターンを
      // 旧プロジェクトのメモリと突き合わせて読み、その内容を旧プロジェクトのメモリに書き込んでしまう。
      projectRoot = path.join(tmp.tempDir, 'relocated');
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(false);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);

      // The relocated session's snapshot is dropped, not kept for a retry no
      // boundary will ever ask for.
      // 日本語: 移動したセッションのスナップショットは、どの境界も要求しない再試行のために残すのではなく、破棄される。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    });

    // 【補足】旧ルートの実行が後から確定しても、移動先ルートで退避したスナップショットは保持されることを検証。
    it('keeps the relocated root snapshot when a run for the old root settles', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const relocated = path.join(tmp.tempDir, 'relocated');
      await fs.mkdir(relocated, { recursive: true });
      let liveRoot = tmp.projectRoot;
      const config = {
        getSessionId: () => 'sess',
        getProjectRoot: () => liveRoot,
      } as unknown as Config;
      const turnAt = (root: string, length: number) =>
        mgr.scheduleExtract({
          ...extractParams(root, 'sess', turns(length), config),
          belowCompactionWarn: true,
        });

      // Turn 1 arms in the original root, parked so it settles last.
      // 日本語: ターン 1 は元のルートで武装し、最後に確定するように保留しておく。
      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const parked = turnAt(tmp.projectRoot, 2);

      // `/cd` relocates the live Config in place and fires no discard. The new
      // root's first run re-keys the entry, and the next turn skips and parks
      // a snapshot that is genuinely owed a run.
      //
      // 日本語
      // `/cd` は現在の Config をその場で移動させ、破棄（discard）は発生しない。新しいルートでの最初の実行が
      // エントリのキーを付け替え、次のターンはスキップして、本当に実行が必要なスナップショットを退避する。
      liveRoot = relocated;
      await turnAt(relocated, 4);
      expect((await turnAt(relocated, 6)).skippedReason).toBe('cadence');

      // The parked run describes the abandoned root, so it must not re-key the
      // entry or drop the snapshot the live root parked.
      // 日本語: 退避中だった実行は放棄されたルートを対象にしているので、エントリのキーを付け替えたり、
      // 現在のルートが退避したスナップショットを捨てたりしてはならない。
      release();
      await parked;
      await mgr.drain();

      // Without the guard the snapshot is gone and this resolves `true` having
      // forked nothing, certifying turns as extracted that never were.
      // 日本語: このガードが無いとスナップショットが消え、何もフォークしないまま `true` が返り、
      // 実際には抽出していないターンを抽出済みと認定してしまう。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      const flush = vi.mocked(runAutoMemoryExtract).mock.calls.at(-1)![0];
      expect(flush.projectRoot).toBe(relocated);
      expect(flush.history).toHaveLength(6);
    });

    // 【補足】旧ルート A の実行が後から確定しても、別ルート B で退避したスナップショット（とスキップ予算）を
    // A に持ち込まず、A の抽出に B のターンを混ぜない（skippedHistory が空）ことを検証。
    it('does not carry a snapshot across roots when a run for the old root settles', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const relocated = path.join(tmp.tempDir, 'relocated');
      await fs.mkdir(relocated, { recursive: true });
      let liveRoot = tmp.projectRoot;
      const config = {
        getSessionId: () => 'sess',
        getProjectRoot: () => liveRoot,
      } as unknown as Config;
      const turnAt = (root: string, length: number) =>
        mgr.scheduleExtract({
          ...extractParams(root, 'sess', turns(length), config),
          belowCompactionWarn: true,
        });

      // Root A's run is in flight when the user `/cd`s away and back.
      // 日本語: ユーザーが `/cd` で移動して戻ってくる間、ルート A の実行が実行中のままになっている。
      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const inFlight = turnAt(tmp.projectRoot, 2);

      // In root B a run settles and arms, and a skip parks B's snapshot.
      // 日本語: ルート B では実行が確定して武装し、スキップが B のスナップショットを退避する。
      liveRoot = relocated;
      await turnAt(relocated, 4);
      expect((await turnAt(relocated, 6)).skippedReason).toBe('cadence');

      // Back in A the in-flight run settles. Carrying B's snapshot would
      // re-key the entry to A while keeping B's parked turns (and B's spent
      // skip budget), and the supplement gate — comparing the entry's root
      // alone — would splice them into A's extraction. 45 is measured from
      // the snapshot's own base (skippedFrom 4): 45 − 4 > 40 fires the gate
      // whenever a foreign snapshot survives the settle.
      //
      // 日本語
      // A に戻ったところで実行中だった実行が確定する。ここで B のスナップショットを持ち越すと、B の退避ターン
      // （と B が消費したスキップ予算）を保ったままエントリのキーが A に付け替わり、エントリのルートだけを
      // 比較する補完（supplement）ゲートが、それらを A の抽出に継ぎ足してしまう。45 はスナップショット自身の
      // 基点（skippedFrom 4）から測る: 外部のスナップショットが確定後も残っていれば、45 − 4 > 40 でゲートが発動する。
      liveRoot = tmp.projectRoot;
      release();
      await inFlight;
      await mgr.drain();

      const supplemented = await turnAt(tmp.projectRoot, 45);
      expect(supplemented.skippedReason).toBeUndefined();
      const last = vi.mocked(runAutoMemoryExtract).mock.calls.at(-1)![0];
      expect(last.projectRoot).toBe(tmp.projectRoot);
      expect(last.skippedHistory ?? []).toEqual([]);
    });

    // 【補足】旧ルートの退避スナップショットに対する flush は拒否（false）するが、その際に移動先ルートで新たに
    // 退避されたスナップショットを消さず、後の flush で移動先ルートの履歴として抽出されることを検証。
    it('keeps a snapshot the relocated root parked behind a refused flush', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      let projectRoot = tmp.projectRoot;
      const relocated = path.join(tmp.tempDir, 'relocated');
      const config = {
        getSessionId: () => 'sess',
        getProjectRoot: () => projectRoot,
      } as unknown as Config;
      const turnAt = (root: string, length: number) =>
        mgr.scheduleExtract({
          ...extractParams(root, 'sess', turns(length), config),
          belowCompactionWarn: true,
        });

      await turnAt(tmp.projectRoot, 2);
      expect((await turnAt(tmp.projectRoot, 4)).skippedReason).toBe('cadence');

      // Another session holds the old root's slot, so the boundary parks
      // behind it instead of timing out with a snapshot nobody runs.
      // 日本語: 別セッションが旧ルートのスロットを保持しているので、境界は、誰も実行しないスナップショットを
      // 抱えてタイムアウトするのではなく、その後ろで待機（park）する。
      const otherRun = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce(
        () => otherRun.promise,
      );
      const other = turn(mgr, 2, 'other');
      const parkedFlush = mgr.flushPendingExtract('sess', 30_000);

      // `/cd` relocates the live Config while that flush is still parked. The
      // session lives on: the new root's own run re-keys the entry, and its
      // next turn skips and parks a snapshot that is genuinely owed a run.
      //
      // 日本語
      // その flush がまだ待機中の間に `/cd` が現在の Config を移動させる。セッションは継続する: 新しいルート
      // 自身の実行がエントリのキーを付け替え、その次のターンはスキップして、本当に実行が必要なスナップショットを退避する。
      projectRoot = relocated;
      await turnAt(relocated, 4);
      expect((await turnAt(relocated, 6)).skippedReason).toBe('cadence');

      otherRun.resolve(engagedNoop('other'));
      await other;
      // The parked snapshot describes the abandoned root, so this boundary
      // refuses it — without dropping the snapshot the live root parked, which
      // no run would then ever fork.
      //
      // 日本語
      // 待機中のスナップショットは放棄されたルートを対象にしているので、この境界はそれを拒否する —
      // ただし現在のルートが退避したスナップショットは消さない。消すと、それをフォークする実行が二度と現れなくなる。
      await expect(parkedFlush).resolves.toBe(false);

      const before = vi.mocked(runAutoMemoryExtract).mock.calls.length;
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(vi.mocked(runAutoMemoryExtract).mock.calls.length).toBe(
        before + 1,
      );
      const flush = vi.mocked(runAutoMemoryExtract).mock.calls.at(-1)![0];
      expect(flush.projectRoot).toBe(relocated);
      expect(flush.history).toHaveLength(6);
    });

    // 【補足】待機中の flush より先に、同じセッションのより新しい実行が保留分をカバーした場合、
    // 古いスナップショットを再フォークせずに破棄することを検証（カーソルが後退しないように）。
    it('drops a snapshot a newer run for the session already covered', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      // Another session holds the slot while a newer extraction covers pending.
      // 日本語: 別セッションがスロットを保持している間に、より新しい抽出が保留分をカバーする。
      const other = turn(mgr, 2, 'other');
      const flushing = mgr.flushPendingExtract('sess', 30_000);

      // A newer run for this session queues behind the same blocker, so it
      // commits before the parked flush gets the slot.
      // 日本語: このセッションのより新しい実行が同じブロッカーの後ろにキューされるので、待機中の flush が
      // スロットを得る前にコミットされる。
      const newer = turn(mgr, 8);
      release();
      await other;
      await newer;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await mgr.drain();
      await expect(flushing).resolves.toBe(false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      const lengths = vi
        .mocked(runAutoMemoryExtract)
        .mock.calls.map((call) => call[0].history.length);
      // The covered snapshot is dropped instead of re-forked, which is what
      // would persist the cursor backwards behind the newer run's offset.
      // 日本語: カバー済みのスナップショットは再フォークされずに破棄される。再フォークすると、
      // 新しい実行のオフセットより手前にカーソルを書き戻してしまう。
      expect(lengths).not.toContain(4);
      expect(lengths).toContain(8);
    });

    // 【補足】待機中の flush のスナップショットを、セッション切替（同じ ID への再開も含む）が削除した場合、
    // その flush は false を返し、孤立したスナップショットをフォークしないことを検証。
    it('refuses a parked flush whose snapshot a session switch deleted outright', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const other = turn(mgr, 2, 'other');
      const flushing = mgr.flushPendingExtract('sess', 30_000);

      // startNewSession() discards the cadence entry before it decides whether
      // the session id actually changed, so resuming the session already in
      // use deletes it under the parked flush while the live id stays put.
      //
      // 日本語
      // startNewSession() は、セッション ID が実際に変わったかを判断する前にケイデンスのエントリを破棄する。
      // そのため、使用中のセッションを再開すると、現在の ID は変わらないまま、待機中の flush の足元でエントリが削除される。
      mgr.discardExtractCadence('sess', 'sess');

      release();
      await other;
      await expect(flushing).resolves.toBe(false);
      // The orphaned snapshot is not forked: its cursor would land over the
      // live one and nothing owns the turns it carries.
      // 日本語: 孤立したスナップショットはフォークされない: そのカーソルは現在のカーソルの上に着地してしまい、
      // それが運ぶターンを所有する者もいない。
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).not.toContain(4);
    });

    // 【補足】スナップショットより先まで進んだ実行が、実際にはフォーク（エージェント起動）していなかった場合、
    // その処理オフセットはカバーとみなさず、スナップショットを保持して flush で抽出することを検証。
    it('keeps a parked snapshot when the run that advanced past it never forked', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      // The no-new-user-text early return writes the cursor and returns
      // without forking: no `extractorEngaged`, so its offset is not coverage
      // for turns it never read.
      //
      // 日本語
      // 「新しいユーザーテキストが無い」場合の早期 return は、カーソルを書いてフォークせずに戻る:
      // `extractorEngaged` が無いので、そのオフセットは読んでいないターンのカバーにはならない。
      // 【補足】`as never` は型チェックを通すための強制キャスト（モックの戻り値型を合わせる便宜上のもの）。
      vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce(
        extractResult('sess', [], 6) as never,
      );
      await turn(mgr, 6);

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).toContain(4);
    });

    // Regression (#13004 R18-1): the supplement is spliced at schedule time, so
    // a request that waits in `extractQueued` can outlive the parked snapshot
    // that justified it — the covering run's `recordCadenceOutcome` deletes that
    // snapshot before `startQueuedExtract` re-enters `runExtract`, and nothing
    // re-derives the slice. Replaying it re-feeds turns the covering run
    // already extracted.
    //
    // 日本語
    // 回帰テスト（#13004 R18-1）: 補完（supplement）はスケジュール時に継ぎ足されるので、`extractQueued` で待つ要求は、
    // それを正当化した退避スナップショットより長生きしうる — カバーする実行の `recordCadenceOutcome` は、
    // `startQueuedExtract` が `runExtract` に再入する前にそのスナップショットを削除し、切り出し範囲を導き直す
    // 処理は無い。それを再生すると、カバーする実行がすでに抽出したターンを再投入してしまう。
    // 【補足】このテストは、キュー内の要求の skippedHistory が実行時には外されていることを確認する。
    it('drops a queued supplement whose parked snapshot a concurrent run consumed', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 4);
      expect((await turn(mgr, 8)).skippedReason).toBe('cadence');

      // Run A holds the project slot; turn B queues behind it and picks the
      // parked slice up at schedule time (50 - 4 evicts it from B's own tail).
      // 日本語: 実行 A がプロジェクトのスロットを保持し、ターン B はその後ろにキューされ、スケジュール時に退避スライスを
      // 拾う（50 - 4 なので、B 自身の末尾ウィンドウからはそのスライスが外れる）。
      const hung = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockReturnValueOnce(hung.promise);
      const running = turn(mgr, 10);
      await vi.waitFor(() =>
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2),
      );
      expect((await turn(mgr, 50)).skippedReason).toBe('queued');

      // A settles with coverage of the parked snapshot (it forked, and its
      // offset reaches the snapshot's length), so the coverage delete removes
      // the state that justified B's supplement before B starts.
      //
      // 日本語
      // A は退避スナップショットをカバーして確定する（フォークしており、オフセットがスナップショットの長さに届く）。
      // そのためカバーによる削除が、B の補完を正当化していた状態を B の開始前に取り除く。
      hung.resolve(engagedNoop('sess', 10));
      await running;
      await mgr.drain({ timeoutMs: 5_000 });

      const queuedCall = vi
        .mocked(runAutoMemoryExtract)
        .mock.calls.find((call) => call[0].history.length === 50);
      expect(queuedCall).toBeDefined();
      expect(queuedCall?.[0].skippedHistory).toBeUndefined();
    });

    // 【補足】古い flush の待機中に、より新しいスキップが保留を置き換えた場合、新しい flush は古い実行の結果に
    // 相乗りせず、置き換え後のスナップショット（長さ 6）が正確に 1 回だけ抽出されることを検証。
    it('extracts a snapshot that replaced the parked run it did not join', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '3');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      // Another session holds the slot while a newer skip replaces pending.
      // 日本語: 別セッションがスロットを保持している間に、より新しいスキップが保留を置き換える。
      const other = turn(mgr, 2, 'other');
      const olderFlush = mgr.flushPendingExtract('sess', 30_000);

      // A later turn skips while the older flush is parked, replacing pending.
      // 日本語: 古い flush が待機している間に後のターンがスキップし、保留を置き換える。
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');

      // Retried while the older run is still parked, so it must not take that
      // run's answer for turns it never extracted.
      // 日本語: 古い実行がまだ待機中に再試行されたので、自分が抽出していないターンについて、その実行の答えを流用してはならない。
      const newerFlush = mgr.flushPendingExtract('sess', 30_000);

      release();
      await other;
      await expect(olderFlush).resolves.toBe(false);
      await expect(newerFlush).resolves.toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Only the replacement snapshot is extracted, exactly once.
      // 日本語: 置き換え後のスナップショットだけが、ちょうど 1 回抽出される。
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length)
          .filter((length) => length === 6),
      ).toHaveLength(1);
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).toContain(6);
    });

    // 【補足】待機中の flush が古いスナップショットを拒否しても、より新しいスナップショットは保留のまま残ることを検証。
    it('keeps a newer snapshot when a parked flush refuses its older one', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '3');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const other = turn(mgr, 2, 'other');
      const flushing = mgr.flushPendingExtract('sess', 30_000);
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');

      // Refusing the older snapshot must leave the newer one pending.
      // 日本語: 古いスナップショットを拒否しても、新しいほうは保留のまま残さなければならない。
      release();
      await other;
      await mgr.drain();
      await expect(flushing).resolves.toBe(false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).toContain(6);
    });

    // 【補足】古い末尾実行が完了しても、それより後にスキップされたターンは保留のまま残り、基点（slice base）から
    // 測ってウィンドウを超えたターン 43 で skippedHistory として補完されることを検証。
    it('keeps a later skipped turn pending when an older trailing run completes', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const releases: Array<() => void> = [];
      const slowRun = (params: Parameters<typeof runAutoMemoryExtract>[0]) =>
        new Promise<ReturnType<typeof engagedNoop>>((resolve) => {
          releases.push(() =>
            resolve(engagedNoop(params.sessionId, params.history.length)),
          );
        });
      vi.mocked(runAutoMemoryExtract)
        .mockImplementationOnce(slowRun)
        .mockImplementationOnce(slowRun);

      const first = turn(mgr, 2);
      // Queued as a trailing request behind the first run.
      // 日本語: 1 回目の実行の後ろに、末尾（trailing）要求としてキューされる。
      expect((await turn(mgr, 4)).skippedReason).toBe('queued');
      releases[0]();
      await first;
      // The trailing run (history 4) is now active and the session is armed.
      // 日本語: 末尾実行（履歴 4）が実行中になり、セッションは武装している。
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');
      releases[1]();
      await mgr.drain();

      // The carried settle moved the entry's base to 4 while the parked slice
      // keeps the base it was cut at (2). At 43 the tail — measured from the
      // slice's own base — no longer holds it, so this turn prepends it.
      //
      // 日本語
      // 持ち越された確定によりエントリの基点は 4 に移ったが、退避スライスは切り出されたときの基点（2）を保つ。
      // 43 では、スライス自身の基点から測った末尾ウィンドウにもう収まらないので、このターンはそれを先頭に継ぎ足す。
      const supplemented = await turn(mgr, 43);
      expect(supplemented.skippedReason).toBeUndefined();
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[2][0].skippedHistory,
      ).toEqual(turns(6).slice(2));

      // That run covered the parked turns, so the close flush forks nothing.
      // 日本語: その実行が退避ターンをカバーしたので、終了時の flush は何もフォークしない。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
    });

    // 【補足】ちょうどウィンドウ幅（42 - 2 = 40）なら退避スライスはまだ収まるので補完しないことを検証（境界値テスト）。
    it('supplements only past the capture window, measured from the slice base', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      // Exactly the window: 42 - 2 = 40. The parked slice still fits the
      // captured tail, so this turn extracts without prepending it; the case
      // above pins the other side at 43, where one more entry leaves it out.
      //
      // 日本語
      // ちょうどウィンドウ幅: 42 - 2 = 40。退避スライスはまだ取得された末尾に収まるので、このターンはそれを継ぎ足さずに抽出する。
      // 上のケースは反対側の 43（エントリが 1 つ増えて外れる）を固定している。
      const atWindow = await turn(mgr, 42);
      expect(atWindow.skippedReason).toBeUndefined();
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[1][0].skippedHistory,
      ).toBeUndefined();
    });

    // 【補足】持ち越された確定で基点が 4 に移っても、退避スライスは 2 から始まるので、未処理範囲がウィンドウの半分を超え、
    // 再スキップせずに実行することを検証。
    it('runs when a carried settle let the parked span outgrow the skip window', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const releases: Array<() => void> = [];
      const slowRun = (params: Parameters<typeof runAutoMemoryExtract>[0]) =>
        new Promise<ExtractResult>((resolve) => {
          releases.push(() =>
            resolve(engagedNoop(params.sessionId, params.history.length)),
          );
        });
      vi.mocked(runAutoMemoryExtract)
        .mockImplementationOnce(slowRun)
        .mockImplementationOnce(slowRun);

      const first = turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('queued');
      releases[0]();
      await first;
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');
      releases[1]();
      await mgr.drain();

      // Base 4 after the carry, but the parked slice still starts at 2:
      // measured from that base the unprocessed span is 22 — past the window
      // half — so skipping again would strand entries the next tail evicts.
      //
      // 日本語
      // 持ち越し後の基点は 4 だが、退避スライスはまだ 2 から始まる: その基点から測ると未処理範囲は 22 で、
      // ウィンドウの半分を超える — ここで再びスキップすると、次の末尾ウィンドウから押し出されるエントリが取り残される。
      expect((await turn(mgr, 24)).skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[2][0].skippedHistory,
      ).toBeUndefined();
    });

    // 【補足】古い直接実行（キューを経ずに開始した実行）が完了しても、後でスキップされたターンは保留のまま残り、
    // flush で抽出されることを検証。
    it('keeps a later skipped turn pending when an older direct run completes', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);

      // `belowCompactionWarn: false` means the cadence gate declines, so the
      // run starts directly while the next turn — evaluated before the
      // `extractRunning` branch — skips instead of queueing behind it.
      //
      // 日本語
      // `belowCompactionWarn: false` はケイデンスゲートが辞退することを意味するので、実行は直接開始する。一方、
      // 次のターンは `extractRunning` 分岐より前に評価され、その後ろにキューされるのではなくスキップする。
      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const direct = mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess', turns(4)),
      );
      await vi.waitFor(() =>
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2),
      );
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');
      release();
      await direct;
      await mgr.drain();

      // The direct run is the older request here too, so the skip survives it.
      // 日本語: ここでも直接実行のほうが古い要求なので、スキップはそれを生き延びる。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[2][0].history,
      ).toHaveLength(6);
    });

    // 【補足】圧縮で履歴が抽出済みの長さより縮んだ場合、縮む前の保留スナップショットを破棄することを検証。
    it('drops the pending snapshot when compaction shrank the history under it', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 4);
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');

      // Compaction collapses the live history below what the session already
      // extracted, so this run is not an older trailing request: the skipped
      // snapshot predates the shrink and must not be carried or replayed.
      //
      // 日本語
      // 圧縮によって現在の履歴が、このセッションがすでに抽出した長さより短く畳まれる。つまりこの実行は古い末尾要求ではない:
      // スキップしたスナップショットは縮小より前のものであり、持ち越しも再生もしてはならない。
      await turn(mgr, 2);

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');
    });

    // Regression: an in-flight run scheduled BEFORE a skip cannot cover the
    // snapshot parked behind it — not even when a compaction lands between
    // the run's schedule and its settle, making its `processedOffset` larger
    // than the snapshot's live-space length (R6-2).
    //
    // 日本語
    // 回帰テスト: スキップ「より前」にスケジュールされた実行中の実行は、その後ろに退避されたスナップショットをカバーできない —
    // その実行のスケジュールから確定までの間に圧縮が入り、`processedOffset` がスナップショットの（現在の空間での）
    // 長さより大きくなった場合でも同じ（R6-2）。
    it('keeps a skipped turn pending when a compaction lands inside an in-flight run', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 4); // arm at 4 （4 で武装）

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      // A above-compaction turn starts a direct run at 20 and hangs in it.
      // 日本語: 圧縮しきい値を超えたターンが 20 で直接実行を開始し、その中で止まる。
      const direct = mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess', turns(20)),
      );
      // Compaction collapses the live history, the following turn regrows it
      // to 9 and skips, parking a genuine snapshot at length 9.
      // 日本語: 圧縮が現在の履歴を畳み、続くターンが 9 まで伸ばしてスキップし、長さ 9 の正当なスナップショットを退避する。
      expect((await turn(mgr, 9)).skippedReason).toBe('cadence');
      // The pre-compaction run settles having consumed its own index space.
      // 日本語: 圧縮前の実行が、自身のインデックス空間を消費して確定する。
      release();
      await direct;

      // The snapshot was parked after that run was scheduled, so it must
      // survive the settle and be extracted by the close flush.
      // 日本語: スナップショットはその実行のスケジュール後に退避されたので、確定を生き延び、終了時の flush で抽出されなければならない。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => (call[0].history as Content[]).length),
      ).toEqual([4, 20, 9]);
    });

    // Regression: the park must be cut from the base the fit test measured. A
    // carried settle writes `lastExtractedLength` from the hung run's own
    // longer, pre-compaction index space while the parked snapshot keeps its
    // older base, so slicing the next park at `lastExtractedLength` comes out
    // empty and the turns the snapshot exists to preserve are dropped (R19-1).
    //
    // 日本語
    // 回帰テスト: 退避は、収まり判定が測った基点から切り出さなければならない。持ち越された確定は、止まっていた実行自身の
    // より長い圧縮前インデックス空間から `lastExtractedLength` を書き込む一方、退避スナップショットは古い基点を保つ。
    // そのため次の退避を `lastExtractedLength` で切り出すと空になり、スナップショットが守るはずのターンが失われる（R19-1）。
    it('keeps the owed turns when a carried settle moves the base past live history', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '3');
      const mgr = new MemoryManager();
      await turn(mgr, 4); // arm at 4 （4 で武装）

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      // A direct run captures the longer, pre-compaction history and hangs.
      // 日本語: 直接実行が、より長い圧縮前の履歴を取得して止まる。
      const direct = mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess', turns(20)),
      );
      // The following turn skips and parks slice(4) at length 9.
      // 日本語: 続くターンがスキップし、長さ 9 で slice(4) を退避する。
      expect((await turn(mgr, 9)).skippedReason).toBe('cadence');
      // The hung run settles: the carry keeps that snapshot but moves
      // `lastExtractedLength` to 20, past the live history.
      // 日本語: 止まっていた実行が確定する: 持ち越しによりスナップショットは残るが、`lastExtractedLength` は現在の履歴を超える 20 に移る。
      release();
      await direct;

      // The next skip still fits measured from the snapshot's own base (8 - 4),
      // so it replaces the park.
      // 日本語: 次のスキップは、スナップショット自身の基点から測れば（8 - 4）まだ収まるので、退避を置き換える。
      expect((await turn(mgr, 8)).skippedReason).toBe('cadence');

      // Growing past the tail supplements the next run from the replaced park:
      // it must still hold every owed turn, not an empty slice.
      // 日本語: 末尾ウィンドウを超えて伸びると、置き換えられた退避から次の実行が補完される:
      // それは空のスライスではなく、未抽出のターンをすべて保持していなければならない。
      await turn(mgr, 50);
      const supplemented = vi
        .mocked(runAutoMemoryExtract)
        .mock.calls.map(([params]) => params)
        .find((params) => (params.history as Content[]).length === 50);
      expect(supplemented?.skippedHistory).toEqual(turns(8).slice(4));
    });

    // Regression: a snapshot parked AFTER a compaction shrink, by a skip that
    // landed while the shorter post-shrink run was still in flight, is not a
    // pre-shrink snapshot — the short run's settle must carry it (R13-1).
    //
    // 日本語
    // 回帰テスト: 圧縮による縮小の「後」に、短い縮小後の実行がまだ実行中の間に着地したスキップが退避したスナップショットは、
    // 縮小前のスナップショットではない — 短い実行の確定はそれを持ち越さなければならない（R13-1）。
    it('carries a snapshot parked after a shrink when the short in-flight run settles', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 10); // arm at 10 （10 で武装）

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      // A post-compaction short history starts a run at 3 and hangs.
      // 日本語: 圧縮後の短い履歴が 3 で実行を開始し、止まる。
      const direct = mgr.scheduleExtract(
        extractParams(tmp.projectRoot, 'sess', turns(3)),
      );
      // The history regrows; the turn at 12 skips and parks slice(10).
      // 日本語: 履歴が再び伸び、12 のターンがスキップして slice(10) を退避する。
      expect((await turn(mgr, 12)).skippedReason).toBe('cadence');
      release();
      await direct;

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => (call[0].history as Content[]).length),
      ).toEqual([10, 3, 12]);
    });

    // Regression: the flush deadline cancels the run, not only the wait — an
    // expired budget aborts the fork instead of detaching it past the close,
    // and the abandoned outcome leaves the entry pending for a retry (R13-2).
    //
    // 日本語
    // 回帰テスト: flush の期限は待機だけでなく実行もキャンセルする — 予算切れはフォークを、終了処理の後まで
    // 切り離して走らせるのではなく中断し、放棄された結果は再試行のためにエントリを保留のまま残す（R13-2）。
    // 【補足】throwIfAborted() は、シグナルが既に中断済みなら即座に例外を投げる AbortSignal のメソッド。
    it('aborts the flush fork when the budget expires mid-run', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      let captured: { abortSignal?: AbortSignal } | undefined;
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce((params) => {
        captured = params;
        return new Promise((_, reject) => {
          params.abortSignal?.throwIfAborted();
          params.abortSignal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        });
      });
      await expect(mgr.flushPendingExtract('sess', 50)).resolves.toBe(false);
      expect(captured?.abortSignal?.aborted).toBe(true);

      // Abandoned, not consumed: the snapshot survives for a later boundary.
      // 日本語: 消費されたのではなく放棄された: スナップショットは後の境界のために残る。
      await vi.waitFor(() =>
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2),
      );
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls[2][0].history,
      ).toHaveLength(4);
    });

    // 【補足】部分的な圧縮で、退避スナップショット（13）がカーソルより上に取り残された場合、それを破棄することを検証。
    it('drops a snapshot a partial compaction left above the cursor', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 13)).skippedReason).toBe('cadence');

      // Compaction collapses the live history to 6: still above what the
      // session extracted, so this run is not a shrink by cursor, and the spent
      // budget makes the gate decline. The snapshot predates the shrink anyway.
      //
      // 日本語
      // 圧縮によって現在の履歴が 6 に畳まれる: これはまだセッションが抽出した長さより上なので、カーソルによる縮小判定には
      // ならず、予算を使い切っているのでゲートは辞退する（実行する）。いずれにせよスナップショットは縮小より前のものだ。
      await turn(mgr, 6);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);

      // Carrying it would keep the gate shut until the history regrew past 13,
      // and a close would replay it into a cursor no live history can match.
      // 日本語: それを持ち越すと、履歴が 13 を超えて伸びるまでゲートが閉じたままになり、終了時にはどの現在の履歴とも
      // 一致しないカーソルに向けてそれを再生してしまう。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
      expect((await turn(mgr, 8)).skippedReason).toBe('cadence');
    });

    // 【補足】圧縮が履歴を縮めた箇所で invalidatePendingExtract() が呼ばれた場合、待機中のスナップショットを破棄し、
    // flush で古い 13 エントリのスナップショットを再生しないことを検証。
    it('drops a parked snapshot invalidated where compaction shrinks the history', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 13)).skippedReason).toBe('cadence');

      // Compaction shrinks the live history and the turn ends cancelled, so
      // no scheduleExtract observes the shrink: ChatCompressionService calls
      // this where the shrink is decided. Without it the flush's
      // bypassCadence replay forks the stale 13-entry snapshot above the live
      // history and persists a cursor no live history can match.
      //
      // 日本語
      // 圧縮が現在の履歴を縮め、そのターンはキャンセルで終わるので、どの scheduleExtract も縮小を観測しない:
      // そのため ChatCompressionService が縮小を決めた箇所でこれ（invalidatePendingExtract）を呼ぶ。これが無いと、
      // flush の bypassCadence による再生が、現在の履歴より上にある古い 13 エントリのスナップショットをフォークし、
      // どの現在の履歴とも一致しないカーソルを保存してしまう。
      mgr.invalidatePendingExtract('sess');

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).not.toContain(13);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    });

    // Regression (#13004 R18-3): `ChatCompressionService.compress()` runs per
    // chat while the cadence entry is per session, and a subagent's derived
    // Config shares both this manager and the base Config's session id. Only
    // the Config that scheduled the snapshot may drop it.
    //
    // 日本語
    // 回帰テスト（#13004 R18-3）: `ChatCompressionService.compress()` はチャットごとに走る一方、ケイデンスのエントリは
    // セッションごとであり、サブエージェントの派生 Config はこのマネージャーとベース Config のセッション ID の両方を共有する。
    // スナップショットを破棄できるのは、それをスケジュールした Config だけである。
    it('refuses an invalidation from a Config that does not own the snapshot', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const sessionConfig = () =>
        makeMockConfig({
          getSessionId: vi.fn().mockReturnValue('sess'),
          getProjectRoot: vi.fn().mockReturnValue(tmp.projectRoot),
        } as Partial<Config>);
      const owner = sessionConfig();
      const parkOwed = async (mgr: MemoryManager) => {
        const schedule = (length: number) =>
          mgr.scheduleExtract({
            ...extractParams(tmp.projectRoot, 'sess', turns(length), owner),
            belowCompactionWarn: true,
          });
        await schedule(2);
        expect((await schedule(4)).skippedReason).toBe('cadence');
      };
      const replaysOfSnapshot = () =>
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.filter((call) => call[0].history.length === 4).length;

      // A foreign Config asking for the same session id is refused, so the
      // snapshot survives and the flush still replays the turns it owes.
      // 日本語: 同じセッション ID を名乗る別の Config からの要求は拒否されるので、スナップショットは残り、
      // flush は引き続き未抽出のターンを再生する。
      const foreign = new MemoryManager();
      await parkOwed(foreign);
      foreign.invalidatePendingExtract('sess', sessionConfig());
      await expect(foreign.flushPendingExtract('sess', 1_000)).resolves.toBe(
        true,
      );
      expect(replaysOfSnapshot()).toBe(1);

      // The owning Config still drops its own snapshot, so the flush has
      // nothing left to replay.
      // 日本語: 所有者の Config は自分のスナップショットを引き続き破棄できるので、flush で再生するものは何も残らない。
      const own = new MemoryManager();
      await parkOwed(own);
      own.invalidatePendingExtract('sess', owner);
      await expect(own.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(replaysOfSnapshot()).toBe(1);
    });

    // 【補足】待機中の flush のスナップショットを、縮小（圧縮）による実行が破棄した場合、その flush は拒否（false）し、
    // 長さ 6 のスナップショットを再生しないことを検証。
    it('refuses a parked flush whose snapshot a shrink dropped', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 4);
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      // Another session holds the project slot, so the flush parks behind it.
      // 日本語: 別セッションがプロジェクトのスロットを保持しているので、flush はその後ろで待機する。
      const other = turn(mgr, 2, 'other');
      const flushing = mgr.flushPendingExtract('sess', 30_000);

      // Compaction shrinks this session while that flush is still parked: the
      // run queues behind the same blocker, drops the snapshot and rewrites the
      // cursor downward before the parked flush gets the slot.
      //
      // 日本語
      // その flush がまだ待機中に、圧縮がこのセッションを縮める: その実行は同じブロッカーの後ろにキューされ、
      // 待機中の flush がスロットを得る前に、スナップショットを破棄しカーソルを下方向に書き換える。
      const shrunk = turn(mgr, 2);
      release();
      await other;
      await shrunk;
      await mgr.drain();
      await expect(flushing).resolves.toBe(false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      // The forward-only cursor test reads `2 >= 6` as false and replays the
      // abandoned snapshot while resolving `true` to a boundary that is gone.
      // 日本語: 前方向のみのカーソル判定は `2 >= 6` を false と読み、もう存在しない境界に `true` を返しながら、
      // 放棄されたスナップショットを再生してしまう。
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).not.toContain(6);
    });

    // 【補足】縮小後の再スキップで保留がより短いスナップショットに置き換えられた場合、待機中の flush は古い（長さ 6 の）
    // スナップショットを拒否し、新しい（長さ 4 の）スナップショットが後で抽出されることを検証。
    it('refuses a parked flush whose snapshot a reskip replaced with a shorter one', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');

      const otherRun = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce(
        () => otherRun.promise,
      );
      // Another session holds the project slot, so the flush parks behind it.
      // 日本語: 別セッションがプロジェクトのスロットを保持しているので、flush はその後ろで待機する。
      const other = turn(mgr, 2, 'other');
      const parked = mgr.flushPendingExtract('sess', 30_000);

      // Compaction shrinks the live history to 4 and the next turn skips
      // again, replacing `pending` with a snapshot shorter than the parked
      // run's. That snapshot predates both, so replaying it forks turns no
      // live history has and persists the cursor above them.
      //
      // 日本語
      // 圧縮が現在の履歴を 4 に縮め、次のターンが再びスキップして、`pending` を待機中の実行のものより短い
      // スナップショットに置き換える。待機中のスナップショットはその両方より古いので、それを再生すると、
      // どの現在の履歴にも無いターンをフォークし、その上にカーソルを保存してしまう。
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      otherRun.resolve(engagedNoop('other'));
      await other;
      await expect(parked).resolves.toBe(false);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).not.toContain(6);

      // The snapshot the live history parked is the one still owed a run.
      // 日本語: 現在の履歴が退避したスナップショットこそが、まだ実行を必要としているものだ。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi.mocked(runAutoMemoryExtract).mock.calls.at(-1)![0].history,
      ).toHaveLength(4);
    });

    // 【補足】実行中にセッションが移動して結果自体は捨てられても、その実行が退避スナップショットをカバーした事実は
    // 記録され、flush で同じターンを再生しないことを検証。
    it('records the coverage of a run whose outcome a relocation drops', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      // The session relocates while this run is in flight. The run persisted
      // the old project's cursor before it returned, so it already covered the
      // snapshot the cadence parked even though the root guard drops the
      // outcome: the entry has to be told, or a boundary replays turns this run
      // extracted and persists the cursor backwards behind its offset.
      //
      // 日本語
      // この実行の途中でセッションが移動する。実行は戻る前に旧プロジェクトのカーソルを保存したので、ルートガードが
      // 結果を捨てても、ケイデンスが退避したスナップショットはすでにカバーしている: エントリにそれを伝えなければ、
      // 境界がこの実行の抽出済みターンを再生し、そのオフセットより手前にカーソルを書き戻してしまう。
      const relocated = path.join(tmp.tempDir, 'relocated');
      const oldRootRun = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce(
        () => oldRootRun.promise,
      );
      const run = mgr.scheduleExtract({
        ...extractParams(tmp.projectRoot, 'sess', turns(6), {
          getSessionId: () => 'sess',
          getProjectRoot: () => relocated,
        } as unknown as Config),
      });
      oldRootRun.resolve(engagedNoop('sess', 6));
      await run;

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).toEqual([2, 6]);
    });

    // 【補足】破棄エポック（他セッションの discard でも増える）によって結果が捨てられた実行でも、カバーした事実は
    // 記録されることを検証。
    it('records the coverage of a run the discard epoch drops', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      // The epoch is manager-wide, so a discard that names other sessions
      // drops this run's outcome while its entry — parked snapshot included —
      // stays for this session's boundary.
      //
      // 日本語
      // エポックはマネージャー全体で共通なので、他のセッションを指定した破棄でもこの実行の結果は捨てられる。一方、
      // そのエントリ（退避スナップショットを含む）は、このセッションの境界のために残る。
      const activeRun = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce(
        () => activeRun.promise,
      );
      const run = turn(mgr, 6);
      await vi.waitFor(() =>
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2),
      );
      mgr.discardExtractCadence('other-a', 'other-b');
      activeRun.resolve(engagedNoop('sess', 6));
      await run;

      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).toEqual([2, 6]);
    });

    // 【補足】スキップしたターン（「好きなアクセントカラーは CERULEAN-72」）の後、無関係なメモリ書き込みで抽出が
    // 'memory_tool' スキップされても、スキップ済みターンは保持され、次の長いターンまたは終了時の flush で
    // skippedHistory として抽出されることを検証。
    it.each(['next long turn', 'close'] as const)(
      'retains earlier skipped turns after an unrelated memory write for %s',
      async (boundary) => {
        vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
        const mgr = new MemoryManager();
        await turn(mgr, 2);
        const owed = [
          userText('My preferred accent color is CERULEAN-72.'),
          content('model', { text: 'Understood.' }),
        ];
        const skipped = [...turns(2), ...owed];
        const skippedResult = await mgr.scheduleExtract({
          ...extractParams(tmp.projectRoot, 'sess', skipped),
          belowCompactionWarn: true,
        });
        expect(skippedResult.skippedReason).toBe('cadence');

        const wroteHistory = [
          ...skipped,
          userText('Remember that the build system is LANTERN.'),
          content(
            'model',
            fnCall('write_file', {
              file_path: path.join(
                tmp.projectRoot,
                '.qwen/memory/project/unrelated.md',
              ),
              content: 'The build system is LANTERN.',
            }),
          ),
        ];
        const wrote = await mgr.scheduleExtract({
          ...extractParams(tmp.projectRoot, 'sess', wroteHistory),
          belowCompactionWarn: true,
        });
        expect(wrote.skippedReason).toBe('memory_tool');
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);

        if (boundary === 'next long turn') {
          await mgr.scheduleExtract({
            ...extractParams(tmp.projectRoot, 'sess', [
              ...wroteHistory,
              ...turns(50),
            ]),
            belowCompactionWarn: true,
          });
        } else {
          await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(
            true,
          );
        }
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(runAutoMemoryExtract).mock.calls[1][0].skippedHistory,
        ).toEqual(owed);
        await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(
          true,
        );
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
      },
    );

    // 【補足】それ以前にスキップしたターンが無ければ、フォアグラウンドのメモリ書き込みの後に flush しても
    // 余計な抽出は走らないことを検証。
    it('does not flush after a foreground memory write without earlier skipped turns', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      const wrote = await mgr.scheduleExtract({
        ...extractParams(tmp.projectRoot, 'sess', [
          ...turns(2),
          userText('Remember that the build system is LANTERN.'),
          content(
            'model',
            fnCall('write_file', {
              file_path: path.join(
                tmp.projectRoot,
                '.qwen/memory/project/unrelated.md',
              ),
              content: 'The build system is LANTERN.',
            }),
          ),
        ]),
        belowCompactionWarn: true,
      });
      expect(wrote.skippedReason).toBe('memory_tool');
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    });

    // 【補足】末尾実行がスキップを持ち越した場合、そのスキップが消費した予算は払い戻されないことを検証
    // （残り 1 回スキップしたら、次は実際に実行する）。
    it('keeps a carried skip pending without refunding its budget', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      const mgr = new MemoryManager();
      const releases: Array<() => void> = [];
      const slowRun = (params: Parameters<typeof runAutoMemoryExtract>[0]) =>
        new Promise<ReturnType<typeof engagedNoop>>((resolve) => {
          releases.push(() =>
            resolve(engagedNoop(params.sessionId, params.history.length)),
          );
        });
      vi.mocked(runAutoMemoryExtract)
        .mockImplementationOnce(slowRun)
        .mockImplementationOnce(slowRun);

      const first = turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('queued');
      releases[0]();
      await first;
      expect((await turn(mgr, 6)).skippedReason).toBe('cadence');
      releases[1]();
      await mgr.drain();

      // The trailing run (history 4) carried the history-6 skip forward, so the
      // budget that skip spent stays spent: one skip left, then a real run.
      // 日本語: 末尾実行（履歴 4）が履歴 6 のスキップを持ち越したので、そのスキップが消費した予算は消費されたまま:
      // スキップはあと 1 回、その後は実際の実行になる。
      expect((await turn(mgr, 8)).skippedReason).toBe('cadence');
      expect((await turn(mgr, 10)).skippedReason).toBeUndefined();
    });

    // 【補足】flush は、同じプロジェクトで実行中の別セッションの抽出が終わるのを待ってから実行されることを検証
    // （同一プロジェクトのメモリへの抽出は直列化される）。
    it("flush waits for another session's run on the same project", async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      await turn(mgr, 4);

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const other = turn(mgr, 2, 'other');
      const flushed = mgr.flushPendingExtract('sess', 1_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);

      release();
      await other;
      await expect(flushed).resolves.toBe(true);
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(3);
      expect(vi.mocked(runAutoMemoryExtract).mock.calls[2][0].sessionId).toBe(
        'sess',
      );
    });

    // 【補足】待機中に flush の予算が切れた場合、スナップショットをフォークせずに放棄し、記録は残して
    // 次の境界で抽出することを検証。Date.now をモックして時間経過を再現している。
    it('abandons a parked flush once its budget expires instead of forking', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
      const mgr = new MemoryManager();
      await turn(mgr, 2);
      expect((await turn(mgr, 4)).skippedReason).toBe('cadence');

      const release = holdNextExtract((params) =>
        engagedNoop(params.sessionId, params.history.length),
      );
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const other = turn(mgr, 2, 'other');
      await expect(mgr.flushPendingExtract('sess', 1)).resolves.toBe(false);

      clock.mockReturnValue(1_002);
      release();
      await other;
      await mgr.drain();
      clock.mockRestore();

      // The flush budget expired while the run was parked, so it must not
      // fork the snapshot it was started for.
      // 日本語: 実行が待機している間に flush の予算が切れたので、開始のきっかけとなったスナップショットをフォークしてはならない。
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).not.toContain(4);

      // The skipped turn is still recorded, and the next boundary extracts it.
      // 日本語: スキップしたターンは引き続き記録されており、次の境界がそれを抽出する。
      await expect(mgr.flushPendingExtract('sess', 1_000)).resolves.toBe(true);
      expect(
        vi
          .mocked(runAutoMemoryExtract)
          .mock.calls.map((call) => call[0].history.length),
      ).toContain(4);
    });
  });

  // 【補足】scheduleSkillReview()（ツール呼び出しの多いセッションから再利用可能な「スキル」を自動生成する
  // レビューエージェントの起動）のスケジューリング条件を検証する。スキルレビューは同期的に結果
  // （scheduled / skipped）を返す点が他の schedule 系と異なる。
  describe('scheduleSkillReview()', () => {
    beforeEach(() => {
      vi.resetAllMocks();
      vi.mocked(runSkillReviewByAgent).mockResolvedValue({
        touchedSkillFiles: ['/project/.qwen/skills/test/SKILL.md'],
      });
    });

    // 【補足】ツール呼び出し回数がしきい値未満なら 'below_threshold' でスキップすることを検証。
    it('skips below threshold', () => {
      const mgr = new MemoryManager();
      const result = mgr.scheduleSkillReview(
        reviewParams('/project', { history: [], toolCallCount: 1 }),
      );

      expect(result).toEqual({
        status: 'skipped',
        skippedReason: 'below_threshold',
      });
      expect(runSkillReviewByAgent).not.toHaveBeenCalled();
    });

    // 【補足】セッション内でユーザーがスキルを変更済みなら 'skills_modified_in_session' でスキップすることを検証
    // （ユーザーの手作業と自動生成が衝突しないように【推測】）。
    it('skips when skills were modified in session', () => {
      const mgr = new MemoryManager();
      const result = mgr.scheduleSkillReview(
        reviewParams('/project', { toolCallCount: 20, skillsModified: true }),
      );

      expect(result).toEqual({
        status: 'skipped',
        skippedReason: 'skills_modified_in_session',
      });
      expect(runSkillReviewByAgent).not.toHaveBeenCalled();
    });

    // 【補足】同じプロジェクトでレビューが実行中なら 2 回目は 'already_running' でスキップされ、既存タスク ID が返ること、
    // 完了後は新たにスケジュールできることを検証。
    it('skips second call while first is still in-flight (already_running)', async () => {
      const review = deferred<{ touchedSkillFiles: string[] }>();
      vi.mocked(runSkillReviewByAgent).mockReturnValueOnce(review.promise);

      const mgr = new MemoryManager();
      const baseParams = reviewParams('/project');

      const first = mgr.scheduleSkillReview(baseParams);
      expect(first.status).toBe('scheduled');

      // Second call while first is still running
      // 日本語: 1 回目がまだ実行中の間の 2 回目の呼び出し
      const second = mgr.scheduleSkillReview({
        ...baseParams,
        sessionId: 'sess-2',
      });
      expect(second.status).toBe('skipped');
      expect(second.skippedReason).toBe('already_running');
      // Returns the existing task id so callers can observe it
      // 日本語: 呼び出し元が監視できるよう、既存のタスク ID を返す
      expect(second.taskId).toBe(first.taskId);

      // After first completes, a new call is allowed
      // 日本語: 1 回目の完了後は、新しい呼び出しが許可される
      review.resolve({ touchedSkillFiles: [] });
      await first.promise;

      vi.mocked(runSkillReviewByAgent).mockResolvedValueOnce({
        touchedSkillFiles: [],
      });
      const third = mgr.scheduleSkillReview(baseParams);
      expect(third.status).toBe('scheduled');
      expect(third.taskId).not.toBe(first.taskId);
    });

    // 【補足】しきい値ちょうどでスケジュールされ、maxTurns / timeoutMs がエージェントにそのまま渡され、
    // タスクが completed になることを検証。
    it('schedules skill review at threshold', async () => {
      const mgr = new MemoryManager();
      const result = mgr.scheduleSkillReview(
        reviewParams('/project', {
          toolCallCount: 2,
          maxTurns: 3,
          timeoutMs: 30_000,
        }),
      );

      expect(result.status).toBe('scheduled');
      await result.promise;
      expect(runSkillReviewByAgent).toHaveBeenCalledWith({
        config: expect.any(Object),
        projectRoot: '/project',
        history: [{ role: 'user', parts: [{ text: 'hi' }] }],
        maxTurns: 3,
        timeoutMs: 30_000,
      });
      expect(mgr.listTasksByType('skill-review', '/project')[0]?.status).toBe(
        'completed',
      );
    });
  });

  // 【補足】confirmBeforePersist（スキル保存前にユーザー確認を求める）オプションの検証。有効時は、エージェントが
  // 作成したスキルを .qwen/skills/ から一時置き場（pending-skills）へ移し（ステージング）、承認待ちにする。
  describe('scheduleSkillReview() confirmBeforePersist', () => {
    const tmp = useTempProject('mgr-skill-confirm-');
    beforeEach(() => {
      agentCreatesSkills(FOO_SKILL, [tmp.skillFilePath]);
    });

    // 【補足】confirmBeforePersist が true なら、スキルがステージングされ pendingSkills に 1 件記録され、
    // 元の .qwen/skills/ からは消えることを検証。
    it('stages the skill and records pendingSkills when confirmBeforePersist is true', async () => {
      const record = await reviewToRecord(
        new MemoryManager(),
        reviewParams(tmp.projectRoot, { confirmBeforePersist: true }),
      );

      expect(record.status).toBe('completed');
      const pendingSkills = record.metadata?.['pendingSkills'] as
        | unknown[]
        | undefined;
      expect(pendingSkills).toBeDefined();
      expect(pendingSkills).toHaveLength(1);

      // The skill must no longer be under .qwen/skills/
      // 日本語: スキルはもう .qwen/skills/ の下にあってはならない
      await expect(fs.access(tmp.skillFilePath)).rejects.toThrow();
    });

    // 【補足】同名スキルがアーカイブ（archived-skills）にだけ存在する場合も、新規スキルとしてステージングされ、
    // アーカイブ側は残ることを検証。
    it('stages a new skill whose name exists only in the archive', async () => {
      const archivedManifest = path.join(
        tmp.projectRoot,
        '.qwen/archived-skills/auto-skill-foo/SKILL.md',
      );
      await fs.mkdir(path.dirname(archivedManifest), { recursive: true });
      await fs.writeFile(archivedManifest, 'archived');
      const mgr = new MemoryManager();
      const record = await mgr.scheduleSkillReview(
        reviewParams(tmp.projectRoot, { confirmBeforePersist: true }),
      ).promise!;

      const pendingSkills = record.metadata?.['pendingSkills'] as Array<{
        stagedManifestPath: string;
      }>;
      expect(pendingSkills).toHaveLength(1);
      await expect(fs.access(tmp.skillFilePath)).rejects.toThrow();
      await expect(
        fs.access(pendingSkills[0]!.stagedManifestPath),
      ).resolves.toBeUndefined();
      await expect(fs.access(archivedManifest)).resolves.toBeUndefined();
    });

    // 【補足】confirmBeforePersist が false なら、スキルはその場に残り pendingSkills は設定されないことを検証。
    it('leaves the skill in place and sets no pendingSkills when confirmBeforePersist is false', async () => {
      const record = await reviewToRecord(
        new MemoryManager(),
        reviewParams(tmp.projectRoot, { confirmBeforePersist: false }),
      );

      expect(record.status).toBe('completed');
      expect(record.metadata?.['pendingSkills']).toBeUndefined();

      // The skill must still be under .qwen/skills/
      // 日本語: スキルは引き続き .qwen/skills/ の下になければならない
      await expect(fs.access(tmp.skillFilePath)).resolves.toBeUndefined();
    });

    // 【補足】既存スキルの編集（ステージング対象外）で保留が 0 件のとき、進捗テキストにはエージェントの
    // systemMessage が使われることを検証。
    it('falls back to systemMessage as progress text when staging yields zero pending', async () => {
      // The skill exists BEFORE the review, so the agent edits it in place and
      // staging skips it (only new skills are staged) — zero pending, but the
      // edit is still a durable change, so the agent's systemMessage should win
      // over the "without durable changes" default.
      //
      // 日本語
      // スキルはレビュー「前」から存在するので、エージェントはそれをその場で編集し、ステージングはそれを飛ばす
      // （新規スキルだけがステージングされる）— 保留は 0 件だが、編集は永続的な変更なので、
      // 「永続的な変更なし」という既定文言よりもエージェントの systemMessage を優先すべきである。
      const skillFilePath = tmp.skillFilePath;
      await fs.mkdir(path.dirname(skillFilePath), { recursive: true });
      await fs.writeFile(skillFilePath, '---\ndescription: Foo\n---\n# Foo\n');
      vi.mocked(runSkillReviewByAgent).mockImplementation(async () => {
        await fs.writeFile(
          skillFilePath,
          '---\ndescription: Foo v2\n---\n# Foo v2\n',
        );
        return {
          touchedSkillFiles: [skillFilePath],
          systemMessage: 'Skill review updated 1 file(s).',
        };
      });
      const mgr = new MemoryManager();
      const record = await mgr.scheduleSkillReview(
        reviewParams(tmp.projectRoot, { confirmBeforePersist: true }),
      ).promise!;
      expect(record.metadata?.['pendingSkills']).toBeUndefined();
      expect(record.progressText).toBe('Skill review updated 1 file(s).');
    });
  });

  // 【補足】listTasksByType()（種類ごとのタスクレコード一覧。状態表示用）の検証。
  describe('listTasksByType()', () => {
    // 【補足】タスクが無ければ空配列を返すことを確認。
    it('returns empty array when no tasks of that type exist', () => {
      const mgr = new MemoryManager();
      expect(mgr.listTasksByType('extract')).toEqual([]);
      expect(mgr.listTasksByType('dream')).toEqual([]);
      expect(mgr.listTasksByType('skill-review')).toEqual([]);
    });

    // 【補足】projectRoot を指定するとそのプロジェクトのタスクだけに絞り込まれ、省略すると全件返ることを検証。
    it('filters by projectRoot when provided', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue(extractResult('sess'));

      const mgr = new MemoryManager();

      // Two extractions for different project roots
      // 日本語: 異なるプロジェクトルートに対する 2 つの抽出
      await Promise.all([
        mgr.scheduleExtract(extractParams('/project-a', 'sess')),
        mgr.scheduleExtract(extractParams('/project-b', 'sess')),
      ]);
      await mgr.drain();

      expect(mgr.listTasksByType('extract', '/project-a')).toHaveLength(1);
      expect(mgr.listTasksByType('extract', '/project-b')).toHaveLength(1);
      expect(mgr.listTasksByType('extract')).toHaveLength(2);
    });
  });

  // 【補足】subscribe()（タスク状態変化の通知購読）の taskType フィルターの検証。
  describe('subscribe() taskType filter', () => {
    // The filter lets high-frequency consumers (the bg-tasks UI hook, which
    // renders only dream entries) skip the per-extract notify. Pin the routing
    // both ways: filtered subscribers must NOT fire on unrelated transitions,
    // and unfiltered ones must keep firing on everything.
    //
    // 日本語
    // このフィルターにより、高頻度の購読者（dream のエントリだけを描画するバックグラウンドタスク UI フック）は
    // 抽出ごとの通知を受けずに済む。ルーティングを両方向で固定する: フィルター付きの購読者は無関係な状態遷移で
    // 発火してはならず、フィルター無しの購読者はすべてで発火し続けなければならない。
    it('routes notifies to type-filtered subscribers only when taskType matches', async () => {
      vi.mocked(runAutoMemoryExtract).mockResolvedValue(extractResult('sess'));
      const mgr = new MemoryManager();
      const dreamFilteredFires = vi.fn();
      const extractFilteredFires = vi.fn();
      const unfilteredFires = vi.fn();
      mgr.subscribe(dreamFilteredFires, { taskType: 'dream' });
      mgr.subscribe(extractFilteredFires, { taskType: 'extract' });
      mgr.subscribe(unfilteredFires);

      await mgr.scheduleExtract(extractParams('/p', 'sess'));
      await mgr.drain();

      // Extract scheduling fires storeWith (1) + completion update (1) = 2 notifies.
      // Dream-filtered subscriber must NOT see them.
      // 日本語: 抽出のスケジュールは storeWith（1）+ 完了時の update（1）= 2 回の通知を発火する。
      // dream でフィルターした購読者はそれを見てはならない。
      expect(dreamFilteredFires).not.toHaveBeenCalled();
      // Both extract-filtered and unfiltered subscribers must see them.
      // 日本語: extract でフィルターした購読者とフィルター無しの購読者は、両方ともそれを見なければならない。
      expect(extractFilteredFires.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(unfilteredFires.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    // 【補足】subscribe() が返す購読解除関数を呼んだ後は、通知が発火してもリスナーが呼ばれないことを検証。
    it('returns an unsubscribe function that drops the filtered listener even when later notifies fire', async () => {
      // Fires a notify after unsubscribing: an earlier version only asserted
      // "not called yet" without firing one, so a still-attached listener
      // would have passed.
      //
      // 日本語
      // 購読解除の後で通知を発火させる: 以前のバージョンは通知を発火させずに「まだ呼ばれていない」ことだけを
      // アサートしていたので、リスナーが付いたままでもテストが通ってしまっていた。
      vi.mocked(runAutoMemoryExtract).mockResolvedValue(extractResult('sess'));
      const mgr = new MemoryManager();
      const fires = vi.fn();
      const unsubscribe = mgr.subscribe(fires, { taskType: 'extract' });

      // First extract should fire the listener (storeWith + completion update).
      // 日本語: 最初の抽出はリスナーを発火させるはず（storeWith + 完了時の update）。
      await mgr.scheduleExtract(extractParams('/p', 'sess'));
      await mgr.drain();
      const firesBeforeUnsubscribe = fires.mock.calls.length;
      expect(firesBeforeUnsubscribe).toBeGreaterThanOrEqual(1);

      // After unsubscribe, a second extract must not increment the count.
      // 日本語: 購読解除の後は、2 回目の抽出で回数が増えてはならない。
      unsubscribe();
      await mgr.scheduleExtract(extractParams('/p', 'sess-2', 'hi again'));
      await mgr.drain();
      expect(fires.mock.calls.length).toBe(firesBeforeUnsubscribe);
    });
  });

  // 【補足】スキルレビューの通知購読と、保留スキルの承認（accept）/ 却下（reject）API を検証する。
  // UI で「保存する / しない」を選んだときに呼ばれる処理。
  describe('skill-review subscriptions and pending APIs', () => {
    const tmp = useTempProject('mgr-skill-pending-');

    /** Produce a completed skill-review task with one pending skill. （保留スキルを 1 件持つ、完了済みのスキルレビュータスクを作る） */
    async function scheduleAndAwait(mgr: MemoryManager) {
      agentCreatesSkills(FOO_SKILL, [tmp.skillFilePath]);
      const params = { confirmBeforePersist: true };
      return reviewToRecord(mgr, reviewParams(tmp.projectRoot, params));
    }

    // 【補足】skill-review の通知が skill-review でフィルターした購読者に届き、dream の購読者には届かないことを検証。
    it('skill-review notify wakes type-filtered skill-review subscribers', async () => {
      const mgr = new MemoryManager();
      const fn = vi.fn();
      const dreamFn = vi.fn();
      const unsub = mgr.subscribe(fn, { taskType: 'skill-review' });
      const unsubDream = mgr.subscribe(dreamFn, { taskType: 'dream' });

      await scheduleAndAwait(mgr);

      // At minimum storeWith (running) + update (completed) = 2 notifies
      // 日本語: 少なくとも storeWith（running）+ update（completed）= 2 回の通知
      expect(fn.mock.calls.length).toBeGreaterThanOrEqual(1);
      // skill-review notifies must NOT wake dream-filtered subscribers
      // 日本語: skill-review の通知は、dream でフィルターした購読者を起こしてはならない
      expect(dreamFn).not.toHaveBeenCalled();
      unsub();
      unsubDream();
    });

    // 【補足】承認するとスキルが最終的な .qwen/skills/ に配置され、タスクレコードの pendingSkills から除かれることを検証。
    it('acceptPendingSkillFromTask promotes the skill and removes it from pendingSkills', async () => {
      const mgr = new MemoryManager();
      const taskId = (await scheduleAndAwait(mgr)).id;
      await mgr.acceptPendingSkillFromTask(taskId, 'auto-skill-foo');

      // The skill must now exist at its final path under .qwen/skills/
      // 日本語: スキルは .qwen/skills/ 配下の最終パスに存在しなければならない
      await expect(fs.access(tmp.skillFilePath)).resolves.toBeUndefined();

      // The task record must reflect 0 remaining pending skills
      // 日本語: タスクレコードには、残りの保留スキルが 0 件と反映されていなければならない
      const updated = mgr.getTask(taskId);
      const remaining = updated?.metadata?.['pendingSkills'] as unknown[];
      expect(remaining).toHaveLength(0);
    });

    // 【補足】却下するとステージングされたスキルが削除され、最終パスにも置かれず、pendingSkills から除かれることを検証。
    it('rejectPendingSkillFromTask deletes the staged skill and removes it from pendingSkills', async () => {
      const mgr = new MemoryManager();
      const taskId = (await scheduleAndAwait(mgr)).id;
      await mgr.rejectPendingSkillFromTask(taskId, 'auto-skill-foo');

      // The skill must NOT exist under .qwen/skills/
      // 日本語: スキルは .qwen/skills/ の下に存在してはならない
      await expect(fs.access(tmp.skillFilePath)).rejects.toThrow();

      // The staged dir must also be gone
      // 日本語: ステージング用のディレクトリも消えていなければならない
      const stagedPath = path.join(
        tmp.projectRoot,
        '.qwen/pending-skills/auto-skill-foo',
      );
      await expect(fs.access(stagedPath)).rejects.toThrow();

      // The task record must reflect 0 remaining pending skills
      // 日本語: タスクレコードには、残りの保留スキルが 0 件と反映されていなければならない
      const updated = mgr.getTask(taskId);
      const remaining = updated?.metadata?.['pendingSkills'] as unknown[];
      expect(remaining).toHaveLength(0);
    });

    // 【補足】「すべて保存（Keep all）」で複数の承認が並行実行されても、最後の 1 件だけでなく全件が
    // pendingSkills から除かれることを検証（読み取り→await→書き込みの間の競合状態 race condition の回帰テスト）。
    it('concurrent accept (Keep all) removes every entry, not just the last', async () => {
      const mgr = new MemoryManager();
      const names = ['auto-skill-a', 'auto-skill-b', 'auto-skill-c'];
      const files = names.map((n) =>
        path.join(tmp.projectRoot, '.qwen', 'skills', n, 'SKILL.md'),
      );
      agentCreatesSkills('---\ndescription: x\n---\n# x\n', files);
      const record = await mgr.scheduleSkillReview(
        reviewParams(tmp.projectRoot, { confirmBeforePersist: true }),
      ).promise!;
      const taskId = record.id;
      const pending = record.metadata?.['pendingSkills'] as Array<{
        name: string;
      }>;
      expect(pending).toHaveLength(3);

      // "Keep all" fires onAccept for each skill concurrently. The race bug
      // (reading pendingSkills before the await) left all-but-one behind.
      // 日本語: 「すべて保存」は各スキルの onAccept を並行に発火する。この競合バグ（await の前に pendingSkills を
      // 読んでいた）では、最後の 1 件以外がすべて取り残されていた。
      await Promise.all(
        pending.map((p) => mgr.acceptPendingSkillFromTask(taskId, p.name)),
      );

      const remaining = mgr.getTask(taskId)?.metadata?.['pendingSkills'] as
        | unknown[]
        | undefined;
      expect(remaining).toHaveLength(0);
    });
  });

  // 【補足】scheduleDream()（プロジェクトメモリの整理統合 dream）および手動 dream（runManualDream、/dream コマンド）の
  // 起動条件とロック（同時実行防止の consolidation lock ファイル）の扱いを検証する。
  // 起動条件: dream 有効、同一セッションで未実施、前回からの経過時間（min_hours）、セッション数（min_sessions）。
  describe('scheduleDream()', () => {
    const tmp = useTempProject('mgr-dream-', {
      scaffoldAt: '2026-04-01T00:00:00.000Z',
    });
    beforeEach(() => {
      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue(emptyDream());
    });
    const APR1_10 = '2026-04-01T10:00:00.000Z';
    const dreamParams = (
      sessionId: string,
      now: string,
      minHoursBetweenDreams: number,
      minSessionsBetweenDreams: number,
      config = makeMockConfig(),
    ) => ({
      projectRoot: tmp.projectRoot,
      sessionId,
      config,
      now: new Date(now),
      minHoursBetweenDreams,
      minSessionsBetweenDreams,
    });

    // 【補足】手動 dream が trigger: 'manual' で管理パスを通って実行され、終了後にロックファイルが解放（削除）されることを検証。
    it('runs a manual dream through the managed path and releases the lock', async () => {
      const mgr = new MemoryManager();
      const config = makeMockConfig();
      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
        touchedTopics: ['project'],
        createdEntries: 1,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: 'Managed auto-memory dream (agent): consolidated',
      });

      const result = await mgr.runManualDream(
        tmp.projectRoot,
        config,
        'sess-1',
      );

      expect(result.systemMessage).toContain('consolidated');
      expect(runManagedAutoMemoryDream).toHaveBeenCalledWith(
        tmp.projectRoot,
        expect.any(Date),
        config,
        undefined,
        {
          trigger: 'manual',
          recordMetadata: true,
          sessionId: 'sess-1',
          migrationStalled: false,
        },
      );
      // The consolidation lock is released after the run.
      // 日本語: 統合ロックは実行後に解放される。
      await expect(
        fs.stat(getAutoMemoryConsolidationLockPath(tmp.projectRoot)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    // 【補足】別の dream がロックを保持している（生きている PID が書かれている）間は、手動 dream が
    // 'already running' でスキップされることを検証。
    it('skips a manual dream while another dream holds the lock', async () => {
      const mgr = new MemoryManager();
      const config = makeMockConfig();
      await fs.writeFile(
        getAutoMemoryConsolidationLockPath(tmp.projectRoot),
        String(process.pid),
      );

      const result = await mgr.runManualDream(
        tmp.projectRoot,
        config,
        'sess-1',
      );

      expect(result.systemMessage).toContain('already running');
      expect(runManagedAutoMemoryDream).not.toHaveBeenCalled();
    });

    // 【補足】クラッシュしたプロセスが残した古いロック（2 時間前の mtime）を、手動 dream の前に掃除することを検証。
    it('sweeps a stale lock orphaned by a crashed process before a manual dream', async () => {
      // acquireDreamLock creates with 'wx', so it fails on ANY existing
      // lock — including one a crashed CLI left behind. The scheduled path
      // sweeps by holder liveness; the manual path must do the same or the
      // orphan blocks /dream for the whole session.
      //
      // 日本語
      // acquireDreamLock は 'wx'（排他作成）で作るので、既存のロックがあれば何であれ失敗する — クラッシュした CLI が
      // 残したものも含めて。スケジュール経由のパスは保持者の生存確認で掃除する。手動パスも同じことをしなければ、
      // その孤児ロックがセッション中ずっと /dream をブロックしてしまう。
      const mgr = new MemoryManager();
      const config = makeMockConfig();
      const lockPath = getAutoMemoryConsolidationLockPath(tmp.projectRoot);
      await fs.writeFile(lockPath, String(process.pid));
      const stale = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await fs.utimes(lockPath, stale, stale);

      const result = await mgr.runManualDream(
        tmp.projectRoot,
        config,
        'sess-1',
      );

      expect(runManagedAutoMemoryDream).toHaveBeenCalled();
      expect(result.systemMessage ?? '').not.toContain('already running');
      // The swept-then-released lock is gone after the run.
      // 日本語: 掃除して取得し直し、解放したロックは実行後に消えている。
      await expect(fs.stat(lockPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    // 【補足】ロックの解放に失敗しても dream の結果はそのまま返り、次の scheduleDream が残ったロックを強制的に
    // 片付けて実行できることを検証。
    it('returns the dream result when the lock release fails, and lets the next scheduleDream recover', async () => {
      // A failed release (Windows EPERM/EBUSY, ENOENT race) used to replace
      // the successful result with the release error AND leave the lock on
      // disk owned by our own live PID — dreamLockExists() then reports
      // 'locked' until the staleness window expires. The release is guarded
      // and flagged instead, so the next scheduleDream force-cleans it.
      //
      // 日本語
      // 解放の失敗（Windows の EPERM/EBUSY、ENOENT の競合）は以前、成功した結果を解放エラーで置き換え、さらに
      // 自分自身の生きている PID が持ち主のロックをディスクに残していた — その後 dreamLockExists() は、古さの判定期間が
      // 過ぎるまで 'locked' を報告し続ける。現在は解放をガードしてフラグを立てるので、次の scheduleDream がそれを強制的に片付ける。
      const lockPath = getAutoMemoryConsolidationLockPath(tmp.projectRoot);
      const mgr = new MemoryManager(async () => ['sess-9']);
      const config = makeMockConfig();
      vi.mocked(runManagedAutoMemoryDream).mockImplementation(async () => {
        // Replace the acquired lock file with a directory: fs.rm without
        // recursive then fails with ERR_FS_EISDIR on every platform.
        // 日本語: 取得したロックファイルをディレクトリに置き換える: すると recursive 無しの fs.rm は、
        // どのプラットフォームでも ERR_FS_EISDIR で失敗する。
        await fs.rm(lockPath, { force: true });
        await fs.mkdir(lockPath);
        return {
          touchedTopics: ['project'],
          createdEntries: 1,
          updatedEntries: 0,
          deletedEntries: 0,
          dedupedEntries: 0,
          splitEntries: 0,
          keywordBackfilled: 0,
          systemMessage: 'Managed auto-memory dream (agent): consolidated',
        };
      });

      const result = await mgr.runManualDream(
        tmp.projectRoot,
        config,
        'sess-1',
      );
      expect(result.systemMessage).toContain('consolidated');
      // The release failed: the lock path is still occupied.
      // 日本語: 解放に失敗した: ロックのパスはまだ占有されている。
      await expect(fs.stat(lockPath)).resolves.toBeDefined();

      // Restore the leaked-lock shape (fresh mtime, our own live PID): the
      // staleness sweep cannot clear it, only the release-failed flag can.
      // 日本語: リークしたロックの形（新しい mtime、自分自身の生きている PID）に戻す: 古さによる掃除では消せず、
      // 「解放失敗」フラグだけが消せる。
      await fs.rmdir(lockPath);
      await fs.writeFile(lockPath, String(process.pid));

      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
        touchedTopics: [],
        createdEntries: 0,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: undefined,
      });
      const scheduled = await mgr.scheduleDream({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-2',
        config,
        now: new Date('2026-04-02T10:00:00.000Z'),
        minHoursBetweenDreams: 0,
        minSessionsBetweenDreams: 1,
      });

      expect(scheduled).not.toMatchObject({
        status: 'skipped',
        skippedReason: 'locked',
      });
      if (scheduled.status === 'scheduled') {
        await scheduled.promise;
      }
    });

    // 【補足】解放に失敗した直後でも、次の手動 dream（runManualDream）自身がリークしたロックを強制的に片付け、
    // 'already running' と誤報告しないことを検証。
    it('recovers the leaked lock on the next manual dream when the release failed', async () => {
      // The release-failure flag is what makes a leaked lock (our own live
      // PID, fresh mtime) clearable at all, but right after a manual run the
      // scheduled path that consults it is unreachable: the same_session /
      // min_hours gates return first. runManualDream must force-clean the
      // leaked lock itself or every later /dream falsely reports 'already
      // running' until the staleness window expires.
      //
      // 日本語
      // 「解放失敗」フラグこそが、リークしたロック（自分自身の生きている PID、新しい mtime）を消せる唯一の手段だが、
      // 手動実行の直後には、それを参照するスケジュール経由のパスに到達できない: same_session / min_hours のゲートが先に
      // return するからだ。runManualDream 自身がリークしたロックを強制的に片付けなければ、以後の /dream はすべて、
      // 古さの判定期間が過ぎるまで誤って 'already running' と報告してしまう。
      const lockPath = getAutoMemoryConsolidationLockPath(tmp.projectRoot);
      const mgr = new MemoryManager(async () => ['sess-9']);
      const config = makeMockConfig();
      vi.mocked(runManagedAutoMemoryDream).mockImplementation(async () => {
        // Make the release fail: swap the lock file for a directory so the
        // rm without `recursive` fails on every platform.
        // 日本語: 解放を失敗させる: ロックファイルをディレクトリに差し替え、`recursive` 無しの rm が
        // どのプラットフォームでも失敗するようにする。
        await fs.rm(lockPath, { force: true });
        await fs.mkdir(lockPath);
        return {
          touchedTopics: ['project'],
          createdEntries: 1,
          updatedEntries: 0,
          deletedEntries: 0,
          dedupedEntries: 0,
          splitEntries: 0,
          keywordBackfilled: 0,
          systemMessage: 'Managed auto-memory dream (agent): consolidated',
        };
      });

      const first = await mgr.runManualDream(tmp.projectRoot, config, 'sess-1');
      expect(first.systemMessage).toContain('consolidated');
      await expect(fs.stat(lockPath)).resolves.toBeDefined();

      // Restore the leaked-lock shape: fresh mtime, our own live PID, so
      // neither staleness nor liveness can clear it.
      // 日本語: リークしたロックの形に戻す: 新しい mtime と自分自身の生きている PID なので、古さでも生存確認でも消せない。
      await fs.rmdir(lockPath);
      await fs.writeFile(lockPath, String(process.pid));

      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
        touchedTopics: ['project'],
        createdEntries: 0,
        updatedEntries: 0,
        deletedEntries: 0,
        dedupedEntries: 0,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: 'Managed auto-memory dream (agent): consolidated',
      });

      const second = await mgr.runManualDream(
        tmp.projectRoot,
        config,
        'sess-1',
      );

      expect(runManagedAutoMemoryDream).toHaveBeenCalledTimes(2);
      expect(second.systemMessage ?? '').not.toContain('already running');
      await expect(fs.stat(lockPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    // 【補足】Config で dream が無効なら 'disabled' でスキップすることを検証。
    it('skips when dream is disabled in config', async () => {
      const mgr = new MemoryManager(fiveSessions);
      const config = makeMockConfig({
        getManagedAutoDreamEnabled: vi.fn().mockReturnValue(false),
      });

      const result = await mgr.scheduleDream(
        dreamParams('sess-5', APR1_10, 0, 1, config),
      );

      expect(result).toEqual({ status: 'skipped', skippedReason: 'disabled' });
    });

    // 【補足】config を省略した場合も 'disabled' としてスキップし、タスクレコードを残さないことを検証。
    it('skips when params.config is omitted entirely', async () => {
      // Without config, runManagedAutoMemoryDream throws, surfacing a noisy
      // failed entry in the bg-tasks dialog. The early skip routes the
      // omitted-config case to the same disabled-skip path so callers can't
      // produce visible failures by leaving config out (the type allows it
      // for test ergonomics).
      //
      // 日本語
      // config が無いと runManagedAutoMemoryDream は例外を投げ、バックグラウンドタスクのダイアログに目障りな失敗エントリが
      // 表示される。早期スキップにより、config 省略のケースを同じ 'disabled' スキップの経路に流すので、呼び出し元が
      // config を書き忘れても目に見える失敗は起きない（型としてはテストの書きやすさのために省略を許している）。
      const mgr = new MemoryManager();
      const result = await mgr.scheduleDream({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-no-config',
        // config intentionally omitted
        // 日本語: config は意図的に省略
        now: new Date('2026-04-02T10:00:00.000Z'),
      });
      expect(result).toEqual({ status: 'skipped', skippedReason: 'disabled' });
      // Crucially — no record was stored for this skip.
      // 日本語: 肝心な点 — このスキップについてはレコードが保存されていない。
      expect(mgr.listTasksByType('dream', tmp.projectRoot)).toEqual([]);
    });

    // 【補足】同じセッション内で 2 回目の dream を要求すると 'same_session' でスキップされることを検証。
    it('skips when called again in the same session', async () => {
      const scanner = vi
        .fn()
        .mockResolvedValue(['sess-0', 'sess-1', 'sess-2', 'sess-3', 'sess-4']);
      const mgr = new MemoryManager(scanner);

      const config = makeMockConfig();
      const first = await mgr.scheduleDream(
        dreamParams('sess-x', APR1_10, 0, 1, config),
      );
      expect(first.status).toBe('scheduled');
      await first.promise;

      const second = await mgr.scheduleDream(
        dreamParams('sess-x', '2026-04-01T11:00:00.000Z', 0, 1, config),
      );
      expect(second).toEqual({
        status: 'skipped',
        skippedReason: 'same_session',
      });
    });

    // 【補足】前回 dream からの経過時間が min_hours（ここでは 24 時間）未満なら 'min_hours' でスキップされることを検証。
    it('skips when min_hours has not elapsed', async () => {
      const mgr = new MemoryManager(fiveSessions);

      // Inject lastDreamAt that is very recent
      // 日本語: ごく最近の lastDreamAt を注入する
      const metaPath = getAutoMemoryMetadataPath(tmp.projectRoot);
      const metadata = await readMeta(tmp.projectRoot);
      metadata['lastDreamAt'] = '2026-04-01T09:00:00.000Z';
      await fs.writeFile(metaPath, JSON.stringify(metadata, null, 2), 'utf-8');

      const result = await mgr.scheduleDream(
        dreamParams('sess-new', APR1_10, 24, 1),
      );

      expect(result).toEqual({ status: 'skipped', skippedReason: 'min_hours' });
    });

    // 【補足】セッションスキャナーが返すセッション数がしきい値未満なら 'min_sessions' でスキップされることを検証。
    it('skips when session count is below threshold (via session scanner)', async () => {
      // Only 1 session — need 5
      // 日本語: セッションは 1 つだけ — 5 つ必要
      const mgr = new MemoryManager(async () => ['sess-0']);

      const result = await mgr.scheduleDream(
        dreamParams('sess-new', APR1_10, 0, 5),
      );

      expect(result.status).toBe('skipped');
      expect(result.skippedReason).toBe('min_sessions');
    });

    // 【補足】すべての条件を満たすと dream がスケジュールされ、完了レコードに結果件数が載り、ロックが解放され、
    // メタデータ（lastDreamSessionId / lastDreamAt）が更新されることを検証。
    it('schedules when all conditions are met, releases lock, and records metadata', async () => {
      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue({
        touchedTopics: ['user'],
        createdEntries: 0,
        updatedEntries: 1,
        deletedEntries: 1,
        dedupedEntries: 1,
        splitEntries: 0,
        keywordBackfilled: 0,
        systemMessage: 'Dream complete.',
      });

      const mgr = new MemoryManager(async () => ['s0', 's1', 's2', 's3', 's4']);

      const result = await mgr.scheduleDream(
        dreamParams('sess-x', APR1_10, 0, 3),
      );

      expect(result.status).toBe('scheduled');
      const finalRecord = await result.promise;
      expect(finalRecord?.status).toBe('completed');
      expect(finalRecord?.metadata).toMatchObject({
        touchedTopics: ['user'],
        createdEntries: 0,
        updatedEntries: 1,
        deletedEntries: 1,
        dedupedEntries: 1,
        splitEntries: 0,
        keywordBackfilled: 0,
      });

      // Lock must be released
      // 日本語: ロックは解放されていなければならない
      await expect(
        fs.access(getAutoMemoryConsolidationLockPath(tmp.projectRoot)),
      ).rejects.toThrow();

      // Metadata must be updated
      // 日本語: メタデータは更新されていなければならない
      const meta = await readMeta(tmp.projectRoot);
      expect(meta.lastDreamSessionId).toBe('sess-x');
      expect(meta.lastDreamAt).toBe('2026-04-01T10:00:00.000Z');
    });
  });

  // 【補足】スキルレビューは抽出の実行状況と独立にスケジュールされることを検証する（checklist 6 は設計時の確認項目番号）。
  describe('scheduleSkillReview(): concurrent extract (checklist 6)', () => {
    // 【補足】抽出が実行中（解決しない Promise で固定）でも、スキルレビューは黙って捨てられずにスケジュールされることを検証。
    it('schedules skill review independently even when extract is already running', async () => {
      // arrange: extract never resolves so it stays "running"
      // 日本語: 準備: 抽出は決して解決しないので「実行中」のままになる
      vi.mocked(runAutoMemoryExtract).mockReturnValue(new Promise(() => {}));
      vi.mocked(runSkillReviewByAgent).mockResolvedValue({
        touchedSkillFiles: [],
      });

      const mgr = new MemoryManager();
      const projectRoot = '/test-project-concurrent';
      const config = makeMockConfig();

      // Start extract (will stay in-flight)
      // 日本語: 抽出を開始する（実行中のまま残る）
      void mgr.scheduleExtract(
        extractParams(projectRoot, 'sess-extract', 'do some work', config),
      );

      // Skill review must be scheduled independently, not silently dropped
      // 日本語: スキルレビューは黙って捨てられるのではなく、独立にスケジュールされなければならない
      const result = mgr.scheduleSkillReview(
        reviewParams(projectRoot, {
          sessionId: 'sess-extract',
          history: [userText('do some work')],
          threshold: 20,
          enabled: true,
          config,
        }),
      );

      expect(result.status).toBe('scheduled');
      expect(result.taskId).toBeDefined();
    });

    // 【補足】抽出が走っていない場合も、スキルレビューが通常どおりスケジュールされることを確認。
    it('schedules skill review independently when no extract is running', () => {
      const mgr = new MemoryManager();
      const projectRoot = '/test-project-independent';
      const config = makeMockConfig();

      vi.mocked(runSkillReviewByAgent).mockResolvedValue({
        touchedSkillFiles: [],
      });

      const result = mgr.scheduleSkillReview(
        reviewParams(projectRoot, {
          sessionId: 'sess-1',
          history: [userText('work')],
          threshold: 20,
          enabled: true,
          config,
        }),
      );

      expect(result.status).toBe('scheduled');
      expect(result.skippedReason).toBeUndefined();
      expect(result.taskId).toBeDefined();
    });
  });

  // 【補足】cancelTask()（ユーザーによるバックグラウンドタスクのキャンセル）を dream を題材に検証する。
  // キャンセルで AbortSignal が発火し、フォークしたエージェントが中断されること、状態が 'cancelled' のまま
  // 上書きされないこと、メタデータが更新されないことを確認する。
  describe('cancelTask()', () => {
    const tmp = useTempProject('mgr-cancel-', {
      scaffoldAt: '2026-04-01T00:00:00.000Z',
    });

    // Schedules a dream over five prior sessions.
    // 日本語: 過去 5 セッション分を対象に dream をスケジュールする。
    async function startDream() {
      const mgr = new MemoryManager(fiveSessions);
      const config = makeMockConfig();
      const result = await mgr.scheduleDream({
        projectRoot: tmp.projectRoot,
        sessionId: 'sess-x',
        config,
        now: new Date('2026-04-02T10:00:00.000Z'),
      });
      return { mgr, result, taskId: result.taskId! };
    }

    // Mocks a dream that reports entry via `started`, records its abort
    // signal, then waits for abort and rejects, or resolves with `resolved`.
    // 日本語: dream をモックする。開始したことを `started` で通知し、中断シグナルを記録したうえで、中断を待って reject するか、
    // `resolved` が渡されていればそれで resolve する。
    function parkDreamUntilAbort(
      resolved?: Awaited<ReturnType<typeof runManagedAutoMemoryDream>>,
    ) {
      const started = deferred<void>();
      const seen: { signal?: AbortSignal } = {};
      vi.mocked(runManagedAutoMemoryDream).mockImplementation(
        async (_root, _now, _config, signal) => {
          seen.signal = signal;
          started.resolve();
          await new Promise<void>((resolve, reject) => {
            signal?.addEventListener('abort', () =>
              resolved ? resolve() : reject(new Error('aborted')),
            );
          });
          return resolved ?? emptyDream();
        },
      );
      return { started: started.promise, seen };
    }

    // 【補足】キャンセルでフォークしたエージェントのシグナルが中断され、レコードが同期的に 'cancelled' になり、
    // エージェントの reject 後も 'failed' に上書きされないことを検証。
    it('aborts the dream fork agent and marks the record cancelled', async () => {
      // The fork's abort signal is captured so the test can assert both the
      // status flip AND the signal propagation; only the latter guarantees
      // runForkedAgent will unwind.
      // 日本語: フォークの中断シグナルを捕捉しておき、状態の切り替わりとシグナルの伝播の両方をアサートできるようにする。
      // runForkedAgent が確実に巻き戻る（終了する）ことを保証するのは後者だけだ。
      const dream = parkDreamUntilAbort();
      const { mgr, result, taskId } = await startDream();
      expect(result.status).toBe('scheduled');

      // Wait for the fork to enter: scheduleDream returns before lock
      // acquisition and the fork-agent invocation run, so cancelling earlier
      // would race the signal capture and flake with undefined.
      //
      // 日本語
      // フォークが開始するのを待つ: scheduleDream はロック取得とフォークエージェント起動より前に return するので、
      // それより早くキャンセルすると、シグナルの捕捉と競合し、undefined で不安定（flaky）に失敗してしまう。
      await dream.started;

      // Cancel must succeed and synchronously flip status; the fork's
      // unwind happens later via the abort signal.
      // 日本語: キャンセルは成功し、状態を同期的に切り替えなければならない。フォークの巻き戻りは後から中断シグナル経由で起きる。
      const cancelled = mgr.cancelTask(taskId);
      expect(cancelled).toBe(true);
      expect(mgr.getTask(taskId)?.status).toBe('cancelled');
      expect(dream.seen.signal?.aborted).toBe(true);

      // Drain so the fork-agent rejection lands and runDream's catch path
      // runs: the user-cancel guard must NOT overwrite to 'failed' (without
      // it the record becomes failed with error="aborted").
      //
      // 日本語
      // drain して、フォークエージェントの reject が届き runDream の catch 経路が走るようにする:
      // ユーザーキャンセルのガードは 'failed' に上書きしてはならない（ガードが無いとレコードは error="aborted" の failed になる）。
      await mgr.drain({ timeoutMs: 1000 });
      expect(mgr.getTask(taskId)?.status).toBe('cancelled');
    });

    // 【補足】中断後に dream 関数が（reject ではなく）正常に resolve した場合でも、レコードは 'cancelled' のままで、
    // メタデータ（lastDreamAt 等）も更新されないことを検証（多層防御 defense in depth の確認）。
    it('keeps the record cancelled even when runManagedAutoMemoryDream resolves successfully after abort', async () => {
      // The realistic abort path: runForkedAgent maps
      // AgentTerminateMode.CANCELLED to a resolved `{status: 'cancelled'}`,
      // not a rejection. dreamAgentPlanner should rethrow it, but the manager
      // also checks signal.aborted after the await as defense in depth. The
      // mock RESOLVES on abort: without the guard, runDream's success path
      // would overwrite the cancelled record to 'completed' and bump dream
      // metadata for an aborted run.
      //
      // 日本語
      // 現実的な中断経路: runForkedAgent は AgentTerminateMode.CANCELLED を reject ではなく、resolve された
      // `{status: 'cancelled'}` に変換する。dreamAgentPlanner はそれを再 throw するはずだが、マネージャーも多層防御として
      // await の後に signal.aborted を確認する。このモックは中断時に *resolve* する: ガードが無いと、runDream の成功経路が
      // キャンセル済みレコードを 'completed' に上書きし、中断された実行について dream のメタデータを進めてしまう。
      const dream = parkDreamUntilAbort({
        ...emptyDream(),
        updatedEntries: 2,
        touchedTopics: ['user', 'project'],
        dedupedEntries: 0,
        systemMessage: 'Managed auto-memory dream completed.',
      });
      const { mgr, taskId } = await startDream();
      await dream.started;
      mgr.cancelTask(taskId);
      await mgr.drain({ timeoutMs: 1000 });

      expect(mgr.getTask(taskId)?.status).toBe('cancelled');
      // No metadata write: lastDreamAt must still be the scaffold's value,
      // not the cancelled run's `now` (bumping it would suppress the next
      // legitimate dream).
      // 日本語: メタデータは書き込まれない: lastDreamAt は雛形作成時の値のままで、キャンセルされた実行の `now` で
      // あってはならない（進めてしまうと、次の正当な dream が抑止される）。
      const meta = await readMeta(tmp.projectRoot);
      expect(meta.lastDreamAt).not.toBe('2026-04-02T10:00:00.000Z');
      expect(meta.lastDreamSessionId).not.toBe('sess-x');
    });

    // 【補足】存在しないタスク ID のキャンセルは false を返すことを確認。
    it('returns false for unknown task ids', async () => {
      const mgr = new MemoryManager();
      expect(mgr.cancelTask('does-not-exist')).toBe(false);
    });

    // 【補足】自然に完了した dream に対する後からのキャンセルは false を返し、completed の結果を上書きしないことを検証。
    it('returns false for an already-completed dream', async () => {
      // Natural completion marks the record terminal first; a later cancel
      // must no-op rather than overwrite the outcome (it would erase the
      // touchedTopics metadata the user just saw via the memory_saved toast).
      // 日本語: 自然完了がまずレコードを終端状態にする。後からのキャンセルは結果を上書きせず何もしない（no-op）べきだ
      // （上書きすると、ユーザーが memory_saved トーストで見たばかりの touchedTopics メタデータが消えてしまう）。
      vi.mocked(runManagedAutoMemoryDream).mockResolvedValue(emptyDream());
      const { mgr, taskId } = await startDream();
      // Drain so the dream completes naturally.
      // 日本語: drain して dream を自然に完了させる。
      await mgr.drain({ timeoutMs: 1000 });
      expect(mgr.getTask(taskId)?.status).toBe('completed');
      expect(mgr.cancelTask(taskId)).toBe(false);
      expect(mgr.getTask(taskId)?.status).toBe('completed');
    });
  });

  // 【補足】テスト専用のリセット関数 resetExtractStateForTests() が、実行中の抽出状態とケイデンス状態を確実に
  // 消去することを検証する（テスト間で状態が漏れないため）。
  describe('resetExtractStateForTests()', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // 【補足】リセット後は、実行中だった抽出にブロックされずに新しい抽出がスケジュールできることを検証。
    it('clears in-flight extract state so subsequent calls are not blocked', async () => {
      const extract = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract)
        .mockReturnValueOnce(extract.promise)
        .mockResolvedValueOnce(extractResult('sess'));

      const mgr = new MemoryManager();
      void mgr.scheduleExtract(extractParams('/project', 'sess'));

      mgr.resetExtractStateForTests();

      // After reset, a new schedule call should not return 'already_running'
      // 日本語: リセット後は、新しいスケジュール呼び出しが 'already_running' を返してはならない
      const result = await mgr.scheduleExtract(
        extractParams('/project', 'sess-2'),
      );
      expect(result.skippedReason).not.toBe('already_running');

      extract.resolve(extractResult('sess'));
    });

    // 【補足】リセットがケイデンス（#13004）の武装状態も消し、さらにリセット時に実行中だった抽出がリセット後に
    // 武装し直さない（エポックを進める）ことを検証。
    it('clears the #13004 cadence state so a leaked skip cannot suppress the next test', async () => {
      vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '2');
      vi.mocked(runAutoMemoryExtract).mockResolvedValue({
        ...extractResult('sess', [], 2),
        extractorEngaged: true,
        madeGenuineProgress: true,
      });

      // No suite in this repo shares one manager across cases today (the
      // helper runs in each suite's own beforeEach/afterEach); the cadence
      // clear exists so a future shared-manager suite cannot inherit an armed
      // skip.
      //
      // 日本語
      // 現時点でこのリポジトリに、1 つのマネージャーを複数ケースで共有するスイートは無い（このヘルパーは各スイートの
      // beforeEach/afterEach で実行される）。ケイデンスの消去は、将来の共有マネージャーのスイートが武装済みの
      // スキップを引き継がないようにするために存在する。
      const mgr = new MemoryManager();
      const turn = (length: number, sessionId = 'sess') =>
        mgr.scheduleExtract({
          ...extractParams(
            '/project',
            sessionId,
            Array.from({ length }, (_, i) => userText(`turn ${i}`)),
          ),
          belowCompactionWarn: true,
        });

      await turn(2);
      expect((await turn(4)).skippedReason).toBe('cadence');

      mgr.resetExtractStateForTests();

      expect((await turn(6)).skippedReason).toBeUndefined();
      await mgr.drain();

      // The same reset, with the extraction still in flight when it lands: the
      // run holds the pre-reset epoch, so the helper has to bump the counter or
      // the run re-arms an id the clear just dropped.
      //
      // 日本語
      // 同じリセットを、抽出がまだ実行中のときに行う: その実行はリセット前のエポックを保持しているので、
      // ヘルパーはカウンターを進めなければならない。さもないと、その実行が、消去したばかりの ID を再武装してしまう。
      const inFlight = deferred<ExtractResult>();
      let started = false;
      vi.mocked(runAutoMemoryExtract).mockImplementationOnce(() => {
        started = true;
        return inFlight.promise;
      });
      const running = turn(2, 'other');
      await vi.waitFor(() => expect(started).toBe(true));

      mgr.resetExtractStateForTests();

      inFlight.resolve({
        ...extractResult('other', [], 2),
        extractorEngaged: true,
        madeGenuineProgress: true,
      });
      await running;
      await mgr.drain();

      expect((await turn(4, 'other')).skippedReason).toBeUndefined();
    });
  });

  // ─── #5147 regression: trailing queue + memory pressure ─────────────────
  // 日本語: #5147 の回帰テスト: 末尾キュー + メモリ圧迫

  // 【補足】#5147 の回帰テスト群。末尾キューの置き換え時に古い履歴参照を保持し続けない（メモリリーク防止）こと、
  // 複数セッション間の FIFO 順序、メモリ圧迫時に抽出・スキルレビュー・dream をスキップすることを検証する。
  describe('scheduleExtract #5147', () => {
    const extractUnder = (config: Config) =>
      new MemoryManager().scheduleExtract(
        extractParams('/project', 'sess', 'hi', config),
      );

    // B1: superseding the queued trailing extract drops the old params
    // reference (its history becomes GC-eligible); only the latest params
    // are retained and the trailing extract runs with them.
    //
    // 日本語
    // B1: キュー内の末尾抽出を置き換えると、古い params への参照が捨てられる（その履歴が GC 対象になる）。
    // 最新の params だけが保持され、末尾抽出はそれを使って実行される。
    it('supersedes trailing queue without leaking old history refs', async () => {
      vi.mocked(runAutoMemoryExtract).mockClear();

      const mgr = new MemoryManager();
      const first = deferred<ExtractResult>();
      const trailing = deferred<ExtractResult>();
      const turns = (n: string) => [
        userText(`${n} history`),
        modelText(`${n} response`),
      ];
      const params = (n: string) => ({
        projectRoot: '/project',
        sessionId: 'sess',
        history: turns(n),
      });

      // First call → starts running
      // 日本語: 1 回目の呼び出し → 実行開始
      vi.mocked(runAutoMemoryExtract).mockReturnValueOnce(first.promise);

      void mgr.scheduleExtract(params('first'));

      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);

      // Second call while first is running → queues trailing
      // 日本語: 1 回目の実行中の 2 回目の呼び出し → 末尾としてキューに入る
      const secondResult = await mgr.scheduleExtract(params('second'));
      expect(secondResult.skippedReason).toBe('queued');

      // Third call while first is STILL running → supersedes trailing
      // 日本語: 1 回目が *まだ* 実行中の 3 回目の呼び出し → 末尾を置き換える
      vi.mocked(runAutoMemoryExtract).mockReturnValueOnce(trailing.promise);
      const thirdResult = await mgr.scheduleExtract(params('third'));
      expect(thirdResult.skippedReason).toBe('queued');
      // Still only 1 actual extract call (first is still running)
      // 日本語: 実際の抽出呼び出しはまだ 1 回だけ（1 回目がまだ実行中）
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);

      // Finish the first extract
      // 日本語: 1 回目の抽出を終わらせる
      first.resolve(extractResult('sess', [], 2));
      // Wait for the trailing to be picked up and started
      // 日本語: 末尾が拾われて開始されるのを待つ
      await vi.waitFor(() => {
        expect(runAutoMemoryExtract).toHaveBeenCalledTimes(2);
      });

      // The trailing extract must get the third call's params, not the
      // second call's stale history reference.
      // 日本語: 末尾抽出は、2 回目の呼び出しの古い履歴参照ではなく、3 回目の呼び出しの params を受け取らなければならない。
      expect(runAutoMemoryExtract).toHaveBeenLastCalledWith(
        expect.objectContaining({ history: turns('third') }),
      );

      // Finish the trailing (should use third history, not second)
      // 日本語: 末尾を終わらせる（2 回目ではなく 3 回目の履歴を使うはず）
      trailing.resolve(extractResult('sess', ['user'], 2));

      // Drain to ensure everything settles
      // 日本語: すべてが落ち着くよう drain する
      await mgr.drain({ timeoutMs: 500 });
    });

    // 【補足】同じメモリストアを共有する複数セッション（別々の MemoryManager インスタンス）の抽出が、キューに入った
    // 順（FIFO: A → B → C）で実行され、同じセッション B の再要求は B の位置のまま最新の params に置き換わることを検証。
    // キュー（activeExtracts / extractQueued）は static フィールドなので、インスタンスをまたいで共有される。
    it('preserves FIFO order across sessions sharing a memory store', async () => {
      const first = deferred<ExtractResult>();
      const second = deferred<ExtractResult>();
      const managers = [
        new MemoryManager(),
        new MemoryManager(),
        new MemoryManager(),
      ];
      const extract = vi.mocked(runAutoMemoryExtract);
      extract
        .mockClear()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValueOnce(extractResult('C', [], 2));

      const a = managers[0].scheduleExtract(
        extractParams('/project', 'A', 'one'),
      );
      expect(
        (
          await managers[1].scheduleExtract(
            extractParams('/project', 'B', 'old B'),
          )
        ).skippedReason,
      ).toBe('queued');
      expect(
        (await managers[2].scheduleExtract(extractParams('/project', 'C', 'C')))
          .skippedReason,
      ).toBe('queued');
      const revised = extractParams('/project', 'B', 'new B');
      expect((await managers[1].scheduleExtract(revised)).skippedReason).toBe(
        'queued',
      );
      expect(extract).toHaveBeenCalledTimes(1);

      first.resolve(extractResult('A', [], 2));
      await a;
      expect(extract).toHaveBeenLastCalledWith(revised);
      expect(extract).toHaveBeenCalledTimes(2);
      second.resolve(extractResult('B', [], 2));
      await Promise.all(managers.map((manager) => manager.drain()));
      expect(extract.mock.calls.map(([p]) => p.sessionId)).toEqual([
        'A',
        'B',
        'C',
      ]);
    });

    // B2: extract is skipped with 'memory_pressure' when the shared
    // MemoryPressureMonitor reports hard/critical pressure. The cursor is NOT
    // advanced (runAutoMemoryExtract never runs), so the unread messages are
    // retried on a later, lower-pressure turn.
    //
    // 日本語
    // B2: 共有の MemoryPressureMonitor が hard/critical の圧迫を報告すると、抽出は 'memory_pressure' でスキップされる。
    // カーソルは進めない（runAutoMemoryExtract は実行されない）ので、未読のメッセージは、後の圧迫の低いターンで再試行される。
    it('skips extract with memory_pressure when the monitor reports critical', async () => {
      vi.mocked(runAutoMemoryExtract).mockClear();

      const result = await extractUnder(pressureConfig('critical'));

      expect(result.skippedReason).toBe('memory_pressure');
      expect(result.touchedTopics).toEqual([]);
      // The cursor is deliberately NOT advanced (no processedOffset) so
      // unprocessed messages are retried on a later lower-pressure turn.
      // 日本語: カーソルは意図的に進めない（processedOffset が無い）ので、未処理のメッセージは後の圧迫の低いターンで再試行される。
      expect(result.cursor.processedOffset).toBeUndefined();
      // Gate fired before invoking the real extract → cursor untouched.
      // 日本語: 本物の抽出を呼ぶ前にゲートが発動した → カーソルは手付かず。
      expect(runAutoMemoryExtract).not.toHaveBeenCalled();
    });

    // B3: normal/soft pressure lets extract proceed (only hard/critical gate).
    // 日本語: B3: normal/soft の圧迫では抽出は続行する（ゲートは hard/critical のみ）。
    it('does not skip extract when pressure is normal', async () => {
      vi.mocked(runAutoMemoryExtract).mockClear();
      vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce(
        extractResult('sess', ['user'], 1),
      );

      const result = await extractUnder(pressureConfig('soft'));

      expect(result.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    });

    // B3c: getMemoryPressureMonitor() returning undefined lets extraction
    // proceed: the optional chain yields undefined (falsy), so
    // isUnderMemoryPressure returns false.
    //
    // 日本語
    // B3c: getMemoryPressureMonitor() が undefined を返す場合は抽出が続行する: オプショナルチェーン `?.` が
    // undefined（falsy）を返すので、isUnderMemoryPressure は false を返す。
    it('does not skip extract when monitor is absent', async () => {
      vi.mocked(runAutoMemoryExtract).mockClear();
      vi.mocked(runAutoMemoryExtract).mockResolvedValueOnce(
        extractResult('sess', ['user'], 1),
      );

      const result = await extractUnder(
        makeMockConfig({
          getMemoryPressureMonitor: vi.fn().mockReturnValue(undefined),
        } as Partial<Config>),
      );

      expect(result.skippedReason).toBeUndefined();
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    });

    // B3b: 'hard' also gates extract, not just 'critical'. In production
    // 'hard' is the first level to fire as memory climbs, so it needs the
    // same coverage.
    //
    // 日本語
    // B3b: 'critical' だけでなく 'hard' でも抽出をゲートする。本番ではメモリ使用量が増えるにつれて最初に
    // 発動するのが 'hard' なので、同じカバレッジが必要だ。
    it('skips extract when monitor reports hard pressure', async () => {
      vi.mocked(runAutoMemoryExtract).mockClear();

      const result = await extractUnder(pressureConfig('hard'));

      expect(result.skippedReason).toBe('memory_pressure');
      expect(result.cursor.processedOffset).toBeUndefined();
      expect(runAutoMemoryExtract).not.toHaveBeenCalled();
    });

    // B4: a queued (trailing) extract is also gated. The gate lives in
    // runExtract, the choke point both the direct and queued paths funnel
    // through, so a trailing extract started after pressure spikes is skipped
    // rather than bypassing the gate via startQueuedExtract.
    //
    // 日本語
    // B4: キューに入った（末尾）抽出もゲートされる。ゲートは runExtract にあり、そこは直接経路とキュー経路の両方が
    // 通る関所（choke point）なので、圧迫が急上昇した後に開始された末尾抽出は、startQueuedExtract 経由でゲートを
    // すり抜けることなくスキップされる。
    it('gates queued trailing extracts under memory pressure', async () => {
      vi.mocked(runAutoMemoryExtract).mockClear();

      let pressure: 'normal' | 'critical' = 'normal';
      const config = pressureConfig(() => pressure);

      const first = deferred<ExtractResult>();
      vi.mocked(runAutoMemoryExtract).mockReturnValueOnce(first.promise);

      const mgr = new MemoryManager();

      // First extract starts running (pressure normal).
      // 日本語: 1 回目の抽出が実行を開始する（圧迫は normal）。
      void mgr.scheduleExtract(
        extractParams('/project', 'sess', 'first', config),
      );
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);

      // Queue a trailing extract while the first is still running.
      // 日本語: 1 回目がまだ実行中の間に、末尾抽出をキューに入れる。
      const queuedResult = await mgr.scheduleExtract(
        extractParams('/project', 'sess', 'trailing', config),
      );
      expect(queuedResult.skippedReason).toBe('queued');

      // Pressure spikes, then the first extract finishes → trailing dequeues.
      // 日本語: 圧迫が急上昇し、その後 1 回目の抽出が終わる → 末尾がキューから取り出される。
      pressure = 'critical';
      first.resolve(extractResult('sess', [], 1));

      // The trailing extract must NOT call the real runAutoMemoryExtract a
      // second time — the gate in runExtract skips it under pressure.
      // 日本語: 末尾抽出は本物の runAutoMemoryExtract を 2 回目として呼んではならない — runExtract のゲートが圧迫時にスキップする。
      await mgr.drain({ timeoutMs: 500 });
      expect(runAutoMemoryExtract).toHaveBeenCalledTimes(1);
    });

    // B4b: the skill review pressure gate lives in runSkillReview (mirroring
    // extract) and produces a skipped task record.
    // 日本語: B4b: スキルレビューの圧迫ゲートは（抽出と同様に）runSkillReview にあり、skipped のタスクレコードを生成する。
    it('skips skill review when monitor reports hard pressure', async () => {
      vi.mocked(runSkillReviewByAgent).mockClear();

      const record = await reviewToRecord(
        new MemoryManager(),
        reviewParams('/project', { config: pressureConfig('hard') }),
      );
      expect(record.status).toBe('skipped');
      expect(record.metadata?.['skippedReason']).toBe('memory_pressure');
      expect(runSkillReviewByAgent).not.toHaveBeenCalled();
    });

    // B4c: after the gate fires, the finally block must clean up the
    // skillReviewInFlightByProject Map entry, so a second
    // scheduleSkillReview must NOT return already_running.
    //
    // 日本語
    // B4c: ゲート発動後、finally ブロックが skillReviewInFlightByProject の Map エントリを片付けなければならない。
    // そうすれば、2 回目の scheduleSkillReview は already_running を返さない。
    it('cleans up Map entry after pressure gate fires', async () => {
      const config = pressureConfig('hard');

      const mgr = new MemoryManager();

      // First call: gate fires, skipped record pushed to promise.
      // 日本語: 1 回目の呼び出し: ゲートが発動し、skipped のレコードが promise に渡される。
      await reviewToRecord(mgr, reviewParams('/project', { config }));

      vi.mocked(runSkillReviewByAgent).mockClear();

      // Second call: must not return already_running — the Map entry was
      // cleaned up by the finally block.
      // 日本語: 2 回目の呼び出し: already_running を返してはならない — Map のエントリは finally ブロックで片付けられている。
      const second = mgr.scheduleSkillReview(
        reviewParams('/project', { config }),
      );

      expect(second.status).toBe('scheduled');
      expect(second.skippedReason).toBeUndefined();
    });

    // B5: scheduleDream also gates on memory pressure. The dream path does its
    // own structuredClone of full history, so hard/critical pressure should
    // skip it alongside extract.
    //
    // 日本語
    // B5: scheduleDream もメモリ圧迫でゲートする。dream の経路は履歴全体を自前で structuredClone（深いコピー）するので、
    // hard/critical の圧迫時には抽出と同様にスキップすべきだ。
    it('skips dream with memory_pressure when monitor reports critical', async () => {
      const config = pressureConfig('critical', {
        getManagedAutoDreamEnabled: vi.fn().mockReturnValue(true),
      });

      const mgr = new MemoryManager();
      const result = await mgr.scheduleDream({
        projectRoot: '/project',
        sessionId: 'sess',
        config,
      });

      expect(result.status).toBe('skipped');
      expect(result.skippedReason).toBe('memory_pressure');
    });
  });
});
