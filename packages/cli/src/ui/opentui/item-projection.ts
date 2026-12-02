/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Text projection of the "special" ink command history items (audit 01
 * G-1/2/3/12/14/17): the ink TUI renders them through dedicated components
 * (AboutBox, ToolsList, ModelStatsDisplay, CompressionMessage, …); the
 * OpenTUI transcript speaks plain text, so each item is folded into the same
 * lines those components print, without re-implementing the components.
 *
 * Items whose ink components read runtime state (model/tool/skill stats from
 * `uiTelemetryService`, extensions from `config.getExtensions()`, MCP server
 * status from the core status registry, quit summary from session stats)
 * receive that state through `ItemProjectionContext` — the command host
 * supplies it when projecting.
 *
 * 日本語
 * ink のコマンド履歴のうち「特殊な」アイテムのテキスト投影（監査 01 G-1/2/3/12/14/17）。ink TUI はそれらを
 * 専用コンポーネント（AboutBox, ToolsList, ModelStatsDisplay, CompressionMessage など）で描画するが、
 * OpenTUI のトランスクリプトはプレーンテキストを扱うので、各アイテムをそれらのコンポーネントが出力するのと
 * 同じ行に畳み込む。コンポーネント自体は再実装しない。
 *
 * ink のコンポーネントが実行時の状態を読むアイテム（`uiTelemetryService` のモデル/ツール/スキル統計、
 * `config.getExtensions()` の拡張機能、コアのステータスレジストリの MCP サーバー状態、セッション統計の終了サマリー）は、
 * `ItemProjectionContext` 経由でその状態を受け取る — 投影時にコマンドホストが供給する。
 */

// 【補足】このファイルの役割: ink 版 UI の履歴アイテム（HistoryItem、packages/cli/src/ui/types.ts）を、
// OpenTUI のトランスクリプトが扱うストリームイベント（OpenTuiStreamEvent、./event-adapter.ts）へ変換する。
// - projectXxx(): 個々の特殊アイテム（/about, /stats, /mcp, /context など）をプレーンテキストに整形する。
// - projectSpecialItemText(): アイテム種別ごとに上記へ振り分ける。
// - projectItemToStreamEvent(): コマンドが記録した 1 件の履歴アイテムを 1 件のイベントに変換する
//   （opentui-host.ts の addItem 相当処理、opentui-app-shell.tsx から呼ばれる）。
// - projectHistoryToStreamEvents(): 保存済み履歴全体をイベント列として再生（replay）する
//   （resume-session.ts、session-switch.ts、start-opentui-ui.tsx、commands-context.ts から呼ばれる）。
// 文字列フォーマットは ink 側コンポーネントと「表示上の同等性（parity）」を保つことが最優先で、
// 各関数の JSDoc の "Parity of X" は対応する ink コンポーネント名を示す。

import {
  CompressionStatus,
  findProviderByCredentials,
  getExtensionDisplayName,
  getMCPServerStatus,
  MCPServerStatus,
  resolveMetadataKey,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core';
import type {
  Config,
  SessionMetrics,
  SkillLevel,
} from '@qwen-code/qwen-code-core';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import { isCollapsibleTool } from '../utils/tool-group-summary.js';
import { ToolCallStatus } from '../types.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import {
  formatStopHookLoopText,
  formatUserPromptSubmitBlocked,
  formatToolArgs,
  toolResultEvent,
} from './event-adapter.js';
import { flattenModelsBySource } from '../utils/modelsBySource.js';
import {
  billableOutputTokens,
  calculateCost,
} from '../../utils/costCalculator.js';
import { computeSessionStats } from '../utils/computeStats.js';
import { formatDuration } from '../utils/formatters.js';
import { levelLabel } from '../utils/skill-level-label.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import { redactProxy } from '../systemInfoFields.js';
import { formatInlineImageOverflow } from '../utils/inline-image-parts.js';
import { isSyntheticHistoryItem } from '../utils/historyUtils.js';

/** Runtime state the host supplies for items that read it in ink. （ink では実行時状態を読むアイテムのために、ホストが供給する実行時状態） */
export interface ItemProjectionContext {
  config?: Config | null;
  stats?: SessionStatsState;
  /** Merged settings (model pricing, …) — ink reads these via useSettings. （マージ済み設定（モデル料金など）。ink は useSettings で読む） */
  settings?: LoadedSettings;
  /** Live extension update states (ExtensionsList's context data). （拡張機能の現在の更新状態（ExtensionsList のコンテキストデータ）） */
  extensionsUpdateState?: Map<string, unknown>;
}

