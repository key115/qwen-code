/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
//
// Reproduction for https://github.com/QwenLM/qwen-code/issues/12826
// "Calls to EditorView.update are not allowed while an update is in progress"
// when submitting a prompt that contains an inline @file chip.
//
// Mechanism (verified against react-dom 19.2.4 source):
//  - commitAccepted() dispatches a doc-clearing transaction, which destroys
//    the inline tag chip widget mid-update.
//  - ComposerTagWidget.destroy() used to call Root.unmount() synchronously.
//  - Root.unmount() ends in flushSyncWorkAcrossRoots_impl(): it flushes
//    *all* pending sync-lane React work across *all* roots synchronously,
//    while CodeMirror's update cycle is still in progress. Any commit-phase
//    work in that flush which touches the editor re-enters it and throws.
//  - The reporter's stack (React frames rS/hwe/db directly beneath
//    EditorView.dispatch) has exactly that shape.
//
// What was checked against the real host, and what was not:
//  - packages/vscode-ide-companion IS in this tree at the reporter's version
//    (0.24.6), and its esbuild config emits the reported dist/webview.js.
//    It passes no renderComposerTag / renderComposerTagTooltip /
//    composerTagIcons / onComposerTagClick (zero occurrences package-wide),
//    and its own addTags call passes no placement, so it never reaches the
//    inline branch. A real inline @file chip therefore comes from web-shell
//    itself (ChatEditor's handleAddMenuInsertReference and file-reference
//    paths, both placement:'inline') and gets its React root from the
//    built-in preview-icon branch in toDOM(), never from a host
//    renderContent. The 'does not re-enter the editor for a chip built by the
//    built-in file-icon branch' test below covers that branch; the two 'defers
//    a failed inline tag ...' tests cover the host-renderer catch paths, which
//    that host never reaches.
//  - NOT resolved: the specific commit-phase frame that dispatched into the
//    editor in the reporter's minified stack (webview.js:680:8046). The
//    panel has no useLayoutEffect and web-shell exposes no onSubmit prop
//    (only prepareSubmit), so the harness models that *class* of frame —
//    React commit-phase work dispatching into the editor mid-update — rather
//    than replicating an identified call site.
//
// The harness:
//  - onSubmit synchronously queues React state, as web-shell's own transcript
//    update does on submit, so a re-render is pending when the composer
//    commits. This is the load-bearing part of the reproduction.
//  - A layout effect stands in for the unresolved frame above, recording the
//    editor's update phase when it runs and optionally dispatching into it.
//
// 日本語
// https://github.com/QwenLM/qwen-code/issues/12826
// 「Calls to EditorView.update are not allowed while an update is in progress」
// （更新処理の実行中に EditorView.update を呼ぶことはできない）というエラーが、
// インラインの @file チップを含むプロンプトを送信したときに出る問題の再現テスト。
//
// 仕組み（react-dom 19.2.4 のソースで確認済み）:
//  - commitAccepted() が本文を空にするトランザクションを dispatch し、その更新の途中で
//    インラインタグのチップウィジェット（widget）が破棄される。
//  - 以前の ComposerTagWidget.destroy() は Root.unmount() を同期的に呼んでいた。
//  - Root.unmount() は最終的に flushSyncWorkAcrossRoots_impl() に到達し、*すべての*
//    ルートにまたがる保留中の同期レーン（sync-lane）の React 処理を、CodeMirror の
//    更新サイクルがまだ進行中のうちに同期的に実行（flush）してしまう。その flush 中の
//    コミットフェーズ（commit-phase）処理がエディタに触れると、エディタへ再入（re-enter）
//    して例外が投げられる。
//  - 報告者のスタックトレース（EditorView.dispatch の直下に React のフレーム rS/hwe/db が
//    並ぶ）は、まさにこの形をしている。
//
// 実際のホストに対して確認したこと・していないこと:
//  - packages/vscode-ide-companion は報告者のバージョン（0.24.6）でこのリポジトリに含まれ、
//    その esbuild 設定が報告にある dist/webview.js を出力する。このパッケージは
//    renderComposerTag / renderComposerTagTooltip / composerTagIcons /
//    onComposerTagClick を一切渡しておらず（パッケージ全体で出現 0 件）、自前の addTags
//    呼び出しも placement を渡さないので、インラインの分岐には到達しない。
//    したがって実際のインライン @file チップは web-shell 自身から作られ
//    （ChatEditor の handleAddMenuInsertReference とファイル参照の経路。どちらも
//    placement:'inline'）、その React ルートはホストの renderContent からではなく、
//    toDOM() 内の組み込みプレビューアイコン分岐から作られる。下の 'does not re-enter
//    the editor for a chip built by the built-in file-icon branch' テストがその分岐を
//    カバーし、2 つの 'defers a failed inline tag ...' テストは、そのホストが到達しない
//    ホスト描画側の catch 経路をカバーする。
//  - 未解明: 報告者の圧縮（minify）済みスタックで、エディタへ dispatch していた
//    具体的なコミットフェーズのフレーム（webview.js:680:8046）。パネルには
//    useLayoutEffect が無く、web-shell は onSubmit prop を公開していない（prepareSubmit
//    のみ）。そのためこのハーネスは、特定の呼び出し箇所を再現するのではなく、その*種類*の
//    フレーム — 更新途中にエディタへ dispatch する React のコミットフェーズ処理 — を
//    模している。
//
// ハーネス（テスト用の土台）:
//  - onSubmit は、web-shell 自身が送信時にトランスクリプトを更新するのと同様に、
//    React の state 更新を同期的にキューへ積む。これにより、入力欄がコミットする時点で
//    再描画が保留中になる。ここがこの再現の要（かなめ）である。
//  - 上で「未解明」としたフレームの代役として layout effect を置き、実行時のエディタの
//    更新フェーズを記録し、必要に応じてエディタへ dispatch する。
//
// 【補足】用語: CodeMirror はブラウザ用のテキストエディタライブラリで、Web Shell の
// 入力欄の本体。チップは CodeMirror の「ウィジェット（WidgetType）」として描画され、
// その中身は別の React ルート（createRoot）で描画されている。React ルートの unmount が
// CodeMirror の更新処理の最中に走ると、上記のように他の React 処理まで巻き込んで
// エディタに再入してしまう。修正後は unmount を更新サイクルの外（マイクロタスク）へ
// 遅延させている。各テストは「React の処理が走った時点で CodeMirror が待機状態
// （updateState === 0）だったか」を記録して検証する。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Transaction } from '@codemirror/state';
import { I18nProvider } from '../i18n';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';

