/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ActionHandlerRegistry — named action handler dispatch for keyboard contexts.
 *
 * Provides a registry for mapping (context, action) pairs to handler functions.
 * Components register their action handlers here; the ContextResolver resolves
 * a key to an action, then this registry invokes the corresponding handler.
 *
 * This replaces the implicit priority-based dispatch: instead of every component
 * subscribing to broadcastKeypress with a numeric priority, each component
 * registers named action handlers scoped to a specific keyboard context.
 *
 * Design:
 * - `registerHandler(context, action, handler)` — component registers a handler
 * - `registerFallback(context, handler)` — component registers a catch-all
 * - `invokeAction(context, action, key)` — dispatch calls this after resolve
 * - Handlers return boolean: true = consumed, false/void = pass through
 * - Fallback handlers are invoked when no specific action handler matches
 */
// ActionHandlerRegistry はキーボードコンテキストとアクション名の組み合わせをハンドラーに対応付ける。
// 各コンポーネントがハンドラーを登録し、ContextResolver がキーからアクションを特定した後、レジストリーが該当するハンドラーを呼ぶ。
// 各コンポーネントが数値の優先度を付けて broadcastKeypress を購読する方式から、コンテキストごとに名前付きのアクションを登録する方式に移行した。
// registerHandler で個別のハンドラーを、registerFallback でその他のキーを受けるハンドラーを登録し、解決後に invokeAction を呼ぶ。
// ハンドラーが true を返すと処理済みとなり、false または戻り値なしなら後続に渡る。
// 個別のアクションに一致するハンドラーがなければフォールバックを呼ぶ。

import type React from 'react';
import { createContext, useContext, useLayoutEffect, useRef } from 'react';

import type { Key } from './KeypressContext.js';
import type { KeyboardContextName } from './KeyboardContextRegistry.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型

export type ActionHandler = (key: Key) => boolean | void;

// ---------------------------------------------------------------------------
// Registry class (imperative, framework-agnostic)
// ---------------------------------------------------------------------------
// フレームワークに依存せず、メソッドで操作できるレジストリー。

/**
 * Maps (context, action) → handler.
 * Also supports per-context fallback handlers for catch-all behavior
 * (e.g., Chat context inserting printable characters).
 */
// コンテキストとアクションの組み合わせにハンドラーを割り当てる。
// Chat で入力可能な文字を挿入するときのように、ほかに該当しないキーを処理するコンテキスト別ハンドラーも登録できる。
export class ActionHandlerRegistryImpl {
  /**
   * context → (action → handler stack)
   * Multiple handlers per (context, action) are supported — they are tried
   * in registration order (child-first due to React effect ordering).
   */
  // 各コンテキストで、アクションごとに複数のハンドラーを保持し、登録順に試す。
  // React では子のエフェクトが先に実行されるため、子のハンドラーから試す。
  private readonly _handlers = new Map<
    KeyboardContextName,
    Map<string, ActionHandler[]>
  >();

  /**
   * context → fallback handler stack (tried in order; first to consume wins).
   * Multiple components can register fallbacks on the same context — child
   * effects run before parent effects, so child handlers appear earlier in
   * the array and are tried first.
   */
  // コンテキストごとにフォールバックを順に試し、最初に処理した時点で止める。
  // 複数のコンポーネントが同じコンテキストに登録できる。
  // 子のエフェクトは親より先に実行されるため、配列でも子のハンドラーが先に並ぶ。
  private readonly _fallbacks = new Map<KeyboardContextName, ActionHandler[]>();

  /** Register a handler for a specific (context, action) pair. */
  // 指定したコンテキストとアクションの組み合わせにハンドラーを登録する。
  registerHandler(
    context: KeyboardContextName,
    action: string,
    handler: ActionHandler,
    options?: { prepend?: boolean },
  ): void {
    let contextHandlers = this._handlers.get(context);
    if (!contextHandlers) {
      contextHandlers = new Map();
      this._handlers.set(context, contextHandlers);
    }
    let stack = contextHandlers.get(action);
    if (!stack) {
      stack = [];
      contextHandlers.set(action, stack);
    }
    if (options?.prepend) {
      stack.unshift(handler);
    } else {
      stack.push(handler);
    }
  }