// 【補足】トークン数を 1.2k / 3.4m のような短縮表記にする。
function fmtTokensShort(n: number): string {
  // 999,950 rounds to 1000.0k, so it belongs in the next unit.
  // 999,950 は 1000.0k に丸められるので、次の単位（m）で表示すべきである。
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}m`;
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

// 【補足】割合を小数 1 桁の文字列で返す（分母 0 なら '0.0'、100% 超は '>100'）。
function pct(part: number, whole: number): string {
  if (whole <= 0) return '0.0';
  const p = (part / whole) * 100;
  return p > 100 ? '>100' : p.toFixed(1);
}

/** Parity of AboutBox (systemInfo fields; empty values skipped). （AboutBox と同等の出力（systemInfo のフィールド。空の値は省略）） */
export function projectAbout(systemInfo: Record<string, unknown>): string {
  const lines: string[] = ['Status'];
  const addField = (label: string, value: string) => {
    if (value) lines.push(`${label}: ${value}`);
  };
  const cliVersion = String(systemInfo['cliVersion'] ?? '');
  const gitCommit = systemInfo['gitCommit'];
  addField(
    'Qwen Code',
    cliVersion + (gitCommit ? ` (${String(gitCommit)})` : ''),
  );
  const nodeVersion = String(systemInfo['nodeVersion'] ?? '');
  const npmVersion = String(systemInfo['npmVersion'] ?? '');
  addField(
    'Runtime',
    [
      nodeVersion ? `Node.js ${nodeVersion}` : '',
      npmVersion ? `npm ${npmVersion}` : '',
    ]
      .filter(Boolean)
      .join(' / '),
  );
  addField('IDE Client', String(systemInfo['ideClient'] ?? ''));
  const lspStatus = systemInfo['lspStatus'];
  if (lspStatus !== undefined) addField('LSP', String(lspStatus));
  addField(
    'OS',
    [
      String(systemInfo['osPlatform'] ?? ''),
      String(systemInfo['osArch'] ?? ''),
      systemInfo['osRelease'] ? `(${String(systemInfo['osRelease'])})` : '',
    ]
      .filter(Boolean)
      .join(' '),
  );
  const selectedAuthType = String(systemInfo['selectedAuthType'] ?? '');
  const baseUrl = systemInfo['baseUrl'] as string | undefined;
  const apiKeyEnvKey = systemInfo['apiKeyEnvKey'] as string | undefined;
  // 【補足】認証方式の表示名を決める: サブスクリプション → 既知プロバイダー（baseUrl と API キー環境変数名から特定）
  // → OAuth → それ以外は "API Key - <種別>" の順で判定する。
  let authLabel = '';
  if (selectedAuthType) {
    const matched = findProviderByCredentials(baseUrl, apiKeyEnvKey);
    if (selectedAuthType === 'qwen-subscription') {
      authLabel = 'Qwen Subscription';
    } else if (matched && resolveMetadataKey(matched) && matched.label) {
      authLabel = matched.label;
    } else if (
      selectedAuthType.startsWith('oauth') ||
      selectedAuthType === 'qwen-oauth'
    ) {
      authLabel = 'Qwen OAuth';
    } else {
      authLabel = `API Key - ${selectedAuthType}`;
    }
  }
  addField('Auth', authLabel);
  const isOAuth =
    authLabel === 'Qwen OAuth' || authLabel.startsWith('Qwen OAuth');
  // ink's formatBaseUrl hides the line unless BOTH the auth type and the
  // base URL are present (systemInfoFields.ts).
  // ink の formatBaseUrl は、認証種別と base URL の「両方」がある場合以外はこの行を隠す（systemInfoFields.ts）。
  if (!isOAuth && selectedAuthType && baseUrl) {
    addField('Base URL', baseUrl);
  }
  const modelVersion = String(systemInfo['modelVersion'] ?? '');
  addField('Model', modelVersion);
  addField('Fast Model', String(systemInfo['fastModel'] ?? '') || modelVersion);
  addField('Agent Loop', String(systemInfo['agentLoop'] ?? ''));
  addField('Session ID', String(systemInfo['sessionId'] ?? ''));
  addField('Sandbox', String(systemInfo['sandboxEnv'] ?? ''));
  const proxy = systemInfo['proxy'] as string | undefined;
  // 【補足】プロキシ URL に含まれうる認証情報（user:pass@）は redactProxy で伏せ字にしてから表示する。
  if (proxy) {
    addField('Proxy', redactProxy(proxy));
  } else {
    addField('Proxy', 'no proxy');
  }
  addField('Memory Usage', String(systemInfo['memoryUsage'] ?? ''));
  return lines.join('\n');
}

/** Parity of views/ToolsList. （views/ToolsList と同等の出力） */
export function projectToolsList(
  tools: ReadonlyArray<{
    name: string;
    displayName?: string;
    description?: string;
  }>,
  showDescriptions: boolean,
): string {
  const lines = ['Available Qwen Code CLI tools:', ''];
  if (tools.length === 0) {
    lines.push(' No tools available');
    return lines.join('\n');
  }
  for (const tool of tools) {
    lines.push(
      ` - ${tool.displayName ?? tool.name}${
        showDescriptions ? ` (${tool.name})` : ''
      }`,
    );
    // ink renders each tool's description under its name when
    // showDescriptions is on (views/ToolsList's MarkdownDisplay row).
    // showDescriptions が有効なとき、ink は各ツールの説明をその名前の下に描画する（views/ToolsList の MarkdownDisplay 行）。
    if (showDescriptions && tool.description?.trim()) {
      lines.push(`   ${tool.description.trim()}`);
    }
  }
  return lines.join('\n');
}

/** Parity of views/SkillsList. （views/SkillsList と同等の出力） */
export function projectSkillsList(
  skills: ReadonlyArray<{
    name: string;
    description?: string;
    level?: SkillLevel;
  }>,
): string {
  const lines = ['Available skills:', ''];
  if (skills.length === 0) {
    lines.push(' No skills available');
    return lines.join('\n');
  }
  // ink's SkillsList truncate keeps the total length at n (slice to n-1
  // plus the ellipsis), not n+1 — the description column must not shift.
  // ink の SkillsList の truncate は全長を n に保つ（n-1 文字に切って省略記号を足す）。n+1 ではない —
  // 説明の列がずれてはならないため。
  const truncate = (s: string, n: number) =>
    s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s;
  for (const skill of skills) {
    if (skill.description) {
      const name = truncate(skill.name, 24).padEnd(24);
      lines.push(
        ` - ${name} ${truncate(skill.description, 80)}${
          skill.level ? ` (${levelLabel(skill.level)})` : ''
        }`,
      );
    } else {
      lines.push(` - ${skill.name}`);
    }
  }
  return lines.join('\n');
}

// 【補足】モデル（とソース）ごとに平坦化した統計 1 行分。flattenModelsBySource（../utils/modelsBySource.ts）の結果を
// このファイルで使う形に詰め替えたもの。
interface FlatModelEntry {
  billableOutputTokens?: number;
  /** Structured key (raw model name + optional `::source` suffix). （構造化キー: 生のモデル名 + 任意の `::source` 接尾辞） */
  key: string;
  label: string;
  metrics: {
    api: { totalRequests: number; totalErrors: number; totalLatencyMs: number };
    tokens: {
      total: number;
      prompt: number;
      cached: number;
      thoughts: number;
      candidates: number;
    };
  };
}

/** Active-model rows; `flattenModelsBySource` already labels + filters. （利用されたモデルの行。ラベル付けと絞り込みは `flattenModelsBySource` が済ませている） */
function flattenActiveModels(metrics: SessionMetrics): FlatModelEntry[] {
  return flattenModelsBySource(
    metrics.models,
    metrics.billableOutputTokens,
  ).map((entry) => ({
    billableOutputTokens: entry.billableOutputTokens,
    key: entry.key,
    label: entry.label,
    metrics: entry.metrics as FlatModelEntry['metrics'],
  }));
}

/** Per-entry cost: ink looks pricing up under the RAW model name from the
 * structured key (ModelStatsDisplay getModelName); the display label is
 * normalized and may carry a ` (source)` suffix that never matches.
 * （エントリーごとの費用。ink は構造化キーの「生の」モデル名で料金を引く（ModelStatsDisplay の getModelName）。
 * 表示ラベルは正規化されており、決して一致しない ` (source)` 接尾辞が付くことがあるため使わない） */
// 【補足】料金表に該当モデルが無ければ calculateCost は null を返し、表示側で 'N/A' になる。
function entryCost(
  entry: FlatModelEntry,
  modelPricing?: Record<string, unknown>,
): number | null {
  return calculateCost({
    inputTokens: entry.metrics.tokens.prompt,
    outputTokens:
      entry.billableOutputTokens ?? billableOutputTokens(entry.metrics.tokens),
    pricing: (modelPricing ?? {})[entry.key.split('::')[0]] as Parameters<
      typeof calculateCost
    >[0]['pricing'],
  });
}

/** Parity of ModelStatsDisplay (reads uiTelemetryService, not the item). （ModelStatsDisplay と同等の出力（アイテムではなく uiTelemetryService を読む）） */
export function projectModelStats(
  metrics: SessionMetrics,
  modelPricing?: Record<string, unknown>,
): string {
  const entries = flattenActiveModels(metrics);
  if (entries.length === 0) {
    return 'No API calls have been made in this session.';
  }
  // ink's ModelStatsDisplay renders one column per (model, source) entry
  // with per-model values and N/A for unpriced models; collapsing entries
  // into one set of session totals describes neither model, dilutes the
  // failing model's error rate, and silently excludes unpriced models from
  // a single Estimated figure.
  //
  // 日本語
  // ink の ModelStatsDisplay は（モデル, ソース）のエントリーごとに 1 列を描画し、値はモデル単位、料金未設定の
  // モデルは N/A とする。エントリーをセッション合計 1 組にまとめると、どのモデルも正しく表せず、失敗したモデルの
  // エラー率が薄まり、料金未設定のモデルが 1 つの Estimated 値から黙って除外されてしまう。
  const hasPricing = entries.some(
    (entry) => entryCost(entry, modelPricing) != null,
  );
  const lines = ['Model Stats For Nerds', ''];
  for (const entry of entries) {
    const m = entry.metrics;
    lines.push(entry.label);
    lines.push('API');
    lines.push(`Requests ${m.api.totalRequests.toLocaleString()}`);
    lines.push(
      `Errors ${m.api.totalErrors.toLocaleString()} (${m.api.totalRequests > 0 ? ((m.api.totalErrors / m.api.totalRequests) * 100).toFixed(1) : '0.0'}%)`,
    );
    lines.push(
      `Avg Latency ${m.api.totalRequests > 0 ? formatDuration(m.api.totalLatencyMs / m.api.totalRequests) : '0s'}`,
    );
    lines.push('Tokens');
    lines.push(`Total ${m.tokens.total.toLocaleString()}`);
    lines.push(` ↳ Prompt ${m.tokens.prompt.toLocaleString()}`);
    if (m.tokens.cached > 0) {
      lines.push(
        ` ↳ Cached ${m.tokens.cached.toLocaleString()} (${pct(m.tokens.cached, m.tokens.prompt)}%)`,
      );
    }
    if (m.tokens.thoughts > 0) {
      lines.push(` ↳ Thoughts ${m.tokens.thoughts.toLocaleString()}`);
    }
    lines.push(` ↳ Output ${m.tokens.candidates.toLocaleString()}`);
    if (hasPricing) {
      const cost = entryCost(entry, modelPricing);
      lines.push('Cost');
      lines.push(`Estimated ${cost != null ? `$${cost.toFixed(4)}` : 'N/A'}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