// 【補足】act() 使用時の警告を抑える React のテスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

// CodeMirror keeps its update phase in a private field; read it only to
// observe whether host React work ran while an update was in progress.
// CodeMirror は更新フェーズを非公開フィールドに保持している。ここでは、ホスト側の
// React 処理が更新の最中に走ったかどうかを観測する目的に限って読む。
// 【補足】updateState が 0（CM_IDLE）なら待機中、0 以外なら更新処理の最中。
const CM_IDLE = 0;
type ViewWithUpdateState = { updateState: number };

// 【補足】observedUpdateStates: ホストの layout effect が走った時点の updateState の記録。
// hostDispatchErrors: ホストがエディタへ dispatch したときに出た例外の記録。
// hostSyncsIntoEditor: true ならホストの layout effect がエディタへ dispatch する。
const observedUpdateStates: number[] = [];
const hostDispatchErrors: unknown[] = [];
let hostSyncsIntoEditor = false;
// The Companion panel passes no tag render props at all, so its @file chip
// React root comes from the built-in preview-icon branch in toDOM() rather
// than from a host renderContent. Flip this to build chips that way.
// Companion パネルはタグ描画用の prop を一切渡さないので、その @file チップの
// React ルートはホストの renderContent ではなく toDOM() の組み込みプレビューアイコン
// 分岐から作られる。この値を false にすると、その方法でチップを作る。
let hostPassesTagRenderProps = true;
// Counts cleanups inside the chip subtree so a test can observe that the
// deferred Root.unmount() in destroy() actually ran. The widget nulls its
// root fields synchronously and they are private, so the deferral is only
// observable from inside the rendered subtree.
// チップ内部の部品のクリーンアップ回数を数え、destroy() 内で遅延させた
// Root.unmount() が本当に実行されたかをテストから観測できるようにする。ウィジェットは
// ルートを保持するフィールドを同期的に null にし、しかもそれらは非公開なので、
// 遅延 unmount は描画された部品の内側からしか観測できない。
let chipUnmounts = 0;

