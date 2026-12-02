/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { shellResultText } from '@qwen-code/qwen-code-core/shellResult';
import type { CommandContext, SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import type { HistoryItemDoctor } from '../types.js';
import { runDoctorChecks } from './doctorChecks.js';
import {
  collectMemoryPressureSamples,
  formatMemoryDiagnostics,
  formatMemoryPressureSamples,
  getMemoryDiagnostics,
  isHighHeapPressure,
  writeMemoryHeapSnapshot,
} from '../../utils/memoryDiagnostics.js';
import {
  isCpuProfileRecording,
  startCpuProfile,
  stopCpuProfile,
} from '../../utils/cpuProfiler.js';
import { rollbackStandaloneUpdate } from '../standalone-update.js';
import { getInstallationInfo } from '../../utils/installationInfo.js';
import { t } from '../../i18n/index.js';
import {
  collectMemoryDiagnostics,
  analyzeToolResultRetention,
  canonicalToolName,
  COMBINED_PASS_TOLERANCE_FACTOR,
  createDebugLogger,
  resolveSlimmingConfig,
  ToolDisplayNamesMigration,
  type MemoryDiagnostics,
  type ToolResultRetentionStats,
} from '@qwen-code/qwen-code-core';
import { formatMemoryUsage } from '../utils/formatters.js';

// 【補足】このファイルの役割: スラッシュコマンド `/doctor` の定義。インストールと実行環境の診断を行う。
//   /doctor                     : doctorChecks.ts の runDoctorChecks() で各種チェックを実行して一覧表示
//   /doctor memory [--json] [--sample] [--snapshot]
//                               : プロセスのメモリー診断。--sample は 1 秒間隔 3 回のサンプリング、
//                                 --snapshot は V8 ヒープスナップショットのファイル書き出し
//   /doctor cpu-profile [--duration <秒>] : Chrome DevTools で解析できる CPU プロファイルを記録
//   /doctor rollback            : スタンドアロン版インストールのアップデートを 1 つ前の版に戻す
// 実行モード（executionMode）ごとに出力先が異なる: 対話モードでは context.ui.addItem() で履歴に直接追加して
// undefined を返し、非対話 / ACP では `{ type: 'message' }` を返して呼び出し側に表示を任せる。
// 長い処理の途中では context.abortSignal（中断シグナル AbortSignal。Esc などで中断される）を何度も確認する。
// メモリー診断の実装は packages/cli/src/utils/memoryDiagnostics.ts と packages/core/src/utils/memoryDiagnostics.ts、
// CPU プロファイラーは packages/cli/src/utils/cpuProfiler.ts にある。

// 【補足】デバッグログ用のロガー（タグ DOCTOR_MEMORY。デバッグ出力有効時のみ表示される）。
const debugLogger = createDebugLogger('DOCTOR_MEMORY');

const MEMORY_SUBCOMMAND = 'memory';
const CPU_PROFILE_SUBCOMMAND = 'cpu-profile';
const ROLLBACK_SUBCOMMAND = 'rollback';
// 【補足】トップレベルの補完候補に使うサブコマンド名一覧。`as const` で読み取り専用のリテラル型タプルにする。
const DOCTOR_SUBCOMMANDS = [
  MEMORY_SUBCOMMAND,
  CPU_PROFILE_SUBCOMMAND,
  ROLLBACK_SUBCOMMAND,
] as const;
// 【補足】ヒープスナップショットにはプロンプトやファイル内容などメモリー上の全データが含まれ得るため、
// 書き出し成功時に必ず「共有前に確認すること」という警告を添える。
function getHeapSnapshotSensitiveDataWarning(): string {
  return t(
    'Heap snapshot may contain prompts, file contents, tool results, and other sensitive data. Do not share it publicly without reviewing it first.',
  );
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】エラーメッセージがすでに "Heap snapshot" で始まる場合は接頭辞を重ねない。
function formatHeapSnapshotErrorMessage(error: unknown): string {
  const message = formatErrorMessage(error);
  return message.startsWith('Heap snapshot')
    ? message
    : `${t('Heap snapshot failed:')} ${message}`;
}

export const doctorCommand: SlashCommand = {
  name: 'doctor',
  get description() {
    return t('Run installation and environment diagnostics');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  argumentHint:
    '[memory|cpu-profile|rollback] [--sample] [--snapshot] [--duration]',
  examples: [
    '/doctor',
    '/doctor memory',
    '/doctor memory --sample',
    '/doctor memory --snapshot',
    '/doctor cpu-profile',
    '/doctor cpu-profile --duration 10',
    '/doctor rollback',
  ],
  completion: async (_context, partialArg) => {
    const trimmed = partialArg.trimStart();
    return DOCTOR_SUBCOMMANDS.filter((candidate) =>
      candidate.startsWith(trimmed),
    );
  },
  // 【補足】トップレベルの action。サブコマンドとして解決されなかった場合（`/doctor` 単体や、
  // memoryDoctorAction から `--sample`/`--snapshot` 付きで委譲された場合など）に、
  // 引数の先頭語を自前で解釈して分岐する。
  // 1. rollback → rollbackDoctorAction()（ACP では不可）
  // 2. memory → メモリー診断（必要に応じてサンプリング・ヒープスナップショット）
  // 3. cpu-profile → cpuProfileDoctorAction()
  // 4. それ以外 → 通常の診断チェック一覧
  action: async (context, args) => {
    const executionMode = context.executionMode ?? 'interactive';
    const abortSignal = context.abortSignal;
    const subCommandArgs =
      args?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const subCommand = subCommandArgs[0] ?? '';
    const shouldWriteHeapSnapshot = subCommandArgs.includes('--snapshot');
    const shouldSampleMemory = subCommandArgs.includes('--sample');

    if (subCommand === ROLLBACK_SUBCOMMAND) {
      if (executionMode === 'acp') {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: t('Rollback is not available in ACP mode.'),
        };
      }
      return rollbackDoctorAction(context);
    }

    // 【補足】memory の処理: 各ステップの合間に中断を確認し、中断されたら何も表示せずに終える。
    // ただしサンプリング後に中断された場合は、それまでに集めたレポートだけは表示する。
    if (subCommand === MEMORY_SUBCOMMAND) {
      if (abortSignal?.aborted) {
        return;
      }

      const diagnostics = getMemoryDiagnostics();

      if (abortSignal?.aborted) {
        return;
      }

      let report = formatMemoryDiagnostics(diagnostics);
      const toolResultRetention = collectToolResultRetention(context);
      if (toolResultRetention) {
        report = `${report}\n\n${formatToolResultRetention(toolResultRetention)}`;
      }
      let messageType: 'info' | 'error' = 'info';
      let heapSnapshotWritten = false;

      if (abortSignal?.aborted) {
        return;
      }

      if (shouldSampleMemory) {
        const samples = await collectMemoryPressureSamples({
          sampleCount: 3,
          intervalMs: 1000,
          signal: abortSignal,
        });
        report = `${report}\n\n${formatMemoryPressureSamples(samples)}`;

        if (abortSignal?.aborted) {
          if (executionMode === 'interactive') {
            context.ui.addItem(
              {
                type: 'info',
                text: report,
              },
              Date.now(),
            );
            return;
          }

          return {
            type: 'message' as const,
            messageType: 'info' as const,
            content: report,
          };
        }
      }

      // 【補足】ヒープスナップショットの書き出し。同期処理でプロセスが止まるため、対話モードでは
      // setPendingItem() で「書き出し中」を先に表示しておく（finally で必ず消す）。
      // ヒープ使用率がすでに高い場合は、スナップショット自体がメモリー不足（OOM）や無応答を引き起こし得るので
      // 意図的にエラーを投げてスキップする。
      if (shouldWriteHeapSnapshot) {
        if (abortSignal?.aborted) {
          return;
        }

        if (executionMode === 'interactive') {
          context.ui.setPendingItem({
            type: 'info',
            text: t('Writing heap snapshot, this may take a moment...'),
          });
        }

        try {
          const latestDiagnostics = shouldSampleMemory
            ? getMemoryDiagnostics()
            : diagnostics;
          if (isHighHeapPressure(latestDiagnostics)) {
            throw new Error(
              t(
                'Heap snapshot skipped: V8 heap pressure is already high, and writing a synchronous heap snapshot could make the process unresponsive or trigger OOM. Restart Qwen Code first if it is unstable, or retry before memory pressure reaches the warning threshold.',
              ),
            );
          }

          const heapSnapshotPath = writeMemoryHeapSnapshot();
          heapSnapshotWritten = true;
          report = `${report}\n\n${t('Heap snapshot written:')} ${heapSnapshotPath}\n${getHeapSnapshotSensitiveDataWarning()}`;
        } catch (error) {
          messageType = 'error';
          report = `${report}\n\n${formatHeapSnapshotErrorMessage(error)}`;
        } finally {
          if (executionMode === 'interactive') {
            context.ui.setPendingItem(null);
          }
        }
      }

      if (
        abortSignal?.aborted &&
        shouldWriteHeapSnapshot &&
        !heapSnapshotWritten
      ) {
        return;
      }

      if (executionMode === 'interactive') {
        context.ui.addItem(
          {
            type: messageType === 'error' ? 'error' : 'info',
            text: report,
          },
          Date.now(),
        );
        return;
      }

      return {
        type: 'message' as const,
        messageType,
        content: report,
      };
    }

    if (subCommand === CPU_PROFILE_SUBCOMMAND) {
      return cpuProfileDoctorAction(context, subCommandArgs.slice(1).join(' '));
    }

    if (executionMode === 'interactive') {
      context.ui.setPendingItem({
        type: 'info',
        text: t('Running diagnostics...'),
      });
    }

    // 【補足】通常の診断: 結果を pass/warn/fail ごとに集計する。対話モードでは専用の履歴アイテム
    // （type: 'doctor'）として表示し、非対話 / ACP では JSON 文字列を返す（fail が 1 件でもあれば error 扱い）。
    // `Omit<HistoryItemDoctor, 'id'>` は id プロパティを除いた型を作るユーティリティ型（id は addItem 側で採番）。
    try {
      const checks = await runDoctorChecks(context);

      if (abortSignal?.aborted) {
        return;
      }

      const summary = {
        pass: checks.filter((c) => c.status === 'pass').length,
        warn: checks.filter((c) => c.status === 'warn').length,
        fail: checks.filter((c) => c.status === 'fail').length,
      };

      if (executionMode === 'interactive') {
        const doctorItem: Omit<HistoryItemDoctor, 'id'> = {
          type: 'doctor',
          checks,
          summary,
        };
        context.ui.addItem(doctorItem, Date.now());
        return;
      }

      return {
        type: 'message' as const,
        messageType: (summary.fail > 0 ? 'error' : 'info') as 'error' | 'info',
        content: JSON.stringify({ checks, summary }, null, 2),
      };
    } finally {
      if (executionMode === 'interactive') {
        context.ui.setPendingItem(null);
      }
    }
  },
  // 【補足】サブコマンド定義。補完メニューや `/doctor memory` のような直接解決に使われる。
  // rollback は ACP を supportedModes に含めない（リモートクライアントからローカルのインストールを書き換えさせないため【推測】）。
  subCommands: [
    {
      name: 'memory',
      get description() {
        return t('Show current process memory diagnostics');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      argumentHint: '[--json] [--sample] [--snapshot]',
      action: memoryDoctorAction,
    },
    {
      name: 'cpu-profile',
      get description() {
        return t('Record a CPU profile for Chrome DevTools analysis');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      argumentHint: '[--duration <seconds>]',
      action: cpuProfileDoctorAction,
    },
    {
      name: 'rollback',
      get description() {
        return t('Roll back a standalone update to the previous version');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive'] as const,
      action: rollbackDoctorAction,
    },
  ],
};

const MEMORY_USAGE_HINT = '/doctor memory [--json] [--sample] [--snapshot]';

// 【補足】`/doctor memory` サブコマンドの action。
// - 未知の引数はエラー。
// - --sample / --snapshot があれば、トップレベル action の memory 分岐に委譲する（`--json` は除いて渡す）。
//   【補足】そのため --sample/--snapshot と --json を同時に指定すると、JSON ではなくテキストで出力される。
// - それ以外はコアの collectMemoryDiagnostics() で詳細な診断を取り、--json なら JSON、そうでなければ
//   formatCoreDiagnostics() で整形する。リスクが検出されれば warning 扱い。
async function memoryDoctorAction(context: CommandContext, args = '') {
  if (context.abortSignal?.aborted) {
    return;
  }

  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const unknown = tokens.filter(
    (token) =>
      token !== '--json' && token !== '--sample' && token !== '--snapshot',
  );
  if (unknown.length > 0) {
    return {
      type: 'message' as const,
      messageType: 'error' as const,
      content: `${t('Unknown argument(s)')}: ${unknown.join(', ')}. ${t('Usage')}: ${MEMORY_USAGE_HINT}`,
    };
  }

  const shouldSampleMemory = tokens.includes('--sample');
  const shouldWriteHeapSnapshot = tokens.includes('--snapshot');
  if (shouldSampleMemory || shouldWriteHeapSnapshot) {
    return doctorCommand.action?.(
      context,
      [MEMORY_SUBCOMMAND, ...tokens.filter((token) => token !== '--json')].join(
        ' ',
      ),
    );
  }

  try {
    const diagnostics = await collectMemoryDiagnostics({
      sessionId: context.services.config?.getSessionId(),
      qwenVersion: context.services.config?.getCliVersion(),
    });

    if (context.abortSignal?.aborted) {
      return;
    }

    const toolResultRetention = collectToolResultRetention(context);

    return {
      type: 'message' as const,
      messageType:
        diagnostics.analysis.risks.length > 0
          ? ('warning' as const)
          : ('info' as const),
      content: tokens.includes('--json')
        ? JSON.stringify(
            {
              ...diagnostics,
              ...(toolResultRetention ? { toolResultRetention } : {}),
            },
            null,
            2,
          )
        : formatCoreDiagnostics(diagnostics) +
          (toolResultRetention
            ? `\n\n${formatToolResultRetention(toolResultRetention)}`
            : ''),
    };
  } catch (error) {
    if (context.abortSignal?.aborted) {
      return;
    }

    return {
      type: 'message' as const,
      messageType: 'error' as const,
      content: `${t('Failed to collect memory diagnostics')}: ${formatErrorMessage(error)}`,
    };
  }
}

// resourceUsage CPU times are microseconds; convert to seconds for display.
// resourceUsage の CPU 時間はマイクロ秒単位なので、表示用に秒へ変換する。
function formatCpuMicroseconds(micros: number): string {
  return `${(micros / 1_000_000).toFixed(2)}s`;
}

// 【補足】V8 のヒープ空間（new space / old space など）を使用量の多い順に上位 4 件だけ表示し、残りは件数のみ示す。
function formatHeapSpaces(
  spaces: MemoryDiagnostics['v8HeapSpaces'],
): string | undefined {
  if (!spaces || spaces.length === 0) {
    return undefined;
  }
  const top = [...spaces].sort((a, b) => b.used - a.used).slice(0, 4);
  const lines = top.map(
    (space) =>
      `  - ${space.name}: used ${formatMemoryUsage(space.used)} / size ${formatMemoryUsage(space.size)}`,
  );
  if (spaces.length > top.length) {
    lines.push(`  - … ${spaces.length - top.length} more`);
  }
  return lines.join('\n');
}

// 【補足】Linux の /proc/<pid>/smaps_rollup の内容から "Rss:" 行だけを取り出す（Linux 以外では null で unavailable）。
// 見つからなければ先頭 80 文字をプレビューとして「解析エラー」と共に表示する。
function formatSmapsRollup(smapsRollup: string | null): string {
  if (!smapsRollup) {
    return t('unavailable');
  }

  const rssLine = smapsRollup
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .find((line) => line.startsWith('Rss:'));
  if (rssLine) {
    return rssLine;
  }

  const preview = smapsRollup.slice(0, 80).trim().replace(/\s+/g, ' ');
  return `${t('parse error')}: ${preview}`;
}

// 【補足】collectMemoryDiagnostics() の結果を「キー: 値」の行の並びに整形する（ラベルは英語固定で、
// 見出し・unavailable などだけ翻訳する）。最後にリスク一覧と推奨事項を付ける。
function formatCoreDiagnostics(diagnostics: MemoryDiagnostics): string {
  const risks =
    diagnostics.analysis.risks.length > 0
      ? diagnostics.analysis.risks
          .map((risk) => `  - ${risk.type}: ${risk.message}`)
          .join('\n')
      : `  ${t('none')}`;

  const lines: string[] = [
    t('Memory Diagnostics'),
    `timestamp: ${diagnostics.timestamp}`,
    `uptimeSeconds: ${diagnostics.uptimeSeconds.toFixed(1)}`,
    `heapUsed: ${formatMemoryUsage(diagnostics.memoryUsage.heapUsed)}`,
    `heapTotal: ${formatMemoryUsage(diagnostics.memoryUsage.heapTotal)}`,
    `rss: ${formatMemoryUsage(diagnostics.memoryUsage.rss)}`,
    `external: ${formatMemoryUsage(diagnostics.memoryUsage.external)}`,
    `arrayBuffers: ${formatMemoryUsage(diagnostics.memoryUsage.arrayBuffers)}`,
    `v8HeapLimit: ${formatMemoryUsage(diagnostics.v8HeapStats.heapSizeLimit)}`,
    `v8MallocedMemory: ${formatMemoryUsage(diagnostics.v8HeapStats.mallocedMemory)}`,
    `v8PeakMallocedMemory: ${formatMemoryUsage(diagnostics.v8HeapStats.peakMallocedMemory)}`,
    `detachedContexts: ${diagnostics.v8HeapStats.detachedContexts}`,
    `nativeContexts: ${diagnostics.v8HeapStats.nativeContexts}`,
    `maxRSS: ${formatMemoryUsage(diagnostics.resourceUsage.maxRSS)}`,
    `userCPUTime: ${formatCpuMicroseconds(diagnostics.resourceUsage.userCPUTime)}`,
    `systemCPUTime: ${formatCpuMicroseconds(diagnostics.resourceUsage.systemCPUTime)}`,
    `activeHandles: ${diagnostics.activeHandles}`,
    `activeRequests: ${diagnostics.activeRequests}`,
    `openFileDescriptors: ${diagnostics.openFileDescriptors ?? t('unavailable')}`,
    `smapsRollup: ${formatSmapsRollup(diagnostics.smapsRollup)}`,
  ];

  const heapSpaces = formatHeapSpaces(diagnostics.v8HeapSpaces);
  if (heapSpaces) {
    lines.push('v8HeapSpaces:', heapSpaces);
  }

  lines.push(
    'risks:',
    risks,
    `recommendation: ${diagnostics.analysis.recommendation}`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Tool result retention diagnostics (issue #4184, phase 1)
// ツール結果の保持状況の診断（issue #4184、フェーズ 1）
// ---------------------------------------------------------------------------
// 【補足】会話履歴に残った大きなツール結果は、以降の毎ターンでコンテキスト（トークン）を消費し続ける。
// ここではその件数やサイズを集計し、メモリー診断に添えて表示する。

interface ToolResultRetentionReport extends ToolResultRetentionStats {
  /** Tool outputs rendered in UI history above their tool's budget. （UI の履歴に描画されたツール出力のうち、そのツールの予算を超えているものの数） */
  largeOutputsInUIHistory: number;
  /** Whether oversized results in live history are fed to compression input. （現在の履歴中の過大な結果が、圧縮処理の入力にも含まれるかどうか） */
  presentInCompressionInput: boolean;
}

// 【補足】ツール結果の保持統計を集める。2 つの履歴を見る:
// 1. API 履歴（LLM に送る会話履歴。getHistoryShallow() で参照を取得）: analyzeToolResultRetention() で集計。
// 2. UI 履歴（画面に表示した履歴 context.ui.history）: tool_group 内の表示テキスト長を各ツールの予算と比較。
// 予算（budget）はツールごとの maxOutputChars。予算の COMBINED_PASS_TOLERANCE_FACTOR 倍（2 倍）を
// 超えたものを「過大」とみなす（packages/core/src/tools/truncation.ts のスケジューラーの許容値と揃える）。
// 診断の失敗で /doctor memory 全体を壊さないよう、例外時は null を返す。
function collectToolResultRetention(
  context: CommandContext,
): ToolResultRetentionReport | null {
  try {
    const config = context.services.config;
    const history = config?.getLlmClient()?.getHistoryShallow();
    if (!history) {
      return null;
    }
    // History records raw request names (legacy aliases like `task`), while
    // the registry is keyed by canonical names — canonicalize before lookup.
    // 履歴には生のリクエスト名（`task` のような旧エイリアス）が記録されるが、レジストリは正規名を
    // キーにしているので、検索前に正規化する。
    const resolveToolBudgetChars = (name: string): number | undefined =>
      config?.getToolRegistry?.()?.getTool(canonicalToolName(name))
        ?.maxOutputChars;
    // UI history stores display names (e.g. 'Shell'), not registry keys (e.g.
    // 'run_shell_command'), so getTool(displayName) returns undefined. Build a
    // display-name → budget map from the registry to bridge the gap.
    // UI の履歴はレジストリのキー（例: 'run_shell_command'）ではなく表示名（例: 'Shell'）を保存するため、
    // getTool(displayName) は undefined を返す。そのギャップを埋めるため、レジストリから
    // 表示名 → 予算 のマップを作る。
    const displayNameBudgets = new Map<string, number | undefined>();
    for (const tool of config?.getToolRegistry?.()?.getAllTools() ?? []) {
      if (tool.displayName) {
        displayNameBudgets.set(tool.displayName, tool.maxOutputChars);
      }
    }
    const stats = analyzeToolResultRetention(history, {
      // Compare each result against its own tool's declared budget (mirroring
      // the scheduler), so compliant high-budget results (e.g. MCP) are not
      // flagged; tools declaring none fall back to the configured global
      // threshold — the bound the scheduler applies to them.
      // 各結果を、そのツール自身が宣言した予算と比較する（スケジューラーと同じ扱い）。これにより、
      // 予算の大きなツール（例: MCP）の規則どおりの結果を誤って指摘しない。予算を宣言しないツールは、
      // 設定されたグローバルの閾値（スケジューラーがそれらに適用する上限）にフォールバックする。
      resolveToolBudgetChars,
      thresholdChars: config?.getTruncateToolOutputThreshold?.(),
      imageTokenEstimate: resolveSlimmingConfig(config?.getChatCompression?.())
        .imageTokenEstimate,
    });
    const threshold =
      config?.getTruncateToolOutputThreshold?.() ??
      stats.oversizedThresholdChars;
    // Tool outputs live in `tool_group` items as `tools[].resultDisplay`
    // text; scanning top-level text items would count model responses.
    // Each display is compared against its own tool's budget, matching the
    // API-history calibration.
    //
    // Measure strings and the compatible text of structured shell results.
    // This is display-text length, not the full retained object size.
    // Structured display objects (file diffs, ANSI captures, agent result
    // summaries) carry their own rendering contracts and are not
    // char-comparable in the same way; they are left for a follow-up PR.
    //
    // 日本語
    // ツールの出力は `tool_group` アイテムの `tools[].resultDisplay` テキストに入っている。最上位の
    // テキストアイテムを走査するとモデルの応答まで数えてしまう。各表示は API 履歴側の判定と同様、
    // そのツール自身の予算と比較する。
    //
    // 文字列と、構造化されたシェル結果の互換テキストを測る。これは表示テキストの長さであり、
    // 保持されているオブジェクト全体のサイズではない。構造化された表示オブジェクト（ファイル差分、
    // ANSI キャプチャ、エージェント結果の要約）は独自の描画仕様を持ち、同じように文字数で比較できないため、
    // 後続の PR に回している。
    let largeOutputsInUIHistory = 0;
    for (const item of context.ui.history ?? []) {
      if (item.type !== 'tool_group') {
        continue;
      }
      for (const tool of item.tools) {
        const displayText = shellResultText(tool.resultDisplay);
        if (displayText === undefined) {
          continue;
        }
        // 【補足】過去のバージョンで使われていた旧表示名を、ToolDisplayNamesMigration で現在の表示名に変換する。
        // 予算の探索順: 表示名 → 移行後の表示名 → 正規ツール名 → グローバル閾値。
        const migratedName =
          ToolDisplayNamesMigration[
            tool.name as keyof typeof ToolDisplayNamesMigration
          ] ?? tool.name;
        const budget =
          displayNameBudgets.get(tool.name) ??
          displayNameBudgets.get(migratedName) ??
          resolveToolBudgetChars(tool.name) ??
          threshold;
        if (
          Number.isFinite(budget) &&
          displayText.length > budget * COMBINED_PASS_TOLERANCE_FACTOR
        ) {
          largeOutputsInUIHistory += 1;
        }
      }
    }
    return {
      ...stats,
      largeOutputsInUIHistory,
      // Derived assumption: compression reads the live history by reference
      // (getHistoryShallow; see chatCompressionService). If compression input
      // assembly ever changes to copy or filter history, this derivation must
      // be revisited.
      // 導出した前提: 圧縮処理は現在の履歴を参照で読む（getHistoryShallow。chatCompressionService を参照）。
      // 圧縮入力の組み立てが履歴をコピーしたりフィルターしたりするように変わったら、この導出を見直す必要がある。
      presentInCompressionInput: stats.oversizedResultCount > 0,
    };
  } catch (error) {
    // Diagnostics must never break /doctor memory; degrade to "unavailable",
    // but leave a greppable trace so a silently dying section is debuggable.
    // 診断が /doctor memory を壊してはならない。「利用不可」に格下げするが、このセクションが
    // 黙って消えたときにデバッグできるよう、grep で探せる痕跡（ログ）を残す。
    debugLogger.warn(
      `Tool result retention diagnostics unavailable: ${formatErrorMessage(error)}`,
    );
    return null;
  }
}

// 【補足】保持統計をテキストに整形する（英語固定の文言）。過大な結果があれば /compress（会話圧縮）を勧めるヒントを付ける。
function formatToolResultRetention(stats: ToolResultRetentionReport): string {
  const lines = [
    'Tool result retention',
    `  Tool results in history: ${stats.toolResultCount}`,
    `  Total retained: ${stats.totalChars} chars`,
    `  Largest result: ${stats.largestResultChars} chars`,
    `  Oversized results (above tool budget): ${stats.oversizedResultCount}`,
    `  Oversized also rendered in UI history: ${stats.largeOutputsInUIHistory} item(s)`,
    `  Oversized also in compression input: ${stats.presentInCompressionInput ? 'yes (shared by reference, no extra copy)' : 'no'}`,
  ];
  if (stats.oversizedResultCount > 0) {
    lines.push(
      '  Hint: oversized tool results stay in context and tax every later turn; /compress can reclaim space.',
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// /doctor cpu-profile
// ---------------------------------------------------------------------------
// 【補足】CPU プロファイルの記録。既定 30 秒、最大 300 秒。出力先は ~/.qwen/cpu-profiles/。

const CPU_PROFILE_USAGE_HINT = '/doctor cpu-profile [--duration <seconds>]';
const DEFAULT_CPU_PROFILE_DURATION_SEC = 30;
const MAX_CPU_PROFILE_DURATION_SEC = 300;

// 【補足】秒数の文字列を数値にする。数字だけで構成されていなければ NaN（呼び出し側で範囲チェックしてエラーにする）。
// `^\d+$`（数字のみ）で先に検証するので、"1.5"・"1e3"・"10s" のような値は Number() に通さずに拒否される
// （parseInt("10s") が 10 を返すように、末尾のゴミを黙って受け入れることがない）。
function parseCpuProfileDuration(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) {
    return NaN;
  }
  return Number(raw);
}

// 【補足】`/doctor cpu-profile` の action。手順:
// 1. --duration を解析・検証し、未知の引数を拒否する。
// 2. すでに記録中（SIGUSR1 シグナルなど別経路で開始された場合を含む）ならエラー。
// 3. startCpuProfile() で記録開始。開始直後に中断されていたら即停止して保存する。
// 4. setTimeout と中断イベントのどちらか早い方まで待つ（Promise でラップした待機）。
// 5. stopCpuProfile() で停止してファイルに書き出す。外部から既に停止されていた場合は成功扱い。
// 戻り値の型は「void または message オブジェクト」のユニオン型（対話モードでは addItem で表示して void を返す）。
async function cpuProfileDoctorAction(
  context: CommandContext,
  args = '',
): Promise<void | {
  type: 'message';
  messageType: 'info' | 'error';
  content: string;
}> {
  const executionMode = context.executionMode ?? 'interactive';
  const abortSignal = context.abortSignal;

  if (abortSignal?.aborted) return;

  const tokens = args.trim().split(/\s+/).filter(Boolean);

  // Parse --duration flag
  // --duration フラグを解析する
  let durationSec = DEFAULT_CPU_PROFILE_DURATION_SEC;
  const durationIdx = tokens.indexOf('--duration');
  if (durationIdx !== -1) {
    const rawVal = tokens[durationIdx + 1];
    const val = parseCpuProfileDuration(rawVal);
    if (
      !Number.isFinite(val) ||
      val < 1 ||
      val > MAX_CPU_PROFILE_DURATION_SEC
    ) {
      const errorMsg = `${t('Duration must be between 1 and {max} seconds', { max: String(MAX_CPU_PROFILE_DURATION_SEC) })}. ${t('Usage')}: ${CPU_PROFILE_USAGE_HINT}`;
      if (executionMode === 'interactive') {
        context.ui.addItem({ type: 'error', text: errorMsg }, Date.now());
        return;
      }
      return { type: 'message', messageType: 'error', content: errorMsg };
    }
    durationSec = val;
  }

  // Validate unknown arguments
  // 未知の引数を検証する
  const knownTokens = new Set(['--duration']);
  const unknown = tokens.filter((token, idx) => {
    if (knownTokens.has(token)) return false;
    // Skip the value after --duration
    // --duration の直後の値は除外する
    if (idx > 0 && tokens[idx - 1] === '--duration') return false;
    return true;
  });
  if (unknown.length > 0) {
    const errorMsg = `${t('Unknown argument(s)')}: ${unknown.join(', ')}. ${t('Usage')}: ${CPU_PROFILE_USAGE_HINT}`;
    if (executionMode === 'interactive') {
      context.ui.addItem({ type: 'error', text: errorMsg }, Date.now());
      return;
    }
    return { type: 'message', messageType: 'error', content: errorMsg };
  }

  // Check if already recording
  // すでに記録中かを確認する
  // 【補足】Windows 以外では SIGUSR1 シグナルでもプロファイルを開始・停止できるため、案内文が分かれている。
  if (isCpuProfileRecording()) {
    const errorMsg =
      process.platform === 'win32'
        ? t('CPU profiling is already in progress. Wait for it to complete.')
        : t(
            'CPU profiling is already in progress. Send SIGUSR1 or wait for it to complete.',
          );
    if (executionMode === 'interactive') {
      context.ui.addItem({ type: 'error', text: errorMsg }, Date.now());
      return;
    }
    return { type: 'message', messageType: 'error', content: errorMsg };
  }

  // Start recording
  // 記録を開始する
  const startResult = await startCpuProfile();
  if (!startResult.ok) {
    if (executionMode === 'interactive') {
      context.ui.addItem(
        { type: 'error', text: startResult.error },
        Date.now(),
      );
      return;
    }
    return {
      type: 'message',
      messageType: 'error',
      content: startResult.error,
    };
  }

  if (abortSignal?.aborted) {
    const abortResult = await stopCpuProfile();
    if (abortResult.ok) {
      const msg = t('CPU profile aborted early. Profile saved: {path}', {
        path: abortResult.filePath,
      });
      if (executionMode === 'interactive') {
        context.ui.addItem({ type: 'info', text: msg }, Date.now());
      }
    } else {
      const msg = `${t('CPU profile aborted but failed to stop cleanly')}: ${abortResult.error}`;
      if (executionMode === 'interactive') {
        context.ui.addItem({ type: 'error', text: msg }, Date.now());
      }
    }
    return;
  }

  // Show progress in interactive mode
  // 対話モードでは進行状況を表示する
  if (executionMode === 'interactive') {
    context.ui.setPendingItem({
      type: 'info',
      text: t('Recording CPU profile for {duration}s...', {
        duration: String(durationSec),
      }),
    });
  }

  // Wait for duration or abort. Timer is NOT unref'd so non-interactive
  // mode keeps the process alive for the full recording window.
  // 指定時間が経過するか、中断されるまで待つ。タイマーは unref しないので、非対話モードでも
  // 記録期間中ずっとプロセスが生き続ける。
  // 【補足】unref() したタイマーはイベントループを生かさないため、他に処理が無いとプロセスが先に終了してしまう。
  // `{ once: true }` は、リスナーを一度呼んだら自動で解除するオプション。
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, durationSec * 1000);
    if (abortSignal) {
      abortSignal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }
  });

  if (executionMode === 'interactive') {
    context.ui.setPendingItem(null);
  }

  // Stop and write profile. If profiler is no longer recording (e.g., SIGUSR1
  // stopped it during the wait), treat as success — the profile was already written.
  // 停止してプロファイルを書き出す。プロファイラーがもう記録していない場合（例: 待機中に SIGUSR1 で
  // 停止された）、成功として扱う。プロファイルはすでに書き出されているため。
  // 【補足】判定はエラー文字列に 'not recording' が含まれるかで行っている（cpuProfiler.ts のメッセージに依存）。
  const stopResult = await stopCpuProfile();
  if (!stopResult.ok) {
    const alreadyStopped = stopResult.error.includes('not recording');
    if (alreadyStopped) {
      const infoMsg =
        process.platform === 'win32'
          ? t(
              'CPU profile was stopped externally. Check ~/.qwen/cpu-profiles/ for the output.',
            )
          : t(
              'CPU profile was stopped externally (e.g., via SIGUSR1). Check ~/.qwen/cpu-profiles/ for the output.',
            );
      if (executionMode === 'interactive') {
        context.ui.addItem({ type: 'info', text: infoMsg }, Date.now());
        return;
      }
      return { type: 'message', messageType: 'info', content: infoMsg };
    }
    if (executionMode === 'interactive') {
      context.ui.addItem({ type: 'error', text: stopResult.error }, Date.now());
      return;
    }
    return { type: 'message', messageType: 'error', content: stopResult.error };
  }

  const successMsg = `${t('CPU profile written:')} ${stopResult.filePath}\n${t('Open in Chrome DevTools → Performance tab → Load profile')}`;
  if (executionMode === 'interactive') {
    context.ui.addItem({ type: 'info', text: successMsg }, Date.now());
    return;
  }
  return { type: 'message', messageType: 'info', content: successMsg };
}

// 【補足】`/doctor rollback` の action。スタンドアロン版（npm ではなく単体配布物としてインストールしたもの）
// だけが対象で、rollbackStandaloneUpdate()（packages/cli/src/ui/standalone-update.ts）で 1 つ前の版に戻す。
// Windows では実行中のファイルを置き換えられないため、手動でのリネーム手順を案内するだけにしている【推測】。
function rollbackDoctorAction(context: CommandContext) {
  const installInfo = getInstallationInfo(process.cwd(), false);
  if (!installInfo.isStandalone || !installInfo.standaloneDir) {
    const msg = t('Rollback is only available for standalone installations.');
    if (context.executionMode === 'interactive') {
      context.ui.addItem({ type: 'info', text: msg }, Date.now());
      return;
    }
    return {
      type: 'message' as const,
      messageType: 'info' as const,
      content: msg,
    };
  }

  if (process.platform === 'win32') {
    const winMsg = t(
      'Rollback on Windows requires manual intervention. Rename qwen-code.old to qwen-code in your installation directory.',
    );
    if (context.executionMode === 'interactive') {
      context.ui.addItem({ type: 'info', text: winMsg }, Date.now());
      return;
    }
    return {
      type: 'message' as const,
      messageType: 'info' as const,
      content: winMsg,
    };
  }

  const result = rollbackStandaloneUpdate(installInfo.standaloneDir);
  let msg: string;
  let messageType: 'info' | 'error';
  if (result.ok) {
    msg = t(
      'Rollback successful. Restart your terminal to use the previous version.',
    );
    messageType = 'info';
  } else {
    msg = `${t('Rollback failed:')} ${result.detail}`;
    messageType = 'error';
  }

  if (context.executionMode === 'interactive') {
    context.ui.addItem({ type: messageType, text: msg }, Date.now());
    return;
  }
  return {
    type: 'message' as const,
    messageType: messageType as 'info' | 'error',
    content: msg,
  };
}
