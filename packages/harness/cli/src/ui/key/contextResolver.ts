/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ContextResolver — keyboard context routing with declaration-order resolution.
 *
 * Pure function that resolves a key event to an action by checking active
 * contexts in declaration order (last-one-wins). Implements:
 *
 * 1. **Global penetration**: Global penetrating bindings always checked first.
 * 2. **Declaration order**: Contexts declared later in KEYBOARD_CONTEXTS win.
 *    No hardcoded numeric priority — only the array position matters.
 * 3. **Structural mutual exclusion**: Co-active conflicts are resolved by
 *    isActive gating on the registration side, not by numeric sorting.
 */
// ContextResolver は、キーイベントをアクションに対応付ける純粋関数。
// 有効なコンテキストのうち、ほかのコンテキストに優先する Global の割り当てを最初に調べる。
// 続いて KEYBOARD_CONTEXTS の宣言順で後にあるものを優先する。
// 優先度を示す数値は持たない。
// 同時に有効になると競合するコンテキストは、登録側の isActive で排他にする。

import type { Key } from '../contexts/KeypressContext.js';
import type { KeyboardContextName } from '../contexts/KeyboardContextRegistry.js';
import { CONTEXT_DECLARATION_ORDER } from '../contexts/KeyboardContextRegistry.js';
import type { ParsedContextBinding } from './contextBindings.js';
import {
  defaultParsedBindings,
  indexBindingsByContext,
  findMatchingBinding,
} from './contextBindings.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型

export interface ResolveResult {
  /** The matched action (e.g. 'app:interrupt', 'input:submit'). */
  // 一致したアクション。
  // たとえば app:interrupt や input:submit。
  action: string;
  /** The context that owned the matched binding. */
  // 一致したキー割り当てが属するコンテキスト。
  context: KeyboardContextName;
  /** Whether this was a Global penetration match. */
  // ほかのコンテキストに優先する Global の割り当てに一致したか。
  penetrated: boolean;
}

// ---------------------------------------------------------------------------
// Pre-compute default binding index
// ---------------------------------------------------------------------------
// 既定のキー割り当ての索引をあらかじめ作る。

const defaultBindingIndex = indexBindingsByContext(defaultParsedBindings);

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------
// キーイベントからアクションを解決する処理。

/**
 * Resolve a key event to an action given the currently active contexts.
 *
 * Algorithm:
 * 1. Check Global penetrating bindings first (if Global is active).
 *    If a match is found, return it immediately — Global cannot be shadowed.
 * 2. Sort active contexts by declaration order (descending — later = wins).
 * 3. For each context (highest declaration order first), check its bindings.
 * 4. Return the first match, or null if no binding matches.
 *
 * @param key - The parsed key event from KeypressContext
 * @param activeContexts - Set of currently active context names
 * @param bindingIndex - Pre-indexed bindings by context. Defaults to the
 *   default bindings if not provided (useful for testing with custom bindings).
 * @returns The resolved action and context, or null if no match.
 */
// KeypressContext で解析したキーイベントと、現在有効なコンテキスト名の集合から、アクションを解決する。
// まず Global が有効なら最優先の割り当てを調べ、一致すれば即座に返す。
// 次に有効なコンテキストを宣言順の降順に並べ、各コンテキストの割り当てを順に調べる。
// 最初に一致したアクションとコンテキストを返し、一致がなければ null を返す。
// コンテキスト別の索引を省略すると既定のものを使い、テストでは独自の割り当てを渡せる。
export function resolve(
  key: Key,
  activeContexts: ReadonlySet<KeyboardContextName>,
  bindingIndex: Map<
    KeyboardContextName,
    ParsedContextBinding[]
  > = defaultBindingIndex,
): ResolveResult | null {
  // Step 1: Global penetration — always checked first
  // 手順1。
  // ほかのコンテキストに優先する Global の割り当てを最初に調べる。
  if (activeContexts.has('Global')) {
    const globalBindings = bindingIndex.get('Global');
    if (globalBindings) {
      // Only check penetrating bindings from Global
      // Global のうち、ほかのコンテキストに優先する割り当てだけを調べる。
      const penetratingBindings = globalBindings.filter((b) => b.penetrate);
      const match = findMatchingBinding(penetratingBindings, key);
      if (match) {
        return {
          action: match.action,
          context: 'Global',
          penetrated: true,
        };
      }
    }
  }

  // Step 2: Sort active contexts by declaration order (descending), excluding Global
  // (Global non-penetrating bindings are checked at its natural position)
  // 手順2。
  // Global 以外の有効なコンテキストを宣言順の降順に並べる。
  // Global の通常の割り当ては、その本来の優先順位で調べる。
  const sortedContexts = Array.from(activeContexts)
    .filter((ctx) => ctx !== 'Global')
    .sort(
      (a, b) =>
        (CONTEXT_DECLARATION_ORDER[b] ?? 0) -
        (CONTEXT_DECLARATION_ORDER[a] ?? 0),
    );

  // Step 3: Check each context in declaration order
  // 手順3。
  // 宣言順に従って各コンテキストを調べる。
  for (const ctx of sortedContexts) {
    const ctxBindings = bindingIndex.get(ctx);
    if (!ctxBindings) continue;

    const match = findMatchingBinding(ctxBindings, key);
    if (match) {
      return {
        action: match.action,
        context: ctx,
        penetrated: false,
      };
    }
  }

  // Step 4: Check Global non-penetrating bindings (at lowest priority)
  // 手順4。
  // 最後に、優先順位が最も低い Global の通常の割り当てを調べる。
  if (activeContexts.has('Global')) {
    const globalBindings = bindingIndex.get('Global');
    if (globalBindings) {
      const nonPenetratingBindings = globalBindings.filter((b) => !b.penetrate);
      const match = findMatchingBinding(nonPenetratingBindings, key);
      if (match) {
        return {
          action: match.action,
          context: 'Global',
          penetrated: false,
        };
      }
    }
  }

  return null;
}

