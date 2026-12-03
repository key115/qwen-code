package com.alibaba.qwen.code.runtimebroker;

/**
 * One hold row of a Harness Session, narrowed to the two fields the restart
 * drain inventory reads. A full {@link ToolExecutionRecord} materialization
 * would parse the result payload and re-verify three digests for every
 * scanned row — most of them non-hold rows the caller never looks at
 * (#13986 review R1-7).
 *
 * 日本語
 * Harness Session の hold 行 1 件を、再起動時のドレイン（drain）一覧作成が読む 2 フィールドだけに
 * 絞ったもの。完全な {@link ToolExecutionRecord} を組み立てると、走査した行ごとに結果ペイロードを
 * パースし 3 つのダイジェストを再検証することになる。しかもその大半は、呼び出し側が見もしない
 * hold 以外の行である（#13986 レビュー R1-7）。
 *
 * 【補足】ToolExecutionRepository の hold 行一覧取得メソッドの戻り値として使われ、
 * runtime-broker の service/RuntimeHoldInventory.java が「どの Runtime Session が hold を持つか」の集計に使う。
 * 軽量化のためだけの型なので、必要な ID 2 つ以外は持たない。
 */
public record ToolHoldRow(String executionCallId, String runtimeSessionId) {
    public ToolHoldRow {
        BrokerValues.requireId(executionCallId, "executionCallId");
        BrokerValues.requireRuntimeSessionId(runtimeSessionId, "runtimeSessionId");
    }
}
