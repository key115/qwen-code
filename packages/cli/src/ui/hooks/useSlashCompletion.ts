/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useMemo, useRef, useLayoutEffect } from 'react';
import { AsyncFzf } from 'fzf';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import {
  CommandKind,
  type CommandCompletionItem,
  type CommandContext,
  type SlashCommand,
} from '../commands/types.js';
import {
  getCommandDisplayName,
  getCommandSourceBadge,
} from '../../services/commandMetadata.js';

// 【補足】このファイルの役割: 入力欄で `/` から始まるスラッシュコマンドを入力中に、
// 補完候補（コマンド名・サブコマンド・引数）を計算する React フック useSlashCompletion を提供する。
// - 呼び出し元: packages/cli/src/ui/hooks/useCommandCompletion.tsx（`@` ファイル補完などと
//   切り替えて使う補完の総合フック）。InputPrompt.tsx がその結果を SuggestionsDisplay に表示する。
// - 内部は小さなフックに分割されている:
//   1. useCommandParser: 入力文字列を「確定したコマンドパス」と「入力途中の部分（partial）」に分解し、
//      サブコマンドの階層を辿る。
//   2. useCommandSuggestions: 引数補完（コマンド独自の completion 関数）か、コマンド名の
//      あいまい検索（fzf ライブラリ）かを選んで候補を作る。
//   3. useCompletionPositions: 補完で置き換える入力欄上の範囲（start/end）を計算する。
//   4. usePerfectMatch: 入力がそのまま実行可能なコマンドに完全一致しているかを判定する。
// - 候補の並び順は compareRankedCommandMatches（一致の強さ→優先度→名前/別名→最近の使用→…）で決まる。

// Type alias for improved type safety based on actual fzf result structure
//
// 日本語
// fzf の実際の結果の構造に合わせ、型安全性を高めるための型エイリアス。
type FzfCommandResult = {
  item: string;
  start: number;
  end: number;
  score: number;
  positions?: number[]; // Optional - fzf doesn't always provide match positions depending on algorithm/options used（fzf が一致位置を返すかどうかはアルゴリズムやオプションに依存するため、省略できる。）
};

// Interface for FZF command cache entry
//
// 日本語
// FZF のコマンドキャッシュ項目のインターフェース。
interface FzfCommandCacheEntry {
  fzf: AsyncFzf<string[]>;
  commandMap: Map<string, SlashCommand>;
}

const debugLogger = createDebugLogger('SLASH_COMPLETION');

// Utility function to safely handle errors without information disclosure
//
// 日本語
// 情報を不用意に開示せず、エラーを安全に処理するための補助関数。
function logErrorSafely(error: unknown, context: string): void {
  if (error instanceof Error) {
    // Log full error details securely for debugging
    //
    // 日本語
    // デバッグ用にエラーの詳細を安全にログへ記録する。
    debugLogger.error(`[${context}]`, error);
  } else {
    debugLogger.error(`[${context}] Non-error thrown:`, error);
  }
}

// Shared utility function for command matching logic
// コマンド一致判定ロジックの共通補助関数
// 【補足】コマンド名または別名（altNames）が大文字小文字を無視して完全一致すれば true。
// `|| false` は altNames が undefined のとき `?.some` が undefined を返すのを boolean に揃えるため。
function matchesCommand(cmd: SlashCommand, query: string): boolean {
  return (
    cmd.name.toLowerCase() === query.toLowerCase() ||
    cmd.altNames?.some((alt) => alt.toLowerCase() === query.toLowerCase()) ||
    false
  );
}

