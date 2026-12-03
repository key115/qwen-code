/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
//
// Reproduction for https://github.com/QwenLM/qwen-code/issues/12980
// "reference chip attaches to earlier matching plain text after submit".
//
// The composer knows each inline chip's real CodeMirror range, but the
// submit path dropped it and createInputAnnotationsFromComposerTags
// re-located every tag with content.indexOf(serialized, cursor), so plain
// text spelled like a chip's serialized text won the annotation. With
// `literal @foo then @foo` the inline chip sits at [18, 22) yet the
// generated annotation covered [8, 12), so the user-message bubble rendered
// the typed text as the chip and the selected reference as plain text.
//
// 日本語
// https://github.com/QwenLM/qwen-code/issues/12980
// 「送信後、参照チップが手前にある同じ文字列のプレーンテキストに付いてしまう」の再現テスト。
//
// 入力欄（composer）は各インラインチップの本当の CodeMirror 上の範囲を知っているが、
// 送信処理がその範囲を捨て、createInputAnnotationsFromComposerTags が
// content.indexOf(serialized, cursor) で全タグの位置を探し直していた。そのため、
// チップの serialized 文字列と同じ綴りのプレーンテキストが注釈（annotation）を
// 横取りしていた。`literal @foo then @foo` ではインラインチップは [18, 22) にあるのに、
// 生成された注釈は [8, 12) を指していた。その結果、ユーザーメッセージの吹き出しでは
// 手で打った文字列がチップとして、選択した参照がプレーンテキストとして描画されていた。
//
// 【補足】このファイルの役割: useComposerCore.ts の送信処理が、チップの実際の範囲を
// 使って入力注釈（DaemonInputAnnotation: 送信テキスト中の [start, end) 範囲と、
// そこに対応するタグ情報）を作ることを検証する。
// - onSubmit に渡る text と metadata.inputAnnotations を記録し、範囲を直接比較する。
// - splitComposerTagContentByAnnotations()（utils/composerTag）で、吹き出し表示用に
//   テキスト部分と参照（チップ）部分に分割した結果も確認する。
// - 範囲は半開区間 [start, end)（end は含まない）。
// - 上部タグ（top）やシェルモードの '!' がテキストの前に付く場合、その長さ
//   （promptPrefixLength）だけ注釈がずれることも検証する。

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { splitComposerTagContentByAnnotations } from '../utils/composerTag';
import { useComposerCore, type UseComposerCoreReturn } from './useComposerCore';

// 【補足】act() 使用時の警告を抑える React のテスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】submittedText / submittedAnnotations は onSubmit が受け取った値の記録先。

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: UseComposerCoreReturn | null = null;
let submittedText: string | null = null;
let submittedAnnotations: readonly DaemonInputAnnotation[] = [];

