/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが設定したモデルサービス（カスタムプロバイダー）用クライアントの公開インターフェース。
// 実装は同じディレクトリの customClientImpl.ts（CustomClientImpl）。
// 利用側は provider/impl/customModelProvider.ts、provider/impl/customModelInference.ts など。
// ModelStreamClient（provider/transport/modelTransport.ts）は現状 `object` の別名で、マーカー的な基底型になっている。
import type { ModelStreamClient } from '../provider/transport/modelTransport.js';
import type { CustomApi } from './api/custom.js';

/** The client-facing facade for user-configured model services. （ユーザーが設定したモデルサービスに対する、クライアント側のファサード） */
export interface CustomClient extends ModelStreamClient {
  /** The custom-provider API facade owned by this client. （このクライアントが所有するカスタムプロバイダー用 API ファサード） */
  readonly api: CustomApi;
}
