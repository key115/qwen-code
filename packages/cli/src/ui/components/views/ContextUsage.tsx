/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /context コマンドの結果（履歴アイテム type 'context_usage'）を描画する
// Ink（React ベースのターミナル UI ライブラリ）コンポーネント。
// - データは ui/commands/contextCommand.ts が組み立て、components/HistoryItemDisplay.tsx から props として渡される。
// - コンテキストウィンドウ（モデルが一度に扱えるトークン上限）の使用率をプログレスバーで示し、
//   システムプロンプト・ツール定義・メモリファイル・スキル・会話メッセージなどカテゴリ別の内訳を表示する。
// - 自動圧縮（auto-compact）の 3 段階しきい値（warn / auto / hard）と現在の段階も表示する。
// - `/context detail` のときは showDetails=true となり、ツール・ファイル・スキルごとの明細を出す。
// - ラベル幅定数は context-usage-labels.test.ts で翻訳ラベルが列幅に収まるかの検証に使われる。
// 【補足】ui/opentui/item-projection.ts の projectContextUsage() はこの画面と同等の内容をテキスト化する（表示の同等性を保つ必要がある）。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import type {
  ContextCategoryBreakdown,
  ContextMemoryDetail,
  ContextSkillDetail,
  ContextThresholds,
  ContextTier,
  ContextToolDetail,
} from '../../types.js';
import { t } from '../../../i18n/index.js';

// Progress bar characters
// プログレスバーに使う文字
const FILLED = '\u2588'; // █ - filled block （塗りつぶしブロック。使用済み）
const BUFFER = '\u2592'; // ▒ - medium shade (autocompact buffer) （中間の網掛け。自動圧縮用の予約バッファ）
const EMPTY = '\u2591'; // ░ - light shade (free space) （薄い網掛け。空き領域）

// 【補足】表示領域の内側の横幅（文字数）。各行・プログレスバーをこの幅に揃える。
const CONTENT_WIDTH = 56;
/** Label column of a category row; a wider translated label wraps the row. （カテゴリ行のラベル列幅。翻訳後のラベルがこれより広いと行が折り返される） */
export const CATEGORY_LABEL_WIDTH = 24;
/** Label column of a compaction-threshold row. （圧縮しきい値行のラベル列幅） */
export const THRESHOLD_LABEL_WIDTH = 22;
/** Label column of a loaded skill's body sub-row. （読み込み済みスキルの本文サブ行のラベル列幅） */
export const BODY_LOADED_LABEL_WIDTH = 30;

// 【補足】ContextUsage コンポーネントの props。breakdown はカテゴリ別トークン数（ContextCategoryBreakdown、ui/types.ts）、
// builtinTools 以降の配列は showDetails 時の明細表示に使う。
interface ContextUsageProps {
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: ContextCategoryBreakdown;
  builtinTools: ContextToolDetail[];
  mcpTools: ContextToolDetail[];
  instructionFiles?: ContextMemoryDetail[];
  memoryFiles: ContextMemoryDetail[];
  skills: ContextSkillDetail[];
  /** True when totalTokens is estimated (no API call yet) （totalTokens が推定値のとき true。まだ API 呼び出しがない） */
  isEstimated?: boolean;
  /** When true, show per-item detail breakdowns. Default: false (compact). （true なら項目ごとの明細を表示。既定は false＝簡易表示） */
  showDetails?: boolean;
}

/**
 * Truncate a string to maxLen, appending '…' if truncated.
 *
 * 日本語
 * 文字列を maxLen 文字に切り詰め、切り詰めた場合は末尾に '…' を付ける。
 */
function truncateName(name: string, maxLen: number): string {
  if (name.length <= maxLen) return name;
  return name.slice(0, maxLen - 1) + '\u2026';
}

/**
 * Format token count for display (e.g. 1234 -> "1.2k", 123456 -> "123.5k")
 *
 * 日本語
 * トークン数を表示用に整形する（例: 1234 → "1.2k"、123456 → "123.5k"）。
 */
