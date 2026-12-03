/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/state/thinkingTextState.ts の createThinkingTextState() のテスト。
// モデルの「思考（thinking）」テキストはストリーミングで分割されて届くため、それを連結して保持し（append / takePending）、
// 履歴に書いた内容を記録して同じ思考を二度表示しないようにする（markPersisted が重複なら false）。
// ui/session/cliSessionBridge.ts から使われる。
import { describe, expect, it } from 'vitest';
import { createThinkingTextState } from './thinkingTextState.js';

describe('createThinkingTextState', () => {
  // 【補足】分割されて届く思考テキストを連結し、空白や Markdown 記号も含めて加工せずに返すこと。
  it('accumulates split thinking and returns the full unmodified text', () => {
    const state = createThinkingTextState();
    expect(state.append('  **Checking')).toBe('  **Checking');
    expect(state.append(' cwd**\nInspecting\n')).toBe(
      '  **Checking cwd**\nInspecting\n',
    );
    expect(state.append('')).toBe('  **Checking cwd**\nInspecting\n');
  });

  // 【補足】takePending() は溜まったテキストを取り出してバッファを空にする（取り出しは 1 回だけ）。
  it('takes pending text once and starts the next segment empty', () => {
    const state = createThinkingTextState();
    expect(state.takePending()).toBe('');
    state.append('first');
    expect(state.takePending()).toBe('first');
    expect(state.takePending()).toBe('');
    expect(state.append('second')).toBe('second');
  });

  // 【補足】未確定テキストの空白は保持するが、空白だけの思考は履歴に記録する価値がないので markPersisted は false を返す。
  it('preserves whitespace in pending text but does not record blank history', () => {
    const state = createThinkingTextState();
    state.append(' \n\t');
    expect(state.takePending()).toBe(' \n\t');
    expect(state.markPersisted('')).toBe(false);
    expect(state.markPersisted(' \n\t')).toBe(false);
    expect(state.markPersisted('thinking')).toBe(true);
  });

  // 【補足】ストリーミング中に履歴に入れた思考と、ターン終了時に届く最終的な思考全文が同じなら、二重に表示しない。
  it('deduplicates final thinking after the streamed thinking entered history', () => {
    const state = createThinkingTextState();
    state.append('**Checking');
    state.append(' cwd**\nInspecting');
    const streamedText = state.takePending();
    expect(state.markPersisted(streamedText)).toBe(true);
    expect(state.markPersisted('**Checking cwd**\nInspecting')).toBe(false);
    expect(state.takePending()).toBe('');
  });

  // 【補足】重複判定は前後の空白だけ無視（trim）し、文中の空白や大文字小文字の違いは別物として扱う。
  it('trims only surrounding whitespace when comparing history entries', () => {
    const state = createThinkingTextState();
    expect(state.markPersisted(' \nThinking\t')).toBe(true);
    expect(state.markPersisted('Thinking')).toBe(false);
    expect(state.markPersisted('Think ing')).toBe(true);
    expect(state.markPersisted('Think  ing')).toBe(true);
    expect(state.markPersisted('thinking')).toBe(true);
  });

  // 【補足】clearPending() は未確定テキストだけ消し、記録済みの履歴キー（重複判定用）は残す。
  it('clears pending text while retaining every recorded history key', () => {
    const state = createThinkingTextState();
    state.markPersisted('first');
    state.markPersisted('second');
    state.append('unfinished');
    state.clearPending();
    expect(state.takePending()).toBe('');
    expect(state.markPersisted('first')).toBe(false);
    expect(state.markPersisted('second')).toBe(false);
    expect(state.append('next')).toBe('next');
  });

  it('retains history keys when taking pending text', () => {
    const state = createThinkingTextState();
    state.markPersisted('already shown');
    state.append('already shown');
    expect(state.takePending()).toBe('already shown');
    expect(state.markPersisted('already shown')).toBe(false);
  });

  // 【補足】reset() は次のターンに向けて未確定テキストと履歴キーの両方を消す。
  it('resets pending text and all history keys for the next turn', () => {
    const state = createThinkingTextState();
    state.markPersisted('first');
    state.markPersisted('second');
    state.append('unfinished');
    state.reset();
    expect(state.takePending()).toBe('');
    expect(state.markPersisted('first')).toBe(true);
    expect(state.markPersisted('second')).toBe(true);
    expect(state.append('next')).toBe('next');
  });

  // 【補足】インスタンスはセッションごとに独立し、片方の操作がもう片方に影響しないことを確認する。
  it('keeps pending text and history keys isolated between sessions', () => {
    const first = createThinkingTextState();
    const second = createThinkingTextState();
    first.append('first');
    second.append('second');
    first.markPersisted('shared text');
    expect(second.markPersisted('shared text')).toBe(true);
    first.reset();
    expect(second.takePending()).toBe('second');
    expect(second.markPersisted('shared text')).toBe(false);
    expect(first.takePending()).toBe('');
  });
});
