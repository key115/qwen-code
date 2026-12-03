/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useUserMessageQueue フック（useUserMessageQueue.ts）の単体テスト。
// AI が応答中にユーザーが追加で入力したメッセージは、すぐ送らずに「コマンドキュー」へ積まれ、応答完了後にまとめて送られる。
// 実際のキューは @qwen-code/core 側のモジュール（enqueue / dequeueAllMatching など）が持ち、
// このフックはその内容を購読して UI 用に「ユーザーの通常プロンプトだけ」の文字列配列（messageQueue）として見せる。
// 呼び出し元は ui/AppContainer.tsx。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import { useUserMessageQueue } from './useUserMessageQueue.js';

interface QueueItem {
  prompt: string;
  commandMode: string;
  targetAgentId?: string;
  skipSlashCommands?: boolean;
  suppressWorkflowKeyword?: boolean;
}

// 【補足】core のコマンドキューをテスト内で再現するための簡易ストア。items がキューの中身、
// subscribers が変更通知を受け取るコールバック（React の再描画トリガー）の集合。
const queueState: { items: QueueItem[]; subscribers: Set<() => void> } = {
  items: [],
  subscribers: new Set(),
};

function notify() {
  for (const s of queueState.subscribers) s();
}

// 【補足】@qwen-code/core のうちキュー操作関数だけを上の簡易ストアを使う偽物に差し替え、他は本物のまま使う。
// importOriginal() で本物のモジュールを取り出し、スプレッド構文（...）で展開してから一部を上書きしている。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    enqueue: vi.fn((cmd: QueueItem) => {
      queueState.items = [...queueState.items, cmd];
      notify();
    }),
    clearCommandQueue: vi.fn(() => {
      queueState.items = [];
      notify();
    }),
    dequeueAllMatching: vi.fn((pred: (cmd: QueueItem) => boolean) => {
      const matched = queueState.items.filter(pred);
      queueState.items = queueState.items.filter((c) => !pred(c));
      notify();
      return matched;
    }),
    subscribeToCommandQueue: vi.fn((cb: () => void) => {
      queueState.subscribers.add(cb);
      return () => queueState.subscribers.delete(cb);
    }),
    getCommandQueueSnapshot: vi.fn(() => queueState.items),
  };
});

describe('useUserMessageQueue', () => {
  beforeEach(() => {
    queueState.items = [];
    queueState.subscribers = new Set();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】初期状態ではキューが空で、まとめたテキストも空文字であることを確認する。
  it('starts empty', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());
    expect(result.current.messageQueue).toEqual([]);
    expect(result.current.getQueuedMessagesText()).toBe('');
  });

  // 【補足】前後の空白を取り除いてからキューに積み、messageQueue に反映されることを確認する。
  it('addMessage trims and enqueues a user prompt; messageQueue projects it', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('  hello  ');
    });

    expect(result.current.messageQueue).toEqual(['hello']);
    expect(result.current.getQueuedMessagesText()).toBe('hello');
  });

  // 【補足】空白だけのメッセージは積まない（空のプロンプトを AI に送らないため）。
  it('addMessage drops empty / whitespace-only messages', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('   ');
    });

    expect(result.current.messageQueue).toEqual([]);
  });

  // 【補足】'/Users/...' のように / で始まるがスラッシュコマンドではない入力（ファイルパス）は、
  // 判定関数 shouldSkipSlashCommands が true を返すと skipSlashCommands: true を付けて積まれる。
  // これがないと、後でキューを処理するときに '/Users' というスラッシュコマンドとして誤解釈されてしまう。
  it('marks path-like queued prompts to bypass slash routing', async () => {
    const shouldSkipSlashCommands = vi.fn(() => true);
    const { result } = await renderHook(() =>
      useUserMessageQueue(shouldSkipSlashCommands),
    );

    act(() => {
      result.current.addMessage('/Users/me/project 这里面有啥');
    });

    expect(shouldSkipSlashCommands).toHaveBeenCalledWith(
      '/Users/me/project 这里面有啥',
    );
    expect(queueState.items[0]).toMatchObject({
      skipSlashCommands: true,
    });
  });

  // 【補足】'ultracode' キーワードによるワークフロー自動起動を、そのプロンプトだけ抑止する指定
  // （suppressWorkflowKeyword）が、キューに積んだ後も失われないことを確認する。
  it('preserves the per-prompt ultracode suppression choice', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('ultracode inspect this', {
        suppressWorkflowKeyword: true,
      });
    });

    expect(queueState.items[0]).toMatchObject({
      prompt: 'ultracode inspect this',
      suppressWorkflowKeyword: true,
    });
  });

  // 【補足】キューにはサブエージェント宛て（targetAgentId あり）やスラッシュコマンド（commandMode: 'slash'）も混在するが、
  // 画面の「送信待ちメッセージ」にはユーザーの通常プロンプトだけを表示することを確認する。
  it('messageQueue filters out agent-targeted commands', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      queueState.items = [
        { prompt: 'hi', commandMode: 'prompt' },
        { prompt: 'agent', commandMode: 'prompt', targetAgentId: 'a1' },
        { prompt: 'cmd', commandMode: 'slash' },
      ];
      for (const s of queueState.subscribers) s();
    });

    expect(result.current.messageQueue).toEqual(['hi']);
  });

  // 【補足】popAllMessages は待機中の通常プロンプトをすべて取り出し、空行（\n\n）区切りで 1 つにまとめる。
  // 取り出した後はキューが空になる。InputPrompt.tsx の tryLoadQueuedMessages() が、入力欄が空のときに ↑ キーで
  // 待機中メッセージを入力欄へ戻して編集できるようにするために使う。
  it('popAllMessages drains user prompts and joins them with double-newline', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    act(() => {
      result.current.addMessage('one');
      result.current.addMessage('two');
    });

    let popped: string | undefined;
    act(() => {
      popped = result.current.popAllMessages();
    });

    expect(popped).toBe('one\n\ntwo');
    expect(result.current.messageQueue).toEqual([]);
  });

  // 【補足】取り出すものがなければ空文字ではなく undefined を返す。初期値に 'sentinel' を入れておき、
  // 確実に undefined で上書きされたことを確かめている。
  it('popAllMessages returns undefined when nothing matches', async () => {
    const { result } = await renderHook(() => useUserMessageQueue());

    let popped: string | undefined = 'sentinel';
    act(() => {
      popped = result.current.popAllMessages();
    });

    expect(popped).toBeUndefined();
  });
});
