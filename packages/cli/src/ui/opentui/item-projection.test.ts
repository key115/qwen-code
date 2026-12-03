/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Text-projection parity tests for the special ink history items (audit 01
 * G-1/2/3/12/14/17): each builder must print what the ink component prints.
 *
 * 日本語
 * ink の特殊な履歴アイテム（監査 01 G-1/2/3/12/14/17）のテキスト投影が ink と同等であることのテスト。
 * 各ビルダー関数は、対応する ink コンポーネントが表示するのと同じ内容を出力しなければならない。
 */

// 【補足】このファイルの役割: item-projection.ts のテスト。item-projection.ts は ink 版 UI の履歴アイテム
// （/about, /stats, /context, /mcp, /doctor, /quit などの結果）を、OpenTUI のトランスクリプトに流す
// プレーンテキストやストリームイベントへ変換する。ink 版は専用の React コンポーネントで描画していたため、
// 「ink と同じ文言・数値が出ること」（表示の同等性 parity）を toContain で個別に確認するテストが中心。
// 後半は projectItemToStreamEvent / projectHistoryToStreamEvents（履歴アイテム → イベント変換、
// セッション再開時の履歴再生）と、live-session-model.ts の foldLiveEvent 等との往復（ラウンドトリップ）を検証する。
// 主な利用元: opentui-app-shell.tsx、resume-session.ts、session-switch.ts、start-opentui-ui.tsx。
// テスト中の R1-xx / R2-xx / ytahdn-x / #12235 などは過去のレビュー指摘・監査項目・Issue 番号。

import { describe, it, expect, vi } from 'vitest';
import {
  UiTelemetryService,
  EVENT_API_RESPONSE,
  type UiEvent,
} from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { ApiResponseEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  CompressionStatus,
  ToolDisplayNames,
  type Config,
  type SessionMetrics,
} from '@qwen-code/qwen-code-core';
import {
  extractPromptText,
  projectAbout,
  projectCompression,
  projectContextUsage,
  projectDoctor,
  projectExtensionsList,
  projectItemToStreamEvent,
  projectHistoryToStreamEvents,
  projectMcpStatus,
  projectModelStats,
  projectQuit,
  projectSkillStats,
  projectSpecialItemText,
  projectStats,
  projectSummary,
  projectToolStats,
  projectToolsList,
  type ItemProjectionContext,
} from './item-projection.js';
import { ToolCallStatus, isHistoryItemVisibleAfterRestore } from '../types.js';
import {
  foldLiveEvent,
  rewindBoundaryHistory,
  type LiveHistoryItem,
} from './live-session-model.js';
import {
  applyCollapsePolicyAndSummary,
  expandCollapsedHistory,
} from '../utils/resumeHistoryUtils.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import type {
  ContextCategoryBreakdown,
  HistoryItemWithoutId,
  HistoryItem,
} from '../types.js';

// R1-93 tests the cached-items upgrade from the DISCONNECTED base state;
// the real registry reports unknown servers as disconnected anyway, but the
// mock makes that independent of core's global state.
//
// 日本語
// R1-93 のテストは、DISCONNECTED（未接続）を基準状態としたキャッシュ済みアイテムによる格上げを検証する。
// 本物のレジストリも未知のサーバーは未接続と報告するが、このモックによりコアのグローバル状態に依存しなくなる。
// 【補足】vi.mock はモジュール全体を差し替える（Java の Mockito とは違い import 自体を置き換える）。
// importOriginal で本物を取得し、getMCPServerStatus だけを上書きして残りは本物を使う「部分モック」。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    getMCPServerStatus: () => actual.MCPServerStatus.DISCONNECTED,
  };
});

// 【補足】統計表示テスト用のセッション指標（SessionMetrics）の固定データ。
// モデル 1 つ（2 リクエスト、トークン内訳あり）、ツール 2 つ（read_file 成功 / write_file 失敗・拒否）、
// スキル 1 つ。`as unknown as SessionMetrics` は型チェックを強制的に通すキャスト（必要なフィールドだけ用意するため）。
function makeMetrics(): SessionMetrics {
  return {
    models: {
      'qwen3-max': {
        api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 4000 },
        tokens: {
          prompt: 1000,
          candidates: 500,
          total: 1600,
          cached: 100,
          thoughts: 100,
        },
        bySource: Object.create(null),
      },
    },
    tools: {
      totalCalls: 3,
      totalSuccess: 2,
      totalFail: 1,
      totalDurationMs: 3000,
      totalDecisions: { accept: 1, reject: 1, modify: 0, auto_accept: 0 },
      byName: {
        read_file: {
          count: 2,
          success: 2,
          fail: 0,
          durationMs: 2000,
          decisions: { accept: 1, reject: 0, modify: 0, auto_accept: 0 },
        },
        write_file: {
          count: 1,
          success: 0,
          fail: 1,
          durationMs: 1000,
          decisions: { accept: 0, reject: 1, modify: 0, auto_accept: 0 },
        },
      },
    },
    files: { totalLinesAdded: 10, totalLinesRemoved: 2 },
    skills: {
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        review: { count: 1, success: 1, fail: 0 },
      },
    },
  } as unknown as SessionMetrics;
}

// 【補足】/stats model（モデル統計。ink の ModelStatsDisplay 相当）のテキスト化を検証。
describe('projectModelStats', () => {
  it('reports no calls when the session is empty', () => {
    const metrics = makeMetrics();
    metrics.models = {};
    expect(projectModelStats(metrics)).toBe(
      'No API calls have been made in this session.',
    );
  });

  // 【補足】リクエスト数・エラー率・トークン数（3 桁区切り）・キャッシュ率（cached / prompt = 10%）が
  // ink と同じ書式で出ることを確認する。
  it('prints requests/errors/tokens for active models', () => {
    const text = projectModelStats(makeMetrics());
    expect(text).toContain('Model Stats For Nerds');
    expect(text).toContain('Requests 2');
    expect(text).toContain('Errors 0 (0.0%)');
    expect(text).toContain('Total 1,600');
    expect(text).toContain(' ↳ Prompt 1,000');
    expect(text).toContain(' ↳ Cached 100 (10.0%)');
    expect(text).toContain('qwen3-max');
  });
});

// 【補足】/stats tools（ツール統計。ink の ToolStatsDisplay 相当）のテキスト化を検証。
describe('projectToolStats', () => {
  it('reports no calls when nothing ran', () => {
    const metrics = makeMetrics();
    metrics.tools.byName = {};
    expect(projectToolStats(metrics)).toBe(
      'No tool calls have been made in this session.',
    );
  });

  // 【補足】ツールごとの行（呼び出し回数・成功率・平均時間）と、ユーザーの承認/拒否の集計
  // （Accepted 1 / Rejected 1 → 一致率 50%）が出ることを確認する。
  it('prints per-tool rows and the decision summary', () => {
    const text = projectToolStats(makeMetrics());
    expect(text).toContain('Tool Stats For Nerds');
    expect(text).toContain('read_file 2 100.0% 1.0s');
    expect(text).toContain('write_file 1 0.0% 1.0s');
    expect(text).toContain('Total Reviewed Suggestions: 2');
    expect(text).toContain(' » Accepted: 1');
    expect(text).toContain(' » Rejected: 1');
    expect(text).toContain(' Overall Agreement Rate: 50.0%');
  });
});

// 【補足】スキル統計の行（名前・回数・成功・失敗・成功率）を検証。
describe('projectSkillStats', () => {
  it('prints skill rows sorted by count', () => {
    const text = projectSkillStats(makeMetrics());
    expect(text).toContain('Skill Stats For Nerds');
    expect(text).toContain('review 1 1 0 100.0%');
  });
});

// 【補足】/summary（プロジェクト要約の生成）の進行段階ごとの表示を検証。
// 生成中 → 保存中 → 完了（保存先パス付き）の各文言が ink と同じであること。
describe('projectSummary', () => {
  it('shows stage-specific pending lines and the saved path', () => {
    expect(projectSummary({ isPending: true, stage: 'generating' })).toBe(
      'Generating project summary...',
    );
    expect(projectSummary({ isPending: true, stage: 'saving' })).toBe(
      'Saving project summary...',
    );
    expect(projectSummary({ isPending: false, stage: 'completed' })).toContain(
      'Project summary generated and saved successfully!',
    );
    expect(
      projectSummary({
        isPending: false,
        stage: 'completed',
        filePath: '/tmp/QWEN.md',
      }),
    ).toContain('Saved to: /tmp/QWEN.md');
  });
});

