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
function matchesCommand(cmd: SlashCommand, query: string): boolean {
  return (
    cmd.name.toLowerCase() === query.toLowerCase() ||
    cmd.altNames?.some((alt) => alt.toLowerCase() === query.toLowerCase()) ||
    false
  );
}

interface CommandParserResult {
  hasTrailingSpace: boolean;
  commandPathParts: string[];
  partial: string;
  currentLevel: readonly SlashCommand[] | undefined;
  leafCommand: SlashCommand | null;
  exactMatchAsParent: SlashCommand | undefined;
  isArgumentCompletion: boolean;
}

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

const enum CommandMatchStrength {
  FUZZY = 0,
  SEGMENT_PREFIX = 1,
  PREFIX = 2,
  EXACT = 3,
}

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

export type RecentSlashCommand = {
  name: string;
  usedAt: number;
  count: number;
};

export type RecentSlashCommands = ReadonlyMap<string, RecentSlashCommand>;

const RECENT_DECAY_MS = 10 * 60 * 1000;

function getCompletionPriority(command: SlashCommand): number {
  return command.completionPriority ?? 0;
}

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

function getMatchedAlias(
  command: SlashCommand,
  matchedValue: string,
): string | undefined {
  return command.altNames?.find(
    (altName) => altName.toLowerCase() === matchedValue.toLowerCase(),
  );
}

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
  }, [parserResult, getFzfForCommands, getPrefixSuggestions, recentCommands]);

  return { suggestions, isLoading };
}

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
            casing: 'case-insensitive', // Explicitly enforce case-insensitivity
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