// 【補足】useCommandParser の解析結果。
// - hasTrailingSpace: 入力が空白で終わっている（＝直前の語は確定済み）
// - commandPathParts: 確定済みのコマンドパス（例: "/memory add foo" → ["memory", "add"]）
// - partial: 入力途中の最後の語（例: "foo"）
// - currentLevel: 次に候補として出すコマンドの階層（サブコマンド一覧）
// - leafCommand: パスを辿って見つかった最も深いコマンド
// - exactMatchAsParent: partial がサブコマンドを持つコマンドに完全一致した場合のそのコマンド
// - isArgumentCompletion: コマンドの引数を補完すべき状態か
interface CommandParserResult {
  hasTrailingSpace: boolean;
  commandPathParts: string[];
  partial: string;
  currentLevel: readonly SlashCommand[] | undefined;
  leafCommand: SlashCommand | null;
  exactMatchAsParent: SlashCommand | undefined;
  isArgumentCompletion: boolean;
}

// 【補足】入力 query（先頭が `/`）を解析するフック。手順:
// 1. 先頭の `/` を除いて空白で分割する。末尾が空白でなければ最後の語を partial とする。
// 2. 確定済みの各語でコマンド階層を辿る。見つからなければ currentLevel を空にして打ち切る。
//    MCP プロンプト（CommandKind.MCP_PROMPT）に達したら以降は引数なので辿るのをやめる。
// 3. partial がサブコマンドを持つコマンドに完全一致すれば、その階層へ 1 段降りる
//    （例: "/memory" と打っただけでサブコマンド候補を出す）。
// 4. leafCommand に completion 関数があり、空白で終わっているか引数部分を入力中なら引数補完とする。
function useCommandParser(
  query: string | null,
  slashCommands: readonly SlashCommand[],
): CommandParserResult {
  return useMemo(() => {
    if (!query) {
      return {
        hasTrailingSpace: false,
        commandPathParts: [],
        partial: '',
        currentLevel: slashCommands,
        leafCommand: null,
        exactMatchAsParent: undefined,
        isArgumentCompletion: false,
      };
    }

    const fullPath = query.substring(1) || '';
    const hasTrailingSpace = !!query.endsWith(' ');
    const rawParts = fullPath.split(/\s+/).filter((p) => p);
    let commandPathParts = rawParts;
    let partial = '';

    if (!hasTrailingSpace && rawParts.length > 0) {
      partial = rawParts[rawParts.length - 1];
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
      const found: SlashCommand | undefined = currentLevel.find((cmd) =>
        matchesCommand(cmd, part),
      );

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
        (cmd) => matchesCommand(cmd, partial) && cmd.subCommands,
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

    return {
      hasTrailingSpace,
      commandPathParts,
      partial,
      currentLevel,
      leafCommand,
      exactMatchAsParent,
      isArgumentCompletion,
    };
  }, [query, slashCommands]);
}

// 【補足】以下は各内部フックの戻り値の型。
interface SuggestionsResult {
  suggestions: Suggestion[];
  isLoading: boolean;
}

interface CompletionPositions {
  start: number;
  end: number;
}

interface PerfectMatchResult {
  isPerfectMatch: boolean;
}

// 【補足】一致の強さ（大きいほど強い）。`const enum` はコンパイル時に数値リテラルへ
// インライン展開される TypeScript 固有の列挙型（実行時にオブジェクトが残らない）。
// - EXACT: 完全一致 / PREFIX: 前方一致 / SEGMENT_PREFIX: `-` `_` `/` 空白の後の語の前方一致
//   （例: "mod" が "set-model" の "model" 部分に一致）/ FUZZY: あいまい一致
const enum CommandMatchStrength {
  FUZZY = 0,
  SEGMENT_PREFIX = 1,
  PREFIX = 2,
  EXACT = 3,
}

// 【補足】並べ替え用に各候補へ付与する評価値の組。compareRankedCommandMatches で比較される。
interface RankedCommandMatch {
  command: SlashCommand;
  matchStrength: CommandMatchStrength;
  completionPriority: number;
  recentScore: number;
  score: number;
  start: number;
  itemLength: number;
  originalIndex: number;
  matchedAlias?: string;
}

// 【補足】最近使ったスラッシュコマンドの記録（名前・最終使用時刻・使用回数）。
// InputPrompt.tsx や opentui/input-prompt-model.ts から渡され、候補順位の加点に使う。
export type RecentSlashCommand = {
  name: string;
  usedAt: number;
  count: number;
};

export type RecentSlashCommands = ReadonlyMap<string, RecentSlashCommand>;

// 【補足】「最近使った」加点が 0 まで減衰する時間（10 分）。
const RECENT_DECAY_MS = 10 * 60 * 1000;

function getCompletionPriority(command: SlashCommand): number {
  return command.completionPriority ?? 0;
}

// 【補足】start 位置の直前が区切り文字（- _ / 空白）なら true（語の先頭とみなす）。
function isSegmentBoundary(value: string, start: number): boolean {
  if (start <= 0) {
    return false;
  }

  return ['-', '_', '/', ' '].includes(value[start - 1] ?? '');
}

function getCommandMatchStrength(
  matchedValue: string,
  query: string,
  start: number,
): CommandMatchStrength {
  const normalizedValue = matchedValue.toLowerCase();
  const normalizedQuery = query.toLowerCase();

  if (normalizedValue === normalizedQuery) {
    return CommandMatchStrength.EXACT;
  }

  if (normalizedValue.startsWith(normalizedQuery)) {
    return CommandMatchStrength.PREFIX;
  }

  if (
    start > 0 &&
    normalizedValue.slice(start).startsWith(normalizedQuery) &&
    isSegmentBoundary(normalizedValue, start)
  ) {
    return CommandMatchStrength.SEGMENT_PREFIX;
  }

  return CommandMatchStrength.FUZZY;
}

function compareRankedCommandMatches(
  left: RankedCommandMatch,
  right: RankedCommandMatch,
): number {
  // Name match beats alias match — e.g. /re should prefer `resume` (name)
  // over `clear` via its `reset` alias, since users type the primary name
  // more often than obscure alternates.
  // 名前での一致は別名での一致に勝つ — 例: /re では `reset` という別名経由の `clear` より
  // `resume`（名前）を優先すべき。ユーザーはあまり知られていない別名より主たる名前を打つことが多いため。
  // 【補足】比較の優先順位（`||` は左が 0（同点）のときだけ右を評価する）:
  // 一致の強さ → completionPriority → 名前/別名 → 最近の使用 → fzf スコア → 一致開始位置（前ほど良い）
  // → 文字列長（短いほど良い）→ 元の並び順。降順にしたい項目は right - left にしている。
  const leftIsName = left.matchedAlias === undefined ? 1 : 0;
  const rightIsName = right.matchedAlias === undefined ? 1 : 0;
  const nameVsAlias = rightIsName - leftIsName;

  return (
    right.matchStrength - left.matchStrength ||
    right.completionPriority - left.completionPriority ||
    nameVsAlias ||
    right.recentScore - left.recentScore ||
    right.score - left.score ||
    left.start - right.start ||
    left.itemLength - right.itemLength ||
    left.originalIndex - right.originalIndex
  );
}

// 【補足】最近の使用による加点 = 使用回数×10 ＋ 最終使用からの経過時間に応じて 10→0 に線形減衰する値。
function getRecentScore(
  command: SlashCommand,
  recentCommands?: RecentSlashCommands,
  now = Date.now(),
): number {
  const recent = recentCommands?.get(command.name);
  if (!recent) {
    return 0;
  }

  const ageMs = Math.max(0, now - recent.usedAt);
  return recent.count * 10 + 10 * Math.max(0, 1 - ageMs / RECENT_DECAY_MS);
}

// 【補足】一致した文字列がコマンドの別名なら、その別名を返す（名前で一致した場合は undefined）。
function getMatchedAlias(
  command: SlashCommand,
  matchedValue: string,
): string | undefined {
  return command.altNames?.find(
    (altName) => altName.toLowerCase() === matchedValue.toLowerCase(),
  );
}

// 【補足】コマンドと一致結果から、並べ替え用の RankedCommandMatch を組み立てる。
function createRankedCommandMatch(
  command: SlashCommand,
  matchedValue: string,
  query: string,
  result: Pick<FzfCommandResult, 'score' | 'start'>,
  originalIndex: number,
  recentCommands?: RecentSlashCommands,
): RankedCommandMatch {
  return {
    command,
    matchStrength: getCommandMatchStrength(matchedValue, query, result.start),
    completionPriority: getCompletionPriority(command),
    recentScore: getRecentScore(command, recentCommands),
    score: result.score,
    start: result.start,
    itemLength: matchedValue.length,
    originalIndex,
    matchedAlias: getMatchedAlias(command, matchedValue),
  };
}

// 【補足】SlashCommand を UI 表示用の Suggestion に変換する。includeAliases が true
// （partial が空で一覧表示する場合）なら表示名に別名も含める。
function toCommandSuggestion(
  command: SlashCommand,
  matchedAlias?: string,
  includeAliases = false,
): Suggestion {
  return {
    label: getCommandDisplayName(command, { matchedAlias, includeAliases }),
    value: command.name,
    description: command.description,
    commandKind: command.kind,
    source: command.source,
    sourceLabel: command.sourceLabel,
    sourceBadge: getCommandSourceBadge(command) ?? undefined,
    argumentHint: command.argumentHint,
    matchedAlias,
    supportedModes: command.supportedModes,
    modelInvocable: command.modelInvocable,
    submitOnAccept: command.submitOnAccept,
  };
}

// 【補足】候補リストを非同期に計算するフック。parserResult が変わるたびに useEffect が走り、
// 前回の処理は AbortController で中断扱いにする（signal.aborted を見て古い結果で state を
// 上書きしない）。Java の Future.cancel に近いが、こちらは協調的なキャンセル（処理側がフラグを確認する）。
function useCommandSuggestions(
  parserResult: CommandParserResult,
  commandContext: CommandContext,
  getFzfForCommands: (
    commands: readonly SlashCommand[],
  ) => FzfCommandCacheEntry | null,
  getPrefixSuggestions: (
    commands: readonly SlashCommand[],
    partial: string,
  ) => RankedCommandMatch[],
  recentCommands?: RecentSlashCommands,
): SuggestionsResult {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  // The context is only consumed by the async argument-completion callback.
  // Reading it through a ref keeps unrelated context churn (session stats /
  // pending item updates while a response streams rebuild commandContext)
  // out of the effect deps below: re-running this effect replaces the
  // suggestions array, which snaps the user's menu selection back to the
  // first item (#9494). Same historyRef pattern as slashCommandProcessor.
  // コンテキストは非同期の引数補完コールバックでしか使われない。ref 経由で読むことで、
  // 無関係なコンテキストの変化（応答のストリーミング中にセッション統計や保留中項目の更新が
  // commandContext を作り直す）を下の effect の依存から外せる: この effect が再実行されると
  // 候補配列が置き換わり、ユーザーのメニュー選択が先頭項目に戻ってしまう（#9494）。
  // slashCommandProcessor の historyRef と同じパターン。
  // 【補足】useLayoutEffect は描画確定前に同期実行されるので、ref は常に最新に保たれる。
  const commandContextRef = useRef(commandContext);
  useLayoutEffect(() => {
    commandContextRef.current = commandContext;
  }, [commandContext]);

  useEffect(() => {
    const abortController = new AbortController();
    const { signal } = abortController;

    const {
      isArgumentCompletion,
      leafCommand,
      commandPathParts,
      partial,
      currentLevel,
    } = parserResult;

    // 【補足】引数補完: コマンド定義の completion(context, argString) を呼び、返った文字列や
    // CommandCompletionItem を Suggestion に変換する。invocation にはこれまでの入力を渡す。
    if (isArgumentCompletion) {
      const fetchAndSetSuggestions = async () => {
        if (signal.aborted) return;

        // Safety check: ensure leafCommand and completion exist
        //
        // 日本語
        // leafCommand と completion がともに存在することを確かめる。
        if (!leafCommand?.completion) {
          debugLogger.warn(
            'Attempted argument completion without completion function',
          );
          return;
        }

        setIsLoading(true);
        try {
          const rawParts = [...commandPathParts];
          if (partial) rawParts.push(partial);
          const depth = commandPathParts.length;
          const argString = rawParts.slice(depth).join(' ');
          const results =
            (await leafCommand.completion(
              {
                ...commandContextRef.current,
                invocation: {
                  raw: `/${rawParts.join(' ')}`,
                  name: leafCommand.name,
                  args: argString,
                },
              },
              argString,
            )) || [];

          if (!signal.aborted) {
            const finalSuggestions = results
              .map((item) => toSuggestion(item))
              .filter((suggestion): suggestion is Suggestion => !!suggestion);
            setSuggestions(finalSuggestions);
            setIsLoading(false);
          }
        } catch (error) {
          if (!signal.aborted) {
            logErrorSafely(error, 'Argument completion');
            setSuggestions([]);
            setIsLoading(false);
          }
        }
      };
      fetchAndSetSuggestions();
      return () => abortController.abort();
    }

    const commandsToSearch = currentLevel || [];
    if (commandsToSearch.length > 0) {
      const performFuzzySearch = async () => {
        if (signal.aborted) return;
        let rankedSuggestions: RankedCommandMatch[] = [];

        if (partial === '') {
          // If no partial query, recently used commands should be the most prominent.
          // 部分入力がない場合は、最近使ったコマンドを最も目立たせる。
          // 【補足】説明（description）のないコマンドや hidden のコマンドは候補に出さない。
          rankedSuggestions = commandsToSearch
            .flatMap((cmd, index) => {
              if (!cmd.description || cmd.hidden) {
                return [];
              }
              return [
                createRankedCommandMatch(
                  cmd,
                  cmd.name,
                  partial,
                  { score: 0, start: 0 },
                  index,
                  recentCommands,
                ),
              ];
            })
            .sort((left, right) => {
              const recentDifference = right.recentScore - left.recentScore;
              if (recentDifference !== 0) {
                return recentDifference;
              }
              return compareRankedCommandMatches(left, right);
            });
        } else {
          // Use fuzzy search for non-empty partial queries with fallback
          //
          // 日本語
          // 部分入力があればあいまい検索を使い、必要に応じて代替手段に切り替える。
          const fzfInstance = getFzfForCommands(commandsToSearch);
          if (fzfInstance) {
            try {
              // 【補足】fzf は名前と別名を別々の項目として検索するので、同じコマンドが複数回
              // ヒットしうる。commandMap で元のコマンドに戻し、コマンドごとに最良の一致だけを残す。
              const fzfResults = await fzfInstance.fzf.find(partial);
              if (signal.aborted) return;
              const commandOrder = new Map<SlashCommand, number>();
              commandsToSearch.forEach((cmd, index) => {
                commandOrder.set(cmd, index);
              });
              const rankedMatches = new Map<SlashCommand, RankedCommandMatch>();
              fzfResults.forEach((result: FzfCommandResult) => {
                const cmd = fzfInstance.commandMap.get(result.item);
                const originalIndex = cmd ? commandOrder.get(cmd) : undefined;
                if (cmd && cmd.description && originalIndex !== undefined) {
                  const rankedMatch = createRankedCommandMatch(
                    cmd,
                    result.item,
                    partial,
                    result,
                    originalIndex,
                    recentCommands,
                  );
                  const existingRank = rankedMatches.get(cmd);
                  if (
                    !existingRank ||
                    compareRankedCommandMatches(rankedMatch, existingRank) < 0
                  ) {
                    rankedMatches.set(cmd, rankedMatch);
                  }
                }
              });
              rankedSuggestions = Array.from(rankedMatches.values()).sort(
                compareRankedCommandMatches,
              );
            } catch (error) {
              logErrorSafely(
                error,
                'Fuzzy search - falling back to prefix matching',
              );
              // Fallback to prefix-based filtering
              // 前方一致による絞り込みにフォールバックする
              rankedSuggestions = getPrefixSuggestions(
                commandsToSearch,
                partial,
              );
            }
          } else {
            // Fallback to prefix-based filtering when fzf instance creation fails
            //
            // 日本語
            // fzf インスタンスを作成できなければ、前方一致で絞り込む。
            rankedSuggestions = getPrefixSuggestions(commandsToSearch, partial);
          }
        }

        if (!signal.aborted) {
          const finalSuggestions = rankedSuggestions.map((match) =>
            toCommandSuggestion(
              match.command,
              match.matchedAlias,
              partial === '',
            ),
          );

          setSuggestions(finalSuggestions);
        }
      };

      performFuzzySearch().catch((error) => {
        logErrorSafely(error, 'Unexpected fuzzy search error');
        if (!signal.aborted) {
          // Ultimate fallback: show no suggestions rather than confusing the user
          // with all available commands when their query clearly doesn't match anything
          // 最終的なフォールバック: クエリが明らかに何にも一致しないときに利用可能な全コマンドを
          // 出してユーザーを混乱させるより、候補を何も出さない。
          setSuggestions([]);
        }
      });
      return () => abortController.abort();
    }

    setSuggestions([]);
    return () => abortController.abort();
    // commandContext is deliberately absent: it is read through
    // commandContextRef so context-identity churn alone never re-runs the
    // search and rebuilds the suggestions array (#9494).
    // commandContext は意図的に依存配列にない: commandContextRef 経由で読むので、
    // コンテキストの同一性が変わっただけで検索が再実行され候補配列が作り直されることはない（#9494）。
  }, [parserResult, getFzfForCommands, getPrefixSuggestions, recentCommands]);

  return { suggestions, isLoading };
}

// 【補足】引数補完の結果 1 件を Suggestion に変換する。文字列ならそのまま、オブジェクトで
// value が空なら null（呼び出し側で型ガード付き filter により除外）。isDirectory は
// 定義されているときだけ `...(cond && {...})` の条件付きスプレッドで追加する。
function toSuggestion(item: string | CommandCompletionItem): Suggestion | null {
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
    ...(item.isDirectory !== undefined && { isDirectory: item.isDirectory }),
  };
}