/** Parity of ToolStatsDisplay. （ToolStatsDisplay と同等の出力） */
export function projectToolStats(metrics: SessionMetrics): string {
  const byName = metrics.tools?.byName ?? {};
  const active = Object.entries(byName).filter(
    ([, stats]) => (stats as { count?: number }).count! > 0,
  );
  if (active.length === 0) {
    return 'No tool calls have been made in this session.';
  }
  const lines = [
    'Tool Stats For Nerds',
    '',
    'Tool Name Calls Success Rate Avg Duration',
    '---------------------------------------------------------------',
  ];
  for (const [name, raw] of active) {
    const stats = raw as {
      count: number;
      success: number;
      durationMs: number;
    };
    lines.push(
      `${name} ${stats.count} ${((stats.success / stats.count) * 100).toFixed(1)}% ${formatDuration(stats.durationMs / stats.count)}`,
    );
  }
  // 【補足】ツール実行の確認ダイアログでのユーザー判断（承認/拒否/修正）を全ツール分集計する。
  let accept = 0;
  let reject = 0;
  let modify = 0;
  for (const raw of Object.values(byName)) {
    const decisions = (raw as { decisions?: Record<string, number> }).decisions;
    accept += decisions?.['accept'] ?? 0;
    reject += decisions?.['reject'] ?? 0;
    modify += decisions?.['modify'] ?? 0;
  }
  const totalReviewed = accept + reject + modify;
  lines.push('');
  lines.push('User Decision Summary');
  lines.push(`Total Reviewed Suggestions: ${totalReviewed}`);
  lines.push(` » Accepted: ${accept}`);
  lines.push(` » Rejected: ${reject}`);
  lines.push(` » Modified: ${modify}`);
  lines.push('');
  lines.push(
    ` Overall Agreement Rate: ${
      totalReviewed > 0
        ? `${((accept / totalReviewed) * 100).toFixed(1)}%`
        : '--'
    }`,
  );
  return lines.join('\n');
}

/** Parity of SkillStatsDisplay. （SkillStatsDisplay と同等の出力） */
export function projectSkillStats(metrics: SessionMetrics): string {
  const skills = metrics.skills ?? { byName: {} };
  const byName = (skills as { byName?: Record<string, unknown> }).byName ?? {};
  const active = Object.entries(byName)
    .filter(([, stats]) => (stats as { count?: number }).count! > 0)
    .sort(
      (a, b) =>
        (b[1] as { count: number }).count - (a[1] as { count: number }).count,
    );
  if (active.length === 0) {
    return 'No skill calls have been made in this session.';
  }
  const lines = [
    'Skill Stats For Nerds',
    '',
    'Skill Name Calls OK Fail Success Rate',
    '-----------------------------------------------------------------------',
  ];
  for (const [name, raw] of active) {
    const stats = raw as { count: number; success: number; fail: number };
    lines.push(
      `${name} ${stats.count} ${stats.success} ${stats.fail} ${((stats.success / stats.count) * 100).toFixed(1)}%`,
    );
  }
  return lines.join('\n');
}

/** Parity of messages/SummaryMessage. （messages/SummaryMessage と同等の出力） */
export function projectSummary(summary: {
  isPending?: boolean;
  stage?: string;
  filePath?: string;
}): string {
  if (summary.isPending) {
    switch (summary.stage) {
      case 'generating':
        return 'Generating project summary...';
      case 'saving':
        return 'Saving project summary...';
      default:
        return 'Processing summary...';
    }
  }
  return `Project summary generated and saved successfully!${
    summary.filePath ? ` Saved to: ${summary.filePath}` : ''
  }`;
}

/** Parity of messages/InsightProgressMessage. （messages/InsightProgressMessage と同等の出力） */
export function projectInsightProgress(progress: {
  stage: string;
  progress: number;
  detail?: string;
  isComplete?: boolean;
  error?: string;
}): string {
  if (progress.error) {
    return `✕ ${progress.stage}\n${progress.error}`;
  }
  if (progress.isComplete) return `✓ ${progress.stage}`;
  // 【補足】幅 30 文字のテキストのプログレスバーを █（済）と ░（未）で描く。
  const filled = Math.round((progress.progress / 100) * 30);
  const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, 30 - filled));
  return `${bar} ${progress.stage}${progress.detail ? ` (${progress.detail})` : ''}`;
}

