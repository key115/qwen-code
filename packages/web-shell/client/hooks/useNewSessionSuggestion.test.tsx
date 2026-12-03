// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useNewSessionSuggestion,
  type NewSessionSuggestionState,
  type UseNewSessionSuggestionOptions,
} from './useNewSessionSuggestion';
import type { Message } from '../adapters/types';

// 【補足】このファイルの役割: useNewSessionSuggestion フックの単体テスト。
// このフックは入力欄の下書きを LLM（generateContent）で分類し、
// 「新しいセッションで始めては？（new_session）」「横道の質問なので /btw で聞いては？（btw）」
// という提案バナーを出すかを決める。被テスト側: client/hooks/useNewSessionSuggestion.ts
// （呼び出し元は client/App.tsx）。
// テストの共通手法:
// 1) testState をモジュール変数で持ち、Host コンポーネントがそれを読んでフックに渡す
// 2) vi.useFakeTimers() で 700ms のデバウンスを advanceTimersByTime(701) で一気に進める
// 3) generateContent を async generator（async function*）のモックにし、LLM のストリーミング
//    応答（delta = 本文の断片、done = 完了）を擬似的に流す
// 4) flush() でマイクロタスク（Promise の後続処理）を消化してから結果を検証する
// 入力文字列は中国語（実際の利用者層に合わせた例）。意味は各テストの補足に記す。

// 【補足】IS_REACT_ACT_ENVIRONMENT=true で「act() を使うテスト環境」だと React に伝え、警告を抑える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let latestSuggestion: NewSessionSuggestionState | null = null;

// 【補足】フックに渡すオプションの現在値。テストごとに書き換えて rerenderHost() で反映する。
// afterEach で必ず初期値に戻す（テスト間の状態漏れ防止）。
// - inputText: 入力欄の下書き（Host が updateInput() で渡す）
// - contextUsageRatio: コンテキストウィンドウの使用率（0〜1）
// - hasAttachments: 添付の有無。null は「不明」を表し、安全側（添付ありと同じ扱い）になる
// - generateContent: LLM 呼び出しのモック。`as string | undefined` などは型を広げるための注釈
const testState = {
  enabled: true,
  inputText: '',
  messages: [] as Message[],
  sessionId: 'session-1' as string | undefined,
  contextUsageRatio: 0,
  isRunning: false,
  dialogOpen: false,
  hasAttachments: false as boolean | null,
  generateContent:
    vi.fn<NonNullable<UseNewSessionSuggestionOptions['generateContent']>>(),
};

// 【補足】フックを呼ぶだけのテスト用コンポーネント。分割代入の残余（...options）で inputText 以外を
// まとめてフックに渡し、inputText は useEffect 経由で updateInput() に渡す（実際の入力欄と同じ流れ）。
// 戻り値の suggestion を latestSuggestion に書き出して、テスト側から検証できるようにする。
function Host() {
  const { inputText, ...options } = testState;
  const { suggestion, updateInput } = useNewSessionSuggestion(options);
  React.useEffect(() => {
    updateInput(inputText);
  }, [inputText, updateInput]);
  latestSuggestion = suggestion;
  return null;
}

async function renderHost() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(React.createElement(Host));
  });
}

async function rerenderHost() {
  await act(async () => {
    root?.render(React.createElement(Host));
  });
}

// 【補足】act の中で Promise.resolve() を待つことで、保留中のマイクロタスク（async generator の
// 次の値の取り出しや state 更新）を進める。ストリームは複数段の await を経るので times 回繰り返す。
async function flush(times = 1) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

// 【補足】各テスト後に React ルートを破棄し、testState を初期値に戻し、偽タイマーを本物に戻す。
afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  latestSuggestion = null;
  testState.enabled = true;
  testState.inputText = '';
  testState.messages = [];
  testState.sessionId = 'session-1';
  testState.contextUsageRatio = 0;
  testState.isRunning = false;
  testState.dialogOpen = false;
  testState.hasAttachments = false;
  testState.generateContent.mockReset();
  vi.useRealTimers();
});