/**
 * Capacity uses the reported total when available and local category estimates
 * otherwise. Legacy residuals and cached-prefix annotations are not categories.
 *
 * 日本語
 * 容量計算は、報告された合計（プロバイダーの totalTokens）があればそれを使い、無ければカテゴリごとのローカル推定値を使う。
 * 旧形式の残差（unattributed）やキャッシュ済み接頭辞（cachedTokens）の注記はカテゴリではない（合計に含めない）。
 * 【補足】テストデータ自体が「本番の生成側と同じ整合性」を持つことを確認するヘルパー。
 * freeSpace = max(0, ウィンドウサイズ − 使用量 − 自動圧縮用バッファ) が成り立たないデータでテストすると、
 * 実際には起こり得ない入力で表示を検証してしまうため。
 */
function expectCoherentBreakdown(item: {
  totalTokens: number;
  contextWindowSize: number;
  breakdown: Partial<ContextCategoryBreakdown>;
}): void {
  const { breakdown } = item;
  const rows =
    (breakdown.systemPrompt ?? 0) +
    (breakdown.builtinTools ?? 0) +
    (breakdown.mcpTools ?? 0) +
    (breakdown.instructionFiles ?? 0) +
    (breakdown.memoryFiles ?? 0) +
    (breakdown.skills ?? 0) +
    (breakdown.startupContext ?? 0) +
    (breakdown.messages ?? 0);
  const hasProviderTotal = item.totalTokens > 0;
  // The producer clamps at 0, so an over-full window reports no free space.
  // 生成側は 0 で下限を切るので、ウィンドウが溢れていれば空き容量は 0 と報告される。
  expect(breakdown.freeSpace).toBe(
    Math.max(
      0,
      item.contextWindowSize -
        (hasProviderTotal ? item.totalTokens : rows) -
        (breakdown.autocompactBuffer ?? 0),
    ),
  );
}