function formatTokens(tokens: number): string {
  // 999,950 rounds to 1000.0k, so it belongs in the next unit.
  // 999,950 は丸めると 1000.0k になってしまうので、1 つ上の単位（m）で表示する。
  if (tokens >= 999_950) {
    return `${(tokens / 1_000_000).toFixed(1)}m`;
  }
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return `${tokens}`;
}

/**
 * Render a three-segment progress bar: used | autocompact buffer | free space.
 *
 * 日本語
 * 3 区間のプログレスバー（使用済み | 自動圧縮バッファ | 空き）を描画する。
 * 【補足】実際の描画順は「使用済み → 空き → バッファ」（JSX の並び）で、バッファは右端に置かれる。
 * バッファ区間は「100% − 使用率」を上限にクランプし、使用済みと重ならないようにしている。
 * 各区間の文字数は四捨五入で計算し、空き区間で端数を吸収して全体幅を width に合わせる。
 */
const ProgressBar: React.FC<{
  usedPercentage: number;
  bufferPercentage: number;
  width: number;
}> = ({ usedPercentage, bufferPercentage, width }) => {
  const usedCount = Math.round((Math.min(usedPercentage, 100) / 100) * width);
  const bufferCount = Math.round(
    (Math.min(bufferPercentage, 100 - usedPercentage) / 100) * width,
  );
  const freeCount = Math.max(0, width - usedCount - bufferCount);

  const usedStr = FILLED.repeat(Math.max(0, usedCount));
  const freeStr = EMPTY.repeat(Math.max(0, freeCount));
  const bufferStr = BUFFER.repeat(Math.max(0, bufferCount));

  // Used color: accent by default, warning/error at high usage.
  // 使用済み区間の色: 通常はアクセント色、使用率が高いと警告色（60% 超）/ エラー色（80% 超）。
  let usedColor = theme.text.accent;
  if (usedPercentage > 80) {
    usedColor = theme.status.error;
  } else if (usedPercentage > 60) {
    usedColor = theme.status.warning;
  }

  return (
    <Text>
      <Text color={usedColor}>{usedStr}</Text>
      <Text color={theme.text.secondary}>{freeStr}</Text>
      <Text color={theme.status.warning}>{bufferStr}</Text>
    </Text>
  );
};

/**
 * Format percentage for display, showing ">100%" when exceeding limit.
 *
 * 日本語
 * 割合を表示用に整形する。上限を超えた場合は ">100%" と表示する。
 * 【補足】ウィンドウサイズが 0 以下（不明）のときはゼロ除算を避けて '0.0' を返す。
 */
function formatPercentage(tokens: number, contextWindowSize: number): string {
  if (contextWindowSize <= 0) return '0.0';
  const percentage = (tokens / contextWindowSize) * 100;
  if (percentage > 100) {
    return '>100';
  }
  return percentage.toFixed(1);
}

/**
 * A row showing a category with its token count and percentage.
 *
 * 日本語
 * カテゴリ名・トークン数・割合を 1 行で表示する行コンポーネント。
 * 【補足】記号列（幅 2）・ラベル列（CATEGORY_LABEL_WIDTH）・右寄せの数値列の 3 列構成。
 * isOverLimit が true なら数値を赤（エラー色）で表示する。
 */
const CategoryRow: React.FC<{
  symbol: string;
  label: string;
  tokens: number;
  contextWindowSize: number;
  symbolColor?: string;
  isOverLimit?: boolean;
}> = ({
  symbol,
  label,
  tokens,
  contextWindowSize,
  symbolColor,
  isOverLimit,
}) => {
  const percentageStr = formatPercentage(tokens, contextWindowSize);
  const tokenStr = `${formatTokens(tokens)} ${t('tokens')} (${percentageStr}%)`;

  return (
    <Box width={CONTENT_WIDTH}>
      <Box width={2}>
        <Text color={symbolColor || theme.text.secondary}>{symbol}</Text>
      </Box>
      <Box width={CATEGORY_LABEL_WIDTH}>
        <Text color={theme.text.primary}>{label}</Text>
      </Box>
      <Box flexGrow={1} justifyContent="flex-end">
        <Text color={isOverLimit ? theme.status.error : theme.text.secondary}>
          {tokenStr}
        </Text>
      </Box>
    </Box>
  );
};

