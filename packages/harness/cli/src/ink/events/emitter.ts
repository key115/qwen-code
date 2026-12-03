/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Ink 内部で使うイベントエミッター（発行/購読の仕組み）。
// Node 標準の EventEmitter を継承し、emit() のループ中にリスナーが
// event.stopImmediatePropagation() を呼んだら残りのリスナーを呼ばないようにしている。
// インスタンスは ink/components/App.tsx が作成して StdinContext の internal_eventEmitter として配り、
// App.tsx が stdin から解析したキー入力（InputEvent）を 'input' イベントで emit する。
// 購読側: ink/hooks/use-input.ts、src/ui/contexts/KeypressContext.tsx など。
// `import { A as B }` は名前を付け替えて import する構文（ここでは自クラスと名前が衝突するため）。

import { EventEmitter as NodeEventEmitter } from 'events';
import { Event } from './event.js';

// Similar to node's builtin EventEmitter, but is also aware of our `Event`
// class, and so `emit` respects `stopImmediatePropagation()`.
// Node 組み込みの EventEmitter に似るが、このプロジェクトの Event も扱い、emit は stopImmediatePropagation() に従う。
export class EventEmitter extends NodeEventEmitter {
  constructor() {
    super();
    // Disable the default maxListeners warning. In React, many components
    // can legitimately listen to the same event (e.g., useInput hooks).
    // The default limit of 10 causes spurious warnings.
    // 既定の maxListeners 警告を無効にする。
    // React では複数の useInput など多数のコンポーネントが同じイベントを正当に購読するため、上限 10 では不要な警告が出る。
    this.setMaxListeners(0);
  }

  override emit(type: string | symbol, ...args: unknown[]): boolean {
    // Delegate to node for `error`, since it's not treated like a normal event
    // error は通常のイベントと異なる扱いなので Node に委ねる。
    if (type === 'error') {
      return super.emit(type, ...args);
    }

    const listeners = this.rawListeners(type);

    if (listeners.length === 0) {
      return false;
    }

    // 【補足】第 1 引数が Event 派生クラスなら伝播停止フラグを確認できるようにする。
    // rawListeners() は once() で登録されたラッパーも含めた実際のリスナー配列を返す。
    // listener.apply(this, args) は this を固定して引数配列を展開して呼ぶ（Java のリフレクション呼び出しに近い）。
    const ccEvent = args[0] instanceof Event ? args[0] : null;

    for (const listener of listeners) {
      listener.apply(this, args);

      if (ccEvent?.didStopImmediatePropagation()) {
        break;
      }
    }

    return true;
  }
}