// 【補足】/context（コンテキストウィンドウ使用量。ink の ContextUsage ビュー相当）のテキスト化を検証。
// LLM に送る内容（システムプロンプト、ツール定義、メモリファイル、会話履歴など）がそれぞれ何トークン使い、
// 空きがどれだけあるかを表示する。トークン管理を理解するうえで重要な画面。
describe('projectContextUsage', () => {
  // 【補足】ウィンドウサイズの単位表示の境界値。999,950 は小数 1 桁に丸めると 1.0m になり、
  // 999,949 は 999.9k のまま。丸め境界で「1000.0k」のような表示にならないことを確認する。
  it('shows a million-token context window in millions', () => {
    const withWindow = (contextWindowSize: number) => {
      const item = {
        modelName: 'coder-model',
        totalTokens: 5000,
        contextWindowSize,
        breakdown: {
          systemPrompt: 1000,
          builtinTools: 800,
          mcpTools: 0,
          memoryFiles: 200,
          skills: 0,
          messages: 3000,
          freeSpace: contextWindowSize - 5000 - 1000,
          autocompactBuffer: 1000,
        },
        isEstimated: false,
        showDetails: false,
      };
      expectCoherentBreakdown(item);
      return projectContextUsage(item);
    };

    expect(withWindow(2_000_000)).toContain('Context window: 2.0m tokens');
    expect(withWindow(1_000_000)).toContain('Context window: 1.0m tokens');
    expect(withWindow(999_950)).toContain('Context window: 1.0m tokens');
    expect(withWindow(999_949)).toContain('Context window: 999.9k tokens');
  });

  // 【補足】基本の使用量テーブル。0 トークンのカテゴリ（MCP tools）は行ごと省略され、
  // 旧形式のペイロードには無い任意の行（Cached prefix など）も出ないことを確認する。
  it('prints the usage table with categories', () => {
    const item = {
      modelName: 'qwen3-max',
      totalTokens: 5000,
      contextWindowSize: 100000,
      breakdown: {
        systemPrompt: 1000,
        builtinTools: 800,
        mcpTools: 0,
        memoryFiles: 200,
        skills: 0,
        messages: 3000,
        freeSpace: 94000,
        autocompactBuffer: 1000,
      },
      isEstimated: false,
      showDetails: false,
    };
    const text = projectContextUsage(item);
    expectCoherentBreakdown(item);
    expect(text).toContain('Context Usage');
    expect(text).toContain('Model: qwen3-max Context window: 100.0k tokens');
    expect(text).toContain('█ Used 5.0k tokens (5.0%)');
    expect(text).toContain('█ Messages 3.0k tokens (3.0%)');
    expect(text).toContain('Run /context detail for per-item breakdown.');
    // MCP tools row is skipped at zero.
    // MCP ツールの行は 0 のときは省略される。
    expect(text).not.toContain('MCP tools');
    // Optional startup and cached-prefix rows remain absent in legacy payloads.
    // 任意の起動時コンテキスト行とキャッシュ済み接頭辞行は、旧形式のペイロードでは出ないまま。
    expect(text).not.toContain('Cached prefix');
    expect(text).not.toContain('Startup context');
    expect(text).not.toContain('Unattributed');
  });

  // 【補足】プロンプトキャッシュに乗った接頭辞（cachedTokens）と起動時コンテキストは行として表示し、
  // 旧形式の残差（unattributed）は表示しないことを確認する。
  it('prints cached prefix and startup context while ignoring legacy residuals', () => {
    const item = {
      modelName: 'qwen3-max',
      totalTokens: 5000,
      contextWindowSize: 100000,
      breakdown: {
        systemPrompt: 1000,
        builtinTools: 800,
        mcpTools: 0,
        memoryFiles: 200,
        skills: 0,
        // Category estimates do not need to add up to totalTokens.
        // カテゴリごとの推定値は totalTokens と合計が一致しなくてよい。
        messages: 900,
        freeSpace: 94000,
        autocompactBuffer: 1000,
        startupContext: 1200,
        unattributed: 900,
        cachedTokens: 3000,
      },
      isEstimated: false,
      showDetails: false,
    };
    const text = projectContextUsage(item);
    expectCoherentBreakdown(item);
    expect(text).toContain('█ Cached prefix 3.0k tokens (3.0%)');
    expect(text).toContain('█ Startup context 1.2k tokens (1.2%)');
    expect(text).not.toContain('Unattributed');
  });

  it('renders the pre-first-turn estimate: startup context shown, no messages yet (#12235)', () => {
    // The producer's shape before any request: no provider total, a nonzero
    // startup prelude, and no conversation. `Startup context` is the one
    // optional row that is not total-gated.
    // 最初のリクエスト前の生成側のデータ形: プロバイダーの合計は無く、起動時の前置き（startup prelude）は 0 でなく、
    // 会話はまだ無い。`Startup context` は、合計の有無で表示が左右されない唯一の任意行である。
    const item = {
      modelName: 'qwen3-max',
      totalTokens: 0,
      contextWindowSize: 100000,
      breakdown: {
        systemPrompt: 1000,
        builtinTools: 800,
        mcpTools: 0,
        memoryFiles: 200,
        skills: 300,
        startupContext: 1200,
        messages: 0,
        freeSpace: 95500,
        autocompactBuffer: 1000,
      },
      isEstimated: true,
      showDetails: false,
    };
    const text = projectContextUsage(item);
    expectCoherentBreakdown(item);
    expect(text).toContain('No API response yet.');
    expect(text).toContain('█ Startup context 1.2k tokens (1.2%)');
    expect(text).not.toContain('Messages');
  });

  it('shows an estimated history as messages when the provider total is gone (#12235)', () => {
    // After `/model`, `/restore` or a resume the provider total is 0 while the
    // history is intact; that estimate drives the tier, so it must be visible.
    // `/model`、`/restore`、セッション再開の後は、履歴は残っているのにプロバイダーの合計が 0 になる。
    // その推定値が圧縮段階（tier）の判定に使われるので、表示されていなければならない。
    const item = {
      modelName: 'qwen3-max',
      totalTokens: 0,
      contextWindowSize: 100000,
      breakdown: {
        systemPrompt: 1000,
        builtinTools: 800,
        mcpTools: 0,
        memoryFiles: 200,
        skills: 0,
        messages: 40000,
        freeSpace: 57000,
        autocompactBuffer: 1000,
      },
      isEstimated: true,
      showDetails: false,
    };
    const text = projectContextUsage(item);
    expectCoherentBreakdown(item);
    expect(text).toContain('█ Messages 40.0k tokens (40.0%)');
    expect(text).toContain('Estimated usage, including the conversation');
    expect(text).not.toContain('No API response yet.');
    expect(text).not.toContain('pre-conversation');
  });

  it('heads the categories with "Usage by category" only when a provider total exists (#12606)', () => {
    // Parity of views/ContextUsage and the text panel: without a provider
    // total the estimate caption heads the rows, with or without a history.
    // views/ContextUsage とテキストパネルの同等性: プロバイダーの合計が無いときは、履歴の有無にかかわらず
    // 推定値であることの説明文が行の見出しになる。
    const breakdown = {
      systemPrompt: 1000,
      builtinTools: 800,
      mcpTools: 0,
      memoryFiles: 200,
      skills: 0,
      freeSpace: 57000,
      autocompactBuffer: 1000,
    };
    const project = (totalTokens: number, messages: number) =>
      projectContextUsage({
        modelName: 'qwen3-max',
        totalTokens,
        contextWindowSize: 100000,
        breakdown: { ...breakdown, messages },
        isEstimated: totalTokens <= 0,
        showDetails: false,
      });

    expect(project(0, 0)).not.toContain('Usage by category');
    expect(project(0, 40000)).not.toContain('Usage by category');
    expect(project(42000, 40000)).toContain('Usage by category');
  });

  // 【補足】breakdown が空でも例外にならず「まだ API 応答が無い」旨を表示すること。
  it('shows the no-API-response notice before the first turn', () => {
    const text = projectContextUsage({
      modelName: 'qwen3-max',
      totalTokens: 0,
      contextWindowSize: 100000,
      breakdown: {},
    });
    expect(text).toContain('No API response yet.');
  });

  // 【補足】会話履歴の自動圧縮（compaction）の閾値一覧。現在の段階（warn）に ▶ 印が付くことを確認する。
  // warn → auto（自動圧縮）→ hard（強制）の順にトークン数が増える段階構造。
  it('renders the compaction-threshold ladder (ytahdn-3)', () => {
    const text = projectContextUsage({
      modelName: 'm',
      totalTokens: 5000,
      contextWindowSize: 100000,
      breakdown: {
        thresholds: {
          effectiveWindow: 92000,
          warn: 60000,
          auto: 80000,
          hard: 90000,
        },
        currentTier: 'warn',
      },
      isEstimated: false,
      showDetails: false,
    });
    expect(text).toContain('Compaction thresholds');
    expect(text).toContain('Effective window 92.0k tokens');
    expect(text).toContain('▶ Warn threshold 60.0k tokens');
    expect(text).toContain('  Auto threshold 80.0k tokens');
    expect(text).toContain('Current tier warn');
  });

  // 【補足】旧形式のスナップショットではメモリ系が「Memory files」1 カテゴリにまとまっている。
  // 新形式の Instruction files / Auto memory に勝手に分割せず、そのまま表示することを確認する。
  // 詳細表示（showDetails）のときだけファイル名（QWEN.md）が出る。
  it.each([false, true])(
    'preserves the combined memory category in legacy OpenTUI snapshots (details: %s)',
    (showDetails) => {
      const item = {
        modelName: 'legacy-model',
        totalTokens: 200,
        contextWindowSize: 1000,
        breakdown: {
          memoryFiles: 200,
          freeSpace: 800,
          autocompactBuffer: 0,
        },
        memoryFiles: [{ path: 'QWEN.md', tokens: 200 }],
        showDetails,
      };
      expectCoherentBreakdown(item);
      const text = projectContextUsage(item);
      expect(text).toContain('█ Memory files 200 tokens (20.0%)');
      expect(text).not.toContain('Instruction files');
      expect(text).not.toContain('Auto memory');
      expect(text.includes('QWEN.md')).toBe(showDetails);
    },
  );

  // 【補足】/context detail 相当。カテゴリ内の個別項目（ツール名・ファイル名・スキル名）を
  // トークン数の多い順に並べ、読み込み済みスキルは本文のコスト（+400 body）も表示することを確認する。
  it('renders per-item detail sections when showDetails is on (ytahdn-3)', () => {
    const item = {
      modelName: 'm',
      totalTokens: 30,
      contextWindowSize: 100,
      breakdown: {
        instructionFiles: 20,
        memoryFiles: 10,
        freeSpace: 70,
        autocompactBuffer: 0,
      },
      showDetails: true,
      instructionFiles: [{ path: 'QWEN.md', tokens: 20 }],
      memoryFiles: [{ path: 'auto memory', tokens: 10 }],
    };
    expectCoherentBreakdown(item);
    const split = projectContextUsage(item);
    expect(split).toContain('█ Instruction files 20 tokens (20.0%)');
    expect(split).toContain('█ Auto memory 10 tokens (10.0%)');
    const summary = projectContextUsage({ ...item, showDetails: false });
    expect(summary).toContain('█ Instruction files 20 tokens (20.0%)');
    expect(summary).toContain('█ Auto memory 10 tokens (10.0%)');
    expect(split).toContain('QWEN.md');
    expect(split).not.toContain('Memory files');
    const text = projectContextUsage({
      modelName: 'm',
      totalTokens: 5000,
      contextWindowSize: 100000,
      breakdown: {
        thresholds: {
          effectiveWindow: 92000,
          warn: 60000,
          auto: 80000,
          hard: 90000,
        },
        currentTier: 'safe',
      },
      isEstimated: false,
      showDetails: true,
      builtinTools: [
        { name: 'read-file', tokens: 300 },
        { name: 'shell', tokens: 500 },
      ],
      mcpTools: [{ name: 'search', tokens: 100 }],
      memoryFiles: [{ path: 'GEMINI.md', tokens: 200 }],
      skills: [
        { name: 'feat-dev', tokens: 10, loaded: false },
        {
          name: 'e2e-testing',
          tokens: 20,
          loaded: true,
          bodyTokens: 400,
        },
      ],
    });
    // Sections appear, sorted by token count descending.
    // セクションが表示され、トークン数の降順に並ぶ。
    const shellIdx = text.indexOf('shell');
    const readIdx = text.indexOf('read-file');
    expect(shellIdx).toBeGreaterThan(-1);
    expect(readIdx).toBeGreaterThan(shellIdx);
    expect(text).toContain('MCP tools');
    expect(text).toContain('Memory files');
    expect(text).toContain('GEMINI.md');
    // Loaded skill (with body cost) precedes the unloaded one.
    // 読み込み済みのスキル（本文のコスト付き）が未読み込みのものより先に来る。
    const loadedIdx = text.indexOf('* e2e-testing');
    const unloadedIdx = text.indexOf('feat-dev');
    expect(loadedIdx).toBeGreaterThan(-1);
    expect(unloadedIdx).toBeGreaterThan(loadedIdx);
    expect(text).toContain('+400 body');
    expect(text).not.toContain('Run /context detail');
  });

  it('orders skill rows by size whether `loaded` is false or absent (#12235)', () => {
    // `loaded?: boolean` is optional on the wire type, so a payload from an
    // older daemon omits it. Absent and `false` are the same state — not
    // loaded — so the pair must order by token cost, not by payload order.
    // `loaded?: boolean` は通信上の型で任意なので、古いデーモンからのペイロードでは省略される。
    // 省略と `false` は同じ状態（未読み込み）なので、この 2 つはペイロード上の順序ではなくトークンコストで並ばなければならない。
    const small = { name: 'small-skill', tokens: 10, loaded: false };
    const big = { name: 'big-skill', tokens: 50 };
    for (const skills of [
      [small, big],
      [big, small],
    ]) {
      const text = projectContextUsage({
        modelName: 'm',
        totalTokens: 5000,
        contextWindowSize: 100000,
        breakdown: {},
        isEstimated: false,
        showDetails: true,
        skills,
      });
      expect(text).toContain('big-skill');
      expect(text.indexOf('big-skill')).toBeLessThan(
        text.indexOf('small-skill'),
      );
    }
  });
});

// 【補足】/doctor（環境診断）の結果表示。カテゴリごとにまとめ、記号（✓ / ⚠）と補足（->）、
// 最後に合計行を出すことを確認する。
describe('projectDoctor', () => {
  it('groups checks by category and prints the summary', () => {
    const text = projectDoctor(
      [
        {
          category: 'Auth',
          name: 'credentials',
          status: 'pass',
          message: 'ok',
        },
        {
          category: 'Auth',
          name: 'expiry',
          status: 'warn',
          message: 'soon',
          detail: 'renew it',
        },
      ],
      { pass: 1, warn: 1, fail: 0 },
    );
    expect(text).toContain('Doctor Report');
    expect(text).toContain('Auth');
    expect(text).toContain('✓ credentials: ok');
    expect(text).toContain('⚠ expiry: soon');
    expect(text).toContain('-> renew it');
    expect(text).toContain('-- 1 passed, 1 warnings, 0 failures');
  });
});

