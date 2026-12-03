/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  BtwSession,
  type BtwRunParams,
  type BtwRunResult,
} from '@qwen-code/qwen-code-core/agents/btw-session.js';
import type { BtwProps, HistoryItemBtw } from '../types.js';
import {
  browseBtwHistory,
  clearBtwHistory,
  copyBtwAnswer,
  dismissBtwView,
  handleBtwViewKey,
  showBtwRequest,
} from './btw-view.js';
import type { Key } from '../contexts/KeypressContext.js';
import { copyToClipboard } from './commandUtils.js';

// 【補足】このファイルの役割: ./btw-view.ts の単体テスト。
// btw-view.ts は /btw（メイン応答を止めずに投げる補助質問）の結果を TUI に表示するビュー層で、
// core の BtwSession（packages/core/src/agents/btw-session.ts）を購読し、変化のたびに
// ui.setBtwItem() で表示アイテム（BtwProps）を更新する。キー操作（←/→ で過去回答の閲覧、
// c でコピー、x で消去、Enter/Space で閉じる）は handleBtwViewKey() が InputPrompt.tsx から受け取る。
// テストでは本物の BtwSession を使い、LLM 呼び出し部分だけを「テストが手動で完了させる Promise」に
// 差し替えて、応答待ち→ストリーミング→完了の各段階で表示がどう変わるかを検証する。

// 【補足】クリップボード操作は OS に依存するためモック化し、常に成功（undefined で resolve）させる。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('./commandUtils.js', () => ({
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】i18n（翻訳）をモック化し、翻訳キーをそのまま返す（{{name}} 形式のプレースホルダーだけ置換）。
// これで期待値を英語の原文で書け、言語設定に左右されない。
vi.mock('../../i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string>) =>
    Object.entries(params ?? {}).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, value),
      key,
    ),
}));

// 【補足】BtwSession が使うのは getSessionId() だけなので、それだけを持つ最小の Config スタブ。
const config = { getSessionId: () => 'session' } as unknown as Config;

// 【補足】TUI 側（ui）の偽物を作る。setBtwItem() に渡された表示アイテムを items 配列に積み、
// current() で最新の表示内容（btw プロパティ）を取り出せるようにする。null が積まれたら「表示を閉じた」。
// btwAbortControllerRef は React の ref（{ current: ... } 形式の可変な入れ物）を模したもの。
function makeUi() {
  const items: Array<HistoryItemBtw | null> = [];
  return {
    items,
    current: (): BtwProps | undefined => items.at(-1)?.btw,
    ui: {
      setBtwItem: (item: HistoryItemBtw | null) => items.push(item),
      btwAbortControllerRef: { current: null as AbortController | null },
    },
  };
}

/** A session whose requests stay pending until the test settles them. （リクエストがテスト側で完了させるまで保留のままになるセッション。） */
// 【補足】BtwSession の第 2 引数は「実際に LLM に問い合わせる関数」。ここでは呼ばれるたびに
// params（onText / onRetry コールバックや中断シグナルを含む）と resolve を pending 配列に積むだけにし、
// テストが pending[i].resolve(...) を呼んだ時点で応答完了とする。中断シグナル（AbortSignal）が
// 発火したら AbortError で reject し、本物の LLM 呼び出しと同じキャンセル挙動を再現する。
function makeSession() {
  const pending: Array<{
    params: BtwRunParams;
    resolve: (result: BtwRunResult) => void;
  }> = [];
  const session = new BtwSession(
    config,
    (params) =>
      new Promise<BtwRunResult>((resolve, reject) => {
        pending.push({ params, resolve });
        params.signal.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      }),
  );
  return { session, pending };
}

// 【補足】キー入力オブジェクト（Key）を作るヘルパー。全項目に既定値を入れ、必要な項目だけ上書きする。
// Partial<Key> は Key の全プロパティを省略可能にした型、`...overrides` はスプレッド構文での上書き。
function key(overrides: Partial<Key>): Key {
  return {
    name: '',
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: '',
    ...overrides,
  };
}