// 【補足】フックを動かすテスト用コンポーネント。onSubmit の引数のうち使うのは
// text（送信テキスト）と metadata（注釈など）だけなので、他は `_` 付きの名前で無視する。
// true を返すと「送信を受け付けた」扱いになる。
function Harness() {
  const composer = useComposerCore({
    onSubmit: (text, _images, _files, _commitAccepted, metadata) => {
      submittedText = text;
      submittedAnnotations = metadata?.inputAnnotations ?? [];
      return true;
    },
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

// 【補足】エディタ末尾にプレーンテキストを挿入する（ユーザーの手入力の代わり）。
function appendPlainText(text: string) {
  const view = latest!.viewRef.current!;
  act(() => {
    view.dispatch({
      changes: { from: view.state.doc.length, insert: text },
    });
  });
}

// 【補足】ファイル参照チップを本文中（インライン）の末尾に追加する。チップ挿入時には
// 後ろに空白が 1 つ入るため、ドキュメントは '... @foo ' となる（送信時に末尾空白は除去）。
function addFileChipAtEnd(serialized: string) {
  act(() => {
    latest!.handle.addTags(
      [{ id: `file:${serialized}`, kind: 'file', value: serialized }],
      { placement: 'inline', position: 'end' },
    );
  });
}

// 【補足】ファイル参照チップを入力欄の上部（本文の外）に追加する。送信時は本文の前に付く。
function addTopFileChip(serialized: string) {
  act(() => {
    latest!.handle.addTags(
      [{ id: `file:${serialized}`, kind: 'file', value: serialized }],
      { placement: 'top' },
    );
  });
}

function setShellMode(enabled: boolean) {
  act(() => {
    latest!.setShellMode(enabled);
  });
}

async function submit() {
  await act(async () => {
    latest!.submitText();
  });
}

// 【補足】送信された注釈を [start, end] の配列に変換して比較しやすくする。
function annotationRanges() {
  return submittedAnnotations.map(({ start, end }) => [start, end]);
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
  submittedText = null;
  submittedAnnotations = [];
  document.body.innerHTML = '';
});

describe('useComposerCore issue #12980 inline chip annotation offsets', () => {
  it('attaches the annotation to the inline chip, not earlier matching plain text', async () => {
    await mount();
    appendPlainText('literal @foo then ');
    addFileChipAtEnd('@foo');
    expect(latest!.viewRef.current!.state.doc.toString()).toBe(
      'literal @foo then @foo ',
    );

    await submit();

    expect(submittedText).toBe('literal @foo then @foo');
    expect(annotationRanges()).toEqual([[18, 22]]);
    // The bubble must keep the typed look-alike plain and render the
    // selected reference as the chip.
    // 吹き出しでは、手入力のそっくりな文字列はプレーンテキストのまま、選択した参照を
    // チップとして描画しなければならない。
    expect(
      splitComposerTagContentByAnnotations(
        submittedText!,
        submittedAnnotations,
      ),
    ).toEqual([
      { type: 'text', text: 'literal @foo then ' },
      {
        type: 'reference',
        tag: expect.objectContaining({ id: 'file:@foo' }),
      },
    ]);
  });

  // 【補足】以下 2 つは対照実験（control）: 修正前から正しく動いていたケースが
  // 修正後も壊れていないことの確認。そっくりな文字列が無い場合と、チップの後ろにある場合。
  it('keeps annotating a chip that has no plain-text look-alike (control)', async () => {
    await mount();
    appendPlainText('see ');
    addFileChipAtEnd('@foo');

    await submit();

    expect(submittedText).toBe('see @foo');
    expect(annotationRanges()).toEqual([[4, 8]]);
  });

  it('keeps annotating the chip when it precedes matching plain text (control)', async () => {
    await mount();
    addFileChipAtEnd('@foo');
    appendPlainText('then @foo');

    await submit();

    expect(submittedText).toBe('@foo then @foo');
    expect(annotationRanges()).toEqual([[0, 4]]);
  });

  it('shifts the chip past a top tag prefix', async () => {
    await mount();
    addTopFileChip('@top');
    appendPlainText('literal @foo then ');
    addFileChipAtEnd('@foo');
    expect(latest!.viewRef.current!.state.doc.toString()).toBe(
      'literal @foo then @foo ',
    );

    await submit();

    // The top tag is serialized ahead of the editor text, so the prompt is
    // '@top' + blank separator + text and promptPrefixLength is 6. The chip's
    // editor range [18, 22) must land on [24, 28), not on the plain-text
    // look-alike at [14, 18).
    //
    // 日本語
    // 上部タグはエディタ本文より前にシリアライズされるので、プロンプトは
    // '@top' + 空行区切り（'\n\n'）+ 本文 となり、promptPrefixLength は 6 になる。
    // チップのエディタ上の範囲 [18, 22) は [24, 28) に移らなければならず、
    // プレーンテキストのそっくりな文字列がある [14, 18) に付いてはいけない。
    expect(submittedText).toBe('@top\n\nliteral @foo then @foo');
    expect(annotationRanges()).toEqual([
      [0, 4],
      [24, 28],
    ]);
    expect(
      splitComposerTagContentByAnnotations(
        submittedText!,
        submittedAnnotations,
      ),
    ).toEqual([
      {
        type: 'reference',
        tag: expect.objectContaining({ id: 'file:@top' }),
      },
      { type: 'text', text: '\n\nliteral @foo then ' },
      {
        type: 'reference',
        tag: expect.objectContaining({ id: 'file:@foo' }),
      },
    ]);
  });

  it('shifts the chip past the shell-mode "!" prefix', async () => {
    await mount();
    setShellMode(true);
    appendPlainText('literal @foo then ');
    addFileChipAtEnd('@foo');

    await submit();

    // Shell mode prepends '!', so promptPrefixLength is 1 and the chip's
    // editor range [18, 22) must land on [19, 23).
    // シェルモードでは先頭に '!' が付くので promptPrefixLength は 1 となり、チップの
    // エディタ上の範囲 [18, 22) は [19, 23) にずれなければならない。
    // 【補足】シェルモード = 入力をシェルコマンドとして実行させるモード。
    expect(submittedText).toBe('!literal @foo then @foo');
    expect(annotationRanges()).toEqual([[19, 23]]);
  });
});