/**
 * Resolve ALL matching contexts for a key event, in priority order.
 *
 * Unlike `resolve()` which returns only the highest-declaration-order match,
 * this returns every context that has a binding for the given key. This enables
 * cascading dispatch: if a higher-order context's handler doesn't consume
 * the event, the next context gets a chance.
 *
 * Results are ordered: penetrating Global first, then by declaration order
 * (descending — later in KEYBOARD_CONTEXTS wins), then non-penetrating
 * Global last.
 */
// 指定したキーイベントに一致するすべてのコンテキストを優先順に返す。
// resolve() は宣言順で最も後の一致だけを返すが、こちらは上位のコンテキストで処理されなかったイベントを次のコンテキストにも渡せる。
// Global の最優先の割り当て、KEYBOARD_CONTEXTS の宣言順の降順、Global の通常の割り当ての順で返す。
export function resolveAll(
  key: Key,
  activeContexts: ReadonlySet<KeyboardContextName>,
  bindingIndex: Map<
    KeyboardContextName,
    ParsedContextBinding[]
  > = defaultBindingIndex,
): ResolveResult[] {
  const results: ResolveResult[] = [];

  // Step 1: Global penetration — always checked first
  // 手順1。
  // ほかのコンテキストに優先する Global の割り当てを最初に調べる。
  if (activeContexts.has('Global')) {
    const globalBindings = bindingIndex.get('Global');
    if (globalBindings) {
      const penetratingBindings = globalBindings.filter((b) => b.penetrate);
      const match = findMatchingBinding(penetratingBindings, key);
      if (match) {
        results.push({
          action: match.action,
          context: 'Global',
          penetrated: true,
        });
      }
    }
  }

  // Step 2: Sort active contexts by declaration order (descending), excluding Global
  // 手順2。
  // Global 以外の有効なコンテキストを宣言順の降順に並べる。
  const sortedContexts = Array.from(activeContexts)
    .filter((ctx) => ctx !== 'Global')
    .sort(
      (a, b) =>
        (CONTEXT_DECLARATION_ORDER[b] ?? 0) -
        (CONTEXT_DECLARATION_ORDER[a] ?? 0),
    );

  // Step 3: Check each context in priority order
  // 手順3。
  // 各コンテキストを優先順に調べる。
  for (const ctx of sortedContexts) {
    const ctxBindings = bindingIndex.get(ctx);
    if (!ctxBindings) continue;

    const match = findMatchingBinding(ctxBindings, key);
    if (match) {
      results.push({
        action: match.action,
        context: ctx,
        penetrated: false,
      });
    }
  }

  // Step 4: Check Global non-penetrating bindings (at lowest priority)
  // 手順4。
  // 最後に、優先順位が最も低い Global の通常の割り当てを調べる。
  if (activeContexts.has('Global')) {
    const globalBindings = bindingIndex.get('Global');
    if (globalBindings) {
      const nonPenetratingBindings = globalBindings.filter((b) => !b.penetrate);
      const match = findMatchingBinding(nonPenetratingBindings, key);
      if (match) {
        results.push({
          action: match.action,
          context: 'Global',
          penetrated: false,
        });
      }
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
// 補助関数。

/**
 * Create a custom binding index by merging user overrides on top of defaults.
 *
 * User bindings can:
 * - Add new bindings (new context+key+action)
 * - Override existing bindings (same context+key, different action)
 * - Remove bindings (action is filtered out before reaching here — null values
 *   are handled in parseContextBindings)
 *
 * @param userBindings - Additional parsed bindings from user config
 * @returns Merged binding index
 */
// 既定の割り当てにユーザーの設定を重ねて専用の索引を作る。
// 新しいコンテキスト・キー・アクションの組み合わせを追加でき、同じコンテキストとキーには別のアクションを割り当てられる。
// 削除を示す null は parseContextBindings で処理し、ここに来る前に該当アクションが除かれる。
// 解析済みのユーザー設定を受け取り、統合後の索引を返す。
export function mergeBindingIndex(
  userBindings: ParsedContextBinding[],
): Map<KeyboardContextName, ParsedContextBinding[]> {
  // Start with a deep copy of defaults
  // 既定の割り当てを深くコピーしてから処理する。
  const merged = new Map<KeyboardContextName, ParsedContextBinding[]>();
  for (const [ctx, bindings] of defaultBindingIndex) {
    merged.set(ctx, [...bindings]);
  }

  // Apply user overrides
  // ユーザーによる上書きを適用する。
  for (const userBinding of userBindings) {
    let list = merged.get(userBinding.context);
    if (!list) {
      list = [];
      merged.set(userBinding.context, list);
    }

    // Check if this overrides an existing binding (same context + same key)
    // 同じコンテキストの同じキーに既存の割り当てがあるか調べる。
    const existingIdx = list.findIndex((b) =>
      b.keyBinding.equals(userBinding.keyBinding),
    );

    if (existingIdx >= 0) {
      // Replace existing binding
      // 既存の割り当てを置き換える。
      list[existingIdx] = userBinding;
    } else {
      // Prepend (user bindings take precedence)
      // ユーザーの割り当てを優先するため、先頭に追加する。
      list.unshift(userBinding);
    }
  }

  return merged;
}
