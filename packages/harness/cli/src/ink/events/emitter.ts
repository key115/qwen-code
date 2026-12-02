/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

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
