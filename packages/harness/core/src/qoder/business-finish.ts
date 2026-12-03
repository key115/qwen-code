/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BusinessInfo } from './business-info.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: 「業務（business）＝課金・計上の単位となる 1 回の処理」が終わったことを
// 製品側の結算バックエンドへ報告するための差し込み口（フック）。core 自身は送信処理を持たず、
// 製品側が setBusinessFinishReporter() で報告関数を登録したときだけ報告する（Strategy パターン的な依存性逆転）。
// 呼び出し元: packages/harness/core/src/event-bus/conversation/conversation-handler.ts の reportBusinessFinish(...)。
// 登録関数は packages/harness/core/src/index.ts から公開されている。

/** 一次业务结束事件；上报目标是产品后端的职责，core 不持有出站实现。 （1 回分の業務終了イベント。報告先を決めるのは製品側バックエンドの責務で、core は送信の実装を持たない。） */
export interface ReportBusinessFinishParams {
  sessionId: string;
  businessInfo: Readonly<BusinessInfo>;
}

/** 产品侧实现：把业务结束事件送到自己的结算后端。 （製品側が実装する関数: 業務終了イベントを自社の結算バックエンドへ送る。） */
// 【補足】関数型エイリアス。Java の関数型インターフェース（Function<T, CompletableFuture<Void>> など）に相当する。
export type BusinessFinishReporter = (
  params: ReportBusinessFinishParams,
) => Promise<void>;

// 【補足】モジュールスコープの変数＝プロセス内で 1 つだけの登録先（Java の static フィールドに近い）。
let reporter: BusinessFinishReporter | undefined;

/**
 * 注册产品侧上报实现，返回注销函数。
 *
 * core 只保留调用点；未注册时上报静默跳过，开源构建因此不依赖任何
 * 结算后端，也不需要端点、凭据或签名上下文。
 *
 * 日本語
 * 製品側の報告実装を登録し、登録解除用の関数を返す。
 *
 * core は呼び出し箇所だけを持つ。未登録なら報告は黙ってスキップされるので、オープンソース版のビルドは
 * どの結算バックエンドにも依存せず、エンドポイント・資格情報・署名コンテキストも不要になる。
 * 【補足】解除関数は「現在の登録が自分のときだけ」消す。後から別の reporter が登録されていた場合に誤って消さないため。
 */
export function setBusinessFinishReporter(
  next: BusinessFinishReporter | undefined,
): () => void {
  reporter = next;
  return () => {
    if (reporter === next) reporter = undefined;
  };
}

// 【補足】業務終了を報告する。業務 ID が空なら報告対象外（debug ログ）、reporter 未登録なら警告ログを出してスキップする。
export async function reportBusinessFinish(
  params: ReportBusinessFinishParams,
): Promise<void> {
  if (!params.businessInfo.id) {
    runLogger.debug(
      '[BusinessFinish] Skipped report because business id is empty',
    );
    return;
  }
  if (!reporter) {
    runLogger.warn('[BusinessFinish] Skipped report: no reporter registered');
    return;
  }
  await reporter(params);
}
