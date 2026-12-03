/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelStreamRequest } from './modelStreamRequest.js';
import type { ModelStreamResponse } from './modelStreamResponse.js';
import type { ModelResolver } from './model/modelResolver.js';
import type { ModelSelector } from './model/modelSelector.js';
import type { ModelConfigurator } from './model/modelConfigurator.js';

// 【補足】このファイルの役割: LLM プロバイダー（モデル提供元）の共通インターフェース ModelProvider の定義。
// 1 つのプロバイダーが「モデル選択（ModelSelector）」「カタログ検索（ModelResolver）」
// 「モデル別設定（ModelConfigurator）」「推論実行（inference）」をまとめて提供する。
// 実装: impl/customModelProvider.ts（ユーザー定義の OpenAI 互換等）、qoder/qoderProvider.ts（Qoder 公式）、
// impl/fakeModelProvider.ts（テスト用）。複数プロバイダーは impl/modelProviderManager.ts が束ねる。

/** providerId of the platform provider; its models carry it as `Model.source`. （プラットフォーム（Qoder 公式）プロバイダーの providerId。そのモデルは `Model.source` にこの値を持つ） */
export const QODER_PROVIDER_ID = 'qoder';

// 【補足】TypeScript の interface は複数の interface を extends でき、Java の
// `interface ModelProvider extends A, B, C` と同様にすべてのメソッドを要求する。
export interface ModelProvider
  extends ModelSelector,
    ModelResolver,
    ModelConfigurator {
  readonly providerId: string;

  /**
   * 生命周期装载：构造只做纯内存绑定，读 settings / 预取清单等初始化数据
   * 的动作统一在 start() 内完成。幂等，可安全重复调用。
   *
   * 日本語
   * ライフサイクルの起動処理。コンストラクタはメモリ上の紐付けだけを行い、settings の読み込みや
   * モデル一覧の事前取得などの初期化は start() 内でまとめて行う。冪等（idempotent）で、何度呼んでも安全。
   */
  start(): Promise<void>;

  /** 生命周期卸载：与 start() 对称，释放自持资源；未 start 时调用是空操作。 （ライフサイクルの終了処理。start() と対になり、自前のリソースを解放する。start 前に呼んでも何もしない） */
  stop(): Promise<void>;

  // 【補足】推論の実行。選択済みのモデル・設定・メッセージを含む ModelStreamRequest を受け取り、
  // ストリーミング応答（イベントの非同期反復 + 完了 Promise）を返す。
  inference(request: ModelStreamRequest): Promise<ModelStreamResponse>;
}