// 【補足】チップの中身として描画される観測用コンポーネント。effect のクリーンアップ
// （return した関数）はアンマウント時に呼ばれるので、そこで chipUnmounts を増やす。
function ChipProbe() {
  useEffect(
    () => () => {
      chipUnmounts += 1;
    },
    [],
  );
  return <span data-testid="chip-content">chip</span>;
}

// Same trick for the tooltip root, which is the one the tooltip-catch
// deferral releases. Opt-in per test: the renderer has to keep returning a
// string for the others, because tooltipText is derived only from a
// string/number tooltip and the sibling suite pins the chip.title fallback
// that depends on it.
// ツールチップのルートにも同じ仕組みを使う（ツールチップ描画失敗時の catch で遅延
// 解放されるのはこちらのルート）。テストごとに明示的に有効化する: 他のテストでは
// 描画関数が文字列を返し続ける必要がある。tooltipText は文字列/数値のツールチップから
// しか導出されず、兄弟のテストスイートがそれに依存する chip.title のフォールバックを
// 固定しているため。
let tooltipRendersProbe = false;
let tooltipUnmounts = 0;

function TooltipProbe() {
  useEffect(
    () => () => {
      tooltipUnmounts += 1;
    },
    [],
  );
  return null;
}

// 【補足】VS Code 拡張の Companion パネルに似せたホスト。送信されたメッセージを
// state に追加し、その state 変化に反応する layout effect で CodeMirror の状態を記録する
// （必要ならエディタへ dispatch する）。useLayoutEffect は DOM 更新直後・描画前に
// 同期実行される effect なので、コミットフェーズの処理を模すのに使っている。
function CompanionLikeHarness() {
  const [messages, setMessages] = useState<string[]>([]);
  const composer = useComposerCore({
    onSubmit: (text: string) => {
      // The host appends the user message: synchronous setState from inside
      // the composer's submit pipeline, exactly like the Companion panel.
      // ホストがユーザーメッセージを追加する。入力欄の送信処理の内部から同期的に
      // setState する点は、Companion パネルとまったく同じ。
      setMessages((current) => [...current, text]);
      return true;
    },
    commands: [],
    editorTheme: {},
    ...(hostPassesTagRenderProps
      ? {
          renderComposerTag: () => <ChipProbe />,
          renderComposerTagTooltip: () =>
            tooltipRendersProbe ? <TooltipProbe /> : 'a file reference',
        }
      : {}),
  });
  latest = composer;

  useLayoutEffect(() => {
    if (messages.length === 0) return;
    const view = composer.viewRef.current;
    if (!view) return;
    observedUpdateStates.push(
      (view as unknown as ViewWithUpdateState).updateState,
    );
    if (hostSyncsIntoEditor) {
      // Hosts sync prop/state changes into the editor. Any dispatch landing
      // here while CodeMirror is mid-update throws the reported error.
      // ホストは prop/state の変化をエディタへ同期する。CodeMirror の更新途中に
      // ここで dispatch すると、報告されたエラーが投げられる。
      // 【補足】addToHistory.of(false) は「undo 履歴に残さない」空の更新。中身に意味はなく、
      // dispatch できるかどうかだけを試している。
      try {
        view.dispatch({ annotations: Transaction.addToHistory.of(false) });
      } catch (error) {
        hostDispatchErrors.push(error);
      }
    }
  }, [messages, composer]);

  return (
    <div>
      <div ref={composer.containerRef} />
      <output data-testid="messages">{messages.join('|')}</output>
    </div>
  );
}

async function mount() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <CompanionLikeHarness />
      </I18nProvider>,
    );
  });
}

// 【補足】ファイル参照チップをインライン配置で追加する。
function addFileChip(value: string) {
  act(() => {
    latest!.handle.addTags([{ id: `file:${value}`, kind: 'file', value }], {
      placement: 'inline',
    });
  });
}

