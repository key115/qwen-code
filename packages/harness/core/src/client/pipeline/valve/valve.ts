/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';

// 【補足】このファイルの役割: パイプラインを構成する 1 段（バルブ）のインターフェース Valve と、
// next の保持だけを共通化した抽象基底クラス BaseValve を定義する。
// 各バルブは invoke() で自分の処理を行い、通常は `this.getNext()!.invoke(...)` で次段へ渡す（Servlet Filter の chain.doFilter に相当）。
// 次段の呼び出し前後にコードを書けるため、前処理・後処理（成否の報告、401 時の再実行、再試行）を自然に表現できる。

/** One stage in an ordered request pipeline. （順序付きリクエストパイプラインの 1 段。） */
export interface Valve {
  invoke(input: CustomRequest, output: CustomResponse): Promise<void>;
  getNext(): Valve | null;
  setNext(valve: Valve | null): void;
}

/** Common next-stage ownership for valve implementations. （バルブ実装に共通する「次段の保持」を提供する基底クラス。） */
export abstract class BaseValve implements Valve {
  private next: Valve | null = null;

  getNext(): Valve | null {
    return this.next;
  }

  setNext(valve: Valve | null): void {
    this.next = valve;
  }

  abstract invoke(input: CustomRequest, output: CustomResponse): Promise<void>;
}
