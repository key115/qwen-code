/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { doctorCommand } from './doctorCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import * as doctorChecksModule from './doctorChecks.js';
import * as memoryDiagnosticsModule from '../../utils/memoryDiagnostics.js';
import * as cpuProfilerModule from '../../utils/cpuProfiler.js';
import { collectMemoryDiagnostics } from '@qwen-code/qwen-code-core';
import type { Content } from '@google/genai';
import type { DoctorCheckResult } from '../types.js';

// 【補足】このファイルの役割: スラッシュコマンド `/doctor`（doctorCommand.ts）の単体テスト。
// `/doctor` は次の機能を持つ（各テストはこれらの分岐を個別に検証する）:
//   /doctor                     : インストール・環境の診断（runDoctorChecks() の結果を表示）
//   /doctor memory [--sample] [--snapshot] [--json] : メモリー診断（サンプリング・ヒープスナップショット・JSON 出力）
//   /doctor cpu-profile [--duration <秒>]          : CPU プロファイルの記録
//   /doctor rollback            : スタンドアロン版の 1 つ前のバージョンへの巻き戻し
// 注意: 親コマンドの action に 'memory' を渡す経路は軽量版（utils/memoryDiagnostics.ts の getMemoryDiagnostics）、
// サブコマンド memory の action を直接呼ぶ経路はコアの詳細版（collectMemoryDiagnostics）を使う（--sample/--snapshot 時を除く）。
// モック方針: 診断ロジック（doctorChecks.js）・メモリー診断・CPU プロファイラーは自動モック（vi.mock(パス)）にし、
// 実際のヒープ書き出しやプロファイル記録を行わずに、コマンド側の分岐・表示・中断処理だけを検証する。
vi.mock('./doctorChecks.js');
vi.mock('../../utils/memoryDiagnostics.js');
vi.mock('../../utils/cpuProfiler.js');
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  collectMemoryDiagnostics: vi.fn(),
}));

