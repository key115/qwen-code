package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.junit.jupiter.api.Test;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: RuntimeBrokerSupport.projectV3Status() の単体テスト。
// projectV3Status() は、ワークスペース側ランタイムの Tool v3 プロトコルが返す「実行状態」レスポンス
// （Map）を、Broker 内部で扱う最小形 {state} または {state, result} に射影（projection）しつつ検証する。
// 主な呼び出し元は RuntimeExecutionReconciler（実行状態の突き合わせ）と RuntimeExecutionCancellation
// （キャンセル処理）。不正なレスポンスは HTTP 409 / runtime_execution_conflict として扱われる。
// ここでは「許容してよい揺れ」と「拒否すべき矛盾」の境界が意図せず変わらないことを固定している。
class RuntimeBrokerSupportTest {
    // 【補足】既存の寛容さ（leniency）が保たれることの確認。
    // 1. settled なら state と result だけを残し、protocolVersion や lastSequence などの余分なキーは捨てる。
    // 2. executing の場合は result が「無い」「null」「Map 以外（文字列など）」のどれでも受け入れ、
    //    出力は {state: executing} だけになる（result は無視される）。
    // 将来の厳格な検証（canonical validation）を入れる前に、この挙動が変わると既存ランタイムとの
    // 互換性が壊れるため固定している。
    // Java との違いメモ: Map.of() は null を値に持てないので、null を入れるケースだけ HashMap を使う。
    @Test
    void v3ProjectionKeepsItsExistingLeniencyBeforeCanonicalValidation() {
        assertEquals(Map.of("state", "settled", "result", Map.of("value", 1)),
                RuntimeBrokerSupport.projectV3Status(Map.of("protocolVersion", 3,
                        "state", "settled", "result", Map.of("value", 1),
                        "lastSequence", 9)));
        Map<String, Object> nullResult = new HashMap<>();
        nullResult.put("state", "executing");
        nullResult.put("result", null);
        for (Map<String, Object> response : List.<Map<String, Object>>of(
                Map.of("state", "executing"), nullResult,
                Map.of("state", "executing", "result", "ignored"))) {
            assertEquals(Map.of("state", "executing"),
                    RuntimeBrokerSupport.projectV3Status(response));
        }
    }

    // 【補足】拒否すべきレスポンスの境界（conflict boundary）を確認する。次はすべて 409 になる:
    // - settled なのに result が無い／null／Map でない（"bad"）
    // - executing なのに result が Map（実行中なのに結果があるのは矛盾）
    // - サポート外の state（acknowledged、done など）
    // 判定は「state == settled」と「result が Map であること」が一致するか、という 1 つの条件で行われる。
    @Test
    void v3ProjectionRetainsItsConflictBoundary() {
        Map<String, Object> settledNull = new HashMap<>();
        settledNull.put("state", "settled");
        settledNull.put("result", null);
        for (Map<String, Object> response : List.<Map<String, Object>>of(
                Map.of("state", "settled"),
                settledNull, Map.of("state", "settled", "result", "bad"),
                Map.of("state", "executing", "result", Map.of()),
                Map.of("state", "acknowledged"), Map.of("state", "done"))) {
            RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                    () -> RuntimeBrokerSupport.projectV3Status(response));
            assertEquals(409, error.getStatusCode());
            assertEquals("runtime_execution_conflict", error.getCode());
        }
    }
}
