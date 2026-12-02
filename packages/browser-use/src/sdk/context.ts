/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK のプロキシオブジェクト群（src/sdk/browser.ts・tab.ts・locator.ts）と
// バックエンド（PlaywrightRuntime、src/runtime.ts で生成）の間の唯一の呼び出し口。
// - 引数・戻り値を必ず JSON シリアライズ／パースし直す「JSON 境界」を通すことで、
//   関数やクラスインスタンスなどの非 JSON 値の受け渡しや、内部オブジェクトの参照漏れを防ぐ。
// - close() 後や close() 中に完了した呼び出しは STALE_BROWSER_SESSION エラーにする。
// 生成元: src/index.ts の createBrowserRuntimeSession() → createBrowserSdkContext()。
import { Buffer } from 'node:buffer';

import { staleSessionError } from '../core/errors.js';
import type { ScreenshotEnvelope } from '../core/primitives.js';
import type { SupportedCommand } from '../core/schemas.js';
import { createBrowserBackend, type BrowserBackend } from '../runtime.js';
import type { BrowserScreenshot } from './types.js';

// 【補足】値を JSON.stringify → JSON.parse で複製する（ディープコピー兼、JSON 化できるかの検査）。
// JSON.stringify が undefined を返す値（関数単体など）や例外を投げる値（循環参照、BigInt）は
// TypeError にする。元の例外は `cause` に保持する。undefined はそのまま通す。
function jsonBoundary(value: unknown, label: string): unknown {
  if (value === undefined) return undefined;
  try {
    const serialized = JSON.stringify(value);
    if (serialized !== undefined) return JSON.parse(serialized);
  } catch (error) {
    const wrapped = new TypeError(label + ' must be JSON-serializable');
    wrapped.cause = error;
    throw wrapped;
  }
  throw new TypeError(label + ' must be JSON-serializable');
}

export class BrowserSdkContext {
  private active = true;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly backend: BrowserBackend) {}

  // 【補足】バックエンドへコマンドを送る汎用メソッド。<Result> は呼び出し側が期待する戻り値型を
  // 指定するジェネリクス（実行時の検査は無く、`as Result` による型の主張のみ）。
  // 実行中にセッションが閉じられた場合は、バックエンドの例外より STALE エラーを優先して投げ、
  // 成功していても閉じられていれば結果を捨てる。
  async call<Result>(method: SupportedCommand, args: unknown): Promise<Result> {
    this.assertActive();
    let result: unknown;
    try {
      result = await this.backend.dispatch(
        method,
        jsonBoundary(args, 'Browser operation arguments'),
      );
    } catch (error) {
      if (!this.active) throw staleSessionError();
      throw error;
    }
    this.assertActive();
    return jsonBoundary(result, 'Browser operation result') as Result;
  }

  // 【補足】スクリーンショット用。バックエンドが返す base64 の ScreenshotEnvelope を、
  // 公開型 BrowserScreenshot（バイト列 Uint8Array ＋ metadata）に変換する。
  async screenshotCall(
    method: SupportedCommand,
    args: unknown,
  ): Promise<BrowserScreenshot> {
    const image = await this.call<ScreenshotEnvelope>(method, args);
    return {
      bytes: Uint8Array.from(Buffer.from(image.base64, 'base64')),
      mimeType: image.mimeType,
      metadata: {
        width: image.width,
        height: image.height,
        viewport: image.viewport,
        devicePixelRatio: image.devicePixelRatio,
        coordinateSpace: image.coordinateSpace,
        origin: image.origin,
      },
    };
  }

  // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子。複数回呼ばれても
  // backend.stop() は 1 回だけ実行され、同じ Promise を返す（冪等な close）。
  close(): Promise<void> {
    this.active = false;
    return (this.closePromise ??= this.backend.stop());
  }

  private assertActive(): void {
    if (!this.active) throw staleSessionError();
  }
}

export async function createBrowserSdkContext(): Promise<BrowserSdkContext> {
  return new BrowserSdkContext(await createBrowserBackend());
}
