package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.Set;
import java.util.regex.Pattern;

/**
 * The Harness 409 codes that heal on their own: a fenced predecessor's
 * writer lease lapses, a busy or briefly unavailable Workspace frees up,
 * a closing Session finishes, a full cold-open admission slot frees up.
 * A public route crosses them as the retryable 503, never as a conflict
 * a client reads as final.
 *
 * <p>{@code hosted_session_blocked} is deliberately excluded: a recovery
 * block can lift, but the cleanup-blocked paths may never do so, so a
 * retry cannot be promised. The scanner still re-drives this code after a
 * refused fire; the public route does not promise the same.
 * {@code hosted_session_teardown_blocked} is excluded for the same
 * reason: an uncertain teardown only an operator or the lifecycle
 * authority reconciles is a refusal, not a wait. Every other 409 stays
 * a conflict for the same reason.
 *
 * 日本語
 * 時間の経過で解消しうる Harness の 409 コード。失効扱いになった前任の書き手のリース切れ、使用中または
 * 一時的に利用不能な Workspace の解放、クローズ中の Session の終了、満杯だったコールドオープン受付枠の
 * 解放が該当する。公開ルートでは、クライアントが最終的な競合と解釈しないよう再試行可能な 503 として返す。
 *
 * <p>{@code hosted_session_blocked} は対象外。復旧ブロックは解消しうるが、
 * 後処理によるブロックは解消しないこともあり、再試行を保証できない。発火が拒否された場合はスキャナーが
 * 再処理するものの、公開ルートはそれを保証しない。
 * {@code hosted_session_teardown_blocked} も同じ理由で対象外。解体結果が不明で
 * 運用者またはライフサイクル管理元の照合を要するときは、待機を促さず拒否する。その他の 409 も同様に競合のまま返す。
 */
public final class HarnessConflictCodes {
    private static final Set<String> TRANSIENT = Set.of(
            "managed_session_writer_conflict", "workspace_busy",
            "workspace_unavailable", "hosted_session_closing",
            "hosted_session_open_busy");

    public static boolean isTransient(String code) {
        return code != null && TRANSIENT.contains(code);
    }

    // Tolerates whitespace around the colon and still matches a body
    // truncated mid-JSON, where a full parse would fail. Error codes are
    // plain identifiers, so the value never carries an escaped quote.
    //
    // 日本語
    // コロンの前後の空白を許し、途中で切れて完全には解析で
    // きない JSON にも一致する。エラーコードは単純な識別子なので、
    // 値にエスケープされた引用符は現れない。
    private static final Pattern BODY_CODE = Pattern.compile(
            "\"code\"\\s*:\\s*\"([^\"]*)\"");

    /** The first {@code code} field named in a Harness error body, or null. （Harness のエラー本体に最初に現れる {@code code} フィールド。なければ null。） */
    public static String bodyCode(String body) {
        if (body == null) {
            return null;
        }
        var matcher = BODY_CODE.matcher(body);
        return matcher.find() ? matcher.group(1) : null;
    }

    private HarnessConflictCodes() {
    }
}