describe('btw view', () => {
  // 【補足】リトライのカウントダウンやコピー通知の自動消去は setTimeout と Date に依存するので、
  // その 2 つだけを偽物にして時間を手動で進められるようにする（Promise などは本物のまま）。
  // btw-view.ts は表示中ビューをモジュール変数で 1 件保持するため、afterEach で dismissBtwView() を
  // 呼んでテスト間に状態が残らないようにしている。
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] }));
  afterEach(() => {
    dismissBtwView();
    vi.useRealTimers();
  });

  // 【補足】基本の流れ: 表示直後は isPending=true・回答空 → onText でストリーミング中の部分回答が
  // 反映（まだ pending）→ resolve で完了し isPending=false の最終形になる、を順に確認する。
  it('follows a request from pending to answered', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const { id, done } = session.ask('why?');

    showBtwRequest(view.ui, session, id);
    expect(view.current()).toMatchObject({ isPending: true, answer: '' });

    await pending[0].params.onText('because');
    expect(view.current()).toMatchObject({
      isPending: true,
      answer: 'because',
    });

    pending[0].resolve({ text: 'because' });
    await done;
    expect(view.current()).toEqual({
      question: 'why?',
      answer: 'because',
      isPending: false,
      historyCount: 0,
    });
  });

  // 【補足】レート制限などで LLM 呼び出しが再試行待ちになったとき、retryStatus に
  // 「エラー文の 1 行目 · 残り秒数 · 試行回数」が出て、1 秒進めるごとに残り秒数が減ることを確認する。
  it('counts down a pending retry', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const { id } = session.ask('why?');
    showBtwRequest(view.ui, session, id);

    await pending[0].params.onRetry({
      restart: true,
      retryInfo: {
        attempt: 2,
        maxRetries: 5,
        delayMs: 3_000,
        message: 'Rate limited\ndetails',
        skipDelay: () => {},
      },
    });
    expect(view.current()?.retryStatus).toBe(
      'Rate limited · retrying in 3s · attempt 2/5',
    );

    vi.advanceTimersByTime(1_000);
    expect(view.current()?.retryStatus).toBe(
      'Rate limited · retrying in 2s · attempt 2/5',
    );
  });

  // 【補足】ui に登録された AbortController を abort すると（Esc / Ctrl+C 相当）、実行中のリクエストが
  // キャンセル扱いになることを確認する。
  it('cancels a running request through the abort controller', () => {
    const { session } = makeSession();
    const view = makeUi();
    const { id } = session.ask('why?');
    showBtwRequest(view.ui, session, id);

    view.ui.btwAbortControllerRef.current!.abort();

    expect(session.getRequest(id)?.outcome).toEqual({ kind: 'cancelled' });
  });

  // 【補足】別のリクエストを表示すると前のビューは切り離される（detach）だけで、前のリクエストは
  // キャンセルされない。切り離し後の古いコントローラーを abort しても、dismissBtwView() で閉じても、
  // どちらのリクエストも outcome が null（未完了のまま継続中）であることを確認する。
  it('detaches without cancelling when another request is shown or dismissed', () => {
    const { session } = makeSession();
    const view = makeUi();
    const first = session.ask('first?');
    showBtwRequest(view.ui, session, first.id);
    const firstController = view.ui.btwAbortControllerRef.current!;

    const second = session.ask('second?');
    showBtwRequest(view.ui, session, second.id);
    firstController.abort();
    dismissBtwView();

    expect(session.getRequest(first.id)?.outcome).toBeNull();
    expect(session.getRequest(second.id)?.outcome).toBeNull();
    expect(view.items.at(-1)).toBeNull();
  });

  // 【補足】過去の回答の閲覧と消去。3 件回答済みで最新を表示し、
  //   1. browseBtwHistory('older') で 1 つ前へ（browsePosition は 1 始まりの位置）。端では止まる。
  //   2. 'newer' で最新に戻ると閲覧モードが解除され browsePosition が消える。
  //   3. clearBtwHistory() で表示中以外の履歴が消え、以後は閲覧も消去も false（何もしない）を返す。
  it('browses earlier answers and clears them', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    for (const question of ['one?', 'two?', 'three?']) {
      const request = session.ask(question);
      pending.at(-1)!.resolve({ text: `answer ${question}` });
      await request.done;
    }
    const current = session.getSnapshot().exchanges.at(-1)!;
    showBtwRequest(view.ui, session, current.id);
    expect(view.current()).toMatchObject({
      question: 'three?',
      historyCount: 2,
    });

    expect(browseBtwHistory('older')).toBe(true);
    expect(view.current()).toMatchObject({
      question: 'two?',
      browsePosition: 2,
    });
    browseBtwHistory('older');
    browseBtwHistory('older');
    expect(view.current()).toMatchObject({
      question: 'one?',
      browsePosition: 1,
    });
    browseBtwHistory('newer');
    browseBtwHistory('newer');
    expect(view.current()).toMatchObject({ question: 'three?' });
    expect(view.current()?.browsePosition).toBeUndefined();

    expect(clearBtwHistory()).toBe(true);
    expect(session.getSnapshot().exchanges.map((e) => e.question)).toEqual([
      'three?',
    ]);
    expect(view.current()).toMatchObject({
      question: 'three?',
      historyCount: 0,
    });
    expect(browseBtwHistory('older')).toBe(false);
    expect(clearBtwHistory()).toBe(false);
  });

  // 【補足】コピー機能: 回答待ちの間はコピー不可（false）。完了後はコピー関数に回答文が渡され、
  // 「Copied to clipboard」通知が 2 秒後に消える。コピー関数が失敗（reject）したらエラー通知になる。
  // コピーは非同期なので vi.waitFor()（条件が満たされるまで再試行して待つ）で通知を待っている。
  it('copies the shown answer and reports the result', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const { id, done } = session.ask('why?');
    showBtwRequest(view.ui, session, id);
    const copy = vi.fn().mockResolvedValue(undefined);

    expect(copyBtwAnswer(copy)).toBe(false);
    pending[0].resolve({ text: 'because' });
    await done;

    expect(copyBtwAnswer(copy)).toBe(true);
    await vi.waitFor(() =>
      expect(view.current()?.notice).toEqual({
        text: 'Copied to clipboard',
      }),
    );
    expect(copy).toHaveBeenCalledWith('because');
    vi.advanceTimersByTime(2_000);
    expect(view.current()?.notice).toBeUndefined();

    copyBtwAnswer(vi.fn().mockRejectedValue(new Error('no clipboard')));
    await vi.waitFor(() =>
      expect(view.current()?.notice).toEqual({
        text: 'Copy failed',
        isError: true,
      }),
    );
  });

  // 【補足】セッション自体が破棄（dispose）されリクエストが消えたら、表示を閉じ（null）、
  // ui に登録した AbortController も外す（古いコントローラーが残ると誤って中断できてしまう）。
  it('closes when the session drops the request', () => {
    const { session } = makeSession();
    const view = makeUi();
    const { id } = session.ask('why?');
    showBtwRequest(view.ui, session, id);

    session.dispose();

    expect(view.items.at(-1)).toBeNull();
    expect(view.ui.btwAbortControllerRef.current).toBeNull();
  });

  // 【補足】handleBtwViewKey() が true（キーを消費）を返すのは、そのキーが今の表示に意味を持つときだけ。
  // false なら InputPrompt が通常の文字入力として扱うので、誤って消費すると入力が消えてしまう。
  // 回答待ちでは何も消費せず、完了後も Ctrl/Meta 付きやペースト由来の c は消費しない。Enter で閉じる。
  it('consumes only the keys that apply to the shown item', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const { id, done } = session.ask('why?');
    showBtwRequest(view.ui, session, id);

    // Pending, no history: nothing to browse, copy or dismiss.
    // （訳）回答待ちで履歴もない状態: 閲覧・コピー・閉じる、のどれも対象がない。
    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(false);
    expect(handleBtwViewKey(key({ name: 'c', sequence: 'c' }))).toBe(false);
    expect(handleBtwViewKey(key({ name: 'space', sequence: ' ' }))).toBe(false);

    pending[0].resolve({ text: 'because' });
    await done;
    expect(
      handleBtwViewKey(key({ name: 'c', sequence: 'c', ctrl: true })),
    ).toBe(false);
    expect(
      handleBtwViewKey(key({ name: 'c', sequence: 'c', paste: true })),
    ).toBe(false);
    expect(
      handleBtwViewKey(key({ name: 'c', sequence: 'c', meta: true })),
    ).toBe(false);
    expect(handleBtwViewKey(key({ name: 'x', sequence: 'x' }))).toBe(false);
    expect(handleBtwViewKey(key({ name: 'return', sequence: '\r' }))).toBe(
      true,
    );
    expect(view.items.at(-1)).toBeNull();
    expect(handleBtwViewKey(key({ name: 'c', sequence: 'c' }))).toBe(false);
  });

  // 【補足】履歴がないときに → を押しても閲覧モードに入らない（false）。そのため直後の c / x も
  // ショートカットとして発動せず、コピーも消去も起きないことを確認する。
  it('does not arm the shortcuts when an arrow has nothing to browse', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const { id, done } = session.ask('why?');
    showBtwRequest(view.ui, session, id);
    pending[0].resolve({ text: 'because' });
    await done;
    vi.mocked(copyToClipboard).mockClear();

    expect(handleBtwViewKey(key({ name: 'right' }))).toBe(false);
    expect(handleBtwViewKey(key({ name: 'c', sequence: 'c' }))).toBe(false);
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(handleBtwViewKey(key({ name: 'x', sequence: 'x' }))).toBe(false);
    expect(view.current()).toMatchObject({ historyCount: 0 });
  });

  // 【補足】閲覧モード中に Meta（Alt）付きのキーが来たら、c / x / ← であってもショートカットとしては
  // 扱わず閲覧モードを抜ける（false を返して通常処理へ回す）ことを確認する。
  // `{ ...key(...), meta: true }` はスプレッドでコピーしてから meta だけ上書きする書き方。
  it('leaves browse mode for the next other key, including meta combos', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    for (const question of ['one?', 'two?']) {
      const request = session.ask(question);
      pending.at(-1)!.resolve({ text: `answer ${question}` });
      await request.done;
    }
    showBtwRequest(view.ui, session, session.getSnapshot().exchanges[1].id);
    vi.mocked(copyToClipboard).mockClear();

    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(view.current()?.browsing).toBe(true);
    expect(
      handleBtwViewKey(key({ name: 'c', sequence: 'c', meta: true })),
    ).toBe(false);
    expect(view.current()?.browsing).toBeUndefined();
    expect(copyToClipboard).not.toHaveBeenCalled();

    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(
      handleBtwViewKey(key({ name: 'x', sequence: 'x', meta: true })),
    ).toBe(false);
    expect(session.getSnapshot().exchanges).toHaveLength(2);

    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(handleBtwViewKey({ ...key({ name: 'left' }), meta: true })).toBe(
      false,
    );
    expect(view.current()?.browsing).toBeUndefined();
  });

  // 【補足】ビュー本来のリクエスト（second）が回答待ちの間に過去回答（first）を閲覧している場合、
  // 表示中の項目は完了済みでも ownRequestPending=true となり Enter で閉じられない。
  // 閉じると待機中の回答が見えなくなるため。second が完了すると Enter で閉じられるようになる。
  it("dismisses only once the view's own request has settled", async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const first = session.ask('first?');
    pending[0].resolve({ text: 'first answer' });
    await first.done;
    const second = session.ask('second?');
    showBtwRequest(view.ui, session, second.id);

    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(view.current()).toMatchObject({
      question: 'first?',
      isPending: false,
      ownRequestPending: true,
    });
    expect(handleBtwViewKey(key({ name: 'return', sequence: '\r' }))).toBe(
      false,
    );
    expect(view.items.at(-1)).not.toBeNull();

    pending[1].resolve({ text: 'second answer' });
    await second.done;
    expect(view.current()?.ownRequestPending).toBeUndefined();
    expect(handleBtwViewKey(key({ name: 'return', sequence: '\r' }))).toBe(
      true,
    );
    expect(view.items.at(-1)).toBeNull();
  });

  // 【補足】履歴には保持件数の上限（このテストでは 20 件で満杯）があり、新しい回答が増えると古いものが
  // 押し出される。閲覧中の q17 は消えずに表示が固定され、位置番号だけが 18→17 に繰り上がることを確認する。
  it('keeps the browsed answer anchored when the history window trims', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    for (let index = 0; index < 20; index += 1) {
      const request = session.ask(`q${index}?`);
      pending.at(-1)!.resolve({ text: `answer ${index}` });
      await request.done;
    }
    const current = session.getSnapshot().exchanges.at(-1)!;
    showBtwRequest(view.ui, session, current.id);
    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(view.current()).toMatchObject({
      question: 'q17?',
      browsePosition: 18,
    });

    const next = session.ask('q20?');
    pending.at(-1)!.resolve({ text: 'answer 20' });
    await next.done;

    expect(view.current()).toMatchObject({
      question: 'q17?',
      browsePosition: 17,
    });
  });

  // 【補足】閲覧モード中のキー割り当て: ←/→ で前後の回答へ移動、c で表示中の回答をコピー、
  // x で表示中以外の履歴を消去する、の対応を確認する。
  it('routes the arrow, c and x keys to browse, copy and clear', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    for (const question of ['one?', 'two?']) {
      const request = session.ask(question);
      pending.at(-1)!.resolve({ text: `answer ${question}` });
      await request.done;
    }
    showBtwRequest(view.ui, session, session.getSnapshot().exchanges[1].id);

    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(view.current()).toMatchObject({ question: 'one?' });
    expect(handleBtwViewKey(key({ name: 'right' }))).toBe(true);
    expect(view.current()).toMatchObject({ question: 'two?' });

    expect(handleBtwViewKey(key({ name: 'c', sequence: 'c' }))).toBe(true);
    expect(copyToClipboard).toHaveBeenCalledWith('answer two?');

    expect(handleBtwViewKey(key({ name: 'x', sequence: 'x' }))).toBe(true);
    expect(session.getSnapshot().exchanges.map((e) => e.question)).toEqual([
      'two?',
    ]);
  });

  // 【補足】閲覧モードに入る前の素の c / x は入力欄（composer）の文字入力として残す。
  // そうしないと「copy ...」のように c で始まるプロンプトが打てなくなる。
  // 閲覧モード中に c 以外の文字（a）を打つとモードが終わり、その後の c も再び通常入力になる。
  it('leaves a plain c or x to the composer until browse mode starts', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    for (const question of ['one?', 'two?']) {
      const request = session.ask(question);
      pending.at(-1)!.resolve({ text: `answer ${question}` });
      await request.done;
    }
    showBtwRequest(view.ui, session, session.getSnapshot().exchanges[1].id);
    vi.mocked(copyToClipboard).mockClear();

    expect(handleBtwViewKey(key({ name: 'c', sequence: 'c' }))).toBe(false);
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(handleBtwViewKey(key({ name: 'x', sequence: 'x' }))).toBe(false);
    expect(session.getSnapshot().exchanges).toHaveLength(2);

    // Browse mode starts with an arrow and ends on the next typed character.
    // （訳）閲覧モードは矢印キーで始まり、次に入力された（ショートカット以外の）文字で終わる。
    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(handleBtwViewKey(key({ name: 'c', sequence: 'c' }))).toBe(true);
    expect(copyToClipboard).toHaveBeenCalledWith('answer one?');

    expect(handleBtwViewKey(key({ name: 'left' }))).toBe(true);
    expect(handleBtwViewKey(key({ name: 'a', sequence: 'a' }))).toBe(false);
    vi.mocked(copyToClipboard).mockClear();
    expect(handleBtwViewKey(key({ name: 'c', sequence: 'c' }))).toBe(false);
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】モデルの応答テキストが null（何も返らなかった）の場合は代替文言「No response received.」を表示。
  it('shows the no-response fallback for an empty outcome', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const { id, done } = session.ask('why?');
    showBtwRequest(view.ui, session, id);

    pending[0].resolve({ text: null });
    await done;

    expect(view.current()).toMatchObject({
      answer: 'No response received.',
      isPending: false,
    });
  });

  // 【補足】/btw はツールを使わない回答専用の問い合わせ。モデルがツール（ここでは shell）を呼ぼうと
  // しただけで回答しなかった場合、formatBtwToolCallNotice() の案内文（言い換えかメイン会話での質問を促す）を表示する。
  it('shows a localized notice when the model only tried to call a tool', async () => {
    const { session, pending } = makeSession();
    const view = makeUi();
    const { id, done } = session.ask('why?');
    showBtwRequest(view.ui, session, id);

    pending[0].resolve({ text: null, toolCallName: 'shell' });
    await done;

    expect(view.current()).toMatchObject({
      answer:
        '(The model tried to call shell instead of answering directly. Try rephrasing or ask in the main conversation.)',
      isPending: false,
    });
  });
});