// 【補足】/mcp（MCP サーバーの状態一覧）のテキスト化を検証。
// MCP（Model Context Protocol）は外部ツールを LLM に提供するための仕組みで、サーバーごとに接続状態と
// 提供ツールを表示する。
describe('projectMcpStatus', () => {
  it('reports no servers when none are configured', () => {
    expect(projectMcpStatus({ servers: {}, tools: [], prompts: [] })).toBe(
      'No MCP servers configured.',
    );
  });

  // 【補足】getMCPServerStatus はモックで常に DISCONNECTED を返すが、キャッシュ済みツールがあるサーバーは
  // Ready として表示される（ink の hasCachedItems と同じ挙動）。
  it('lists servers with cached tools as connected', () => {
    const text = projectMcpStatus({
      servers: { docs: {} },
      tools: [{ serverName: 'docs', name: 'search' }],
      prompts: [],
      authStatus: {},
      blockedServers: [],
      discoveryInProgress: false,
      connectingServers: [],
      showDescriptions: false,
    });
    expect(text).toContain('Configured MCP servers:');
    expect(text).toContain('● docs - Ready (1 tool)');
    expect(text).toContain('Tools:');
    expect(text).toContain('- search');
  });

  // 【補足】/mcp schema 相当で、ツールの引数 JSON Schema とヒントを表示するかのフラグを検証。
  // フラグを切ると両方とも出ないことも確認する。
  it('prints parameter schemas and tips when requested (ytahdn-4)', () => {
    const text = projectMcpStatus({
      servers: { docs: {} },
      tools: [
        {
          serverName: 'docs',
          name: 'search',
          schema: {
            parametersJsonSchema: {
              type: 'object',
              properties: { query: { type: 'string' } },
            },
          },
        },
      ],
      prompts: [],
      authStatus: {},
      blockedServers: [],
      discoveryInProgress: false,
      connectingServers: [],
      showDescriptions: false,
      showSchema: true,
      showTips: true,
    });
    expect(text).toContain('Parameters:');
    expect(text).toContain('"query"');
    expect(text).toContain('★ Tips:');
    expect(text).toContain(
      'Use /mcp desc to show server and tool descriptions',
    );

    const plain = projectMcpStatus({
      servers: { docs: {} },
      tools: [{ serverName: 'docs', name: 'search' }],
      prompts: [],
      authStatus: {},
      blockedServers: [],
      discoveryInProgress: false,
      connectingServers: [],
      showDescriptions: false,
      showSchema: false,
      showTips: false,
    });
    expect(plain).not.toContain('Parameters:');
    expect(plain).not.toContain('★ Tips:');
  });
});

// 【補足】/quit 時の終了サマリー。セッション ID・経過時間に加え、`qwen --resume <id>` で
// 再開できる旨のヒントが出ることを確認する。統計が無い場合は経過時間だけの簡易表示になる。
describe('projectQuit', () => {
  it('prints the session summary with the resume hint', () => {
    const stats = {
      sessionId: 'abc-123',
      sessionStartTime: new Date(),
      metrics: makeMetrics(),
      lastPromptTokenCount: 0,
      promptCount: 2,
    } as unknown as SessionStatsState;
    const config = {
      getChatRecordingService: () => ({}),
    } as never;
    const text = projectQuit('5m 0s', stats, config);
    expect(text).toContain('Agent powering down. Goodbye!');
    expect(text).toContain('Session ID: abc-123');
    expect(text).toContain('Wall Time: 5m 0s');
    expect(text).toContain('qwen --resume abc-123');
  });

  it('falls back to the bare duration without stats', () => {
    expect(projectQuit('1m', undefined, null)).toContain(
      'Session duration: 1m',
    );
  });
});

// 【補足】確認プロンプトの文言が React 要素で渡された場合でも、children を再帰的にたどって
// プレーンテキストを取り出せることを検証（OpenTUI は ink の React 要素をそのまま描けないため）。
describe('extractPromptText', () => {
  it('passes strings through and walks React element children', () => {
    expect(extractPromptText('plain')).toBe('plain');
    // React.createElement(Text, null, '...') shape.
    // React.createElement(Text, null, '...') が作るオブジェクトの形。
    const element = {
      $$typeof: Symbol.for('react.element'),
      props: { children: 'Overwrite QWEN.md?' },
    };
    expect(extractPromptText(element)).toBe('Overwrite QWEN.md?');
    const nested = {
      props: { children: ['A ', { props: { children: 'B' } }] },
    };
    expect(extractPromptText(nested)).toBe('A B');
    expect(extractPromptText(42)).toBe('42');
  });
});

// 【補足】/tools（利用可能なツール一覧）の表示。説明表示オン時は各ツール名の下に説明を
// 前後の空白を除去してインデント付きで表示する。
describe('projectToolsList (R1-90: tool descriptions)', () => {
  it('renders each tool description under its name when showDescriptions', () => {
    const text = projectToolsList(
      [
        {
          name: 'read_file',
          displayName: 'ReadFile',
          description: 'Reads a file. ',
        },
        { name: 'run_shell', description: '  Runs a shell command.' },
      ],
      true,
    );
    expect(text).toContain('- ReadFile (read_file)');
    expect(text).toContain('   Reads a file.');
    expect(text).toContain('- run_shell (run_shell)');
    expect(text).toContain('   Runs a shell command.');
  });

  it('omits descriptions when showDescriptions is off', () => {
    const text = projectToolsList(
      [{ name: 'read_file', description: 'Reads a file.' }],
      false,
    );
    expect(text).toContain('- read_file');
    expect(text).not.toContain('Reads a file.');
  });
});

// 【補足】モデル統計に表示する推定コスト（料金）の検証。料金表は settings の modelPricing で設定する。
// 例: 入力 1000 トークン × $1/100万 + 出力 500 × $2/100万 = $0.0020。
describe('model pricing (R1-91/R1-92)', () => {
  const pricingMetrics = (): SessionMetrics =>
    ({
      models: {
        'qwen3-max-001': {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 1000,
            candidates: 500,
            total: 1500,
            cached: 0,
            thoughts: 0,
          },
          bySource: Object.create(null),
        },
      },
    }) as unknown as SessionMetrics;

  it('looks pricing up under the raw model name, not the normalized label', () => {
    // The display label renders as "qwen3-max" (normalizeModelName strips
    // -001) but the pricing table is keyed by the raw name, exactly like
    // ink's getModelName(key) — a label-based lookup would miss.
    // 表示ラベルは "qwen3-max" になる（normalizeModelName が -001 を取り除く）が、料金表は生のモデル名を
    // キーにしている。ink の getModelName(key) とまったく同じ。ラベルで引くと見つからない。
    const text = projectModelStats(pricingMetrics(), {
      'qwen3-max-001': {
        inputPerMillionTokens: 1,
        outputPerMillionTokens: 2,
      },
    });
    expect(text).toContain('Cost');
    expect(text).toContain('Estimated $0.0020');
  });

  it('resolves pricing from settings.merged.modelPricing (R1-92)', () => {
    const settings = {
      merged: {
        modelPricing: {
          'qwen3-max-001': {
            inputPerMillionTokens: 1,
            outputPerMillionTokens: 2,
          },
        },
      },
    } as unknown as LoadedSettings;
    const stats = {
      sessionId: 's',
      sessionStartTime: new Date(),
      metrics: pricingMetrics(),
      lastPromptTokenCount: 0,
      promptCount: 1,
    } as unknown as SessionStatsState;
    const text = projectSpecialItemText(
      { type: 'model_stats' },
      {
        stats,
        settings,
        // Decoy: the old code probed this nonexistent config method; the
        // pricing entry only exists in settings, so a Cost row proves the
        // settings channel is the one being read.
        // 囮（decoy）: 古いコードはこの存在しない config メソッドを探っていた。料金エントリは settings にしか
        // 無いので、Cost 行が出れば settings 経由で読まれていることの証明になる。
        config: {
          getModelPricing: () => ({ decoy: {} }),
        } as unknown as Config,
      },
    );
    expect(text).toContain('Cost');
    expect(text).toContain('Estimated $0.0020');
  });
});

// 【補足】キャッシュ済みのツールだけでなくプロンプトを持つサーバーも Ready に格上げされることの検証。
describe('projectMcpStatus cached-items upgrade (R1-93)', () => {
  it('upgrades DISCONNECTED servers with cached prompts, not just tools', () => {
    const text = projectMcpStatus({
      servers: { ghost: {}, 'tools-only': {}, 'prompts-only': {} },
      tools: [{ serverName: 'tools-only', name: 't1' }],
      prompts: [{ serverName: 'prompts-only', name: 'p1' }],
    });
    // cached tools OR cached prompts upgrade the row to Ready (ink
    // hasCachedItems); a server with neither stays Disconnected.
    // キャッシュ済みツール「または」キャッシュ済みプロンプトがあれば行は Ready に格上げされる（ink の hasCachedItems）。
    // どちらも無いサーバーは Disconnected のまま。
    expect(text).toMatch(/tools-only[^\n]*Ready/);
    expect(text).toMatch(/prompts-only[^\n]*Ready/);
    expect(text).toMatch(/ghost[^\n]*Disconnected/);
  });
});

