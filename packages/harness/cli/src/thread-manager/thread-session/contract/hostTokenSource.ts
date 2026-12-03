/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 唯一注入缝：宿主令牌来源。
 *
 * 令牌要按需向上游索取，而索取是 wire 行为，所以本模块只声明「我需要一个令牌来源」，
 * 由宿主提供实现。「需要按需取令牌」是登录态语义，属于本模块；「怎么向上游发这个请求」
 * 是协议，属于宿主。因此字段一律是产品形状（camelCase），蛇形 wire 键的翻译留在宿主
 * 实现里。threadManager 不得反向 import 宿主的反向请求声明。
 *
 * 日本語
 * 唯一の注入ポイント（injection seam）: ホストのトークン供給元。
 *
 * トークンは必要に応じて上流から取得する必要があり、その取得は wire 上の振る舞いなので、
 * 本モジュールは「トークン供給元が必要だ」と宣言するだけで、実装はホストが提供する。
 * 「必要に応じてトークンを取る」はログイン状態の意味論なので本モジュールに属し、
 * 「上流へどうリクエストを送るか」はプロトコルなのでホストに属する。そのため
 * フィールドはすべてプロダクト側の形（camelCase）にし、スネークケースの wire キーへの
 * 変換はホスト実装に残す。threadManager がホストの逆方向リクエスト宣言を逆に import
 * してはならない。
 *
 * 【補足】このファイルの役割: 依存性逆転（DIP）のためのインターフェース定義のみ。
 * Java でいえば interface だけを置いたパッケージで、実装クラスはホスト（SDK/daemon 接続層）側にある。
 * 「逆方向リクエスト」とは CLI → ホスト方向に送る control_request のこと。
 */

/** 宿主发回的令牌（产品形状；wire 的蛇形 expires_at 由宿主实现翻译）。 （ホストから返るトークン。プロダクト側の形で、wire のスネークケース expires_at はホスト実装が変換する。） */
export interface ThreadHostToken {
  readonly token: string;
  readonly expiresAt?: number;
}

/** 取令牌的原因。策略侧的 'expiring'（到期前主动重拉）由本模块归一成 'initial'。 （トークン取得の理由。ポリシー側の 'expiring'（期限前の能動的な再取得）は本モジュールで 'initial' に正規化する。） */
export type ThreadHostTokenReason = 'initial' | 'unauthorized';

// 【補足】ホストが実装するトークン供給元。
// - fetchJobToken: ジョブ（セッション）用トークン。sessionId は任意。
// - fetchServiceAccountToken: 指定スコープを持つサービスアカウント用トークン。
// どちらも AbortSignal（中断シグナル）を受け取り、セッション終了時などに待機を打ち切れる。
// reason='unauthorized' は 401 などで失効が判明した際の再取得を表す【推測】。
export interface ThreadHostTokenSource {
  fetchJobToken(
    params: { reason: ThreadHostTokenReason; sessionId?: string },
    options?: { signal?: AbortSignal },
  ): Promise<ThreadHostToken>;
  fetchServiceAccountToken(
    params: {
      reason: ThreadHostTokenReason;
      requiredScopes: readonly string[];
    },
    options?: { signal?: AbortSignal },
  ): Promise<ThreadHostToken>;
}
