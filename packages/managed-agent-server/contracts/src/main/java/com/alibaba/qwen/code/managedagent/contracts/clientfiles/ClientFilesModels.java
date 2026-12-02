package com.alibaba.qwen.code.managedagent.contracts.clientfiles;

/**
 * Ephemeral client filesystem registration values. Bindings and queued
 * requests are session-scoped relay state; client file content is forwarded
 * opaquely and never enters the session journal or public events.
 *
 * 日本語
 * クライアントのファイルシステムの一時的な登録情報。紐付けとキュー内の要求は Session 単位の中継状態である。
 * クライアントファイルの内容は解釈せず転送し、セッションジャーナルや公開イベントには書き込まない。
 */
public final class ClientFilesModels {
    public static final String STATE_ACTIVE = "active";
    public static final String STATE_CLOSED = "closed";
    public static final String REQUEST_QUEUED = "queued";
    public static final String REQUEST_ANSWERED = "answered";
    public static final String REQUEST_FAILED = "failed";
    public static final String REQUEST_EXPIRED = "expired";
    public static final String ERROR_OFFLINE = "client_files_offline";

    public record Binding(String tenantId, String sessionId, String actorId, long generation,
            String state, String serverId, String tokenHash, long expiresAt,
            long createdAt, long modifiedAt, String connectionId) {
        public boolean active() {
            return STATE_ACTIVE.equals(state);
        }
    }

    /**
     * The new binding plus the binding it atomically replaced (null for a first
     * registration). Compensation must restore the snapshot captured inside the
     * locked register, not one read earlier outside it, which a concurrent
     * registration may already have replaced.
     *
     * 日本語
     * 新しい紐付けと、それが不可分に置き換えた以前の紐付け（初回登録は null）。補償処理ではロックを取って登録した際の
     * スナップショットを戻す。ロックの外で先に読んだ値は、並行する登録によりすでに置き換わった可能性がある。
     */
    public record RegisterOutcome(Binding binding, Binding previous) {}

    public record QueuedRequest(String requestId, long bindingGeneration, String payloadJson,
            String state, String responseJson, String errorCode, long expiresAt,
            long createdAt, long modifiedAt) {}

    /** The one-time registration answer; the token is shown once, never stored. （初回だけ返す登録応答。トークンの表示は 1 回限りで、保存しない。） */
    public record Registration(String serverId, long generation, String token, long expiresAt,
            int toolCount, String connectionId) {
        @Override
        public String toString() {
            // The token is a one-time credential: the generated record toString
            // would print it into any log or error that includes the registration.
            //
            // 日本語
            // トークンは 1 回限りの認証情報である。自動生成のレコードの toString を使うと、
            // 登録情報を含むログやエラーにトークンも出力されてしまう。
            return "Registration[serverId=" + serverId + ", generation=" + generation
                    + ", token=<redacted>, expiresAt=" + expiresAt
                    + ", toolCount=" + toolCount + ", connectionId=" + connectionId + "]";
        }
    }

    /**
     * Browser-facing registration ack. The relay token is the only admission on
     * the internal MCP leg and is dispatched server-to-harness inside
     * {@code register}; the browser never reads it, so the HTTP answer projects
     * the correlation fields without the credential rather than serializing the
     * credential-bearing {@link Registration} into every body-capturing surface.
     *
     * 日本語
     * ブラウザー向けの登録完了応答。中継トークンは内部 MCP 経路での唯一の認証情報で、{@code register}
     * 内でサーバーから Harness に送る。ブラウザーは使わないため、HTTP 応答には照合用フィールドだけを含める。
     * 認証情報を持つ {@link Registration} を、本文を記録し得る各所にシリアライズしない。
     */
    public record RegistrationAck(String serverId, long generation, long expiresAt,
            int toolCount, String connectionId) {}

    /**
     * Binding summary without the credential. The connection identity is the
     * fence for the downlink and settlement, so {@code generation} and
     * {@code connectionId} are echoed only when the caller proved it already
     * knows the identity ({@code owned}); a merely readable session must not
     * hand a second tab the input it needs to take over the owner's downlink.
     * When not owned they are {@code 0} / {@code null}.
     *
     * 日本語
     * 認証情報を除いた紐付けの概要。下り接続と結果の確定を接続識別情報で保護するので、{@code generation} と
     * {@code connectionId} を返すのは呼び出し元がその識別情報を知っていると
     * 証明した場合（{@code owned}）だけとする。セッションの読み取り権限しかない別タブには、所有者の下り接続の
     * 引き継ぎに使う入力を渡さない。所有していない場合はそれぞれ {@code 0} と {@code null} を返す。
     */
    public record Status(String serverId, long generation, String state, long expiresAt,
            String connectionId, boolean owned) {}

    public record RegisterRequest(String sessionId, String connectionId) {}

    public record UnregisterRequest(String sessionId, String connectionId) {}

    public record StatusRequest(String sessionId, String connectionId) {}

    public record StreamRequest(String sessionId, long generation, String connectionId) {}

    public record RespondRequest(String sessionId, long generation, String connectionId,
            String rpcRequestId, String responseJson, String errorCode) {}

    private ClientFilesModels() {}
}
