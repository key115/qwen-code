/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { ROOT_CONTEXT, createContextKey } from '@opentelemetry/api';
import {
  getSessionContext,
  setSessionContext,
  getCurrentSessionId,
  getSessionIdFromContext,
  setSessionIdOnContext,
} from './session-context.js';

// 【補足】このファイルの役割: session-context.ts の単体テスト。
// session-context.ts は「プロセス全体で 1 つの現在セッション（ルート Context とセッション ID）」と、
// 「OTel の Context に載せて伝搬するセッション ID」の 2 つを扱う。sdk.ts がセッション開始/切替時に
// setSessionContext() を呼び、trace-context.ts や session-tracing.ts がそれを読んでスパンに
// セッションを結び付けるため、ここでの set/get/クリアの挙動がずれると、スパンが別セッションに
// 紐付いたり、終了後に古いセッション ID が残ったりする。
// 【補足】ROOT_CONTEXT は OTel の空の Context。createContextKey で作ったキーに値を入れて、
// 「どの Context が保存されているか」を識別するための目印にしている。

// 【補足】モジュールレベル変数に保存されるルート Context の set/get/上書き/クリアを検証する。
describe('session-context', () => {
  // 【補足】モジュールレベルの状態はテスト間で共有されるため、毎回クリアして独立させる。
  afterEach(() => {
    setSessionContext(undefined);
  });

  it('returns the context that was set', () => {
    const key = createContextKey('session-test-key');
    const ctx = ROOT_CONTEXT.setValue(key, 'session-value');

    setSessionContext(ctx);

    expect(getSessionContext()?.getValue(key)).toBe('session-value');
  });

  it('replaces the stored context', () => {
    const key = createContextKey('session-replace-key');
    const firstContext = ROOT_CONTEXT.setValue(key, 'first');
    const secondContext = ROOT_CONTEXT.setValue(key, 'second');

    setSessionContext(firstContext);
    setSessionContext(secondContext);

    expect(getSessionContext()?.getValue(key)).toBe('second');
  });

  it('clears the stored context', () => {
    const key = createContextKey('session-clear-key');
    setSessionContext(ROOT_CONTEXT.setValue(key, 'session-value'));

    setSessionContext(undefined);

    expect(getSessionContext()).toBeUndefined();
  });
});

// 【補足】Context 上にセッション ID を載せる API を検証する。OTel の Context は不変（immutable）なので、
// setSessionIdOnContext は元の Context を変更せず新しい Context を返すこと、
// 空 ID のときは余計な Context を作らず元をそのまま返すことを確認する。
describe('scoped session context', () => {
  it('returns a new context carrying the session id', () => {
    const scoped = setSessionIdOnContext(ROOT_CONTEXT, 'session-scoped');

    expect(scoped).not.toBe(ROOT_CONTEXT);
    expect(getSessionIdFromContext(scoped)).toBe('session-scoped');
    expect(getSessionIdFromContext(ROOT_CONTEXT)).toBeUndefined();
  });

  it('ignores an empty session id', () => {
    const scoped = setSessionIdOnContext(ROOT_CONTEXT, '');

    expect(scoped).toBe(ROOT_CONTEXT);
    expect(getSessionIdFromContext(scoped)).toBeUndefined();
  });
});

// 【補足】setSessionContext の第 2 引数で渡したセッション ID が、単一セッション向けの
// フォールバック値として取得・更新・クリアされることを検証する。
describe('getCurrentSessionId', () => {
  afterEach(() => {
    setSessionContext(undefined);
  });

  it('returns undefined when no session has been set', () => {
    expect(getCurrentSessionId()).toBeUndefined();
  });

  it('returns the session ID passed to setSessionContext', () => {
    const key = createContextKey('sid-test-key');
    setSessionContext(ROOT_CONTEXT.setValue(key, 'ctx'), 'session-abc');

    expect(getCurrentSessionId()).toBe('session-abc');
  });

  it('updates when setSessionContext is called with a new session ID', () => {
    const key = createContextKey('sid-update-key');
    setSessionContext(ROOT_CONTEXT.setValue(key, 'first'), 'session-1');
    setSessionContext(ROOT_CONTEXT.setValue(key, 'second'), 'session-2');

    expect(getCurrentSessionId()).toBe('session-2');
  });

  it('clears when setSessionContext is called without a session ID', () => {
    const key = createContextKey('sid-clear-key');
    setSessionContext(ROOT_CONTEXT.setValue(key, 'ctx'), 'session-xyz');
    setSessionContext(undefined);

    expect(getCurrentSessionId()).toBeUndefined();
  });
});
