/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  prepareSessionUi,
  createSessionUiBinding,
} from './prepareSessionUi.js';
import { createSessionMessageChannel } from '../../session/sessionMessageChannel.js';
import type { SessionHandle, SessionState } from '../../session/session.js';

// 【補足】このファイルの役割: prepareSessionUi.ts を検証する。
// - createSessionUiBinding(session, kind): セッション（SessionHandle）と TUI 表示用ブリッジ（CliSessionBridge）を
//   結び付けた「UI バインディング」を作る。kind が 'local' ならプロセス内セッション、既定は 'external'（外部セッション）。
// - prepareSessionUi(session?): 外部セッションが渡されたときだけバインディングを作る入口
//   （startup/rootCommandHandler.ts から呼ばれる）。渡されなければ undefined を返し、従来のローカル実行になる。
// SessionHandle は必要なメソッドだけを持つオブジェクトを `as unknown as SessionHandle` で型変換した最小モック。

// 【補足】テスト用のセッション状態。応答テキスト 'restored' を持ち実行中（running）の、復元直後を想定した状態。
const state: SessionState = {
  model: 'test-model',
  permissionMode: 'default',
  title: 'session',
  models: [],
  modeChoices: [],
  approvals: [],
  access: { status: 'disconnected', sessionId: 'test', error: null },
  initialMessages: {
    pendingAssistantText: 'restored',
    activityStatus: 'running',
  },
  pendingHistory: null,
  historyAvailable: false,
};
describe('generic session UI preparation', () => {
  // 【補足】'local' のバインディングを dispose しても session.release() は呼ばない。
  // ローカルセッションの寿命は実行器（TUI 側）が管理しているので、UI の後片付けで解放してはいけない。
  it('disposes a native UI binding without releasing the executor-owned handle', async () => {
    const release = vi.fn(async () => {});
    const session = {
      getState: () => state,
      release,
      describeOperationError: (_operation: string, text: string) => text,
    } as unknown as SessionHandle;
    const binding = createSessionUiBinding(session, 'local');
    await binding.dispose();
    expect(release).not.toHaveBeenCalled();
  });
  // 【補足】セッションが渡されなければ何も作らない（undefined）＝ 既存のローカル実行の入口をそのまま使う。
  it('keeps the existing local entry without a supplied session', () => {
    expect(prepareSessionUi()).toBeUndefined();
  });
  // 【補足】外部セッションのバインディングの一連の流れを検証する:
  //   1. 作成時点では observe も start もしない（履歴の書き込み先がまだ無いので、出来事を受け取っても書けない）
  //      ただし初期状態の応答テキスト 'restored' はスナップショットに入っている
  //   2. bindHistoryWriter(first) 後に購読すると、完了メッセージは first に書かれる
  //   3. 新しい writer（latest）に差し替えた後で古い解除関数 unbind() を呼んでも、新しい writer は外れない
  //   4. dispose で購読を止めてから（release 内で stop 済みを確認）session.release() を 1 回呼ぶ。start は最後まで呼ばない
  it('binds one supplied session without connecting before history is attached', async () => {
    const channel = createSessionMessageChannel(state.initialMessages);
    const stop = vi.fn();
    const observe = vi.fn((listener) => {
      const unsubscribe = channel.observe(listener);
      return () => {
        stop();
        unsubscribe();
      };
    });
    const release = vi.fn(async () => {
      expect(stop).toHaveBeenCalledOnce();
    });
    const start = vi.fn(async () => {});
    const session = {
      observe,
      release,
      start,
      getState: () => state,
      describeOperationError: (_operation: string, message: string) => message,
    } as unknown as SessionHandle;
    const binding = prepareSessionUi(session)!;
    expect(binding.session).toBe(session);
    expect(observe).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(binding.uiSession.getSnapshot().pendingAssistantText).toBe(
      'restored',
    );
    const first = vi.fn();
    const latest = vi.fn();
    const unbind = binding.bindHistoryWriter(first);
    binding.uiSession.observeSession();
    channel.applyEvent({
      type: 'assistant_message',
      content: { text: 'first', thinkingTexts: [] },
      endsTurn: true,
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    expect(first).toHaveBeenCalledWith({ type: 'gemini', text: 'first' });
    binding.bindHistoryWriter(latest);
    unbind();
    channel.applyEvent({
      type: 'assistant_message',
      content: { text: 'latest', thinkingTexts: [] },
      endsTurn: true,
      source: { delivery: 'live', hasDisplayHistory: false },
    });
    expect(latest).toHaveBeenCalledWith({ type: 'gemini', text: 'latest' });
    await binding.dispose();
    expect(release).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });
  // 【補足】セッション状態の取得に失敗したら例外をそのまま伝え、黙ってローカル実行に切り替えない
  // （ユーザーが外部セッションを指定したのに別の場所で実行されるのを防ぐ）。
  it('propagates binding failure without falling back to local execution', () => {
    const session = {
      getState: () => {
        throw new Error('state failed');
      },
    } as unknown as SessionHandle;
    expect(() => prepareSessionUi(session)).toThrow('state failed');
  });
});
