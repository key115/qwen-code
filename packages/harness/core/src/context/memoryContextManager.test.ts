/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryContextManager } from './memoryContextManager.js';
import * as memoryDiscovery from '../utils/memoryDiscovery.js';
import * as agentsMdSize from '../utils/agentsMdSize.js';
import * as agentsMdSizePolicy from '../config-service/features/agentsMdSizePolicy.js';
import { OutputFormat } from '../output/types.js';
import { ENV_REMOTE_WORKER } from '../config/brand.js';
import type { Config } from '../config/config.js';
import { coreEvents, CoreEvent } from '../utils/events.js';
import { CONFIG_DIR } from '../utils/paths.js';

// 【補足】このファイルの役割: context/memoryContextManager.ts の MemoryContextManager のテスト。
// MemoryContextManager は「メモリ」＝ AGENTS.md などの指示ファイル（グローバル/プロジェクト/ローカル/
// サブディレクトリで遅延発見される JIT）、ルールファイル、自動メモリの索引（MEMORY.md）を読み込み、
// システムプロンプトやユーザー文脈に載せる文字列を作って保持する。主に検証すること:
//   - refresh()（再読み込み）の直列化・失敗時の巻き戻し・観測（observeOperation）コールバックの範囲
//   - AGENTS.md のサイズ超過警告の通知タイミング
//   - JIT（Just-In-Time）でのサブディレクトリの指示ファイル読み込みと重複排除
//   - InstructionsLoaded フックの発火
// ファイル探索・読み込み（utils/memoryDiscovery.ts）はモック化し、実ファイルに依存しない。

// Mock memoryDiscovery module
// memoryDiscovery モジュールをモック化する
// 【補足】importOriginal で本物を取り込み、探索・読み込み系の関数だけ vi.fn() に差し替える部分モック。
// concatenateInstructions は本物の実装をそのまま使いつつ呼び出しを記録できるようにしている。
vi.mock('../utils/memoryDiscovery.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/memoryDiscovery.js')>();
  return {
    ...actual,
    getGlobalMemoryPaths: vi.fn(),
    getEnvironmentMemoryPaths: vi.fn(),
    readMemoryMdFiles: vi.fn(),
    loadJitSubdirectoryMemory: vi.fn(),
    deduplicatePathsByFileIdentity: vi.fn(),
    getUserModelDecisionRuleEntries: vi.fn().mockResolvedValue([]),
    getEnvironmentModelDecisionRuleEntries: vi.fn().mockResolvedValue([]),
    concatenateInstructions: vi
      .fn()
      .mockImplementation(actual.concatenateInstructions),
  };
});

