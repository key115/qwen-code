/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * InputPrompt behavior model for the OpenTUI composer (PR1 slice: real
 * InputPrompt port).
 *
 * Framework-neutral port of the decision logic inside the original ink
 * `InputPrompt` (packages/cli/src/ui/components/InputPrompt.tsx) and its
 * completion hooks, so the OpenTUI renderer reproduces the same behavior:
 *
 *  - completion-mode detection (AT `@path`, line-led SLASH `/cmd`, mid-input
 *    `/cmd`) — mirrors useCommandCompletion's cursor-line scan exactly,
 *    including the backslash-escaped-space boundary rule;
 *  - slash suggestions ranked like useSlashCompletion's fuzzy path (fzf
 *    v2 over names + altNames, strength/priority/recency-weighted ordering,
 *    prefix fallback when fzf cannot run);
 *  - suggestion acceptance with the original trailing-space rule
 *    (directories keep the caret adjacent so `@dir/` can be continued);
 *  - submit decisions (trim guard, trailing-`\` becomes a newline);
 *  - the double-Esc clear state machine (arm → 500ms window → clear);
 *  - history edge decisions feeding the ported InputHistory.
 *
 * The OpenTUI component owns the Ink text buffer and keyboard; it delegates
 * completion and submission decisions here.
 *
 * 日本語
 * OpenTUI の入力欄（composer）向けの InputPrompt の振る舞いモデル（PR1 スライス:
 * 実際の InputPrompt の移植）。
 *
 * 元の ink の `InputPrompt`（packages/cli/src/ui/components/InputPrompt.tsx）とその補完フックの
 * 内部にある判断ロジックをフレームワーク非依存に移植したもので、OpenTUI レンダラーが
 * 同じ振る舞いを再現できるようにする:
 *
 *  - 補完モードの検出（AT `@path`、行頭の SLASH `/cmd`、入力途中の `/cmd`）。
 *    useCommandCompletion のカーソル行の走査を、バックスラッシュでエスケープされた空白の
 *    境界規則も含めてそのまま再現する;
 *  - スラッシュコマンド候補の順位付けは useSlashCompletion のあいまい検索（fuzzy）経路と同様
 *    （name + altNames に対する fzf v2、一致の強さ/優先度/最近の利用で重み付けした並び順、
 *    fzf が使えない場合は前方一致にフォールバック）;
 *  - 候補の確定時は元と同じ末尾空白の規則に従う（ディレクトリの場合はキャレットを直後に
 *    置いたままにし、`@dir/` の続きを入力できるようにする）;
 *  - 送信の判断（空白だけなら送信しないガード、末尾の `\` は改行になる）;
 *  - Esc 2 回押しでのクリアの状態機械（待機開始 → 500ms の時間枠 → クリア）;
 *  - 移植した InputHistory に渡す、履歴の端での判断。
 *
 * OpenTUI コンポーネントは Ink のテキストバッファとキーボードを持ち、補完と送信の判断は
 * ここに委譲する。
 */

// 【補足】このファイルの役割: input-prompt.tsx（OpenTUI の入力欄コンポーネント）が使う
// 「純粋な判断ロジック」の集まり。UI フレームワークに依存しないので単体テストしやすい。
// 主な内容: カーソル座標の変換 → 補完対象の検出（detectCompletionTarget）→
// 候補の生成（スラッシュ/サブコマンド/引数/@パス）→ 候補の適用 → 送信判断 → Esc 2 回押しの状態機械。

import { Fzf, type FzfResultItem } from 'fzf';
import type { Suggestion, SuggestionCategory } from '../utils/suggestions.js';
import { MAX_SUGGESTIONS_TO_SHOW } from '../utils/suggestions.js';
import {
  CommandKind,
  type CommandCompletionItem,
  type SlashCommand,
} from '../commands/types.js';
import {
  findMidInputSlashCommand,
  isMidInputCompletableCommand,
  isSlashCommand,
} from '../utils/commandUtils.js';
import {
  isStackedSkillCompletableCommand,
  isValidStackedSkillPrefix,
} from '../commands/commands.js';
import {
  getCommandDisplayName,
  getCommandSourceBadge,
} from '../../services/commandMetadata.js';
import { getCachedStringWidth, toCodePoints } from '../utils/textUtils.js';
import type { InputHistory } from './input-history.js';
import type { RecentSlashCommands } from '../hooks/useSlashCompletion.js';

export { MAX_SUGGESTIONS_TO_SHOW };

// ── OpenTUI cursor coordinate conversion ──────────────────────────────────
//
// The pinned @opentui/core reports cursor coordinates in display-width
// (terminal-cell) units: edit-buffer.zig's Cursor documents "row, col in
// display-width coordinates" with "offset: Global display-width offset from
// buffer start", and text-buffer-iterators.zig's coordsToOffset computes
// line_start_weight + col where the rope weighs each newline as 1. The
// helpers in this module work in code-point units (toCodePoints
// coordinates, matching the ink ports they were derived from). These pure
// legacy converters describe scalar-width coordinates. Editing now uses the
// existing Ink buffer directly: grapheme/display positions are not invertible.
// Native mouse/view projection lives in text-buffer-view.ts.
//
// 日本語
// ── OpenTUI のカーソル座標の変換 ──
// 固定されたバージョンの @opentui/core は、カーソル座標を表示幅（端末のセル）単位で報告する:
// edit-buffer.zig の Cursor には「row, col は表示幅の座標」「offset: バッファ先頭からの
// 全体での表示幅オフセット」と記載されており、text-buffer-iterators.zig の coordsToOffset は
// line_start_weight + col を計算する（rope 構造では改行 1 つの重みを 1 とする）。このモジュールの
// ヘルパーはコードポイント単位（toCodePoints の座標で、移植元の ink の実装と同じ）で動作する。
// これらの純粋な旧来の変換関数は、スカラー幅の座標を記述するものである。現在の編集処理は
// 既存の Ink バッファを直接使っている: 書記素（grapheme）/表示上の位置は逆変換できないため。
// ネイティブのマウス/ビューの射影は text-buffer-view.ts にある。
// 【補足】例: "a日b" の場合、コードポイントの添字は a=0, 日=1, b=2 だが、表示幅（全角は 2 セル）の
// 列は a=0, 日=1, b=3 になる。以下の 4 関数はこの 2 つの座標系を相互に変換する。

const codePointWidth = (cp: string): number => getCachedStringWidth(cp);

/** Display-width column within one line → code-point index in that line. （1 行内の表示幅の列 → その行のコードポイント添字） */
export function displayColToCodePointIndex(
  line: string,
  displayCol: number,
): number {
  const codePoints = toCodePoints(line);
  let width = 0;
  for (let i = 0; i < codePoints.length; i++) {
    if (width >= displayCol) return i;
    width += codePointWidth(codePoints[i]!);
  }
  return codePoints.length;
}

/** Code-point index in a line → display-width column. （行内のコードポイント添字 → 表示幅の列） */
export function codePointIndexToDisplayCol(
  line: string,
  index: number,
): number {
  const codePoints = toCodePoints(line);
  const limit = Math.min(index, codePoints.length);
  let width = 0;
  for (let i = 0; i < limit; i++) {
    width += codePointWidth(codePoints[i]!);
  }
  return width;
}

/** Global display-width offset over the whole buffer → code-point index. （バッファ全体での表示幅オフセット → コードポイント添字） */
export function displayOffsetToCodePointIndex(
  text: string,
  displayOffset: number,
): number {
  let index = 0;
  let width = 0;
  for (const line of text.split('\n')) {
    const codePoints = toCodePoints(line);
    for (const cp of codePoints) {
      if (width >= displayOffset) return index;
      width += codePointWidth(cp);
      index++;
    }
    // The rope weighs the newline itself as 1 in the global offset.
    // rope 構造では、全体オフセットにおいて改行自体の重みを 1 とする。
    if (width >= displayOffset) return index;
    width += 1;
    index++;
  }
  return index;
}

/** Code-point index over the whole buffer → global display-width offset. （バッファ全体でのコードポイント添字 → 全体での表示幅オフセット） */
export function codePointIndexToDisplayOffset(
  text: string,
  index: number,
): number {
  const codePoints = toCodePoints(text);
  const limit = Math.min(index, codePoints.length);
  let width = 0;
  for (let i = 0; i < limit; i++) {
    width += codePoints[i] === '\n' ? 1 : codePointWidth(codePoints[i]!);
  }
  return width;
}

// 【補足】補完モード。IDLE = 補完なし、AT = `@` によるファイルパス補完、SLASH = `/` コマンド補完。
// TS の文字列 enum は Java の enum に近いが、値は単なる文字列として実行時に存在する。
export enum CompletionMode {
  IDLE = 'IDLE',
  AT = 'AT',
  SLASH = 'SLASH',
}

// 【補足】detectCompletionTarget() の結果。「カーソル行のどの範囲（start〜end）を、
// どのモードで、どんな入力（query）として補完するか」を表す。
export interface CompletionTarget {
  mode: CompletionMode;
  /** The partial text being completed (path for AT, `/partial` for SLASH). （補完中の部分文字列。AT ならパス、SLASH なら `/partial`） */
  query: string;
  /** Code-point column on the cursor line where replacement begins. （カーソル行で置換を開始するコードポイント列） */
  start: number;
  /** Code-point column on the cursor line where replacement ends. （カーソル行で置換を終了するコードポイント列） */
  end: number;
  /** SLASH-only completion surface (ink slashCompletionContext parity): a
   * mid-input token completes against a filtered command pool, a
   * stacked-skill continuation against another; line-led commands see the
   * full registry. */
  // SLASH 専用の補完対象の範囲（ink の slashCompletionContext と同等）: 入力途中のトークンは
  // 絞り込んだコマンド群に対して、スキルの連結（stacked-skill）の続きは別の群に対して補完され、
  // 行頭のコマンドは登録済みの全コマンドを対象にする。
  slashContext?: 'mid-input' | 'stacked-skill';
}

/** Escape-aware space scan shared by the forward/backward AT scans. （AT の前方/後方走査で共有する、エスケープを考慮した空白判定） */
// 【補足】直前に連続するバックスラッシュの数が偶数ならエスケープされていない空白。
// 例: "a\ b" の空白はエスケープ済み（パスの一部）、"a\\ b" の空白は区切り。
function isUnescapedSpace(codePoints: string[], index: number): boolean {
  if (codePoints[index] !== ' ') return false;
  let backslashCount = 0;
  for (let j = index - 1; j >= 0 && codePoints[j] === '\\'; j--) {
    backslashCount++;
  }
  return backslashCount % 2 === 0;
}

/**
 * ink isExactMidInputModelInvocableCommand port (useCommandCompletion): a
 * canonical-name exact match routes through the ghost-text fallback instead
 * of the dropdown, so an altName still surfaces via fzf there.
 *
 * 日本語
 * ink の isExactMidInputModelInvocableCommand の移植（useCommandCompletion）: 正式名との
 * 完全一致はドロップダウンではなくゴーストテキストのフォールバックに回される。そのため
 * 別名（altName）はそちらで引き続き fzf により候補に出る。
 */
function isExactMidInputModelInvocableCommand(
  partialCommand: string,
  slashCommands: readonly SlashCommand[],
): boolean {
  const query = partialCommand.toLowerCase();
  return slashCommands.some(
    (cmd) =>
      isMidInputCompletableCommand(cmd) && cmd.name.toLowerCase() === query,
  );
}

/**
 * Port of the completion-mode detection in useCommandCompletion.tsx: scan the
 * cursor line backward for an `@` reference first (so `@` after a slash
 * command still triggers file search), then the slash-command cases.
 * `cursorOffset` is the absolute code-point offset in `text` (for the
 * mid-input slash scan); `cursorCol` is the column within `lines[cursorRow]`.
 *
 * 日本語
 * useCommandCompletion.tsx にある補完モード検出の移植: まずカーソル行を後ろ向きに走査して
 * `@` 参照を探し（スラッシュコマンドの後の `@` でもファイル検索が起動するように）、
 * 次にスラッシュコマンドの各ケースを調べる。`cursorOffset` は `text` 全体での絶対的な
 * コードポイントオフセット（入力途中のスラッシュ走査用）、`cursorCol` は `lines[cursorRow]` 内の列。
 * 【補足】判定順:
 *   1. カーソルから左へ走査し、エスケープされていない空白に当たる前に「行頭または空白直後の `@`」を
 *      見つけたら AT モード（`@` の次からカーソル右側の次の空白までを query にする）。
 *   2. 入力途中の `/token`（空白の直後）なら、スキル連結または通常の入力途中として SLASH モード。
 *   3. 1 行目がスラッシュコマンドで始まっていれば、行全体を query とする SLASH モード。
 *   4. どれでもなければ null（補完なし）。
 * 呼び出し元は input-prompt.tsx（入力内容・カーソル移動のたびに補完状態を再計算する）。
 */
export function detectCompletionTarget(
  lines: readonly string[],
  cursorRow: number,
  cursorCol: number,
  text: string,
  cursorOffset: number,
  slashCommands: readonly SlashCommand[] = [],
): CompletionTarget | null {
  const currentLine = lines[cursorRow] || '';
  const codePoints = toCodePoints(currentLine);

  for (let i = cursorCol - 1; i >= 0; i--) {
    const char = codePoints[i];
    if (char === ' ') {
      if (isUnescapedSpace(codePoints, i)) break;
    } else if (
      char === '@' &&
      (i === 0 || /\s/.test(codePoints[i - 1] ?? ''))
    ) {
      let end = codePoints.length;
      for (let k = cursorCol; k < codePoints.length; k++) {
        if (isUnescapedSpace(codePoints, k)) {
          end = k;
          break;
        }
      }
      const pathStart = i + 1;
      return {
        mode: CompletionMode.AT,
        query: codePoints.slice(pathStart, end).join(''),
        start: pathStart,
        end,
      };
    }
  }

  // Mid-input slash token (preceded by whitespace, cursor at the token end).
  // ink gating (useCommandCompletion): the token completes only as a
  // stacked-skill continuation or regular mid-input text — not as the
  // line-led command itself and not as a slash argument — and an exact
  // model-invocable name suppresses the dropdown (ghost text owns it).
  // 入力途中のスラッシュトークン（直前が空白で、カーソルがトークンの末尾にある）。
  // ink の判定（useCommandCompletion）: このトークンが補完されるのは、スキル連結の続き、
  // または通常の入力途中のテキストとしてのみで、行頭のコマンドそのものやスラッシュコマンドの
  // 引数としては補完しない。また、モデルから呼び出せるコマンド名と完全一致する場合は
  // ドロップダウンを出さない（ゴーストテキストが担当する）。
  // 【補足】startOnLine は、全体オフセット midCmd.startPos をカーソル行内の列に直したもの
  // （前の行までのコードポイント数 + 改行 1 つ分を引く）。
  const midCmd = findMidInputSlashCommand(text, cursorOffset);
  if (midCmd) {
    const lineStartOffset = toCodePoints(
      lines.slice(0, cursorRow).join('\n'),
    ).length;
    const startOnLine =
      midCmd.startPos - (cursorRow === 0 ? 0 : lineStartOffset + 1);
    if (startOnLine >= 0) {
      const beforeToken = codePoints.slice(0, startOnLine).join('');
      const isInitialCommandOnFirstLine =
        cursorRow === 0 &&
        isSlashCommand(currentLine.trim()) &&
        beforeToken.trim().length === 0;
      const prefix = toCodePoints(text).slice(0, midCmd.startPos).join('');
      const isStackedSkill =
        !isInitialCommandOnFirstLine &&
        isValidStackedSkillPrefix(prefix, slashCommands);
      const isSlashLedInput = isSlashCommand(prefix.trimStart());
      const isRegularMidInput =
        !isInitialCommandOnFirstLine && !isSlashLedInput;
      if (
        isStackedSkill ||
        (isRegularMidInput &&
          !isExactMidInputModelInvocableCommand(
            midCmd.partialCommand,
            slashCommands,
          ))
      ) {
        return {
          mode: CompletionMode.SLASH,
          query: midCmd.token,
          start: startOnLine,
          end: startOnLine + midCmd.token.length,
          slashContext: isStackedSkill ? 'stacked-skill' : 'mid-input',
        };
      }
    }
  }

  // Line-led slash command: only on the first line, like the original
  // (isSlashCommand — '/' led, not '//' or '/*', not a bare path).
  // 行頭のスラッシュコマンド: 元と同じく 1 行目のみ対象（isSlashCommand — '/' で始まり、
  // '//' や '/*' ではなく、単なるパスでもないもの）。
  if (cursorRow === 0 && isSlashCommand(currentLine.trim())) {
    return {
      mode: CompletionMode.SLASH,
      query: currentLine,
      start: 0,
      end: codePoints.length,
    };
  }

  return null;
}

/**
 * Command pool for a SLASH target (ink slashCommandsForCompletion parity):
 * mid-input tokens see only model-invocable non-hidden commands,
 * stacked-skill continuations only stacked-skill commands, and line-led
 * commands the full registry.
 *
 * 日本語
 * SLASH の補完対象に使うコマンド群（ink の slashCommandsForCompletion と同等）: 入力途中の
 * トークンはモデルから呼び出せる非表示でないコマンドだけ、スキル連結の続きはスキル連結可能な
 * コマンドだけ、行頭のコマンドは登録済みの全コマンドを対象にする。
 */
export function slashCommandPool(
  target: CompletionTarget,
  slashCommands: readonly SlashCommand[],
): readonly SlashCommand[] {
  if (target.slashContext === 'stacked-skill') {
    return slashCommands.filter(isStackedSkillCompletableCommand);
  }
  if (target.slashContext === 'mid-input') {
    return slashCommands.filter(isMidInputCompletableCommand);
  }
  return slashCommands;
}

/**
 * Ranking strength mirroring useSlashCompletion's CommandMatchStrength:
 * fuzzy hits rank below segment-boundary prefixes (`mcp-servers` for `se`),
 * which rank below plain prefixes, which rank below exact matches.
 *
 * 日本語
 * 順位付けに使う一致の強さ。useSlashCompletion の CommandMatchStrength を写したもの:
 * あいまい一致は区切り位置での前方一致（`se` に対する `mcp-servers`）より下、それは単純な
 * 前方一致より下、それは完全一致より下に並ぶ。
 * 【補足】`const enum` はコンパイル時に数値リテラルへインライン展開される enum で、実行時の
 * オブジェクトは生成されない。数値が大きいほど強い一致。
 */
const enum MatchStrength {
  FUZZY = 0,
  SEGMENT_PREFIX = 1,
  PREFIX = 2,
  EXACT = 3,
}

// 【補足】順位付け用に 1 候補分の比較材料をまとめたもの（compareRankedMatches で使う）。
interface RankedMatch {
  command: SlashCommand;
  strength: MatchStrength;
  completionPriority: number;
  recentScore: number;
  isAliasMatch: boolean;
  score: number;
  start: number;
  itemLength: number;
  originalIndex: number;
  matchedAlias?: string;
}

// 【補足】「最近使った」ボーナスが 0 まで減衰するまでの時間（10 分）。
const RECENT_DECAY_MS = 10 * 60 * 1000;

// 【補足】start の直前の文字が区切り文字（- _ / 空白）なら、そこは単語の区切り位置。
function isSegmentBoundary(value: string, start: number): boolean {
  if (start <= 0) {
    return false;
  }
  return ['-', '_', '/', ' '].includes(value[start - 1] ?? '');
}

/** useSlashCompletion's getCommandMatchStrength port (fzf `start` aware). （useSlashCompletion の getCommandMatchStrength の移植。fzf の一致開始位置 `start` を考慮する） */
function getMatchStrength(
  matchedValue: string,
  query: string,
  start: number,
): MatchStrength {
  const normalizedValue = matchedValue.toLowerCase();
  const normalizedQuery = query.toLowerCase();
  if (normalizedValue === normalizedQuery) return MatchStrength.EXACT;
  if (normalizedValue.startsWith(normalizedQuery)) return MatchStrength.PREFIX;
  if (
    start > 0 &&
    normalizedValue.slice(start).startsWith(normalizedQuery) &&
    isSegmentBoundary(normalizedValue, start)
  ) {
    return MatchStrength.SEGMENT_PREFIX;
  }
  return MatchStrength.FUZZY;
}

/** useSlashCompletion's getRecentScore port (count × 10 + fresh-use bonus). （useSlashCompletion の getRecentScore の移植。使用回数 × 10 + 直近使用ボーナス） */
// 【補足】直近使用ボーナスは使用直後に 10 点で、RECENT_DECAY_MS（10 分）かけて線形に 0 へ減る。
function getRecentScore(
  command: SlashCommand,
  recentCommands?: RecentSlashCommands,
  now = Date.now(),
): number {
  const recent = recentCommands?.get(command.name);
  if (!recent) return 0;
  const ageMs = Math.max(0, now - recent.usedAt);
  return recent.count * 10 + 10 * Math.max(0, 1 - ageMs / RECENT_DECAY_MS);
}

// 【補足】fzf が一致した文字列が別名（altName）なら、その別名を返す（正式名なら undefined）。
function getMatchedAlias(
  command: SlashCommand,
  matchedValue: string,
): string | undefined {
  return command.altNames?.find(
    (altName) => altName.toLowerCase() === matchedValue.toLowerCase(),
  );
}

/**
 * useSlashCompletion's compareRankedCommandMatches port: match strength, then
 * completionPriority, then name-over-alias, then recency, then fzf score,
 * match position, item length, and registration order.
 *
 * 日本語
 * useSlashCompletion の compareRankedCommandMatches の移植: 一致の強さ、次に completionPriority、
 * 次に別名より正式名を優先、次に最近の利用、次に fzf のスコア、一致位置、項目の長さ、
 * 登録順の順で比較する。
 * 【補足】`a || b || c` の連鎖は「最初に 0 以外になった差」を返すイディオム。Java の
 * Comparator.comparing(...).thenComparing(...) に相当する。負なら left が先、正なら right が先。
 */
function compareRankedMatches(left: RankedMatch, right: RankedMatch): number {
  const leftIsName = left.matchedAlias === undefined ? 1 : 0;
  const rightIsName = right.matchedAlias === undefined ? 1 : 0;
  return (
    right.strength - left.strength ||
    right.completionPriority - left.completionPriority ||
    rightIsName - leftIsName ||
    right.recentScore - left.recentScore ||
    right.score - left.score ||
    left.start - right.start ||
    left.itemLength - right.itemLength ||
    left.originalIndex - right.originalIndex
  );
}

/** Case-insensitive name-or-altName exact match (useCommandParser parity). （大文字小文字を区別しない、正式名または別名との完全一致。useCommandParser と同等） */
function matchesCommandName(cmd: SlashCommand, part: string): boolean {
  return (
    cmd.name.toLowerCase() === part.toLowerCase() ||
    cmd.altNames?.some((alt) => alt.toLowerCase() === part.toLowerCase()) ||
    false
  );
}

/** Tree-parse result for one `/…` composer query (code-point positions). （入力欄の `/…` クエリ 1 つをコマンドツリーとして解析した結果。位置はコードポイント単位） */
export interface CommandParseResult {
  hasTrailingSpace: boolean;
  /** Fully resolved command path parts (e.g. ['directory', 'add']). （完全に解決できたコマンドパスの各部分。例: ['directory', 'add']） */
  commandPathParts: string[];
  /** The token currently being typed (after the resolved path). （解決済みパスの後ろで現在入力中のトークン） */
  partial: string;
  /** Commands to complete at this level (root list or a subCommands list). （この階層で補完対象となるコマンド群。ルートの一覧または subCommands の一覧） */
  currentLevel: readonly SlashCommand[] | undefined;
  /** Deepest command matched by the resolved path (argument-completion owner). （解決済みパスで一致した最も深いコマンド。引数補完の担当者） */
  leafCommand: SlashCommand | null;
  /** Set when `partial` exactly names a command that itself has subCommands. （`partial` が、自身もサブコマンドを持つコマンド名と完全一致したときに設定される） */
  exactMatchAsParent: SlashCommand | undefined;
  /** True when the leaf command's `completion()` should supply suggestions. （末端コマンドの `completion()` が候補を出すべきなら true） */
  isArgumentCompletion: boolean;
  /** Argument string passed to `completion()` (the in-progress last word). （`completion()` に渡す引数文字列。入力中の最後の単語） */
  argumentString: string;
  /** `invocation.raw` parity for the completion context. （補完コンテキスト用の `invocation.raw` と同等の値） */
  invocationRaw: string;
}

/**
 * Port of useSlashCompletion's useCommandParser: walks the command tree part
 * by part (`/cmd sub partial`), drilling into `subCommands`, so `/directory `
 * offers `add` and `/curator pin ` reaches the pin subcommand's argument
 * completion. MCP prompt commands stop the walk like the original.
 *
 * 日本語
 * useSlashCompletion の useCommandParser の移植: コマンドツリーを部分ごと（`/cmd sub partial`）に
 * たどり、`subCommands` へ降りていく。これにより `/directory ` では `add` が候補に出て、
 * `/curator pin ` では pin サブコマンドの引数補完に到達する。MCP プロンプトのコマンドでは
 * 元と同様にたどるのを止める。
 * 【補足】手順:
 *   1. 先頭の '/' を除いて空白で分割。末尾が空白でなければ最後の語を partial（入力中）とする。
 *   2. 確定した各語で currentLevel からコマンドを探し、見つかれば subCommands へ降りる。
 *      見つからなければ候補なし（currentLevel = []）。
 *   3. partial がサブコマンドを持つコマンド名と完全一致すれば、その下の階層を補完対象にする。
 *   4. 末端コマンドが completion() を持ち、引数位置にいるなら引数補完モード。
 */
export function parseSlashCommandQuery(
  query: string | null,
  slashCommands: readonly SlashCommand[],
): CommandParseResult {
  if (!query) {
    return {
      hasTrailingSpace: false,
      commandPathParts: [],
      partial: '',
      currentLevel: slashCommands,
      leafCommand: null,
      exactMatchAsParent: undefined,
      isArgumentCompletion: false,
      argumentString: '',
      invocationRaw: '/',
    };
  }

  const fullPath = query.startsWith('/') ? query.substring(1) : query;
  const hasTrailingSpace = query.endsWith(' ');
  const rawParts = fullPath.split(/\s+/).filter((p) => p);
  let commandPathParts = rawParts;
  let partial = '';

  if (!hasTrailingSpace && rawParts.length > 0) {
    partial = rawParts[rawParts.length - 1] ?? '';
    commandPathParts = rawParts.slice(0, -1);
  }

  let currentLevel: readonly SlashCommand[] | undefined = slashCommands;
  let leafCommand: SlashCommand | null = null;

  for (const part of commandPathParts) {
    if (!currentLevel) {
      leafCommand = null;
      currentLevel = [];
      break;
    }
    const found = currentLevel.find((cmd) => matchesCommandName(cmd, part));
    if (found) {
      leafCommand = found;
      currentLevel = found.subCommands as readonly SlashCommand[] | undefined;
      if (found.kind === CommandKind.MCP_PROMPT) {
        break;
      }
    } else {
      leafCommand = null;
      currentLevel = [];
      break;
    }
  }

  let exactMatchAsParent: SlashCommand | undefined;
  if (!hasTrailingSpace && currentLevel) {
    exactMatchAsParent = currentLevel.find(
      (cmd) => matchesCommandName(cmd, partial) && cmd.subCommands,
    );
    if (exactMatchAsParent) {
      leafCommand = exactMatchAsParent;
      currentLevel = exactMatchAsParent.subCommands;
      partial = '';
    }
  }

  const depth = commandPathParts.length;
  const isArgumentCompletion = !!(
    leafCommand?.completion &&
    (hasTrailingSpace ||
      (rawParts.length > depth && depth > 0 && partial !== ''))
  );

  const invocationParts = [...commandPathParts];
  if (partial) invocationParts.push(partial);

  return {
    hasTrailingSpace,
    commandPathParts,
    partial,
    currentLevel,
    leafCommand,
    exactMatchAsParent,
    isArgumentCompletion,
    // useCommandParser feeds only the in-progress last word to completion().
    // useCommandParser は入力中の最後の単語だけを completion() に渡す。
    argumentString: partial,
    invocationRaw: `/${invocationParts.join(' ')}`,
  };
}

/**
 * Port of useSlashCompletion's useCompletionPositions: the replacement range
 * RELATIVE TO THE QUERY string (query[0] is the leading '/'), in code points.
 *
 * 日本語
 * useSlashCompletion の useCompletionPositions の移植: 置換範囲を「クエリ文字列に対する相対位置」
 * （query[0] は先頭の '/'）としてコードポイント単位で返す。
 * 【補足】末尾が空白、またはサブコマンドを持つ親と完全一致 → 末尾に挿入（start = end = 長さ）。
 * 入力中の語があり引数補完中 → 引数部分を置換。入力中の語があるだけ → その語を置換。
 * それ以外 → '/' の後ろ全体を置換。
 */
export function slashCompletionPositions(
  query: string,
  parsed: CommandParseResult,
): { start: number; end: number } {
  const queryLength = toCodePoints(query).length;
  const { hasTrailingSpace, partial, exactMatchAsParent } = parsed;

  if (hasTrailingSpace || exactMatchAsParent) {
    return { start: queryLength, end: queryLength };
  }
  if (partial) {
    if (parsed.isArgumentCompletion) {
      const commandSoFar = `/${parsed.commandPathParts.join(' ')}`;
      const argStartIndex =
        toCodePoints(commandSoFar).length +
        (parsed.commandPathParts.length > 0 ? 1 : 0);
      return { start: argStartIndex, end: queryLength };
    }
    return {
      start: queryLength - toCodePoints(partial).length,
      end: queryLength,
    };
  }
  return { start: 1, end: queryLength };
}

/**
 * Port of useSlashCompletion's usePerfectMatch: the typed query already names
 * a runnable command exactly, so Enter should submit instead of accepting a
 * suggestion.
 *
 * 日本語
 * useSlashCompletion の usePerfectMatch の移植: 入力済みのクエリが実行可能なコマンド名と
 * 既に完全一致しているので、Enter は候補の確定ではなく送信として扱うべき状態かを判定する。
 * 【補足】「実行可能」= action を持つコマンド（サブコマンドの入れ物だけのコマンドは除く）。
 */
export function isPerfectSlashMatch(parsed: CommandParseResult): boolean {
  if (parsed.hasTrailingSpace) return false;
  if (parsed.leafCommand && parsed.partial === '') {
    return !!parsed.leafCommand.action;
  }
  if (parsed.currentLevel) {
    return parsed.currentLevel.some(
      (cmd) => matchesCommandName(cmd, parsed.partial) && cmd.action,
    );
  }
  return false;
}

/**
 * {@link isPerfectSlashMatch} for a target detected from the buffer as it
 * stands right now, so a caller holding a key event can answer without the
 * published completion state — that state is render-derived and trails the
 * buffer by a render, and reading it on Enter accepts the row of an earlier
 * keystroke instead of submitting what was typed.
 *
 * 日本語
 * 現時点のバッファから検出した補完対象に対する {@link isPerfectSlashMatch}。これにより、
 * キーイベントを処理中の呼び出し側が、公開済みの補完状態に頼らずに判定できる。その状態は
 * 描画から導出されるため 1 描画分バッファより遅れており、Enter のときにそれを読むと、
 * 入力された内容を送信する代わりに、1 つ前のキー入力時点の候補行を確定してしまう。
 */
export function isPerfectMatchForTarget(
  target: CompletionTarget,
  slashCommands: readonly SlashCommand[],
): boolean {
  if (target.mode !== CompletionMode.SLASH) return false;
  return isPerfectSlashMatch(
    parseSlashCommandQuery(
      target.query,
      slashCommandPool(target, slashCommands),
    ),
  );
}

/**
 * Suggestion builder over one command level, porting useSlashCompletion's
 * useCommandSuggestions: an empty partial lists every visible command with
 * recently-used ones first; a non-empty partial goes through the fzf fuzzy
 * matcher (names AND altNames indexed, case-insensitive, v2 algorithm) with
 * the prefix fallback when fzf cannot run. Ranking follows the original's
 * compareRankedCommandMatches (strength → completionPriority → name-over-
 * alias → recency → fzf score → position → length → registration order).
 *
 * 日本語
 * 1 つのコマンド階層に対する候補生成。useSlashCompletion の useCommandSuggestions の移植:
 * 入力中の語が空なら表示対象のコマンドをすべて、最近使ったものを先頭にして並べる。空でなければ
 * fzf のあいまい一致（正式名と別名の両方を索引化、大文字小文字を区別しない、v2 アルゴリズム）に
 * かけ、fzf が動かない場合は前方一致にフォールバックする。並び順は元の compareRankedCommandMatches に
 * 従う（一致の強さ → completionPriority → 別名より正式名 → 最近の利用 → fzf スコア → 位置 →
 * 長さ → 登録順）。
 */
export function subcommandSuggestions(
  parsed: CommandParseResult,
  recentCommands?: RecentSlashCommands,
): Suggestion[] {
  const level = parsed.currentLevel ?? [];
  const visible = level.filter((cmd) => cmd.description && !cmd.hidden);
  const partial = parsed.partial;

  if (partial === '') {
    const ranked = visible.map((cmd, originalIndex): RankedMatch => {
      const isAliasMatch = false;
      return {
        command: cmd,
        // Every candidate matches an empty query the same way; the recent-
        // first ordering below is what actually differentiates rows.
        // 空のクエリにはすべての候補が同じように一致する。実際に行の順序を分けるのは
        // 下の「最近使ったもの優先」の並び替えである。
        strength: MatchStrength.PREFIX,
        completionPriority: cmd.completionPriority ?? 0,
        recentScore: getRecentScore(cmd, recentCommands),
        isAliasMatch,
        score: 0,
        start: 0,
        itemLength: cmd.name.length,
        originalIndex,
        matchedAlias: undefined,
      };
    });
    ranked.sort((left, right) => {
      // Recently used commands are the most prominent with no query typed.
      // クエリ未入力のときは、最近使ったコマンドを最も目立つ位置に置く。
      const recentDifference = right.recentScore - left.recentScore;
      if (recentDifference !== 0) {
        return recentDifference;
      }
      return compareRankedMatches(left, right);
    });
    return ranked.map((match) =>
      toCommandSuggestion(match.command, undefined, true),
    );
  }

  const ranked = fuzzyOrPrefixSuggestions(
    level,
    visible,
    partial,
    recentCommands,
  );
  return ranked.map((match) =>
    toCommandSuggestion(match.command, match.matchedAlias, false),
  );
}

interface FzfCommandCacheEntry {
  fzf: Fzf<string[]>;
  commandMap: Map<string, SlashCommand>;
}

// One Fzf instance per command-level array — keyed by the level's stable
// reference (a subCommands array or the root list), NOT the filtered copy
// the caller builds (which would defeat the WeakMap on every keystroke).
// コマンド階層の配列ごとに Fzf インスタンスを 1 つ持つ。キーは階層の安定した参照
// （subCommands の配列またはルートの一覧）であり、呼び出し側が作る絞り込み済みのコピーではない
// （コピーをキーにすると、キー入力のたびに WeakMap のキャッシュが効かなくなる）。
// 【補足】WeakMap はキーのオブジェクトが他から参照されなくなると、エントリーごと GC で回収される
// Map。コマンド一覧が再読み込みで差し替わっても古い Fzf インスタンスがメモリに残らない。
const fzfInstanceCache = new WeakMap<
  readonly SlashCommand[],
  FzfCommandCacheEntry
>();

// 【補足】指定階層の Fzf インスタンスを取得（キャッシュに無ければ生成）する。索引には
// 表示対象のコマンドの正式名と別名の両方を入れ、commandMap で「一致した文字列 → コマンド」を引けるようにする。
// 生成に失敗した場合は null を返し、呼び出し側は前方一致にフォールバックする。
function getFzfForCommands(
  commands: readonly SlashCommand[],
): FzfCommandCacheEntry | null {
  if (commands.length === 0) return null;
  const cached = fzfInstanceCache.get(commands);
  if (cached) return cached;

  const commandItems: string[] = [];
  const commandMap = new Map<string, SlashCommand>();
  commands.forEach((cmd) => {
    if (cmd.description && !cmd.hidden) {
      commandItems.push(cmd.name);
      commandMap.set(cmd.name, cmd);
      cmd.altNames?.forEach((alt) => {
        commandItems.push(alt);
        commandMap.set(alt, cmd);
      });
    }
  });
  if (commandItems.length === 0) return null;

  try {
    const entry: FzfCommandCacheEntry = {
      fzf: new Fzf(commandItems, {
        fuzzy: 'v2',
        casing: 'case-insensitive',
      }),
      commandMap,
    };
    fzfInstanceCache.set(commands, entry);
    return entry;
  } catch {
    return null;
  }
}

/**
 * fzf-ranked matches with the prefix fallback (useCommandSuggestions's
 * performFuzzySearch + getPrefixSuggestions), keeping the best match per
 * command when both a name and an alias hit. `level` is the cache-key
 * source; `visible` its description/hidden-filtered view.
 *
 * 日本語
 * fzf で順位付けした一致と、前方一致へのフォールバック（useCommandSuggestions の
 * performFuzzySearch + getPrefixSuggestions）。正式名と別名の両方が一致した場合は、
 * コマンドごとに最も良い一致だけを残す。`level` はキャッシュのキーの出所で、`visible` はそれを
 * 説明の有無/hidden で絞り込んだもの。
 */
function fuzzyOrPrefixSuggestions(
  level: readonly SlashCommand[],
  visible: readonly SlashCommand[],
  partial: string,
  recentCommands?: RecentSlashCommands,
): RankedMatch[] {
  const fzfInstance = getFzfForCommands(level);
  if (fzfInstance) {
    try {
      const results = fzfInstance.fzf.find(partial);
      // Registration order over the full level (the original indexes
      // commandsToSearch the same way; fzf only holds visible items).
      // 登録順は階層全体に対するもの（元の実装も commandsToSearch を同じように添字付けしている。
      // fzf が保持しているのは表示対象の項目だけ）。
      const commandOrder = new Map(level.map((cmd, index) => [cmd, index]));
      const best = new Map<SlashCommand, RankedMatch>();
      results.forEach((result: FzfResultItem) => {
        const cmd = fzfInstance.commandMap.get(result.item);
        const originalIndex = cmd ? commandOrder.get(cmd) : undefined;
        if (!cmd || originalIndex === undefined) return;
        const match: RankedMatch = {
          command: cmd,
          strength: getMatchStrength(result.item, partial, result.start),
          completionPriority: cmd.completionPriority ?? 0,
          recentScore: getRecentScore(cmd, recentCommands),
          isAliasMatch: result.item !== cmd.name,
          score: result.score,
          start: result.start,
          itemLength: result.item.length,
          originalIndex,
          matchedAlias: getMatchedAlias(cmd, result.item),
        };
        const existing = best.get(cmd);
        if (!existing || compareRankedMatches(match, existing) < 0) {
          best.set(cmd, match);
        }
      });
      return Array.from(best.values()).sort(compareRankedMatches);
    } catch {
      // fall through to the prefix path
      // 前方一致の経路へ処理を流す
    }
  }
  return prefixSuggestions(visible, partial, recentCommands);
}

/**
 * The deterministic prefix fallback (useSlashCompletion's
 * getPrefixSuggestions): exact matches score 100, plain prefixes 80.
 *
 * 日本語
 * 決定的（結果が常に同じ）な前方一致のフォールバック（useSlashCompletion の
 * getPrefixSuggestions）: 完全一致は 100 点、単純な前方一致は 80 点。
 */
function prefixSuggestions(
  visible: readonly SlashCommand[],
  partial: string,
  recentCommands?: RecentSlashCommands,
): RankedMatch[] {
  const lowerPartial = partial.toLowerCase();
  const ranked: RankedMatch[] = [];
  visible.forEach((cmd, originalIndex) => {
    const matchedValues = [cmd.name, ...(cmd.altNames ?? [])].filter((value) =>
      value.toLowerCase().startsWith(lowerPartial),
    );
    if (matchedValues.length === 0) return;
    const best = matchedValues
      .map((matchedValue): RankedMatch => {
        const exact = matchedValue.toLowerCase() === lowerPartial;
        const isAliasMatch = matchedValue !== cmd.name;
        return {
          command: cmd,
          strength: exact ? MatchStrength.EXACT : MatchStrength.PREFIX,
          completionPriority: cmd.completionPriority ?? 0,
          recentScore: getRecentScore(cmd, recentCommands),
          isAliasMatch,
          score: exact ? 100 : 80,
          start: 0,
          itemLength: matchedValue.length,
          originalIndex,
          matchedAlias: isAliasMatch ? matchedValue : undefined,
        };
      })
      .sort(compareRankedMatches)[0];
    if (best) ranked.push(best);
  });
  return ranked.sort(compareRankedMatches);
}

/**
 * One-shot synchronous slash suggestions for a query. Argument completion is
 * async (per-command `completion()` calls) and owned by the composer, so it
 * reports no suggestions here — check `parseSlashCommandQuery(...).
 * isArgumentCompletion` first.
 *
 * 日本語
 * クエリに対する 1 回限りの同期的なスラッシュコマンド候補。引数補完は非同期（コマンドごとの
 * `completion()` 呼び出し）で入力欄側が担当するので、ここでは候補を返さない。先に
 * `parseSlashCommandQuery(...).isArgumentCompletion` を確認すること。
 */
export function slashSuggestions(
  query: string,
  commands: readonly SlashCommand[],
  recentCommands?: RecentSlashCommands,
): Suggestion[] {
  const parsed = parseSlashCommandQuery(query, commands);
  if (parsed.isArgumentCompletion) return [];
  return subcommandSuggestions(parsed, recentCommands);
}

/** Maps `command.completion()` results onto suggestions (ink toSuggestion). （`command.completion()` の結果を候補に変換する。ink の toSuggestion と同等） */
// 【補足】completion() は文字列または CommandCompletionItem を返し得る。value の無い項目は捨てる。
// `...(cond && { isDirectory })` は、条件が真のときだけプロパティを足すスプレッドのイディオム
// （偽なら `...false` となり何も足されない）。
export function commandCompletionItemsToSuggestions(
  items: ReadonlyArray<string | CommandCompletionItem>,
): Suggestion[] {
  return items
    .map((item): Suggestion | null => {
      if (typeof item === 'string') {
        return { label: item, value: item };
      }
      if (!item.value) {
        return null;
      }
      return {
        label: item.label ?? item.value,
        value: item.value,
        description: item.description,
        ...(item.isDirectory !== undefined && {
          isDirectory: item.isDirectory,
        }),
      };
    })
    .filter((suggestion): suggestion is Suggestion => suggestion !== null);
}

// 【補足】SlashCommand を候補一覧の 1 行（Suggestion）に変換する。label は表示名（一致した別名や
// 別名一覧を含み得る）、value は確定時に挿入する正式名。
function toCommandSuggestion(
  command: SlashCommand,
  matchedAlias?: string,
  includeAliases = false,
): Suggestion {
  return {
    label: getCommandDisplayName(command, { matchedAlias, includeAliases }),
    value: command.name,
    description: command.description,
    sourceBadge: getCommandSourceBadge(command) ?? undefined,
    argumentHint: command.argumentHint,
    matchedAlias,
    submitOnAccept: command.submitOnAccept,
  };
}

/** Result of accepting one suggestion into the cursor line. （候補 1 つをカーソル行に確定した結果） */
export interface AppliedCompletion {
  /** The new cursor-line text. （新しいカーソル行のテキスト） */
  line: string;
  /** Code-point column the caret lands on. （確定後にキャレットが置かれるコードポイント列） */
  cursorCol: number;
  /**
   * Set when the original would auto-submit on Enter-accept (leaf commands
   * with submitOnAccept): the `/name` text to submit instead of inserting.
   *
   * 日本語
   * 元の実装が Enter での確定時に自動送信する場合（submitOnAccept を持つ末端コマンド）に
   * 設定される: 挿入する代わりに送信すべき `/name` のテキスト。
   */
  submitNow?: string;
}

/**
 * Port of useCommandCompletion.handleAutocomplete's replacement rules for the
 * cursor line: replace [start, end) with the suggestion value, prepend a
 * space for mid-input inserts glued to prior text, and append a trailing
 * space unless one follows already — with the directory exception that keeps
 * tab-completing deeper possible.
 *
 * For SLASH targets, `slashRange` carries the query-relative replacement
 * positions computed by `slashCompletionPositions` (sub-command and argument
 * completion insert AFTER the leading '/', so the value is used verbatim).
 * Without it, the whole-token range is replaced and the leading '/' is
 * re-added (top-level command and `@` behavior).
 *
 * 日本語
 * useCommandCompletion.handleAutocomplete にあるカーソル行の置換規則の移植: [start, end) を
 * 候補の値で置き換え、入力途中への挿入で直前の文字にくっついている場合は空白を前置し、
 * 直後に空白が無ければ末尾に空白を付ける。ただしディレクトリは例外で、Tab でさらに深い階層の
 * 補完を続けられるよう空白を付けない。
 *
 * SLASH の補完対象では、`slashRange` に `slashCompletionPositions` が計算したクエリ相対の
 * 置換位置が入る（サブコマンドや引数の補完は先頭の '/' の「後ろ」に挿入するので、値をそのまま使う）。
 * これが無い場合はトークン全体の範囲を置き換え、先頭の '/' を付け直す（トップレベルの
 * コマンドと `@` の場合の挙動）。
 * 【補足】例: 行 "/dir" で候補 "directory" を確定 → "/directory "、キャレットは末尾。
 * `({ start, end } = target);` は既存の変数への分割代入（文の先頭が `{` だとブロックと
 * 解釈されるため括弧で囲む必要がある）。
 */
export function applyCompletion(
  currentLine: string,
  target: CompletionTarget,
  suggestion: Suggestion,
  viaEnter: boolean,
  slashRange?: { start: number; end: number },
): AppliedCompletion {
  const lineCodePoints = toCodePoints(currentLine);
  let start: number;
  let end: number;

  let suggestionText = suggestion.value;
  if (target.mode === CompletionMode.SLASH && slashRange) {
    start = target.start + slashRange.start;
    end = target.start + slashRange.end;
    if (
      start === end &&
      start > 1 &&
      lineCodePoints[start - 1] !== ' ' &&
      lineCodePoints[start - 1] !== '/'
    ) {
      suggestionText = ` ${suggestionText}`;
    }
  } else {
    ({ start, end } = target);
    if (target.mode === CompletionMode.SLASH) {
      if (
        start === end &&
        start > 1 &&
        lineCodePoints[start - 1] !== ' ' &&
        lineCodePoints[start - 1] !== '/'
      ) {
        suggestionText = ` ${suggestionText}`;
      }
      suggestionText = suggestionText.startsWith('/')
        ? suggestionText
        : `/${suggestionText}`;
    }
  }

  const charAfterCompletion = lineCodePoints[end];
  const isDirectory = suggestion.isDirectory;
  if (
    charAfterCompletion !== ' ' &&
    !(isDirectory && charAfterCompletion === undefined)
  ) {
    suggestionText += ' ';
  }

  const before = lineCodePoints.slice(0, start).join('');
  const after = lineCodePoints.slice(end).join('');
  const line = before + suggestionText + after;

  const submitNow =
    viaEnter && suggestion.submitOnAccept ? `/${suggestion.value}` : undefined;

  return {
    line,
    cursorCol: start + toCodePoints(suggestionText).length,
    submitNow,
  };
}

/** Fixed display order of `@` category tabs (ink's CATEGORY_ORDER). （`@` 補完のカテゴリタブの固定表示順。ink の CATEGORY_ORDER） */
// 【補足】`@` 補完の候補はファイルだけでなく、セッション・MCP リソース・拡張機能も含み得る。
const CATEGORY_ORDER: SuggestionCategory[] = [
  'file',
  'session',
  'mcp',
  'extension',
];

export type CompletionCategory = SuggestionCategory | 'all';

/**
 * Tabs for a raw `@` suggestion set. A single present category yields just
 * `['all']`, which is what keeps the bar hidden for files-only results.
 *
 * 日本語
 * `@` の生の候補集合に対するタブ一覧。存在するカテゴリが 1 つだけなら `['all']` だけを返し、
 * これによりファイルだけの結果ではタブバーが表示されない。
 */
export function atCategoryTabs(
  suggestions: readonly Suggestion[],
): CompletionCategory[] {
  const present = new Set(suggestions.map((s) => s.category ?? 'file'));
  const ordered = CATEGORY_ORDER.filter((c) => present.has(c));
  return ordered.length > 1 ? ['all', ...ordered] : ['all'];
}

// 【補足】選択中のタブで候補を絞り込む。category 未設定の候補はファイル扱い。
export function filterByCategory(
  suggestions: readonly Suggestion[],
  category: CompletionCategory,
): readonly Suggestion[] {
  return category === 'all'
    ? suggestions
    : suggestions.filter((s) => (s.category ?? 'file') === category);
}

/** Step one tab, wrapping; a tab that left the set falls back to `'all'`. （タブを 1 つ進める/戻す（端では折り返す）。選択中のタブが一覧から消えていれば `'all'` に戻る） */
export function nextCategory(
  tabs: readonly CompletionCategory[],
  active: CompletionCategory,
  direction: 1 | -1,
): CompletionCategory {
  const idx = tabs.indexOf(active);
  if (idx === -1) return 'all';
  return tabs[(idx + direction + tabs.length) % tabs.length];
}

/** What the view should show in the suggestion window. （候補ウィンドウに表示すべき内容） */
// 【補足】最大 MAX_SUGGESTIONS_TO_SHOW 件の表示窓を切り出す。選択中の項目（activeIndex）が
// 先頭の窓に収まる間は 0 から、はみ出したら選択項目が窓の最下段に来るようにずらす。
// hasMoreAbove/Below は「上/下にまだ候補がある」表示に使う。
export function suggestionWindow(
  suggestions: readonly Suggestion[],
  activeIndex: number,
): {
  visible: readonly Suggestion[];
  startIndex: number;
  hasMoreAbove: boolean;
  hasMoreBelow: boolean;
} {
  const startIndex = Math.max(
    0,
    Math.min(
      activeIndex <= 0 ? 0 : activeIndex - MAX_SUGGESTIONS_TO_SHOW + 1,
      Math.max(0, suggestions.length - MAX_SUGGESTIONS_TO_SHOW),
    ),
  );
  const visible = suggestions.slice(
    startIndex,
    startIndex + MAX_SUGGESTIONS_TO_SHOW,
  );
  return {
    visible,
    startIndex,
    hasMoreAbove: startIndex > 0,
    hasMoreBelow: startIndex + visible.length < suggestions.length,
  };
}

// 【補足】Enter 押下時の判断結果。noop = 何もしない、submit = text を送信、
// newline-continuation = 直前の `\` を消して改行を入れる（呼び出し側が実施）。
export type SubmitDecision =
  | { kind: 'noop' }
  | { kind: 'submit'; text: string }
  | { kind: 'newline-continuation' };

/**
 * Enter decision from the original SUBMIT handler: whitespace-only input is a
 * no-op; a `\` right before the caret becomes a newline (the backslash is
 * removed by the caller); otherwise submit the whole buffer.
 *
 * 日本語
 * 元の SUBMIT ハンドラーにある Enter の判断: 空白だけの入力なら何もしない。キャレットの直前が
 * `\` なら改行にする（バックスラッシュは呼び出し側が取り除く）。それ以外はバッファ全体を送信する。
 */
export function decideSubmit(
  text: string,
  cursorOffset: number,
): SubmitDecision {
  if (!text.trim()) return { kind: 'noop' };
  const codePoints = toCodePoints(text);
  if (cursorOffset > 0 && codePoints[cursorOffset - 1] === '\\') {
    return { kind: 'newline-continuation' };
  }
  return { kind: 'submit', text };
}

// ── large-paste collapsing (ink useBracketedPaste parity) ─────────────────
//
// Pastes over the thresholds fold into a `[Pasted Content N chars]`
// placeholder in the composer; the full text is restored when the buffer is
// submitted (InputPrompt.tsx LARGE_PASTE_* thresholds + pendingPastes).
//
// 日本語
// ── 大きな貼り付けの折りたたみ（ink の useBracketedPaste と同等） ──
// しきい値を超える貼り付けは、入力欄では `[Pasted Content N chars]` というプレースホルダーに
// 折りたたまれ、バッファを送信するときに全文が復元される（InputPrompt.tsx の LARGE_PASTE_* の
// しきい値 + pendingPastes）。
// 【補足】しきい値: 1000 文字超、または 10 行超。復元処理は ../utils/paste-placeholders.ts の
// expandPendingPastePlaceholders（このファイルから再エクスポートしている）。

export const LARGE_PASTE_CHAR_THRESHOLD = 1000;
export const LARGE_PASTE_LINE_THRESHOLD = 10;

/** Normalizes CRLF/CR pastes onto LF exactly like the original. （元とまったく同じく、CRLF/CR の貼り付けを LF に正規化する） */
export function normalizePastedText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Whether a normalized paste must collapse into a placeholder. （正規化済みの貼り付けをプレースホルダーに折りたたむべきか） */
export function isLargePaste(pasted: string): boolean {
  const charCount = [...pasted].length; // Unicode-aware, like the original （元と同様に Unicode を考慮。スプレッドでコードポイント単位に分割して数える）
  const lineCount = pasted.split('\n').length;
  return (
    charCount > LARGE_PASTE_CHAR_THRESHOLD ||
    lineCount > LARGE_PASTE_LINE_THRESHOLD
  );
}

/** The placeholder for one collapsed paste (ink nextLargePastePlaceholder). （折りたたんだ貼り付け 1 件分のプレースホルダー。ink の nextLargePastePlaceholder） */
// 【補足】同じ文字数の貼り付けが複数あれば、2 件目以降に " #2" のような番号を付けて区別する。
export function largePastePlaceholder(charCount: number, id: number): string {
  const base = `[Pasted Content ${charCount} chars]`;
  return id === 1 ? base : `${base} #${id}`;
}

/**
 * Allocates the next free placeholder id for a char count, marking it active
 * in `activeIds` so concurrent pastes of identical size get distinct ids
 * (ids freed by `freePastePlaceholderId` are reused, like the original).
 *
 * 日本語
 * 文字数ごとに次の空き番号を割り当て、`activeIds` に使用中として記録する。これにより同じ
 * サイズの貼り付けが同時に存在しても別々の番号になる（`freePastePlaceholderId` で解放された
 * 番号は、元と同様に再利用される）。
 * 【補足】activeIds は「文字数 → 使用中の番号の集合」の Map で、呼び出し側（input-prompt.tsx）が
 * 保持し、この関数がその場で書き換える（副作用あり）。
 */
export function nextLargePastePlaceholder(
  charCount: number,
  activeIds: Map<number, Set<number>>,
): string {
  const ids = activeIds.get(charCount) ?? new Set<number>();
  let id = 1;
  while (ids.has(id)) id++;
  ids.add(id);
  activeIds.set(charCount, ids);
  return largePastePlaceholder(charCount, id);
}

/** Parses a placeholder back into its char count and id. （プレースホルダー文字列を解析して文字数と番号に戻す） */
export function parsePastePlaceholder(
  placeholder: string,
): { charCount: number; id: number } | null {
  const match = /^\[Pasted Content (\d+) chars\](?: #(\d+))?$/.exec(
    placeholder,
  );
  if (!match) return null;
  return {
    charCount: Number(match[1]),
    id: match[2] ? Number(match[2]) : 1,
  };
}

/** Frees a placeholder id for reuse (backspace deleted the placeholder). （プレースホルダーの番号を解放して再利用可能にする。Backspace でプレースホルダーが削除されたとき） */
export function freePastePlaceholderId(
  activeIds: Map<number, Set<number>>,
  charCount: number,
  id: number,
): void {
  activeIds.get(charCount)?.delete(id);
}

export { expandPendingPastePlaceholders } from '../utils/paste-placeholders.js';

/** The double-Esc clear state machine (500ms arm window). （Esc 2 回押しでクリアする状態機械。待機の時間枠は 500ms） */
// 【補足】状態は timer の有無だけ: timer あり = 1 回目の Esc 後で 2 回目を待っている（armed）。
// 時間枠が過ぎるとタイマーのコールバックで timer=null に戻る。
export class EscapeClearModel {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly armWindowMs = 500) {}

  get armed(): boolean {
    return this.timer !== null;
  }

  /**
   * Returns the effect for one Esc press: 'clear' empties the buffer,
   * 'arm' awaits a second press, 'noop' ignores (empty buffer).
   *
   * 日本語
   * Esc 1 回の押下に対する効果を返す: 'clear' はバッファを空にする、'arm' は 2 回目の押下を
   * 待つ、'noop' は無視する（バッファが空の場合）。
   */
  handleEscape(text: string): 'noop' | 'arm' | 'clear' {
    if (!this.armed) {
      if (text.length === 0) return 'noop';
      this.arm();
      return 'arm';
    }
    this.disarm();
    return 'clear';
  }

  /** Any non-Esc key resets the pending double-press, like the original. （元と同様に、Esc 以外のキーが押されたら保留中の 2 回押しをリセットする） */
  disarm(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  // 【補足】unref() すると、このタイマーだけが残っていても Node.js のプロセス終了を妨げない。
  // `?.()` は unref が存在する環境（Node.js）でだけ呼ぶためのオプショナル呼び出し。
  private arm(): void {
    this.disarm();
    this.timer = setTimeout(() => {
      this.timer = null;
    }, this.armWindowMs);
    this.timer.unref?.();
  }
}

/**
 * History edge decisions for the composer: the original walks history only
 * at the buffer edges, snapping the caret to the edge column on the first
 * press (the "two-step edge transition").
 *
 * 日本語
 * 入力欄の履歴の端での判断: 元の実装はバッファの端にいるときだけ履歴を移動し、最初の押下では
 * キャレットを端の列に寄せるだけにする（「2 段階の端遷移」）。
 * 【補足】例: 複数行入力の 2 行目で ↑ → passthrough（エディタが 1 行目へ移動）。1 行目の途中で ↑ →
 * snap-edge（行頭へ寄せる）。1 行目の行頭で ↑ → history（前の履歴に置き換え）。
 */
export type HistoryEdgeDecision =
  | { kind: 'passthrough' } // caret not at the edge → let the editor move it （キャレットが端に無い → エディタに移動させる）
  | { kind: 'snap-edge' } // at edge row but not edge column → snap only （端の行だが端の列ではない → 寄せるだけ）
  | { kind: 'history'; text: string }; // navigate → replace buffer text （履歴を移動 → バッファのテキストを置き換える）

// 【補足】↑ キー: 先頭行・先頭列にいるときだけ InputHistory.navigateUp() を呼ぶ。
// 履歴が尽きた（null）場合も snap-edge として扱う。lineCount は ↑ の判定では使っていない。
export function historyUpDecision(
  history: InputHistory,
  currentText: string,
  lineCount: number,
  cursorLine: number,
  cursorCol: number,
): HistoryEdgeDecision {
  if (cursorLine > 0) return { kind: 'passthrough' };
  if (cursorCol > 0) return { kind: 'snap-edge' };
  const text = history.navigateUp(currentText);
  return text === null ? { kind: 'snap-edge' } : { kind: 'history', text };
}

// 【補足】↓ キー: 最終行・行末にいるときだけ InputHistory.navigateDown() を呼ぶ。
export function historyDownDecision(
  history: InputHistory,
  lineCount: number,
  cursorLine: number,
  cursorCol: number,
  lastLineLength: number,
): HistoryEdgeDecision {
  if (cursorLine < lineCount - 1) return { kind: 'passthrough' };
  if (cursorCol < lastLineLength) return { kind: 'snap-edge' };
  const text = history.navigateDown();
  return text === null ? { kind: 'snap-edge' } : { kind: 'history', text };
}
