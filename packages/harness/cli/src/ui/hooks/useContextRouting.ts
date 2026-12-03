/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * useContextRouting — the sole keyboard dispatch entry point.
 *
 * This hook is the ONLY subscriber to KeypressContext. It replaces
 * the old priority-based MultiMap dispatch with pure context-based routing:
 *
 * 1. Resolves ALL matching contexts for the key via `resolveAll`
 * 2. For each match in priority order:
 *    a. Try the owning context's action handler
 *    b. If not consumed, try the owning context's FALLBACK (always — not
 *       gated by hasHandler). This is critical: when Dialog binds Enter →
 *       dialog:confirm, BTD's action handler may return false (e.g. SUBMIT
 *       not found), but BTD's Dialog fallback has RETURN/DELETE/etc. handlers
 *       that must still fire.
 *    c. If not consumed, cross-context cascade the ACTION (not fallback) to
 *       other active contexts.
 * 3. If no binding matched at all, try fallback handlers for all active
 *    contexts (highest priority first) — for catch-all contexts like Chat
 *    that handle unbound keys.
 *
 * Cascading example for Ctrl+C:
 *   Chat:edit:clear (clears text, returns false)
 *   → Chat fallback (skipped — no fallback or returns false)
 *   → cross-context: Global:edit:clear (no handler)
 *   → next result: Global:app:interrupt (returns true)
 */
// useContextRouting は KeypressContext の唯一の購読者で、キー入力を振り分ける入口を1つにまとめる。
// 以前の優先度付き MultiMap に代えて resolveAll で一致するコンテキストをすべて取得し、優先順に各コンテキストのアクションハンドラーを試す。
// 処理されなければ hasHandler の結果にかかわらず、同じコンテキストのフォールバックも試す。
// たとえば Dialog の Enter が dialog:confirm に割り当てられていても、BTD のハンドラーは SUBMIT が見つからないと false を返し、Dialog のフォールバックにある RETURN や DELETE などを実行する必要がある。
// なお未処理なら、同じアクションをほかの有効なコンテキストへ渡す。
// この際フォールバックは渡さない。
// 一致する割り当てが1つもない場合、Chat のように未割り当てキーを受けるため、有効な各コンテキストのフォールバックを優先順に試す。
// Ctrl+C の例では Chat の edit:clear が入力を消して false を返し、Chat のフォールバックと Global の edit:clear が処理しなければ、次に一致する Global の app:interrupt が true を返す。

// 【補足】このファイルの役割（用語の整理）:
// - 「キーボードコンテキスト」: 今どの画面要素が入力を受け付けているかを表す名前（Global、Chat、Dialog など）。
//   同時に複数が有効（activeContexts）になり、KeyboardContextRegistry.tsx が管理する。
// - 「割り当て（binding）」: キーとアクション名の対応（例: Chat で Ctrl+C → edit:clear）。../key/contextResolver.ts の
//   resolveAll() が、押されたキーに一致する（コンテキスト, アクション）の組を優先順に返す。
// - 「アクションハンドラー」: 各コンポーネントがコンテキスト＋アクション名に登録する処理（ActionHandlerRegistry.tsx）。
//   true を返すと「処理済み（consumed）」で、それ以上の振り分けを止める。
// - 「フォールバック」: 割り当てのないキー（文字入力など）をまとめて受ける、コンテキストごとの受け皿の処理。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx で 1 回だけ useContextRouting({ enabled, ... }) を呼ぶ。
// - BTD はダイアログの基底コンポーネント BaseTabDialog の略。

import { useCallback, useRef, useEffect } from 'react';
import { runLogger } from '@qwen-code/core';

import {
  useKeypressContext,
  type Key,
  type KeypressHandler,
} from '../contexts/KeypressContext.js';
import {
  useKeyboardContextRegistry,
  CONTEXT_DECLARATION_ORDER,
  type KeyboardContextName,
} from '../contexts/KeyboardContextRegistry.js';
import { useActionHandlerRegistry } from '../contexts/ActionHandlerRegistry.js';
import { resolveAll } from '../key/contextResolver.js';

/**
 * Options for the context routing hook.
 */
// コンテキストごとに入力を振り分けるフックのオプション。
interface ContextRoutingOptions {
  /** Enable context-based routing. Default: false. */
  // コンテキストに基づく振り分けを有効にする。
  // 既定は false。
  enabled: boolean;
  /** Enable debug logging of resolve results. Default: false. */
  // 解決結果のデバッグログを有効にする。
  // 既定は false。
  debug?: boolean;
}

