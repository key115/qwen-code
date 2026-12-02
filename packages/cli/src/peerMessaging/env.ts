/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The environment contract between a session and the processes it spawns.
 *
 * Kept in its own leaf module — no core imports — so the startup path can
 * scrub an inherited pair before anything is spawned without paying for the
 * messaging stack it would otherwise pull in.
 *
 * 日本語
 * セッションと、そのセッションが起動する子プロセスとの間の「環境変数による取り決め」。
 *
 * core を一切 import しない末端（leaf）モジュールとして独立させてある。これにより
 * 起動処理は、何かを spawn する前に継承された変数ペアを消去でき、その際に
 * メッセージング機能一式を読み込むコストを払わずに済む。
 *
 * 【補足】このファイルの役割: 子プロセス向け環境変数名の定義と、親から継承した値の消去。
 * clearInheritedPeerMessagingEnv() は packages/cli/src/cli.ts と packages/cli/src/llm.tsx の起動処理、
 * および peer-messaging.ts（PeerMessaging.start のバインド前と、inbox を閉じるとき）から呼ばれる。
 */

/**
 * Where child processes of this session find its inbox, so a script or
 * hook it runs can inject a message back into it (through the same
 * inbound gate as any peer). Cleared when the inbox closes.
 *
 * The token is the session's *child* token, not the one it publishes for
 * peers: it goes nowhere but this environment, so a connection presenting
 * it is known to come from a process the session started, and the gate
 * treats such a message as the session's own rather than as another
 * session's.
 *
 * 日本語
 * このセッションの子プロセスが、このセッションの受信箱（inbox）の場所を知るための変数。
 * これにより、セッションが実行したスクリプトやフック（hook）が、（他の peer と同じ
 * 受信ゲートを通って）メッセージをセッションへ注入し返せる。inbox が閉じると消去される。
 *
 * トークンは peer 向けに公開しているものではなく、セッションの「子プロセス用（child）」トークン。
 * この環境変数以外には一切渡らないため、このトークンを提示した接続は「セッション自身が起動した
 * プロセス」から来たと判断でき、ゲートはそのメッセージを別セッションからではなく
 * セッション自身のものとして扱う。
 */
export const MESSAGING_SOCKET_ENV = 'QWEN_CODE_MESSAGING_SOCKET';
export const MESSAGING_TOKEN_ENV = 'QWEN_CODE_MESSAGING_TOKEN';

/**
 * Drop an inherited address/token pair.
 *
 * These two variables name one capability: the address a child connects to
 * and the token that authenticates it there. A process that inherits them
 * from an ancestor session but binds no inbox of its own would otherwise
 * pass the ancestor's capability straight down to its own children — a hook
 * following the documented injection pattern would then authenticate to the
 * ancestor's inbox and, under the default policy, land its message in the
 * wrong session's context while reporting success.
 *
 * Called once at startup, before anything is spawned. A session that does
 * bind its own inbox re-exports its own pair on the success path
 * ({@link PeerMessaging.start}), so the scrub only ever removes a pair this
 * process has no right to hand on.
 *
 * 日本語
 * 親から継承したアドレス/トークンのペアを捨てる。
 *
 * この 2 つの変数は 1 つの権限（capability）を表す: 子が接続するアドレスと、そこで認証に使う
 * トークン。祖先セッションからこれらを継承したが自前の inbox をバインドしないプロセスは、
 * 放っておくと祖先の権限をそのまま自分の子へ渡してしまう。すると、ドキュメントどおりの
 * 注入パターンに従ったフックが祖先の inbox に認証してしまい、既定ポリシーのもとでは
 * 「成功」と報告しながら別セッションのコンテキストにメッセージを紛れ込ませることになる。
 *
 * 起動時に何かを spawn する前に 1 回だけ呼ぶ。自前の inbox をバインドできたセッションは
 * 成功パス（{@link PeerMessaging.start}）で自分のペアを再 export するので、この消去が
 * 取り除くのは「このプロセスが引き渡す権利を持たないペア」だけである。
 *
 * 【補足】process.env のプロパティを delete すると、以降 spawn される子プロセスの環境からも消える
 * （Node.js の child_process は既定で process.env を引き継ぐため）。
 */
export function clearInheritedPeerMessagingEnv(): void {
  delete process.env[MESSAGING_SOCKET_ENV];
  delete process.env[MESSAGING_TOKEN_ENV];
}
