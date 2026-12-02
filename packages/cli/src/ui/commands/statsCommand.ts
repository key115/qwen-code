/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/stats`（別名 `/usage`）コマンドとそのサブコマンドの定義。
// - `/stats`: 対話モードでは統計ダッシュボード（'stats' ダイアログ）を開き、他モードではセッション統計をテキストで返す。
// - `/stats model|tools|skills`: モデル別・ツール別・スキル別の統計（対話モードは専用の履歴アイテムで表示）。
// - `/stats daily|monthly [日付]`: ローカルのトークン使用量台帳（packages/core/src/services/tokenUsageService.ts の
//   queryTokenUsage()）を日別・月別に集計して表示。
// - `/stats export <daily|monthly> ...`: 集計結果を CSV/JSON ファイルへ書き出す。
// セッション内の統計は context.session.stats（packages/cli/src/ui/contexts/SessionContext.tsx が管理）から読む。
// export は任意の出力パスを受け付けるため、作業ディレクトリ外への書き込みやシンボリックリンク攻撃を防ぐ
// 検査と、一時ファイル + rename による原子的（atomic）な書き込みがこのファイルの後半の大部分を占める。

import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { MessageType } from '../types.js';
import { formatDuration } from '../utils/formatters.js';
import { computeGenerationRates } from '../utils/computeStats.js';
import {
  type CommandContext,
  type SlashCommand,
  type MessageActionReturn,
  type OpenDialogActionReturn,
  CommandKind,
} from './types.js';
import { getCurrentLanguage, t } from '../../i18n/index.js';
import {
  billableOutputTokens,
  calculateCost,
} from '../../utils/costCalculator.js';
import {
  formatTokenUsageSummaryAsCsv,
  formatTokenUsageSummaryAsJson,
  isSubpath,
  queryTokenUsage,
  type SkillMetrics,
  type GenerationMetrics,
  type TokenUsageExportFormat,
  type TokenUsageGroupSummary,
  type TokenUsagePeriod,
  type TokenUsageSummary,
} from '@qwen-code/qwen-code-core';

const VALID_EXPORT_FORMATS = new Set<TokenUsageExportFormat>(['csv', 'json']);

// 【補足】スキルの統計がまだ無い（metrics.skills が undefined）場合に使う空の既定値。
const EMPTY_SKILL_METRICS: SkillMetrics = {
  totalCalls: 0,
  totalSuccess: 0,
  totalFail: 0,
  byName: {},
};

// 【補足】生成性能の指標をテキスト行の配列に整形する（非対話モードの `/stats` 出力用）。
// - TTFT（Time To First Token）: リクエストから最初のトークンが届くまでの時間
// - TPS（Tokens Per Second）: 1 秒あたりの出力トークン数
// 計測済みのリクエストが無ければ空配列を返す（出力に何も足さない）。
function formatGenerationMetrics(metrics: GenerationMetrics | undefined) {
  const last = metrics?.last;
  if (!metrics || !last) {
    return [];
  }

  const { lastTps, averageTtft, sessionTps } = computeGenerationRates(metrics);

  return [
    '',
    `${t('Generation Metrics')} (${t('Latest Request')})`,
    `${t('Model')}: ${last.model}`,
    `TTFT: ${formatDuration(last.ttftMs)}`,
    `${t('Generation Time')}: ${formatDuration(last.generationDurationMs)}`,
    `${t('Output (incl. Reasoning)')}: ${formatInteger(last.outputTokens)}`,
    `TPS: ${lastTps === undefined ? '—' : `${lastTps.toFixed(1)} tok/s`}`,
    `${t('Requests')}: ${formatInteger(metrics.timedRequests)}`,
    `${t('Average TTFT')}: ${
      averageTtft === undefined ? '—' : formatDuration(averageTtft)
    }`,
    `${t('Session TPS')}: ${
      sessionTps === undefined ? '—' : `${sessionTps.toFixed(1)} tok/s`
    }`,
  ];
}

type ParsedStatsExportArgs = {
  period: TokenUsagePeriod;
  value?: string;
  format: TokenUsageExportFormat;
  outputPath?: string;
};

// 【補足】現在の UI 言語に合わせて桁区切り付きで整数を整形する（例: en なら 12,345）。
function formatInteger(value: number): string {
  return new Intl.NumberFormat(getCurrentLanguage()).format(value);
}

// 【補足】モデル別・認証方式別などのグループ集計を「見出し + 1 グループ 1 行」の配列に整形する。
// ラベルは model と authType が両方あれば「model (authType)」、無ければ利用可能な項目で代用する。
function formatGroupLines(
  titleKey: string,
  groups: TokenUsageGroupSummary[],
): string[] {
  if (groups.length === 0) {
    return [t(titleKey), `  ${t('No usage data.')}`];
  }
  return [
    t(titleKey),
    ...groups.map((group) => {
      const label =
        group.model && group.authType
          ? `${group.model} (${group.authType})`
          : group.model || group.authType || group.source || group.key;
      return `  ${t('{{label}}: {{tokens}} tokens ({{requests}} requests)', {
        label,
        tokens: formatInteger(group.totalTokens),
        requests: formatInteger(group.requests),
      })}`;
    }),
  ];
}

// 【補足】スキルの呼び出し統計を、呼び出し回数の多い順（同数なら名前順）にテキスト整形する。
// `!`（非 null アサーション）は、Object.keys で得たキーなので値が必ず存在することをコンパイラに伝えている。
function formatSkillStats(skills: SkillMetrics): string {
  const skillNames = Object.keys(skills.byName).sort((a, b) => {
    const countDelta = skills.byName[b]!.count - skills.byName[a]!.count;
    return countDelta !== 0 ? countDelta : a.localeCompare(b);
  });

  if (skillNames.length === 0) {
    return t('No skill usage data yet.');
  }

  return [
    t('Skill calls: {{total}} ({{success}} ok, {{fail}} fail)', {
      total: String(skills.totalCalls),
      success: String(skills.totalSuccess),
      fail: String(skills.totalFail),
    }),
    ...skillNames.map((name) => {
      const stats = skills.byName[name]!;
      return t('  {{name}}: {{count}} ({{success}} ok, {{fail}} fail)', {
        name,
        count: String(stats.count),
        success: String(stats.success),
        fail: String(stats.fail),
      });
    }),
  ].join('\n');
}

// 【補足】日別/月別のトークン使用量サマリーを、合計・内訳・各種グループ別の表示テキストにする。
function formatTokenUsageSummary(summary: TokenUsageSummary): string {
  const label =
    summary.period === 'day'
      ? t('Daily token usage for {{value}}', { value: summary.value })
      : t('Monthly token usage for {{value}}', { value: summary.value });

  return [
    label,
    t('Total: {{tokens}} tokens', {
      tokens: formatInteger(summary.totals.totalTokens),
    }),
    t('Requests: {{requests}}', {
      requests: formatInteger(summary.totals.requests),
    }),
    '',
    t('Breakdown:'),
    `  ${t('Input: {{tokens}}', {
      tokens: formatInteger(summary.totals.inputTokens),
    })}`,
    `  ${t('Output: {{tokens}}', {
      tokens: formatInteger(summary.totals.outputTokens),
    })}`,
    `  ${t('Cached (included in Input): {{tokens}}', {
      tokens: formatInteger(summary.totals.cachedTokens),
    })}`,
    `  ${t('Thoughts: {{tokens}}', {
      tokens: formatInteger(summary.totals.thoughtsTokens),
    })}`,
    '',
    ...formatGroupLines('By model:', summary.byModel),
    '',
    ...formatGroupLines('By auth type:', summary.byAuthType),
    '',
    ...formatGroupLines('By model/auth type:', summary.byModelAndAuthType),
    '',
    ...formatGroupLines('By source:', summary.bySource),
    '',
    t('Note: generation timing (TTFT/TPS) belongs to generation metrics.'),
  ].join('\n');
}

// 【補足】MessageActionReturn を組み立てる小さなヘルパー（messageType は既定で 'info'）。
function asMessage(
  content: string,
  messageType: MessageActionReturn['messageType'] = 'info',
): MessageActionReturn {
  return {
    type: 'message',
    messageType,
    content,
  };
}

// 【補足】対話モードで、結果を返す代わりに履歴へ直接メッセージ行を追加するヘルパー。
function addInteractiveMessage(
  context: CommandContext,
  content: string,
  type: MessageType.INFO | MessageType.ERROR = MessageType.INFO,
): void {
  context.ui.addItem(
    {
      type,
      text: content,
    },
    Date.now(),
  );
}

// 【補足】`/stats daily|monthly` の本体。args（日付 YYYY-MM-DD または月 YYYY-MM、省略時は当日/当月）で
// 台帳を集計し、非対話モードではメッセージとして返し、対話モードでは履歴に追加する。
async function showTokenUsageStats(
  context: CommandContext,
  period: TokenUsagePeriod,
  args: string,
): Promise<MessageActionReturn | void> {
  try {
    const value = args.trim() || undefined;
    const summary = await queryTokenUsage({ period, value });
    const content = formatTokenUsageSummary(summary);
    if (context.executionMode !== 'interactive') {
      return asMessage(content);
    }
    addInteractiveMessage(context, content);
  } catch (error) {
    const content = t('Failed to load token usage stats: {{error}}', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (context.executionMode !== 'interactive') {
      return asMessage(content, 'error');
    }
    addInteractiveMessage(context, content, MessageType.ERROR);
  }
}

// 【補足】引数文字列をシェル風に空白区切りのトークンへ分割する。シングル/ダブルクォートで囲めば空白を含められ、
// クォート内では `\"` のように「バックスラッシュ + 同じ種類のクォート」だけをエスケープとして扱う。
// 例: `export daily --output "my report.csv"` → ['export', 'daily', '--output', 'my report.csv']
// 閉じられていないクォートがあればエラー。
function tokenizeArgs(args: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;

  for (let index = 0; index < args.length; index++) {
    const char = args[index]!;
    if (quote) {
      if (char === '\\') {
        if (args[index + 1] === quote) {
          current += quote;
          index++;
        } else {
          current += char;
        }
        continue;
      }
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }

  if (quote !== undefined) {
    throw new Error(t('Unclosed quote in arguments.'));
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function isNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function statsExportPathError(): MessageActionReturn {
  return asMessage(
    t('Token usage export path must be within the project working directory.'),
    'error',
  );
}

function statsExportTargetMissingError(
  targetPath: string,
): MessageActionReturn {
  return asMessage(
    t('Export target does not exist: {{path}}', { path: targetPath }),
    'error',
  );
}

// 【補足】targetDirectory から親方向へさかのぼり、存在する最も近いディレクトリの実パス（realpath）を返す。
// cwd（作業ディレクトリ）の外へ出たら例外を投げる（summaryCommand.ts の同名関数と違い、ここで包含を保護する）。
// まだ作られていない出力先ディレクトリでも、既存の祖先がシンボリックリンクで外部を指していないか確かめるために使う。
async function realpathNearestExisting(
  targetDirectory: string,
  cwd: string,
): Promise<string> {
  let currentDirectory = targetDirectory;

  while (isSubpath(cwd, currentDirectory)) {
    try {
      return await fs.realpath(currentDirectory);
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error;
      }

      const parentDirectory = path.dirname(currentDirectory);
      if (parentDirectory === currentDirectory) {
        break;
      }
      currentDirectory = parentDirectory;
    }
  }

  throw new Error(
    t('Cannot resolve export path within the working directory.'),
  );
}

// 【補足】以下 validateStatsExport* 関数群は、エクスポート先の安全性検査。問題があればエラーの
// MessageActionReturn を、問題なければ undefined を返す（例外ではなく戻り値でエラーを伝える設計）。
// - ExistingParent: 既存の最も近い祖先の実パスが作業ディレクトリ内か
// - Directory: 出力ディレクトリの実パスが作業ディレクトリ内か
// - PathShape: パスの形として不正でないか
// - FileTarget: 既存の出力先がシンボリックリンクや非通常ファイルでないか（存在しなければ OK）
// - FinalFile: 書き込み後のファイルが存在し、通常ファイルで、実パスが作業ディレクトリ内か
// - DirectoryIdentity: 出力ディレクトリが最初に解決した実パスと同一のままか（途中で差し替えられていないか）
async function validateStatsExportExistingParent(
  cwd: string,
  outputDirectory: string,
): Promise<MessageActionReturn | undefined> {
  const [realCwd, realExistingParent] = await Promise.all([
    fs.realpath(cwd),
    realpathNearestExisting(outputDirectory, cwd),
  ]);

  if (!isSubpath(realCwd, realExistingParent)) {
    return statsExportPathError();
  }

  return undefined;
}

async function validateStatsExportDirectory(
  cwd: string,
  outputDirectory: string,
): Promise<MessageActionReturn | undefined> {
  const [realCwd, realOutputDirectory] = await Promise.all([
    fs.realpath(cwd),
    fs.realpath(outputDirectory),
  ]);

  if (!isSubpath(realCwd, realOutputDirectory)) {
    return statsExportPathError();
  }

  return undefined;
}

function validateStatsExportPathShape(
  targetPath: string,
): MessageActionReturn | undefined {
  // Avoid Windows alternate data streams such as "report.csv:secret".
  // "report.csv:secret" のような Windows の代替データストリーム（ADS）を避ける。
  if (process.platform === 'win32' && path.basename(targetPath).includes(':')) {
    return statsExportPathError();
  }

  return undefined;
}

async function validateStatsExportFileTarget(
  targetPath: string,
): Promise<MessageActionReturn | undefined> {
  try {
    const stats = await fs.lstat(targetPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return statsExportPathError();
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }

  return undefined;
}

async function validateStatsExportFinalFile(
  cwd: string,
  targetPath: string,
): Promise<MessageActionReturn | undefined> {
  let stats;
  try {
    stats = await fs.lstat(targetPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return statsExportTargetMissingError(targetPath);
    }
    throw error;
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    return statsExportPathError();
  }

  const [realCwd, realTargetPath] = await Promise.all([
    fs.realpath(cwd),
    fs.realpath(targetPath),
  ]);

  if (!isSubpath(realCwd, realTargetPath)) {
    return statsExportPathError();
  }

  return undefined;
}

// 【補足】出力先と同じディレクトリに置く一時ファイル名を作る。先頭の `.` で隠しファイルにし、
// PID・時刻・UUID を含めて他プロセスとの衝突を避ける。同じディレクトリに置くのは rename を原子的にするため。
function createTemporaryExportPath(
  outputDirectory: string,
  targetPath: string,
): string {
  return path.join(
    outputDirectory,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
  );
}

// 【補足】互いに相手のサブパスであれば同一パスとみなす（isSubpath は自分自身も含む判定）。
function isSamePath(leftPath: string, rightPath: string): boolean {
  return isSubpath(leftPath, rightPath) && isSubpath(rightPath, leftPath);
}

async function validateStatsExportDirectoryIdentity(
  cwd: string,
  outputDirectory: string,
  expectedRealOutputDirectory: string,
): Promise<MessageActionReturn | undefined> {
  const [realCwd, realOutputDirectory] = await Promise.all([
    fs.realpath(cwd),
    fs.realpath(outputDirectory),
  ]);

  if (
    !isSubpath(realCwd, realOutputDirectory) ||
    !isSamePath(expectedRealOutputDirectory, realOutputDirectory)
  ) {
    return statsExportPathError();
  }

  return undefined;
}

// 【補足】エクスポート内容を原子的（atomic）に書き込む。手順:
// 1. 出力ディレクトリの実パスを解決し、作業ディレクトリ内か確認。
// 2. 一時ファイルを 'wx'（既に存在すれば失敗）・権限 0o600 で作成して内容を書き込む。
// 3. 一時ファイルと出力ディレクトリ・出力先を再検査（TOCTOU 対策: 検査と使用の間の差し替えを検出）。
// 4. fs.rename で一時ファイルを出力先へ置き換える（同一ファイルシステム内の rename は原子的なので、
//    読み手が書きかけのファイルを見ることがない）。
// 5. 置き換え後のファイルを最終検査する。
// 一時ファイル名が偶然衝突（EEXIST）した場合は最大 10 回まで名前を変えて再試行し、
// 途中で失敗した場合は finally で一時ファイルを削除する（rename 成功後は tempPath = undefined なので削除しない）。
async function writeStatsExportFileAtomically(
  cwd: string,
  outputDirectory: string,
  targetPath: string,
  content: string,
): Promise<MessageActionReturn | undefined> {
  const initialDirectoryError = await validateStatsExportDirectory(
    cwd,
    outputDirectory,
  );
  if (initialDirectoryError) {
    return initialDirectoryError;
  }

  const [realCwd, realOutputDirectory] = await Promise.all([
    fs.realpath(cwd),
    fs.realpath(outputDirectory),
  ]);
  const realTargetPath = path.join(
    realOutputDirectory,
    path.basename(targetPath),
  );

  if (!isSubpath(realCwd, realTargetPath)) {
    return statsExportPathError();
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    let tempPath: string | undefined = createTemporaryExportPath(
      realOutputDirectory,
      targetPath,
    );

    try {
      if (!isSubpath(realCwd, tempPath)) {
        return statsExportPathError();
      }

      const preTempDirectoryError = await validateStatsExportDirectoryIdentity(
        cwd,
        outputDirectory,
        realOutputDirectory,
      );
      if (preTempDirectoryError) {
        return preTempDirectoryError;
      }

      const preTempFileError =
        await validateStatsExportFileTarget(realTargetPath);
      if (preTempFileError) {
        return preTempFileError;
      }

      const file = await fs.open(tempPath, 'wx', 0o600);
      try {
        await file.writeFile(content, { encoding: 'utf-8' });
      } finally {
        await file.close();
      }

      const tempFileError = await validateStatsExportFinalFile(cwd, tempPath);
      if (tempFileError) {
        return tempFileError;
      }

      const preRenameDirectoryError =
        await validateStatsExportDirectoryIdentity(
          cwd,
          outputDirectory,
          realOutputDirectory,
        );
      if (preRenameDirectoryError) {
        return preRenameDirectoryError;
      }

      const preRenameFileError =
        await validateStatsExportFileTarget(realTargetPath);
      if (preRenameFileError) {
        return preRenameFileError;
      }

      await fs.rename(tempPath, realTargetPath);
      tempPath = undefined;

      return validateStatsExportFinalFile(cwd, realTargetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }
      throw error;
    } finally {
      if (tempPath) {
        await fs.rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
  }

  throw new Error(t('Could not create a temporary export file.'));
}

// 【補足】`/stats export` の引数を解析する。認識する指定:
// - `--format csv|json` / `-f` / `--format=json`（既定は csv）
// - `--output パス` / `-o` / `--output=パス`
// - 期間 `daily`/`day` または `monthly`/`month`（必須）
// - 上記以外の 1 つ目の位置引数は日付/月の値、2 つ目は出力パスとして扱う。それ以上はエラー。
// 例: `daily 2025-01-15 -f json -o out.json`
function parseStatsExportArgs(args: string): ParsedStatsExportArgs {
  const tokens = tokenizeArgs(args);
  let period: TokenUsagePeriod | undefined;
  let value: string | undefined;
  let format: TokenUsageExportFormat = 'csv';
  let outputPath: string | undefined;

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '--format' || token === '-f') {
      const next = tokens[++index];
      if (!next || !VALID_EXPORT_FORMATS.has(next as TokenUsageExportFormat)) {
        throw new Error(t('Expected --format csv or --format json.'));
      }
      format = next as TokenUsageExportFormat;
      continue;
    }
    if (token.startsWith('--format=')) {
      const next = token.slice('--format='.length);
      if (!VALID_EXPORT_FORMATS.has(next as TokenUsageExportFormat)) {
        throw new Error(t('Expected --format csv or --format json.'));
      }
      format = next as TokenUsageExportFormat;
      continue;
    }
    if (token === '--output' || token === '-o') {
      const next = tokens[++index];
      if (!next) {
        throw new Error(t('Expected a file path after --output.'));
      }
      outputPath = next;
      continue;
    }
    if (token.startsWith('--output=')) {
      outputPath = token.slice('--output='.length);
      continue;
    }
    if (!period && (token === 'daily' || token === 'day')) {
      period = 'day';
      continue;
    }
    if (!period && (token === 'monthly' || token === 'month')) {
      period = 'month';
      continue;
    }
    if (!value) {
      value = token;
      continue;
    }
    if (!outputPath) {
      outputPath = token;
      continue;
    }
    throw new Error(
      t('Unexpected argument: {{argument}}', { argument: token }),
    );
  }

  if (!period) {
    throw new Error(
      t(
        'Usage: /stats export <daily|monthly> [YYYY-MM-DD|YYYY-MM] [--format csv|json] [--output path]',
      ),
    );
  }

  return {
    period,
    value,
    format,
    outputPath,
  };
}

// 【補足】エクスポートの基準ディレクトリ。作業ディレクトリ → プロジェクトルート → プロセスの cwd の順で使う。
function getConfigCwd(context: CommandContext): string {
  const config = context.services.config;
  return config?.getWorkingDir() || config?.getProjectRoot() || process.cwd();
}

// 【補足】`/stats export` の本体。集計 → 内容の整形（CSV か JSON）→ 出力パスの決定と検査 →
// ディレクトリ作成 → 原子的書き込み、の順に行い、結果をメッセージとして返す（例外もここでメッセージ化する）。
// 出力パス省略時は `qwen-token-usage-<period>-<value>.<format>` を作業ディレクトリに作る。
async function writeStatsExport(
  context: CommandContext,
  args: string,
): Promise<MessageActionReturn> {
  try {
    const parsed = parseStatsExportArgs(args);
    const summary = await queryTokenUsage({
      period: parsed.period,
      value: parsed.value,
    });
    const content =
      parsed.format === 'json'
        ? formatTokenUsageSummaryAsJson(summary)
        : `${formatTokenUsageSummaryAsCsv(summary)}\n`;
    const cwd = path.resolve(getConfigCwd(context));
    const defaultFilename = `qwen-token-usage-${summary.period}-${summary.value}.${parsed.format}`;
    const targetPath = path.resolve(cwd, parsed.outputPath || defaultFilename);
    const outputDirectory = path.dirname(targetPath);

    if (!isSubpath(cwd, targetPath) || !isSubpath(cwd, outputDirectory)) {
      return statsExportPathError();
    }

    const pathShapeError = validateStatsExportPathShape(targetPath);
    if (pathShapeError) {
      return pathShapeError;
    }

    const parentError = await validateStatsExportExistingParent(
      cwd,
      outputDirectory,
    );
    if (parentError) {
      return parentError;
    }

    await fs.mkdir(outputDirectory, { recursive: true });

    const postMkdirError = await validateStatsExportDirectory(
      cwd,
      outputDirectory,
    );
    if (postMkdirError) {
      return postMkdirError;
    }

    const preWriteFileError = await validateStatsExportFileTarget(targetPath);
    if (preWriteFileError) {
      return preWriteFileError;
    }

    const writeError = await writeStatsExportFileAtomically(
      cwd,
      outputDirectory,
      targetPath,
      content,
    );
    if (writeError) {
      return writeError;
    }

    return asMessage(
      t('Token usage exported to {{format}}: {{path}}', {
        format: parsed.format.toUpperCase(),
        path: path.relative(cwd, targetPath),
      }),
    );
  } catch (error) {
    return asMessage(
      t('Failed to export token usage stats: {{error}}', {
        error: error instanceof Error ? error.message : String(error),
      }),
      'error',
    );
  }
}

export const statsCommand: SlashCommand = {
  name: 'stats',
  altNames: ['usage'],
  get description() {
    return t('Show usage statistics dashboard.');
  },
  argumentHint: '[model|tools|skills|daily|monthly|export]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: (
    context: CommandContext,
  ): OpenDialogActionReturn | MessageActionReturn | void => {
    // 【補足】非対話/ACP モード: ダイアログを出せないので、セッション統計（経過時間、プロンプト数、
    // API リクエスト数、トークン数、生成性能、ツール呼び出し、ファイル変更行数）をテキストで返す。
    // 対話モードは末尾で 'stats' ダイアログを開く。
    if (context.executionMode !== 'interactive') {
      const now = new Date();
      const { sessionStartTime, userPromptCount, metrics } =
        context.session.stats;
      const wallDuration = sessionStartTime
        ? now.getTime() - sessionStartTime.getTime()
        : 0;
      let totalPromptTokens = 0;
      let totalCandidateTokens = 0;
      let totalRequests = 0;
      for (const modelMetrics of Object.values(metrics.models)) {
        totalPromptTokens += modelMetrics.tokens.prompt;
        totalCandidateTokens += modelMetrics.tokens.candidates;
        totalRequests += modelMetrics.api.totalRequests;
      }
      return {
        type: 'message',
        messageType: 'info',
        content: [
          t('Session duration: {{duration}}', {
            duration: formatDuration(wallDuration),
          }),
          t('Prompts: {{count}}', { count: String(userPromptCount) }),
          t('API requests: {{count}}', { count: String(totalRequests) }),
          t('Tokens — prompt: {{prompt}}, output: {{output}}', {
            prompt: String(totalPromptTokens),
            output: String(totalCandidateTokens),
          }),
          ...formatGenerationMetrics(metrics.generation),
          t('Tool calls: {{total}} ({{success}} ok, {{fail}} fail)', {
            total: String(metrics.tools.totalCalls),
            success: String(metrics.tools.totalSuccess),
            fail: String(metrics.tools.totalFail),
          }),
          t('Files: +{{added}} / -{{removed}} lines', {
            added: String(metrics.files.totalLinesAdded),
            removed: String(metrics.files.totalLinesRemoved),
          }),
        ].join('\n'),
      };
    }

    return { type: 'dialog', dialog: 'stats' };
  },
  // 【補足】model / tools / skills は対話モードでは統計表示用の専用履歴アイテム（MODEL_STATS / TOOL_STATS /
  // SKILL_STATS）を追加し、表示は UI コンポーネント側に任せる。非対話モードではテキストを返す。
  subCommands: [
    {
      name: 'model',
      get description() {
        return t('Show model-specific usage statistics.');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: (context: CommandContext): MessageActionReturn | void => {
        if (context.executionMode !== 'interactive') {
          const { metrics } = context.session.stats;
          const pricing = context.services.settings.merged.modelPricing;
          const lines: string[] = [];
          for (const [modelName, modelMetrics] of Object.entries(
            metrics.models,
          )) {
            lines.push(
              `${modelName}: ${t('prompt')}=${modelMetrics.tokens.prompt}, ${t('output')}=${modelMetrics.tokens.candidates}, ${t('cached')}=${modelMetrics.tokens.cached}`,
            );
            // billableOutputTokens clamps per record and is not additive, so
            // bill the same per-source buckets the stats panel renders; the
            // model aggregate can fall out of band and re-bill reasoning.
            //
            // 日本語
            // billableOutputTokens はレコードごとに値を範囲内に収めて（clamp して）おり加算的ではないので、統計パネルが
            // 表示するのと同じ出どころ別（per-source）のバケットごとに課金対象を計算する。モデル単位の合計値で
            // 計算すると範囲外の値になり、推論（reasoning）トークンを二重に課金しうる。
            // 【補足】優先順位: セッション側で集計済みの billableOutputTokens → 無ければバケットごとの合計。
            // 価格設定（settings の modelPricing）が無いモデルでは calculateCost() が null を返し、費用は表示しない。
            const buckets = Object.values(modelMetrics.bySource);
            if (buckets.length === 0) buckets.push(modelMetrics);
            const cost = calculateCost({
              inputTokens: modelMetrics.tokens.prompt,
              outputTokens:
                metrics.billableOutputTokens?.[modelName]?.total ??
                buckets.reduce(
                  (sum, bucket) => sum + billableOutputTokens(bucket.tokens),
                  0,
                ),
              pricing: pricing?.[modelName],
            });
            if (cost != null) {
              lines.push(
                `  ${t('Estimated cost: ${{cost}}', { cost: cost.toFixed(4) })}`,
              );
            }
          }
          if (lines.length === 0) {
            lines.push(t('No model usage data yet.'));
          }
          return {
            type: 'message',
            messageType: 'info',
            content: lines.join('\n'),
          };
        }
        context.ui.addItem(
          {
            type: MessageType.MODEL_STATS,
          },
          Date.now(),
        );
      },
    },
    {
      name: 'tools',
      get description() {
        return t('Show tool-specific usage statistics.');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: (context: CommandContext): MessageActionReturn | void => {
        if (context.executionMode !== 'interactive') {
          const { metrics } = context.session.stats;
          const { tools } = metrics;
          const toolNames = Object.keys(tools.byName);
          const content =
            toolNames.length > 0
              ? [
                  t('Tool calls: {{total}} ({{success}} ok, {{fail}} fail)', {
                    total: String(tools.totalCalls),
                    success: String(tools.totalSuccess),
                    fail: String(tools.totalFail),
                  }),
                  ...toolNames.map((name) => `  ${name}`),
                ].join('\n')
              : t('No tool usage data yet.');
          return { type: 'message', messageType: 'info', content };
        }
        context.ui.addItem(
          {
            type: MessageType.TOOL_STATS,
          },
          Date.now(),
        );
      },
    },
    {
      name: 'skills',
      get description() {
        return t('Show skill-specific usage statistics.');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: (context: CommandContext): MessageActionReturn | void => {
        if (context.executionMode !== 'interactive') {
          const skills =
            context.session.stats.metrics.skills ?? EMPTY_SKILL_METRICS;
          return {
            type: 'message',
            messageType: 'info',
            content: formatSkillStats(skills),
          };
        }
        context.ui.addItem(
          {
            type: MessageType.SKILL_STATS,
          },
          Date.now(),
        );
      },
    },
    {
      name: 'daily',
      altNames: ['day'],
      get description() {
        return t('Show daily token usage statistics.');
      },
      argumentHint: '[YYYY-MM-DD]',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: (context: CommandContext, args: string) =>
        showTokenUsageStats(context, 'day', args),
    },
    {
      name: 'monthly',
      altNames: ['month'],
      get description() {
        return t('Show monthly token usage statistics.');
      },
      argumentHint: '[YYYY-MM]',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: (context: CommandContext, args: string) =>
        showTokenUsageStats(context, 'month', args),
    },
    {
      name: 'export',
      get description() {
        return t('Export token usage statistics to CSV or JSON.');
      },
      argumentHint:
        '<daily|monthly> [date|month] [--format csv|json] [--output path]',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: async (
        context: CommandContext,
        args: string,
      ): Promise<MessageActionReturn | void> => {
        const result = await writeStatsExport(context, args);
        if (context.executionMode !== 'interactive') {
          return result;
        }
        addInteractiveMessage(
          context,
          result.content,
          result.messageType === 'error' ? MessageType.ERROR : MessageType.INFO,
        );
      },
    },
  ],
};
