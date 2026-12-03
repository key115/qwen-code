// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSISTANT_FEEDBACK_STORAGE_KEY,
  MAX_ASSISTANT_FEEDBACK_SESSIONS,
  describeFeedbackUserMessage,
  feedbackUserMessageOf,
  notifyAssistantFeedback,
  readAssistantFeedbackStore,
  setAssistantFeedbackRating,
  shouldOfferAssistantFeedback,
  writeAssistantFeedbackStore,
  type AssistantFeedbackStore,
} from './assistantFeedback';

// 【補足】このファイルの役割: utils/assistantFeedback.ts（AI 回答への 👍/👎 評価機能）の単体テスト。
// ユーザーが各ターンの回答に付けた評価（'up' / 'down'）を、ブラウザの localStorage に
// `{ [sessionId]: { [turnId]: 'up' | 'down' } }` 形式で保存する。主な検証内容:
// - 読み込み: 壊れた JSON・別バージョンの形式・localStorage 自体の例外でも落ちず、空として扱う。
// - 書き込み: 保存失敗（容量超過など）でも例外を投げず、最新 MAX_ASSISTANT_FEEDBACK_SESSIONS 件の
//   セッションだけを残す（古いものから削除して容量を抑える）。
// - 機能の有効判定、ホストアプリへの評価通知（ハンドラーの例外を握りつぶす）、
//   評価対象のユーザープロンプト要約の作り方。
// 冒頭の `@vitest-environment jsdom` で window.localStorage が使えるブラウザ風環境にしている。

// 【補足】指定したセッション ID それぞれに 'turn-1': 'up' を 1 件ずつ持つストアを作るヘルパー。
function storeOf(sessionIds: readonly string[]): AssistantFeedbackStore {
  const store: AssistantFeedbackStore = {};
  for (const sessionId of sessionIds) {
    store[sessionId] = { 'turn-1': 'up' };
  }
  return store;
}

function sessionIds(n: number): string[] {
  return Array.from({ length: n }, (_, index) => `session-${index}`);
}

// 【補足】テスト間で保存内容やスパイ（spyOn で差し替えた関数）が残らないよう、前後で初期化する。
beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('readAssistantFeedbackStore', () => {
  it('round-trips what writeAssistantFeedbackStore persisted', () => {
    const store = setAssistantFeedbackRating({}, 'session-1', 'turn-1', 'down');
    writeAssistantFeedbackStore(store);
    expect(readAssistantFeedbackStore()).toEqual({
      'session-1': { 'turn-1': 'down' },
    });
  });

  // 【補足】JSON でない・評価値が不正（'maybe'）・オブジェクトでない、のいずれも「評価なし」扱い。
  // 一部だけ推測で読み取るより、何も表示しない方が安全という方針。
  it('degrades to nothing marked instead of guessing', () => {
    window.localStorage.setItem(ASSISTANT_FEEDBACK_STORAGE_KEY, 'not json');
    expect(readAssistantFeedbackStore()).toEqual({});

    window.localStorage.setItem(
      ASSISTANT_FEEDBACK_STORAGE_KEY,
      JSON.stringify({ v: 1, 'session-1': { 'turn-1': 'maybe' } }),
    );
    expect(readAssistantFeedbackStore()).toEqual({});

    window.localStorage.setItem(ASSISTANT_FEEDBACK_STORAGE_KEY, '"a string"');
    expect(readAssistantFeedbackStore()).toEqual({});
  });

  it('ignores a payload written by another version', () => {
    window.localStorage.setItem(
      ASSISTANT_FEEDBACK_STORAGE_KEY,
      JSON.stringify({ v: 99, 'session-1': { 'turn-1': 'up' } }),
    );
    expect(readAssistantFeedbackStore()).toEqual({});
  });

  // 【補足】プライベートブラウズやセキュリティ設定で localStorage へのアクセスが例外になる環境を、
  // Storage.prototype.getItem のスパイで再現している。
  it('survives a localStorage that refuses to be read', () => {
    const getItem = vi
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(() => {
        throw new Error('unavailable');
      });
    expect(readAssistantFeedbackStore()).toEqual({});
    // Positive control: without this the assertion above passes on an empty
    // localStorage even if the spy never intercepts.
    // （訳）陽性対照（positive control）: これがないと、スパイが一度も割り込まなかった場合でも
    // localStorage が空なので上の検証は通ってしまう。
    expect(getItem).toHaveBeenCalled();
  });
});

