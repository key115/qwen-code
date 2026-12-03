/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK デーモンモード（SDK クライアントと標準入出力ストリームで通信するサーバー）の
// ホストとなる基底クラスを定義する。オープンソース版では何も実装せず、run() はエラーを投げるだけ。
// 生成元: src/framework/daemonAppFramework.ts の createSdkServer()（製品版の派生クラスがオーバーライドして実サーバーを返す）。
// 公開 API として packages/harness/cli/daemon-host.ts から再 export されている。
import type { Readable, Writable } from 'node:stream';
import { FatalInputError, type Config } from '@qwen-code/core';
import type { DaemonAppFramework } from '../framework/daemonAppFramework.js';

// 【補足】サーバーに渡す依存一式。input/output は SDK プロトコルの送受信に使うストリーム（例: process.stdin/stdout）。
export interface SdkServerParams {
  readonly input: Readable;
  readonly output: Writable;
  readonly config: Config;
  readonly framework: DaemonAppFramework;
}

/**
 * SDK daemon 宿主基类。开源构建没有 daemon 实现，产品入口通过
 * `AppFramework.createSdkServer` 替换为真正的服务端。
 *
 * 日本語
 * SDK デーモンのホスト基底クラス。オープンソース版のビルドにはデーモンの実装がなく、
 * 製品の入口が `AppFramework.createSdkServer` を通じて本物のサーバーに差し替える。
 * 【補足】`constructor(protected readonly params: ...)` は TypeScript の「パラメータプロパティ」で、
 * 引数宣言と同時に同名フィールドを定義・代入する省略記法（Java のコンストラクタでの this.params = params に相当）。
 */
export class SdkServer {
  constructor(protected readonly params: SdkServerParams) {}

  async run(): Promise<void> {
    throw new FatalInputError('SDK daemon mode is not supported by this build');
  }
}
