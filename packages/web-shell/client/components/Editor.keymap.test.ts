// @vitest-environment jsdom
//
// Regression test for the Editor submit/newline keymap. Mounts a real
// CodeMirror EditorView with the same bindings as Editor.tsx and dispatches
// real keydown events, asserting that:
//   - Enter submits (does not insert a newline)
//   - Shift+Enter / Ctrl+J / Mod(Cmd/Ctrl)+Enter / Alt(Option)+Enter insert '\n'
// This locks the resolution of the 'Alt-Enter' and 'Mod-Enter' key strings so
// Option/Cmd+Enter newline input cannot silently regress.
//
// 日本語
// Editor のキーマップ（送信 / 改行）に対する回帰テスト。Editor.tsx と同じキーバインドを持つ
// 本物の CodeMirror EditorView をマウントし、本物の keydown イベントを送って次を確認する:
//   - Enter は送信する（改行は挿入しない）
//   - Shift+Enter / Ctrl+J / Mod(Cmd/Ctrl)+Enter / Alt(Option)+Enter は '\n' を挿入する
// これにより 'Alt-Enter' と 'Mod-Enter' というキー文字列の解決結果を固定し、
// Option/Cmd+Enter での改行入力が気づかないうちに壊れることを防ぐ。
//
// 【補足】このファイルの役割: 入力欄（CodeMirror ベースのエディタ）のキー操作仕様を、
// コンポーネント全体を描画せずに最小構成で検証するテスト。
// 【補足】1 行目の `@vitest-environment jsdom` は、このテストをブラウザ DOM を模した jsdom 環境で
// 実行するよう vitest に指示する特殊コメント（document や KeyboardEvent が使えるようになる）。
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { EditorView, keymap } from '@codemirror/view';
import { EditorState, Prec } from '@codemirror/state';

// 【補足】テスト用エディタを組み立てるヘルパー。
// 1. Enter → submitted フラグを立てる（実際の送信処理の代わり）
// 2. Shift-Enter / Ctrl-j / Mod-Enter / Alt-Enter → カーソル位置に '\n' を挿入
// 3. Prec.highest() でこのキーマップを最優先にし、CodeMirror 既定の Enter 処理（改行挿入）より先に動かす
// run 関数が true を返すと「このキーは処理済み」となり、以降のハンドラーには渡らない。
// 戻り値は view と、送信フラグの参照 / リセット関数、後片付け関数（cleanup）をまとめたオブジェクト。
function mountEditor() {
  let submitted = false;
  const insertNewline = (view: EditorView) => {
    view.dispatch(view.state.replaceSelection('\n'));
    return true;
  };
  const submitKeymap = keymap.of([
    {
      key: 'Enter',
      run: () => {
        submitted = true;
        return true;
      },
    },
    { key: 'Shift-Enter', run: insertNewline },
    { key: 'Ctrl-j', run: insertNewline },
    { key: 'Mod-Enter', run: insertNewline },
    { key: 'Alt-Enter', run: insertNewline },
  ]);
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({ extensions: [Prec.highest(submitKeymap)] }),
    parent,
  });
  return {
    view,
    getSubmitted: () => submitted,
    resetSubmitted: () => {
      submitted = false;
    },
    cleanup: () => {
      view.destroy();
      parent.remove();
    },
  };
}

// 【補足】エディタの入力領域（contentDOM）に keydown イベントを発火させるヘルパー。
// bubbles: true にしないと CodeMirror のリスナーに届かない場合があるため、実際のキー入力に近い形で送る。
// 型 `{ key; code } & KeyboardEventInit` は交差型（intersection type）で、両方のプロパティを併せ持つ型を表す。
function press(
  view: EditorView,
  init: { key: string; code: string } & KeyboardEventInit,
) {
  view.contentDOM.dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
  );
}

// 【補足】各テストの前に新しいエディタを作り、後で破棄する（テスト間で状態を共有しないため）。
// `ReturnType<typeof mountEditor>` は関数の戻り値の型を取り出す TypeScript のユーティリティ型。
describe('Editor newline keymap (runtime)', () => {
  let h: ReturnType<typeof mountEditor>;
  beforeEach(() => {
    h = mountEditor();
  });
  afterEach(() => {
    h.cleanup();
  });

  // 【補足】Enter 単独は送信になり、ドキュメントは空のまま（改行が入らない）ことを確認する。
  it('Enter submits without inserting a newline', () => {
    press(h.view, { key: 'Enter', code: 'Enter' });
    expect(h.getSubmitted()).toBe(true);
    expect(h.view.state.doc.toString()).toBe('');
  });

  // 【補足】以下 4 つは改行系キー。送信されず、ドキュメントが '\n' になることを確認する。
  it('Shift+Enter inserts a newline and does not submit', () => {
    press(h.view, { key: 'Enter', code: 'Enter', shiftKey: true });
    expect(h.getSubmitted()).toBe(false);
    expect(h.view.state.doc.toString()).toBe('\n');
  });

  it('Ctrl+J inserts a newline and does not submit', () => {
    press(h.view, { key: 'j', code: 'KeyJ', ctrlKey: true });
    expect(h.getSubmitted()).toBe(false);
    expect(h.view.state.doc.toString()).toBe('\n');
  });

  it('Alt/Option+Enter inserts a newline and does not submit', () => {
    press(h.view, { key: 'Enter', code: 'Enter', altKey: true });
    expect(h.getSubmitted()).toBe(false);
    expect(h.view.state.doc.toString()).toBe('\n');
  });

  it('Mod+Enter (Cmd on mac / Ctrl elsewhere) inserts a newline', () => {
    // CodeMirror's `Mod-` prefix resolves to exactly one modifier per platform
    // (Meta on mac, Ctrl elsewhere). Dispatch the platform-correct one so the
    // assertion fails if Ctrl+Enter is ever broken on non-mac (and vice versa).
    //
    // 日本語
    // CodeMirror の `Mod-` プレフィックスはプラットフォームごとにちょうど 1 つの修飾キーに解決される
    // （mac では Meta、それ以外では Ctrl）。プラットフォームに合った方を送ることで、
    // mac 以外で Ctrl+Enter が壊れた場合（逆も同様）にアサーションが失敗するようにしている。
    const isMac = /Mac/i.test(navigator.platform ?? '');
    press(h.view, {
      key: 'Enter',
      code: 'Enter',
      metaKey: isMac,
      ctrlKey: !isMac,
    });
    expect(h.getSubmitted()).toBe(false);
    expect(h.view.state.doc.toString()).toBe('\n');
  });
});
