/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出站リクエストの宛先端点を「解決（resolve）」するインターフェースを定義する。
// 実装は packages/harness/core/src/provider/impl/customProviderConfig.ts の CustomProviderConfig.resolve()
// （設定の baseUrl を返す静的解決）と、provider/custom/request.ts の ABSOLUTE_URL_ONLY（常に undefined）。
// 呼び出し元は pipeline/valve/endpointValve.ts の EndpointValve.invoke()。
// `import type` は型だけを読み込む ESM 構文で、コンパイル後の JS には残らない（Java の import と違い実行時依存を作らない）。
import type { Endpoint, EndpointSource, EndpointType } from './endpoint.js';

/** 一次端点尝试的反馈参数。 （1 回の端点試行の結果フィードバック用パラメーター。） */
export interface EndpointReportOptions {
  /** failure 仅指线路失败，不包括业务拒绝或取消。 （failure は回線（ネットワーク経路）の失敗のみを指し、業務上の拒否（HTTP エラー応答）やキャンセルは含まない。） */
  readonly outcome: 'success' | 'failure';
}

/** 一次出站请求的目标端点：具体端点加上来自哪条解析链与尝试反馈。 （1 回の出站リクエストの宛先端点：具体的な端点に、どの解決チェーン由来かと試行結果のフィードバック関数を加えたもの。） */
export interface ResolvedEndpoint extends Endpoint {
  readonly source: EndpointSource;
  // 【補足】送信の成否を解決側へ通知するコールバック。EndpointValve が送信後に必ず 1 回呼ぶ。
  // 複数端点から選ぶ実装なら健全性スコアの更新に使える想定（Custom Provider では失敗時に警告ログを出すだけ）。
  readonly report: (options: EndpointReportOptions) => void;
}

/** 解析一次出站请求的目标端点。键是品牌化的端点类型标签  （1 回の出站リクエストの宛先端点を解決する。キーはブランド型の端点種別ラベル。undefined は解決不能を意味する。） */
export interface EndpointResolver {
  resolve(endpointType: EndpointType): Promise<ResolvedEndpoint | undefined>;
}