/** Parity of views/ContextUsage. （views/ContextUsage と同等の出力） */
export function projectContextUsage(item: Record<string, unknown>): string {
  const modelName = String(item['modelName'] ?? '');
  const totalTokens = Number(item['totalTokens'] ?? 0);
  const windowSize = Number(item['contextWindowSize'] ?? 0);
  const breakdown = (item['breakdown'] ?? {}) as Record<string, unknown>;
  const isEstimated = Boolean(item['isEstimated']);
  const showDetails = Boolean(item['showDetails']);
  // 【補足】/context コマンドの表示。コンテキストウィンドウ（モデルが一度に扱えるトークン上限）のうち、
  // システムプロンプト・ツール定義・メモリファイル・会話などが何トークンを占めているかを内訳表示する。
  // totalTokens はプロバイダー（API）が報告した使用量で、0 以下ならまだ API 応答が無くローカル推定値のみ。
  const lines = ['Context Usage', ''];
  if (totalTokens <= 0) {
    // Parity of views/ContextUsage: an estimated history changes the captions.
    // views/ContextUsage と同等: 推定値の履歴の場合は見出し文言が変わる。
    if (Number(breakdown['messages'] ?? 0) > 0) {
      lines.push(
        'No provider usage yet. These are local estimates, including the conversation.',
      );
      lines.push('Estimated usage, including the conversation');
    } else {
      lines.push('No API response yet. Send a message to see actual usage.');
      lines.push('Estimated pre-conversation overhead');
    }
  }
  lines.push(
    `Model: ${modelName} Context window: ${fmtTokensShort(windowSize)} tokens`,
  );
  if (totalTokens > 0) {
    if (isEstimated) {
      lines.push('Token usage is estimated until provider usage is received.');
    }
    const free = Number(breakdown['freeSpace'] ?? 0);
    const buffer = Number(breakdown['autocompactBuffer'] ?? 0);
    lines.push('');
    lines.push(
      `█ Used ${fmtTokensShort(totalTokens)} tokens (${pct(totalTokens, windowSize)}%)`,
    );
    const cached = Number(breakdown['cachedTokens'] ?? 0);
    if (cached > 0) {
      lines.push(
        `█ Cached prefix ${fmtTokensShort(cached)} tokens (${pct(cached, windowSize)}%)`,
      );
    }
    lines.push(
      `░ Free ${fmtTokensShort(free)} tokens (${pct(free, windowSize)}%)`,
    );
    lines.push(
      `▒ Autocompact buffer ${fmtTokensShort(buffer)} tokens (${pct(buffer, windowSize)}%)`,
    );
  }
  lines.push('');
  // Parity of views/ContextUsage: without a provider total the estimate
  // caption above already heads these rows (#12606).
  // views/ContextUsage と同等: プロバイダーの合計が無い場合は、上の推定値の見出しがすでにこれらの行の見出しになっている（#12606）。
  if (totalTokens > 0) {
    lines.push('Usage by category');
  }
  const categories: Array<[string, string]> = [
    ['System prompt', 'systemPrompt'],
    ['Built-in tools', 'builtinTools'],
    ['MCP tools', 'mcpTools'],
    // 【補足】instructionFiles（QWEN.md などの指示ファイル）が内訳にある新形式では、memoryFiles は
    // 「Auto memory」として別扱いになる。古い形式では memoryFiles を「Memory files」と表示する。
    ...(breakdown['instructionFiles'] === undefined
      ? []
      : ([['Instruction files', 'instructionFiles']] as Array<
          [string, string]
        >)),
    [
      breakdown['instructionFiles'] === undefined
        ? 'Memory files'
        : 'Auto memory',
      'memoryFiles',
    ],
    ['Skills', 'skills'],
    ['Startup context', 'startupContext'],
  ];
  for (const [label, key] of categories) {
    const value = Number(breakdown[key] ?? 0);
    if ((key === 'mcpTools' || key === 'startupContext') && value <= 0) {
      continue;
    }
    lines.push(
      `█ ${label} ${fmtTokensShort(value)} tokens (${pct(value, windowSize)}%)`,
    );
  }
  const messages = Number(breakdown['messages'] ?? 0);
  if (totalTokens > 0 || messages > 0) {
    lines.push(
      `█ Messages ${fmtTokensShort(messages)} tokens (${pct(messages, windowSize)}%)`,
    );
  }
  // Three-tier compaction ladder — ink renders it whenever thresholds +
  // currentTier are present (even while usage is still estimated).
  // 3 段階のコンパクション（compaction、会話履歴の圧縮）しきい値 — ink は thresholds と currentTier が
  // あれば（使用量がまだ推定値でも）これを描画する。
  // 【補足】warn → auto（自動圧縮）→ hard（強制）の順に厳しくなり、現在の段階に ▶ を付ける。
  const thresholds = breakdown['thresholds'] as
    | { effectiveWindow: number; warn: number; auto: number; hard: number }
    | undefined;
  const currentTier = breakdown['currentTier'] as string | undefined;
  if (thresholds && currentTier) {
    lines.push('');
    lines.push('Compaction thresholds');
    const tierRows: Array<[string, number, string]> = [
      ['Effective window', thresholds.effectiveWindow, ''],
      ['Warn threshold', thresholds.warn, 'warn'],
      ['Auto threshold', thresholds.auto, 'auto'],
      ['Hard threshold', thresholds.hard, 'hard'],
    ];
    for (const [label, tokens, tier] of tierRows) {
      const marker = tier && currentTier === tier ? '▶' : ' ';
      lines.push(`${marker} ${label} ${fmtTokensShort(tokens)} tokens`);
    }
    lines.push(`  Current tier ${currentTier}`);
  }
  if (showDetails) {
    const byTokens = (a: { tokens: number }, b: { tokens: number }) =>
      b.tokens - a.tokens;
    const detail = (
      title: string,
      entries: ReadonlyArray<{ name: string; tokens: number }>,
    ): void => {
      if (entries.length === 0) return;
      lines.push('');
      lines.push(title);
      for (const entry of entries) {
        const name =
          entry.name.length > 30 ? `${entry.name.slice(0, 29)}…` : entry.name;
        lines.push(
          `  └ ${name.padEnd(30)} ${fmtTokensShort(entry.tokens)} tokens`,
        );
      }
    };
    detail(
      'Built-in tools',
      [
        ...((item['builtinTools'] ?? []) as Array<{
          name: string;
          tokens: number;
        }>),
      ].sort(byTokens),
    );
    detail(
      'MCP tools',
      [
        ...((item['mcpTools'] ?? []) as Array<{
          name: string;
          tokens: number;
        }>),
      ].sort(byTokens),
    );
    detail(
      'Instruction files',
      (
        (item['instructionFiles'] ?? []) as Array<{
          path: string;
          tokens: number;
        }>
      )
        .map((file) => ({ name: file.path, tokens: file.tokens }))
        .sort(byTokens),
    );
    detail(
      breakdown['instructionFiles'] === undefined
        ? 'Memory files'
        : 'Auto memory',
      // The producer emits ContextMemoryDetail ({ path, tokens }); map to
      // the name field detail() renders.
      // 生成側は ContextMemoryDetail（{ path, tokens }）を出すので、detail() が描画する name フィールドに写像する。
      [
        ...((item['memoryFiles'] ?? []) as Array<{
          path: string;
          tokens: number;
        }>),
      ]
        .map((file) => ({ name: file.path, tokens: file.tokens }))
        .sort(byTokens),
    );
    const skills = [
      ...((item['skills'] ?? []) as Array<{
        name: string;
        tokens: number;
        loaded?: boolean;
        bodyTokens?: number;
      }>),
    ];
    // Loaded skills first, then by total (listing + body) token cost.
    // 読み込み済みのスキルを先に、その後は合計（一覧 + 本文）のトークンコストの降順。
    skills.sort((a, b) => {
      if (!a.loaded !== !b.loaded) return a.loaded ? -1 : 1;
      const aTotal = a.tokens + (a.bodyTokens ?? 0);
      const bTotal = b.tokens + (b.bodyTokens ?? 0);
      return bTotal - aTotal;
    });
    if (skills.length > 0) {
      lines.push('');
      lines.push('Skills');
      for (const skill of skills) {
        const name =
          skill.name.length > 30 ? `${skill.name.slice(0, 29)}…` : skill.name;
        const suffix = skill.loaded
          ? ` (+${fmtTokensShort(skill.bodyTokens ?? 0)} body)`
          : '';
        lines.push(
          `  ${skill.loaded ? '*' : ' '} ${name.padEnd(28)} ${fmtTokensShort(skill.tokens)} tokens${suffix}`,
        );
      }
    }
  } else {
    lines.push('');
    lines.push('Run /context detail for per-item breakdown.');
  }
  return lines.join('\n');
}

/** Parity of views/DoctorReport. （views/DoctorReport と同等の出力） */
export function projectDoctor(
  checks: ReadonlyArray<{
    category: string;
    name: string;
    status: 'pass' | 'warn' | 'fail';
    message: string;
    detail?: string;
  }>,
  summary: { pass: number; warn: number; fail: number },
): string {
  const lines = ['Doctor Report', ''];
  // 【補足】カテゴリーを初出順に集めてから、カテゴリーごとにチェック結果をまとめて出力する。
  const categories: string[] = [];
  for (const check of checks) {
    if (!categories.includes(check.category)) categories.push(check.category);
  }
  const icon = (status: string) =>
    status === 'pass' ? '✓' : status === 'warn' ? '⚠' : '✗';
  for (const category of categories) {
    lines.push(category);
    for (const check of checks.filter((c) => c.category === category)) {
      lines.push(` ${icon(check.status)} ${check.name}: ${check.message}`);
      if (check.detail) lines.push(`     -> ${check.detail}`);
    }
    lines.push('');
  }
  lines.push(
    `-- ${summary.pass} passed, ${summary.warn} warnings, ${summary.fail} failures`,
  );
  return lines.join('\n');
}