function pressEnter() {
  const view = latest!.viewRef.current!;
  // act() keeps this file free of "not wrapped in act" noise, which is
  // otherwise textually indistinguishable from a real violation. It does not
  // vacuate the reproduction: the pre-fix mutation still reddens tests 1-2.
  // act() で包むのは、「act で包まれていない」という警告がこのファイルに出ないように
  // するため（その警告は、本物の違反と文面上区別できない）。これで再現性が損なわれる
  // ことはない: 修正前のコードに戻すと、テスト 1〜2 は依然として失敗する。
  // 【補足】Enter キーの keydown を発火させ、実際のユーザー操作と同じ経路で送信させる。
  act(() => {
    view.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

// Root.unmount() flushes sync work across ALL roots, so an unmount that runs
// while CodeMirror is mid-update is exactly the #12826 hazard. Record the
// editor's update phase at every unmount so a test can assert the call left
// the cycle, instead of asserting its ordering against some nearby statement.
//
// 日本語
// Root.unmount() は全ルートの同期処理を flush するので、CodeMirror の更新途中に走る
// unmount はまさに #12826 の危険そのもの。unmount のたびにエディタの更新フェーズを記録し、
// 近くの文との実行順を検証する代わりに、「呼び出しが更新サイクルの外で行われた」ことを
// テストで検証できるようにする。
// 【補足】React ルートのプロトタイプ（クラスの共有メソッド）の unmount を vi.spyOn で
// 差し替え、記録してから本物を呼ぶ。全ルートが同じプロトタイプを共有するため、
// チップ用のルートの unmount も捕捉できる。
function spyRootUnmountStates() {
  const proto = Object.getPrototypeOf(root!) as Root;
  const realUnmount = proto.unmount;
  const states: number[] = [];
  const spy = vi.spyOn(proto, 'unmount').mockImplementation(function (
    this: Root,
  ) {
    const view = latest?.viewRef.current;
    if (view) {
      states.push((view as unknown as ViewWithUpdateState).updateState);
    }
    return realUnmount.call(this);
  });
  return { states, restore: () => spy.mockRestore() };
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = null;
  container?.remove();
  container = null;
  latest = null;
  observedUpdateStates.length = 0;
  hostDispatchErrors.length = 0;
  hostSyncsIntoEditor = false;
  hostPassesTagRenderProps = true;
  chipUnmounts = 0;
  tooltipRendersProbe = false;
  tooltipUnmounts = 0;
  document.body.innerHTML = '';
});

describe('useComposerCore issue #12826 re-entrant update', () => {
  // 【補足】送信時にホストの再描画が走るが、それは CodeMirror の更新サイクル外で
  // 行われることを確認する（ホストはエディタへ dispatch しない設定）。
  it('does not flush host React work into the CodeMirror update cycle on submit', async () => {
    await mount();
    const view = latest!.viewRef.current!;
    addFileChip('notes.txt');
    expect(view.state.doc.toString()).toContain('notes.txt');
    expect(
      view.contentDOM.querySelector('[data-testid="chip-content"]'),
    ).not.toBeNull();

    observedUpdateStates.length = 0;
    pressEnter();
    await act(async () => {
      await Promise.resolve();
    });

    // The host re-rendered (message appended) ...
    // ホストは再描画された（メッセージが追加された）……
    expect(observedUpdateStates.length).toBeGreaterThan(0);
    // ... but never from inside CodeMirror's update cycle.
    // ……が、CodeMirror の更新サイクルの内側からではない。
    expect(observedUpdateStates).toEqual(
      observedUpdateStates.map(() => CM_IDLE),
    );
    // The composer was cleared and the chip removed.
    // 入力欄は空になり、チップも取り除かれた。
    expect(view.state.doc.toString()).toBe('');
  });

  // 【補足】ホストがエディタへ dispatch する設定（hostSyncsIntoEditor = true）でも、
  // 例外が出ず、すべて待機状態で実行されることを確認する。報告された不具合の直接の再現。
  it('submitting an inline @file chip does not re-enter EditorView.update', async () => {
    hostSyncsIntoEditor = true;
    await mount();
    const view = latest!.viewRef.current!;
    addFileChip('notes.txt');
    expect(view.state.doc.toString()).toContain('notes.txt');

    // No try/catch here: pressEnter() cannot throw into its caller, because
    // the harness's own try/catch swallows the modelled host dispatch at its
    // origin. Assert on what the harness recorded instead.
    // ここに try/catch は置かない: ハーネス自身の try/catch が、模擬したホストの
    // dispatch をその発生元で握りつぶすので、pressEnter() が呼び出し側へ例外を投げることは
    // ない。代わりにハーネスが記録した内容を検証する。
    pressEnter();
    await act(async () => {
      await Promise.resolve();
    });

    // The host layout effect really ran (it bails while messages is empty) ...
    // ホストの layout effect は確かに実行された（messages が空の間は早期 return する）……
    expect(observedUpdateStates.length).toBeGreaterThan(0);
    // ... and never from inside CodeMirror's update cycle. This is what fails
    // if host React work is flushed mid-update, even when nothing throws.
    // ……そして CodeMirror の更新サイクルの内側からは一度も実行されていない。例外が
    // 何も投げられなくても、ホストの React 処理が更新途中に flush されればここで失敗する。
    expect(observedUpdateStates).toEqual(
      observedUpdateStates.map(() => CM_IDLE),
    );
    expect(hostDispatchErrors).toEqual([]);
    expect(view.state.doc.toString()).toBe('');
    expect(
      view.contentDOM.querySelector('[data-testid="chip-content"]'),
    ).toBeNull();
  });

  // 【補足】回帰防止: submitText() による通常の送信でエラーが出ず、入力欄が空になり、
  // 遅延させたチップの unmount が最終的に確かに実行される（React ルートが漏れない）こと。
  it('keeps the normal chip submit flow working (regression guard)', async () => {
    await mount();
    const view = latest!.viewRef.current!;

    addFileChip('b.ts');
    expect(view.state.doc.toString()).toContain('b.ts');

    // Captured before the submit: the act() around submitText() already
    // drains the queued microtask, so the deferral cannot be observed after.
    // 送信前に取得しておく: submitText() を包む act() がキュー済みのマイクロタスクまで
    // 処理してしまうので、送信後では遅延の様子を観測できない。
    const unmountsBefore = chipUnmounts;
    const errors: unknown[] = [];
    try {
      await act(async () => {
        latest!.submitText();
      });
    } catch (error) {
      errors.push(error);
    }
    expect(errors).toEqual([]);
    expect(view.state.doc.toString()).toBe('');
    await act(async () => {
      await Promise.resolve();
    });
    // The chip tile leaves the editor DOM synchronously, so querying for the
    // chip content cannot distinguish "unmounted" from "still mounted in a
    // detached tile" — and emptying the deferred unmount keeps this file
    // green while every submitted chip retains its React root for the life
    // of the webview. Observe the unmount from inside the chip subtree.
    //
    // 日本語
    // チップのタイル（DOM 要素）はエディタの DOM から同期的に外れるので、チップの中身を
    // DOM 検索しても「アンマウント済み」と「切り離されたタイル内でまだマウント中」を
    // 区別できない。そして遅延 unmount の中身を空にしてもこのファイルは成功したままに
    // なり、送信したすべてのチップが webview の生存中ずっと React ルートを保持し続ける
    // （メモリリーク）。そこで、チップ内部の部品からアンマウントを観測する。
    expect(chipUnmounts).toBeGreaterThan(unmountsBefore);
    expect(
      view.contentDOM.querySelector('[data-testid="chip-content"]'),
    ).toBeNull();
  });

  it('does not re-enter the editor for a chip built by the built-in file-icon branch', async () => {
    // The Companion panel passes no tag render props, so a real inline @file
    // chip gets its React root from toDOM()'s preview-icon branch rather than
    // from a host renderContent. That is the branch the reporter hit, and the
    // three tests above never build it.
    //
    // 日本語
    // Companion パネルはタグ描画用の prop を渡さないので、実際のインライン @file チップの
    // React ルートは、ホストの renderContent ではなく toDOM() のプレビューアイコン分岐から
    // 作られる。報告者が遭遇したのはこの分岐であり、上の 3 つのテストはこれを作らない。
    hostPassesTagRenderProps = false;
    hostSyncsIntoEditor = true;
    await mount();
    const view = latest!.viewRef.current!;
    addFileChip('notes.txt');
    expect(view.state.doc.toString()).toContain('notes.txt');
    // Self-guard: the built-in branch really did create a React root and
    // render into the chip's aria-hidden icon span. Without this the test
    // would pass vacuously if that branch stopped creating a root at all.
    // 自己チェック: 組み込み分岐が本当に React ルートを作り、チップの aria-hidden な
    // アイコン用 span の中に描画したこと。これが無いと、その分岐がルートを作らなく
    // なった場合でも、このテストは中身のないまま（vacuously）成功してしまう。
    expect(
      view.contentDOM.querySelector('span[aria-hidden="true"] svg'),
    ).not.toBeNull();

    pressEnter();
    await act(async () => {
      await Promise.resolve();
    });

    expect(observedUpdateStates.length).toBeGreaterThan(0);
    expect(observedUpdateStates).toEqual(
      observedUpdateStates.map(() => CM_IDLE),
    );
    expect(hostDispatchErrors).toEqual([]);
    expect(view.state.doc.toString()).toBe('');
  });

  // 【補足】チップの中身（renderContent の結果）を DOM に追加する処理が失敗した場合の
  // catch 経路でも、作りかけの React ルートの unmount が更新サイクル外へ遅延されること。
  // appendChild を差し替えて、特定の span の追加時だけ例外を投げさせて失敗を再現する。
  it('defers a failed inline tag content root out of the update cycle', async () => {
    await mount();
    const view = latest!.viewRef.current!;
    const { states, restore } = spyRootUnmountStates();
    const contentAppendError = new Error('content append failed');
    const appendChild = HTMLElement.prototype.appendChild;
    // Narrow probe: toDOM()'s custom-content span is the only element carrying
    // display:inline-flex together with a min-width (the built-in file-icon
    // span has no min-width, the tooltip span is display:none). React DOM
    // itself calls appendChild during commit, so a blanket throw would break
    // the harness's own render.
    //
    // 日本語
    // 対象を狭く絞った探り: toDOM() のカスタムコンテンツ用 span は、display:inline-flex と
    // min-width を併せ持つ唯一の要素である（組み込みのファイルアイコン用 span には
    // min-width が無く、ツールチップ用 span は display:none）。React DOM 自身もコミット時に
    // appendChild を呼ぶので、無差別に例外を投げるとハーネス自体の描画が壊れてしまう。
    const appendChildSpy = vi
      .spyOn(HTMLElement.prototype, 'appendChild')
      .mockImplementation(function (child) {
        if (
          child instanceof HTMLElement &&
          child.style.display === 'inline-flex' &&
          child.style.minWidth !== ''
        ) {
          throw contentAppendError;
        }
        return appendChild.call(this, child);
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Captured before the chip is added: chipUnmounts is a module-level counter
    // reset per test, so the release can only be read as a before/after delta.
    // チップ追加前に取得しておく: chipUnmounts はテストごとにリセットされるモジュール
    // レベルのカウンターなので、解放は前後の差分としてしか読み取れない。
    const unmountsBefore = chipUnmounts;

    try {
      addFileChip('notes.txt');
      await act(async () => {
        await Promise.resolve();
      });

      // Self-guard: the throw landed in toDOM()'s renderContent catch rather
      // than in the earlier root-less one, because only the former runs after
      // renderContent() has returned a node. Both emit the same message, so
      // the error identity is what pins the site.
      //
      // 日本語
      // 自己チェック: 例外は、それより前のルートを持たない catch ではなく、toDOM() の
      // renderContent 用 catch に着地した。後者だけが renderContent() がノードを返した
      // 後に実行されるからだ。どちらも同じメッセージを出すので、発生箇所を特定する
      // 決め手はエラーオブジェクトの同一性である。
      expect(warn).toHaveBeenCalledWith(
        '[WebShell] inline tag renderContent failed',
        contentAppendError,
      );
      // The failed content root was released (deferred, not skipped). Only that
      // root renders <ChipProbe/>, so its cleanup counter is root-scoped, while
      // the shared unmount spy sees every root alive in the window ...
      // 失敗したコンテンツのルートは解放された（スキップではなく遅延された）。
      // <ChipProbe/> を描画するのはそのルートだけなので、このクリーンアップ回数は
      // そのルート固有のもの。一方、共有の unmount スパイはその間に生きている全ルートを見る……
      expect(chipUnmounts).toBeGreaterThan(unmountsBefore);
      expect(states.length).toBeGreaterThan(0);
      // ... and each observed unmount ran only once CodeMirror had left its
      // update cycle.
      // ……そして観測された各 unmount は、CodeMirror が更新サイクルを抜けた後でのみ実行された。
      expect(states).toEqual(states.map(() => CM_IDLE));
      // That catch re-assigns this.contentRoot for the built-in file icon, so
      // the deferred unmount has to release the root it captured, not the
      // fresh one — otherwise the icon's subtree is torn down with it.
      // その catch は組み込みファイルアイコン用に this.contentRoot を再代入する。
      // そのため遅延 unmount は、新しいルートではなく自分が捕捉した（失敗した）ルートを
      // 解放しなければならない。そうしないとアイコンの部品まで一緒に破棄されてしまう。
      expect(
        view.contentDOM.querySelector('span[aria-hidden="true"] svg'),
      ).not.toBeNull();
    } finally {
      warn.mockRestore();
      appendChildSpy.mockRestore();
      restore();
    }
  });

  // 【補足】上のテストのツールチップ版: role="tooltip" 要素の追加時に例外を投げさせ、
  // 失敗したツールチップ用ルートだけが更新サイクル外で解放され、チップ本体の中身は
  // 残ることを確認する。
  it('defers a failed inline tag tooltip root out of the update cycle', async () => {
    tooltipRendersProbe = true;
    await mount();
    const view = latest!.viewRef.current!;
    const { states, restore } = spyRootUnmountStates();
    const tooltipAppendError = new Error('tooltip append failed');
    const appendChild = HTMLElement.prototype.appendChild;
    const appendChildSpy = vi
      .spyOn(HTMLElement.prototype, 'appendChild')
      .mockImplementation(function (child) {
        if (
          child instanceof HTMLElement &&
          child.getAttribute('role') === 'tooltip'
        ) {
          throw tooltipAppendError;
        }
        return appendChild.call(this, child);
      });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Captured before the chip is added: tooltipUnmounts is a module-level
    // counter reset per test, so the release reads as a before/after delta.
    // チップ追加前に取得しておく: tooltipUnmounts はテストごとにリセットされる
    // モジュールレベルのカウンターなので、解放は前後の差分として読み取る。
    const unmountsBefore = tooltipUnmounts;

    try {
      addFileChip('notes.txt');
      await act(async () => {
        await Promise.resolve();
      });

      expect(warn).toHaveBeenCalledWith(
        '[WebShell] inline tag tooltip render failed',
        tooltipAppendError,
      );
      expect(view.contentDOM.querySelector('[role="tooltip"]')).toBeNull();
      // Twin of the icon guard above: only the tooltip root is released here.
      // Custom content rendered fine, so the live content root must survive.
      // 上のアイコン用チェックと対になるもの: ここで解放されるのはツールチップのルートだけ。
      // カスタムコンテンツは正常に描画されたので、生きているコンテンツのルートは残らなければならない。
      expect(
        view.contentDOM.querySelector('[data-testid="chip-content"]'),
      ).not.toBeNull();
      // Only the failed tooltip root renders <TooltipProbe/>, so this delta
      // cannot be satisfied by an unrelated root unmounting inside the window
      // -- which is what makes dropping the deferral observable right here.
      // <TooltipProbe/> を描画するのは失敗したツールチップのルートだけなので、この差分は
      // 無関係なルートがその間にアンマウントしても満たされない。だからこそ、遅延処理を
      // 削除してしまった場合にここで検出できる。
      expect(tooltipUnmounts).toBeGreaterThan(unmountsBefore);
      // That unmount went through the spied prototype, so states is non-empty
      // and this comparison cannot pass vacuously.
      // その unmount はスパイしたプロトタイプを経由したので states は空ではなく、
      // この比較が中身のないまま成功することはない。
      expect(states).toEqual(states.map(() => CM_IDLE));
    } finally {
      warn.mockRestore();
      appendChildSpy.mockRestore();
      restore();
    }
  });
});
