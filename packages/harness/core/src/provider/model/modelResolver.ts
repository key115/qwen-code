/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model } from './model.js';

// 【補足】このファイルの役割: モデルカタログ（利用可能なモデル一覧）を引くインターフェース
// ModelResolver と、その一覧取得オプションの定義。ModelProvider（modelProvider.ts）が継承し、
// 各プロバイダーと provider/impl/modelProviderManager.ts が実装する。
// 一覧はネットワーク取得（モデル探索 API など）を伴うことがあるため、キャッシュ制御のオプションがある。

/** 目录读取控制；缓存保鲜策略由各 resolver 内部维护。 （カタログ読み取りの制御。キャッシュの鮮度管理は各 resolver 内部で行う） */
export interface ModelListOptions {
  /** 跳过内存读取，执行 IO 并更新内存快照。 （メモリ上のキャッシュを使わず IO を実行し、メモリ上のスナップショットを更新する） */
  readonly skipCache?: boolean;
  /**
   * 只读内存快照，不触发刷新；快照缺失时返回空，由调用方自行降级。
   * 供不允许把目录请求带进关键路径的调用点使用（如 hook payload 解析）。
   * 与 `skipCache` 互斥，同时出现时以本项为准。
   *
   * 日本語
   * メモリ上のスナップショットだけを読み、再取得は行わない。スナップショットが無ければ空を返し、
   * 呼び出し側が自分で代替手段に切り替える。カタログ取得をクリティカルパスに持ち込めない呼び出し箇所
   * （例: hook の payload 解析）向け。`skipCache` とは排他で、両方指定された場合はこちらが優先。
   */
  readonly cachedOnly?: boolean;
  /**
   * 按需追加的外部模型渠道（如 SDK 的 outerProviders）。只对支持渠道叠加的
   * resolver 生效，其余忽略；渠道目录的缓存策略由 resolver 内部维护。
   *
   * 日本語
   * 必要に応じて追加する外部モデルチャネル（例: SDK の outerProviders）。チャネルの重ね合わせに
   * 対応する resolver でのみ有効で、それ以外は無視する。チャネル側カタログのキャッシュ方針は resolver 内部で管理する。
   */
  readonly outerProviders?: readonly string[];
}

// 【補足】モデルの検索（key 指定の 1 件取得）と一覧取得を提供する。どちらも Promise を返す非同期 API
// （Java の CompletableFuture 相当で、呼び出し側は await で結果を待つ）。
export interface ModelResolver {
  // 【補足】key に一致するモデルを返す。見つからなければ undefined（例外ではない）。
  getModel(key: string): Promise<Model | undefined>;

  listModels(options?: ModelListOptions): Promise<Model[]>;
}