// 【補足】未接続サーバーの行の綴りが ink と完全一致すること（名前の後に「...」等を付けない）。
describe('projectMcpStatus line spellings (R1-86)', () => {
  it('prints the disconnected line exactly like ink — no dots after the name', () => {
    const text = projectMcpStatus({ servers: { off: {} } });
    expect(text).toContain('● off - Disconnected');
  });
});

// 【補足】/about の認証方式の表示名。内部の認証タイプ ID を利用者向けの名前に変換することを確認する。
describe('projectAbout authentication', () => {
  it.each([
    ['qwen-subscription', 'Qwen Subscription'],
    ['qwen-oauth', 'Qwen OAuth'],
    ['openai', 'API Key - openai'],
  ])('displays %s as %s', (selectedAuthType, label) => {
    const text = projectAbout({ selectedAuthType });
    expect(text.split('\n')).toContain(`Auth: ${label}`);
  });
});

// 【補足】セキュリティ: /about に表示するプロキシ URL から認証情報（ユーザー名・パスワード）を伏せ字にする。
// トランスクリプトは共有されうるため、資格情報が漏れないことが重要。
describe('projectAbout proxy redaction (R1-6)', () => {
  it('masks credentials in parseable proxy URLs', () => {
    const text = projectAbout({
      proxy: 'http://user:pass@example.com:3128',
    });
    expect(text).toContain('Proxy: http://***:***@example.com:3128/');
    expect(text).not.toContain('user');
    expect(text).not.toContain('pass');
  });

  it('falls back to regex redaction when URL parsing fails', () => {
    // Realistic proxy-env typos (a space in the host) must not leak the
    // raw credentials into the shareable transcript.
    // 現実にありがちなプロキシ環境変数の誤記（ホスト名に空白など）でも、生の資格情報を共有可能な
    // トランスクリプトに漏らしてはならない。
    // 【補足】URL として解析できない場合は正規表現で `://...@` の部分を伏せる。
    const text = projectAbout({ proxy: 'http://user:pass@inv alid' });
    expect(text).toContain('Proxy: http://***@inv alid');
    expect(text).not.toContain('user');
  });
});

// 【補足】/about にエージェントループの種別（Agent Loop 行）が Fast Model 行の直後に出ることの検証。
describe('projectAbout agent loop (slice 3 parity with AboutBox)', () => {
  it('shows the Agent Loop line right after Fast Model', () => {
    const text = projectAbout({
      modelVersion: 'qwen3',
      agentLoop: 'opentui: legacy',
    });
    const lines = text.split('\n');
    expect(lines).toContain('Agent Loop: opentui: legacy');
    expect(lines.indexOf('Agent Loop: opentui: legacy')).toBe(
      lines.indexOf('Fast Model: qwen3') + 1,
    );
  });

  // 【補足】値が無ければ行ごと省略する（"Agent Loop: " のような空行を出さない）。
  it('omits the Agent Loop line when the value is empty', () => {
    const text = projectAbout({ modelVersion: 'qwen3' });
    expect(text).not.toContain('Agent Loop');
  });
});

// 【補足】/extensions list で、拡張機能ごとに解決済みの設定（環境変数名と値）を一覧表示することの検証。
// config.getExtensions() をスタブ化した偽の Config を渡している。
describe('projectExtensionsList resolved settings (R1-8)', () => {
  it('lists resolved setting names and values from the array', () => {
    const config = {
      getExtensions: () => [
        {
          name: 'ext-a',
          version: '1.0.0',
          isActive: true,
          resolvedSettings: [
            {
              name: 'API_KEY',
              envVar: 'API_KEY',
              value: 'v1',
              sensitive: false,
            },
          ],
        },
      ],
    } as unknown as Config;
    const text = projectExtensionsList(config, new Map());
    expect(text).toContain(' settings:');
    expect(text).toContain(' - API_KEY: v1');
  });
});

// 【補足】会話履歴の圧縮（/compress や自動圧縮）結果メッセージ。ink の CompressionMessage と同じ文言を、
// 状態（圧縮中・成功・推定値付き成功・各種失敗・何もしない）ごとに確認する。
// 推定値のトークン数には '~' が付く。圧縮で逆に増えた（INFLATED）場合は、履歴が大きいときだけ
// 圧縮プロンプト自体が原因である旨の説明に変わる。
describe('projectCompression (CompressionMessage parity, R1-7/76)', () => {
  it('covers pending/compressed/estimated/failed/error/noop states', () => {
    expect(projectCompression({ isPending: true })).toBe(
      'Compressing chat history',
    );
    expect(
      projectCompression({
        compressionStatus: CompressionStatus.COMPRESSED,
        originalTokenCount: 100,
        newTokenCount: 40,
      }),
    ).toBe('Chat history compressed from 100 to 40 tokens.');
    expect(
      projectCompression({
        compressionStatus: CompressionStatus.COMPRESSED,
        originalTokenCount: 100,
        newTokenCount: 40,
        originalTokenCountIsEstimated: true,
        newTokenCountIsEstimated: true,
      }),
    ).toBe('Chat history compressed from ~100 to ~40 tokens.');
    expect(
      projectCompression({
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        originalTokenCount: 1000,
      }),
    ).toBe('Compression was not beneficial for this history size.');
    expect(
      projectCompression({
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        originalTokenCount: 60000,
      }),
    ).toContain('compression prompt');
    expect(
      projectCompression({
        compressionStatus:
          CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
      }),
    ).toBe('Could not compress chat history due to a token counting error.');
    expect(
      projectCompression({
        compressionStatus: CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
      }),
    ).toBe(
      'Could not compress chat history because it is too large for the context window.',
    );
    expect(
      projectCompression({ compressionStatus: CompressionStatus.NOOP }),
    ).toBe('Nothing to compress.');
  });
});

// 【補足】/stats（セッション統計全体）の表示と、キャッシュ節約ブロック内の Tip の位置を検証。
describe('projectStats and the savings-tip placement (R1-86)', () => {
  const stats = {
    sessionId: 's1',
    sessionStartTime: new Date(),
    metrics: makeMetrics(),
    lastPromptTokenCount: 0,
    promptCount: 1,
  } as unknown as SessionStatsState;

  it('titles the /stats projection and renders the shared sections', () => {
    const text = projectStats('9m', stats);
    expect(text.startsWith('Session Stats')).toBe(true);
    expect(text).toContain('Interaction Summary');
    expect(text).toContain('Performance');
    expect(text).toContain('Model Usage');
  });

  it('shows the /stats-model tip only inside the savings block', () => {
    // cached=100/prompt=1000 in makeMetrics → 10% cache efficiency.
    // makeMetrics の cached=100 / prompt=1000 → キャッシュ効率 10%。
    // 【補足】キャッシュが 0 のときは節約ブロック自体が出ないので Tip も出ない、という対で検証している。
    expect(projectStats('9m', stats)).toContain(
      '» Tip: For a full token breakdown, run `/stats model`.',
    );
    const metrics = makeMetrics();
    for (const model of Object.values(metrics.models)) {
      model.tokens.cached = 0;
    }
    const zeroCache = { ...stats, metrics } as unknown as SessionStatsState;
    const text = projectStats('9m', zeroCache);
    expect(text).toContain('Model Usage');
    expect(text).not.toContain('Tip:');
  });
});

// 【補足】振り分け関数 projectSpecialItemText が compression / stats 種別のアイテムを
// 正しい整形関数へ回すことの検証（振り分け漏れがあると何も表示されなくなる）。
describe('dispatcher coverage for compression/stats items (R1-7)', () => {
  it('projects compression and stats history items', () => {
    expect(
      projectSpecialItemText(
        {
          type: 'compression',
          compression: {
            isPending: false,
            originalTokenCount: 100,
            newTokenCount: 40,
            compressionStatus: CompressionStatus.COMPRESSED,
          },
        },
        {},
      ),
    ).toBe('Chat history compressed from 100 to 40 tokens.');
    const statsText = projectSpecialItemText(
      { type: 'stats', duration: '9m' },
      {},
    );
    expect(statsText).toContain('Session Stats');
    expect(statsText).toContain('Session duration: 9m');
  });
});