// 【補足】候補を確定したときに入力欄のどの範囲を置き換えるかを計算する。
// 例: "/mem" → start=1,end=4（"mem" を置換）、"/memory " → 末尾に追記（start=end=長さ）。
// クエリがなければ -1。
function useCompletionPositions(
  query: string | null,
  parserResult: CommandParserResult,
): CompletionPositions {
  return useMemo(() => {
    if (!query) {
      return { start: -1, end: -1 };
    }

    const { hasTrailingSpace, partial, exactMatchAsParent } = parserResult;

    // Set completion start/end positions
    //
    // 日本語
    // 補完範囲の開始位置と終了位置を設定する。
    if (hasTrailingSpace || exactMatchAsParent) {
      return { start: query.length, end: query.length };
    } else if (partial) {
      if (parserResult.isArgumentCompletion) {
        const commandSoFar = `/${parserResult.commandPathParts.join(' ')}`;
        const argStartIndex =
          commandSoFar.length +
          (parserResult.commandPathParts.length > 0 ? 1 : 0);
        return { start: argStartIndex, end: query.length };
      } else {
        return { start: query.length - partial.length, end: query.length };
      }
    } else {
      return { start: 1, end: query.length };
    }
  }, [query, parserResult]);
}

// 【補足】入力がそのまま実行できるコマンド（action を持つ）に完全一致しているかを判定する。
// 結果は useCommandCompletion 経由で呼び出し側に渡る。なお基準コミットの InputPrompt.tsx は、
// `/` で始まる入力の Enter 判定には parseSlashCommand() による独自判定（isLiveSlashCommand）を使い、
// この値は `/` 以外の補完でのみ参照している。
function usePerfectMatch(
  parserResult: CommandParserResult,
): PerfectMatchResult {
  return useMemo(() => {
    const { hasTrailingSpace, partial, leafCommand, currentLevel } =
      parserResult;

    if (hasTrailingSpace) {
      return { isPerfectMatch: false };
    }

    if (leafCommand && partial === '' && leafCommand.action) {
      return { isPerfectMatch: true };
    }

    if (currentLevel) {
      const perfectMatch = currentLevel.find(
        (cmd) => matchesCommand(cmd, partial) && cmd.action,
      );
      if (perfectMatch) {
        return { isPerfectMatch: true };
      }
    }

    return { isPerfectMatch: false };
  }, [parserResult]);
}