/** Parity of views/McpStatus (server status read from the core registry). （views/McpStatus と同等の出力（サーバー状態はコアのレジストリから読む）） */
export function projectMcpStatus(item: Record<string, unknown>): string {
  // 【補足】/mcp コマンドの表示。MCP（Model Context Protocol）サーバーごとに接続状態・提供ツール・プロンプトを並べる。
  // アイテムは Record<string, unknown> として受け取り、各フィールドを `as` で型アサーションしている
  // （`as` は実行時チェックを伴わない型の主張で、Java のキャストと違い ClassCastException は起きない）。
  const servers = (item['servers'] ?? {}) as Record<
    string,
    { description?: string; extensionName?: string }
  >;
  const tools = (item['tools'] ?? []) as Array<{
    serverName: string;
    name: string;
    description?: string;
    schema?: { parametersJsonSchema?: unknown; parameters?: unknown };
  }>;
  const prompts = (item['prompts'] ?? []) as Array<{
    serverName: string;
    name: string;
  }>;
  const authStatus = (item['authStatus'] ?? {}) as Record<string, string>;
  const blocked = (item['blockedServers'] ?? []) as Array<{
    name: string;
    extensionName?: string;
  }>;
  const showDescriptions = Boolean(item['showDescriptions']);
  const showSchema = Boolean(item['showSchema']);
  const showTips = Boolean(item['showTips']);
  const discoveryInProgress = Boolean(item['discoveryInProgress']);
  const connecting = (item['connectingServers'] ?? []) as string[];
  if (Object.keys(servers).length === 0 && blocked.length === 0) {
    return 'No MCP servers configured.';
  }
  const lines: string[] = [];
  if (discoveryInProgress) {
    lines.push(
      `◌ MCP servers are starting up (${connecting.length} initializing)...`,
    );
    lines.push(
      'Note: First startup may take longer. Tool availability will update automatically.',
    );
    lines.push('');
  }
  lines.push('Configured MCP servers:');
  lines.push('');
  const authSuffix = (name: string): string => {
    switch (authStatus[name]) {
      case 'authenticated':
        return ' (OAuth)';
      case 'expired':
        return ' (OAuth expired)';
      case 'unauthenticated':
        return ' (OAuth not authenticated)';
      default:
        return '';
    }
  };
  for (const [name, serverConfig] of Object.entries(servers)) {
    const serverTools = tools.filter((tool) => tool.serverName === name);
    const serverPrompts = prompts.filter((p) => p.serverName === name);
    const from = serverConfig.extensionName
      ? ` (from ${serverConfig.extensionName})`
      : '';
    let status = getMCPServerStatus(name);
    if (
      status === MCPServerStatus.DISCONNECTED &&
      // ink upgrades on cached tools OR cached prompts (hasCachedItems):
      // saved transcripts replay these, so reachability must not flip them
      // to Disconnected.
      // ink はキャッシュ済みツール「または」キャッシュ済みプロンプトがあれば昇格させる（hasCachedItems）。
      // 保存済みトランスクリプトはこれらを再生するので、到達可能性によって Disconnected に反転させてはならない。
      (serverTools.length > 0 || serverPrompts.length > 0)
    ) {
      // ink renders cached-item servers as connected
      // ink はキャッシュ済みアイテムを持つサーバーを接続済みとして描画する
      status = MCPServerStatus.CONNECTED;
    }
    if (status === MCPServerStatus.CONNECTING) {
      lines.push(
        `◐ ${name}${from} - Starting... (first startup may take longer)${authSuffix(name)}`,
      );
      lines.push(' (tools and prompts will appear when ready)');
    } else if (status === MCPServerStatus.CONNECTED) {
      const parts: string[] = [];
      if (serverTools.length > 0) {
        parts.push(
          `${serverTools.length} ${serverTools.length === 1 ? 'tool' : 'tools'}`,
        );
      }
      if (serverPrompts.length > 0) {
        parts.push(
          `${serverPrompts.length} ${serverPrompts.length === 1 ? 'prompt' : 'prompts'}`,
        );
      }
      lines.push(
        `● ${name}${from} - Ready${parts.length > 0 ? ` (${parts.join(', ')})` : ''}${authSuffix(name)}`,
      );
    } else {
      lines.push(`● ${name}${from} - Disconnected${authSuffix(name)}`);
      if (serverTools.length > 0) {
        lines.push(`(${serverTools.length} tools cached)`);
      }
    }
    if (showDescriptions && serverConfig.description) {
      lines.push(serverConfig.description.trim());
    }
    if (serverTools.length > 0) {
      lines.push(' Tools:');
      for (const tool of serverTools) {
        lines.push(` - ${tool.name}`);
        if (showDescriptions && tool.description) {
          lines.push(`   ${tool.description.trim()}`);
        }
        // ink's /mcp schema view prints the parameter JSON under each tool.
        // ink の /mcp schema 表示は、各ツールの下に引数の JSON スキーマを出力する。
        const schemaContent =
          showSchema &&
          tool.schema &&
          (tool.schema.parametersJsonSchema || tool.schema.parameters)
            ? JSON.stringify(
                tool.schema.parametersJsonSchema ?? tool.schema.parameters,
                null,
                2,
              )
            : null;
        if (schemaContent) {
          lines.push('     Parameters:');
          for (const line of schemaContent.split('\n')) {
            lines.push(`     ${line}`);
          }
        }
      }
    }
    if (serverPrompts.length > 0) {
      lines.push(' Prompts:');
      for (const prompt of serverPrompts) {
        lines.push(` - ${prompt.name}`);
      }
    }
    lines.push('');
  }
  for (const server of blocked) {
    const from = server.extensionName ? ` (from ${server.extensionName})` : '';
    lines.push(`● ${server.name}${from} - Blocked`);
  }
  if (showTips) {
    lines.push('');
    lines.push('★ Tips:');
    lines.push('  - Use /mcp desc to show server and tool descriptions');
    lines.push('  - Use /mcp schema to show tool parameter schemas');
    lines.push('  - Use /mcp nodesc to hide descriptions');
    lines.push('  - Use /mcp to authenticate with OAuth-enabled servers');
    lines.push('  - Press Ctrl+T to toggle tool descriptions on/off');
  }
  return lines.join('\n').trimEnd();
}

/** Parity of views/ExtensionsList (reads config.getExtensions()). （views/ExtensionsList と同等の出力（config.getExtensions() を読む）） */
export function projectExtensionsList(
  config: Config | null | undefined,
  extensionsUpdateState: Map<string, unknown> | undefined,
): string {
  const extensions = config?.getExtensions?.() ?? [];
  if (extensions.length === 0) return 'No extensions installed.';
  const lines = ['Installed extensions:', ''];
  for (const extension of extensions) {
    const displayName = getExtensionDisplayName(
      extension,
      // getCurrentLanguage is i18n-internal; the list itself is hardcoded
      // English in ink, so the default locale resolution is fine here.
      // getCurrentLanguage は i18n の内部関数。一覧自体は ink でも英語固定なので、ここでは既定のロケール解決で問題ない。
      'en',
    );
    const stateText =
      (extensionsUpdateState?.get(extension.name) as string | undefined) ??
      'unknown state';
    lines.push(
      ` ${displayName} (v${extension.version}) - ${
        extension.isActive ? 'active' : 'disabled'
      } (${stateText})`,
    );
    if (extension.resolvedSettings && extension.resolvedSettings.length > 0) {
      lines.push(' settings:');
      for (const setting of extension.resolvedSettings) {
        lines.push(` - ${setting.name}: ${setting.value}`);
      }
    }
  }
  return lines.join('\n');
}

/** Parity of messages/MemorySavedMessage. （messages/MemorySavedMessage と同等の出力） */
export function projectMemorySaved(
  writtenCount: number,
  verb?: string,
): string {
  return `${verb ?? 'Saved'} ${writtenCount} ${writtenCount === 1 ? 'memory' : 'memories'}`;
}

