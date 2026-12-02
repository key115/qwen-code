package com.alibaba.qwen.code.managedagent.contracts.harness;

/**
 * The Hosted Harness refused a takeover load with a typed, terminal reason:
 * the parked Turn's durable state is not one a replacement generation can
 * continue. Distinct from the retriable
 * {@code hosted_turn_recovery_required} — retrying will never change a
 * decline, so the coordinator ends the Turn instead of parking it forever.
 *
 * 日本語
 * Hosted Harness が、引き継ぎ読み込みを種別の分かる確定理由で拒否したことを示す。保留中の Turn の
 * 永続状態を代替世代で続行できない場合である。再試行可能な {@code hosted_turn_recovery_required} とは異なり、
 * 再試行で結果は変わらないため、コーディネーターは無期限に保留せず Turn を終了する。
 */
public final class HostedHarnessRecoveryDeclinedException
        extends RuntimeException {
    public static final String CODE = "hosted_turn_recovery_declined";
    /**
     * #17260: the Session's own shape cannot be opened by this Harness at
     * all (a public-child Session under a topology without public child
     * agents). Unlike the journal-state declines, no settlement route can
     * pay on this Harness, so the coordinator abandons the recovery on the
     * first drive instead of parking a cancellation for retries that can
     * never succeed.
     *
     * 日本語
     * #17260：公開の子エージェントがない構成の Harness で公開の子 Session を開こうとする場合など、
     * Session 自身の形式に対応していない。ジャーナル状態による拒否と異なり、この Harness には
     * 確定可能な経路がないため、成功の見込みがないキャンセルを保留して再試行せず、初回の試行で復旧を打ち切る。
     */
    public static final String REASON_PUBLIC_CHILD_UNSUPPORTED =
            "public_child_recovery_unsupported";
    private final String reason;

    public HostedHarnessRecoveryDeclinedException(String reason) {
        super("Hosted Harness declined the takeover load ("
                + (reason == null ? "unknown" : reason) + ")");
        this.reason = reason == null ? "unknown" : reason;
    }

    public String getReason() {
        return reason;
    }
}
