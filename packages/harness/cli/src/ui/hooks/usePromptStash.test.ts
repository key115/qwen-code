/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type { MutableRefObject } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  persistentStateMock,
  renderHookWithProviders,
} from '../../test-utils/render.js';
import type {
  TextBuffer,
  TextBufferSnapshot,
} from '../components/shared/text-buffer.js';
import { usePromptStash } from './usePromptStash.js';

// 【補足】このファイルの役割: usePromptStash.ts の単体テスト。
// usePromptStash は Ctrl+S で入力中の下書きを一時退避（stash）し、もう一度押すと取り出すフック
// （InputStateProvider.tsx で保持され、InputPrompt.tsx から操作される）。
// toggleStash() の戻り値 'push'（退避）/ 'pop'（復元）/ 'noop'（何もしない）と、
// 送信後に退避内容を自動で戻す markRestorePending() の予約挙動を中心に検証する。
// persistentStateMock は、ディスクに永続化される小さな状態（ヒント表示済みフラグ等）の偽物。

/**
 * Minimal buffer stand-in: the stash only needs text, a snapshot round trip and
 * a clear, so a fake keeps these tests off the ink render path.
 */
// 最小限のバッファー代替です。
// 退避処理に必要なのはテキストとスナップショットの保存・復元、消去だけなので、偽物を使って Ink の描画を介さずにテストできます。
function createFakeBuffer(initialText = ''): TextBuffer {
  let text = initialText;
  const fake = {
    get text() {
      return text;
    },
    setText: (next: string) => {
      text = next;
    },
    getSnapshot: (): TextBufferSnapshot => ({
      lines: text.split('\n'),
      cursorRow: 0,
      cursorCol: text.length,
      pastedContent: {},
      expandedPaste: null,
      imagePastedContent: {},
      nextImagePasteId: 0,
    }),
    restoreSnapshot: (snapshot: TextBufferSnapshot) => {
      text = snapshot.lines.join('\n');
    },
  };
  return fake as unknown as TextBuffer;
}

// 【補足】フックを Provider 付き（UIStateContext 等が必要なため）で描画するヘルパー。
// bufferRef は「最新のバッファーを参照する ref」で、非同期処理後でも現在の入力欄を触れるようにフックへ渡す。
async function renderStash(buffer: TextBuffer) {
  const bufferRef: MutableRefObject<TextBuffer | null> = { current: buffer };
  const rendered = await renderHookWithProviders(() =>
    usePromptStash({ buffer, bufferRef }),
  );
  return { ...rendered, bufferRef };
}

