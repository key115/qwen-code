package com.alibaba.qwen.code.daemon;

/**
 * A lifecycle settle that the Hosted Harness answered but Java could not
 * process — the response body failed to decode, or the receipt's identity
 * did not match the request. The settle DID reach the Harness, so callers
 * must not treat a later failure of the same attempt as "the settle never
 * happened". Distinct from the pre-send protocol refusal, which throws
 * {@link DaemonProtocolException} before any request left the process.
 *
 * 日本語
 * Hosted Harness がライフサイクルの確定要求に応答したが、Java 側で
 * 処理できなかった。応答本文のデコードに失敗したか、受領情報の
 * 識別情報が要求と一致しなかった。確定要求は Harness に到達して
 * いるので、同じ試行が後で失敗しても「確定処理が行われなかった」と
 * 解釈してはならない。送信前のプロトコル拒否の場合は、要求が
 * プロセスを出る前に {@link DaemonProtocolException} が送出される。
 */
public class HostedHarnessSettleAnsweredException extends DaemonException {
    public HostedHarnessSettleAnsweredException(String message,
            Throwable cause) {
        super(message, cause);
    }
}
