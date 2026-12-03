/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
//
// Reproduction for https://github.com/QwenLM/qwen-code/issues/11997
// "label-only composer / user-message tags have zero padding-right".
//
// A tag whose `removable` is false gets no remove button, so nothing holds the
// chip's right edge. The label/value boxes were built with the four-value
// shorthand `padding:3px 0 3px 7px` — right component 0 — so a label-only chip
// drew its text flush against the border. The trailing text box now carries the
// right inset itself, and the label keeps 0 when a value follows it so the two
// boxes are not pushed apart.
//
// 日本語
// https://github.com/QwenLM/qwen-code/issues/11997
// 「ラベルだけの入力欄タグ / ユーザーメッセージのタグで padding-right が 0 になる」の再現テスト。
//
// `removable` が false のタグには削除ボタンが付かないため、チップ（chip: 角丸の小さな
// ラベル部品）の右端を確保する要素が無い。ラベル/値のボックスは 4 値のショートハンド
// `padding:3px 0 3px 7px`（右側が 0）で作られていたため、ラベルだけのチップでは文字が
// 枠線にぴったり接して描画されていた。現在は末尾のテキストボックス自身が右側の余白を
// 持ち、値が後に続く場合はラベル側を 0 のままにして 2 つのボックスが離れすぎないようにしている。
//
// 【補足】このファイルの役割: useComposerCore.ts の handle.addTags() で入力欄に
// インラインのタグ（チップ）を追加し、生成された span 要素の style.paddingRight を
// 直接読んで、上記の余白ルールを検証する。ケースは
// (1) 削除不可・ラベルのみ → ラベルに 7px、(2) 削除可 → 右端は削除ボタンに任せ 0px、
// (3) 削除不可・ラベル+値 → 値側だけ 7px。

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellComposerTag } from '../customization';
import { I18nProvider } from '../i18n';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';

// 【補足】act() 利用時の警告を抑えるための React テスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;

// 【補足】フックを動かすだけのテスト用コンポーネント。戻り値を latest に保存し、
// containerRef の div にエディタを生成させる。
function Harness() {
  const composer = useComposerCore({
    onSubmit: () => true,
    commands: [],
    editorTheme: {},
  });
  latest = composer;
  return <div ref={composer.containerRef} />;
}

async function mount() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <Harness />
      </I18nProvider>,
    );
  });
}

// 【補足】既定値（id/label/serialized）に引数で上書きしたタグを、入力欄の末尾へ
// インライン配置で追加する。serialized は送信時にテキストへ展開される文字列。
// `as WebShellComposerTag` は Partial を含むオブジェクトを完全な型として扱わせる型アサーション
// （Java のキャストに近いが実行時の検査は無い）。
function addInlineTag(tag: Partial<WebShellComposerTag>) {
  act(() => {
    latest!.handle.addTags(
      [
        {
          id: 'demo',
          label: 'Task',
          serialized: '/some-skill',
          ...tag,
        } as WebShellComposerTag,
      ],
      { placement: 'inline', position: 'end' },
    );
  });
}

/** The label/value/fallback boxes the inline chip builds are the only spans in
    the chip that carry the padding shorthand, so `padding-top` finds exactly
    the text boxes and never the chip or its remove button.
    （日本語訳）インラインチップが作るラベル/値/フォールバックのボックスだけが、
    チップ内で padding ショートハンドを持つ span である。そのため `padding-top` が
    3px かどうかで、チップ本体や削除ボタンを除いたテキストボックスだけを正確に拾える。 */
function textBoxes(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('span')).filter(
    (box) => box.style.paddingTop === '3px',
  );
}

// 【補足】各ボックスの右側余白（padding-right）を配列で取り出す。
const rightInsets = (boxes: HTMLElement[]) =>
  boxes.map((box) => box.style.paddingRight);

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
  document.body.innerHTML = '';
});

describe('useComposerCore issue #11997 label-only chip right padding', () => {
  it('insets the label of a non-removable label-only chip', async () => {
    await mount();
    addInlineTag({ label: 'Task', removable: false });

    const boxes = textBoxes();
    expect(boxes.map((box) => box.textContent)).toEqual(['Task']);
    expect(rightInsets(boxes)).toEqual(['7px']);
  });

  it('leaves the right edge to the remove button when the tag is removable', async () => {
    await mount();
    addInlineTag({ label: 'Task' });

    const boxes = textBoxes();
    expect(boxes.map((box) => box.textContent)).toEqual(['Task']);
    expect(rightInsets(boxes)).toEqual(['0px']);
    expect(document.body.querySelector('button')).not.toBeNull();
  });

  it('insets the value, not the label, when a non-removable chip has both', async () => {
    await mount();
    addInlineTag({ label: 'Task', value: '/some-skill', removable: false });

    const boxes = textBoxes();
    expect(boxes.map((box) => box.textContent)).toEqual([
      'Task',
      '/some-skill',
    ]);
    expect(rightInsets(boxes)).toEqual(['0px', '7px']);
  });
});
