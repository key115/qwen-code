/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 推理面就绪：先由宿主准备身份，再由宿主完成会话 Config 的推理绑定与模型目录归一。
 * ThreadManager 只负责去重与会话时序；凭据、端点、模型归一都是宿主逻辑，经
 * `ThreadHostRequests.ensureAuthReady` / `prepareInference` 注入；基础 ACP 不需要
 * 认证时两者都可省略。
 *
 * 日本語
 * 推論面の準備完了（readiness）: まずホストが認証情報（identity）を準備し、次にホストが
 * セッションの Config への推論のバインドとモデルカタログの正規化を行う。ThreadManager が担うのは
 * 重複排除とセッション内の時系列だけで、認証情報・エンドポイント・モデル正規化はすべてホスト側の
 * ロジックであり、`ThreadHostRequests.ensureAuthReady` / `prepareInference` を通じて注入される。
 * 基本的な ACP で認証が不要な場合は、どちらも省略できる。
 */
// 【補足】このファイルの役割: 最初のプロンプトを処理する前に「モデルを呼べる状態」にする処理を
// 1 回だけ実行するための仕組み（createInferenceReadiness）を提供する。
// - 呼び出し元: thread-session/threadSession.ts のコンストラクタ付近で createInferenceReadiness() を作り、
//   initialize 要求や最初のターンの前に ensure() を await する。
// - 実際の認証・モデル解決は ThreadHostRequests（contract/hostContext.ts）経由でホストが実装する。

import { runLogger, type AuthType, type Config } from '@qwen-code/core';
import type { LoadedSettings } from '../../../config/settings.js';
import type { ThreadInferencePreparation } from '../contract/hostContext.js';
import type { SessionPhaseLog } from '../phase-log/sessionPhaseLog.js';

export interface InferenceReadinessContext {
  readonly sessionId: string;
  /** 会话级中止信号；宿主准备挂它，会话关闭时立刻收手。 （セッション単位の中断シグナル。ホストの準備処理に渡し、セッションが閉じたらすぐ打ち切らせる。） */
  readonly signal: AbortSignal;
  /** 宿主提供的身份准备入口。 （ホストが提供する認証情報の準備の入口。） */
  readonly ensureAuthReady?: () => Promise<void>;
  /** 宿主提供的推理准备入口：refreshAuth、模型目录与归一都由宿主完成。 （ホストが提供する推論準備の入口: refreshAuth、モデルカタログ、正規化はすべてホストが行う。） */
  readonly prepareInference?: (
    input: ThreadInferencePreparation,
  ) => Promise<void>;
  /** 宿主已确立的认证类型；缺省从会话 settings 推导后交给宿主。 （ホストが確定済みの認証タイプ。省略時はセッションの settings から推定してホストに渡す。） */
  readonly authType?: AuthType;
  /** Config 在 `start()` 之后才存在，因此用 getter 读当前值。 （Config は `start()` の後でないと存在しないので、getter で現在値を読む。） */
  readonly getConfig: () => Config;
  readonly getSettings: () => LoadedSettings;
  /** Host 是否声明了 catalog-ready initialize。 （ホストが catalog-ready な initialize を宣言しているか。） */
  readonly isCatalogReadyInitializeEnabled: () => boolean;
  readonly getPhaseLog: () => SessionPhaseLog;
}

export interface InferenceReadiness {
  /**
   * 幂等：initialize 与首轮 prompt 可能并发触达，合并成一次；失败时清空记账以便重试。
   *
   * 日本語
   * 冪等（idempotent）: initialize と最初のターンのプロンプトが同時に到達しうるので、1 回の実行に
   * まとめる。失敗した時は記録を消して、再試行できるようにする。
   */
  ensure(): Promise<void>;
}

export function createInferenceReadiness(
  context: InferenceReadinessContext,
): InferenceReadiness {
  const { sessionId, signal, getConfig, getSettings } = context;
  // 【補足】readyPromise は実行中/完了済みの準備処理を共有するためのメモ化（memoization）用の変数。
  // 同時に ensure() が呼ばれても、同じ Promise を await するだけなので ready() は 1 回しか走らない。
  let readyPromise: Promise<void> | null = null;

  // 【補足】ready() は 2 段階: (1) 認証情報の準備（ensureAuthReady）→ (2) 推論の準備（prepareInference）。
  // phaseLog.phase() は各段階の所要時間などをセッションのフェーズログ（phase-log/sessionPhaseLog.ts）に記録する。
  // 第 1・第 2 引数の中国語文字列はログ用のフェーズ名と説明（実行時の値なので変更しない）。
  async function ready(): Promise<void> {
    const phaseLog = context.getPhaseLog();

    await phaseLog.phase(
      '身份准备',
      '宿主负责凭据来源与按需落地；ThreadManager 只等待结算',
      async () => {
        await context.ensureAuthReady?.();
      },
    );

    const prepareInference = context.prepareInference;
    if (prepareInference) {
      await phaseLog.phase(
        '推理就绪',
        '宿主刷新会话 Config 的推理身份、等待模型目录并归一模型',
        () =>
          prepareInference({
            config: getConfig(),
            selectedAuthType:
              context.authType ??
              getSettings().merged.security.auth.selectedType,
            catalogReadyInitialize: context.isCatalogReadyInitializeEnabled(),
            signal,
          }),
      );
    } else {
      runLogger.debug(
        '[thread-session] host did not provide inference preparation; continuing without it',
        { sessionId },
      );
    }
  }

  return {
    // 【補足】`??=` で初回だけ ready() を開始する。失敗時は readyPromise を null に戻してから
    // エラーを再送出するので、次の ensure() 呼び出しで再試行される（失敗結果をキャッシュしない）。
    async ensure(): Promise<void> {
      readyPromise ??= ready().catch((error) => {
        readyPromise = null;
        throw error;
      });
      await readyPromise;
    },
  };
}
