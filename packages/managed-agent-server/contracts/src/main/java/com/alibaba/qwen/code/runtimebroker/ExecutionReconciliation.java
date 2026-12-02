package com.alibaba.qwen.code.runtimebroker;

/** Outcome of one evidence-only lookup of an {@code UNKNOWN} execution. （{@code UNKNOWN} 状態の実行について、証拠の照会だけを 1 回行った結果。） */
public final class ExecutionReconciliation {
    public enum Outcome {
        /** This lookup settled the record with the Runtime's own result. （今回の照会によって Runtime 自身の結果でレコードが確定した。） */
        RESOLVED,
        /** The Runtime gave no terminal evidence; the record stays UNKNOWN. （Runtime から終端を裏付ける情報が得られず、レコードは UNKNOWN のまま。） */
        UNRESOLVED,
        /** The record was already settled; polling can stop. （レコードはすでに確定済みなので、ポーリングを終了できる。） */
        ALREADY_SETTLED,
        /** The original journal is permanently lost; no result is invented. （元のジャーナルは恒久的に失われており、結果を推測で補わない。） */
        ABANDONED,
        /**
         * The record is neither settled nor UNKNOWN, so there is nothing to
         * reconcile yet. This does not prove a dispatcher is still working
         * on it. A lapsed EXECUTING or CANCEL_REQUESTED record stays here
         * until a same-key retry or a cancel fences it as UNKNOWN, or a
         * takeover scan settles it from Runtime evidence; a same-key retry re-dispatches a PREPARED or
         * lapsed DISPATCHING record, which never reached the Runtime.
         *
         * 日本語
         * レコードは未確定で UNKNOWN でもないため、まだ照合対象がない。ディスパッチャーが引き続き処理中だと
         * 確認できたわけではない。リースが失効した EXECUTING または CANCEL_REQUESTED は、
         * 同じキーでの再試行やキャンセルで UNKNOWN に切り替えるか、引き継ぎ時の走査が
         * Runtime の根拠から確定するまでここに留まる。PREPARED または期限切れの
         * DISPATCHING は Runtime に届いていないので、同じキーで再試行すると再ディスパッチする。
         */
        IN_FLIGHT
    }

    private final ToolExecutionRecord record;
    private final Outcome outcome;
    private final String runtimeState;

    public ExecutionReconciliation(ToolExecutionRecord record, Outcome outcome,
            String runtimeState) {
        if (record == null || outcome == null) {
            throw new IllegalArgumentException(
                    "record and outcome are required");
        }
        this.record = record;
        this.outcome = outcome;
        this.runtimeState = runtimeState;
    }

    public ToolExecutionRecord getRecord() {
        return record;
    }

    public Outcome getOutcome() {
        return outcome;
    }

    /** The state the Runtime reported, or null when no lookup was made. （Runtime が報告した状態。照会していない場合は null。） */
    public String getRuntimeState() {
        return runtimeState;
    }
}