describe('doctorCommand', () => {
  let mockContext: CommandContext;

  // 【補足】サブコマンド配列から memory サブコマンドを取り出すヘルパー（見つからなければその場でテスト失敗）。
  const getMemoryCommand = () => {
    const memoryCommand = doctorCommand.subCommands?.find(
      (command) => command.name === 'memory',
    );
    expect(memoryCommand).toBeDefined();
    return memoryCommand!;
  };

  // 【補足】runDoctorChecks() が返す診断結果のサンプル（pass 1 件・fail 1 件）。集計（summary）の検証に使う。
  const mockChecks: DoctorCheckResult[] = [
    {
      category: 'System',
      name: 'Node.js version',
      status: 'pass',
      message: 'v20.0.0',
    },
    {
      category: 'Authentication',
      name: 'API key',
      status: 'fail',
      message: 'not configured',
      detail: 'Run /auth to configure authentication.',
    },
  ];

  // 【補足】軽量版メモリー診断モジュール（utils/memoryDiagnostics.ts）の各関数に固定の戻り値を設定するヘルパー。
  // isHighHeapPressure は false（ヒープに余裕あり）を既定にし、スナップショット拒否のテストだけ true に上書きする。
  function mockMemoryDiagnostics() {
    vi.mocked(memoryDiagnosticsModule.getMemoryDiagnostics).mockReturnValue({
      generatedAt: '2026-05-15T12:00:00.000Z',
      process: {
        pid: 123,
        nodeVersion: 'v22.0.0',
        platform: 'linux',
        arch: 'x64',
        uptimeSeconds: 42,
      },
      memory: {
        rss: 100,
        heapTotal: 80,
        heapUsed: 40,
        external: 5,
        arrayBuffers: 2,
      },
      v8: {
        heapStatistics: {},
        heapSpaces: [],
      },
      activeHandles: { count: 3, unavailable: false },
      activeRequests: { count: 1, unavailable: false },
    });
    vi.mocked(memoryDiagnosticsModule.formatMemoryDiagnostics).mockReturnValue(
      'Memory diagnostics\nRSS: 100.0 MiB\nActive handles: 3',
    );
    vi.mocked(memoryDiagnosticsModule.writeMemoryHeapSnapshot).mockReturnValue(
      '/tmp/qwen-code-heap.heapsnapshot',
    );
    vi.mocked(
      memoryDiagnosticsModule.collectMemoryPressureSamples,
    ).mockResolvedValue([
      {
        index: 1,
        timestamp: '2026-05-15T12:00:00.000Z',
        rss: 100,
        heapTotal: 80,
        heapUsed: 40,
        external: 5,
        arrayBuffers: 2,
      },
    ]);
    vi.mocked(
      memoryDiagnosticsModule.formatMemoryPressureSamples,
    ).mockReturnValue('Memory pressure samples\nSample count: 1');
    vi.mocked(memoryDiagnosticsModule.isHighHeapPressure).mockReturnValue(
      false,
    );
  }

  // 【補足】既定は対話モード。ui.setPendingItem は「処理中…」の一時表示、ui.addItem は履歴への確定表示。
  // CPU プロファイラーは「記録中でない・開始/停止とも成功」、コアの collectMemoryDiagnostics は詳細な固定データを返す。
  beforeEach(() => {
    mockContext = createMockCommandContext({
      executionMode: 'interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    vi.mocked(doctorChecksModule.runDoctorChecks).mockResolvedValue(mockChecks);
    mockMemoryDiagnostics();
    vi.mocked(cpuProfilerModule.isCpuProfileRecording).mockReturnValue(false);
    vi.mocked(cpuProfilerModule.startCpuProfile).mockResolvedValue({
      ok: true,
    });
    vi.mocked(cpuProfilerModule.stopCpuProfile).mockResolvedValue({
      ok: true,
      filePath: '/tmp/qwen-code.cpuprofile',
    });
    vi.mocked(collectMemoryDiagnostics).mockResolvedValue({
      timestamp: '2026-05-01T10:00:00.000Z',
      uptimeSeconds: 60,
      memoryUsage: {
        heapUsed: 1_000,
        heapTotal: 2_000,
        rss: 3_000,
        external: 100,
        arrayBuffers: 50,
      },
      v8HeapStats: {
        heapSizeLimit: 4_000,
        totalHeapSize: 2_000,
        usedHeapSize: 1_000,
        mallocedMemory: 2_048,
        peakMallocedMemory: 4_096,
        detachedContexts: 0,
        nativeContexts: 1,
      },
      v8HeapSpaces: [
        {
          name: 'old_space',
          size: 4_096,
          used: 2_048,
          available: 2_048,
        },
        {
          name: 'new_space',
          size: 2_048,
          used: 1_024,
          available: 1_024,
        },
      ],
      resourceUsage: {
        maxRSS: 4 * 1024,
        maxRSSRaw: 4,
        maxRSSUnit: 'KiB',
        userCPUTime: 10,
        systemCPUTime: 20,
      },
      processTree: null,
      activeHandles: 2,
      activeRequests: 0,
      openFileDescriptors: null,
      smapsRollup: 'Rss:               5000 kB\nPss:               1000 kB\n',
      platform: 'darwin',
      nodeVersion: 'v20.19.0',
      analysis: {
        risks: [],
        recommendation: 'No obvious leak indicators.',
      },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】コマンド名と説明文を確認する。
  it('should have the correct name and description', () => {
    expect(doctorCommand.name).toBe('doctor');
    expect(doctorCommand.description).toBe(
      'Run installation and environment diagnostics',
    );
  });

  // 【補足】`/doctor` の引数補完: 入力された接頭辞に前方一致するサブコマンド名だけを返すことを確認する。
  // `await expect(promise).resolves.toEqual(...)` は Promise の解決値を検証する書き方。
  it('should complete memory subcommand names', async () => {
    await expect(doctorCommand.completion!(mockContext, '')).resolves.toEqual([
      'memory',
      'cpu-profile',
      'rollback',
    ]);
    await expect(
      doctorCommand.completion!(mockContext, 'mem'),
    ).resolves.toEqual(['memory']);
    await expect(
      doctorCommand.completion!(mockContext, 'cpu'),
    ).resolves.toEqual(['cpu-profile']);
    await expect(
      doctorCommand.completion!(mockContext, 'roll'),
    ).resolves.toEqual(['rollback']);
    await expect(doctorCommand.completion!(mockContext, 'x')).resolves.toEqual(
      [],
    );
  });

  // 【補足】対話モードの通常診断: まず「Running diagnostics...」を一時表示し、終わったら null で消してから、
  // 専用の履歴アイテム（type: 'doctor'）として結果と集計（pass/warn/fail の件数）を追加することを確認する。
  it('should show pending item and then add doctor item in interactive mode', async () => {
    await doctorCommand.action!(mockContext, '');

    expect(mockContext.ui.setPendingItem).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Running diagnostics...' }),
    );
    expect(mockContext.ui.setPendingItem).toHaveBeenCalledWith(null);
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'doctor',
        checks: mockChecks,
        summary: { pass: 1, warn: 0, fail: 1 },
      }),
      expect.any(Number),
    );
  });

  // 【補足】非対話モードでは画面に追加せず message を返す。fail が 1 件あるので messageType は error になる。
  it('should return JSON message in non-interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(mockContext, '');

    expect(result).toEqual(
      expect.objectContaining({
        type: 'message',
        messageType: 'error',
      }),
    );
    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】fail が無ければ非対話モードの messageType は info になることを確認する。
  it('should return info messageType when no failures', async () => {
    vi.mocked(doctorChecksModule.runDoctorChecks).mockResolvedValue([
      {
        category: 'System',
        name: 'Node.js version',
        status: 'pass',
        message: 'v20.0.0',
      },
    ]);

    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(mockContext, '');

    expect(result).toEqual(
      expect.objectContaining({
        type: 'message',
        messageType: 'info',
      }),
    );
  });

  // 【補足】`/doctor memory`（対話モード）: 通常の環境診断は行わず、軽量版メモリー診断のテキストを info として履歴に追加する。
  it('should render memory diagnostics in interactive mode', async () => {
    await doctorCommand.action!(mockContext, 'memory');

    expect(memoryDiagnosticsModule.getMemoryDiagnostics).toHaveBeenCalled();
    expect(memoryDiagnosticsModule.formatMemoryDiagnostics).toHaveBeenCalled();
    expect(doctorChecksModule.runDoctorChecks).not.toHaveBeenCalled();
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: expect.stringContaining('Memory diagnostics'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】`/doctor memory`（非対話モード）: 整形済みのメモリー診断テキストを message として返す。
  it('should return memory diagnostics in non-interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(mockContext, 'memory');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Memory diagnostics\nRSS: 100.0 MiB\nActive handles: 3',
    });
    expect(doctorChecksModule.runDoctorChecks).not.toHaveBeenCalled();
  });

  // 【補足】`--snapshot` でヒープスナップショット（V8 のヒープ全体をファイルに書き出したもの）を作成し、
  // 出力先パスと「機密データ（プロンプトやファイル内容）を含み得るので公開前に確認せよ」という警告を表示することを確認する。
  it('should capture a heap snapshot when requested', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(
      mockContext,
      'memory --snapshot',
    );

    expect(memoryDiagnosticsModule.writeMemoryHeapSnapshot).toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Memory diagnostics\nRSS: 100.0 MiB\nActive handles: 3\n\nHeap snapshot written: /tmp/qwen-code-heap.heapsnapshot\nHeap snapshot may contain prompts, file contents, tool results, and other sensitive data. Do not share it publicly without reviewing it first.',
    });
  });

  // 【補足】`--sample` で短時間のメモリー圧迫サンプル（一定間隔で数回メモリー使用量を測る）を取り、表示することを確認する。
  it('should render sampled memory diagnostics in interactive mode', async () => {
    await doctorCommand.action!(mockContext, 'memory --sample');

    expect(
      memoryDiagnosticsModule.collectMemoryPressureSamples,
    ).toHaveBeenCalled();
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: expect.stringContaining('Memory pressure samples'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】ヒープ使用率がすでに高いときは、スナップショット書き出し（自身も大量のメモリーを使う）でクラッシュしかねないので、
  // 書き出しをスキップしてエラーを返すことを確認する。
  it('should refuse heap snapshot when heap pressure is already high', async () => {
    vi.mocked(memoryDiagnosticsModule.isHighHeapPressure).mockReturnValue(true);

    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(
      mockContext,
      'memory --snapshot',
    );

    expect(
      memoryDiagnosticsModule.writeMemoryHeapSnapshot,
    ).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        messageType: 'error',
        content: expect.stringContaining('Heap snapshot skipped'),
      }),
    );
  });

  // 【補足】対話モードのスナップショット: 書き出しは同期処理で時間がかかるため、「書き出し中…」の一時表示を出してから消し、
  // 完了メッセージを履歴に追加することを確認する。
  it('should render heap snapshot diagnostics in interactive mode', async () => {
    await doctorCommand.action!(mockContext, 'memory --snapshot');

    expect(memoryDiagnosticsModule.writeMemoryHeapSnapshot).toHaveBeenCalled();
    expect(mockContext.ui.setPendingItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Writing heap snapshot, this may take a moment...',
      }),
    );
    expect(mockContext.ui.setPendingItem).toHaveBeenCalledWith(null);
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: expect.stringContaining('Heap snapshot written'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】`--sample --snapshot` 併用時: サンプル（3 回・1 秒間隔）を取り、その後ヒープ状態を再取得（getMemoryDiagnostics が計 2 回）してから
  // スナップショットを書くことを確認する。サンプル中にヒープが増えている可能性があるため再確認している。
  it('should render sampled heap snapshot diagnostics in interactive mode', async () => {
    await doctorCommand.action!(mockContext, 'memory --sample --snapshot');

    expect(
      memoryDiagnosticsModule.collectMemoryPressureSamples,
    ).toHaveBeenCalledWith({
      sampleCount: 3,
      intervalMs: 1000,
      signal: undefined,
    });
    expect(memoryDiagnosticsModule.getMemoryDiagnostics).toHaveBeenCalledTimes(
      2,
    );
    expect(memoryDiagnosticsModule.writeMemoryHeapSnapshot).toHaveBeenCalled();
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: expect.stringContaining('Memory pressure samples'),
      }),
      expect.any(Number),
    );
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: expect.stringContaining('Heap snapshot written'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】対話モードでスナップショットの書き出しが失敗したら、一時表示を消し、エラーアイテムとして表示することを確認する。
  it('should render heap snapshot failures as error items in interactive mode', async () => {
    vi.mocked(
      memoryDiagnosticsModule.writeMemoryHeapSnapshot,
    ).mockImplementation(() => {
      throw new Error('disk full');
    });

    await doctorCommand.action!(mockContext, 'memory --snapshot');

    expect(mockContext.ui.setPendingItem).toHaveBeenCalledWith(null);
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('Heap snapshot failed: disk full'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】中断（AbortSignal）の検証: 診断の整形中に中断された場合、副作用のあるスナップショット書き出しは行わず、
  // 何も表示しない（戻り値も undefined）ことを確認する。formatMemoryDiagnostics の中で abort() を呼んで「途中で中断」を再現している。
  it('should not write heap snapshot when aborted before the snapshot side effect', async () => {
    const abortController = new AbortController();
    vi.mocked(
      memoryDiagnosticsModule.formatMemoryDiagnostics,
    ).mockImplementation(() => {
      abortController.abort();
      return 'Memory diagnostics';
    });
    mockContext = createMockCommandContext({
      executionMode: 'interactive',
      abortSignal: abortController.signal,
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(
      mockContext,
      'memory --snapshot',
    );

    expect(result).toBeUndefined();
    expect(
      memoryDiagnosticsModule.writeMemoryHeapSnapshot,
    ).not.toHaveBeenCalled();
    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】非対話モードでスナップショットが失敗しても、取得済みのメモリー診断テキストは捨てずに、失敗理由と一緒にエラーとして返すことを確認する。
  it('should report heap snapshot failures without dropping memory diagnostics', async () => {
    vi.mocked(
      memoryDiagnosticsModule.writeMemoryHeapSnapshot,
    ).mockImplementation(() => {
      throw new Error('disk full');
    });
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(
      mockContext,
      'memory --snapshot',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'Memory diagnostics\nRSS: 100.0 MiB\nActive handles: 3\n\nHeap snapshot failed: disk full',
    });
  });

  // 【補足】非対話モードの `--sample`: 3 回・1 秒間隔でサンプルを取り、診断テキストとサンプル結果をつなげて返すことを確認する。
  it('should capture a short memory pressure sample when requested', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(mockContext, 'memory --sample');

    expect(
      memoryDiagnosticsModule.collectMemoryPressureSamples,
    ).toHaveBeenCalledWith({
      sampleCount: 3,
      intervalMs: 1000,
      signal: undefined,
    });
    expect(
      memoryDiagnosticsModule.formatMemoryPressureSamples,
    ).toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Memory diagnostics\nRSS: 100.0 MiB\nActive handles: 3\n\nMemory pressure samples\nSample count: 1',
    });
  });

  // 【補足】サンプリング完了直後に中断された場合は、既に得られたサンプル結果は表示する（作業を無駄にしない）ことを確認する。
  it('should render completed sample diagnostics when aborted after sampling', async () => {
    const abortController = new AbortController();
    vi.mocked(
      memoryDiagnosticsModule.collectMemoryPressureSamples,
    ).mockImplementation(async () => {
      abortController.abort();
      return [
        {
          index: 1,
          timestamp: '2026-05-15T12:00:00.000Z',
          rss: 100,
          heapTotal: 80,
          heapUsed: 40,
          external: 5,
          arrayBuffers: 2,
        },
      ];
    });

    mockContext = createMockCommandContext({
      executionMode: 'interactive',
      abortSignal: abortController.signal,
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(mockContext, 'memory --sample');

    expect(result).toBeUndefined();
    expect(
      memoryDiagnosticsModule.collectMemoryPressureSamples,
    ).toHaveBeenCalled();
    expect(
      memoryDiagnosticsModule.formatMemoryPressureSamples,
    ).toHaveBeenCalled();
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: expect.stringContaining('Memory pressure samples'),
      }),
      expect.any(Number),
    );
    expect(doctorChecksModule.runDoctorChecks).not.toHaveBeenCalled();
  });

  // 【補足】サンプリング後にもう一度ヒープ圧迫を確認し、高ければスナップショットをスキップすることを確認する。
  it('should recheck heap pressure after sampling before writing snapshot', async () => {
    vi.mocked(memoryDiagnosticsModule.isHighHeapPressure).mockReturnValue(true);

    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(
      mockContext,
      'memory --sample --snapshot',
    );

    expect(memoryDiagnosticsModule.getMemoryDiagnostics).toHaveBeenCalledTimes(
      2,
    );
    expect(
      memoryDiagnosticsModule.writeMemoryHeapSnapshot,
    ).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        messageType: 'error',
        content: expect.stringContaining('Heap snapshot skipped'),
      }),
    );
  });

  // 【補足】診断の取得前に既に中断されていれば、何も取得・表示しないことを確認する。
  it('should stop memory diagnostics when aborted before collection', async () => {
    const abortController = new AbortController();
    abortController.abort();

    mockContext = createMockCommandContext({
      executionMode: 'interactive',
      abortSignal: abortController.signal,
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(mockContext, 'memory');

    expect(result).toBeUndefined();
    expect(memoryDiagnosticsModule.getMemoryDiagnostics).not.toHaveBeenCalled();
    expect(
      memoryDiagnosticsModule.formatMemoryDiagnostics,
    ).not.toHaveBeenCalled();
    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
    expect(doctorChecksModule.runDoctorChecks).not.toHaveBeenCalled();
  });

  // 【補足】診断の取得直後に中断された場合は、整形も表示もしないことを確認する（取得関数の中で abort() を呼んで再現）。
  it('should not add memory diagnostics when aborted after collection', async () => {
    const abortController = new AbortController();
    vi.mocked(memoryDiagnosticsModule.getMemoryDiagnostics).mockImplementation(
      () => {
        const diagnostics = {
          generatedAt: '2026-05-15T12:00:00.000Z',
          process: {
            pid: 123,
            nodeVersion: 'v22.0.0',
            platform: 'linux' as const,
            arch: 'x64',
            uptimeSeconds: 42,
          },
          memory: {
            rss: 100,
            heapTotal: 80,
            heapUsed: 40,
            external: 5,
            arrayBuffers: 2,
          },
          v8: {
            heapStatistics: {},
            heapSpaces: [],
          },
          activeHandles: { count: 3, unavailable: false },
          activeRequests: { count: 1, unavailable: false },
        };
        abortController.abort();
        return diagnostics;
      },
    );

    mockContext = createMockCommandContext({
      executionMode: 'interactive',
      abortSignal: abortController.signal,
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await doctorCommand.action!(mockContext, 'memory');

    expect(result).toBeUndefined();
    expect(memoryDiagnosticsModule.getMemoryDiagnostics).toHaveBeenCalled();
    expect(
      memoryDiagnosticsModule.formatMemoryDiagnostics,
    ).not.toHaveBeenCalled();
    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
    expect(doctorChecksModule.runDoctorChecks).not.toHaveBeenCalled();
  });

  // 【補足】通常診断（`/doctor`）でも中断されたら結果を表示しない。ただし一時表示の消去（setPendingItem(null)）は
  // finally ブロックで必ず行われることを確認する（消し忘れると「処理中」表示が残り続ける）。
  it('should not add item when aborted', async () => {
    const abortController = new AbortController();
    abortController.abort();

    mockContext = createMockCommandContext({
      executionMode: 'interactive',
      abortSignal: abortController.signal,
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    await doctorCommand.action!(mockContext, '');

    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
    // setPendingItem(null) should still be called via finally
    // 日本語: setPendingItem(null) は finally 経由で必ず呼ばれるはず
    expect(mockContext.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  // 【補足】ここからはサブコマンド memory の action を直接呼ぶ経路（コアの collectMemoryDiagnostics による詳細版）。
  // `--json` 指定時は、診断結果を JSON 文字列として返す（ツールや別プログラムで解析しやすくするため）。
  it('should return memory diagnostics as JSON for /doctor memory --json', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await getMemoryCommand().action!(mockContext, '--json');

    expect(doctorChecksModule.runDoctorChecks).not.toHaveBeenCalled();
    expect(collectMemoryDiagnostics).toHaveBeenCalledTimes(1);
    expect(result).toEqual(
      expect.objectContaining({
        type: 'message',
        messageType: 'info',
      }),
    );
    expect(
      JSON.parse(result?.type === 'message' ? result.content : '{}'),
    ).toMatchObject({
      memoryUsage: {
        heapUsed: 1_000,
      },
      analysis: {
        risks: [],
      },
    });
  });

  // 【補足】`--json` なしでは「キー: 値」形式の読みやすいテキストを返し、バイト数は KB などの単位で表示することを確認する。
  it('should return a readable memory diagnostics summary for /doctor memory', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await getMemoryCommand().action!(mockContext, '');

    expect(result).toEqual(
      expect.objectContaining({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Memory Diagnostics'),
      }),
    );
    expect(result?.type === 'message' ? result.content : '').toContain(
      'heapUsed',
    );
    expect(result?.type === 'message' ? result.content : '').toContain(
      'v8MallocedMemory: 2.0 KB',
    );
  });

  // 【補足】小さな値（1,000 バイト）を MiB に丸めて 0 と表示せず、KB で表示することを確認する。
  it('should render small memory values without rounding to zero MiB', async () => {
    const result = await getMemoryCommand().action!(mockContext, '');

    expect(result?.type === 'message' ? result.content : '').toContain(
      'heapUsed: 1.0 KB',
    );
    expect(result?.type === 'message' ? result.content : '').not.toContain(
      'heapUsed: 0.0 MB',
    );
  });

  // 【補足】詳細版メモリー診断に、セッション ID と CLI のバージョンが渡されることを確認する（診断レポートに記録し、問題報告に使うため）。
  it('should pass session metadata to memory diagnostics', async () => {
    const getSessionId = vi.fn(() => 'session-123');
    const getCliVersion = vi.fn(() => '0.15.11');
    mockContext = createMockCommandContext({
      services: {
        config: {
          getSessionId,
          getCliVersion,
        },
      },
    } as unknown as CommandContext);

    await getMemoryCommand().action!(mockContext, '--json');

    expect(collectMemoryDiagnostics).toHaveBeenCalledWith({
      sessionId: 'session-123',
      qwenVersion: '0.15.11',
    });
  });

  // 【補足】「ツール結果の保持（tool result retention）」統計のテスト群。
  // 会話履歴に残った大きなツール結果は、以降の毎ターン送信されてコンテキスト（トークン）とメモリーを消費し続ける。
  // /doctor memory はそれを数え、「ツールごとの出力上限（budget, maxOutputChars）を超えた結果」が
  // モデル用の履歴・UI の表示履歴・圧縮（/compress）の入力にどれだけ残っているかを報告する。
  // history は 100 文字（小）と 65,000 文字（shell の上限 30,000 を超える大）の 2 件の shell 結果を持つ。
  describe('tool result retention', () => {
    const history: Content[] = [
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'shell',
              response: { output: 'x'.repeat(100) },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'shell',
              response: { output: 'y'.repeat(65_000) },
            },
          },
        ],
      },
    ];

    // 【補足】保持統計の計算に必要な Config を持つ非対話コンテキストを作るヘルパー。
    // - history: モデルに送る会話履歴（getLlmClient().getHistoryShallow() が返す）。
    // - uiHistory: 画面に表示済みの履歴（ui.history）。
    // - historyThrows: true なら履歴取得で例外を投げさせ、劣化動作を検証する。
    // getTruncateToolOutputThreshold（ツール出力の切り詰め閾値 25,000）は、上限が分からないツールの代替値になる。
    function contextWithHistory(
      history: Content[],
      uiHistory: CommandContext['ui']['history'] = [],
      options: { historyThrows?: boolean } = {},
    ): CommandContext {
      return createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getSessionId: () => 'test-session',
            getCliVersion: () => '0.0.0',
            getTruncateToolOutputThreshold: () => 25_000,
            getLlmClient: () => ({
              getHistoryShallow: () => {
                if (options.historyThrows) {
                  throw new Error('history unavailable');
                }
                return history;
              },
            }),
            getToolRegistry: () => ({
              // Registry is keyed by canonical names (ShellTool 30k,
              // grep_search 100); legacy aliases must be canonicalized
              // before lookup.
              // 日本語
              // レジストリは正規名（ShellTool は 30k、grep_search は 100）をキーにしている。
              // 旧名（別名）は検索前に正規名へ変換しなければならない。
              getTool: (name: string) =>
                name === 'shell'
                  ? { maxOutputChars: 30_000 }
                  : name === 'grep_search'
                    ? { maxOutputChars: 100 }
                    : name === 'mcp_tool'
                      ? { maxOutputChars: 500_000 }
                      : undefined,
              // Display names as stored in IndividualToolCallDisplay.name;
              // the diagnostics builds a displayName → budget map from
              // these because UI history uses display names, not registry
              // keys.
              // 日本語
              // IndividualToolCallDisplay.name に保存されている表示名（display name）。
              // UI 履歴はレジストリのキーではなく表示名を使うため、診断処理はこれらから「表示名 → 上限」の対応表を作る。
              getAllTools: () => [
                { displayName: 'Shell', maxOutputChars: 30_000 },
                { displayName: 'Grep', maxOutputChars: 100 },
                { displayName: 'MCP Tool', maxOutputChars: 500_000 },
              ],
            }),
          },
        },
        ui: {
          addItem: vi.fn(),
          setPendingItem: vi.fn(),
          history: uiHistory,
        },
      } as unknown as CommandContext);
    }

    // 【補足】読みやすいレポートに保持統計の節が含まれ、件数・上限超過数・UI 履歴/圧縮入力での重複状況と、
    // 「/compress で領域を回収できる」という助言が表示されることを確認する。
    // 圧縮入力とは参照を共有しているので「追加のコピーは無い」と明記される。
    it('should include retention stats in the readable report', async () => {
      const result = await getMemoryCommand().action!(
        contextWithHistory(history),
        '',
      );

      const content = result?.type === 'message' ? result.content : '';
      expect(content).toContain('Tool result retention');
      expect(content).toContain('Tool results in history: 2');
      expect(content).toContain('Oversized results (above tool budget): 1');
      expect(content).toContain(
        'Oversized also rendered in UI history: 0 item(s)',
      );
      expect(content).toContain(
        'Oversized also in compression input: yes (shared by reference, no extra copy)',
      );
      expect(content).toContain('/compress can reclaim space');
    });

    // 【補足】UI 履歴（tool_group の各ツール表示）に大きな出力が描画されている件数を数えることを確認する。
    // 上限の 2 倍を超えたものだけを数え、モデル応答（type: 'gemini'）はツール出力ではないので数えない。
    it('should detect tool outputs rendered in UI history', async () => {
      const uiHistory = [
        {
          type: 'tool_group',
          tools: [
            // Above 2x shell's 30k budget: counted.
            // 日本語: shell の上限 30k の 2 倍を超える → 数える。
            { name: 'shell', resultDisplay: 'y'.repeat(65_000) },
            // Compliant high-budget render: not counted.
            // 日本語: 上限の大きいツールの、上限内の描画 → 数えない。
            { name: 'mcp_tool', resultDisplay: 'm'.repeat(40_000) },
            { name: 'shell', resultDisplay: 'small' },
          ],
        },
        // Model responses must not be counted as tool-output duplication.
        // 日本語: モデルの応答はツール出力の重複として数えてはならない。
        { type: 'gemini', text: 'z'.repeat(35_000) },
      ] as unknown as CommandContext['ui']['history'];

      const result = await getMemoryCommand().action!(
        contextWithHistory(history, uiHistory),
        '',
      );

      const content = result?.type === 'message' ? result.content : '';
      expect(content).toContain(
        'Oversized also rendered in UI history: 1 item(s)',
      );
    });

    // 【補足】旧ツール名（search_file_content）で記録された結果も、正規名（grep_search）の上限で判定されることを確認する。
    it('should canonicalize legacy tool names when resolving budgets', async () => {
      // History records the raw request name; 801 measured chars exceed
      // 2x100+slack only when the alias resolves to grep_search's budget.
      // 日本語
      // 履歴にはリクエスト時の生の名前が記録される。計測された 801 文字が 2×100+余裕分を超えるのは、
      // 別名が grep_search の上限に解決された場合だけ。
      const aliasedHistory: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'search_file_content',
                response: { output: 'a'.repeat(801) },
              },
            },
          ],
        },
      ];

      const result = await getMemoryCommand().action!(
        contextWithHistory(aliasedHistory),
        '',
      );

      const content = result?.type === 'message' ? result.content : '';
      expect(content).toContain('Oversized results (above tool budget): 1');
    });

    // 【補足】UI 履歴の上限は、レジストリのキーではなく表示名で引くことを確認する。
    it('should resolve UI budgets by display name, not registry key', async () => {
      // IndividualToolCallDisplay.name stores the tool's displayName
      // (e.g. 'Shell'), not the registry key (e.g. 'shell'). Without the
      // displayName → budget map, getTool('Shell') returns undefined and
      // the budget falls back to the global threshold (25k), falsely
      // counting a 28k output as oversized (28k > 25k). With the map,
      // 'Shell' resolves to 30k and 28k < 30k → not oversized.
      // 日本語
      // IndividualToolCallDisplay.name にはレジストリのキー（例 'shell'）ではなく表示名（例 'Shell'）が入っている。
      // 「表示名 → 上限」の対応表が無いと getTool('Shell') は undefined を返し、上限はグローバル閾値（25k）に
      // フォールバックして、28k の出力を誤って上限超過と数えてしまう（28k > 25k）。
      // 対応表があれば 'Shell' は 30k に解決され、28k < 30k なので上限超過にならない。
      const uiHistory = [
        {
          type: 'tool_group',
          tools: [{ name: 'Shell', resultDisplay: 'x'.repeat(28_000) }],
        },
      ] as unknown as CommandContext['ui']['history'];

      const result = await getMemoryCommand().action!(
        contextWithHistory(history, uiHistory),
        '',
      );

      const content = result?.type === 'message' ? result.content : '';
      expect(content).toContain(
        'Oversized also rendered in UI history: 0 item(s)',
      );
    });

    // 【補足】`--json` 出力にも toolResultRetention として保持統計が含まれることを確認する。
    it('should include retention stats in --json output', async () => {
      const result = await getMemoryCommand().action!(
        contextWithHistory(history),
        '--json',
      );

      const parsed = JSON.parse(
        result?.type === 'message' ? result.content : '{}',
      ) as { toolResultRetention?: Record<string, number> };
      expect(parsed.toolResultRetention).toMatchObject({
        toolResultCount: 2,
        oversizedResultCount: 1,
        // Fallback is the configured global threshold, not the constant.
        // 日本語: フォールバック値は定数ではなく、設定されたグローバル閾値。
        oversizedThresholdChars: 25_000,
        largeOutputsInUIHistory: 0,
        presentInCompressionInput: true,
      });
      expect(
        parsed.toolResultRetention?.['largestResultChars'],
      ).toBeGreaterThan(40_000);
    });

    // 【補足】履歴を取得できない（Config が無い）ときは、JSON から toolResultRetention 自体を省くことを確認する。
    it('should omit toolResultRetention from --json when history is unavailable', async () => {
      const result = await getMemoryCommand().action!(
        createMockCommandContext({
          executionMode: 'non_interactive',
          ui: {
            addItem: vi.fn(),
            setPendingItem: vi.fn(),
          },
        } as unknown as CommandContext),
        '--json',
      );

      const parsed = JSON.parse(
        result?.type === 'message' ? result.content : '{}',
      ) as Record<string, unknown>;
      expect(parsed).not.toHaveProperty('toolResultRetention');
    });

    // 【補足】切り詰めが無効（閾値が Infinity）の場合、UI 表示を誤って上限超過と数えないことを確認する。
    it('should not flag UI displays as oversized when truncation is disabled', async () => {
      // When truncation is disabled, getTruncateToolOutputThreshold returns
      // Infinity; UI displays must not be false-positive counted.
      // 日本語
      // 切り詰めが無効なとき、getTruncateToolOutputThreshold は Infinity を返す。
      // UI 表示が誤検知（false positive）で数えられてはならない。
      const uiHistory = [
        {
          type: 'tool_group',
          tools: [{ name: 'shell', resultDisplay: 'x'.repeat(50_000) }],
        },
      ] as unknown as CommandContext['ui']['history'];
      const ctx = createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getSessionId: () => 'test-session',
            getCliVersion: () => '0.0.0',
            getTruncateToolOutputThreshold: () => Number.POSITIVE_INFINITY,
            getLlmClient: () => ({
              getHistoryShallow: () => [],
            }),
            getToolRegistry: () => ({
              getTool: () => undefined,
              getAllTools: () => [],
            }),
          },
        },
        ui: {
          addItem: vi.fn(),
          setPendingItem: vi.fn(),
          history: uiHistory,
        },
      } as unknown as CommandContext);
      const result = await getMemoryCommand().action!(ctx, '--json');
      const parsed = JSON.parse(
        result?.type === 'message' ? result.content : '{}',
      ) as { toolResultRetention?: { largeOutputsInUIHistory?: number } };
      expect(parsed.toolResultRetention?.largeOutputsInUIHistory).toBe(0);
    });

    // 【補足】レジストリに存在しないツール名は、グローバル閾値（25k）を上限として扱うことを確認する。
    it('should fall back to the global threshold for unresolvable tool names', async () => {
      // A tool no longer in the registry (e.g. removed extension) falls
      // back to the global threshold (25k); only displays above 2x that
      // are counted.
      // 日本語
      // レジストリに無くなったツール（例: 削除された拡張機能のもの）はグローバル閾値（25k）にフォールバックし、
      // その 2 倍を超える表示だけが数えられる。
      const uiHistory = [
        {
          type: 'tool_group',
          tools: [
            // 50k > 2x25k: counted.
            // 日本語: 50k > 2×25k → 数える。
            { name: 'removed_ext', resultDisplay: 'z'.repeat(50_001) },
            // 40k < 2x25k: not counted.
            // 日本語: 40k < 2×25k → 数えない。
            { name: 'removed_ext', resultDisplay: 'z'.repeat(40_000) },
          ],
        },
      ] as unknown as CommandContext['ui']['history'];
      const result = await getMemoryCommand().action!(
        contextWithHistory(history, uiHistory),
        '',
      );
      const content = result?.type === 'message' ? result.content : '';
      expect(content).toContain(
        'Oversized also rendered in UI history: 1 item(s)',
      );
    });

    // 【補足】履歴の読み取りで例外が出ても、保持統計の節だけを省き、残りのレポートは通常どおり返すことを確認する。
    it('should omit the retention section when reading history throws', async () => {
      const result = await getMemoryCommand().action!(
        contextWithHistory(history, [], { historyThrows: true }),
        '',
      );

      const content = result?.type === 'message' ? result.content : '';
      expect(content).not.toContain('Tool result retention');
      // Graceful degradation only: the rest of the report must survive
      // intact (a dropped guard would replace it with an error message).
      // 日本語
      // 劣化は穏やかでなければならない: レポートの残りはそのまま残ること
      // （ガード処理が無くなると、レポート全体がエラーメッセージに置き換わってしまう）。
      expect(content).toContain('timestamp: 2026-05-01T10:00:00.000Z');
      expect(result?.type).not.toBe('error');
    });

    // 【補足】上限超過の結果が無い健全なセッションでは、「圧縮入力: no」と表示し、/compress の助言は出さないことを確認する。
    it('should render the compliant-session shape without compression advice', async () => {
      const compliantHistory: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: 'x'.repeat(100) },
              },
            },
          ],
        },
      ];

      const result = await getMemoryCommand().action!(
        contextWithHistory(compliantHistory),
        '',
      );

      const content = result?.type === 'message' ? result.content : '';
      expect(content).toContain('Oversized results (above tool budget): 0');
      expect(content).toContain('Oversized also in compression input: no');
      expect(content).not.toContain('/compress can reclaim space');
    });

    // 【補足】対話モードの `/doctor memory`（親コマンド経由の軽量版）でも、保持統計の節が表示されることを確認する。
    it('should include retention stats in the interactive memory report', async () => {
      const context = createMockCommandContext({
        executionMode: 'interactive',
        services: {
          config: {
            getSessionId: () => 'test-session',
            getCliVersion: () => '0.0.0',
            getLlmClient: () => ({
              getHistoryShallow: () => history,
            }),
          },
        },
        ui: {
          addItem: vi.fn(),
          setPendingItem: vi.fn(),
        },
      } as unknown as CommandContext);

      await doctorCommand.action!(context, 'memory');

      expect(context.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: expect.stringContaining('Tool result retention'),
        }),
        expect.any(Number),
      );
    });

    // 【補足】会話履歴が無い（Config が無い）場合は、テキストレポートからも保持統計の節を省くことを確認する。
    it('should omit the retention section when no chat history is available', async () => {
      const result = await getMemoryCommand().action!(
        createMockCommandContext({
          executionMode: 'non_interactive',
          ui: {
            addItem: vi.fn(),
            setPendingItem: vi.fn(),
          },
        } as unknown as CommandContext),
        '',
      );

      const content = result?.type === 'message' ? result.content : '';
      expect(content).not.toContain('Tool result retention');
    });
  });

  // 【補足】memory が本物のサブコマンドとして登録され、引数ヒントが正しいことを確認する（補完メニューや直接解決に使われる）。
  it('should register memory as a real doctor subcommand', () => {
    expect(doctorCommand.subCommands?.map((command) => command.name)).toContain(
      'memory',
    );
    expect(getMemoryCommand().argumentHint).toBe(
      '[--json] [--sample] [--snapshot]',
    );
  });

  // 【補足】サブコマンド経由でも `--sample` 指定時は軽量版の経路（サンプリング）を使い、詳細版（collectMemoryDiagnostics）は呼ばないことを確認する。
  it('should support sampled memory diagnostics through the memory subcommand', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await getMemoryCommand().action!(mockContext, '--sample');

    expect(
      memoryDiagnosticsModule.collectMemoryPressureSamples,
    ).toHaveBeenCalledWith({
      sampleCount: 3,
      intervalMs: 1000,
      signal: undefined,
    });
    expect(collectMemoryDiagnostics).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Memory diagnostics\nRSS: 100.0 MiB\nActive handles: 3\n\nMemory pressure samples\nSample count: 1',
    });
  });

  // 【補足】サブコマンド経由の `--snapshot` も軽量版の経路でスナップショットを書き、詳細版は呼ばないことを確認する。
  it('should support heap snapshots through the memory subcommand', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await getMemoryCommand().action!(mockContext, '--snapshot');

    expect(memoryDiagnosticsModule.writeMemoryHeapSnapshot).toHaveBeenCalled();
    expect(collectMemoryDiagnostics).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Memory diagnostics\nRSS: 100.0 MiB\nActive handles: 3\n\nHeap snapshot written: /tmp/qwen-code-heap.heapsnapshot\nHeap snapshot may contain prompts, file contents, tool results, and other sensitive data. Do not share it publicly without reviewing it first.',
    });
  });

  // 【補足】詳細版の分析でリスク（ヒープ圧迫など）が検出された場合、エラーではなく warning として返し、
  // リスクの内容と推奨事項を表示することを確認する（診断自体は成功しているため）。
  it('should render risk indicators without failing memory diagnostics', async () => {
    vi.mocked(collectMemoryDiagnostics).mockResolvedValue({
      timestamp: '2026-05-01T10:00:00.000Z',
      uptimeSeconds: 60,
      memoryUsage: {
        heapUsed: 3_500,
        heapTotal: 4_000,
        rss: 8_000,
        external: 100,
        arrayBuffers: 50,
      },
      v8HeapStats: {
        heapSizeLimit: 4_000,
        totalHeapSize: 4_000,
        usedHeapSize: 3_500,
        mallocedMemory: 10,
        peakMallocedMemory: 20,
        detachedContexts: 0,
        nativeContexts: 1,
      },
      resourceUsage: {
        maxRSS: 8 * 1024,
        maxRSSRaw: 8,
        maxRSSUnit: 'KiB',
        userCPUTime: 10,
        systemCPUTime: 20,
      },
      processTree: null,
      activeHandles: 2,
      activeRequests: 0,
      v8HeapSpaces: null,
      openFileDescriptors: null,
      smapsRollup: null,
      platform: 'darwin',
      nodeVersion: 'v20.19.0',
      analysis: {
        risks: [{ type: 'heap-pressure', message: 'Heap pressure detected.' }],
        recommendation: '1 potential leak indicator(s) found.',
      },
    });
    const result = await getMemoryCommand().action!(mockContext, '');

    expect(result).toEqual(
      expect.objectContaining({
        type: 'message',
        messageType: 'warning',
      }),
    );
    expect(result?.type === 'message' ? result.content : '').toContain(
      'heap-pressure: Heap pressure detected.',
    );
    expect(result?.type === 'message' ? result.content : '').toContain(
      'recommendation: 1 potential leak indicator(s) found.',
    );
    expect(result?.type === 'message' ? result.content : '').not.toContain(
      'recommendation: WARNING:',
    );
  });

  // 【補足】既に中断されていれば、詳細版の診断を開始せず undefined を返すことを確認する。
  it('should skip memory diagnostics when already aborted', async () => {
    const abortController = new AbortController();
    abortController.abort();
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      abortSignal: abortController.signal,
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await getMemoryCommand().action!(mockContext, '');

    expect(result).toBeUndefined();
    expect(collectMemoryDiagnostics).not.toHaveBeenCalled();
  });

  // 【補足】詳細版の診断が失敗した場合、原因を含むエラーメッセージを返すことを確認する。
  it('should return an error message when memory diagnostics fail', async () => {
    vi.mocked(collectMemoryDiagnostics).mockRejectedValueOnce(
      new Error('probe failed'),
    );

    const result = await getMemoryCommand().action!(mockContext, '');

    expect(result).toEqual(
      expect.objectContaining({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('probe failed'),
      }),
    );
  });

  // 【補足】未知の引数（--bogus）は、診断を行わずに使い方の案内付きエラーにすることを確認する。
  it('should reject unknown arguments with a usage hint', async () => {
    const result = await getMemoryCommand().action!(mockContext, '--bogus');

    expect(collectMemoryDiagnostics).not.toHaveBeenCalled();
    expect(result).toEqual(
      expect.objectContaining({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('--bogus'),
      }),
    );
    expect(result?.type === 'message' ? result.content : '').toContain(
      '/doctor memory [--json] [--sample] [--snapshot]',
    );
  });

  // 【補足】Linux の /proc/<pid>/smaps_rollup の内容に期待する "Rss:" 行が無いなど形式が崩れている場合、
  // 「available」と誤表示せず「parse error」と内容の一部を表示することを確認する。
  it('should show a parse error marker for malformed smaps rollup data', async () => {
    vi.mocked(collectMemoryDiagnostics).mockResolvedValueOnce({
      timestamp: '2026-05-01T10:00:00.000Z',
      uptimeSeconds: 60,
      memoryUsage: {
        heapUsed: 1_000,
        heapTotal: 2_000,
        rss: 3_000,
        external: 100,
        arrayBuffers: 50,
      },
      v8HeapStats: {
        heapSizeLimit: 4_000,
        totalHeapSize: 2_000,
        usedHeapSize: 1_000,
        mallocedMemory: 2_048,
        peakMallocedMemory: 4_096,
        detachedContexts: 0,
        nativeContexts: 1,
      },
      v8HeapSpaces: null,
      resourceUsage: {
        maxRSS: 4 * 1024,
        maxRSSRaw: 4,
        maxRSSUnit: 'KiB',
        userCPUTime: 10,
        systemCPUTime: 20,
      },
      processTree: null,
      activeHandles: 2,
      activeRequests: 0,
      openFileDescriptors: null,
      smapsRollup: 'Pss:               1000 kB\n',
      platform: 'linux',
      nodeVersion: 'v20.19.0',
      analysis: {
        risks: [],
        recommendation: 'No obvious leak indicators.',
      },
    });

    const result = await getMemoryCommand().action!(mockContext, '');
    const content = result?.type === 'message' ? result.content : '';

    expect(content).toContain('smapsRollup: parse error: Pss:');
    expect(content).not.toContain('smapsRollup: available');
  });

  // 【補足】診断データの取得と結果返却の間に中断された場合、JSON 出力も抑止して undefined を返すことを確認する。
  it('should suppress JSON output when aborted between probe and return', async () => {
    const abortController = new AbortController();
    vi.mocked(collectMemoryDiagnostics).mockImplementationOnce(async () => {
      abortController.abort();
      return {
        timestamp: '2026-05-01T10:00:00.000Z',
        uptimeSeconds: 1,
        memoryUsage: {
          heapUsed: 1,
          heapTotal: 1,
          rss: 1,
          external: 0,
          arrayBuffers: 0,
        },
        v8HeapStats: {
          heapSizeLimit: 1,
          totalHeapSize: 1,
          usedHeapSize: 1,
          mallocedMemory: 0,
          peakMallocedMemory: 0,
          detachedContexts: 0,
          nativeContexts: 1,
        },
        resourceUsage: {
          maxRSS: 0,
          maxRSSRaw: 0,
          maxRSSUnit: 'KiB',
          userCPUTime: 0,
          systemCPUTime: 0,
        },
        processTree: null,
        activeHandles: 0,
        activeRequests: 0,
        v8HeapSpaces: null,
        openFileDescriptors: null,
        smapsRollup: null,
        platform: 'darwin',
        nodeVersion: 'v20.19.0',
        analysis: { risks: [], recommendation: '' },
      };
    });

    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      abortSignal: abortController.signal,
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    const result = await getMemoryCommand().action!(mockContext, '--json');

    expect(result).toBeUndefined();
  });

  // 【補足】読みやすい要約に、V8 のコンテキスト数・最大 RSS・CPU 時間・smaps の Rss・ヒープ空間ごとの使用量などの
  // 拡張項目が含まれることを確認する。
  it('should render expanded fields in readable summary', async () => {
    const result = await getMemoryCommand().action!(mockContext, '');
    const content = result?.type === 'message' ? result.content : '';

    expect(content).toContain('detachedContexts: 0');
    expect(content).toContain('nativeContexts: 1');
    expect(content).toContain('maxRSS:');
    expect(content).toContain('userCPUTime:');
    expect(content).toContain('systemCPUTime:');
    expect(content).toContain('smapsRollup: Rss: 5000 kB');
    expect(content).toContain('v8HeapSpaces:');
    expect(content).toContain('old_space: used 2.0 KB');
  });

  // 【補足】親コマンド `/doctor` の引数ヒントにサブコマンドとオプションが一通り表示されることを確認する。
  it('should advertise the memory subcommand on the parent doctor argumentHint', () => {
    expect(doctorCommand.argumentHint).toBe(
      '[memory|cpu-profile|rollback] [--sample] [--snapshot] [--duration]',
    );
  });

  // 【補足】`cpu-profile --duration` に整数以外（'1.5' や '2s'）を渡すと、記録を開始せずに使い方と範囲のエラーを返すことを確認する。
  // ループ内で各値を試すため、毎回 startCpuProfile の呼び出し履歴を mockClear() で消している。
  it('should reject non-integer cpu profile durations before recording', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      ui: {
        addItem: vi.fn(),
        setPendingItem: vi.fn(),
      },
    } as unknown as CommandContext);

    for (const duration of ['1.5', '2s']) {
      vi.mocked(cpuProfilerModule.startCpuProfile).mockClear();

      const result = await doctorCommand.action!(
        mockContext,
        `cpu-profile --duration ${duration}`,
      );

      expect(result).toEqual(
        expect.objectContaining({
          type: 'message',
          messageType: 'error',
          content: expect.stringContaining(
            'Usage: /doctor cpu-profile [--duration <seconds>]',
          ),
        }),
      );
      expect(result?.type === 'message' ? result.content : '').toContain(
        'Duration must be between 1 and',
      );
      expect(cpuProfilerModule.startCpuProfile).not.toHaveBeenCalled();
    }
  });
});
