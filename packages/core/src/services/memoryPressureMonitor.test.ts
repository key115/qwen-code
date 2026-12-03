/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  expect,
  it,
  vi,
  beforeEach,
  beforeAll,
  afterEach,
} from 'vitest';
import {
  DEFAULT_PRESSURE_CONFIG,
  validateMemoryPressureConfig,
} from './memoryPressureMonitor.js';
import type { FileReadCache } from './fileReadCache.js';
import type { Config } from '../config/config.js';
import type { Content } from '@google/genai';
import { MICROCOMPACT_CLEARED_MESSAGE } from './microcompaction/microcompact.js';
import { MemoryDiagnosticsDumper } from './memoryDiagnosticsDumper.js';
import { MemoryMetricType } from '../telemetry/metrics.js';
import { content, fnCall, fnResponse } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: MemoryPressureMonitor（memoryPressureMonitor.ts）の単体テスト。
// MemoryPressureMonitor は、ツール実行後などに RSS / V8 ヒープ使用率を測って
// 逼迫レベル（normal / soft / hard / critical）を判定し、レベルに応じたクリーンアップ
// （ファイル読み込みキャッシュの追い出し、会話履歴中の古いツール結果の圧縮、明示的 GC など）を
// 実行するクラス。config.ts で生成され、coreToolScheduler.ts から scheduleCheck() が呼ばれる。
// このテストでは次を検証する:
// 1. 設定値の検証（validateMemoryPressureConfig）と逼迫レベル判定（cgroup v1/v2 の上限考慮を含む）
// 2. レベルごとのクリーンアップ手順・クールダウン・キューイング・失敗/無効時のイベント発行
// 3. セッション切り替え時のリセットと、古い非同期処理の無効化
// 4. 診断ダンプ（MemoryDiagnosticsDumper）やテレメトリ記録との連携
// OS のメモリ量・cgroup ファイル・V8 ヒープ上限・process.memoryUsage() をすべてモックし、
// 任意のメモリ状況を再現できるようにしている。

// Hoisted so vi.mock can consume it.
// vi.mock から参照できるよう巻き上げ（hoist）している。
// 【補足】vi.mock のファクトリはファイル先頭へ巻き上げられて import より先に実行されるため、
// 通常の const 変数は参照できない。vi.hoisted() で囲むと同じタイミングで初期化される。
const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    isEnabled: vi.fn().mockReturnValue(true),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// 【補足】OS の総メモリ量・cgroup のメモリ上限・V8 ヒープ上限を、テストごとに書き換えられる
// 「可変のモック値」として用意する。get* はモック実装から読み出し、set* はテストから値を設定する。
// cgroup はコンテナ（Docker など）でのメモリ制限で、v2 は /sys/fs/cgroup/memory.max、
// v1 は /sys/fs/cgroup/memory/memory.limit_in_bytes に書かれている。
// ファイルが無い場合は ENOENT を投げて「cgroup 制限なし」の環境を再現する。
const {
  getMockOsTotalmem,
  setOsTotalmem,
  getMockCgroupFile,
  setCgroupMemoryMax,
  setCgroupV1MemoryLimit,
  getMockHeapSizeLimit,
  setHeapSizeLimit,
} = vi.hoisted(() => {
  let totalmem = 16 * 1024 * 1024 * 1024; // 16 GB default （デフォルト 16 GB）
  // 【補足】cgroup v2 の 'max' は「上限なし」を意味する。
  let cgroupMemoryMax: string | undefined = 'max';
  let cgroupV1MemoryLimit: string | undefined;
  let heapSizeLimit = 16 * 1024 * 1024 * 1024; // 16 GB default （デフォルト 16 GB）
  return {
    getMockOsTotalmem: () => totalmem,
    setOsTotalmem: (v: number) => {
      totalmem = v;
    },
    getMockCgroupFile: (path: string) => {
      const value =
        path === '/sys/fs/cgroup/memory.max'
          ? cgroupMemoryMax
          : path === '/sys/fs/cgroup/memory/memory.limit_in_bytes'
            ? cgroupV1MemoryLimit
            : undefined;
      if (value === undefined) throw new Error('ENOENT');
      return value;
    },
    setCgroupMemoryMax: (v: string | undefined) => {
      cgroupMemoryMax = v;
    },
    setCgroupV1MemoryLimit: (v: string | undefined) => {
      cgroupV1MemoryLimit = v;
    },
    getMockHeapSizeLimit: () => heapSizeLimit,
    setHeapSizeLimit: (v: number) => {
      heapSizeLimit = v;
    },
  };
});

// 【補足】node:os / node:fs は importOriginal() で本物を読み込んだうえで、一部の関数だけ差し替える
// （部分モック）。totalmem は上記の可変値を返し、readFileSync は cgroup ファイルの読み込みを模擬する。
// cpus は CPU 使用率計算でコア数を得るために使われるので 1 コアに固定している。
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  totalmem: () => getMockOsTotalmem(),
  cpus: () => [{ model: 'mock', speed: 0, times: {} }],
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  readFileSync: (path: string) => getMockCgroupFile(path),
}));

vi.mock('node:v8', () => ({
  getHeapStatistics: () => ({
    heap_size_limit: getMockHeapSizeLimit(),
  }),
}));

// 【補足】ロガーをモックに置き換え、warn / error などに出たメッセージをテストで検証できるようにする。
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

// Partial mock: only the functions the monitor's sampling path calls are
// replaced; everything else (e.g. the MemoryMetricType enum) stays real.
//
// 日本語
// 部分モック: モニターのサンプリング処理が呼ぶ関数だけを差し替え、それ以外
// （例: MemoryMetricType 列挙型）は本物のままにする。
// 【補足】isPerformanceMonitoringActive は既定で false（テレメトリ無効）。
// テレメトリ記録のテストでだけ true に切り替える。
const {
  mockIsPerformanceMonitoringActive,
  mockRecordMemoryUsage,
  mockRecordCpuUsage,
} = vi.hoisted(() => ({
  mockIsPerformanceMonitoringActive: vi.fn().mockReturnValue(false),
  mockRecordMemoryUsage: vi.fn(),
  mockRecordCpuUsage: vi.fn(),
}));

vi.mock('../telemetry/metrics.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../telemetry/metrics.js')>();
  return {
    ...actual,
    isPerformanceMonitoringActive: mockIsPerformanceMonitoringActive,
    recordMemoryUsage: mockRecordMemoryUsage,
    recordCpuUsage: mockRecordCpuUsage,
  };
});

// Must be a dynamic import AFTER vi.mock so the mocked os takes effect.
// Use let + beforeAll pattern.
//
// 日本語
// モックした os が確実に効くよう、vi.mock の後で動的 import しなければならない。
// そのため let 変数 + beforeAll のパターンを使う。
// 【補足】`typeof import('...').X` は「そのモジュールの X の型」を取り出す TypeScript の書き方。
let MemoryPressureMonitor: typeof import('./memoryPressureMonitor.js').MemoryPressureMonitor;

beforeAll(async () => {
  const mod = await import('./memoryPressureMonitor.js');
  MemoryPressureMonitor = mod.MemoryPressureMonitor;
});

// 【補足】モニターが参照する Config のメソッドだけを持つモックを作る。
// - getFileReadCache: ファイル読み込みキャッシュ（クリーンアップ対象）。既定は何もしないモック
// - getLlmClient: 会話履歴（chat）を持つ LLM クライアント。履歴圧縮（compact_history）の対象
//   overrides.llmClient に null を渡すと「クライアント未生成」の状況を再現できる
// - getMemoryManager: 履歴から追い出したメモリ本文を記録する先
// - getClearContextOnIdle: 古いツール結果を何件残すか等の設定（履歴圧縮で使われる）
function createMockConfig(
  overrides: {
    fileReadCache?: Partial<FileReadCache>;
    llmClient?: {
      isInitialized?: () => boolean;
      getChat?: () => {
        getHistoryShallow?: () => unknown[];
        getHistory?: () => unknown[];
        setHistory?: (
          h: unknown[],
          completedToolCallIds?: readonly string[],
        ) => void;
        getCompletedToolCallIds?: () => readonly string[] | undefined;
      };
    } | null;
    clearContextOnIdle?: {
      clearContextMinutes: number;
      toolResultsNumToKeep: number;
      toolResultsThresholdMinutes?: number;
    };
  } = {},
): Config {
  const client =
    overrides.llmClient === undefined
      ? {
          isInitialized: () => true,
          getChat: () => ({
            getCompletedToolCallIds: () => undefined,
            getHistoryShallow: () => [],
            getHistory: () => [],
            setHistory: vi.fn(),
          }),
        }
      : overrides.llmClient;
  return {
    getProjectRoot: () => '/mock/project',
    getTargetDir: () => '/mock/project',
    getFileReadCache: () =>
      ({
        clear: vi.fn(),
        dropEntries: vi.fn(),
        evictNotAccessedSince: vi.fn().mockReturnValue(0),
        ...overrides.fileReadCache,
      }) as unknown as FileReadCache,
    getLlmClient: () => client as never,
    getMemoryManager: () => ({
      markMemoryBodiesEvictedFromHistory: vi.fn(),
    }),
    getClearContextOnIdle: () => ({
      clearContextMinutes: 60,
      toolResultsNumToKeep: 5,
      ...overrides.clearContextOnIdle,
    }),
  } as unknown as Config;
}