/** Parity of messages/CompressionMessage. （messages/CompressionMessage と同等の出力） */
export function projectCompression(compression: {
  isPending?: boolean;
  originalTokenCount?: number | null;
  newTokenCount?: number | null;
  compressionStatus?: CompressionStatus | null;
  originalTokenCountIsEstimated?: boolean;
  newTokenCountIsEstimated?: boolean;
}): string {
  if (compression.isPending) {
    return 'Compressing chat history';
  }
  // Estimated counts (#9309): a '~' prefix marks which banner numbers are
  // local estimates rather than API-reported counts.
  // 推定値（#9309）: '~' 接頭辞は、バナーのどの数値が API 報告値ではなくローカル推定値かを示す。
  const formatTokens = (count: number, isEstimated?: boolean) =>
    isEstimated ? `~${count}` : String(count);
  const original = compression.originalTokenCount ?? 0;
  const next = compression.newTokenCount ?? 0;
  switch (compression.compressionStatus) {
    case CompressionStatus.COMPRESSED:
      return `Chat history compressed from ${formatTokens(
        original,
        compression.originalTokenCountIsEstimated,
      )} to ${formatTokens(
        next,
        compression.newTokenCountIsEstimated,
      )} tokens.`;
    case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
      // For smaller histories (< 50k tokens), compression overhead likely
      // exceeds benefits; larger ones suggest a compression-prompt issue.
      // 小さな履歴（5 万トークン未満）では圧縮のオーバーヘッドが利点を上回りやすい。大きな履歴でこうなる場合は
      // 圧縮用プロンプトの問題を示唆する。
      return original < 50000
        ? 'Compression was not beneficial for this history size.'
        : 'Chat history compression did not reduce size. This may indicate issues with the compression prompt.';
    case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
      return 'Could not compress chat history due to a token counting error.';
    case CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE:
      return 'Could not compress chat history because it is too large for the context window.';
    case CompressionStatus.NOOP:
      return 'Nothing to compress.';
    default:
      return '';
  }
}

/** Shared body of the quit summary and the `/stats` StatsDisplay. （終了時サマリーと `/stats` の StatsDisplay で共有する本文） */
function renderStatsSections(
  duration: string,
  stats: SessionStatsState,
): string[] {
  const lines: string[] = [];
  const metrics = stats.metrics;
  const computed = computeSessionStats(metrics);
  lines.push('Interaction Summary');
  lines.push(`Session ID: ${stats.sessionId}`);
  const tools = metrics.tools;
  lines.push(
    `Tool Calls: ${tools.totalCalls} ( ✓ ${tools.totalSuccess} x ${tools.totalFail} )`,
  );
  lines.push(`Success Rate: ${computed.successRate.toFixed(1)}%`);
  if (computed.totalDecisions > 0) {
    lines.push(
      `User Agreement: ${computed.agreementRate.toFixed(1)}% (${computed.totalDecisions} reviewed)`,
    );
  }
  if (computed.totalLinesAdded > 0 || computed.totalLinesRemoved > 0) {
    lines.push(
      `Code Changes: +${computed.totalLinesAdded} -${computed.totalLinesRemoved}`,
    );
  }
  lines.push('');
  lines.push('Performance');
  lines.push(`Wall Time: ${duration}`);
  lines.push(`Agent Active: ${formatDuration(computed.agentActiveTime)}`);
  lines.push(
    `» API Time: ${formatDuration(computed.totalApiTime)} (${computed.apiTimePercent.toFixed(1)}%)`,
  );
  lines.push(
    `» Tool Time: ${formatDuration(computed.totalToolTime)} (${computed.toolTimePercent.toFixed(1)}%)`,
  );
  const entries = flattenActiveModels(metrics);
  if (entries.length > 0) {
    lines.push('');
    lines.push('Model Usage');
    for (const entry of entries) {
      lines.push(
        `${entry.label}: ${entry.metrics.api.totalRequests} requests, ` +
          `${entry.metrics.tokens.prompt.toLocaleString()} input tokens, ` +
          `${entry.metrics.tokens.candidates.toLocaleString()} output tokens`,
      );
    }
    if (computed.cacheEfficiency > 0) {
      lines.push('');
      lines.push(
        `Savings Highlight: ${computed.totalCachedTokens.toLocaleString()} ` +
          `(${computed.cacheEfficiency.toFixed(1)}%) of input tokens were served from the cache, reducing costs.`,
      );
      // ink renders the /stats-model tip only inside this savings block
      // (StatsDisplay ModelUsageTable), so it disappears with the block.
      // ink は /stats model のヒントをこの節約ブロック内でのみ描画する（StatsDisplay の ModelUsageTable）ので、
      // ブロックが無ければヒントも出ない。
      lines.push('');
      lines.push('» Tip: For a full token breakdown, run `/stats model`.');
    }
  }
  return lines;
}

/** Parity of SessionSummaryDisplay (quit): session summary + resume hint. （SessionSummaryDisplay（終了時）と同等の出力: セッションのサマリー + 再開方法のヒント） */
export function projectQuit(
  duration: string,
  stats: SessionStatsState | undefined,
  config: Config | null | undefined,
): string {
  const lines = ['Agent powering down. Goodbye!', ''];
  if (stats) {
    lines.push(...renderStatsSections(duration, stats));
  } else {
    lines.push(`Session duration: ${duration}`);
  }
  // 【補足】プロンプトを 1 回以上送信し、かつチャット記録サービスが有効（セッションがディスクに保存されている）
  // 場合だけ `qwen --resume <id>` の案内を出す。`?.()` はメソッドが無い（モック等）場合に呼び出しを省略する。
  if (stats && stats.promptCount > 0 && config?.getChatRecordingService?.()) {
    lines.push('');
    lines.push(
      `To continue this session, run qwen --resume ${stats.sessionId}`,
    );
  }
  return lines.join('\n');
}

/** Parity of StatsDisplay (the `/stats` history item). （StatsDisplay（`/stats` の履歴アイテム）と同等の出力） */
export function projectStats(
  duration: string,
  stats: SessionStatsState | undefined,
): string {
  const lines = ['Session Stats', ''];
  if (stats) {
    lines.push(...renderStatsSections(duration, stats));
  } else {
    lines.push(`Session duration: ${duration}`);
  }
  return lines.join('\n');
}

/** Parity of messages/BtwMessage. （messages/BtwMessage と同等の出力） */
export function projectBtw(btw: {
  question: string;
  answer: string;
  isPending?: boolean;
}): string {
  const lines = [`/btw ${btw.question}`, ''];
  if (btw.isPending) {
    lines.push('+ Answering...');
  } else {
    lines.push(btw.answer);
  }
  return lines.join('\n');
}

/** Extract a plain-text prompt from a confirm_action ReactNode prompt. （confirm_action の ReactNode 形式のプロンプトからプレーンテキストを取り出す） */
// 【補足】React 要素（{ props: { children } }）を再帰的にたどり、文字列・数値の子だけを連結する。
// unknown 型を typeof や in 演算子で段階的に絞り込む（型ガード、narrowing）典型例。
export function extractPromptText(prompt: unknown): string {
  if (typeof prompt === 'string') return prompt;
  if (typeof prompt === 'number') return String(prompt);
  if (prompt && typeof prompt === 'object') {
    const props = (prompt as { props?: { children?: unknown } }).props;
    if (props && 'children' in props) {
      const children = props.children;
      if (Array.isArray(children)) {
        return children.map((child) => extractPromptText(child)).join('');
      }
      return extractPromptText(children);
    }
  }
  return '';
}

/**
 * Projects one special history item to text; null when the item kind has no
 * transcript rendering (dialog payloads, tool groups, …).
 *
 * 日本語
 * 特殊な履歴アイテム 1 件をテキストに投影する。アイテムの種類にトランスクリプト上の描画が無い場合
 * （ダイアログのペイロード、ツールグループなど）は null。
 */
