/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QoderClient の具象実装。HTTP 通信そのものは出站パイプライン（pipeline/）が担うため、
// このクラスは API ファサードを公開することと、ログイン状態の変化をトークンキャッシュの無効化に変換することだけを行う。
// qoderClientFactory.ts の createQoderClient() から生成される。

import type { QoderApi } from './api/qoder.js';
import type { QoderClient } from './qoderClient.js';
import type { QoderTokenProvider } from './pipeline/valve/authValve.js';

/**
 * Concrete {@link QoderClient}. The outbound pipeline owns all HTTP concerns;
 * this class only exposes the API facade and translates login-state changes
 * into token-cache invalidation.
 *
 * 日本語
 * {@link QoderClient} の具象クラス。HTTP に関わることはすべて出站パイプラインが受け持ち、
 * このクラスは API ファサードの公開と、ログイン状態の変化をトークンキャッシュ無効化に変換することだけを行う。
 */
export class QoderClientImpl implements QoderClient {
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;

  // 【補足】コンストラクター引数に `readonly` / `private readonly` を付けると、そのままフィールドとして宣言・代入される
  // （TypeScript の parameter properties。Java でフィールド宣言と this.x = x を書くのを省略した形）。
  constructor(
    readonly api: QoderApi,
    private readonly tokenProvider: QoderTokenProvider,
  ) {}

  // 【補足】現状は開始時に確保するリソースがないため、解決済み Promise を 1 つ保持して返すだけ。
  // start() し直したときは stopPromise をリセットし、再度 stop() できるようにしている。
  start(): Promise<void> {
    if (!this.startPromise) {
      this.stopPromise = undefined;
      this.startPromise = Promise.resolve();
    }
    return this.startPromise;
  }

  // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。2 回目以降の stop() は最初の Promise を返す。
  // 停止時はキャッシュ済みトークンを捨て、停止後に古いトークンが使われないようにする。
  // `invalidate?.()` はメソッドが存在するときだけ呼ぶオプショナル呼び出し。
  stop(): Promise<void> {
    this.stopPromise ??= Promise.resolve().then(() => {
      this.tokenProvider.invalidate?.();
    });
    return this.stopPromise;
  }

  async notifyLoginStateChanged(): Promise<void> {
    this.tokenProvider.invalidate?.();
  }
}