// 【補足】projectItemToStreamEvent: スラッシュコマンド等が履歴に追加した 1 件のアイテム（HistoryItem）を、
// 追加された時点で（project-on-write）OpenTUI のストリームイベント 1 件に変換する。
// 戻り値の type が live-session-model.ts で表示行の種類（kind）になる。null は「ここでは行を作らない」。
describe('projectItemToStreamEvent (U-28 project-on-write)', () => {
  const ctx: ItemProjectionContext = {};

  // 【補足】入力したコマンド自体（'/stats'）のエコーは、モデルに送られていない（sentToModel: false）
  // ユーザー行として表示する。promptId があればそのまま引き継ぐ。
  it('projects the invocation echo as an unsent user row', () => {
    expect(
      projectItemToStreamEvent(
        { type: 'user', text: '/stats', sentToModel: false },
        ctx,
      ),
    ).toEqual({ type: 'user', text: '/stats', sentToModel: false });
    expect(
      projectItemToStreamEvent(
        { type: 'user', text: 'x', sentToModel: false, promptId: 'p1' },
        ctx,
      ),
    ).toEqual({ type: 'user', text: 'x', sentToModel: false, promptId: 'p1' });
  });

  // 【補足】info アイテムにリンクがある場合、ink の InfoMessage と同様に「リンク文言: URL」を本文末尾に付ける。
  it("keeps the info row's link footer (InfoMessage parity)", () => {
    expect(
      projectItemToStreamEvent({ type: 'info', text: 'Report filed.' }, ctx),
    ).toEqual({ type: 'info', text: 'Report filed.' });
    expect(
      projectItemToStreamEvent(
        {
          type: 'info',
          text: 'Report filed.',
          linkUrl: 'https://example.com/1',
          linkText: 'issue',
        },
        ctx,
      ),
    ).toEqual({
      type: 'info',
      text: 'Report filed.\nissue: https://example.com/1',
    });
  });

  it('maps warning/success/error onto their live kinds', () => {
    expect(
      projectItemToStreamEvent({ type: 'warning', text: 'w' }, ctx),
    ).toEqual({ type: 'warning', text: 'w' });
    // Documented divergence: ink's green SuccessMessage renders as the info
    // row — the live model has no success kind (arenaCommand is the producer).
    // 意図的な差異（文書化済み）: ink の緑色の SuccessMessage は info 行として表示する。
    // ライブモデルには success 種別が無いため（生成元は arenaCommand）。
    expect(
      projectItemToStreamEvent({ type: 'success', text: 's' }, ctx),
    ).toEqual({ type: 'info', text: 's' });
    expect(
      projectItemToStreamEvent({ type: 'error', text: 'e', hint: 'h' }, ctx),
    ).toEqual({ type: 'error', text: 'e', hint: 'h' });
  });

  // 【補足】ゴール機能（条件を満たすまでエージェントを繰り返す）の 2 種類のアイテムを、
  // 新形式（goal）と旧形式（goal-legacy）のカード表示用イベントに対応付ける。
  it('maps the goal pair onto the live-model card kinds', () => {
    const snapshot = { id: 'g1' } as never;
    expect(
      projectItemToStreamEvent(
        { type: 'goal_state', snapshot, cause: 'create' },
        ctx,
      ),
    ).toEqual({ type: 'goal', snapshot, cause: 'create' });
    expect(
      projectItemToStreamEvent(
        {
          type: 'goal_status',
          kind: 'set',
          condition: 'tests pass',
          iterations: 2,
          durationMs: 100,
          lastReason: 'still failing',
        },
        ctx,
      ),
    ).toEqual({
      type: 'goal-legacy',
      kind: 'set',
      condition: 'tests pass',
      iterations: 2,
      durationMs: 100,
      lastReason: 'still failing',
    });
  });

  // 【補足】フック（hook: ユーザー定義の外部スクリプト）関連。Stop フックのメッセージ・ループ表示と、
  // UserPromptSubmit フックがプロンプトを拒否したときの警告。
  // セキュリティ: 拒否されたプロンプトに API キーらしき文字列（sk-...）があれば表示から伏せることも確認する。
  it('maps the stop-hook pair and redacts the blocked prompt', () => {
    expect(
      projectItemToStreamEvent(
        { type: 'stop_hook_system_message', message: 'Stop says: no' },
        ctx,
      ),
    ).toEqual({ type: 'stop-hook-message', message: 'Stop says: no' });
    expect(
      projectItemToStreamEvent(
        {
          type: 'stop_hook_loop',
          iterationCount: 1,
          stopHookCount: 2,
          reasons: ['a', 'b'],
        },
        ctx,
      ),
    ).toEqual({
      type: 'info',
      text: 'Ran 2 stop hooks\n  ⎿  Stop hook error: b',
    });
    const blocked = projectItemToStreamEvent(
      {
        type: 'user_prompt_submit_blocked',
        reason: 'denied',
        originalPrompt: 'sk-abcdefghijklmnopqrstuvw run',
      },
      ctx,
    );
    expect(blocked?.type).toBe('warning');
    const blockedText = (blocked as { text: string }).text;
    expect(blockedText).toContain(
      '✕ UserPromptSubmit operation blocked by hook:\ndenied',
    );
    expect(blockedText).not.toContain('sk-abcdefghijklmnopqrstuvw');
  });

  // 【補足】/about・圧縮・/stats などの特殊アイテムは、projectSpecialItemText で整形したテキストの info 行になる。
  // historyIsSynthetic: false は「実際のコマンド結果であり、合成された行ではない」ことを示す。
  it('routes the special kinds through projectSpecialItemText as info rows', () => {
    expect(
      projectItemToStreamEvent({ type: 'about', systemInfo: {} as never }, ctx),
    ).toEqual({
      type: 'info',
      text: expect.stringContaining('Status'),
      historyIsSynthetic: false,
    });
    expect(
      projectItemToStreamEvent(
        {
          type: 'compression',
          compression: {
            isPending: true,
            originalTokenCount: null,
            newTokenCount: null,
            compressionStatus: null,
          },
        },
        ctx,
      ),
    ).toEqual({
      type: 'info',
      text: 'Compressing chat history',
      historyIsSynthetic: false,
    });
    expect(
      projectItemToStreamEvent({ type: 'stats', duration: '9m' }, ctx)?.type,
    ).toBe('info');
  });

  // 【補足】モデル応答（gemini*）やツール実行（tool_group）などは、ストリーム経由で既に表示されているため
  // ここで再度行を作ると二重表示になる。また表示形の無い種別もある。それらは null を返すことを確認する。
  it('no-ops stream-duplicated kinds and kinds with no row shape here', () => {
    const noOps = [
      { type: 'tool_group', tools: [] },
      { type: 'retry_countdown', attempt: 1 },
      { type: 'vision_notice', text: 'n' },
      { type: 'gemini', text: 'g' },
      { type: 'gemini_content', text: 'g' },
      { type: 'gemini_thought', text: 'g' },
      { type: 'gemini_thought_content', text: 'g' },
      { type: 'help', timestamp: new Date() },
      { type: 'tool_use_summary', text: 't' },
      { type: 'diff_stats', text: 'd' },
    ] as unknown as HistoryItemWithoutId[];
    for (const item of noOps) {
      expect(projectItemToStreamEvent(item, ctx)).toBeNull();
    }
  });

  // 【補足】通知（notification。例: Mod からの提案）は ink と同じく info 行として表示する。
  it('draws a notice as an info row, as ink does', () => {
    expect(
      projectItemToStreamEvent(
        {
          type: 'notification',
          text: 'Mod followup-mod: List the TODOs',
        },
        ctx,
      ),
    ).toEqual({ type: 'info', text: 'Mod followup-mod: List the TODOs' });
  });

  // 【補足】シェルモード（! で始まる入力）のコマンド行は、テキストに潰さず専用の種別のまま渡す。
  it('carries the user_shell command row structurally (U-33)', () => {
    expect(
      projectItemToStreamEvent({ type: 'user_shell', text: 'ls -la' }, ctx),
    ).toEqual({ type: 'user-shell', text: 'ls -la' });
  });

  // 【補足】専用の表示コンポーネントを持つ 4 種別（離席中の要約 away_recap、アドバイザー、
  // Arena（複数エージェント比較）のエージェント完了／セッション完了）は、構造を保ったまま渡す。
  // 本文の前後空白（' Recap body '）も加工しない。
  it('carries the four dedicated-component kinds structurally (U-34)', () => {
    expect(
      projectItemToStreamEvent(
        { type: 'away_recap', text: ' Recap body ' },
        ctx,
      ),
    ).toEqual({ type: 'away-recap', text: ' Recap body ' });
    expect(
      projectItemToStreamEvent(
        { type: 'advisor', text: 'Looks good', model: 'qwen3-max' },
        ctx,
      ),
    ).toEqual({ type: 'advisor', text: 'Looks good', model: 'qwen3-max' });
    const agent = {
      label: 'left',
      status: 'completed',
      durationMs: 1200,
      totalTokens: 10,
      inputTokens: 4,
      outputTokens: 6,
      toolCalls: 2,
      successfulToolCalls: 2,
      failedToolCalls: 0,
      rounds: 1,
    };
    expect(
      projectItemToStreamEvent(
        { type: 'arena_agent_complete', agent } as never,
        ctx,
      ),
    ).toEqual({ type: 'arena-agent', agent });
    expect(
      projectItemToStreamEvent(
        {
          type: 'arena_session_complete',
          sessionStatus: 'completed',
          task: 'do it',
          totalDurationMs: 2000,
          agents: [agent],
        } as never,
        ctx,
      ),
    ).toEqual({
      type: 'arena-session',
      sessionStatus: 'completed',
      task: 'do it',
      totalDurationMs: 2000,
      agents: [agent],
    });
  });
});

