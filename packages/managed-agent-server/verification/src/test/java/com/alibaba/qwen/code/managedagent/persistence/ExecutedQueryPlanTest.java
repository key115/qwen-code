package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ExecutedQueryPlan（実測の実行計画パーサー）自体の単体テスト。
// 性能系 IT がこのパーサーの結果を根拠に合否を決めるので、パーサーが走査行数を過小評価したり
// 推定値で誤魔化したりしないことを、実 DB を使わず固定の計画文字列で確認する。
class ExecutedQueryPlanTest {
    // 【補足】行数は r_rows × r_loops（2×3=6, 0.5×4=2 → 合計 8）で計算し、推定値 rows=10000 は無視する。
    // また候補 possible_keys に挙がっただけの "unused" は「使用インデックス」と見なさない。
    @Test
    void multipliesActualMariaDbRowsByLoopsAndUsesOnlyTheChosenIndex() {
        var plan = ExecutedQueryPlan.mariaDb("""
                {"query_block":{"nested_loop":[
                  {"table":{"table_name":"r","access_type":"ref",
                    "possible_keys":["unused"],"key":"chosen",
                    "rows":10000,"r_rows":2,"r_loops":3,"r_filtered":0}},
                  {"table":{"table_name":"l","access_type":"eq_ref","key":"PRIMARY",
                    "rows":1,"r_rows":0.5,"r_loops":4}}
                ]}}
                """);
        assertThat(plan.rowCounts()).containsExactly(6d, 2d);
        assertThat(plan.scannedRows()).isEqualTo(8);
        assertThat(plan.usesIndex("chosen")).isTrue();
        assertThat(plan.usesIndex("unused")).isFalse();
        assertThat(plan.tableScan()).isFalse();
    }

    // 【補足】推定 rows=1 やフィルタ後の割合 r_filtered=0.01 が小さくても、実際に読んだ
    // 10000×2=20000 行を走査行数として数え、access_type=ALL を全件走査として検出する。
    @Test
    void doesNotHideLargeScansBehindEstimatesOrFiltering() {
        var plan = ExecutedQueryPlan.mariaDb("""
                {"query_block":{"table":{"table_name":"history","access_type":"ALL",
                  "rows":1,"r_rows":10000,"r_loops":2,"r_filtered":0.01}}}
                """);
        assertThat(plan.scannedRows()).isEqualTo(20000);
        assertThat(plan.tableScan()).isTrue();
    }

    // 【補足】推定値のみ・r_loops 欠落・r_rows=null なのに r_loops>0、といった不完全な統計は
    // 例外で拒否する。黙って 0 行扱いにすると性能テストが偽の合格になるため。
    @Test
    void refusesEstimatedOnlyPlansAndIncompleteRuntimeCounters() {
        for (String statistics : new String[] {
                "\"rows\":1", "\"r_rows\":2", "\"r_rows\":null,\"r_loops\":1"}) {
            assertThatThrownBy(() -> ExecutedQueryPlan.mariaDb(
                    "{\"table\":{\"table_name\":\"r\",\"access_type\":\"ref\"," + statistics + "}}"))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessageContaining("Missing actual row/loop statistics");
        }
    }

    // 【補足】r_loops=0（一度も実行されなかった結合先）は正当な 0 行として受け入れる。
    @Test
    void preservesZeroLoopsForAnUnexecutedJoinTable() {
        var plan = ExecutedQueryPlan.mariaDb("""
                {"table":{"table_name":"unused","access_type":"ref",
                  "key":"chosen","r_rows":null,"r_loops":0}}
                """);
        assertThat(plan.rowCounts()).containsExactly(0d);
        assertThat(plan.scannedRows()).isZero();
        assertThat(plan.preExecutionPageReads()).isZero();
    }

    // 【補足】const アクセスで最適化段階に読んだページ数（pages_accessed=2）は、走査行数とは
    // 別枠（preExecutionPageReads）で報告する。推定 rows=9999 は行数に混ぜない。
    @Test
    void keepsOptimizationStagePageReadsSeparateFromRowsAndEstimates() {
        var plan = ExecutedQueryPlan.mariaDb("""
                {"query_block":{"nested_loop":[{"table":{
                  "table_name":"ma_resource","access_type":"const","key":"PRIMARY",
                  "rows":9999,"r_loops":0,"r_rows":null,
                  "r_engine_stats":{"pages_accessed":2}}}]}}
                """);
        assertThat(plan.scannedRows()).isZero();
        assertThat(plan.preExecutionPageReads()).isEqualTo(2);
        assertThat(plan.usesIndex("PRIMARY")).isTrue();
    }

    // 【補足】access_type × key × pages_accessed の全組み合わせを総当たりし、実行前ページ読み取りとして
    // 数えるのは「const かつ key が空でない かつ pages_accessed が正の整数（文字列 "2" は不可）」の
    // ときだけであることを確認する。
    @Test
    void requiresActualConstIndexPageEvidence() {
        for (String access : new String[] {"ref", "const"}) {
            for (String key : new String[] {"", "uk_ma_resource_business_key", "PRIMARY"}) {
                for (String pages : new String[] {"null", "0", "\"2\"", "2"}) {
                    var plan = ExecutedQueryPlan.mariaDb("{\"table\":{\"table_name\":\"r\","
                            + "\"access_type\":\"" + access + "\",\"key\":\"" + key + "\","
                            + "\"r_rows\":null,\"r_loops\":0,\"r_engine_stats\":{\"pages_accessed\":" + pages + "}}}");
                    assertThat(plan.scannedRows()).isZero();
                    assertThat(plan.preExecutionPageReads()).isEqualTo(
                            access.equals("const") && !key.isBlank() && pages.equals("2") ? 2 : 0);
                }
            }
        }
    }

    // 【補足】MySQL の EXPLAIN ANALYZE ツリー形式: 各演算子の rows×loops（3×1, 1.5×2）を数え、
    // "Table scan" という文字列で全件走査を検出する。
    @Test
    void preservesMySqlTreeOperatorCountsAndScanDetection() {
        var plan = ExecutedQueryPlan.mysql("""
                -> Limit: 3 row(s) (actual time=0.01..0.02 rows=3 loops=1)
                    -> Index lookup on r using chosen (actual time=0.01..0.02 rows=1.5 loops=2)
                """);
        assertThat(plan.rowCounts()).containsExactly(3d, 3d);
        assertThat(plan.scannedRows()).isEqualTo(6);
        assertThat(plan.usesIndex("chosen")).isTrue();
        assertThat(plan.tableScan()).isFalse();
        assertThat(ExecutedQueryPlan.mysql(
                "-> Table scan on r (actual time=0.01..1 rows=10000 loops=1)").tableScan()).isTrue();
    }
}
