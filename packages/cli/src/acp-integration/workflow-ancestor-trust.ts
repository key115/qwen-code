/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー（workflow）定義ファイルを、作業ディレクトリの「祖先ディレクトリ」
// から読み込んでよいか（信頼してよいか）を、親プロセス（ACP クライアント／ホスト側）に問い合わせる
// WorkflowAncestorTrustProvider を作る。
// - 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts。管理された親（managed parent）配下で
//   legacy 実行エンジンを使うセッションのとき、この関数で作ったプロバイダーを loadCliConfig() 経由で Config に渡す。
// - プロバイダーの型: packages/core/src/config/config.ts の WorkflowAncestorTrustProvider
//   （祖先ディレクトリ配列と正規化済みターゲットディレクトリを受け取り、各ディレクトリの信頼可否 boolean[] を返す）。
// 安全側に倒す設計（fail-closed）で、少しでも怪しい状況では全ディレクトリを「信頼しない」として返す。

import type { WorkflowAncestorTrustProvider } from '@qwen-code/qwen-code-core/config/config.js';
import {
  WORKFLOW_ANCESTOR_TRUST_METHOD,
  isWorkflowAncestorTrustResponse,
  parseWorkflowAncestorTrustRequest,
} from '@qwen-code/acp-bridge/workflowAncestorTrust';

// 【補足】親への問い合わせのタイムアウト（ミリ秒）。応答が無ければ空オブジェクト扱い → 検証失敗 → 全拒否となる。
export const WORKFLOW_ANCESTOR_TRUST_TIMEOUT_MS = 2000;

// 【補足】引数:
// - connection: 親への ACP 拡張メソッド呼び出し（extMethod）だけを持つ接続。テストで差し替えやすいよう最小の構造的型にしている
//   （TypeScript は構造的型付けなので、Java のように特定インターフェースを implements していなくても形が合えば渡せる）。
// - options.isParentTrusted: 親が信頼済みで接続中かつシャットダウン中でないか
// - options.getSessionId: 現在のセッション ID（未確定なら undefined）
// - options.getCwdState: 現在の作業ディレクトリ（realpath 済み）と cwd 変更の世代番号 epoch
// 戻り値は非同期関数（クロージャ）で、Config が祖先ディレクトリの信頼判定をしたいときに呼ぶ。
export function createParentWorkflowAncestorTrustProvider(
  connection: {
    extMethod(
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
  },
  options: {
    readonly isParentTrusted: () => boolean;
    readonly getSessionId: () => string | undefined;
    readonly getCwdState: () =>
      | { readonly canonicalTargetDir: string; readonly epoch: number }
      | undefined;
  },
): WorkflowAncestorTrustProvider {
  return async (ancestorDirs, canonicalTargetDir) => {
    // 【補足】全ディレクトリを「信頼しない」とする結果を作るヘルパー（fail-closed の戻り値）。
    const denied = () => ancestorDirs.map(() => false);
    const sessionId = options.getSessionId();
    const cwdState = options.getCwdState();
    // 【補足】事前チェック。親が信頼されていない／セッション未確定／cwd 不明／問い合わせ対象が現在の cwd と
    // 異なる／epoch が奇数、のいずれかなら即拒否する。
    // epoch は acpAgent.ts の cwd 変更処理で、開始時に +1（奇数＝変更中）、終了時に +2（偶数＝安定）される。
    // つまり奇数のときは cwd 変更の途中なので、どのディレクトリについての判定か確定できず拒否する。
    if (
      !options.isParentTrusted() ||
      !sessionId ||
      !cwdState ||
      cwdState.canonicalTargetDir !== canonicalTargetDir ||
      cwdState.epoch % 2 !== 0
    )
      return denied();
    const { epoch } = cwdState;
    const request = parseWorkflowAncestorTrustRequest({
      v: 1,
      sessionId,
      canonicalTargetDir,
      ancestorDirs: [...ancestorDirs],
    });
    // 【補足】リクエストの形式検証（acp-bridge 側のパーサー）に失敗したら拒否。祖先が 0 件なら問い合わせ不要。
    if (!request) return denied();
    if (ancestorDirs.length === 0) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 【補足】Promise.race で「親の応答」と「タイムアウト（空オブジェクトで resolve）」を競争させる。
      // タイムアウト側は reject ではなく {} で resolve するので、下の応答検証で不正応答として拒否される。
      const response = await Promise.race([
        connection.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, { ...request }),
        new Promise<Record<string, unknown>>((resolve) => {
          timer = setTimeout(
            () => resolve({}),
            WORKFLOW_ANCESTOR_TRUST_TIMEOUT_MS,
          );
        }),
      ]);
      // 【補足】await の間に状態が変わっていないか再確認する（TOCTOU 対策）。
      // 問い合わせ中に親の信頼が失われた、セッションが切り替わった、cwd や epoch が変わった、
      // あるいは応答の形式・件数が要求と一致しない場合は、古い判定を使わず拒否する。
      const currentCwdState = options.getCwdState();
      if (
        !options.isParentTrusted() ||
        options.getSessionId() !== sessionId ||
        currentCwdState?.canonicalTargetDir !== canonicalTargetDir ||
        currentCwdState?.epoch !== epoch ||
        !isWorkflowAncestorTrustResponse(response, ancestorDirs.length)
      ) {
        return denied();
      }
      return response.trusted;
    } catch {
      // 【補足】親への呼び出しが例外になった場合も拒否（fail-closed）。
      return denied();
    } finally {
      // 【補足】応答が先に来た場合でもタイマーを確実に解除し、不要なタイマーがイベントループに残らないようにする。
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}