// 【補足】セッション再開（resume）時の履歴再生の検証。
// projectHistoryToStreamEvents で保存済み履歴をイベント列へ変換し、それを live-session-model.ts の foldLiveEvent で
// 畳み込んで（reduce）表示用アイテム列にする、という本番と同じ経路を通す。
// 元の履歴アイテム（canonicalHistoryItem）と ID（historyId）、表示指定（display）が失われずに
// 運ばれることが重要。これらは巻き戻し（rewind）や再保存で元の履歴を復元するのに使われる。
describe('canonical resumed tool projection', () => {
  // 【補足】suppressOnRestore（再開時に非表示）などの分類が、イベント → 表示アイテムの変換で保たれることを確認する。
  // 最後の { type: 'done' } は再生の終わりを示すイベント。
  it('preserves meaningful classification through replay and folding', () => {
    const canonical: HistoryItem[] = [
      { id: 7, type: 'about', systemInfo: {} as never },
      {
        id: 8,
        type: 'info',
        text: 'Preparing',
        display: { suppressOnRestore: true },
      },
    ];
    const events = projectHistoryToStreamEvents(canonical, {});
    expect(events).toEqual([
      {
        type: 'info',
        text: 'Status\nProxy: no proxy',
        historyIsSynthetic: false,
        historyId: 7,
        canonicalHistoryItem: canonical[0],
      },
      {
        type: 'info',
        text: 'Preparing',
        historyId: 8,
        historyDisplay: { suppressOnRestore: true },
        canonicalHistoryItem: canonical[1],
      },
      { type: 'done' },
    ]);
    const items = events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
    expect(items).toEqual([
      {
        kind: 'info',
        id: expect.any(String),
        text: 'Status\nProxy: no proxy',
        historyIsSynthetic: false,
        historyId: 7,
        canonicalHistoryItem: canonical[0],
      },
      {
        kind: 'info',
        id: expect.any(String),
        text: 'Preparing',
        historyId: 8,
        display: { suppressOnRestore: true },
        canonicalHistoryItem: canonical[1],
      },
    ]);
  });

  // 【補足】再生時の圧縮アイテムは構造化された compaction イベント 1 件になり、巻き戻し境界の計算
  // （rewindBoundaryHistory）にも元のアイテムとして現れる。一方、ライブ（その場で追加された）圧縮は
  // 従来どおり info 行のテキストになり、両者の挙動が混ざらないことを確認する。
  it('replays one structured compression row without changing live notice projection', () => {
    const compression = {
      isPending: false,
      originalTokenCount: 100,
      newTokenCount: 40,
      compressionStatus: CompressionStatus.COMPRESSED,
      compressionKind: 'summarize' as const,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: false,
    };
    const item: HistoryItem = {
      id: 73,
      type: 'compression',
      compression,
      display: { suppressOnRestore: true },
    };
    const events = projectHistoryToStreamEvents([item], {});
    expect(events).toEqual([
      {
        type: 'compaction',
        compression,
        historyId: 73,
        historyDisplay: { suppressOnRestore: true },
        canonicalHistoryItem: item,
      },
      { type: 'done' },
    ]);
    const items = events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'compaction',
      compression,
      historyId: 73,
      display: { suppressOnRestore: true },
    });
    expect(isHistoryItemVisibleAfterRestore(items[0])).toBe(false);
    expect(rewindBoundaryHistory(items)).toEqual([{ ...item, id: 0 }]);
    expect(projectItemToStreamEvent(item, {})).toMatchObject({
      type: 'info',
      text: projectCompression(compression),
      historyIsSynthetic: false,
    });
  });

  // 【補足】再開時に、圧縮より前の履歴は「折りたたみ要約」1 行にまとめて表示される（applyCollapsePolicyAndSummary）。
  // 手順:
  //   1. 4 件の履歴（user, info, compression, user）を折りたたみ方針で 5 件に変換（要約行が追加される）
  //   2. 再生・畳み込み後、再開時に見えるのは要約行だけであること
  //   3. それでも巻き戻し用の境界（ユーザー発話と圧縮）は元の配列の位置で取れること
  //   4. expandCollapsedHistory で展開すると 4 件すべてが見え、圧縮情報も残っていること
  it.each(['fast', 'summarize'] as const)(
    'keeps collapsed %s boundaries and full-array turn identities available for rewind',
    (compressionKind) => {
      const compression = {
        isPending: false,
        originalTokenCount: 10,
        newTokenCount: 5,
        compressionStatus: CompressionStatus.COMPRESSED,
        compressionKind,
        originalTokenCountIsEstimated: true,
      };
      const canonical: HistoryItem[] = [
        {
          id: 90,
          type: 'user',
          text: 'first',
          promptId: 'p1',
          sentToModel: true,
        },
        { id: 91, type: 'info', text: 'retained command output' },
        { id: 92, type: 'compression', compression },
        {
          id: 93,
          type: 'user',
          text: 'second',
          promptId: 'p2',
          sentToModel: true,
        },
      ];
      const collapsed = applyCollapsePolicyAndSummary(canonical, true);
      const items = projectHistoryToStreamEvents(collapsed, {}).reduce<
        readonly LiveHistoryItem[]
      >(foldLiveEvent, []);
      expect(items).toHaveLength(5);
      expect(items.filter(isHistoryItemVisibleAfterRestore)).toEqual([
        expect.objectContaining({ display: { kind: 'collapse-summary' } }),
      ]);
      expect(rewindBoundaryHistory(items)).toEqual([
        { ...collapsed[0], id: 0 },
        { ...collapsed[2], id: 2 },
        { ...collapsed[3], id: 3 },
      ]);
      const expanded = projectHistoryToStreamEvents(
        expandCollapsedHistory(collapsed),
        {},
      ).reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
      expect(expanded).toHaveLength(4);
      expect(expanded.every(isHistoryItemVisibleAfterRestore)).toBe(true);
      expect(expanded.find((item) => item.kind === 'compaction')).toMatchObject(
        { compression },
      );
    },
  );

  // 【補足】ツール結果に含まれる画像（base64 データ）と詳細表示テキストが、再生 → 畳み込みを経ても
  // 1 バイトも変わらずに残ることを確認する。画像は tool_group から独立した image イベントとして出るが、
  // 同じ historyId を持つので元のアイテムに紐付けられる。
  it('keeps exact image bytes and detailed read text through projection and folding', () => {
    const history: HistoryItem[] = [
      {
        id: 41,
        type: 'tool_group',
        tools: [
          {
            callId: 'read-1',
            name: ToolDisplayNames.READ_FILE,
            description: 'owned.txt',
            status: ToolCallStatus.Success,
            confirmationDetails: undefined,
            resultDisplay: 'Read 2 lines',
            detailedDisplay: 'line one\nline two',
            args: { absolute_path: '/owned.txt' },
            images: [{ mimeType: 'image/png', data: 'exact-base64' }],
            omittedImageCount: 2,
          },
        ],
      },
    ];
    const events = projectHistoryToStreamEvents(history, {});
    expect(events.filter((event) => event.type === 'image')).toEqual([
      {
        type: 'image',
        mimeType: 'image/png',
        data: 'exact-base64',
        historyId: 41,
        canonicalHistoryItem: history[0],
      },
    ]);
    const items = events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []);
    expect(items.find((item) => item.kind === 'tool')).toMatchObject({
      id: 'read-1',
      output: 'Read 2 lines',
      detailedDisplay: 'line one\nline two',
      historyId: 41,
      done: true,
    });
    expect(items.find((item) => item.kind === 'image')).toMatchObject({
      data: 'exact-base64',
      mimeType: 'image/png',
      historyId: 41,
    });
    expect(items.find((item) => item.kind === 'info')?.historyId).toBe(41);
  });
});