// 【補足】item.type による switch は、HistoryItem が判別可能なユニオン型（discriminated union）であることを利用している。
// ただしここでは各アイテム固有のフィールドを読むために一度 Record<string, unknown> に変換し（`as unknown as`）、
// 個別に型アサーションしている。統計系は ctx.stats が無ければ uiTelemetryService（プロセス全体のシングルトン）から読む。
export function projectSpecialItemText(
  item: HistoryItemWithoutId,
  ctx: ItemProjectionContext,
): string | null {
  const record = item as unknown as Record<string, unknown>;
  switch (item.type) {
    case 'about':
      return projectAbout(
        (record['systemInfo'] ?? {}) as Record<string, unknown>,
      );
    case 'tools_list':
      return projectToolsList(
        (record['tools'] ?? []) as Array<{
          name: string;
          displayName?: string;
          description?: string;
        }>,
        Boolean(record['showDescriptions']),
      );
    case 'model_stats': {
      const metrics = ctx.stats?.metrics ?? uiTelemetryService.getMetrics();
      // ink reads the pricing table from settings.merged.modelPricing
      // (useSettings); the old probe of config.getModelPricing() hit a
      // method that does not exist, so pricing never resolved.
      // ink は料金表を settings.merged.modelPricing（useSettings）から読む。以前の config.getModelPricing() の
      // 呼び出しは存在しないメソッドを叩いており、料金が一度も解決されなかった。
      const modelPricing = ctx.settings?.merged?.modelPricing;
      return projectModelStats(metrics, modelPricing);
    }
    case 'tool_stats':
      return projectToolStats(
        ctx.stats?.metrics ?? uiTelemetryService.getMetrics(),
      );
    case 'skill_stats':
      return projectSkillStats(
        ctx.stats?.metrics ?? uiTelemetryService.getMetrics(),
      );
    case 'summary':
      return projectSummary(
        (record['summary'] ?? {}) as Parameters<typeof projectSummary>[0],
      );
    case 'insight_progress':
      return projectInsightProgress(
        (record['progress'] ?? {}) as Parameters<
          typeof projectInsightProgress
        >[0],
      );
    case 'context_usage':
      return projectContextUsage(record);
    case 'doctor':
      return projectDoctor(
        (record['checks'] ?? []) as Parameters<typeof projectDoctor>[0],
        (record['summary'] ?? { pass: 0, warn: 0, fail: 0 }) as {
          pass: number;
          warn: number;
          fail: number;
        },
      );
    case 'mcp_status':
      return projectMcpStatus(record);
    case 'extensions_list':
      return projectExtensionsList(ctx.config, ctx.extensionsUpdateState);
    case 'skills_list':
      return projectSkillsList(
        (record['skills'] ?? []) as Parameters<typeof projectSkillsList>[0],
      );
    case 'memory_saved':
      return projectMemorySaved(
        Number(record['writtenCount'] ?? 0),
        record['verb'] as string | undefined,
      );
    case 'quit':
      return projectQuit(
        String(record['duration'] ?? ''),
        ctx.stats,
        ctx.config,
      );
    case 'compression':
      return projectCompression(
        (record['compression'] ?? {}) as Parameters<
          typeof projectCompression
        >[0],
      );
    case 'stats':
      return projectStats(String(record['duration'] ?? ''), ctx.stats);
    case 'btw': {
      const btw = record['btw'] as Parameters<typeof projectBtw>[0] | undefined;
      return btw ? projectBtw(btw) : null;
    }
    case 'info': {
      // ink's InfoMessage renders linkUrl/linkText as a footer link (the
      // URL prints when the terminal cannot render links), so headless/SSH
      // users can still recover it (/bug).
      // ink の InfoMessage は linkUrl/linkText をフッターのリンクとして描画する（端末がリンクを描画できない場合は
      // URL を出力する）ので、ヘッドレスや SSH のユーザーでも取り出せる（/bug）。
      const text = typeof record['text'] === 'string' ? record['text'] : null;
      const linkUrl =
        typeof record['linkUrl'] === 'string' ? record['linkUrl'] : null;
      if (!text) return null;
      if (!linkUrl) return text;
      const linkText =
        typeof record['linkText'] === 'string' && record['linkText']
          ? `${record['linkText']}: `
          : '';
      return `${text}\n${linkText}${linkUrl}`;
    }
    case 'warning':
    case 'success':
      return typeof record['text'] === 'string' ? record['text'] : null;
    case 'error': {
      // ErrorMessage renders text + an optional secondary-color hint.
      // ErrorMessage はテキスト + 任意のセカンダリ色のヒントを描画する。
      const hint =
        typeof record['hint'] === 'string' && record['hint']
          ? `\n${record['hint']}`
          : '';
      return typeof record['text'] === 'string' ? record['text'] + hint : null;
    }
    default:
      return null;
  }
}

