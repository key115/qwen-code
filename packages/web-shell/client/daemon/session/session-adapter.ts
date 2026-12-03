/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CreateStandaloneSessionOptions,
  DaemonClient,
  DaemonClientOptions,
  DaemonSessionClient,
  PromptRequest,
  RestoreStandaloneSessionRequest,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: Web Shell を別アプリに埋め込む（embedded）ホストが、
// スタンドアロンセッションの生成・復元・プロンプト送信を差し替えるためのアダプター
// インターフェース定義。WorkspaceSessionProvider.tsx や daemon/workspace/types.ts の props 経由で
// 渡され、daemon/session/actions.ts がアダプターがあればそちらを、無ければ SDK 既定の処理を使う。
// 【補足】`typeof DaemonClient` は「クラスのインスタンス型」ではなく「クラス（コンストラクタ）自体」の型。
// ホストが SDK を import しなくても new できるよう、クラスそのものを引数で渡している。

/**
 * Standalone session integration for an embedded WebShell.
 *
 * The client returned by `createClient` supplies capabilities and branding.
 * Custom subscriptions should call `opts.onEventStreamReady?.()` once ready
 * to deliver session events so the first prompt can be submitted on an idle stream.
 *
 * The host supplies admitted user messages through live events and restored
 * history. WebShell records local submission failures for recovery.
 * Continuations and other actions use the returned session client directly.
 *
 * 日本語
 * 埋め込み WebShell 向けのスタンドアロンセッション連携。
 *
 * `createClient` が返すクライアントが、機能情報（capabilities）とブランディングを提供する。
 * 独自のイベント購読（subscription）を実装する場合は、セッションイベントを配信できる状態に
 * なった時点で `opts.onEventStreamReady?.()` を 1 回呼ぶこと。これにより、アイドル状態の
 * ストリーム上でも最初のプロンプトを送信できるようになる。
 *
 * 受理（admit）されたユーザーメッセージは、ホストがライブイベントと復元済み履歴を通じて供給する。
 * WebShell はローカルでの送信失敗を復旧用に記録する。
 * 継続（continuation）やその他の操作は、返されたセッションクライアントを直接使う。
 */
export interface WebShellSessionAdapter {
  createClient(
    options: DaemonClientOptions,
    Client: typeof DaemonClient,
  ): DaemonClient;
  /** Apply and verify any startup configuration before returning the client. （クライアントを返す前に、起動時の設定を適用・検証すること。） */
  create(
    client: DaemonClient,
    options: CreateStandaloneSessionOptions,
    SessionClient: typeof DaemonSessionClient,
  ): Promise<DaemonSessionClient>;
  // 【補足】既存セッション sessionId をデーモン上で復元（ロード）してクライアントを返す。
  // clientId は既存の接続識別子を引き継ぐ場合に渡す。
  load(
    client: DaemonClient,
    sessionId: string,
    options: RestoreStandaloneSessionRequest,
    clientId: string | undefined,
    SessionClient: typeof DaemonSessionClient,
  ): Promise<DaemonSessionClient>;
  /** Return the admitted prompt ID. Settle `completion` after the final transcript events or on stream failure. （受理されたプロンプト ID を返す。`completion` は最後のトランスクリプトイベント受信後、またはストリーム失敗時に確定（resolve/reject）させること。） */
  submitPrompt(
    session: DaemonSessionClient,
    request: PromptRequest,
    signal?: AbortSignal,
  ): Promise<{ promptId: string; completion: Promise<void> }>;
}