describe('writeAssistantFeedbackStore', () => {
  it('never throws when localStorage refuses to be written', () => {
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota exceeded');
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() =>
      writeAssistantFeedbackStore(storeOf(['session-1'])),
    ).not.toThrow();
    expect(setItem).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  // 【補足】12 セッション分を書き込むと、上限（MAX_ASSISTANT_FEEDBACK_SESSIONS = 10 件）を超えた
  // 古い先頭 2 件（session-0, session-1）が削除される。
  it('keeps only the most recent sessions', () => {
    writeAssistantFeedbackStore(storeOf(sessionIds(12)));
    const stored = readAssistantFeedbackStore();
    expect(Object.keys(stored)).toHaveLength(MAX_ASSISTANT_FEEDBACK_SESSIONS);
    expect(Object.keys(stored)).toEqual(sessionIds(12).slice(2));
  });
});

describe('setAssistantFeedbackRating', () => {
  // 【補足】評価の付与 → 変更 → 解除（null）を確認する。解除で空になったセッションはキーごと消える。
  // 関数は元のストアを書き換えず新しいオブジェクトを返す（イミュータブル更新、React の state 向け）。
  it('marks, switches, and clears a turn', () => {
    const marked = setAssistantFeedbackRating({}, 'session-1', 'turn-1', 'up');
    expect(marked).toEqual({ 'session-1': { 'turn-1': 'up' } });
    const switched = setAssistantFeedbackRating(
      marked,
      'session-1',
      'turn-1',
      'down',
    );
    expect(switched).toEqual({ 'session-1': { 'turn-1': 'down' } });
    expect(
      setAssistantFeedbackRating(switched, 'session-1', 'turn-1', null),
    ).toEqual({});
  });

  it('keeps a session that is still being rated out of the prune order', () => {
    const atLimit = storeOf(sessionIds(MAX_ASSISTANT_FEEDBACK_SESSIONS));
    const edited = setAssistantFeedbackRating(
      atLimit,
      'session-0',
      'turn-1',
      'down',
    );
    // Adding one more session must drop the stalest one, not the just-edited.
    // （訳）セッションを 1 つ追加したら、削除されるのは最も古いものであって、今編集したものではない。
    // 【補足】session-0 は最古だったが評価を編集したことで「最新」に移動し、代わりに session-1 が消える。
    writeAssistantFeedbackStore({
      ...edited,
      'session-10': { 'turn-1': 'up' },
    });
    const stored = readAssistantFeedbackStore();
    expect(Object.keys(stored)).toContain('session-0');
    expect(Object.keys(stored)).not.toContain('session-1');
  });

  it('ignores an empty session or turn id', () => {
    const store = storeOf(['session-1']);
    expect(setAssistantFeedbackRating(store, '', 'turn-1', 'up')).toBe(store);
    expect(setAssistantFeedbackRating(store, 'session-1', '', 'up')).toBe(
      store,
    );
  });
});

// 【補足】評価ボタンを表示するかの判定。ホストが options で有効化しており、セッションがあり、
// 対話モード（interactive）の画面である場合だけ表示する。
describe('shouldOfferAssistantFeedback', () => {
  // 【補足】既定値（interactive / session-1 / options: {}）に、指定した項目だけ上書きして呼ぶヘルパー。
  // `'sessionId' in overrides` で「キー自体が渡されたか」を見ているので、
  // `{ sessionId: undefined }` を明示すれば「セッションなし」を表現できる（?? では区別できない）。
  const offer = (overrides: {
    renderMode?: 'interactive' | 'readonly' | 'document';
    sessionId?: string;
    options?: { enabled?: boolean };
  }) =>
    shouldOfferAssistantFeedback({
      renderMode: overrides.renderMode ?? 'interactive',
      sessionId: 'sessionId' in overrides ? overrides.sessionId : 'session-1',
      options: 'options' in overrides ? overrides.options : {},
    });

  it('offers the marks to a live session the host opted in', () => {
    expect(offer({})).toBe(true);
  });

  it('stays off when the host did not opt in', () => {
    expect(offer({ options: undefined })).toBe(false);
  });

  it('stays off when the host switched it back off', () => {
    expect(offer({ options: { enabled: false } })).toBe(false);
  });

  it('stays off without a session to store the mark against', () => {
    expect(offer({ sessionId: undefined })).toBe(false);
  });

  it('stays off in a read-only or embedded transcript', () => {
    expect(offer({ renderMode: 'readonly' })).toBe(false);
    expect(offer({ renderMode: 'document' })).toBe(false);
  });
});

// 【補足】ホストへ評価を通知するとき、「どのプロンプトへの回答か」を短い文字列で添えるための要約処理。
describe('describeFeedbackUserMessage', () => {
  // 【補足】長いプロンプトは末尾 100 文字を残す（先頭ではなく、直前の具体的な依頼が残りやすい末尾）。
  it('keeps the tail of a long prompt', () => {
    const prompt = `${'a'.repeat(150)}TAIL`;
    const described = describeFeedbackUserMessage({ content: prompt });
    expect(described.text).toHaveLength(100);
    expect(described.text.endsWith('TAIL')).toBe(true);
  });

  it('trims and forwards a short prompt whole', () => {
    expect(
      describeFeedbackUserMessage({ content: '  hello  ', timestamp: 42 }),
    ).toEqual({ text: 'hello', timestamp: 42 });
  });

  // 【補足】文字のないプロンプトは添付内容で表す: '[图片]' = 画像、'[附件]' = 添付ファイル（中国語の固定ラベル）。
  it('names what a text-less prompt carried', () => {
    expect(
      describeFeedbackUserMessage({ content: '', images: [{}] }).text,
    ).toBe('[图片]');
    expect(
      describeFeedbackUserMessage({ content: '   ', files: [{}] }).text,
    ).toBe('[附件]');
    expect(
      describeFeedbackUserMessage({
        content: '',
        images: [{}, {}],
        files: [{}],
      }).text,
    ).toBe('[图片] [附件]');
  });

  it('leaves the timestamp out when the transcript has none', () => {
    expect(describeFeedbackUserMessage({ content: 'hi' })).toEqual({
      text: 'hi',
    });
  });
});

// 【補足】メッセージ一覧から指定 ID のユーザー発言（またはユーザーが実行したシェルコマンド）を探して要約する。
// assistant のメッセージや存在しない ID なら、推測せず空文字を返す。
describe('feedbackUserMessageOf', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'first prompt', timestamp: 10 },
    { id: 'a1', role: 'assistant', content: 'answer' },
    { id: 's1', role: 'user_shell', command: 'ls -la', timestamp: 20 },
  ];

  it('reports the prompt of the turn it is asked about', () => {
    expect(feedbackUserMessageOf(messages, 'u1')).toEqual({
      text: 'first prompt',
      timestamp: 10,
    });
  });

  it('uses a shell turn\u2019s command as its prompt', () => {
    expect(feedbackUserMessageOf(messages, 's1')).toEqual({
      text: 'ls -la',
      timestamp: 20,
    });
  });

  it('reports an unknown prompt rather than guessing one', () => {
    expect(feedbackUserMessageOf(messages, 'missing')).toEqual({ text: '' });
    expect(feedbackUserMessageOf(messages, 'a1')).toEqual({ text: '' });
  });
});

describe('notifyAssistantFeedback', () => {
  const info = {
    rating: 'up' as const,
    promptId: 'prompt-1',
    sessionId: 'session-1',
    userMessage: { text: 'hello', timestamp: 42 },
  };

  it('hands the mark to the host', () => {
    const handler = vi.fn();
    notifyAssistantFeedback(handler, info);
    expect(handler).toHaveBeenCalledWith(info);
  });

  it('does nothing without a handler', () => {
    expect(() => notifyAssistantFeedback(undefined, info)).not.toThrow();
  });

  // 【補足】ホスト側ハンドラーが例外を投げても、評価自体は保存済みなので UI を壊さない。
  // 例外は console.warn に記録するだけにする。
  it('swallows a throwing handler: the mark is already made', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() =>
      notifyAssistantFeedback(() => {
        throw new Error('host blew up');
      }, info),
    ).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });
});
