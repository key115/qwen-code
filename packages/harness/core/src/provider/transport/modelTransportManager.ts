/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロトコル識別子（ModelProtocol）→ ModelTransport 実装の対応表を持つレジストリ。
// - 生成箇所: config/config.ts（起動時に全 Transport を登録）、provider/custom/check.ts（接続確認用）。
// - 利用箇所: provider/impl/customModelProvider.ts のコンストラクタで resolve() を呼び、
//   モデル設定のプロトコルに合う Transport を取り出す。

import type { ModelProtocol } from './modelProtocol.js';
import type { ModelTransport } from './modelTransport.js';

export class ModelTransportManager {
  private readonly transports: Map<ModelProtocol, ModelTransport>;

  constructor(transports: readonly ModelTransport[]) {
    const map = new Map<ModelProtocol, ModelTransport>();
    for (const transport of transports) {
      map.set(transport.protocol, transport);
    }
    this.transports = map;
  }

  // 【補足】未登録のプロトコルは設定ミスなので、黙って既定値に倒さず即座に例外にする。
  // 同じプロトコルが複数渡された場合は Map.set により後勝ちになる。
  resolve(protocol: ModelProtocol): ModelTransport {
    const transport = this.transports.get(protocol);
    if (!transport) {
      throw new Error(
        `ModelTransportManager: protocol not supported: ${protocol}`,
      );
    }
    return transport;
  }
}
