package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import org.junit.jupiter.api.Test;

// 【補足】このファイルの役割: デーモン（qwen serve）が HTTP エラー（4xx/5xx）を返したときに SDK が投げる
// DaemonHttpException のテスト。エラー本文 JSON から機械判定用の "code" や任意フィールド（"reason" 等）を
// 取り出す getErrorCode() / getBodyField() が、正常な JSON でも壊れた本文でも安全に動くことを確認する。
// 呼び出し側はこの code を見て「リトライすべきか」「回復不能か」などを分岐する。
class DaemonHttpExceptionTest {
    // 【補足】409 Conflict の JSON 本文から code="hosted_turn_recovery_declined" と reason="shell_in_flight"
    // を読めること、存在しないフィールドは例外ではなく null になることを検証する。
    @Test
    void readsCodeAndReasonFromAJsonErrorBody() {
        DaemonHttpException error = new DaemonHttpException("load", 409,
                "{\"error\":\"hosted_turn_recovery_declined\","
                        + "\"code\":\"hosted_turn_recovery_declined\","
                        + "\"reason\":\"shell_in_flight\"}");
        assertEquals("hosted_turn_recovery_declined", error.getErrorCode());
        assertEquals("shell_in_flight", error.getBodyField("reason"));
        assertNull(error.getBodyField("missing"));
    }

    // 【補足】空本文・プレーンテキスト（プロキシが返す "Bad Gateway" など）・code が文字列でない JSON
    // のいずれでも、パース例外を投げずに null を返すことを検証する。エラー処理中にさらに例外が出て
    // 元のエラー情報が失われるのを防ぐため。
    @Test
    void toleratesNonJsonAndEmptyBodies() {
        DaemonHttpException empty = new DaemonHttpException("load", 503, "");
        assertNull(empty.getErrorCode());
        assertNull(empty.getBodyField("reason"));
        DaemonHttpException text = new DaemonHttpException("load", 502,
                "Bad Gateway");
        assertNull(text.getErrorCode());
        DaemonHttpException wrongShape = new DaemonHttpException("load", 409,
                "{\"code\":409}");
        assertNull(wrongShape.getErrorCode());
    }
}