describe('usePromptStash()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    persistentStateMock.setData({});
  });

  // 【補足】下書きがある状態で toggle すると退避（push）され、入力欄（composer）が空になること。
  // let outcome を act の外で宣言しているのは、act 内で得た戻り値を後で検証するため。
  it('pushes the draft and clears the composer', async () => {
    const buffer = createFakeBuffer('a long enough draft');
    const { result } = await renderStash(buffer);

    let outcome;
    await act(async () => {
      outcome = result.current.toggleStash();
    });

    expect(outcome).toBe('push');
    expect(buffer.text).toBe('');
    expect(result.current.hasStash).toBe(true);
  });

  // 【補足】入力欄が空で退避内容がある状態で toggle すると、下書きが戻る（pop）こと。
  it('pops the draft back when the composer is empty', async () => {
    const buffer = createFakeBuffer('draft to park');
    const { result } = await renderStash(buffer);

    await act(async () => {
      result.current.toggleStash();
    });
    let outcome;
    await act(async () => {
      outcome = result.current.toggleStash();
    });

    expect(outcome).toBe('pop');
    expect(buffer.text).toBe('draft to park');
    expect(result.current.hasStash).toBe(false);
  });

  // 【補足】入力欄も退避内容も空なら何もしない（noop）こと。
  it('reports noop and changes nothing on an empty composer with no stash', async () => {
    const buffer = createFakeBuffer('');
    const { result } = await renderStash(buffer);

    let outcome;
    await act(async () => {
      outcome = result.current.toggleStash();
    });

    expect(outcome).toBe('noop');
    expect(buffer.text).toBe('');
    expect(result.current.hasStash).toBe(false);
  });

  // 【補足】空白だけの入力は「空」とみなし、空白を退避せずに下書きを戻すこと。
  it('treats a whitespace-only composer as empty', async () => {
    const buffer = createFakeBuffer('parked');
    const { result } = await renderStash(buffer);

    await act(async () => {
      result.current.toggleStash();
    });
    buffer.setText('   ');
    let outcome;
    await act(async () => {
      outcome = result.current.toggleStash();
    });

    expect(outcome).toBe('pop');
    expect(buffer.text).toBe('parked');
  });

  // 【補足】退避中に別の内容を送信した場合（送信で入力欄が空になる）、予約（markRestorePending）により
  // 退避していた下書きが自動で入力欄に戻ること。waitUntilReady は effect の実行完了を待つヘルパー。
  it('restores the draft after a submit clears the composer', async () => {
    const buffer = createFakeBuffer('parked draft');
    const { result, waitUntilReady } = await renderStash(buffer);

    await act(async () => {
      result.current.toggleStash();
    });
    await act(async () => {
      // Stand in for a submit: the composer is cleared, then the restore armed.
      // 送信を再現します。
      // 入力欄を空にしてから、復元を有効にします。
      buffer.setText('');
      result.current.markRestorePending();
    });
    await waitUntilReady();

    expect(buffer.text).toBe('parked draft');
    expect(result.current.hasStash).toBe(false);
  });

  // 【補足】復元時に入力欄に別の文字があるなら、ユーザーの入力を上書きせず退避内容を保持し続けること。
  it('keeps the stash when the user typed a new draft before the restore', async () => {
    const buffer = createFakeBuffer('parked draft');
    const { result, waitUntilReady } = await renderStash(buffer);

    await act(async () => {
      result.current.toggleStash();
    });
    await act(async () => {
      buffer.setText('something else entirely');
      result.current.markRestorePending();
    });
    await waitUntilReady();

    expect(buffer.text).toBe('something else entirely');
    expect(result.current.hasStash).toBe(true);
  });

  it('does not arm a restore when nothing is stashed', async () => {
    const buffer = createFakeBuffer('');
    const { result, waitUntilReady } = await renderStash(buffer);

    // A submit with no stash must not leave a pending flag behind: the next
    // stash would otherwise be popped back the instant it is created.
    // 退避内容がない送信では保留フラグを残さないことを確認します。
    // 残っていると次に退避した内容が即座に復元されます。
    await act(async () => {
      result.current.markRestorePending();
    });
    await waitUntilReady();

    buffer.setText('a brand new draft');
    await act(async () => {
      result.current.toggleStash();
    });
    await waitUntilReady();

    expect(buffer.text).toBe('');
    expect(result.current.hasStash).toBe(true);
  });

  // 【補足】復元予約は 1 回で使い切りであること（次の退避内容が即座に戻されないこと）。
  it('clears the pending flag after a successful restore', async () => {
    const buffer = createFakeBuffer('first draft');
    const { result, waitUntilReady } = await renderStash(buffer);

    await act(async () => {
      result.current.toggleStash();
    });
    await act(async () => {
      buffer.setText('');
      result.current.markRestorePending();
    });
    await waitUntilReady();
    expect(buffer.text).toBe('first draft');

    // The restore consumed the flag, so this stash must stay stashed.
    // 復元によりフラグは消費済みなので、この内容は退避したままにします。
    await act(async () => {
      result.current.toggleStash();
    });
    await waitUntilReady();

    expect(buffer.text).toBe('');
    expect(result.current.hasStash).toBe(true);
  });

  // 【補足】一度でも退避機能を使えば、「Ctrl+S で退避できます」という案内ヒントは表示済み扱いになり、
  // 以後表示されないこと（persistentState の 'promptStashHintShown' が true）。
  it('marks the hint as seen once a draft has been stashed', async () => {
    const buffer = createFakeBuffer('a long enough draft');
    const { result } = await renderStash(buffer);

    await act(async () => {
      result.current.toggleStash();
    });

    expect(persistentStateMock.get('promptStashHintShown')).toBe(true);
  });
});
