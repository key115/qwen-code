/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import * as React from 'react';

// 【補足】このファイルの役割: OpenTUI（端末向け React レンダラー。@opentui/react・@opentui/core）を
// 使う UI コンポーネントを、本物の端末なしで jsdom 上の普通の React DOM としてテストするための部品集。
// 各テストは vi.mock('@opentui/react', …) などのモック工場の中で、ここの関数を動的 import して使う。
// 主な利用元: packages/cli/src/ui/opentui/ExtensionAcquisition.widgets.test.tsx、
// ExtensionSourcesTab.test.tsx、dialogs-*.test.tsx。

// 【補足】キー入力・貼り付けなどのイベントを受け取るコールバックの型。
type Listener<T = unknown> = (event: T) => void;
// 【補足】@opentui/core のネイティブ機能の最小限の代用品（シンタックス強調・マウスボタン定数・貼り付けデコード）。
export const catalogNativeCore = {
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
  decodePasteBytes: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
};

// 【補足】@opentui/react/jsx-runtime の代用品を作る。OpenTUI 独自の要素（box・text・scrollbox・markdown）を
// DOM 要素（div・span）に置き換えて描画する。
//   - caret: true のとき、背景色（bg）付きの要素に data-caret="true" を付け、カーソル位置をテストで探せるようにする。
//   - scrollBy: 渡された場合、scrollbox を ref 経由で scrollBy() を呼べるコンポーネントにする（スクロール操作の検証用）。
// jsx/jsxs/jsxDEV は React の自動 JSX 変換が呼ぶ関数名で、全部同じ実装を返す。
export function catalogRuntime(caret = false, scrollBy?: () => void) {
  const Scroll = React.forwardRef<unknown, { children?: React.ReactNode }>(
    (props, ref) => {
      React.useImperativeHandle(ref, () => ({ scrollBy }));
      return React.createElement('div', null, props.children);
    },
  );
  Scroll.displayName = 'Scroll';
  const jsx = (
    type: unknown,
    props: Record<string, unknown> | null,
    key?: React.Key,
  ) => {
    if (type === 'scrollbox' && scrollBy)
      return React.createElement(Scroll, { ...props, key });
    if (type === 'markdown')
      return React.createElement('div', { key }, props?.['content'] as string);
    if (type === 'box' || type === 'text' || type === 'scrollbox')
      return React.createElement(
        type === 'text' ? 'span' : 'div',
        {
          key,
          ...(caret
            ? { 'data-caret': props?.['bg'] === undefined ? undefined : 'true' }
            : {}),
        },
        props?.['children'] as React.ReactNode,
      );
    return React.createElement(type as React.ElementType, { ...props, key });
  };
  return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
}

// 【補足】OpenTUI の useAppContext() の代用品。keyHandler.on/off で登録されたリスナーを
// 引数の keyboard 配列に出し入れするので、テストはこの配列の関数を呼べばキー入力を送り込める。
export function catalogAppContext<T>(keyboard: Array<Listener<T>>) {
  const keyHandler = {
    on: (_event: string, listener: Listener<T>) => {
      keyboard.push(listener);
    },
    off: (_event: string, listener: Listener<T>) => {
      const index = keyboard.indexOf(listener);
      if (index >= 0) keyboard.splice(index, 1);
    },
  };
  return () => ({ keyHandler });
}

// 【補足】OpenTUI のフック群（useKeyboard・usePaste・useTerminalDimensions・useAppContext）の代用品。
// useListener は、マウント時にリスナーを配列へ登録し、アンマウント時（useEffect のクリーンアップ）に外す。
// ref に最新の handler を入れておくことで、再レンダーごとに登録し直さずに最新のハンドラーを呼べる。
export function catalogHooks(
  keyboard: Listener[],
  paste: Listener[],
  dimensions: () => { width: number; height: number },
) {
  function useListener(list: Listener[], handler: Listener) {
    const ref = React.useRef(handler);
    ref.current = handler;
    React.useEffect(() => {
      const entry = (event: unknown) => ref.current(event);
      list.push(entry);
      return () => {
        const index = list.indexOf(entry);
        if (index >= 0) list.splice(index, 1);
      };
    }, [list]);
  }
  return {
    useAppContext: catalogAppContext(keyboard),
    useKeyboard: (handler: Listener) => useListener(keyboard, handler),
    usePaste: (handler: Listener) => useListener(paste, handler),
    useTerminalDimensions: dimensions,
  };
}

// 【補足】OpenTUI のキーイベントオブジェクトを作る。修飾キーはすべて false が既定で、
// 必要ならテスト側でスプレッド構文（{ ...catalogKey('c', '\x03'), ctrl: true }）で上書きする。
export function catalogKey(
  name: string,
  sequence: string,
  eventType = 'press',
) {
  return {
    name,
    sequence,
    eventType,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    hyper: false,
    preventDefault() {},
    stopPropagation() {},
  };
}

// 【補足】外から resolve/reject できる Promise（いわゆる Deferred）を作る。非同期処理の完了タイミングを
// テスト側で制御するために使う（Java の CompletableFuture に近い）。
// `let resolve!:` の `!` は「代入前に使わない」ことをコンパイラに約束する明確な代入アサーション
// （definite assignment assertion）。Promise のコンストラクタ内で同期的に代入されるので安全。
export function catalogDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