// 【補足】推定コスト計算で、推論（reasoning / thinking）トークンを二重に課金しないことの検証（Issue #15444）。
// プロバイダーによって使用量の報告形式が異なるのが問題の本質:
//   - Gemini 形式: total = prompt + candidates（出力）+ thoughts（推論）。推論は出力と別枠。
//   - OpenAI 形式: 推論トークンは既に candidates（completion_tokens）に含まれており、thoughts はその内訳。
// そのため単純に candidates + thoughts を課金すると OpenAI 形式では推論分を 2 回数えてしまう。
// 実装は「total − prompt」を課金対象の出力とし、その値が妥当な範囲にあるときだけ採用する。
describe('cost does not double-count included reasoning tokens (#15444)', () => {
  // Priced so the rendered dollar figure isolates the OUTPUT term: input at
  // $0/M and output at $1/M makes `$X` exactly outputTokens / 1_000_000.
  // 表示される金額が出力分だけを反映するように料金を設定している: 入力 $0/100万、出力 $1/100万 にすると、
  // `$X` はちょうど 出力トークン数 / 1,000,000 になる。
  const PRICING = {
    'qwen3-max-001': { inputPerMillionTokens: 0, outputPerMillionTokens: 1 },
  };

  const metricsWith = (tokens: {
    prompt: number;
    candidates: number;
    thoughts: number;
    total: number;
  }): SessionMetrics =>
    ({
      models: {
        'qwen3-max-001': {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: { ...tokens, cached: 0 },
          bySource: Object.create(null),
        },
      },
    }) as unknown as SessionMetrics;

  // 【補足】本物の UiTelemetryService に API 応答イベントを追加し、イベントごとに計算・累積された
  // 課金対象出力（billableOutputTokens）が使われることを確認する。
  //   1. Gemini 形式・total あり: 270k − 100k = 170k → $0.17
  //   2. total 無しのイベントを追加: candidates + thoughts = 10k を加算 → 累計 180k → $0.18
  //   3. 旧形式（billableOutputTokens が無い履歴）: 合算値から推定するので $0.15 のまま
  //   4. OpenAI 認証で total 無し: 推論は candidates に含まれるので 150k → $0.15
  it('renders accumulated event costs for mixed completeness and missing OpenAI totals', () => {
    const telemetry = new UiTelemetryService();
    const add = (
      auth: string,
      usage: ConstructorParameters<typeof ApiResponseEvent>[5],
    ) =>
      telemetry.addEvent({
        ...new ApiResponseEvent('r', 'qwen3-max-001', 1, 'p', auth, usage),
        'event.name': EVENT_API_RESPONSE,
      } as UiEvent);
    add('gemini', {
      promptTokenCount: 100_000,
      candidatesTokenCount: 50_000,
      thoughtsTokenCount: 120_000,
      totalTokenCount: 270_000,
    });
    expect(projectModelStats(telemetry.getMetrics(), PRICING)).toContain(
      'Estimated $0.1700',
    );
    add('gemini', { promptTokenCount: 20_000, candidatesTokenCount: 10_000 });
    expect(projectModelStats(telemetry.getMetrics(), PRICING)).toContain(
      'Estimated $0.1800',
    );
    // Legacy history cannot recover the missing total; its estimate stays unchanged.
    // 旧形式の履歴では欠けた total を復元できないので、その推定値は変わらない。
    const legacy = structuredClone(telemetry.getMetrics());
    delete legacy.billableOutputTokens;
    expect(projectModelStats(legacy, PRICING)).toContain('Estimated $0.1500');
    telemetry.reset();
    add('openai', {
      promptTokenCount: 100_000,
      candidatesTokenCount: 150_000,
      thoughtsTokenCount: 120_000,
    });
    expect(projectModelStats(telemetry.getMetrics(), PRICING)).toContain(
      'Estimated $0.1500',
    );
  });

  // 【補足】イベント単位で計算済みの課金対象出力が 0 なら、それを信頼して 0 とする
  // （0 を「値なし」と誤解して thoughts の生値にフォールバックしない）。
  it('honors an authoritative zero instead of falling back to raw thoughts', () => {
    const metrics = metricsWith({
      prompt: 100,
      candidates: 0,
      thoughts: 1000,
      total: 0,
    });
    metrics.billableOutputTokens = {
      'qwen3-max-001': { total: 0, bySource: {} },
    };
    expect(projectModelStats(metrics, PRICING)).toContain('Estimated $0.0000');
  });

  it('bills total − prompt when reasoning is already inside candidates', () => {
    // OpenAI-style usage: the provider's `total` already counts the reasoning
    // tokens that sit inside `candidates`, so `candidates + thoughts` bills
    // the reasoning twice — 150000 + 120000 = 270000 ($0.2700) instead of the
    // 150000 output the provider actually reported ($0.1500).
    // OpenAI 形式の使用量: プロバイダーの `total` は `candidates` 内に含まれる推論トークンを既に数えているので、
    // `candidates + thoughts` は推論を 2 回課金してしまう — プロバイダーが実際に報告した出力 150000（$0.1500）
    // ではなく 150000 + 120000 = 270000（$0.2700）になる。
    const text = projectModelStats(
      metricsWith({
        prompt: 100_000,
        candidates: 150_000,
        thoughts: 120_000,
        total: 250_000,
      }),
      PRICING,
    );
    expect(text).toContain('Estimated $0.1500');
    expect(text).not.toContain('$0.2700');
  });

  it('is unchanged when thoughts are disjoint from candidates', () => {
    // Gemini-style usage: total = prompt + candidates + thoughts, so
    // total − prompt (170000) already equals candidates + thoughts (170000).
    // The fix must be a no-op here — without this leg an implementation that
    // drops thinking entirely would still pass the OpenAI assertion above.
    // Gemini 形式の使用量: total = prompt + candidates + thoughts なので、total − prompt（170000）は
    // candidates + thoughts（170000）と既に等しい。ここでは修正は何も変えてはならない — このケースが無いと、
    // 推論を丸ごと無視する実装でも上の OpenAI のアサーションを通ってしまう。
    const text = projectModelStats(
      metricsWith({
        prompt: 100_000,
        candidates: 50_000,
        thoughts: 120_000,
        total: 270_000,
      }),
      PRICING,
    );
    expect(text).toContain('Estimated $0.1700');
  });

  it('falls back to candidates + thoughts when no usable total is reported', () => {
    // Mirrors the cost-ledger guard: derive only when the subtraction is
    // meaningful, so an absent total keeps today's behaviour instead of
    // billing a negative output.
    // コスト台帳（cost ledger）側のガードと同じ: 引き算に意味がある場合だけ導出するので、total が無ければ
    // 従来どおりの挙動を保ち、負の出力を課金することはない。
    const text = projectModelStats(
      metricsWith({
        prompt: 100_000,
        candidates: 50_000,
        thoughts: 120_000,
        total: 0,
      }),
      PRICING,
    );
    expect(text).toContain('Estimated $0.1700');
  });

  it('does not bill a total-only record as output', () => {
    // A provider that reports only `total_tokens` leaves prompt and candidates
    // at 0. Deriving anyway would bill the entire total -- almost all input --
    // at the output rate, where the old sum reported no cost at all.
    // `total_tokens` だけを報告するプロバイダーでは prompt と candidates が 0 のまま。それでも導出すると
    // total 全体（ほぼすべて入力）を出力単価で課金してしまう。旧来の合計方式ではコストは一切表示されなかった。
    const text = projectModelStats(
      metricsWith({ prompt: 0, candidates: 0, thoughts: 0, total: 250_000 }),
      PRICING,
    );
    expect(text).not.toContain('$0.2500');
    expect(text).not.toContain('Estimated');
  });

  it('does not bill a cached-only prompt as output', () => {
    // Cached input coerces prompt to 0 while total keeps the cache, so
    // derived 52_000 sits far above the band [10_000, 12_000]; the over-bill
    // would be exactly the cached count, i.e. input tokens at the output rate.
    // キャッシュされた入力は prompt を 0 に強制する一方、total にはキャッシュ分が残る。そのため導出値 52_000 は
    // 許容帯 [10_000, 12_000]（= candidates 〜 candidates + thoughts）を大きく超える。過剰課金分はちょうど
    // キャッシュ数、つまり入力トークンを出力単価で課金したものになる。
    const text = projectModelStats(
      metricsWith({
        prompt: 0,
        candidates: 10_000,
        thoughts: 2_000,
        total: 52_000,
      }),
      PRICING,
    );
    expect(text).toContain('Estimated $0.0120');
    expect(text).not.toContain('$0.0520');
  });

  it('does not under-bill when a short total lands below candidates', () => {
    // One total-less event among complete ones subtracts an unreported prompt
    // from the other events' output: derived 180_000 < candidates 190_000.
    // 完全なイベントの中に total の無いイベントが 1 つ混ざると、報告されていない prompt を他のイベントの出力から
    // 引いてしまう: 導出値 180_000 < candidates 190_000。
    // 【補足】導出値が candidates を下回るのは不自然なので採用せず、candidates（$0.19）で課金する。
    const text = projectModelStats(
      metricsWith({
        prompt: 110_000,
        candidates: 190_000,
        thoughts: 0,
        total: 290_000,
      }),
      PRICING,
    );
    expect(text).toContain('Estimated $0.1900');
    expect(text).not.toContain('$0.1800');
  });
});