describe('useNewSessionSuggestion', () => {
  // 【補足】コンテキスト使用率（ratio）だけが変わった場合は実行中の LLM 要求を中断しないこと、
  // そして次に入力が編集されたときは最新の ratio で判定し直すことを検証する。
  // 手順: 1) ratio 0.4（new_session 許可条件 0.35 以上）で要求開始（pending で完了させない）
  // 2) ratio を 0.05 に下げて再描画 → signal は中断されず、追加の要求もない
  // 3) 入力を編集 → 古い要求は中断（aborted）され、ratio 0.05 では条件を満たさないので再要求しない。
  it('keeps an in-flight request on ratio-only updates and uses the latest ratio on the next edit', async () => {
    vi.useFakeTimers();
    testState.inputText = 'Analyze the release architecture';
    testState.contextUsageRatio = 0.4;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    testState.generateContent.mockImplementation(async function* () {
      await pending;
      yield {
        type: 'done',
        requestId: 'ratio-request',
        model: 'fast-model',
        modelSource: 'fast',
      };
    });
    await renderHost();
    act(() => vi.advanceTimersByTime(701));
    await flush(3);
    expect(testState.generateContent).toHaveBeenCalledOnce();
    // 【補足】generateContent の第 2 引数 { signal } から中断シグナル（AbortSignal）を取り出し、
    // 要求が中断されたかどうかを signal.aborted で観測する。`!` は非 null アサーション。
    const signal = testState.generateContent.mock.calls[0][1]!.signal!;
    expect(signal.aborted).toBe(false);

    testState.contextUsageRatio = 0.05;
    await rerenderHost();
    expect(signal.aborted).toBe(false);
    act(() => vi.advanceTimersByTime(701));
    await flush(3);
    expect(testState.generateContent).toHaveBeenCalledOnce();

    testState.inputText = 'Analyze the release architecture in detail';
    await rerenderHost();
    expect(signal.aborted).toBe(true);
    act(() => vi.advanceTimersByTime(701));
    await flush(3);
    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion).toBeNull();
    await act(async () => finish());
  });

  // 【補足】「新しい設計文書を書いて」という明示的な新タスクの文言でも、過去の会話がほぼ無い
  // （メッセージ 1 件・使用率 0）なら分岐元がないので、LLM を呼ばず提案もしないことを検証する。
  // 入力文の意味: 「Web Shell の新機能案をテーマに新しい設計文書を書いて」。
  it('does not suggest a new session for explicit new-task wording when there is almost no prior context', async () => {
    vi.useFakeTimers();
    testState.inputText = '帮我写一篇新的设计文档，主题是 Web Shell 新功能方案';
    testState.messages = [
      {
        id: 'm-1',
        role: 'user',
        content: 'hello',
        timestamp: 1,
      },
    ] as Message[];
    testState.contextUsageRatio = 0;

    await renderHost();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush(3);

    expect(latestSuggestion).toBeNull();
    expect(testState.generateContent).not.toHaveBeenCalled();
  });

  // 【補足】明示的な新タスクの文言 + 既存の会話（user/assistant の 1 往復 =「現在の実装を見て」
  // 「現在の実装の説明です」）があれば、LLM の new_session 判定（信頼度 0.9）で提案が出ることを検証する。
  // 後半では入力を「ついでにテストを足して」（「顺手」で始まる続きの入力）に変えると提案が消えることも確認する。
  it('suggests a new session once explicit new-task wording has some existing context to diverge from', async () => {
    vi.useFakeTimers();
    testState.inputText = '帮我写一篇新的设计文档，主题是 Web Shell 新功能方案';
    testState.messages = [
      {
        id: 'm-1',
        role: 'user',
        content: '先看一下当前实现',
        timestamp: 1,
      },
      {
        id: 'm-2',
        role: 'assistant',
        content: '这里是当前实现的说明',
        timestamp: 2,
      },
    ] as Message[];
    testState.generateContent.mockImplementation(async function* () {
      yield {
        type: 'delta',
        requestId: 'req-1',
        seq: 0,
        text: JSON.stringify({
          suggestion: 'new_session',
          confidence: 0.9,
        }),
      };
      yield {
        type: 'done',
        requestId: 'req-1',
        model: 'fast-model',
        modelSource: 'fast',
      };
    });

    await renderHost();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush(3);

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion).toEqual({
      suggestion: 'new_session',
      classifiedInput: '帮我写一篇新的设计文档，主题是 Web Shell 新功能方案',
      sourceSessionId: 'session-1',
    });

    testState.inputText = '顺手补个测试';
    await rerenderHost();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush(3);

    expect(latestSuggestion).toBeNull();
  });

  // 【補足】入力欄の下書きを残したままセッションが切り替わった場合、新しいセッションの文脈で
  // 分類し直し、提案の sourceSessionId が新しいセッション ID になることを検証する。
  // （古いセッションでの判定結果を新しいセッションに持ち越さないため）
  it('reclassifies a preserved draft after the session changes', async () => {
    vi.useFakeTimers();
    testState.inputText = '帮我写一篇新的设计文档，主题是 Web Shell 新功能方案';
    testState.messages = [
      {
        id: 'm-1',
        role: 'user',
        content: '先看一下当前实现',
        timestamp: 1,
      },
      {
        id: 'm-2',
        role: 'assistant',
        content: '这里是当前实现的说明',
        timestamp: 2,
      },
    ] as Message[];
    testState.generateContent.mockImplementation(async function* () {
      yield {
        type: 'delta',
        requestId: 'req-1',
        seq: 0,
        text: JSON.stringify({
          suggestion: 'new_session',
          confidence: 0.9,
        }),
      };
    });

    await renderHost();
    testState.sessionId = 'session-2';
    await rerenderHost();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush(3);

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion?.sourceSessionId).toBe('session-2');
  });

  // The classifier is instructed to return JSON only, but live it sometimes
  // wraps a valid decision in prose or a code fence. These pin the extraction
  // fallback: recover the object when one is there, stay fail-closed when not.
  //
  // 日本語
  // 分類器（classifier）には JSON だけを返すよう指示しているが、実際には正しい判定を
  // 説明文やコードフェンス（```）で包んで返すことがある。以下のテストはその抽出の
  // フォールバックを固定する: JSON オブジェクトが含まれていれば取り出し、無ければ
  // fail-closed（判定不能＝提案を出さない安全側）のままにする。
  const NEW_TASK_DRAFT = '帮我写一篇新的设计文档，主题是 Web Shell 新功能方案';
  const CONTEXT_MESSAGES = [
    {
      id: 'm-1',
      role: 'user',
      content: '先看一下当前实现',
      timestamp: 1,
    },
    {
      id: 'm-2',
      role: 'assistant',
      content: '这里是当前实现的说明',
      timestamp: 2,
    },
  ] as Message[];

  // 【補足】共通ヘルパー: LLM が decisionText を 1 つの delta として返し done で終わるようモックし、
  // 描画 → デバウンス経過 → マイクロタスク消化までを行う。既定では「新タスクの下書き」と
  // 「1 往復の既存会話」を使う。各テストはこの後に latestSuggestion を検証する。
  async function classify(
    decisionText: string,
    inputText = NEW_TASK_DRAFT,
    messages = CONTEXT_MESSAGES,
  ) {
    vi.useFakeTimers();
    testState.inputText = inputText;
    testState.messages = messages;
    testState.generateContent.mockImplementation(async function* () {
      yield {
        type: 'delta',
        requestId: 'req-1',
        seq: 0,
        text: decisionText,
      };
      yield {
        type: 'done',
        requestId: 'req-1',
        model: 'fast-model',
        modelSource: 'fast',
      };
    });

    await renderHost();
    act(() => {
      vi.advanceTimersByTime(701);
    });
    await flush(3);
  }

  // 【補足】btw（横道の質問）は既存会話が 1 往復だけでも分類対象になることを検証する。
  // 入力の意味: 「ここの confidence しきい値はなぜ 0.75 なの？」
  it('classifies a side question after only one prior exchange', async () => {
    const sideQuestion = '这里的 confidence 阈值为什么是 0.75？';
    await classify(
      JSON.stringify({ suggestion: 'btw', confidence: 0.92 }),
      sideQuestion,
    );

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion).toEqual({
      suggestion: 'btw',
      classifiedInput: sideQuestion,
      sourceSessionId: 'session-1',
    });
  });

  // 【補足】「顺手问下（ついでに聞くけど）」で始まる入力は FOLLOWUP_LIKE_PATTERNS（続きの入力）に
  // 一致し new_session は不許可になるが、btw の判定までは止めずに LLM に届くことを検証する。
  it('lets common side-question wording reach the classifier', async () => {
    const sideQuestion = '顺手问下，这里的 confidence 阈值为什么是 0.75？';
    await classify(
      JSON.stringify({ suggestion: 'btw', confidence: 0.9 }),
      sideQuestion,
    );

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion?.suggestion).toBe('btw');
  });

  // 【補足】btw 用の緩い条件（会話 2 件以上）で LLM を呼んだ場合、LLM が new_session と答えても
  // new_session 自体の条件（会話 8 件以上 or 使用率 0.35 以上）を満たさないので提案しないことを検証する。
  it('does not surface new_session from the relaxed BTW context floor', async () => {
    await classify(
      JSON.stringify({ suggestion: 'new_session', confidence: 0.96 }),
      '这里的 confidence 阈值为什么是 0.75？',
    );

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion).toBeNull();
  });

  // 【補足】会話が 1 往復未満（メッセージ 1 件）なら btw の条件も満たさず、LLM を呼ばないことを検証する。
  it('does not classify BTW with less than one prior exchange', async () => {
    await classify(
      JSON.stringify({ suggestion: 'btw', confidence: 0.96 }),
      '这里的 confidence 阈值为什么是 0.75？',
      CONTEXT_MESSAGES.slice(0, 1),
    );

    expect(testState.generateContent).not.toHaveBeenCalled();
    expect(latestSuggestion).toBeNull();
  });

  // 【補足】it.each は引数を変えて同じテストを繰り返す（JUnit のパラメータ化テストに相当）。
  // 添付あり（true）または不明（null）の場合は btw を許可しない。会話が少なく new_session も
  // 不許可なので、LLM 自体を呼ばないことを検証する（無駄な LLM 呼び出しの防止）。
  it.each([true, null])(
    'does not classify a low-context side question when attachment presence is %s',
    async (hasAttachments) => {
      testState.hasAttachments = hasAttachments;
      await classify(
        JSON.stringify({ suggestion: 'btw', confidence: 0.96 }),
        '这里的 confidence 阈值为什么是 0.75？',
      );

      expect(testState.generateContent).not.toHaveBeenCalled();
      expect(latestSuggestion).toBeNull();
    },
  );

  // 【補足】説明文の後ろに JSON が続く応答から判定を取り出し、new_session の提案を出せることを検証する。
  it('recovers a positive decision wrapped in prose (observed live)', async () => {
    // Verbatim shape from a live run: prose preamble + bare JSON.
    // 実運用で観測した応答そのままの形: 前置きの説明文 + 裸の JSON。
    await classify(
      'The user is explicitly switching to a completely new task, which is ' +
        'unrelated to the previous discussion. This is a clear topic change.\n\n' +
        JSON.stringify({ suggestion: 'new_session', confidence: 0.98 }),
    );

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion).toEqual({
      suggestion: 'new_session',
      classifiedInput: NEW_TASK_DRAFT,
      sourceSessionId: 'session-1',
    });
  });

  // 【補足】```json ... ``` のコードフェンスで包まれた JSON からも判定を取り出せることを検証する。
  it('recovers a positive decision inside a code fence', async () => {
    await classify(
      '```json\n' +
        JSON.stringify({ suggestion: 'new_session', confidence: 0.95 }) +
        '\n```',
    );

    expect(latestSuggestion).toEqual({
      suggestion: 'new_session',
      classifiedInput: NEW_TASK_DRAFT,
      sourceSessionId: 'session-1',
    });
  });

  // 【補足】正しく解析できても判定が none（提案不要）ならバナーを出さないことを検証する。
  it('keeps the banner hidden for a valid none decision', async () => {
    await classify(
      'This is a follow-up on the same topic.\n\n' +
        JSON.stringify({ suggestion: 'none', confidence: 0.97 }),
    );

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion).toBeNull();
  });

  // 【補足】添付なし（hasAttachments=false）で LLM が btw と判定すれば btw の提案が出ることを検証する。
  it('suggests BTW for a side question without attachments', async () => {
    await classify(JSON.stringify({ suggestion: 'btw', confidence: 0.92 }));

    expect(latestSuggestion).toEqual({
      suggestion: 'btw',
      classifiedInput: NEW_TASK_DRAFT,
      sourceSessionId: 'session-1',
    });
  });

  // 【補足】添付あり/不明のときは LLM が btw と答えても提案しないことを検証する。
  // 【推測】/btw の横道質問には添付を持ち込めないため、添付付きの下書きを btw へ誘導しない設計。
  it.each([true, null])(
    'does not suggest BTW when attachment presence is %s',
    async (hasAttachments) => {
      testState.hasAttachments = hasAttachments;
      await classify(JSON.stringify({ suggestion: 'btw', confidence: 0.92 }));

      expect(latestSuggestion).toBeNull();
    },
  );

  // 【補足】形式が不正な判定はすべて提案なし（fail-closed）になることを検証する。
  // 1) 想定外のキー（旧形式の shouldSuggestNewSession） 2) 未知の suggestion 値 'later'
  // 3) 範囲外の信頼度 1.1（0〜1 を超える）
  it.each([
    JSON.stringify({ shouldSuggestNewSession: true, confidence: 0.98 }),
    JSON.stringify({ suggestion: 'later', confidence: 0.98 }),
    JSON.stringify({ suggestion: 'btw', confidence: 1.1 }),
  ])('stays fail-closed for an invalid decision: %s', async (decision) => {
    await classify(decision);

    expect(latestSuggestion).toBeNull();
  });

  // 【補足】波括弧を含むが JSON として解析できない説明文だけの応答では、提案を出さないことを検証する。
  it('stays fail-closed on prose with no recoverable JSON object', async () => {
    await classify(
      'I think {this draft} switches topics, but here is no JSON to parse.',
    );

    expect(testState.generateContent).toHaveBeenCalledOnce();
    expect(latestSuggestion).toBeNull();
  });
});