// 【補足】フックの引数。enabled が false の間は何もしない（外部 state をクリアする）。
// 候補・読み込み中・完全一致の結果は、呼び出し側（useCommandCompletion）の setter 経由で返す。
export interface UseSlashCompletionProps {
  enabled: boolean;
  query: string | null;
  slashCommands: readonly SlashCommand[];
  commandContext: CommandContext;
  recentCommands?: RecentSlashCommands;
  setSuggestions: (suggestions: Suggestion[]) => void;
  setIsLoadingSuggestions: (isLoading: boolean) => void;
  setIsPerfectMatch: (isMatch: boolean) => void;
}

export function useSlashCompletion(props: UseSlashCompletionProps): {
  completionStart: number;
  completionEnd: number;
  isPerfectMatch: boolean;
} {
  const {
    enabled,
    query,
    slashCommands,
    commandContext,
    recentCommands,
    setSuggestions,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
  } = props;
  const [completionStart, setCompletionStart] = useState(-1);
  const [completionEnd, setCompletionEnd] = useState(-1);

  // Simplified cache for AsyncFzf instances - WeakMap handles automatic cleanup
  //
  // 日本語
  // AsyncFzf インスタンスの簡易キャッシュ。WeakMap が自動で後片付けする。
  // 【補足】WeakMap はキー（コマンド配列）への参照が他に無くなるとエントリが GC で消える。
  // コマンド一覧が再読み込みされて新しい配列になれば、古いキャッシュは自然に解放される。
  const fzfInstanceCache = useMemo(
    () => new WeakMap<readonly SlashCommand[], FzfCommandCacheEntry>(),
    [],
  );

  // Helper function to create or retrieve cached AsyncFzf instance for a command level
  //
  // 日本語
  // コマンドの各階層の AsyncFzf をキャッシュから取得し、なければ作成する補助関数。
  const getFzfForCommands = useMemo(
    () => (commands: readonly SlashCommand[]) => {
      if (!commands || commands.length === 0) {
        return null;
      }

      // Check if we already have a cached instance
      //
      // 日本語
      // キャッシュにインスタンスがすでにあるかを調べる。
      const cached = fzfInstanceCache.get(commands);
      if (cached) {
        return cached;
      }

      // Create new fzf instance
      // 新しい fzf インスタンスを作成する
      // 【補足】検索対象は説明があり hidden でないコマンドの名前と別名。commandMap で
      // 一致した文字列から元のコマンドを引けるようにする。
      const commandItems: string[] = [];
      const commandMap = new Map<string, SlashCommand>();

      commands.forEach((cmd) => {
        if (cmd.description && !cmd.hidden) {
          commandItems.push(cmd.name);
          commandMap.set(cmd.name, cmd);

          if (cmd.altNames) {
            cmd.altNames.forEach((alt) => {
              commandItems.push(alt);
              commandMap.set(alt, cmd);
            });
          }
        }
      });

      if (commandItems.length === 0) {
        return null;
      }

      try {
        const instance: FzfCommandCacheEntry = {
          fzf: new AsyncFzf(commandItems, {
            fuzzy: 'v2',
            casing: 'case-insensitive', // Explicitly enforce case-insensitivity （大文字小文字を区別しないことを明示する）
          }),
          commandMap,
        };

        // Cache the instance - WeakMap will handle automatic cleanup
        //
        // 日本語
        // インスタンスをキャッシュし、後片付けは WeakMap に任せる。
        fzfInstanceCache.set(commands, instance);

        return instance;
      } catch (error) {
        logErrorSafely(error, 'FZF instance creation');
        return null;
      }
    },
    [fzfInstanceCache],
  );

  // Memoized helper function for prefix-based filtering to improve performance
  //
  // 日本語
  // 前方一致の絞り込みを高速にするため、補助関数をメモ化する。
  const getPrefixSuggestions = useMemo(
    () => (commands: readonly SlashCommand[], partial: string) => {
      const rankedMatches = commands.flatMap((cmd, index) => {
        if (!cmd.description || cmd.hidden) {
          return [];
        }

        const matchedValues = [cmd.name, ...(cmd.altNames ?? [])].filter(
          (value) => value.toLowerCase().startsWith(partial.toLowerCase()),
        );

        if (matchedValues.length === 0) {
          return [];
        }

        const bestMatch = matchedValues
          .map((matchedValue) =>
            createRankedCommandMatch(
              cmd,
              matchedValue,
              partial,
              {
                score:
                  matchedValue.toLowerCase() === partial.toLowerCase()
                    ? 100
                    : 80,
                start: 0,
              },
              index,
              recentCommands,
            ),
          )
          .sort(compareRankedCommandMatches)[0];

        return bestMatch ? [bestMatch] : [];
      });

      return rankedMatches.sort(compareRankedCommandMatches);
    },
    [recentCommands],
  );

  // Use extracted hooks for better separation of concerns
  //
  // 日本語
  // 処理ごとに抽出したフックに分け、役割を明確にする。
  const parserResult = useCommandParser(query, slashCommands);
  const { suggestions: hookSuggestions, isLoading } = useCommandSuggestions(
    parserResult,
    commandContext,
    getFzfForCommands,
    getPrefixSuggestions,
    recentCommands,
  );
  const { start: calculatedStart, end: calculatedEnd } = useCompletionPositions(
    query,
    parserResult,
  );
  const { isPerfectMatch } = usePerfectMatch(parserResult);

  // Clear internal state when disabled
  //
  // 日本語
  // 無効になったら内部状態をクリアする。
  useEffect(() => {
    if (!enabled) {
      setSuggestions([]);
      setIsLoadingSuggestions(false);
      setIsPerfectMatch(false);
      setCompletionStart(-1);
      setCompletionEnd(-1);
    }
  }, [enabled, setSuggestions, setIsLoadingSuggestions, setIsPerfectMatch]);

  // Update external state only when enabled
  //
  // 日本語
  // 有効な場合にだけ外部の状態を更新する。
  useEffect(() => {
    if (!enabled || query === null) {
      return;
    }

    setSuggestions(hookSuggestions);
    setIsLoadingSuggestions(isLoading);
    setIsPerfectMatch(isPerfectMatch);
    setCompletionStart(calculatedStart);
    setCompletionEnd(calculatedEnd);
  }, [
    enabled,
    query,
    hookSuggestions,
    isLoading,
    isPerfectMatch,
    calculatedStart,
    calculatedEnd,
    setSuggestions,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
  ]);

  return {
    completionStart,
    completionEnd,
    isPerfectMatch,
  };
}