/**
 * A row inside the "Compaction thresholds" section: label + token count, with
 * a left-edge marker when the current usage has crossed this tier.
 *
 * 日本語
 * 「圧縮しきい値（Compaction thresholds）」セクション内の 1 行。ラベルとトークン数を表示し、
 * 現在の使用量がこの段階に達している場合は左端にマーカー（▶）を付ける。
 */
const ThresholdRow: React.FC<{
  label: string;
  tokens: number;
  isCurrent?: boolean;
  hint?: string;
}> = ({ label, tokens, isCurrent, hint }) => {
  const tokenStr = `${formatTokens(tokens)} ${t('tokens')}`;
  return (
    <Box width={CONTENT_WIDTH}>
      <Box width={2}>
        <Text color={isCurrent ? theme.status.warning : theme.text.secondary}>
          {isCurrent ? '▶' : ' '}
        </Text>
      </Box>
      <Box width={THRESHOLD_LABEL_WIDTH}>
        <Text color={theme.text.primary}>{label}</Text>
      </Box>
      <Box flexGrow={1} justifyContent="flex-end">
        <Text color={theme.text.secondary}>
          {tokenStr}
          {hint ? `  ${hint}` : ''}
        </Text>
      </Box>
    </Box>
  );
};

/**
 * Color associated with each compaction tier — green for safe, escalating to
 * red for hard. Keep these aligned with how `theme.status.*` is used elsewhere
 * so the tier badge feels native to the existing design.
 *
 * 日本語
 * 圧縮段階（tier）ごとの色。safe は緑、段階が上がるにつれて hard の赤まで強まる。
 * 段階表示が既存デザインに馴染むよう、他の箇所での `theme.status.*` の使い方と揃えておくこと。
 */
function tierColor(tier: ContextTier): string {
  switch (tier) {
    case 'safe':
      return theme.status.success;
    case 'warn':
      return theme.status.warning;
    case 'auto':
      return theme.status.warning;
    case 'hard':
      return theme.status.error;
    default:
      return theme.text.secondary;
  }
}

/**
 * Renders the three-tier compaction threshold ladder (warn / auto / hard) with
 * the effective window and a current-tier marker. Source of the data is
 * `breakdown.thresholds` + `breakdown.currentTier`, which the context command
 * derives from `computeThresholds()` in core.
 *
 * 日本語
 * 3 段階の圧縮しきい値（warn / auto / hard）を、実効ウィンドウ（effective window）と
 * 現在段階のマーカー付きで描画する。データ元は `breakdown.thresholds` と `breakdown.currentTier` で、
 * /context コマンド（ui/commands/contextCommand.ts）が core の `computeThresholds()` から算出する。
 * 【補足】warn は警告表示、auto は自動圧縮（会話履歴の要約）が走る閾値、hard は連続失敗ブレーカーを無視して
 * 自動圧縮を強制発動する閾値（core の services/chatCompressionService.ts の CompactionThresholds を参照）。
 */