/** Decides every history kind a command can record: an event, or null. （コマンドが記録しうるすべての履歴種別について、イベントにするか null にするかを決める） */
export function projectItemToStreamEvent(
  item: HistoryItemWithoutId,
  ctx: ItemProjectionContext,
): OpenTuiStreamEvent | null {
  // 【補足】呼び出し元: opentui-host.ts（コマンドが addItem した履歴アイテムをトランスクリプトへ追加する箇所）、
  // opentui-app-shell.tsx。historyIsSynthetic: false は「実際の履歴アイテム由来」を示す印で、合成（synthetic）アイテム
  // の場合はキー自体を付けない。
  const viaSpecialText = (): OpenTuiStreamEvent | null => {
    const text = projectSpecialItemText(item, ctx);
    return text === null
      ? null
      : {
          type: 'info',
          text,
          ...(isSyntheticHistoryItem(item)
            ? {}
            : { historyIsSynthetic: false }),
        };
  };
  switch (item.type) {
    case 'user':
      return {
        type: 'user',
        text: item.text,
        sentToModel: item.sentToModel ?? false,
        ...(item.promptId ? { promptId: item.promptId } : {}),
      };
    case 'info': {
      const text = projectSpecialItemText(item, ctx);
      return text === null
        ? null
        : {
            type: 'info',
            text,
            ...(isSyntheticHistoryItem(item)
              ? {}
              : { historyIsSynthetic: false }),
            ...(item.presentation ? { presentation: item.presentation } : {}),
          };
    }
    // ink draws a notice (a Mod's own prompt, a background agent that
    // finished, a cron that fired) as an info row.
    // ink は通知（Mod 自身のプロンプト、完了したバックグラウンドエージェント、発火した cron）を info 行として描く。
    case 'notification':
      return { type: 'info', text: item.text };
    case 'warning':
      return { type: 'warning', text: item.text };
    // No success row in the live model yet; ink's green SuccessMessage
    // renders as the info row. Reachable here only through /arena.
    // ライブモデルにはまだ success 行が無いので、ink の緑色の SuccessMessage は info 行として描画する。
    // ここに到達するのは /arena 経由のみ。
    case 'success':
      return { type: 'info', text: item.text };
    case 'error':
      return {
        type: 'error',
        text: item.text,
        ...(item.hint ? { hint: item.hint } : {}),
      };
    case 'goal_state':
      return { type: 'goal', snapshot: item.snapshot, cause: item.cause };
    case 'goal_status':
      return {
        type: 'goal-legacy',
        kind: item.kind,
        condition: item.condition,
        iterations: item.iterations,
        durationMs: item.durationMs,
        lastReason: item.lastReason,
      };
    case 'stop_hook_system_message':
      return { type: 'stop-hook-message', message: item.message };
    case 'stop_hook_loop':
      return {
        type: 'info',
        text: formatStopHookLoopText(item.stopHookCount, item.reasons),
      };
    case 'user_prompt_submit_blocked':
      return {
        type: 'warning',
        text: formatUserPromptSubmitBlocked(item.reason, item.originalPrompt),
      };
    case 'away_recap':
      return { type: 'away-recap', text: item.text };
    case 'user_shell':
      return { type: 'user-shell', text: item.text };
    case 'advisor':
      return { type: 'advisor', text: item.text, model: item.model };
    case 'arena_agent_complete':
      return { type: 'arena-agent', agent: item.agent };
    case 'arena_session_complete':
      return {
        type: 'arena-session',
        sessionStatus: item.sessionStatus,
        task: item.task,
        totalDurationMs: item.totalDurationMs,
        agents: item.agents,
      };
    case 'about':
    case 'tools_list':
    case 'model_stats':
    case 'tool_stats':
    case 'skill_stats':
    case 'summary':
    case 'insight_progress':
    case 'context_usage':
    case 'doctor':
    case 'mcp_status':
    case 'extensions_list':
    case 'skills_list':
    case 'memory_saved':
    case 'quit':
    case 'compression':
    case 'stats':
    case 'btw':
      return viaSpecialText();
    // Explicit no-ops, each a decision rather than an accident:
    //  - `tool_group`: tool cards come from the live stream's own events; a
    //    dispatcher-written group would duplicate them.
    //  - `retry_countdown`, `vision_notice`, `gemini*`: the live stream folds
    //    these from events already; a history copy would render the row twice.
    //  - `help`: `/help` resolves to a dialog and the overlay renders from
    //    help-content.ts; no command returns a HELP message, so nothing writes
    //    this item in either renderer.
    //  - the rest: ink renders these through dedicated components and no
    //    OpenTUI writer produces them (tool_use_summary is written by ink's
    //    use-llm-stream only; diff_stats comes from the file-history rewind
    //    flow, which has no OpenTUI seam).
    //
    // 日本語
    // 明示的に何もしない種別。いずれも偶然ではなく判断の結果である:
    //  - `tool_group`: ツールカードはライブストリーム自身のイベントから作られる。ディスパッチャーが書いた
    //    グループを投影すると重複してしまう。
    //  - `retry_countdown`, `vision_notice`, `gemini*`: ライブストリームがすでにイベントから畳み込んでいる。
    //    履歴のコピーを描くと行が 2 回表示される。
    //  - `help`: `/help` はダイアログになり、オーバーレイは help-content.ts から描画される。HELP メッセージを
    //    返すコマンドは無いので、どちらのレンダラーでもこのアイテムは書かれない。
    //  - 残り: ink は専用コンポーネントで描画し、OpenTUI でこれらを生成する書き手は無い（tool_use_summary は
    //    ink の use-llm-stream だけが書き、diff_stats はファイル履歴の巻き戻しフローから来るが、そのフローには
    //    OpenTUI 側の接続点が無い）。
    case 'tool_group':
    case 'retry_countdown':
    case 'vision_notice':
    case 'gemini':
    case 'gemini_content':
    case 'gemini_thought':
    case 'gemini_thought_content':
    case 'help':
    case 'tool_use_summary':
    case 'diff_stats':
      return null;
    default: {
      // 【補足】網羅性チェック（exhaustiveness check）。全種別を case で扱っていれば item はここで never 型になる。
      // HistoryItem に新しい種別が追加されて case が無いとコンパイルエラーになり、対応漏れに気付ける。
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

/** Replays canonical history; live command projection must not duplicate tools. （正規の（canonical）履歴を再生する。ライブのコマンド投影ではツールを重複させてはならない） */
export function projectHistoryToStreamEvents(
  history: readonly HistoryItem[],
  ctx: ItemProjectionContext,
): OpenTuiStreamEvent[] {
  // 【補足】セッション再開（resume-session.ts）やセッション切り替え（session-switch.ts）、起動時の履歴表示
  // （start-opentui-ui.tsx）で、保存済みの履歴をライブのストリームと同じイベント列に変換して再生する。
  // 手順:
  // 1. 各アイテムを種類に応じたイベント（user/text/thinking/tool-start〜tool-end など）に展開する。
  //    'gemini'（アシスタント応答の先頭）の前には 'done' を入れ、直前のターンを区切る。
  // 2. アイテムが表示用イベントを 1 つも生まなかった場合は 'canonical-history' のプレースホルダーを入れ、
  //    履歴 ID との対応（巻き戻しなどで使う）を失わないようにする。
  // 3. そのアイテム由来の全イベント（'done' 以外）に historyId と元のアイテム（canonicalHistoryItem）を付与する。
  // 4. 最後に 'done' を追加してストリームを閉じる。
  const events: OpenTuiStreamEvent[] = [];
  for (const item of history) {
    const start = events.length;
    switch (item.type) {
      case 'user':
        events.push({
          type: 'user',
          historyId: item.id,
          text: item.text,
          promptId: item.promptId,
          sentToModel: item.sentToModel,
        });
        break;
      case 'compression':
        events.push({
          type: 'compaction',
          compression: item.compression,
        });
        break;
      case 'gemini':
      case 'gemini_content':
        if (item.type === 'gemini') events.push({ type: 'done' });
        if (item.text) {
          events.push({
            type: 'text',
            delta: item.text,
            ...(item.type === 'gemini' && Number.isFinite(item.timestamp)
              ? { timestamp: item.timestamp }
              : {}),
          });
        }
        for (const image of item.images ?? []) {
          events.push({ type: 'image', ...image });
        }
        if (item.omittedImageCount) {
          events.push({
            type: 'info',
            text: formatInlineImageOverflow(item.omittedImageCount),
          });
        }
        break;
      case 'gemini_thought':
      case 'gemini_thought_content':
        events.push({ type: 'thinking', delta: item.text });
        events.push({ type: 'thinking-end' });
        break;
      case 'tool_group':
        for (const tool of item.tools) {
          events.push({
            type: 'tool-start',
            id: tool.callId,
            tool: tool.name,
            title: tool.name,
          });
          if (tool.description) {
            events.push({
              type: 'tool-description',
              id: tool.callId,
              description: tool.description,
            });
          }
          const args = formatToolArgs(tool.args);
          if (args) events.push({ type: 'tool-args', id: tool.callId, args });
          const result = toolResultEvent(
            tool.callId,
            tool.resultDisplay,
            tool.visionBridgeNotice,
          );
          // 【補足】結果表示が無くても詳細表示（detailedDisplay）があれば空の tool-result を作り、
          // 折りたたみ可能なツールに限って詳細表示を添付する。
          if (result || tool.detailedDisplay)
            events.push({
              ...(result ?? {
                type: 'tool-result',
                id: tool.callId,
                display: '',
              }),
              ...(isCollapsibleTool(tool.name) &&
              typeof tool.detailedDisplay === 'string'
                ? { detailedDisplay: tool.detailedDisplay }
                : {}),
            });
          for (const image of tool.images ?? [])
            events.push({ type: 'image', ...image });
          if (tool.omittedImageCount)
            events.push({
              type: 'info',
              text: formatInlineImageOverflow(tool.omittedImageCount),
            });
          events.push({
            type: 'tool-end',
            id: tool.callId,
            success: tool.status === ToolCallStatus.Success,
            summary:
              tool.status === ToolCallStatus.Success
                ? 'ok'
                : tool.status.toLowerCase(),
          });
        }
        break;
      default: {
        const event = projectItemToStreamEvent(item, ctx);
        if (event) events.push(event);
      }
    }
    if (!events.slice(start).some((event) => event.type !== 'done'))
      events.push({ type: 'canonical-history' });
    for (let index = start; index < events.length; index++) {
      if (events[index].type !== 'done')
        events[index] = {
          ...events[index],
          historyId: item.id,
          canonicalHistoryItem: item,
          ...(item.display ? { historyDisplay: item.display } : {}),
        };
    }
  }
  events.push({ type: 'done' });
  return events;
}