  /** Unregister a specific handler for a (context, action) pair. */
  // 指定したコンテキストとアクションに登録されたハンドラーのうち、指定したものを解除する。
  unregisterHandler(
    context: KeyboardContextName,
    action: string,
    handler?: ActionHandler,
  ): void {
    const contextHandlers = this._handlers.get(context);
    if (!contextHandlers) return;

    if (!handler) {
      // Legacy: remove all handlers for the action
      // 従来の動作では、そのアクションに登録されたハンドラーをすべて解除する。
      contextHandlers.delete(action);
    } else {
      const stack = contextHandlers.get(action);
      if (stack) {
        const idx = stack.indexOf(handler);
        if (idx !== -1) {
          stack.splice(idx, 1);
        }
        if (stack.length === 0) {
          contextHandlers.delete(action);
        }
      }
    }

    if (contextHandlers.size === 0) {
      this._handlers.delete(context);
    }
  }

  /**
   * Register a fallback handler for a context.
   * Multiple fallbacks per context are supported — they are tried in
   * registration order (child-first due to React effect ordering).
   */
  // コンテキストにフォールバックを登録する。
  // 複数登録した場合は登録順に試す。
  // React のエフェクトの実行順により、子から先に試す。
  registerFallback(
    context: KeyboardContextName,
    handler: ActionHandler,
    options?: { prepend?: boolean },
  ): void {
    let stack = this._fallbacks.get(context);
    if (!stack) {
      stack = [];
      this._fallbacks.set(context, stack);
    }
    if (options?.prepend) stack.unshift(handler);
    else stack.push(handler);
  }

  /** Unregister a specific fallback handler for a context. */
  // コンテキストに登録されたフォールバックのうち、指定したものを解除する。
  unregisterFallback(
    context: KeyboardContextName,
    handler?: ActionHandler,
  ): void {
    if (!handler) {
      // Legacy: remove all fallbacks for the context
      // 従来の動作では、そのコンテキストのフォールバックをすべて解除する。
      this._fallbacks.delete(context);
      return;
    }
    const stack = this._fallbacks.get(context);
    if (stack) {
      const idx = stack.indexOf(handler);
      if (idx !== -1) {
        stack.splice(idx, 1);
      }
      if (stack.length === 0) {
        this._fallbacks.delete(context);
      }
    }
  }

  /**
   * Invoke handlers for a specific (context, action) pair.
   * Tries all registered handlers in order; stops at the first that consumes.
   *
   * @returns true if the action was consumed, false otherwise
   */
  // 指定したコンテキストとアクションに登録されたハンドラーを順に呼ぶ。
  // いずれかがアクションを処理した時点で true を返し、すべてが見送れば false を返す。
  invokeAction(
    context: KeyboardContextName,
    action: string,
    key: Key,
  ): boolean {
    const contextHandlers = this._handlers.get(context);
    if (contextHandlers) {
      const stack = contextHandlers.get(action);
      if (stack) {
        for (const handler of stack) {
          if (handler(key) === true) return true;
        }
      }
    }
    return false;
  }

  /**
   * Invoke fallback handlers for a context.
   * Tries all registered handlers in order; stops at the first that consumes.
   *
   * @returns true if the key was consumed, false otherwise
   */
  // コンテキストに登録されたフォールバックを順に呼ぶ。
  // いずれかがキーを処理した時点で true を返し、すべてが見送れば false を返す。
  invokeFallback(context: KeyboardContextName, key: Key): boolean {
    const stack = this._fallbacks.get(context);
    if (stack) {
      for (const handler of stack) {
        if (handler(key) === true) return true;
      }
    }
    return false;
  }

  /** Check if any handler exists for a (context, action) pair. */
  // 指定したコンテキストとアクションにハンドラーが登録されているか調べる。
  hasHandler(context: KeyboardContextName, action: string): boolean {
    const stack = this._handlers.get(context)?.get(action);
    return stack != null && stack.length > 0;
  }

  /** Check if any fallback handler exists for a context. */
  // 指定したコンテキストにフォールバックが登録されているか調べる。
  hasFallback(context: KeyboardContextName): boolean {
    const stack = this._fallbacks.get(context);
    return stack != null && stack.length > 0;
  }

  /** Get all registered actions for a context (for debugging). */
  // デバッグ用に、コンテキストに登録されたアクションをすべて取得する。
  getActionsForContext(context: KeyboardContextName): string[] {
    const contextHandlers = this._handlers.get(context);
    return contextHandlers ? Array.from(contextHandlers.keys()) : [];
  }

  /** Clear all handlers (useful for tests). */
  // すべてのハンドラーを解除する。
  // テストなどで使う。
  clear(): void {
    this._handlers.clear();
    this._fallbacks.clear();
  }
}

// ---------------------------------------------------------------------------
// React context
// ---------------------------------------------------------------------------
// React コンテキスト。

const ActionHandlerRegistryContext =
  createContext<ActionHandlerRegistryImpl | null>(null);