const CompactionThresholds: React.FC<{
  thresholds: ContextThresholds;
  currentTier: ContextTier;
}> = ({ thresholds, currentTier }) => (
  <Box flexDirection="column" marginTop={1}>
    <Text bold color={theme.text.primary}>
      {t('Compaction thresholds')}
    </Text>
    <ThresholdRow
      label={t('Effective window')}
      tokens={thresholds.effectiveWindow}
    />
    <ThresholdRow
      label={t('Warn threshold')}
      tokens={thresholds.warn}
      isCurrent={currentTier === 'warn'}
    />
    <ThresholdRow
      label={t('Auto threshold')}
      tokens={thresholds.auto}
      isCurrent={currentTier === 'auto'}
    />
    <ThresholdRow
      label={t('Hard threshold')}
      tokens={thresholds.hard}
      isCurrent={currentTier === 'hard'}
    />
    <Box width={CONTENT_WIDTH}>
      <Box width={2}>
        <Text> </Text>
      </Box>
      <Box width={THRESHOLD_LABEL_WIDTH}>
        <Text color={theme.text.primary}>{t('Current tier')}</Text>
      </Box>
      <Box flexGrow={1} justifyContent="flex-end">
        <Text bold color={tierColor(currentTier)}>
          {currentTier}
        </Text>
      </Box>
    </Box>
  </Box>
);

/**
 * A detail row for individual items (MCP tools, memory files, skills).
 *
 * 日本語
 * 個別項目（MCP ツール、メモリファイル、スキルなど）の明細行。
 * 【補足】名前は DETAIL_NAME_MAX_LEN（30 文字）で切り詰めて表示する。
 */
const DETAIL_NAME_MAX_LEN = 30;

const DetailRow: React.FC<{
  name: string;
  tokens: number;
}> = ({ name, tokens }) => {
  const tokenStr =
    tokens > 0 ? `${formatTokens(tokens)} ${t('tokens')}` : `0 ${t('tokens')}`;
  return (
    <Box width={CONTENT_WIDTH} paddingLeft={2}>
      <Text color={theme.text.secondary}>{'\u2514'} </Text>
      <Box width={32}>
        <Text color={theme.text.link}>
          {truncateName(name, DETAIL_NAME_MAX_LEN)}
        </Text>
      </Box>
      <Box flexGrow={1} justifyContent="flex-end">
        <Text color={theme.text.secondary}>{tokenStr}</Text>
      </Box>
    </Box>
  );
};