describe('MemoryContextManager', () => {
  let memoryContextManager: MemoryContextManager;
  let mockConfig: Config;

  // 【補足】MemoryContextManager が参照する Config のメソッドだけを持つスタブを作る。
  // 作業ディレクトリ '/app'、信頼済みフォルダ、指示ファイル名 'AGENTS.md' / 'AGENTS.local.md' など。
  beforeEach(() => {
    mockConfig = {
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getWorkingDir: vi.fn().mockReturnValue('/app'),
      getTargetDir: vi.fn().mockReturnValue('/app'),
      getWorktreeSettings: vi.fn().mockReturnValue(undefined),
      getImportFormat: vi.fn().mockReturnValue('tree'),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue(['/app']),
      }),
      getMcpClientManager: vi.fn().mockReturnValue({
        getMcpInstructions: vi.fn().mockReturnValue('MCP Instructions'),
      }),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getMemoryBoundaryMarkers: vi.fn().mockReturnValue(['.git']),
      getAllContextFileNames: vi.fn().mockReturnValue(['AGENTS.md']),
      getAllLocalContextFileNames: vi.fn().mockReturnValue(['AGENTS.local.md']),
      getAgentsMdExcludes: vi.fn().mockReturnValue([]),
      getAllowedAgentSources: vi.fn().mockReturnValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      storage: {
        getProjectMemoryDir: vi
          .fn()
          .mockReturnValue(`/home/user/${CONFIG_DIR}/memory/test-project`),
      },
    } as unknown as Config;

    memoryContextManager = new MemoryContextManager(mockConfig);
    vi.clearAllMocks();
    vi.spyOn(coreEvents, 'emit');
    // default mock: deduplication returns paths as-is (no deduplication)
    // 既定のモック: 重複排除はパスをそのまま返す（重複排除しない）
    // 【補足】本物はシンボリックリンク等で同一ファイルを指すパスを、ファイルの実体（identity）で 1 つにまとめる。
    vi.mocked(
      memoryDiscovery.deduplicatePathsByFileIdentity,
    ).mockImplementation(async (paths: string[]) => ({
      paths,
      identityMap: new Map<string, string>(),
    }));
  });

  // 【補足】ユーザー文脈に載せる「今日の日付」は起動時の日付で固定し、キャッシュを作り直しても変えない。
  // 日付が途中で変わるとプロンプトの先頭部分が変化し、プロンプトキャッシュ（LLM 側の再利用）が効かなくなるため【推測】。
  // vi.setSystemTime() で偽タイマーの現在時刻を設定している（月は 0 始まりなので 8 = 9 月）。
  it('keeps the startup date stable when the user-context cache is rebuilt', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 8, 3, 12, 0, 0));
      expect(memoryContextManager.getUserContext()['currentDate']).toBe(
        "Today's date is 2026-09-03.",
      );

      vi.setSystemTime(new Date(2026, 8, 15, 12, 0, 0));
      memoryContextManager.clearUserContextCache();

      expect(memoryContextManager.getStartupDate()).toBe('2026-09-03');
      expect(memoryContextManager.getUserContext()['currentDate']).toBe(
        "Today's date is 2026-09-03.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  describe('refresh', () => {
    // 【補足】observeOperation は処理の各段階（例: 'memory.discover_paths'）を計測・ログするためのフック。
    // それを挟んでも、エラーはそのまま（同じオブジェクトで）呼び出し元に伝わることを確認する。
    it('delegates operation observation without changing refresh errors', async () => {
      const error = new Error('discovery failed');
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockRejectedValue(
        error,
      );
      const observed: string[] = [];
      await expect(
        memoryContextManager.refresh('session_start', {
          observeOperation: (name, action) => {
            observed.push(name);
            return action();
          },
        }),
      ).rejects.toBe(error);
      expect(observed).toEqual(['memory.discover_paths']);
    });

    // 【補足】refresh() は直列化（キュー）されて順に実行される。2 回連続で呼んだとき、2 回目の observer が
    // 1 回目の実行中の観測を横取りしないこと（observer がマネージャー全体ではなく各 refresh 呼び出しに属すること）を確認する。
    // `.catch((error) => error)` で reject を値に変換し、後で resolves.toBe で中身を検証している。
    it('keeps observers scoped to their queued refresh rather than the manager', async () => {
      let rejectFirst!: (error: unknown) => void;
      const firstDiscovery = new Promise<never>((_, reject) => {
        rejectFirst = reject;
      });
      const firstError = new Error('first discovery');
      const secondError = new Error('second discovery');
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths)
        .mockReturnValueOnce(firstDiscovery)
        .mockRejectedValueOnce(secondError);
      const observations: string[] = [];
      const first = memoryContextManager
        .refresh('session_start', {
          observeOperation: (name, action) => {
            observations.push(`first:${name}`);
            return action();
          },
        })
        .catch((error: unknown) => error);
      const second = memoryContextManager
        .refresh('session_start', {
          observeOperation: (name, action) => {
            observations.push(`second:${name}`);
            return action();
          },
        })
        .catch((error: unknown) => error);
      // The second refresh must not replace the first refresh's observer.
      // 2 回目の refresh が 1 回目の refresh の observer を置き換えてはならない。
      await Promise.resolve();
      expect(observations).toEqual(['first:memory.discover_paths']);
      rejectFirst(firstError);
      await expect(first).resolves.toBe(firstError);
      await expect(second).resolves.toBe(secondError);
      expect(observations).toEqual([
        'first:memory.discover_paths',
        'second:memory.discover_paths',
      ]);
    });

    it.each([false, true])(
      // 【補足】AGENTS.md が大きすぎる（既定上限 32768 バイトを超える 33027 バイト）場合の警告通知の検証。
      //   - 起動時/内部的な refresh や、閾値が変わらないポリシー更新（QCS＝リモート設定サービスからの配信【推測】）
      //     では、警告（notifyWarning: true）はセッションで 1 回だけ
      //   - ユーザーが明示的に refresh() した場合は毎回通知する
      //   - 閾値が実際に変わった（32000 へ）場合は再度通知する
      // 同じ警告を何度も出すと UI がうるさくなるため、状態に基づいて重複を抑制している。
      // internalFirst で「内部 refresh が先」「明示 refresh が先」の両方の順序を試す。
      'notifies once across startup/internal refreshes and an unchanged QCS threshold (internal first: %s)',
      async (internalFirst) => {
        const raw: agentsMdSize.AgentsMdSizeMeasurement = {
          files: [{ path: '/app/AGENTS.md', bytes: 33_027, depth: 0 }],
          totalBytes: 33_027,
          measuredAt: 123,
          loadStatus: 'complete',
          readErrorCount: 0,
        };
        const measure = vi
          .spyOn(agentsMdSize, 'measureAgentsMdSize')
          .mockResolvedValue(raw);
        const policy = vi
          .spyOn(agentsMdSizePolicy, 'getAgentsMdSizePolicy')
          .mockReturnValue({ projectDocMaxBytes: 32768, source: 'default' });
        let update: (
          policy: agentsMdSizePolicy.AgentsMdSizePolicy,
        ) => void = () => {};
        const subscription = vi
          .spyOn(agentsMdSizePolicy, 'onAgentsMdSizePolicyChanged')
          .mockImplementation((listener) => {
            update = listener;
            return vi.fn();
          });
        Object.assign(mockConfig, {
          isInteractive: () => true,
          getTargetDir: () => '/app',
          getSessionId: () => 'size-session',
        });
        vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
        vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
          project: ['/app/AGENTS.md'],
          local: [],
        });
        vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
          { filePath: '/app/AGENTS.md', content: 'x'.repeat(33_027) },
        ]);
        const manager = new MemoryContextManager(mockConfig);
        const evaluations: Array<{ notifyWarning?: boolean }> = [];
        const handle = (event: {
          sessionId: string;
          notifyWarning?: boolean;
        }) => {
          if (event.sessionId === 'size-session') evaluations.push(event);
        };
        coreEvents.on(CoreEvent.AgentsMdSizeEvaluated, handle);
        const internalRefresh = () =>
          manager.refresh('session_start', {
            notifyAgentsMdSizeWarning: false,
          });
        try {
          await (internalFirst ? internalRefresh() : manager.refresh());
          await internalRefresh();
          update({ projectDocMaxBytes: 32768, source: 'qcs' });
          await vi.waitFor(() => expect(evaluations).toHaveLength(3));
          await internalRefresh();
          expect(evaluations.map((event) => event.notifyWarning)).toEqual([
            true,
            false,
            false,
            false,
          ]);
          expect(measure).toHaveBeenCalledTimes(3);
          expect(manager.getEnvironmentMemory()).toContain('x'.repeat(33_027));
          // Explicit checks are still notified every time, without threshold-state deduplication.
          // 明示的なチェックは、閾値状態による重複排除を行わず、毎回通知される。
          await manager.refresh();
          await manager.refresh();
          expect(
            evaluations.slice(-2).map((event) => event.notifyWarning),
          ).toEqual([true, true]);
          update({ projectDocMaxBytes: 32000, source: 'qcs' });
          await vi.waitFor(() => expect(evaluations).toHaveLength(7));
          expect(evaluations.at(-1)?.notifyWarning).toBe(true);
        } finally {
          coreEvents.off(CoreEvent.AgentsMdSizeEvaluated, handle);
          manager.dispose();
          measure.mockRestore();
          policy.mockRestore();
          subscription.mockRestore();
        }
      },
    );

    it.each([
      { format: OutputFormat.TEXT, acp: false, remote: false },
      { format: OutputFormat.STREAM_JSON, acp: true, remote: false },
      { format: OutputFormat.STREAM_JSON, acp: false, remote: true },
    ])(
      // 【補足】サイズ診断は対話モード（TUI）向けの機能。非対話のテキスト出力、ACP モード（IDE 連携）、
      // リモートワーカーでは計測自体を行わないことを確認する（不要なファイル走査を避けるため）。
      'does not enable the diagnostic for unsupported entry modes: $format / $acp / $remote',
      async ({ format, acp, remote }) => {
        const measure = vi.spyOn(agentsMdSize, 'measureAgentsMdSize');
        vi.stubEnv(ENV_REMOTE_WORKER, remote ? '1' : '0');
        Object.assign(mockConfig, {
          isInteractive: () => false,
          getAcpMode: () => acp,
          getOutputFormat: () => format,
        });
        const manager = new MemoryContextManager(mockConfig);
        vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
        vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
          project: [],
          local: [],
        });
        vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([]);
        try {
          await manager.refresh();
          expect(measure).not.toHaveBeenCalled();
          expect(manager.getAgentsMdSizeSnapshot()).toBeUndefined();
        } finally {
          manager.dispose();
          measure.mockRestore();
        }
      },
    );

    // 【補足】複数セッションが同時に存在するとき、サイズ計測は各セッション自身の Config の
    // 指示ファイル名（FIRST.md / SECOND.md）と作業ディレクトリを使い、他セッションの設定と混ざらないことを確認する。
    it('uses each session Config context filenames for the size measurement', async () => {
      const measure = vi
        .spyOn(agentsMdSize, 'measureAgentsMdSize')
        .mockResolvedValue({
          files: [],
          totalBytes: 0,
          measuredAt: 123,
          loadStatus: 'absent',
          readErrorCount: 0,
        });
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: [],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([]);
      const names = [['FIRST.md'], ['SECOND.md']];
      const managers = names.map(
        (filenames, index) =>
          new MemoryContextManager({
            ...mockConfig,
            isInteractive: () => true,
            getTargetDir: () => `/app/session-${index}`,
            getSessionId: () => `size-session-${index}`,
            getAllContextFileNames: () => filenames,
          } as unknown as Config),
      );
      try {
        await Promise.all(managers.map((manager) => manager.refresh()));
        expect(measure).toHaveBeenCalledTimes(2);
        for (const [index, filenames] of names.entries()) {
          expect(measure).toHaveBeenCalledWith(
            expect.objectContaining({
              cwd: `/app/session-${index}`,
              fallbackFilenames: filenames,
            }),
          );
        }
      } finally {
        for (const manager of managers) manager.dispose();
        measure.mockRestore();
      }
    });

    // 【補足】サイズ診断のスナップショット（getAgentsMdSizeSnapshot）の検証。手順:
    //   1. 起動時の refresh → reason 'startup'、閾値超過。警告が出ても内容は切り詰めずに全文保持する
    //   2. 再度 refresh → reason 'refresh'、ファイルを再計測（計 2 回）
    //   3. ポリシー更新（閾値 65536）→ 再計測せず既存の計測値で再評価し、閾値未満になる（reason 'qcs_update'）
    //   4. refresh が失敗した場合は、スナップショットを以前のまま保つ（巻き戻し）
    //   5. dispose() でポリシー変更の購読（リスナー）を解除する（メモリリーク防止）
    it('shares startup/refresh/QCS evaluations, retains full content and disposes the policy listener', async () => {
      const raw: agentsMdSize.AgentsMdSizeMeasurement = {
        files: [{ path: '/app/AGENTS.md', bytes: 50_000, depth: 0 }],
        totalBytes: 50_000,
        measuredAt: 123,
        loadStatus: 'complete',
        readErrorCount: 0,
      };
      const measure = vi
        .spyOn(agentsMdSize, 'measureAgentsMdSize')
        .mockResolvedValue(raw);
      const unsubscribe = vi.fn();
      let update: (
        policy: agentsMdSizePolicy.AgentsMdSizePolicy,
      ) => void = () => {};
      const subscription = vi
        .spyOn(agentsMdSizePolicy, 'onAgentsMdSizePolicyChanged')
        .mockImplementation((listener) => {
          update = listener;
          return unsubscribe;
        });
      Object.assign(mockConfig, {
        isInteractive: () => true,
        getTargetDir: () => '/app',
        getSessionId: () => 'size-session',
      });
      const manager = new MemoryContextManager(mockConfig);
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: ['/app/AGENTS.md'],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        { filePath: '/app/AGENTS.md', content: 'x'.repeat(50_000) },
      ]);
      try {
        await manager.refresh();
        expect(manager.getAgentsMdSizeSnapshot()).toMatchObject({
          reason: 'startup',
          thresholdReached: true,
          totalBytes: 50_000,
        });
        expect(manager.getEnvironmentMemory()).toContain('x'.repeat(50_000));
        await manager.refresh();
        expect(manager.getAgentsMdSizeSnapshot()).toMatchObject({
          reason: 'refresh',
          thresholdReached: true,
        });
        expect(measure).toHaveBeenCalledTimes(2);
        update({ projectDocMaxBytes: 65536, source: 'qcs' });
        await vi.waitFor(() =>
          expect(manager.getAgentsMdSizeSnapshot()).toMatchObject({
            reason: 'qcs_update',
            thresholdReached: false,
            thresholdSource: 'qcs',
          }),
        );
        expect(measure).toHaveBeenCalledTimes(2);
        update({ projectDocMaxBytes: 32768, source: 'qcs' });
        await vi.waitFor(() =>
          expect(manager.getAgentsMdSizeSnapshot()?.thresholdReached).toBe(
            true,
          ),
        );
        const previous = manager.getAgentsMdSizeSnapshot();
        vi.mocked(
          memoryDiscovery.getUserModelDecisionRuleEntries,
        ).mockRejectedValueOnce(new Error('failed refresh'));
        await expect(manager.refresh()).rejects.toThrow('failed refresh');
        expect(manager.getAgentsMdSizeSnapshot()).toBe(previous);
        expect(measure).toHaveBeenCalledTimes(2);
      } finally {
        manager.dispose();
        measure.mockRestore();
        subscription.mockRestore();
      }
      expect(unsubscribe).toHaveBeenCalledOnce();
    });

    // 【補足】トランザクション的な振る舞いの検証: 新しいメモリを読み込んだ後で後段（ルール索引の作成）が失敗したら、
    // 中途半端な状態を残さず、メモリ内容・読み込み済みパス・ユーザー文脈キャッシュをすべて以前の状態に戻す。
    // 中途半端な状態だと、プロンプトに新旧が混ざった指示が載ってしまう。
    it('restores the previous state when a refresh fails after loading new memory', async () => {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([
        '/app/old-memory.md',
      ]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: [],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        { filePath: '/app/old-memory.md', content: 'Old content' },
      ]);

      await memoryContextManager.refresh();
      const previousContext = memoryContextManager.getUserContext();

      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([
        '/app/new-memory.md',
      ]);
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        { filePath: '/app/new-memory.md', content: 'New content' },
      ]);
      vi.mocked(
        memoryDiscovery.getUserModelDecisionRuleEntries,
      ).mockRejectedValueOnce(new Error('rule index failed'));

      await expect(memoryContextManager.refresh()).rejects.toThrow(
        'rule index failed',
      );

      expect(memoryContextManager.getGlobalMemory()).toContain('Old content');
      expect(memoryContextManager.getGlobalMemory()).not.toContain(
        'New content',
      );
      expect([...memoryContextManager.getLoadedPaths()]).toEqual([
        '/app/old-memory.md',
      ]);
      expect(memoryContextManager.getUserContext()).toBe(previousContext);
    });

    // 【補足】refresh 実行中に JIT 探索（discoverContext: ファイルアクセスを契機にサブディレクトリの AGENTS.md を読む）が
    // 要求された場合の順序を検証する。手順:
    //   1. refresh をルール索引の段階で止めておく（Promise を未解決のままにする）
    //   2. その間に discoverContext を呼ぶ → refresh が終わるまで JIT 読み込みは開始されない（直列化）
    //   3. refresh を失敗させる → 状態は巻き戻される
    //   4. その後で JIT 読み込みが適用され、旧メモリと JIT で見つけたファイルの両方が読み込み済みになる
    // JIT の結果が巻き戻しで消されないよう、状態変更を 1 本のキューで順番に処理している。
    it('applies JIT discovery after a failed refresh rollback', async () => {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([
        '/app/old-memory.md',
      ]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: [],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        { filePath: '/app/old-memory.md', content: 'Old content' },
      ]);
      await memoryContextManager.refresh();

      let rejectRuleIndex: (error: Error) => void = () => undefined;
      const ruleIndex = new Promise<never>((_resolve, reject) => {
        rejectRuleIndex = reject;
      });
      vi.mocked(
        memoryDiscovery.getUserModelDecisionRuleEntries,
      ).mockImplementationOnce(() => ruleIndex);
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [{ path: '/app/src/AGENTS.md', content: 'JIT content' }],
      });

      const refreshResult = memoryContextManager.refresh().then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.waitFor(() =>
        expect(
          memoryDiscovery.getUserModelDecisionRuleEntries,
        ).toHaveBeenCalledTimes(2),
      );

      const discovery = memoryContextManager.discoverContext(
        '/app/src/file.ts',
        ['/app'],
      );
      expect(memoryDiscovery.loadJitSubdirectoryMemory).not.toHaveBeenCalled();

      rejectRuleIndex(new Error('rule index failed'));
      await expect(refreshResult).resolves.toEqual(
        expect.objectContaining({ message: 'rule index failed' }),
      );
      await expect(discovery).resolves.toContain('JIT content');

      expect(memoryContextManager.getLoadedPaths()).toContain(
        '/app/old-memory.md',
      );
      expect(memoryContextManager.getLoadedPaths()).toContain(
        '/app/src/AGENTS.md',
      );
      expect(memoryContextManager.getJitMemory()).toContain('JIT content');
    });

    it('should load and format global and environment memory', async () => {
      const globalPaths = [`/home/user/${CONFIG_DIR}/GEMINI.md`];
      const envPaths = ['/app/GEMINI.md'];

      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue(
        globalPaths,
      );
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: envPaths,
        local: [],
      });

      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockImplementation(
        async (paths) => {
          if (paths.includes(globalPaths[0])) {
            return [{ filePath: globalPaths[0], content: 'Global Content' }];
          }
          return [{ filePath: envPaths[0], content: 'Env Content' }];
        },
      );

      await memoryContextManager.refresh();

      expect(memoryDiscovery.getGlobalMemoryPaths).toHaveBeenCalled();
      expect(memoryDiscovery.getEnvironmentMemoryPaths).toHaveBeenCalledWith(
        ['/app'],
        ['AGENTS.md'],
        ['.git'],
        '/app',
      );
      // loadMemoryContents splits into two batches: alwaysExternal (global) and gated (project/local)
      // loadMemoryContents は 2 つのバッチに分けて読み込む: 常に外部扱い（グローバル）と、
      // 条件付き（gated: プロジェクト/ローカル。フォルダの信頼状態などで制限される）。
      expect(memoryDiscovery.readMemoryMdFiles).toHaveBeenCalledTimes(2);
      expect(memoryDiscovery.readMemoryMdFiles).toHaveBeenCalledWith(
        globalPaths,
        'tree',
        ['.git'],
        true, // always allow external for global paths （グローバルのパスでは外部の取り込みを常に許可する）
        ['AGENTS.md'],
      );
      expect(memoryDiscovery.readMemoryMdFiles).toHaveBeenCalledWith(
        envPaths,
        'tree',
        ['.git'],
        false, // gated paths: no approval callback, so false （条件付きパス: 外部インポート承認コールバックが無いので false）
        ['AGENTS.md'],
      );

      expect(memoryContextManager.getGlobalMemory()).toContain(
        'Global Content',
      );
      expect(memoryContextManager.getEnvironmentMemory()).toContain(
        'Env Content',
      );
      // MCP instructions are now injected via delta attachments
      // (mcp_instructions_delta), not baked into project memory.
      // MCP の指示文は現在、プロジェクトメモリに埋め込むのではなく、
      // 差分添付（mcp_instructions_delta）として注入される。

      expect(memoryContextManager.getLoadedPaths()).toContain(globalPaths[0]);
      expect(memoryContextManager.getLoadedPaths()).toContain(envPaths[0]);
    });

    // 【補足】refresh 後に MemoryChanged イベント（読み込んだファイル数付き）を発行し、
    // UI（読み込み済みファイル数の表示など）に変更を知らせることを確認する。
    it('should emit MemoryChanged event when memory is refreshed', async () => {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([
        '/app/GEMINI.md',
      ]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: ['/app/src/GEMINI.md'],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockImplementation(
        async (paths) => {
          if (paths.includes('/app/GEMINI.md')) {
            return [{ filePath: '/app/GEMINI.md', content: 'content' }];
          }
          return [{ filePath: '/app/src/GEMINI.md', content: 'env content' }];
        },
      );

      await memoryContextManager.refresh();

      expect(coreEvents.emit).toHaveBeenCalledWith(CoreEvent.MemoryChanged, {
        sessionId: 'test-session',
        fileCount: 2,
      });
    });

    // 【補足】信頼されていないフォルダ（isTrustedFolder: false）では、プロジェクト側の指示ファイルを読まない。
    // 悪意あるリポジトリの AGENTS.md によるプロンプトインジェクションを防ぐためのセキュリティ上の制限。
    // ユーザー自身のグローバルメモリは読み込む。
    it('should not load environment memory if folder is not trusted', async () => {
      vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([
        `/home/user/${CONFIG_DIR}/GEMINI.md`,
      ]);
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        {
          filePath: `/home/user/${CONFIG_DIR}/GEMINI.md`,
          content: 'Global Content',
        },
      ]);

      await memoryContextManager.refresh();

      expect(memoryDiscovery.getEnvironmentMemoryPaths).not.toHaveBeenCalled();
      expect(memoryContextManager.getEnvironmentMemory()).toBe('');
      expect(memoryContextManager.getGlobalMemory()).toContain(
        'Global Content',
      );
    });

    // 【補足】大文字小文字を区別しないファイルシステム（macOS/Windows）では、'gemini.md' と 'GEMINI.md' が
    // 同じファイルを指しうる。ファイルの実体で重複排除し、同じ内容を 2 回プロンプトに載せないことを確認する。
    it('should deduplicate files by file identity in case-insensitive filesystems', async () => {
      const globalPaths = [`/home/user/${CONFIG_DIR}/GEMINI.md`];
      const envPaths = ['/app/gemini.md', '/app/GEMINI.md'];

      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue(
        globalPaths,
      );
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: envPaths,
        local: [],
      });

      // mock deduplication to return deduplicated paths (simulating same file)
      // 重複排除のモックが重複排除済みのパスを返すようにする（同一ファイルを模擬）
      vi.mocked(
        memoryDiscovery.deduplicatePathsByFileIdentity,
      ).mockResolvedValue({
        paths: [`/home/user/${CONFIG_DIR}/GEMINI.md`, '/app/gemini.md'],
        identityMap: new Map<string, string>(),
      });

      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockImplementation(
        async (paths) => {
          if (paths.includes(`/home/user/${CONFIG_DIR}/GEMINI.md`)) {
            return [
              {
                filePath: `/home/user/${CONFIG_DIR}/GEMINI.md`,
                content: 'Global Content',
              },
            ];
          }
          return [{ filePath: '/app/gemini.md', content: 'Project Content' }];
        },
      );

      await memoryContextManager.refresh();

      expect(
        memoryDiscovery.deduplicatePathsByFileIdentity,
      ).toHaveBeenCalledWith(
        expect.arrayContaining([
          `/home/user/${CONFIG_DIR}/GEMINI.md`,
          '/app/gemini.md',
          '/app/GEMINI.md',
        ]),
      );
      // Split into two batches: global (alwaysExternal) and project (gated)
      // 2 つのバッチに分かれる: グローバル（常に外部扱い）とプロジェクト（条件付き）
      expect(memoryDiscovery.readMemoryMdFiles).toHaveBeenCalledTimes(2);
      expect(memoryDiscovery.readMemoryMdFiles).toHaveBeenCalledWith(
        [`/home/user/${CONFIG_DIR}/GEMINI.md`],
        'tree',
        ['.git'],
        true,
        ['AGENTS.md'],
      );
      expect(memoryDiscovery.readMemoryMdFiles).toHaveBeenCalledWith(
        ['/app/gemini.md'],
        'tree',
        ['.git'],
        false,
        ['AGENTS.md'],
      );
      expect(memoryContextManager.getEnvironmentMemory()).toContain(
        'Project Content',
      );
    });
  });

  // 【補足】discoverContext(): ツールがファイルにアクセスした際、そのファイルのディレクトリから上位へたどって
  // まだ読んでいない AGENTS.md 等を見つけ、JIT（Just-In-Time）メモリとして追加する。戻り値はモデルに渡す追加文脈。
  describe('discoverContext', () => {
    // 取消必须释放串行队列；旧发现迟到时不能注入上下文。
    // （中国語の訳: キャンセルは直列キューを解放しなければならない。古い探索の結果が遅れて届いても文脈に注入してはならない。）
    // 【補足】手順: 1 回目の探索を開始して止めておく → AbortSignal でキャンセル → 1 回目は reason で reject される →
    // 2 回目の探索がキューで詰まらずに完了する → 遅れて 1 回目の結果が届いても無視される。
    it('releases cancelled discovery and ignores its late memory result', async () => {
      let resolveLate!: (value: memoryDiscovery.MemoryLoadResult) => void;
      let started!: () => void;
      const discoveryStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory)
        .mockImplementationOnce(() => {
          started();
          return new Promise((resolve) => {
            resolveLate = resolve;
          });
        })
        .mockResolvedValueOnce({
          files: [{ path: '/app/next/AGENTS.md', content: 'next context' }],
        });
      const parent = new AbortController();
      const reason = new Error('Read cancelled');
      const pending = memoryContextManager.discoverContext(
        '/app/old/file.ts',
        ['/app'],
        parent.signal,
      );
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      await discoveryStarted;
      parent.abort(reason);
      expect(await outcome).toBe(reason);
      await expect(
        memoryContextManager.discoverContext('/app/next/file.ts', ['/app']),
      ).resolves.toContain('next context');
      resolveLate({
        files: [{ path: '/app/old/AGENTS.md', content: 'late context' }],
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(memoryContextManager.getLoadedPaths()).not.toContain(
        '/app/old/AGENTS.md',
      );
      expect(memoryContextManager.getJitMemory()).not.toContain('late context');
      expect(memoryContextManager.getJitMemory()).toContain('next context');
    });

    // 【補足】新しく見つかったファイルは '--- Context from: <パス> ---' の見出し付きで返され、読み込み済みに記録される。
    // 第 3・5 引数の Set は「読み込み済みパス」「読み込み済みファイル実体」で、重複読み込みを防ぐために渡している。
    it('should discover and load new context', async () => {
      const mockResult: memoryDiscovery.MemoryLoadResult = {
        files: [{ path: '/app/src/GEMINI.md', content: 'Src Content' }],
      };
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue(
        mockResult,
      );

      const result = await memoryContextManager.discoverContext(
        '/app/src/file.ts',
        ['/app'],
      );

      expect(memoryDiscovery.loadJitSubdirectoryMemory).toHaveBeenCalledWith(
        '/app/src/file.ts',
        ['/app'],
        expect.any(Set),
        ['AGENTS.md'],
        expect.any(Set),
        ['.git'],
        false,
      );
      expect(result).toMatch(/--- Context from: \/app\/src\/GEMINI\.md ---/);
      expect(result).toContain('Src Content');
      expect(memoryContextManager.getLoadedPaths()).toContain(
        '/app/src/GEMINI.md',
      );
    });

    it('should return empty string if no new files found', async () => {
      const mockResult: memoryDiscovery.MemoryLoadResult = { files: [] };
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue(
        mockResult,
      );

      const result = await memoryContextManager.discoverContext(
        '/app/src/file.ts',
        ['/app'],
      );

      expect(result).toBe('');
    });

    // 【補足】未信頼フォルダでは JIT 探索も行わない（refresh と同じセキュリティ上の理由）。
    it('should return empty string if folder is not trusted', async () => {
      vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);

      const result = await memoryContextManager.discoverContext(
        '/app/src/file.ts',
        ['/app'],
      );

      expect(memoryDiscovery.loadJitSubdirectoryMemory).not.toHaveBeenCalled();
      expect(result).toBe('');
    });

    // 【補足】境界マーカー（boundary markers）: 上位ディレクトリへたどる探索をどこで止めるかの目印（既定は '.git'）。
    // 設定で変えたマーカーが探索関数に渡ることを確認する。
    it('should pass custom boundary markers from config', async () => {
      const customMarkers = ['.monorepo-root', 'package.json'];
      vi.mocked(mockConfig.getMemoryBoundaryMarkers).mockReturnValue(
        customMarkers,
      );
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [],
      });

      await memoryContextManager.discoverContext('/app/src/file.ts', ['/app']);

      expect(memoryDiscovery.loadJitSubdirectoryMemory).toHaveBeenCalledWith(
        '/app/src/file.ts',
        ['/app'],
        expect.any(Set),
        ['AGENTS.md'],
        expect.any(Set),
        customMarkers,
        false,
      );
    });
  });

  // 【補足】JIT で見つかったサブディレクトリの指示ファイルを UI（読み込み済みファイル一覧の表示）に出すための検証。
  // getCategorizedPaths() は起動時の階層（tier）由来のみ、getCategorizedPathsWithJit() は JIT 分も含む。
  describe('JIT nested memory UI visibility', () => {
    // 【補足】プロジェクト直下の /app/AGENTS.md だけを階層由来として読み込ませる準備用ヘルパー。
    async function seedTierPaths() {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: ['/app/AGENTS.md'],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        { filePath: '/app/AGENTS.md', content: 'root' },
      ]);
      await memoryContextManager.refresh();
    }

    it('exposes JIT-discovered nested AGENTS.md via getCategorizedPathsWithJit while getCategorizedPaths stays tier-only', async () => {
      await seedTierPaths();
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [
          { path: '/app/subdir/AGENTS.md', content: 'nested' },
          { path: '/app/subdir/AGENTS.local.md', content: 'nested-local' },
        ],
      });
      await memoryContextManager.discoverContext('/app/subdir/file.ts', [
        '/app',
      ]);

      const tierOnly = memoryContextManager.getCategorizedPaths();
      expect(tierOnly?.project).toEqual(['/app/AGENTS.md']);
      expect(tierOnly?.local).toEqual([]);

      const withJit = memoryContextManager.getCategorizedPathsWithJit();
      expect(withJit?.project).toEqual([
        '/app/AGENTS.md',
        '/app/subdir/AGENTS.md',
      ]);
      expect(withJit?.local).toEqual(['/app/subdir/AGENTS.local.md']);
    });

    // 【補足】同じディレクトリ内の別ファイルへアクセスして探索が繰り返されても、一覧に二重に載らない。
    it('deduplicates JIT paths so repeated discoverContext calls do not double-list', async () => {
      await seedTierPaths();
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [{ path: '/app/subdir/AGENTS.md', content: 'nested' }],
      });
      await memoryContextManager.discoverContext('/app/subdir/file.ts', [
        '/app',
      ]);
      await memoryContextManager.discoverContext('/app/subdir/other.ts', [
        '/app',
      ]);

      const withJit = memoryContextManager.getCategorizedPathsWithJit();
      expect(withJit?.project).toEqual([
        '/app/AGENTS.md',
        '/app/subdir/AGENTS.md',
      ]);
    });

    // 【補足】refresh（例: 信頼状態の変更）をしても、JIT で見つけたパスは失われず読み込み済みのまま残る。
    // 失われると、同じファイルを再度 JIT で読み込み、同じ内容を二重にモデルへ渡してしまう。
    it('preserves JIT paths across refresh (e.g. trust-change) and keeps them in loadedPaths', async () => {
      await seedTierPaths();
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [{ path: '/app/subdir/AGENTS.md', content: 'nested' }],
      });
      await memoryContextManager.discoverContext('/app/subdir/file.ts', [
        '/app',
      ]);

      // Simulate trust-change refresh
      // フォルダの信頼状態の変更に伴う refresh を模擬する
      await memoryContextManager.refresh();

      const withJit = memoryContextManager.getCategorizedPathsWithJit();
      expect(withJit?.project).toContain('/app/subdir/AGENTS.md');
      expect(memoryContextManager.getLoadedPaths()).toContain(
        '/app/subdir/AGENTS.md',
      );
    });
  });

  // 【補足】restoreJitPathsFromMessages(): セッション再開時、保存済みの会話履歴に含まれる
  // relevant_memories 添付（JIT で読み込んだファイル）から、読み込み済みパスを復元する。
  // 復元しないと、再開後に同じファイルを再び JIT 読み込みしてしまう。
  // `as never` は、テスト用の簡略化したメッセージ配列を型チェックに通すための強制キャスト。
  describe('restoreJitPathsFromMessages', () => {
    it('re-registers JIT paths from resumed relevant_memories attachments', () => {
      memoryContextManager.restoreJitPathsFromMessages([
        {
          type: 'attachment',
          attachment: {
            type: 'relevant_memories',
            files: [
              {
                filePath: '/app/subdir/AGENTS.md',
                content: 'x',
                memoryType: 'jit',
              },
              {
                filePath: '/app/subdir/AGENTS.local.md',
                content: 'y',
                memoryType: 'jit',
              },
            ],
          },
        },
        // unrelated entries should be ignored
        // 関係のないエントリは無視されるべき
        {
          type: 'attachment',
          attachment: { type: 'queued_command', command: 'noop' },
        },
        { type: 'user', message: {} },
      ] as never);

      expect(memoryContextManager.getLoadedPaths()).toContain(
        '/app/subdir/AGENTS.md',
      );
      const withJit = memoryContextManager.getCategorizedPathsWithJit();
      // lastPaths is null without a prior refresh, so nothing to merge against
      // 事前の refresh が無いと lastPaths は null なので、マージ対象がない（null が返る）
      expect(withJit).toBeNull();
      // But once refresh runs, JIT paths are preserved and surfaced
      // ただし refresh が実行されれば、JIT パスは保持され一覧に表示される
    });

    it('is a no-op when no relevant_memories attachments present', () => {
      memoryContextManager.restoreJitPathsFromMessages([
        { type: 'user', message: {} },
      ] as never);
      expect(memoryContextManager.getLoadedPaths().size).toBe(0);
    });
  });

  // 【補足】InstructionsLoaded フック: 指示ファイルが読み込まれたときにユーザー定義のフック（hooks 設定）を
  // 発火する仕組み。引数は (ファイルパス, メモリ種別 'User'/'Project', 読み込み理由, 追加情報)。
  // 読み込み理由（loadReason）は 'session_start'（起動時）、'compact'（コンテキスト圧縮後の再読み込み）、
  // 'nested_traversal'（JIT 探索）、'include'（@import で取り込まれた子ファイル）など。
  // ここでは同じファイルに対してフックが重複して発火しないこと（dedup）を中心に検証する。
  describe('InstructionsLoaded hook dedup', () => {
    let mockHookSystem: {
      getRegistry: ReturnType<typeof vi.fn>;
      fireInstructionsLoadedEvent: ReturnType<typeof vi.fn>;
    };

    // 【補足】フックが 1 つ登録されている状態のフックシステムのモックを Config に差し込む。
    function setupMockHookSystem() {
      mockHookSystem = {
        getRegistry: vi.fn().mockReturnValue({
          getHooksForEvent: vi.fn().mockReturnValue([{ id: 'test-hook' }]),
        }),
        fireInstructionsLoadedEvent: vi.fn().mockResolvedValue({ results: [] }),
      };
      vi.mocked(mockConfig.getHookSystem).mockReturnValue(
        mockHookSystem as unknown as ReturnType<Config['getHookSystem']>,
      );
    }

    // 【補足】指定したグローバル/プロジェクトのパスを発見し、各ファイルの内容を 'content of <パス>' として返すモックを設定する。
    function setupMemoryMocks(
      globalPaths: string[] = [],
      projectPaths: string[] = [],
    ) {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue(
        globalPaths,
      );
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: projectPaths,
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockImplementation(
        async (paths) =>
          paths.map((p) => ({
            filePath: p,
            content: `content of ${p}`,
          })),
      );
    }

    it('should fire hooks once per file on first refresh', async () => {
      setupMockHookSystem();
      setupMemoryMocks(['/global/AGENTS.md'], ['/app/AGENTS.md']);

      await memoryContextManager.refresh();

      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        2,
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/global/AGENTS.md',
        'User',
        'session_start',
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/app/AGENTS.md',
        'Project',
        'session_start',
      );
    });

    // 【補足】同じファイルの再読み込みでは発火しない（フックの副作用を重複させないため）。
    it('should NOT re-fire hooks on second refresh (dedup)', async () => {
      setupMockHookSystem();
      setupMemoryMocks(['/global/AGENTS.md'], ['/app/AGENTS.md']);

      await memoryContextManager.refresh();
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        2,
      );

      mockHookSystem.fireInstructionsLoadedEvent.mockClear();
      await memoryContextManager.refresh();
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        0,
      );
    });

    // 【補足】ただしコンテキスト圧縮（compact）後の再読み込みは、指示が改めてモデルに渡される場面なので再度発火する。
    it('should re-fire hooks automatically on compact refresh', async () => {
      setupMockHookSystem();
      setupMemoryMocks(['/global/AGENTS.md']);

      await memoryContextManager.refresh();
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        1,
      );

      mockHookSystem.fireInstructionsLoadedEvent.mockClear();
      await memoryContextManager.refresh('compact');

      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        1,
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/global/AGENTS.md',
        'User',
        'compact',
      );
    });

    // 【補足】通常の refresh 実行中に compact の refresh がキューに入った場合でも、
    // 通常分（session_start）と compact 分がそれぞれ 1 回ずつ、この順に発火することを確認する
    // （重複排除の状態のリセットが、前の refresh の完了後に行われること）。
    it('resets compact hook dedup after an earlier queued refresh finishes', async () => {
      setupMockHookSystem();
      setupMemoryMocks(['/global/AGENTS.md']);

      let releaseRuleIndex: () => void = () => undefined;
      const ruleIndex = new Promise<[]>((resolve) => {
        releaseRuleIndex = () => resolve([]);
      });
      vi.mocked(
        memoryDiscovery.getUserModelDecisionRuleEntries,
      ).mockImplementationOnce(() => ruleIndex);

      const ordinaryRefresh = memoryContextManager.refresh();
      await vi.waitFor(() =>
        expect(
          memoryDiscovery.getUserModelDecisionRuleEntries,
        ).toHaveBeenCalledTimes(1),
      );
      const compactRefresh = memoryContextManager.refresh('compact');

      releaseRuleIndex();
      await Promise.all([ordinaryRefresh, compactRefresh]);

      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        2,
      );
      expect(
        mockHookSystem.fireInstructionsLoadedEvent,
      ).toHaveBeenNthCalledWith(
        1,
        '/global/AGENTS.md',
        'User',
        'session_start',
      );
      expect(
        mockHookSystem.fireInstructionsLoadedEvent,
      ).toHaveBeenNthCalledWith(2, '/global/AGENTS.md', 'User', 'compact');
    });

    it('should propagate loadReason to hooks', async () => {
      setupMockHookSystem();
      setupMemoryMocks(['/global/AGENTS.md']);

      await memoryContextManager.refresh('compact');

      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/global/AGENTS.md',
        'User',
        'compact',
      );
    });

    // 【補足】フックが 1 つも登録されていなければ、発火処理自体を丸ごと省略する（高速経路）。
    it('should skip hooks entirely when no hooks are configured (fast-path)', async () => {
      const emptyRegistryHookSystem = {
        getRegistry: vi.fn().mockReturnValue({
          getHooksForEvent: vi.fn().mockReturnValue([]),
        }),
        fireInstructionsLoadedEvent: vi.fn().mockResolvedValue({ results: [] }),
      };
      vi.mocked(mockConfig.getHookSystem).mockReturnValue(
        emptyRegistryHookSystem as unknown as ReturnType<
          Config['getHookSystem']
        >,
      );

      setupMemoryMocks(['/global/AGENTS.md']);

      await memoryContextManager.refresh();

      expect(
        emptyRegistryHookSystem.fireInstructionsLoadedEvent,
      ).not.toHaveBeenCalled();
    });

    it('should dedup JIT hooks against startup-loaded paths', async () => {
      setupMockHookSystem();
      setupMemoryMocks(['/global/AGENTS.md'], ['/app/AGENTS.md']);

      await memoryContextManager.refresh();
      mockHookSystem.fireInstructionsLoadedEvent.mockClear();

      // Simulate JIT discovery returning a file already loaded in refresh
      // refresh で読み込み済みのファイルを JIT 探索が返す状況を模擬する
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [{ path: '/app/AGENTS.md', content: 'content' }],
      });

      await memoryContextManager.discoverContext('/app/src/file.ts', ['/app']);

      // Should NOT fire because /app/AGENTS.md was already tracked by refresh
      // /app/AGENTS.md は refresh で記録済みなので発火してはならない
      expect(mockHookSystem.fireInstructionsLoadedEvent).not.toHaveBeenCalled();
    });

    // 【補足】JIT で本当に新しく見つかったファイルは、理由 'nested_traversal' と、探索のきっかけになった
    // ファイル（triggerFilePath）付きで発火する。
    it('should fire JIT hooks for genuinely new paths', async () => {
      setupMockHookSystem();
      setupMemoryMocks(['/global/AGENTS.md']);

      await memoryContextManager.refresh();
      mockHookSystem.fireInstructionsLoadedEvent.mockClear();

      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [{ path: '/app/src/AGENTS.md', content: 'new content' }],
      });

      await memoryContextManager.discoverContext('/app/src/file.ts', ['/app']);

      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        1,
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/app/src/AGENTS.md',
        'Project',
        'nested_traversal',
        { triggerFilePath: '/app/src/file.ts' },
      );
    });
  });

  // 【補足】AGENTS.md の中で `@./other.md` のように他ファイルを取り込む（@import）機能に関するフックの検証。
  // importParentMap は「取り込まれた子ファイル → 親ファイル」の対応表で、フックに parentFilePath として渡される。
  describe('include hooks for @imported files', () => {
    let mockHookSystem: {
      getRegistry: ReturnType<typeof vi.fn>;
      fireInstructionsLoadedEvent: ReturnType<typeof vi.fn>;
    };

    // 【補足】上の describe と同じく、フックが 1 つ登録されたフックシステムのモックを差し込む。
    function setupMockHookSystem() {
      mockHookSystem = {
        getRegistry: vi.fn().mockReturnValue({
          getHooksForEvent: vi.fn().mockReturnValue([{ id: 'test-hook' }]),
        }),
        fireInstructionsLoadedEvent: vi.fn().mockResolvedValue({ results: [] }),
      };
      vi.mocked(mockConfig.getHookSystem).mockReturnValue(
        mockHookSystem as unknown as ReturnType<Config['getHookSystem']>,
      );
    }

    // 【補足】setupMemoryMocks と同様だが、各ファイルに importParentMap（@import の親子関係）を付けて返す版。
    function setupMemoryMocksWithImports(
      globalPaths: string[] = [],
      projectPaths: string[] = [],
      importParentMaps?: Map<string, Map<string, string>>,
    ) {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue(
        globalPaths,
      );
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: projectPaths,
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockImplementation(
        async (paths) =>
          paths.map((p) => ({
            filePath: p,
            content: `content of ${p}`,
            importParentMap: importParentMaps?.get(p),
          })),
      );
    }

    it('should fire include hooks for @imported child files', async () => {
      setupMockHookSystem();
      const parentMap = new Map<string, string>([
        ['/app/imported.md', '/app/AGENTS.md'],
      ]);
      setupMemoryMocksWithImports(
        [],
        ['/app/AGENTS.md'],
        new Map([['/app/AGENTS.md', parentMap]]),
      );

      await memoryContextManager.refresh();

      // Should fire for the main file + the imported child
      // 本体ファイルと、取り込まれた子ファイルの両方で発火するはず
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        2,
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/app/AGENTS.md',
        'Project',
        'session_start',
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/app/imported.md',
        'Project',
        'include',
        { parentFilePath: '/app/AGENTS.md' },
      );
    });

    it('should not re-fire include hooks on second refresh (dedup)', async () => {
      setupMockHookSystem();
      const parentMap = new Map<string, string>([
        ['/app/imported.md', '/app/AGENTS.md'],
      ]);
      setupMemoryMocksWithImports(
        [],
        ['/app/AGENTS.md'],
        new Map([['/app/AGENTS.md', parentMap]]),
      );

      await memoryContextManager.refresh();
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        2,
      );

      mockHookSystem.fireInstructionsLoadedEvent.mockClear();
      await memoryContextManager.refresh();
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        0,
      );
    });

    it('should fire include hooks for JIT-discovered @imported files', async () => {
      setupMockHookSystem();
      setupMemoryMocksWithImports(['/global/AGENTS.md']);

      await memoryContextManager.refresh();
      mockHookSystem.fireInstructionsLoadedEvent.mockClear();

      const jitImportParentMap = new Map<string, string>([
        ['/app/src/helpers.md', '/app/src/AGENTS.md'],
      ]);
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [{ path: '/app/src/AGENTS.md', content: 'jit content' }],
        importParentMap: jitImportParentMap,
      });

      await memoryContextManager.discoverContext('/app/src/file.ts', ['/app']);

      // Should fire nested_traversal for the main file + include for the imported child
      // 本体ファイルには nested_traversal、取り込まれた子ファイルには include で発火するはず
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledTimes(
        2,
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/app/src/AGENTS.md',
        'Project',
        'nested_traversal',
        { triggerFilePath: '/app/src/file.ts' },
      );
      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/app/src/helpers.md',
        'Project',
        'include',
        {
          parentFilePath: '/app/src/AGENTS.md',
          triggerFilePath: '/app/src/file.ts',
        },
      );
    });

    // 【補足】取り込まれた子ファイルのメモリ種別は親から引き継ぐ（親がユーザーのグローバル AGENTS.md なら 'User'）。
    // 子ファイルのパス（/global/...）からは種別を判定しないことを確認している。
    it('should inherit parent memoryType for imported files', async () => {
      setupMockHookSystem();
      const parentMap = new Map<string, string>([
        ['/global/imported.md', `/home/user/${CONFIG_DIR}/AGENTS.md`],
      ]);
      setupMemoryMocksWithImports(
        [`/home/user/${CONFIG_DIR}/AGENTS.md`],
        [],
        new Map([[`/home/user/${CONFIG_DIR}/AGENTS.md`, parentMap]]),
      );

      await memoryContextManager.refresh();

      expect(mockHookSystem.fireInstructionsLoadedEvent).toHaveBeenCalledWith(
        '/global/imported.md',
        'User',
        'include',
        { parentFilePath: `/home/user/${CONFIG_DIR}/AGENTS.md` },
      );
    });
  });

  describe('memory_type normalization', () => {
    let mockHookSystem: {
      getRegistry: ReturnType<typeof vi.fn>;
      fireInstructionsLoadedEvent: ReturnType<typeof vi.fn>;
    };

    // 【補足】種別が判定できない場合でも 'unknown' ではなく 'Project' にフォールバックする
    // （フック側に想定外の値を渡さないため）。
    it('should use Project as fallback memoryType instead of unknown', async () => {
      mockHookSystem = {
        getRegistry: vi.fn().mockReturnValue({
          getHooksForEvent: vi.fn().mockReturnValue([{ id: 'test-hook' }]),
        }),
        fireInstructionsLoadedEvent: vi.fn().mockResolvedValue({ results: [] }),
      };
      vi.mocked(mockConfig.getHookSystem).mockReturnValue(
        mockHookSystem as unknown as ReturnType<Config['getHookSystem']>,
      );

      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: ['/app/AGENTS.md'],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockImplementation(
        async (paths) =>
          paths.map((p) => ({
            filePath: p,
            content: `content of ${p}`,
          })),
      );

      await memoryContextManager.refresh();

      // The hook should be called with 'Project' not 'unknown'
      // フックは 'unknown' ではなく 'Project' で呼ばれるべき
      const calls = mockHookSystem.fireInstructionsLoadedEvent.mock.calls;
      for (const call of calls) {
        expect(call[1]).not.toBe('unknown');
      }
    });
  });

  // 【補足】@import に問題があったときにユーザーへ警告（coreEvents.emitFeedback）を出すかの検証。
  //   - プロジェクト外のファイルの取り込みがブロックされた → 警告する（セキュリティ上、ユーザーに知らせる）
  //   - refresh 時の取り込み失敗 → 警告しない（誤検知が多いため）
  //   - JIT 探索時の取り込み失敗 → 警告する
  describe('import warning emissions', () => {
    beforeEach(() => {
      vi.spyOn(coreEvents, 'emitFeedback');
    });

    it('should emit warning for blocked external imports during refresh', async () => {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: ['/app/AGENTS.md'],
        local: [],
      });

      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        {
          filePath: '/app/AGENTS.md',
          content: 'Content with blocked import',
          blockedExternalImports: [
            {
              importPath: '../../outside/secret.md',
              resolvedPath: '/outside/secret.md',
              sourceFile: '/app/AGENTS.md',
            },
          ],
        },
      ]);

      await memoryContextManager.refresh();

      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('external @import(s) blocked'),
      );
    });

    it('should NOT emit warning for failed imports during refresh', async () => {
      // Failed @import warnings are intentionally suppressed on load/refresh to
      // avoid false positives from npm scoped-package mentions (e.g.
      // `@scope/pkg/file.js`) that get misread as file imports.
      //
      // 日本語
      // 読み込み/refresh 時の @import 失敗の警告は、意図的に抑制している。npm のスコープ付きパッケージへの
      // 言及（例: `@scope/pkg/file.js`）がファイルの取り込みと誤読され、誤検知の警告になるのを避けるため。
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: ['/app/AGENTS.md'],
        local: [],
      });

      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        {
          filePath: '/app/AGENTS.md',
          content: 'Content with failed import',
          failedImports: [
            {
              importPath: './nonexistent.md',
              resolvedPath: '/app/nonexistent.md',
              sourceFile: '/app/AGENTS.md',
              error: 'ENOENT: no such file or directory',
            },
          ],
        },
      ]);

      await memoryContextManager.refresh();

      expect(coreEvents.emitFeedback).not.toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('@import(s) failed'),
      );
    });

    it('should emit warning for failed imports during JIT discovery', async () => {
      // First do a basic refresh
      // まず基本的な refresh を行う
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: [],
        local: [],
      });
      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([]);
      await memoryContextManager.refresh();

      // Now simulate JIT discovery with failed import
      // 次に、取り込みに失敗した JIT 探索を模擬する
      vi.mocked(memoryDiscovery.loadJitSubdirectoryMemory).mockResolvedValue({
        files: [{ path: '/app/src/AGENTS.md', content: 'JIT content' }],
        failedImports: [
          {
            importPath: './missing.md',
            resolvedPath: '/app/src/missing.md',
            sourceFile: '/app/src/AGENTS.md',
            error: 'ENOENT: no such file or directory',
          },
        ],
      });

      await memoryContextManager.discoverContext('/app/src/file.ts', ['/app']);

      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('@import(s) failed'),
      );
    });

    it('should not emit warnings when no import issues', async () => {
      vi.mocked(memoryDiscovery.getGlobalMemoryPaths).mockResolvedValue([]);
      vi.mocked(memoryDiscovery.getEnvironmentMemoryPaths).mockResolvedValue({
        project: ['/app/AGENTS.md'],
        local: [],
      });

      vi.mocked(memoryDiscovery.readMemoryMdFiles).mockResolvedValue([
        {
          filePath: '/app/AGENTS.md',
          content: 'Clean content with no imports',
        },
      ]);

      await memoryContextManager.refresh();

      expect(coreEvents.emitFeedback).not.toHaveBeenCalled();
    });
  });
});
