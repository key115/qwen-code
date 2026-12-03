package com.alibaba.qwen.code.runtimebroker;

import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: Runtime 上のツール実行の状態を、通信方式（HTTP / SSH など）に依らない
// 共通形式で表す record。RuntimeTransport の状態取得系メソッドの結果を from() で変換して使う。
// 不変条件: state が SETTLED（完了）のときだけ result（実行結果）を持ち、それ以外は result が null。

/** Canonical Runtime status after transport-specific response projection. （通信方式ごとのレスポンスを射影（変換）した後の、正規化された Runtime 状態） */
public record RuntimeExecutionStatus(State state, Map<String, Object> result) {
    private static final Set<String> FIELDS = Set.of("state", "result");

    public RuntimeExecutionStatus {
        if (state == null || (state == State.SETTLED) != (result != null)) {
            throw invalid();
        }
        result = result == null ? null : BrokerValues.immutableMap(result);
    }

    // 【補足】Runtime から受け取った JSON（Map）を厳密に検証して変換する。
    // 1. キーは "state" と "result" 以外を許さない（未知フィールドは拒否）
    // 2. state は既知の文字列（wire name）であること
    // 3. SETTLED なら result（オブジェクト）が必須、それ以外なら result があってはならない
    // `instanceof String name` は Java 16+ のパターンマッチング（型チェックと変数代入を同時に行う）。
    public static RuntimeExecutionStatus from(Map<String, Object> status) {
        if (status == null) {
            throw invalid();
        }
        for (Object field : status.keySet()) {
            if (!(field instanceof String) || !FIELDS.contains(field)) {
                throw invalid();
            }
        }
        if (!(status.get("state") instanceof String name)
                || !State.supports(name)) {
            throw invalid();
        }
        State state = State.fromWireName(name);
        if ((state == State.SETTLED) != status.containsKey("result")
                || status.containsKey("result")
                        && !(status.get("result") instanceof Map<?, ?>)) {
            throw invalid();
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) status.get("result");
        return new RuntimeExecutionStatus(state, result);
    }

    // 【補足】実行状態。括弧内は通信上の文字列表現（wire name）。
    // PREPARED: 準備済み / EXECUTING: 実行中 / CANCEL_REQUESTED: キャンセル要求済み /
    // SETTLED: 完了（結果確定） / UNKNOWN: 状態不明（Runtime 喪失などで確認できない）
    public enum State {
        PREPARED("prepared"),
        EXECUTING("executing"),
        CANCEL_REQUESTED("cancel_requested"),
        SETTLED("settled"),
        UNKNOWN("unknown");

        private final String wireName;

        State(String wireName) {
            this.wireName = wireName;
        }

        public String wireName() {
            return wireName;
        }

        public static boolean supports(String value) {
            for (State state : values()) {
                if (state.wireName.equals(value)) {
                    return true;
                }
            }
            return false;
        }

        private static State fromWireName(String value) {
            for (State state : values()) {
                if (state.wireName.equals(value)) {
                    return state;
                }
            }
            throw invalid();
        }
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Runtime execution status is invalid.");
    }
}