/**
 * Hook that enables context-based keyboard routing.
 *
 * Must be called inside a component that is within:
 * - KeypressProvider (for keypress subscription)
 * - KeyboardContextProvider (for active context tracking)
 * - ActionHandlerRegistryProvider (for action dispatch)
 *
 * Typically called once in AppContainer.
 */
// コンテキストに基づくキー入力の振り分けを有効にする。
// 入力の購読を担う KeypressProvider、有効なコンテキストを記録する KeyboardContextProvider、アクションを振り分ける ActionHandlerRegistryProvider のすべての内側で呼ぶ。
// 通常は AppContainer で一度だけ呼ぶ。
export function useContextRouting(options: ContextRoutingOptions): void {
  const { enabled, debug = false } = options;

  const contextRegistry = useKeyboardContextRegistry();
  const actionRegistry = useActionHandlerRegistry();
  const { subscribe, unsubscribe } = useKeypressContext();
  // 【補足】debug を ref に入れることで、handleKeypress の依存配列に debug を含めずに最新値を読める
  // （debug が変わるたびに購読し直さなくて済む）。
  const debugRef = useRef(debug);
  debugRef.current = debug;

  const handleKeypress: KeypressHandler = useCallback(
    (key: Key): boolean | void => {
      if (!contextRegistry || !actionRegistry) return;

      const activeContexts = contextRegistry.getActiveContexts();

      // Resolve ALL matching contexts for this key, in priority order
      // このキーに一致するすべてのコンテキストを優先順に取得する。
      const results = resolveAll(key, activeContexts);

      if (debugRef.current) {
        const activeCtxList = Array.from(activeContexts).join(',');
        const matchDesc =
          results.length > 0
            ? results
                .map(
                  (r) => `${r.context}:${r.action}${r.penetrated ? '(P)' : ''}`,
                )
                .join(' → ')
            : 'no match';
        runLogger.log(
          `[ContextRouting] key=${key.name} ctrl=${key.ctrl} shift=${key.shift} alt=${key.alt} seq=${JSON.stringify(key.sequence)} insertable=${key.insertable} active=[${activeCtxList}] → ${matchDesc}`,
        );
      }

      // Track which contexts have already been tried via fallback to avoid
      // double-invoking in the no-match fallback pass at the end.
      // 最後に未処理の入力のフォールバックを試す際に同じものを二度呼ばないよう、試したコンテキストを記録する。
      const triedFallback = new Set<KeyboardContextName>();

      // Cascade through all matching contexts in priority order.
      // 一致したすべてのコンテキストを優先順にたどる。
      for (const result of results) {
        // (a) Try action handler in the context that owns the binding
        // まず、この割り当てを持つコンテキストのアクションハンドラーを試す。
        const consumed = actionRegistry.invokeAction(
          result.context,
          result.action,
          key,
        );
        if (debugRef.current) {
          runLogger.log(
            `[ContextRouting] invokeAction(${result.context}, ${result.action}) → consumed=${consumed}`,
          );
        }
        if (consumed) {
          return true;
        }

        // (b) Action handler returned false or didn't exist — try the owning
        // context's FALLBACK. This is critical for Dialog: when dialog:confirm's
        // handler returns false (SUBMIT not in child behaviors), the Dialog
        // fallback can still dispatch RETURN, DELETE_CHAR_LEFT, etc. to the
        // child action handlers.
        // アクションハンドラーがなかった場合や false を返した場合は、同じコンテキストのフォールバックを試す。
        // Dialog の dialog:confirm が、子に SUBMIT がなく false を返しても、フォールバックは RETURN や DELETE_CHAR_LEFT などを子のアクションハンドラーに渡せる。
        const fallbackConsumed = actionRegistry.invokeFallback(
          result.context,
          key,
        );
        triedFallback.add(result.context);
        if (debugRef.current) {
          runLogger.log(
            `[ContextRouting] invokeFallback(${result.context}) → consumed=${fallbackConsumed}`,
          );
        }
        if (fallbackConsumed) {
          return true;
        }

        // (c) Cross-context action cascade: try the same action name in other
        // active contexts. Handles patterns like Chat binding ctrl+l →
        // app:toggleBackgroundShellList but handler living in Global.
        // 次に、ほかの有効なコンテキストで同じアクション名を試す。
        // Chat で Ctrl+L を app:toggleBackgroundShellList に割り当て、ハンドラーは Global に置くような場合に対応する。
        // 【補足】試す順番: まず Global（今の割り当て元が Global でなければ）、次に残りの有効なコンテキストを
        // CONTEXT_DECLARATION_ORDER の値が大きい順（= 優先度が高い順）に並べたもの。
        const otherContexts = [
          ...(activeContexts.has('Global') && result.context !== 'Global'
            ? (['Global'] as KeyboardContextName[])
            : []),
          ...Array.from(activeContexts)
            .filter(
              (ctx): ctx is KeyboardContextName =>
                ctx !== 'Global' && ctx !== result.context,
            )
            .sort(
              (a, b) =>
                (CONTEXT_DECLARATION_ORDER[b] ?? 0) -
                (CONTEXT_DECLARATION_ORDER[a] ?? 0),
            ),
        ];

        for (const ctx of otherContexts) {
          const crossConsumed = actionRegistry.invokeAction(
            ctx,
            result.action,
            key,
          );
          if (debugRef.current) {
            runLogger.log(
              `[ContextRouting] cross-context invokeAction(${ctx}, ${result.action}) → consumed=${crossConsumed}`,
            );
          }
          if (crossConsumed) {
            return true;
          }
        }
      }

      // No binding consumed the event (or no bindings matched at all).
      // Try fallback handlers for all active contexts that we haven't
      // already tried (highest priority first).
      // 一致した割り当てでイベントを処理できなかった場合や、割り当て自体がなかった場合は、まだ試していない有効なコンテキストのフォールバックを優先順に試す。
      const sortedContexts = Array.from(activeContexts)
        .filter(
          (ctx): ctx is KeyboardContextName =>
            ctx !== 'Global' && !triedFallback.has(ctx),
        )
        .sort(
          (a, b) =>
            (CONTEXT_DECLARATION_ORDER[b] ?? 0) -
            (CONTEXT_DECLARATION_ORDER[a] ?? 0),
        );

      for (const ctx of sortedContexts) {
        if (actionRegistry.hasFallback(ctx)) {
          const fallbackConsumed = actionRegistry.invokeFallback(ctx, key);
          if (fallbackConsumed) {
            if (debugRef.current) {
              runLogger.log(
                `[ContextRouting] no-match fallback consumed by ${ctx}`,
              );
            }
            return true;
          }
        }
      }

      // NOTE: The sweep at lines above (sortedContexts loop) already handles
      // the results.length === 0 case — when triedFallback is empty (no
      // bindings matched), ALL non-Global contexts are swept. No duplicate
      // sweep needed here.
      // 上の sortedContexts のループは results.length が 0 の場合も処理する。
      // 一致する割り当てがなく triedFallback が空なら Global 以外のすべてのコンテキストを調べるので、ここで走査を繰り返す必要はない。

      // Nothing consumed the event. Let it fall through to lower-priority
      // useKeypress subscribers (e.g., unmigrated components like TextInput
      // that still use direct useKeypress). HookDetailView and RewindDialog
      // have been migrated to action handlers.
      // どこでも処理されなければ、useKeypress を直接使う TextInput など、まだ移行していない優先順位の低い購読者に渡す。
      // HookDetailView と RewindDialog はアクションハンドラーに移行済み。
      if (debugRef.current) {
        runLogger.log(`[ContextRouting] key not consumed`);
      }
      // 【注意: 実装との差異】「silent drop」「sole subscriber」とあるが、ここで true 以外（undefined）を返すと、
      // KeypressContext.tsx の振り分けループは次の購読者へ進む（handler(key) === true のときだけ止まる）。
      // つまり上のコメントのとおり、useKeypress を直接使う未移行のコンポーネントにはキーが渡る。
      // Not consumed — silent drop. Context routing is the sole dispatcher.
      // 未処理のイベントは通知せず捨てる。
      // 振り分けを行うのはコンテキストルーティングだけ。
      return;
    },
    [contextRegistry, actionRegistry],
  );

  // Register directly with KeypressContext — NO priority system.
  // Context routing is the sole subscriber; it dispatches everything
  // through the context/action handler system.
  // 優先度を付けず KeypressContext に直接登録する。
  // コンテキストルーティングが唯一の購読者となり、コンテキストとアクションのハンドラーを通してすべてを振り分ける。
  useEffect(() => {
    if (!enabled) return;
    subscribe(handleKeypress);
    return () => {
      unsubscribe(handleKeypress);
    };
  }, [enabled, handleKeypress, subscribe, unsubscribe]);
}