// 【補足】process.memoryUsage() の戻り値を差し替えて、任意の RSS / ヒープ使用量を再現する。
// 例: 総メモリ 16 GB の環境で setMemUsage(9 * GB) とすると RSS 比率 0.5625 で soft 判定になる。
function setMemUsage(rssBytes: number, heapUsedBytes = 256 * 1024 * 1024) {
  vi.spyOn(process, 'memoryUsage').mockReturnValue(
    createMemUsage(rssBytes, heapUsedBytes),
  );
}

function createMemUsage(
  rssBytes: number,
  heapUsedBytes = 256 * 1024 * 1024,
): ReturnType<typeof process.memoryUsage> {
  return {
    rss: rssBytes,
    heapTotal: 512 * 1024 * 1024,
    heapUsed: heapUsedBytes,
    external: 0,
    arrayBuffers: 0,
  };
}

// 【補足】非同期で進むクリーンアップ（各ステップの間に await がある）が最後まで終わるのを待つヘルパー。
// マイクロタスク（Promise.resolve()）を複数回消化し、さらに setImmediate で
// 次のマクロタスクまで進めることで、クリーンアップ後のメモリ再計測まで完了させる。
async function drainCleanupMeasurement(): Promise<void> {
  // Each cleanup step has an await Promise.resolve() boundary; drain enough
  // for up to 4 steps (evict_cold_cache, compact_history, clear_file_cache, trigger_gc).
  //
  // 日本語
  // 各クリーンアップステップには await Promise.resolve() の区切りがある。最大 4 ステップ
  // （evict_cold_cache, compact_history, clear_file_cache, trigger_gc）分を消化できるだけ回す。
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

type Monitor = InstanceType<typeof MemoryPressureMonitor>;

/** A monitor over createMockConfig(overrides); cleanup cooldown 0 unless overridden. （createMockConfig(overrides) を使うモニターを作る。上書きしない限りクリーンアップのクールダウンは 0。） */
// 【補足】クールダウン 0 にすることで、連続した performCheck() のたびにクリーンアップが走り、
// テストが時間経過に依存しなくなる。
function createMonitor(
  overrides: Parameters<typeof createMockConfig>[0] = {},
  pressure: Partial<typeof DEFAULT_PRESSURE_CONFIG> = {},
): Monitor {
  return new MemoryPressureMonitor(createMockConfig(overrides), {
    ...DEFAULT_PRESSURE_CONFIG,
    cleanupCooldownMs: 0,
    ...pressure,
  });
}

// 【補足】ファイル読み込みキャッシュだけを差し替えたモニターを作る短縮ヘルパー。
function cacheMonitor(
  fileReadCache: Partial<FileReadCache>,
  pressure: Partial<typeof DEFAULT_PRESSURE_CONFIG> = {},
): Monitor {
  return createMonitor({ fileReadCache }, pressure);
}

/** Runs `times` checks, letting each one's cleanup finish. （チェックを `times` 回実行し、毎回クリーンアップの完了まで待つ。） */
async function runChecks(monitor: Monitor, times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    monitor.performCheck();
    await drainCleanupMeasurement();
  }
}

// 【補足】指定の RSS に設定してから 1 回チェックする。listen() はイベントを vi.fn() で受け取り、
// throwingEvict() は呼ぶと必ず例外を投げるキャッシュ追い出し関数（失敗系テスト用）を作る。
async function checkAt(monitor: Monitor, rss: number): Promise<void> {
  setMemUsage(rss);
  await runChecks(monitor);
}

function listen(monitor: Monitor, event: string) {
  const listener = vi.fn();
  monitor.on(event, listener);
  return listener;
}

const throwingEvict = () =>
  vi.fn((): number => {
    throw new Error('cache failure');
  });

/** Runs `times` soft-pressure checks on a monitor whose eviction throws. （キャッシュ追い出しが例外を投げるモニターで、soft 逼迫のチェックを `times` 回実行する。） */
async function runFailingChecks(
  times: number,
  onFailed?: () => void,
): Promise<Monitor> {
  const monitor = cacheMonitor({ evictNotAccessedSince: throwingEvict() });
  if (onFailed) monitor.on('memory-cleanup-failed', onFailed);
  setMemUsage(9 * GB); // soft pressure （soft の逼迫）
  await runChecks(monitor, times);
  return monitor;
}

/** An LLM client whose chat serves `history`; `getHistory` only when `full` is given. （chat が `history` を返す LLM クライアントを作る。`getHistory` は `full` 指定時のみ持つ。） */
// 【補足】getHistoryShallow はコピーせずに履歴を返す軽量版、setHistory は圧縮後の履歴を書き戻す関数。
// `...(opts.full && { getHistory: opts.full })` は、full が指定されたときだけ
// getHistory プロパティを追加するスプレッド構文のイディオム（false を展開しても何も追加されない）。
function chatClient(
  setHistory: ReturnType<typeof vi.fn>,
  history: unknown[],
  opts: {
    initialized?: boolean;
    completed?: readonly string[];
    full?: () => unknown[];
  } = {},
) {
  return {
    isInitialized: () => opts.initialized ?? true,
    getChat: () => ({
      getCompletedToolCallIds: () => opts.completed,
      getHistoryShallow: () => history,
      ...(opts.full && { getHistory: opts.full }),
      setHistory,
    }),
  };
}

/** Seven read_file call/response pairs (call_0..call_6). （read_file の呼び出しと応答のペアを 7 組（call_0〜call_6）並べた会話履歴。） */
// 【補足】model の functionCall（ツール呼び出し）と user の functionResponse（ツール結果）が交互に並ぶ。
// 「最新 N 件だけ残して古いツール結果を消す」履歴圧縮のテストに使う。
function readFileHistory(): Content[] {
  return Array.from({ length: 7 }, (_, i) => [
    content('model', fnCall('read_file', { path: `/f${i}.ts` })),
    content('user', {
      functionResponse: {
        name: 'read_file',
        id: `call_${i}`,
        response: { output: `content of f${i}` },
      },
    }),
  ]).flat();
}

