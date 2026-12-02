package com.alibaba.qwen.code.daemon;

/**
 * Thrown when the Hosted Harness definitively refuses a prompt submission
 * with HTTP 409. The route's 409 vocabulary is wider than a turn conflict —
 * see {@link #getCode()}, which is {@code null} when the response body
 * carried no recognisable code. The wire shape extends {@link
 * DaemonHttpException} so a consumer that matches {@code catch
 * (DaemonHttpException)} still reads the status and the peer's response
 * body (including the machine-readable {@code code} field through
 * {@link #getErrorCode()}); {@link DaemonSessionClient}'s local veto is the
 * only producer that carries no status, and {@link HostedHarnessClient}
 * vetoes a second prompt identity with a bare {@link DaemonException}.
 *
 * 日本語
 * Hosted Harness が HTTP 409 でプロンプト送信を明示的に拒否した
 * ときの例外。ルートが 409 で返す理由はターンの競合以外にもある。
 * 理由は {@link #getCode()} で取得でき、応答本文に識別できるコードが
 * なければ {@code null} となる。通信上の応答を表すこの例外は {@link
 * DaemonHttpException} を継承するので、利用側は {@code catch
 * (DaemonHttpException)} でもステータスと相手の応答本文を取得できる。本文の
 * 機械可読な {@code code} フィールドは {@link #getErrorCode()} から読める。
 * この例外にステータスが付かないのは {@link DaemonSessionClient} がローカルで
 * 拒否した場合だけである。{@link HostedHarnessClient} が別の識別情報を持つ 2 つ目の
 * プロンプトを拒否するときは、基底の {@link DaemonException} を送出する。
 */
public final class PromptAlreadyActiveException extends DaemonHttpException {
    private final String code;

    PromptAlreadyActiveException() {
        super("DaemonSessionClient permits only one local prompt at a time");
        this.code = null;
    }

    PromptAlreadyActiveException(String operation, int statusCode,
            String responseBody, String code) {
        super(operation, statusCode, responseBody);
        this.code = code;
    }

    public String getCode() {
        return code;
    }
}