interface ActionHandlerRegistryProviderProps {
  children: React.ReactNode;
  /** Optional registry instance (useful for tests). */
  // テストなどに使うレジストリーを任意で渡せる。
  registry?: ActionHandlerRegistryImpl;
}

/**
 * Provides an ActionHandlerRegistry to the component tree.
 */
// コンポーネントツリーに ActionHandlerRegistry を提供する。
export const ActionHandlerRegistryProvider: React.FC<
  ActionHandlerRegistryProviderProps
> = ({ children, registry: registryProp }) => {
  const registryRef = useRef<ActionHandlerRegistryImpl>(
    registryProp ?? new ActionHandlerRegistryImpl(),
  );
  const registry = registryProp ?? registryRef.current;

  return (
    <ActionHandlerRegistryContext.Provider value={registry}>
      {children}
    </ActionHandlerRegistryContext.Provider>
  );
};

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------
// フック

/**
 * Access the raw ActionHandlerRegistry instance.
 * Returns null if no Provider is mounted (graceful degradation).
 */
// ActionHandlerRegistry のインスタンスを直接取得する。
// Provider がマウントされていなければ null を返す。
export function useActionHandlerRegistry(): ActionHandlerRegistryImpl | null {
  return useContext(ActionHandlerRegistryContext);
}


/**
 * Register a fallback handler for a keyboard context.
 *
 * The fallback is invoked when a key event resolves to this context but
 * no specific action handler matches. Useful for:
 * - Chat: inserting printable characters
 *
 * Usage:
 * ```ts
 * useRegisterFallbackHandler('Chat', (key) => {
 *   if (key.insertable) { buffer.handleInput(key); return true; }
 * }, isChatActive);
 * ```
 */
// 使い方
export function useRegisterFallbackHandler(
  context: KeyboardContextName,
  handler: ActionHandler,
  isActive: boolean = true,
  options?: { prepend?: boolean },
): void {
  const registry = useActionHandlerRegistry();
  const prepend = options?.prepend ?? false;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  // Stable wrapper so we can identify this registration for removal
  // 解除時に登録したものを識別できるよう、同じラッパーを使う。
  const stableHandlerRef = useRef<ActionHandler | null>(null);

  useLayoutEffect(() => {
    if (!registry || !isActive) return undefined;

    const stableHandler: ActionHandler = (key) => handlerRef.current(key);
    stableHandlerRef.current = stableHandler;
    registry.registerFallback(context, stableHandler, { prepend });
    return () => {
      registry.unregisterFallback(context, stableHandler);
      stableHandlerRef.current = null;
    };
  }, [registry, context, isActive, prepend]);
}

/**
 * Register multiple action handlers for a keyboard context at once.
 *
 * Convenience wrapper for registering many handlers in a single call.
 * Handlers are specified as a record of action → handler function.
 *
 * Usage:
 * ```ts
 * useRegisterActionHandlers('Chat', {
 *   'input:submit': handleSubmit,
 *   'edit:deleteLeft': handleBackspace,
 *   'cursor:left': handleMoveLeft,
 * }, isChatActive);
 * ```
 */
// 使い方
export function useRegisterActionHandlers(
  context: KeyboardContextName,
  handlers: Record<string, ActionHandler>,
  isActive: boolean = true,
  options?: { prepend?: boolean },
): void {
  const registry = useActionHandlerRegistry();
  // Ref to always have latest handlers without re-registering
  // 再登録せずに常に最新のハンドラーを参照できるよう、ref に保持する。
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  // Compute a stable key string for the action names to detect when
  // the set of actions changes
  // アクション名の集合が変わったことを検出できるよう、同じ集合からは同じキー文字列を生成する。
  const actionKeys = Object.keys(handlers).sort().join(',');
  const prepend = options?.prepend ?? false;

  useLayoutEffect(() => {
    if (!registry || !isActive) return undefined;

    const currentHandlers = handlersRef.current;
    const actions = Object.keys(currentHandlers);

    // Register stable wrappers
    // 参照が変わらないラッパーを登録する。
    const wrappers: Array<[string, ActionHandler]> = actions.map((action) => [
      action,
      ((key: Key) => handlersRef.current[action]?.(key)) as ActionHandler,
    ]);

    for (const [action, wrapper] of wrappers) {
      registry.registerHandler(context, action, wrapper, { prepend });
    }

    return () => {
      for (const [action, wrapper] of wrappers) {
        registry.unregisterHandler(context, action, wrapper);
      }
    };
  }, [registry, context, isActive, actionKeys, prepend]);
}