describe('MemoryPressureMonitor', () => {
  // 【補足】各テスト前にロガーの呼び出し記録と cgroup / ヒープ上限のモック値を初期状態に戻し、
  // テスト間で状態が漏れないようにする。
  beforeEach(() => {
    mockDebugLogger.debug.mockClear();
    mockDebugLogger.info.mockClear();
    mockDebugLogger.warn.mockClear();
    mockDebugLogger.error.mockClear();
    setCgroupMemoryMax('max');
    setCgroupV1MemoryLimit(undefined);
    setHeapSizeLimit(16 * GB);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // 【補足】設定値の妥当性チェック。各比率は [0.3, 0.98] の有限値で soft < hard < critical、
  // クールダウンは 0 以上でなければならない。不正な設定で起動して誤動作するのを防ぐ。
  // it.each は同じテスト本体を表の各行（タイトル, 引数, 期待するエラー文）で繰り返す書き方。
  describe('validateMemoryPressureConfig', () => {
    const RANGE = 'must be a finite ratio in [0.3, 0.98]';
    const validate =
      (soft: number, hard: number, critical: number, cooldown = 5000) =>
      () =>
        validateMemoryPressureConfig({
          softPressureRatio: soft,
          hardPressureRatio: hard,
          criticalRatio: critical,
          cleanupCooldownMs: cooldown,
          enableExplicitGC: false,
        });

    it('accepts valid config', () => {
      expect(validate(0.6, 0.7, 0.8)).not.toThrow();
    });

    it('accepts zero cleanup cooldowns', () => {
      expect(validate(0.6, 0.7, 0.8, 0)).not.toThrow();
    });

    it.each<[string, Parameters<typeof validate>, string]>([
      [
        'rejects soft >= hard',
        [0.8, 0.7, 0.9],
        'softPressureRatio must be < hardPressureRatio',
      ],
      [
        'rejects hard >= critical',
        [0.5, 0.9, 0.9],
        'hardPressureRatio must be < criticalRatio',
      ],
      [
        'rejects ratios below 0.3',
        [0.2, 0.7, 0.9],
        `softPressureRatio ${RANGE}`,
      ],
      ['rejects ratios above 0.98', [0.5, 0.7, 0.99], `criticalRatio ${RANGE}`],
      [
        'rejects negative cleanup cooldowns',
        [0.5, 0.7, 0.9, -1],
        'cleanupCooldownMs must be a non-negative number',
      ],
    ])('%s', (_title, args, message) => {
      expect(validate(...args)).toThrow(message);
    });

    it('rejects non-finite ratios', () => {
      expect(validate(Number.NaN, 0.7, 0.9)).toThrow(
        `softPressureRatio ${RANGE}`,
      );
      expect(validate(0.5, Number.POSITIVE_INFINITY, 0.9)).toThrow(
        `hardPressureRatio ${RANGE}`,
      );
    });
  });

  // 【補足】逼迫レベル判定のテスト。実効メモリ上限（OS 総メモリと cgroup 上限の小さい方）に対する
  // RSS 比率と、V8 ヒープ上限に対するヒープ使用量の比率の大きい方でレベルが決まる。
  // 既定の閾値は soft=0.5 / hard=0.65 / critical=0.8。
  describe('getPressureLevel', () => {
    let monitor: Monitor;

    beforeEach(() => {
      setOsTotalmem(16 * GB); // 16 GB
      monitor = new MemoryPressureMonitor(createMockConfig());
    });

    /** Sets host total and cgroup v2/v1 limits, then rebuilds the monitor. （ホストの総メモリと cgroup v2/v1 の上限を設定し、モニターを作り直す。） */
    // 【補足】実効メモリ上限はコンストラクタで 1 回だけ計算されるため、上限を変えたら作り直す必要がある。
    const withLimits = (total: number, v2: string | undefined, v1?: string) => {
      setOsTotalmem(total);
      setCgroupMemoryMax(v2);
      setCgroupV1MemoryLimit(v1);
      monitor = new MemoryPressureMonitor(createMockConfig());
    };
    const levelAt = (rss: number, heapUsed?: number) => {
      setMemUsage(rss, heapUsed);
      return monitor.getPressureLevel();
    };

    // 【補足】総メモリ 16 GB に対して RSS を 1 / 9 / 11 / 14 GB にしたときのレベルを確認する。
    // 各行末のコメントは RSS 比率と閾値の比較（例: 9/16 = 0.5625 は soft 閾値 0.50 以上）。
    it.each([
      ['returns normal when RSS is low', 1, 'normal'], // 1/16 = 0.0625 < 0.50
      ['returns soft when RSS exceeds soft ratio', 9, 'soft'], // 9/16 = 0.5625 >= 0.50
      ['returns hard when RSS exceeds hard ratio', 11, 'hard'], // 11/16 = 0.6875 >= 0.65
      ['returns critical when RSS exceeds critical ratio', 14, 'critical'], // 14/16 = 0.875 >= 0.80
    ])('%s', (_title, gb, level) => {
      expect(levelAt(gb * GB)).toBe(level);
    });

    // 【補足】実効メモリ上限が 0（取得できなかった）場合、0 除算で比率が Infinity になって
    // 常に critical 扱いにならないよう、RSS 判定を無効にして警告を出すことを検証する。
    it('does not treat a zero effective memory limit as RSS pressure', () => {
      withLimits(0, 'max');

      expect(levelAt(GB, 0)).toBe('normal');
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        'Effective memory limit is not positive; RSS pressure checks are disabled',
      );
    });

    // 【補足】process.memoryUsage() 自体が例外を投げても、判定は normal に倒してエラーログを出す。
    // 監視の失敗で CLI 全体が止まらないようにするため。
    it('returns normal when process memory usage cannot be read', () => {
      vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
        throw new Error('memory API unavailable');
      });

      expect(monitor.getPressureLevel()).toBe('normal');
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Failed to read memory usage for pressure check: memory API unavailable',
      );
    });

    // 【補足】コンテナ内では、ホストに 16 GB あってもコンテナの上限（cgroup）が 2 GB なら
    // 2 GB を基準に判定しなければ OOM Killer に殺されるまで逼迫を検知できない。
    // 以下のテストは cgroup v2 → v1 → ホスト総メモリ の優先順と、異常値の無視を検証する。
    it('uses cgroup memory.max when available', () => {
      withLimits(16 * GB, String(2 * GB)); // 2 GB

      expect(levelAt(1200 * MB)).toBe('soft'); // 1.2/2 = 0.586 >= 0.50
      expect(mockDebugLogger.info).toHaveBeenCalledWith(
        'Using cgroup v2 memory limit: 2048 MiB',
      );
    });

    it('uses cgroup memory.max even when host total memory is unavailable', () => {
      withLimits(0, String(2 * GB)); // 2 GB

      expect(levelAt(1200 * MB)).toBe('soft'); // 1.2/2 = 0.586 >= 0.50
    });

    it('uses cgroup v1 memory.limit_in_bytes when cgroup v2 is unavailable', () => {
      withLimits(16 * GB, undefined, String(2 * GB)); // 2 GB

      expect(levelAt(1200 * MB)).toBe('soft'); // 1.2/2 = 0.586 >= 0.50
      expect(mockDebugLogger.info).toHaveBeenCalledWith(
        'Using cgroup v1 memory limit: 2048 MiB',
      );
    });

    // 【補足】cgroup v1 では「上限なし」が数値の巨大値（ほぼ 2^63）で表現される。
    // これを上限として扱うと比率がほぼ 0 になり無意味なので、無視してホスト総メモリを使うことを検証する。
    const V1_UNLIMITED = '9223372036854771712';
    const expectV1SentinelIgnored = (total: number) => {
      withLimits(total, undefined, V1_UNLIMITED);

      expect(levelAt(1200 * MB)).toBe('normal'); // 1.2/16 = 0.073 < 0.50
      expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining(V1_UNLIMITED),
      );
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Ignoring unlimited cgroup memory limit from ' +
          `/sys/fs/cgroup/memory/memory.limit_in_bytes: ${V1_UNLIMITED}`,
      );
    };

    it('ignores cgroup v1 unlimited sentinel values', () => {
      expectV1SentinelIgnored(16 * GB);
    });

    it('ignores cgroup v1 unlimited sentinel values when host total is unavailable', () => {
      expectV1SentinelIgnored(0);
    });

    // 【補足】'2048garbage' を parseInt のように先頭だけ読んで 2048 バイトと解釈すると誤判定になるため、
    // 数値として不正な値は丸ごと無視することを検証する。
    it('ignores malformed cgroup limits without partially parsing them', () => {
      withLimits(16 * GB, '2048garbage');

      expect(levelAt(1200 * MB)).toBe('normal'); // 1.2/16 = 0.073 < 0.50
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        'Ignoring non-numeric cgroup memory limit from ' +
          '/sys/fs/cgroup/memory.max: 2048garbage',
      );
      expect(mockDebugLogger.info).toHaveBeenCalledWith(
        'Using host memory limit: 16384 MiB',
      );
    });

    // 【補足】cgroup ファイルが存在しない（非コンテナ環境や macOS など）場合は debug ログを出して
    // ホスト総メモリにフォールバックする。
    it('logs cgroup read failures before falling back to host memory', () => {
      withLimits(16 * GB, undefined);

      expect(levelAt(1200 * MB)).toBe('normal');
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Failed to read cgroup memory limit from /sys/fs/cgroup/memory.max: ' +
          'ENOENT',
      );
      expect(mockDebugLogger.info).toHaveBeenCalledWith(
        'Using host memory limit: 16384 MiB',
      );
    });

    // 【補足】0・負数・非現実的に小さい値（1 バイトなど）の cgroup 上限は無視し、
    // それぞれ区別できる警告文を出すことを検証する。
    it.each([
      ['logs out-of-range cgroup limits distinctly', '0', 'out-of-range'],
      ['ignores negative cgroup limits as out-of-range', '-1', 'out-of-range'],
      [
        'ignores unrealistically small cgroup limits',
        '1',
        'unrealistically small',
      ],
    ])('%s', (_title, limit, kind) => {
      withLimits(16 * GB, limit);

      expect(levelAt(1200 * MB)).toBe('normal'); // 1.2/16 = 0.073 < 0.50
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        `Ignoring ${kind} cgroup memory limit from ` +
          `/sys/fs/cgroup/memory.max: ${limit}`,
      );
    });

    // 【補足】cgroup 上限がホスト総メモリより大きい場合は、実際には総メモリが先に尽きるので
    // 小さい方（ホスト総メモリ）を使う。
    it('ignores safe cgroup limits above host total memory', () => {
      withLimits(16 * GB, String(32 * GB));

      expect(levelAt(1200 * MB)).toBe('normal'); // 1.2/16 = 0.073 < 0.50
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Ignoring cgroup memory limit above host total from ' +
          '/sys/fs/cgroup/memory.max: 34359738368',
      );
    });

    // 【補足】以下 3 件は V8 ヒープ側の判定。ヒープ上限 0 のときは無視（0 除算回避）、
    // ヒープ上限はチェックのたびに取り直す（V8 が上限を後から広げることがあるため）、
    // RSS に余裕があってもヒープ比率が高ければ逼迫と判定する、をそれぞれ検証する。
    it('does not treat heap usage as pressure when V8 heap limit is zero', () => {
      setHeapSizeLimit(0);
      withLimits(16 * GB, 'max');

      expect(levelAt(512 * MB, 12 * GB)).toBe('normal');
    });

    it('refreshes the V8 heap limit for each pressure check', () => {
      setHeapSizeLimit(GB); // 1 GB at construction （生成時は 1 GB）
      withLimits(64 * GB, 'max'); // 64 GB

      setHeapSizeLimit(4 * GB); // V8 grew the limit later （後から V8 が上限を広げた）
      expect(levelAt(512 * MB, 800 * MB)).toBe('normal');
    });

    it('uses V8 heap pressure even when RSS is low versus system memory', () => {
      setHeapSizeLimit(2 * GB); // 2 GB
      withLimits(64 * GB, 'max'); // 64 GB

      expect(levelAt(512 * MB, 1200 * MB)).toBe('soft'); // heap 1.2/2 = 0.586
    });
  });

  // 【補足】scheduleCheck() は複数ツールが同時に完了したときにチェックを 1 回にまとめる。
  // 3 回連続で呼んでもクリーンアップ（キャッシュ追い出し）が 1 回しか起きないことを確認する。
  describe('scheduleCheck', () => {
    it('only schedules one check per microtask round', async () => {
      setOsTotalmem(16 * GB);
      const evictSpy = vi.fn().mockReturnValue(0);
      const monitor = cacheMonitor({ evictNotAccessedSince: evictSpy });

      // Soft pressure should call evictNotAccessedSince(60).
      // soft 逼迫なら evictNotAccessedSince(60) が呼ばれるはず。
      vi.spyOn(process, 'memoryUsage').mockReturnValue({
        rss: 9 * GB, // 9/16 = 0.5625 >= 0.50: soft
        heapTotal: 0,
        heapUsed: 0,
        external: 0,
        arrayBuffers: 0,
      });

      // Three rapid calls should be merged into one pending check.
      // 立て続けの 3 回の呼び出しは、保留中の 1 回のチェックにまとめられるはず。
      monitor.scheduleCheck();
      monitor.scheduleCheck();
      monitor.scheduleCheck();

      // Drain microtasks so the queued callback runs.
      // キューに入ったコールバックが実行されるよう、マイクロタスクを消化する。
      await new Promise<void>((resolve) => queueMicrotask(() => resolve()));
      await new Promise<void>((resolve) => queueMicrotask(() => resolve()));

      // Verify evictNotAccessedSince was called exactly once (not 3x).
      // evictNotAccessedSince がちょうど 1 回（3 回ではなく）呼ばれたことを確認する。
      expect(evictSpy).toHaveBeenCalledTimes(1);

      vi.restoreAllMocks();
    });
  });

  // 【補足】performCheck() がレベルに応じたクリーンアップを実行する流れのテスト。
  // レベルと手順の対応（memoryPressureMonitor.ts の recommendCleanup）:
  //   soft     → 60 分アクセスの無いキャッシュを追い出す
  //   hard     → 30 分アクセスの無いキャッシュ追い出し + 履歴圧縮 + ファイルキャッシュのローカル分を破棄
  //   critical → hard と同様 +（有効なら）明示的 GC
  // あわせて、実行中に別のチェックが来たときのキューイング、クールダウン、
  // 効果が無かった/失敗したときのカウントとイベント発行を検証する。
  describe('performCheck with cleanup', () => {
    beforeEach(() => {
      setOsTotalmem(16 * GB);
    });

    /** dropEntries and evictNotAccessedSince (returning 0) as spies. （dropEntries と evictNotAccessedSince（0 を返す）をスパイにしたモニターを作る。） */
    const spiedMonitor = (cleanupCooldownMs: number) => {
      const clearSpy = vi.fn();
      const evictSpy = vi.fn().mockReturnValue(0);
      const monitor = cacheMonitor(
        { dropEntries: clearSpy, evictNotAccessedSince: evictSpy },
        { cleanupCooldownMs },
      );
      return { monitor, clearSpy, evictSpy };
    };

    // 【補足】指定 RSS でチェックし、「何分アクセスの無いエントリを追い出すか」の引数を検証するヘルパー。
    const expectEvictionAt = (rss: number, minutes: number) => {
      const evictSpy = vi.fn().mockReturnValue(5);
      const monitor = cacheMonitor({ evictNotAccessedSince: evictSpy });

      setMemUsage(rss);
      monitor.performCheck();
      expect(evictSpy).toHaveBeenCalledWith(minutes);
    };

    it('calls evictNotAccessedSince on soft pressure', () => {
      expectEvictionAt(9 * GB, 60); // 9/16 = 0.5625 >= 0.50: soft
    });

    it('calls evictNotAccessedSince on hard pressure', () => {
      expectEvictionAt(11 * GB, 30); // 11/16 = 0.6875 >= 0.65: hard
    });

    // 【補足】critical でも FileReadCache.clear()（全消去）ではなく dropEntries() を使うことを検証する。
    // 【推測】clear() まで呼ぶと読み込み履歴（モデルがすでに読んだファイルの記録）も消え、
    // 「未読ファイルの編集」扱いになるなど、他機能に影響するため。
    it('drops local entries without clearing remote reads on critical pressure', async () => {
      const clearSpy = vi.fn();
      const clearHistory = vi.fn();
      const monitor = cacheMonitor({
        clear: clearHistory,
        dropEntries: clearSpy,
        evictNotAccessedSince: vi.fn(),
      });

      await checkAt(monitor, 14 * GB); // 14/16 = 0.875 >= 0.80: critical （critical になる）
      expect(clearSpy).toHaveBeenCalled();
      expect(clearHistory).not.toHaveBeenCalled();
    });

    // 【補足】soft のクリーンアップ実行中に critical へ悪化した場合、より強いクリーンアップは
    // 即座には走らずキューに入り、soft の完了後に実行されることを検証する。
    // （クールダウン 60 秒でも、より強いレベルへの昇格はブロックされない。）
    it('runs escalated critical cleanup after lower cleanup finishes', async () => {
      const { monitor, clearSpy, evictSpy } = spiedMonitor(60_000);

      setMemUsage(9 * GB); // soft pressure （soft の逼迫）
      monitor.performCheck();
      expect(evictSpy).toHaveBeenCalledWith(60);

      setMemUsage(14 * GB); // escalates to critical （critical に悪化）
      monitor.performCheck();
      expect(clearSpy).not.toHaveBeenCalled();

      await drainCleanupMeasurement();
      expect(clearSpy).toHaveBeenCalledTimes(1);
    });

    // 【補足】キューは 1 枠だけ。soft 実行中に critical → hard の順で推奨が来た場合、
    // 後から来た弱い hard で上書きせず、最も強い critical を保持することを検証する。
    // mockReturnValueOnce は呼び出し 1 回ごとに異なる戻り値を返す設定。
    it('keeps the strongest queued cleanup while cleanup is in progress', async () => {
      const { monitor, clearSpy, evictSpy } = spiedMonitor(60_000);
      vi.spyOn(monitor, 'getPressureLevel')
        .mockReturnValueOnce('soft')
        .mockReturnValueOnce('critical')
        .mockReturnValueOnce('hard');

      monitor.performCheck();
      monitor.performCheck();
      monitor.performCheck();
      await drainCleanupMeasurement();

      expect(clearSpy).toHaveBeenCalledTimes(1);
      // critical steps now include evict_cold_cache (30 min) before clear_file_cache
      // critical の手順では clear_file_cache の前に evict_cold_cache（30 分）も実行される
      expect(evictSpy).toHaveBeenCalledWith(60);
      expect(evictSpy).toHaveBeenCalledWith(30);
    });

    // 【補足】キューに critical が入った状態で resetForNewSession() が呼ばれたら、
    // 古いセッション向けのキューは破棄される（clearSpy が呼ばれない）。
    // その後の新しいチェックでは通常どおり critical クリーンアップが走ることも確認する。
    it('cancels queued cleanup when the session is reset', async () => {
      const { monitor, clearSpy, evictSpy } = spiedMonitor(60_000);
      vi.spyOn(monitor, 'getPressureLevel')
        .mockReturnValueOnce('soft')
        .mockReturnValueOnce('critical')
        .mockReturnValue('critical');
      setMemUsage(14 * GB);

      monitor.performCheck();
      monitor.performCheck();
      monitor.resetForNewSession();
      await drainCleanupMeasurement();

      expect(evictSpy).toHaveBeenCalledWith(60);
      expect(clearSpy).not.toHaveBeenCalled();

      await runChecks(monitor);
      expect(clearSpy).toHaveBeenCalledTimes(1);
    });

    // 【補足】同じレベルのクリーンアップはクールダウン（ここでは 60 秒）内に繰り返さない。
    // 毎ツール実行後に同じ処理を繰り返して CPU を浪費するのを防ぐ。
    it('blocks same-level cleanup within the cooldown window', async () => {
      const { monitor, evictSpy } = spiedMonitor(60_000);

      setMemUsage(9 * GB); // soft pressure （soft の逼迫）
      await runChecks(monitor, 2);

      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(evictSpy).toHaveBeenCalledWith(60);
    });

    // 【補足】「RSS が下がらなかった（効果が無かった）」ことと「例外で失敗した」ことは区別する。
    // 前者は ineffective（無効）としてカウントし、failure（失敗）にはしない。
    it('does not count successful cleanup as a failure when RSS does not drop', async () => {
      const monitor = createMonitor();
      const cleanupFailed = listen(monitor, 'memory-cleanup-failed');

      setMemUsage(9 * GB); // soft pressure, unchanged RSS （soft 逼迫、RSS は変化なし）
      await runChecks(monitor, 3);

      expect(monitor.getConsecutiveFailures()).toBe(0);
      expect(cleanupFailed).not.toHaveBeenCalled();
    });

    // 【補足】効果の無いクリーンアップが続いたときの 'memory-cleanup-ineffective' イベントの間引きを検証する。
    // 発行タイミングは連続 3 回目・10 回目・以降 20 回ごと（shouldEmitRepeatedDiagnostic）なので、
    // 3 回 → 1 件、10 回 → 2 件、20 回 → 3 件となる。リスナー（UI 通知など）が溢れないようにするため。
    it.each([
      ['emits a diagnostic event after repeated ineffective cleanups', 3, 1],
      ['throttles diagnostic events for continued ineffective cleanup', 10, 2],
      [
        'emits repeated ineffective cleanup diagnostics at the long interval',
        20,
        3,
      ],
    ])('%s', async (_title, checks, events) => {
      const monitor = createMonitor();
      const cleanupIneffective = listen(monitor, 'memory-cleanup-ineffective');

      setMemUsage(9 * GB); // soft pressure, unchanged RSS （soft 逼迫、RSS は変化なし）
      await runChecks(monitor, checks);

      expect(cleanupIneffective).toHaveBeenCalledTimes(events);
      expect(cleanupIneffective).toHaveBeenLastCalledWith(
        expect.objectContaining({
          consecutiveIneffectiveCleanups: checks,
          freedRatio: 0,
        }),
      );
    });

    // 【補足】aggressive（critical 用）クリーンアップが 3 回連続で効果なしだった後は、
    // クールダウンが基本値 1 秒 × 2^(3-2) = 2 秒に延びる（指数バックオフ）ことを検証する。
    // 手順: 1 秒ずつ時計を進めて 3 回実行 → 時計を進めずに 4 回目（ブロック）→
    // さらに 1 秒進めて合計 2 秒経過後の 5 回目（実行される）。
    it('backs off repeated ineffective aggressive cleanup', async () => {
      let now = 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const clearSpy = vi.fn();
      const monitor = cacheMonitor(
        { dropEntries: clearSpy, evictNotAccessedSince: vi.fn() },
        { cleanupCooldownMs: 1_000 },
      );

      setMemUsage(14 * GB); // critical, unchanged RSS （critical、RSS は変化なし）

      for (let i = 0; i < 3; i++) {
        await runChecks(monitor);
        now += 1_000;
      }

      expect(clearSpy).toHaveBeenCalledTimes(3);

      await runChecks(monitor);
      expect(clearSpy).toHaveBeenCalledTimes(3);

      now += 1_000;
      await runChecks(monitor);
      expect(clearSpy).toHaveBeenCalledTimes(4);
    });

    // 【補足】soft クリーンアップの効果測定（前後の RSS 差）を済ませてから、キューに入った critical を
    // 実行することを検証する。evict で RSS が 9→8 GB になるので、light の解放量は 1 GB
    // （1073741824 バイト）とログに出るはず。critical の効果が soft の結果に混ざると測定が狂う。
    it('measures a cleanup before running a queued escalation', async () => {
      let rss = 9 * GB;
      vi.spyOn(process, 'memoryUsage').mockImplementation(() =>
        createMemUsage(rss),
      );

      const evictSpy = vi.fn(() => {
        rss = 8 * GB;
        return 0;
      });
      const clearSpy = vi.fn(() => {
        rss = 4 * GB;
      });
      const monitor = cacheMonitor(
        { dropEntries: clearSpy, evictNotAccessedSince: evictSpy },
        { cleanupCooldownMs: 60_000 },
      );
      vi.spyOn(monitor, 'getPressureLevel')
        .mockReturnValueOnce('soft')
        .mockReturnValueOnce('critical');

      monitor.performCheck();
      monitor.performCheck();
      await drainCleanupMeasurement();

      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(mockDebugLogger.info).toHaveBeenCalledWith(
        expect.stringContaining(
          'Cleanup "light" completed; RSS delta 1073741824 bytes',
        ),
      );
    });

    // 【補足】3 回目の追い出しで RSS が下がる（効果あり）と、無効カウンタが 0 に戻ることを検証する。
    // その後 2 回効果なしが続いても合計 2 回なので、しきい値 3 に届かずイベントは出ない。
    it('resets ineffective cleanup count after an effective cleanup', async () => {
      let rss = 9 * GB;
      const evictSpy = vi.fn(() => {
        if (evictSpy.mock.calls.length === 3) {
          rss = 8 * GB;
        }
        return 0;
      });
      vi.spyOn(process, 'memoryUsage').mockImplementation(() =>
        createMemUsage(rss),
      );
      const monitor = cacheMonitor({ evictNotAccessedSince: evictSpy });
      const cleanupIneffective = listen(monitor, 'memory-cleanup-ineffective');

      for (let i = 0; i < 3; i++) {
        await runChecks(monitor);
        rss = 9 * GB;
      }
      await runChecks(monitor, 2);

      expect(cleanupIneffective).not.toHaveBeenCalled();
    });

    // 【補足】キューから取り出した critical（aggressive）クリーンアップが、開始時の RSS 計測で
    // 例外になった場合も、失敗としてカウント・ログされることを検証する（取りこぼし防止）。
    it('records queued cleanup startup failures', async () => {
      const { monitor } = spiedMonitor(60_000);
      vi.spyOn(monitor, 'getPressureLevel')
        .mockReturnValueOnce('soft')
        .mockReturnValueOnce('critical');
      // Call order: check1 sampling snapshot, light memBefore, check2
      // sampling snapshot, light memAfter, then the dequeued aggressive
      // cleanup's memBefore (the throw under test), then the RSS read in
      // recordCleanupFailure.
      //
      // 日本語
      // process.memoryUsage() の呼び出し順: チェック 1 のサンプリング用スナップショット、
      // light の memBefore、チェック 2 のサンプリング用スナップショット、light の memAfter、
      // 次にキューから取り出した aggressive クリーンアップの memBefore（ここで例外を投げるのが検証対象）、
      // 最後に recordCleanupFailure 内での RSS 読み取り。
      vi.spyOn(process, 'memoryUsage')
        .mockReturnValueOnce(createMemUsage(9 * GB))
        .mockReturnValueOnce(createMemUsage(8 * GB))
        .mockReturnValueOnce(createMemUsage(9 * GB))
        .mockReturnValueOnce(createMemUsage(8 * GB))
        .mockImplementationOnce(() => {
          throw new Error('queued RSS unavailable');
        })
        .mockReturnValueOnce(createMemUsage(8 * GB));

      monitor.performCheck();
      monitor.performCheck();
      await drainCleanupMeasurement();

      expect(monitor.getConsecutiveFailures()).toBe(1);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Cleanup "aggressive" failed: queued RSS unavailable; ' +
          'consecutive failures: 1',
      );
    });

    // 【補足】global.gc は Node を --expose-gc 付きで起動したときだけ存在する。
    // vi.stubGlobal でグローバル変数 gc を差し替え、無い場合は警告して他の手順は続行すること、
    // ある場合は 1 回呼ばれることを検証する。
    it('warns when explicit GC is requested but unavailable', async () => {
      vi.stubGlobal('gc', undefined);
      const clearSpy = vi.fn();
      const monitor = cacheMonitor(
        { dropEntries: clearSpy, evictNotAccessedSince: vi.fn() },
        { enableExplicitGC: true },
      );

      await checkAt(monitor, 14 * GB); // critical pressure （critical の逼迫）

      expect(clearSpy).toHaveBeenCalled();
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        'trigger_gc requested but global.gc is not available; ' +
          'start Node.js with --expose-gc',
      );
    });

    it('runs explicit GC when requested and available', async () => {
      const gcSpy = vi.fn();
      vi.stubGlobal('gc', gcSpy);
      const monitor = cacheMonitor(
        { evictNotAccessedSince: vi.fn() },
        { enableExplicitGC: true },
      );

      await checkAt(monitor, 14 * GB); // critical pressure （critical の逼迫）

      expect(gcSpy).toHaveBeenCalledTimes(1);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'global.gc() freed 0 bytes',
      );
    });

    // 【補足】クールダウン 0 でも、実行中のクリーンアップと同じ強さの推奨は重複実行もキューもされず
    // スキップされる（昇格のみがキューに入る）ことを検証する。await していないので 1 回目はまだ実行中。
    it('skips same-priority cleanup while another cleanup is in progress', () => {
      const { monitor, evictSpy } = spiedMonitor(0);

      setMemUsage(9 * GB); // soft pressure （soft の逼迫）
      monitor.performCheck();
      monitor.performCheck();

      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Cleanup already in progress, skipping',
      );
    });

    // 【補足】以下は「クリーンアップ手順が例外を投げた」失敗系のテスト群。
    // - 例外は連続失敗としてカウントされ、3 回目で 'memory-cleanup-failed' が 1 回発行される
    // - 1 回でも成功すれば連続失敗カウンタは 0 に戻る
    // - 失敗後の RSS 読み取りも失敗した場合、両方のエラーをログする
    // - 失敗イベントも 3・10・以降 20 回ごとに間引かれる
    // - リスナーが例外を投げても、未処理の Promise 拒否（unhandled rejection）にならない
    it('counts cleanup step exceptions as failures', async () => {
      const cleanupFailed = vi.fn();
      const monitor = await runFailingChecks(3, cleanupFailed);

      expect(monitor.getConsecutiveFailures()).toBe(3);
      expect(cleanupFailed).toHaveBeenCalledTimes(1);
      expect(cleanupFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          consecutiveFailures: 3,
          error: 'cache failure',
        }),
      );
    });

    it('resets consecutive failures after a successful cleanup', async () => {
      const evictSpy = throwingEvict();
      const monitor = cacheMonitor({ evictNotAccessedSince: evictSpy });

      await checkAt(monitor, 9 * GB); // soft pressure （soft の逼迫）
      expect(monitor.getConsecutiveFailures()).toBe(1);

      evictSpy.mockReturnValue(0);
      await runChecks(monitor);

      expect(monitor.getConsecutiveFailures()).toBe(0);
    });

    it('records cleanup failures when RSS cannot be read', async () => {
      const monitor = cacheMonitor({ evictNotAccessedSince: throwingEvict() });
      vi.spyOn(process, 'memoryUsage')
        .mockReturnValueOnce(createMemUsage(9 * GB))
        .mockReturnValueOnce(createMemUsage(9 * GB))
        .mockImplementationOnce(() => {
          throw new Error('RSS unavailable');
        });

      await runChecks(monitor);

      expect(monitor.getConsecutiveFailures()).toBe(1);
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Failed to read RSS after cleanup failure: RSS unavailable',
      );
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        'Cleanup "light" failed: cache failure; consecutive failures: 1',
      );
    });

    it('throttles repeated cleanup failure events after the threshold', async () => {
      const cleanupFailed = vi.fn();
      const monitor = await runFailingChecks(10, cleanupFailed);

      expect(monitor.getConsecutiveFailures()).toBe(10);
      expect(cleanupFailed).toHaveBeenCalledTimes(2);
      expect(cleanupFailed).toHaveBeenLastCalledWith(
        expect.objectContaining({
          consecutiveFailures: 10,
          error: 'cache failure',
        }),
      );
    });

    it('does not surface listener exceptions as cleanup promise rejections', async () => {
      const monitor = await runFailingChecks(3, () => {
        throw new Error('listener failure');
      });

      expect(monitor.getConsecutiveFailures()).toBe(3);
    });
  });

  // 【補足】hard / critical で実行される compact_history 手順のテスト。会話履歴中の古いツール結果を
  // microcompactHistory（microcompaction/microcompact.ts）で「クリア済み」のプレースホルダーに置き換え、
  // setHistory で書き戻すことでメモリを解放する。11 GB（11/16 = 0.6875 → hard）で発火させる。
  // 【注意: 実装との差異】最初の 3 件のテストは 10 GB で「hard pressure」とコメントしているが、
  // 10/16 = 0.625 は既定の hard 閾値 0.65 未満なので実際は soft 判定になり、soft の手順
  // （evict_stale_cache のみ）には compact_history が含まれない。そのためこの 3 件は
  // 履歴圧縮処理そのものを通らずに合格している（setHistory が呼ばれない／失敗 0 という結果は同じ）。
  describe('compact_history step', () => {
    // 【補足】LLM クライアントが未初期化なら履歴に触れない（setHistory を呼ばない）ことを確認する意図のテスト。
    it('skips compaction when client is not initialized', async () => {
      const setHistory = vi.fn();
      const monitor = createMonitor({
        llmClient: chatClient(setHistory, [{ role: 'user' }], {
          initialized: false,
          full: () => [{ role: 'user' }],
        }),
      });

      await checkAt(monitor, 10 * GB); // hard pressure （hard 逼迫 ※上記の注意を参照）

      expect(setHistory).not.toHaveBeenCalled();
    });

    it('runs compaction step without errors when client is initialized', async () => {
      const setHistory = vi.fn();
      const originalHistory = [{ role: 'user', parts: [{ text: 'hello' }] }];
      const monitor = createMonitor({
        llmClient: chatClient(setHistory, originalHistory, {
          full: () => [...originalHistory],
        }),
      });

      await checkAt(monitor, 10 * GB); // hard pressure （hard 逼迫 ※上記の注意を参照）

      // The step ran without errors — no crash, no failure count
      // 手順はエラーなく実行された ― クラッシュも失敗カウントも無い
      expect(monitor.getConsecutiveFailures()).toBe(0);
    });

    // 【補足】空の履歴なら圧縮対象が無いので setHistory を呼ばないことを確認する意図のテスト。
    it('handles empty history without errors', async () => {
      const setHistory = vi.fn();
      const monitor = createMonitor({
        llmClient: chatClient(setHistory, [], { full: () => [] }),
      });

      await checkAt(monitor, 10 * GB); // hard pressure （hard 逼迫 ※上記の注意を参照）

      expect(setHistory).not.toHaveBeenCalled();
    });

    // 【補足】getChat() が例外を投げても compact_history 内で捕捉され、失敗カウントにならないことを検証する。
    it('handles exceptions during compaction gracefully', async () => {
      const monitor = createMonitor({
        llmClient: {
          isInitialized: () => true,
          getChat: () => {
            throw new Error('chat unavailable');
          },
        },
      });

      await checkAt(monitor, 11 * GB); // 11/16 = 0.6875 >= 0.65: hard pressure （hard の逼迫になる）

      // compact_history error is caught and logged without propagating,
      // so subsequent cleanup steps (like trigger_gc) can still run.
      //
      // 日本語
      // compact_history のエラーは捕捉されてログに出るだけで伝播しないので、
      // 後続のクリーンアップ手順（trigger_gc など）も引き続き実行できる。
      expect(monitor.getConsecutiveFailures()).toBe(0);
    });

    // 【補足】getLlmClient() が null（クライアント未生成）でも安全にスキップすることを検証する。
    it('handles getLlmClient returning null', async () => {
      const setHistory = vi.fn();
      const monitor = createMonitor({ llmClient: null });

      await checkAt(monitor, 11 * GB); // 11/16 = 0.6875 >= 0.65: hard pressure （hard の逼迫になる）

      expect(setHistory).not.toHaveBeenCalled();
    });

    // 【補足】実際に履歴圧縮が行われるケースの総合テスト。確認していること:
    // 1. 圧縮が起きたら setHistory で書き戻し、FileReadCache.clear() も呼ぶ
    //    （【推測】古い read_file 結果が履歴から消えたので「読み込み済み」記録も無効化する）
    // 2. setHistory の第 2 引数に「完了済みツール呼び出し ID」（call_1, goal-end）がそのまま渡る
    // 3. 古いツール結果はエントリごと削除されず、出力が MICROCOMPACT_CLEARED_MESSAGE に置き換わる
    //    （元オブジェクトは変更せず新しいオブジェクトを作り、functionResponse.id は保つ）
    // 4. .qwen/team-memory/ 配下のメモリファイルを読んだ結果（call_0）は消さずに残す
    it('compacts history and clears fileReadCache when meta is non-null', async () => {
      const setHistory = vi.fn();
      const clearCache = vi.fn();
      // Build history with 7 read_file tool results (keep=5, so 2 get cleared)
      // read_file のツール結果を 7 件持つ履歴を作る（keep=5 なので 2 件がクリアされる）
      const toolHistory: Content[] = [];
      for (let i = 0; i < 7; i++) {
        const filePath =
          i === 0
            ? '/mock/project/.qwen/team-memory/feedback/testing.md'
            : `/f${i}.ts`;
        toolHistory.push(
          content(
            'model',
            fnCall('read_file', { file_path: filePath }, `call_${i}`),
          ),
          content('user', {
            functionResponse: {
              name: 'read_file',
              id: `call_${i}`,
              response: { output: `content of f${i}` },
            },
          }),
        );
      }
      toolHistory.push(
        content('model', fnCall('update_goal', undefined, 'goal-end')),
        content('user', fnResponse('update_goal', {}, 'goal-end')),
      );
      // Default clearContextOnIdle: keep 5 tool results.
      // 既定の clearContextOnIdle: ツール結果を 5 件残す。
      const monitor = createMonitor({
        llmClient: chatClient(setHistory, toolHistory, {
          completed: ['call_1', 'goal-end'],
        }),
        fileReadCache: { clear: clearCache },
      });

      await checkAt(monitor, 11 * GB); // 11/16 = 0.6875 >= 0.65: hard pressure （hard の逼迫になる）

      expect(setHistory).toHaveBeenCalled();
      expect(clearCache).toHaveBeenCalled();
      const compacted = setHistory.mock.calls[0][0] as Content[];
      expect(setHistory.mock.calls[0][1]).toEqual(['call_1', 'goal-end']);
      expect(compacted.at(-1)?.parts?.[0]?.functionResponse?.id).toBe(
        'goal-end',
      );
      // microcompactHistory blanks old tool responses with a cleared message
      // rather than removing entries — verify some were blanked.
      //
      // 日本語
      // microcompactHistory は古いツール応答のエントリを削除せず、クリア済みメッセージで
      // 中身を空にする ― いくつかが空にされたことを確認する。
      // 【補足】エントリを削除すると functionCall と functionResponse の対応が崩れ、
      // API がエラーを返すため、中身だけ差し替える。
      const blankedResponses = compacted.filter((entry) =>
        entry.parts?.some(
          (p) =>
            p.functionResponse?.response?.['output'] ===
            MICROCOMPACT_CLEARED_MESSAGE,
        ),
      );
      expect(blankedResponses.length).toBeGreaterThan(0);
      for (const entry of blankedResponses) {
        const index = compacted.indexOf(entry);
        expect(entry).not.toBe(toolHistory[index]);
        expect(entry.parts?.[0]?.functionResponse?.id).toBe(
          toolHistory[index].parts?.[0]?.functionResponse?.id,
        );
      }
      expect(
        blankedResponses
          .flatMap((entry) => entry.parts ?? [])
          .map((part) => part.functionResponse?.id),
      ).toContain('call_1');
      const memoryResult = compacted
        .flatMap((entry) => entry.parts ?? [])
        .find((part) => part.functionResponse?.id === 'call_0');
      expect(memoryResult?.functionResponse?.response?.['output']).toBe(
        'content of f0',
      );
    });

    // 【補足】search_memory（mode: 'fetch'）の結果が圧縮で消えた場合、どのメモリ本文（ref と version）が
    // 履歴から追い出されたかを MemoryManager.markMemoryBodiesEvictedFromHistory() に通知することを検証する。
    // 7 件中 古い 2 件（project:0.md, project:1.md）が対象。mtimeMs には結果の version が入る。
    // 【推測】メモリ管理側が「この本文はもうモデルのコンテキストに無い」と判断し、再取得を許可するため。
    it('forwards evicted search_memory bodies to the memory manager', async () => {
      const markMemoryBodiesEvictedFromHistory = vi.fn();
      const toolHistory: Content[] = [];
      for (let index = 0; index < 7; index += 1) {
        const callId = `memory_${index}`;
        toolHistory.push(
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: callId,
                  name: 'search_memory',
                  args: { mode: 'fetch', refs: [`project:${index}.md`] },
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: 'search_memory',
                  response: {
                    output: JSON.stringify({
                      mode: 'fetch',
                      results: [
                        {
                          ref: `project:${index}.md`,
                          version: index + 1,
                          content: `memory body ${index}`,
                          range: { start: 0, end: 13, total: 13 },
                        },
                      ],
                    }),
                  },
                },
              },
            ],
          },
        );
      }
      const config = createMockConfig({
        llmClient: {
          isInitialized: () => true,
          getChat: () => ({
            getHistoryShallow: () => toolHistory,
            setHistory: vi.fn(),
            getCompletedToolCallIds: () => [],
          }),
        },
      });
      vi.spyOn(config, 'getMemoryManager').mockReturnValue({
        markMemoryBodiesEvictedFromHistory,
      } as unknown as ReturnType<Config['getMemoryManager']>);
      const monitor = new MemoryPressureMonitor(config, {
        ...DEFAULT_PRESSURE_CONFIG,
        cleanupCooldownMs: 0,
      });

      setMemUsage(11 * 1024 * 1024 * 1024);
      monitor.performCheck();
      await drainCleanupMeasurement();

      expect(markMemoryBodiesEvictedFromHistory).toHaveBeenCalledWith([
        { memoryRef: 'project:0.md', mtimeMs: 1 },
        { memoryRef: 'project:1.md', mtimeMs: 2 },
      ]);
    });

    // 【補足】追い出された search_memory の出力が JSON として壊れている（途中で切り詰められた等）と、
    // どの本文が消えたか特定できない。その場合は個別通知ではなく
    // markAllMemoryBodiesEvictedFromHistory()（全件追い出し扱い）にフォールバックすることを検証する。
    it('falls back to the blanket wipe when an evicted memory body is unresolved', async () => {
      const markMemoryBodiesEvictedFromHistory = vi.fn();
      const markAllMemoryBodiesEvictedFromHistory = vi.fn();
      const toolHistory: Content[] = [];
      for (let index = 0; index < 7; index += 1) {
        const callId = `memory_${index}`;
        toolHistory.push(
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: callId,
                  name: 'search_memory',
                  args: { mode: 'fetch', refs: [`project:${index}.md`] },
                },
              },
            ],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: 'search_memory',
                  response: {
                    // Unparseable output (e.g. scheduler-truncated): the body
                    // refs cannot be recovered, so the eviction is unresolved.
                    // 解析できない出力（例: スケジューラーによる切り詰め）。本文の ref を
                    // 復元できないため、追い出しは「未解決」になる。
                    output: '{"mode":"fetch","results":[{"ref":"project:0.md"',
                  },
                },
              },
            ],
          },
        );
      }
      const config = createMockConfig({
        llmClient: {
          isInitialized: () => true,
          getChat: () => ({
            getHistoryShallow: () => toolHistory,
            setHistory: vi.fn(),
            getCompletedToolCallIds: () => [],
          }),
        },
      });
      vi.spyOn(config, 'getMemoryManager').mockReturnValue({
        markMemoryBodiesEvictedFromHistory,
        markAllMemoryBodiesEvictedFromHistory,
      } as unknown as ReturnType<Config['getMemoryManager']>);
      const monitor = new MemoryPressureMonitor(config, {
        ...DEFAULT_PRESSURE_CONFIG,
        cleanupCooldownMs: 0,
      });

      setMemUsage(11 * 1024 * 1024 * 1024);
      monitor.performCheck();
      await drainCleanupMeasurement();

      expect(markAllMemoryBodiesEvictedFromHistory).toHaveBeenCalledTimes(1);
      expect(markMemoryBodiesEvictedFromHistory).not.toHaveBeenCalled();
    });

    // 7 tool results, keep=5. A positive threshold is overridden to 0 and
    // an unset one defaults to 0, so compaction runs; a negative one (-1)
    // is preserved and microcompactHistory skips compaction.
    //
    // 日本語
    // ツール結果 7 件、keep=5。正の閾値は 0 に上書きされ、未設定も既定で 0 になるので圧縮が走る。
    // 負の値（-1）はそのまま維持され、microcompactHistory は圧縮をスキップする。
    // 【補足】toolResultsThresholdMinutes は本来「アイドル何分後に古い結果を消すか」の設定。
    // メモリ逼迫時は時間を待たず即時に消したいので 0 にするが、-1 は「機能を無効化」という
    // ユーザーの明示的な意思なので尊重する。
    it.each([
      ['overrides positive toolResultsThresholdMinutes to 0', 60, true],
      [
        'preserves negative toolResultsThresholdMinutes (-1), skipping compaction',
        -1,
        false,
      ],
      ['defaults undefined toolResultsThresholdMinutes to 0', undefined, true],
    ])('%s', async (_title, threshold, compacts) => {
      const setHistory = vi.fn();
      const monitor = createMonitor({
        llmClient: chatClient(setHistory, readFileHistory()),
        clearContextOnIdle:
          threshold === undefined
            ? undefined
            : {
                clearContextMinutes: 60,
                toolResultsNumToKeep: 5,
                toolResultsThresholdMinutes: threshold,
              },
      });

      await checkAt(monitor, 11 * GB);

      if (compacts) expect(setHistory).toHaveBeenCalled();
      else expect(setHistory).not.toHaveBeenCalled();
    });
  });

  // 【補足】連続失敗カウンタの公開 API。初期値 0、resetConsecutiveFailures() で 0 に戻ること、
  // さらにリセットで「効果なし」カウンタも 0 に戻る（2 回 + リセット + 3 回 → 3 回目で初めてイベント）ことを検証する。
  describe('getConsecutiveFailures', () => {
    it('starts at zero', () => {
      setOsTotalmem(16 * GB);
      const monitor = new MemoryPressureMonitor(createMockConfig());
      expect(monitor.getConsecutiveFailures()).toBe(0);
    });

    it('can reset consecutive failures', async () => {
      setOsTotalmem(16 * GB);
      const monitor = await runFailingChecks(1);

      expect(monitor.getConsecutiveFailures()).toBe(1);
      monitor.resetConsecutiveFailures();
      expect(monitor.getConsecutiveFailures()).toBe(0);
    });

    it('can reset ineffective cleanup diagnostics', async () => {
      setOsTotalmem(16 * GB);
      const monitor = createMonitor();
      const cleanupIneffective = listen(monitor, 'memory-cleanup-ineffective');

      setMemUsage(9 * GB);
      await runChecks(monitor, 2);
      monitor.resetConsecutiveFailures();
      await runChecks(monitor, 3);

      expect(cleanupIneffective).toHaveBeenCalledTimes(1);
      expect(cleanupIneffective).toHaveBeenCalledWith(
        expect.objectContaining({
          consecutiveIneffectiveCleanups: 3,
        }),
      );
    });
  });

  // 【補足】明示的 GC（global.gc()）は全スレッドを止める重い処理なので、
  // critical かつ enableExplicitGC: true のときだけ実行されることを保証するテスト群。
  describe('global.gc() safety guards', () => {
    const gcMonitor = (enableExplicitGC: boolean) =>
      cacheMonitor({ evictNotAccessedSince: vi.fn() }, { enableExplicitGC });

    it('should not include trigger_gc in soft or hard pressure tiers', () => {
      const monitor = gcMonitor(true);

      // Soft pressure — should NOT trigger GC
      // soft 逼迫 ― GC は実行されないはず
      setMemUsage(9 * GB); // 9/16 = 0.5625 >= 0.5 soft
      monitor.performCheck();
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('global.gc()'),
      );

      // Reset for next check
      // 次のチェックに備えてリセット
      mockDebugLogger.debug.mockClear();

      // Hard pressure — should NOT trigger GC
      // hard 逼迫 ― GC は実行されないはず
      setMemUsage(11 * GB); // 11/16 = 0.6875 >= 0.65 hard
      monitor.performCheck();
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('global.gc()'),
      );
    });

    it('global.gc() is only called under critical pressure with enableExplicitGC: true', async () => {
      const gcSpy = vi.fn();
      vi.stubGlobal('gc', gcSpy);
      const monitor = gcMonitor(true);

      // Soft pressure — GC should NOT be called
      // soft 逼迫 ― GC は呼ばれないはず
      await checkAt(monitor, 9 * GB); // 9/16 = 0.5625 >= 0.5 soft
      expect(gcSpy).not.toHaveBeenCalled();

      gcSpy.mockClear();

      // Hard pressure — GC should NOT be called
      // hard 逼迫 ― GC は呼ばれないはず
      await checkAt(monitor, 11 * GB); // 11/16 = 0.6875 >= 0.65 hard
      expect(gcSpy).not.toHaveBeenCalled();

      gcSpy.mockClear();

      // Critical pressure — GC SHOULD be called exactly once
      // critical 逼迫 ― GC がちょうど 1 回呼ばれるはず
      await checkAt(monitor, 14 * GB); // 14/16 = 0.875 >= 0.8 critical （critical になる）
      expect(gcSpy).toHaveBeenCalledTimes(1);
    });

    it('global.gc() is never called when enableExplicitGC is false', async () => {
      const gcSpy = vi.fn();
      vi.stubGlobal('gc', gcSpy);
      const monitor = gcMonitor(false);

      // Critical pressure — GC should NOT be called
      // critical 逼迫でも ― 設定が無効なら GC は呼ばれないはず
      await checkAt(monitor, 14 * GB);
      expect(gcSpy).not.toHaveBeenCalled();
    });
  });

  // 【補足】毎回のチェックで行う実行時サンプリング（RSS・ヒープ・CPU 使用率の記録）のテスト。
  // サンプルはリングバッファに溜められて診断ダンプに渡され、性能監視（OpenTelemetry メトリクス）が
  // 有効なときはテレメトリにも記録される。サンプリング失敗がチェック全体を壊さないことも確認する。
  describe('runtime sampling and telemetry', () => {
    beforeEach(() => {
      setOsTotalmem(16 * GB);
      mockIsPerformanceMonitoringActive.mockReturnValue(false);
      mockRecordMemoryUsage.mockClear();
      mockRecordCpuUsage.mockClear();
    });

    it('reports memory and CPU metrics when performance monitoring is active', () => {
      mockIsPerformanceMonitoringActive.mockReturnValue(true);
      const rss = 4 * GB; // 4/16 = 0.25: normal, no cleanup （normal なのでクリーンアップは走らない）
      const heapUsed = 256 * MB;
      setMemUsage(rss, heapUsed);
      const monitor = new MemoryPressureMonitor(createMockConfig());

      monitor.performCheck();

      expect(mockRecordMemoryUsage).toHaveBeenCalledTimes(2);
      expect(mockRecordMemoryUsage).toHaveBeenCalledWith(
        expect.anything(),
        rss,
        { memory_type: MemoryMetricType.RSS },
      );
      expect(mockRecordMemoryUsage).toHaveBeenCalledWith(
        expect.anything(),
        heapUsed,
        { memory_type: MemoryMetricType.HEAP_USED },
      );
      expect(mockRecordCpuUsage).toHaveBeenCalledTimes(1);
      expect(mockRecordCpuUsage).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Number),
        {},
      );
    });

    it('does not report metrics when performance monitoring is inactive', () => {
      setMemUsage(4 * GB);
      const monitor = new MemoryPressureMonitor(createMockConfig());

      monitor.performCheck();

      expect(mockRecordMemoryUsage).not.toHaveBeenCalled();
      expect(mockRecordCpuUsage).not.toHaveBeenCalled();
    });

    it('does not throw and skips metric reporting when memory usage cannot be read', () => {
      mockIsPerformanceMonitoringActive.mockReturnValue(true);
      vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
        throw new Error('memory API unavailable');
      });
      const monitor = new MemoryPressureMonitor(createMockConfig());

      expect(() => monitor.performCheck()).not.toThrow();
      expect(mockRecordMemoryUsage).not.toHaveBeenCalled();
      expect(mockRecordCpuUsage).not.toHaveBeenCalled();
      // readMemoryUsage() logs the failure once; getPressureLevel() must be
      // skipped (mem is undefined) so it doesn't fire a second failing syscall
      // and log the same error twice on this cycle.
      //
      // 日本語
      // readMemoryUsage() が失敗を 1 回ログに出す。getPressureLevel() は（mem が undefined なので）
      // スキップされなければならない。そうしないと失敗するシステムコールを再度呼び、
      // このサイクルで同じエラーを 2 回ログに出してしまう。
      expect(mockDebugLogger.error).toHaveBeenCalledTimes(1);
    });

    it('logs first sampling failure at error level and subsequent ones at debug', () => {
      // Make the OTel recording path throw so the sampling try/catch fires.
      // サンプリングの try/catch が働くよう、OTel（OpenTelemetry）への記録処理で例外を投げさせる。
      mockIsPerformanceMonitoringActive.mockReturnValue(true);
      mockRecordMemoryUsage.mockImplementation(() => {
        throw new Error('OTel export failed');
      });
      setMemUsage(4 * GB); // normal pressure, no cleanup （normal、クリーンアップなし）

      const monitor = new MemoryPressureMonitor(createMockConfig());
      mockDebugLogger.error.mockClear();
      mockDebugLogger.debug.mockClear();

      // First failure: should log at error level
      // 1 回目の失敗: error レベルでログに出るはず
      monitor.performCheck();
      expect(mockDebugLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Runtime sampling failed'),
      );
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('Runtime sampling failed'),
      );

      mockDebugLogger.error.mockClear();
      mockDebugLogger.debug.mockClear();

      // Second failure: should log at debug level (not error)
      // 2 回目の失敗: （error ではなく）debug レベルでログに出るはず
      monitor.performCheck();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining('Runtime sampling failed'),
      );
      expect(mockDebugLogger.error).not.toHaveBeenCalledWith(
        expect.stringContaining('Runtime sampling failed'),
      );
    });

    // 【補足】hard 逼迫時に、リングバッファに溜まったサンプルが MemoryDiagnosticsDumper.dump() の
    // 第 2 引数として渡されることを検証する。prototype をスパイすることで、モニター内部で
    // new された Dumper インスタンスの dump() も捕捉できる（実ファイルは書かない）。
    it('passes runtime samples to the diagnostics dumper on hard pressure', async () => {
      const dumpSpy = vi
        .spyOn(MemoryDiagnosticsDumper.prototype, 'dump')
        .mockResolvedValue(undefined);
      const rss = 11 * GB; // 11/16 = 0.6875: hard
      setMemUsage(rss);
      const monitor = createMonitor();
      // Advance the clock past the ring's construction tick so record()
      // sees elapsed > 0 and actually pushes a sample.
      //
      // 日本語
      // リングバッファ生成時の時刻より時計を進め、record() が経過時間 > 0 を検知して
      // 実際にサンプルを追加するようにする。
      // 【補足】経過時間 0 では CPU 使用率を計算できないため、サンプルが記録されない。
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 50);

      await runChecks(monitor);

      expect(dumpSpy).toHaveBeenCalledTimes(1);
      expect(dumpSpy).toHaveBeenCalledWith(
        'hard',
        expect.arrayContaining([expect.objectContaining({ rss })]),
      );
    });
  });
});