// 【補足】本体コンポーネント。大きく 3 パートで構成される。
// 1. ヘッダー: トークン数が未取得（hasTokenCount=false）なら推定値である旨のヒント、
//    取得済みならモデル名・ウィンドウサイズ・プログレスバー・凡例（Used / Cached prefix / Free / Autocompact buffer）。
// 2. カテゴリ別内訳と圧縮しきい値（常に表示）。
// 3. showDetails 時の項目別明細、またはそうでなければ「/context detail」の案内。
// 【補足】props の分割代入で `instructionFiles = []` のように既定値を指定している（Java にはない構文）。
export const ContextUsage: React.FC<ContextUsageProps> = ({
  modelName,
  totalTokens,
  contextWindowSize,
  breakdown,
  builtinTools,
  mcpTools,
  instructionFiles = [],
  memoryFiles,
  skills,
  isEstimated,
  showDetails = false,
}) => {
  // 【補足】指示ファイル（instructionFiles、例: QWEN.md / AGENTS.md）が別カテゴリとして集計されている場合は、
  // memoryFiles は自動メモリのみを指すためラベルを 'Auto memory' に切り替える。
  const memoryLabel =
    breakdown.instructionFiles === undefined ? 'Memory files' : 'Auto memory';
  const hasTokenCount = totalTokens > 0;
  const percentage =
    contextWindowSize > 0 ? (totalTokens / contextWindowSize) * 100 : 0;
  const isOverLimit = percentage > 100;

  // Sort detail items by token count (descending) for better readability
  // 見やすさのため、明細項目をトークン数の降順に並べ替える
  // 【補足】`[...arr].sort()` で配列をコピーしてからソートし、props の配列を直接変更（破壊）しないようにしている。
  const sortedBuiltinTools = [...builtinTools].sort(
    (a, b) => b.tokens - a.tokens,
  );
  const sortedMcpTools = [...mcpTools].sort((a, b) => b.tokens - a.tokens);
  const sortedMemoryFiles = [...memoryFiles].sort(
    (a, b) => b.tokens - a.tokens,
  );
  // Sort skills: loaded first, then by total token cost descending
  // スキルの並び順: 読み込み済みを先頭にし、その後は合計トークンコストの降順
  // 【補足】`!a.loaded !== !b.loaded` は undefined も false として扱うための真偽値正規化。
  // bodyTokens は本文を読み込んだスキルだけが持つので `?? 0`（null/undefined なら 0）で補う。
  const sortedSkills = [...skills].sort((a, b) => {
    if (!a.loaded !== !b.loaded) return a.loaded ? -1 : 1;
    const aTotal = a.tokens + (a.bodyTokens ?? 0);
    const bTotal = b.tokens + (b.bodyTokens ?? 0);
    return bTotal - aTotal;
  });

  // 【補足】以下の JSX 内の英語コメントの訳（JSX 内には日本語を書き足さないため、ここにまとめる）:
  // - Title: タイトル
  // - No API data yet — show hint instead of progress bar:
  //   まだ API の使用量データがないので、プログレスバーの代わりにヒントを表示する
  // - Estimated categories; they include the conversation after /model, /restore or a resume (#12235):
  //   推定によるカテゴリ表示。/model・/restore・セッション再開の後は会話分も含む
  // - Model name + context window info: モデル名とコンテキストウィンドウ情報
  // - Progress bar — three segments: used | free | buffer:
  //   プログレスバー（使用済み | 空き | バッファ の 3 区間）
  // - Warning when context exceeds limit: コンテキストが上限を超えたときの警告
  // - Legend — same layout as CategoryRow for alignment:
  //   凡例。位置を揃えるため CategoryRow と同じレイアウトを使う
  // - Annotation, not a category: the cached prefix spans several categories:
  //   これは注記でありカテゴリではない。キャッシュ済みプレフィックスは複数カテゴリにまたがるため
  // - Breakdown header: 内訳の見出し
  // - Show Messages whenever a token count is available, or when an estimated history
  //   (after /model, /restore or a resume) drives the tier:
  //   トークン数が取得済みのとき、または /model・/restore・再開後の推定履歴が段階判定を左右するときは
  //   Messages 行を表示する
  // - Three-tier compaction thresholds — visible even when isEstimated ...:
  //   3 段階の圧縮しきい値。API 呼び出し前でも自動圧縮の全体像が分かるよう、推定値のときも表示する
  // - Built-in tools / MCP Tools / Memory files / Skills detail:
  //   組み込みツール / MCP ツール / メモリファイル / スキルの明細（スキルは読み込み済みなら本文分をサブ行で表示）
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
    >
      {/* Title */}
      <Text bold color={theme.text.accent}>
        {t('Context Usage')}
      </Text>
      <Box height={1} />

      {!hasTokenCount ? (
        <>
          {/* No API data yet — show hint instead of progress bar */}
          <Box marginBottom={1}>
            <Text color={theme.status.warning} italic>
              {breakdown.messages > 0
                ? t(
                    'No provider usage yet. These are local estimates, including the conversation.',
                  )
                : t('No API response yet. Send a message to see actual usage.')}
            </Text>
          </Box>

          {/* Estimated categories; they include the conversation after
              /model, /restore or a resume (#12235). */}
          <Text bold color={theme.text.primary}>
            {breakdown.messages > 0
              ? t('Estimated usage, including the conversation')
              : t('Estimated pre-conversation overhead')}
          </Text>
          <Text color={theme.text.secondary}>
            {t('Model')}: {modelName}
            {'  '}
            {t('Context window')}: {formatTokens(contextWindowSize)}{' '}
            {t('tokens')}
          </Text>
          <Box height={1} />
        </>
      ) : (
        <>
          {/* Model name + context window info */}
          <Box width={CONTENT_WIDTH} marginBottom={1}>
            <Text color={theme.text.secondary}>
              {t('Model')}: {modelName}
            </Text>
            <Box flexGrow={1} justifyContent="flex-end">
              <Text color={theme.text.secondary}>
                {t('Context window')}: {formatTokens(contextWindowSize)}{' '}
                {t('tokens')}
              </Text>
            </Box>
          </Box>
          {isEstimated && (
            <Box marginBottom={1}>
              <Text color={theme.status.warning} italic>
                {t(
                  'Token usage is estimated until provider usage is received.',
                )}
              </Text>
            </Box>
          )}
          {/* Progress bar — three segments: used | free | buffer */}
          <Box width={CONTENT_WIDTH}>
            <ProgressBar
              usedPercentage={Math.min(percentage, 100)}
              bufferPercentage={
                contextWindowSize > 0
                  ? (breakdown.autocompactBuffer / contextWindowSize) * 100
                  : 0
              }
              width={CONTENT_WIDTH}
            />
          </Box>
          {/* Warning when context exceeds limit */}
          {isOverLimit && (
            <Box marginBottom={1}>
              <Text color={theme.status.error}>
                {t('Context exceeds limit! Use /compress or /clear to reduce.')}
              </Text>
            </Box>
          )}
          <Box height={1} />
          {/* Legend — same layout as CategoryRow for alignment */}
          <CategoryRow
            symbol={FILLED}
            label={t('Used')}
            tokens={totalTokens}
            contextWindowSize={contextWindowSize}
            symbolColor={isOverLimit ? theme.status.error : theme.text.accent}
            isOverLimit={isOverLimit}
          />
          {/* Annotation, not a category: the cached prefix spans several categories. */}
          {(breakdown.cachedTokens ?? 0) > 0 && (
            <CategoryRow
              symbol={FILLED}
              label={t('Cached prefix')}
              tokens={breakdown.cachedTokens!}
              contextWindowSize={contextWindowSize}
              symbolColor={theme.text.secondary}
            />
          )}
          <CategoryRow
            symbol={EMPTY}
            label={t('Free')}
            tokens={breakdown.freeSpace}
            contextWindowSize={contextWindowSize}
            symbolColor={theme.text.secondary}
          />
          <CategoryRow
            symbol={BUFFER}
            label={t('Autocompact buffer')}
            tokens={breakdown.autocompactBuffer}
            contextWindowSize={contextWindowSize}
            symbolColor={theme.status.warning}
          />
          <Box height={1} />

          {/* Breakdown header */}
          <Text bold color={theme.text.primary}>
            {t('Usage by category')}
          </Text>
        </>
      )}

      <CategoryRow
        symbol={FILLED}
        label={t('System prompt')}
        tokens={breakdown.systemPrompt}
        contextWindowSize={contextWindowSize}
        symbolColor={theme.text.accent}
      />
      <CategoryRow
        symbol={FILLED}
        label={t('Built-in tools')}
        tokens={breakdown.builtinTools}
        contextWindowSize={contextWindowSize}
        symbolColor={theme.text.accent}
      />
      {breakdown.mcpTools > 0 && (
        <CategoryRow
          symbol={FILLED}
          label={t('MCP tools')}
          tokens={breakdown.mcpTools}
          contextWindowSize={contextWindowSize}
          symbolColor={theme.text.accent}
        />
      )}
      {breakdown.instructionFiles !== undefined && (
        <CategoryRow
          symbol={FILLED}
          label={t('Instruction files')}
          tokens={breakdown.instructionFiles}
          contextWindowSize={contextWindowSize}
          symbolColor={theme.text.accent}
        />
      )}
      <CategoryRow
        symbol={FILLED}
        label={t(memoryLabel)}
        tokens={breakdown.memoryFiles}
        contextWindowSize={contextWindowSize}
        symbolColor={theme.text.accent}
      />
      <CategoryRow
        symbol={FILLED}
        label={t('Skills')}
        tokens={breakdown.skills}
        contextWindowSize={contextWindowSize}
        symbolColor={theme.text.accent}
      />
      {(breakdown.startupContext ?? 0) > 0 && (
        <CategoryRow
          symbol={FILLED}
          label={t('Startup context')}
          tokens={breakdown.startupContext!}
          contextWindowSize={contextWindowSize}
          symbolColor={theme.text.accent}
        />
      )}
      {/* Show Messages whenever a token count is available, or when an
          estimated history (after /model, /restore or a resume) drives the
          tier. */}
      {(hasTokenCount || breakdown.messages > 0) && (
        <CategoryRow
          symbol={FILLED}
          label={t('Messages')}
          tokens={breakdown.messages}
          contextWindowSize={contextWindowSize}
          symbolColor={theme.text.accent}
        />
      )}

      {/* Three-tier compaction thresholds — visible even when isEstimated so
          the user can see the auto-compact landscape before any API call. */}
      {breakdown.thresholds && breakdown.currentTier && (
        <CompactionThresholds
          thresholds={breakdown.thresholds}
          currentTier={breakdown.currentTier}
        />
      )}

      {showDetails ? (
        <>
          {/* Built-in tools detail */}
          {sortedBuiltinTools.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text bold color={theme.text.primary}>
                {t('Built-in tools')}
              </Text>
              {sortedBuiltinTools.map((tool) => (
                <DetailRow
                  key={tool.name}
                  name={tool.name}
                  tokens={tool.tokens}
                />
              ))}
            </Box>
          )}

          {/* MCP Tools detail */}
          {sortedMcpTools.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text bold color={theme.text.primary}>
                {t('MCP tools')}
              </Text>
              {sortedMcpTools.map((tool) => (
                <DetailRow
                  key={tool.name}
                  name={tool.name}
                  tokens={tool.tokens}
                />
              ))}
            </Box>
          )}

          {instructionFiles.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text bold color={theme.text.primary}>
                {t('Instruction files')}
              </Text>
              {[...instructionFiles]
                .sort((a, b) => b.tokens - a.tokens)
                .map((file) => (
                  <DetailRow
                    key={file.path}
                    name={file.path}
                    tokens={file.tokens}
                  />
                ))}
            </Box>
          )}
          {/* Memory files detail */}
          {sortedMemoryFiles.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text bold color={theme.text.primary}>
                {t(memoryLabel)}
              </Text>
              {sortedMemoryFiles.map((file) => (
                <DetailRow
                  key={file.path}
                  name={file.path}
                  tokens={file.tokens}
                />
              ))}
            </Box>
          )}

          {/* Skills detail */}
          {sortedSkills.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text bold color={theme.text.primary}>
                {t('Skills')}
              </Text>
              {sortedSkills.map((skill) => (
                <Box key={skill.name} flexDirection="column">
                  <Box width={CONTENT_WIDTH} paddingLeft={2}>
                    <Text color={theme.text.secondary}>{'\u2514'} </Text>
                    <Box width={32}>
                      <Text color={theme.text.link}>
                        {truncateName(skill.name, DETAIL_NAME_MAX_LEN)}
                      </Text>
                    </Box>
                    <Box flexGrow={1} justifyContent="flex-end">
                      <Text color={theme.text.secondary}>
                        {formatTokens(skill.tokens)} {t('tokens')}
                      </Text>
                    </Box>
                  </Box>
                  {skill.loaded &&
                    skill.bodyTokens != null &&
                    skill.bodyTokens > 0 && (
                      <Box width={CONTENT_WIDTH} paddingLeft={4}>
                        <Text color={theme.text.secondary}>{'  \u2514'} </Text>
                        <Box width={BODY_LOADED_LABEL_WIDTH}>
                          <Text color={theme.text.secondary} italic>
                            {t('body loaded')}
                          </Text>
                        </Box>
                        <Box flexGrow={1} justifyContent="flex-end">
                          <Text color={theme.status.success}>
                            +{formatTokens(skill.bodyTokens)} {t('tokens')}
                          </Text>
                        </Box>
                      </Box>
                    )}
                </Box>
              ))}
            </Box>
          )}
        </>
      ) : (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} italic>
            {t('Run /context detail for per-item breakdown.')}
          </Text>
        </Box>
      )}
    </Box>
  );
};
