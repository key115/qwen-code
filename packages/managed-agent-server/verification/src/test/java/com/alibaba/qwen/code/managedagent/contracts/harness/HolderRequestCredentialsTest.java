package com.alibaba.qwen.code.managedagent.contracts.harness;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: HolderRequestCredentials（contracts/harness）の strip / restore を検証するテスト。
// ハーネスへの要求本文に含まれる Session Store の書き手トークン（writerToken）は秘密情報なので、
// HarnessRequestChannel が本文を DB に保存する前に strip() で取り除き、HarnessWorkPoll が配信するときに
// restore() で再発行したトークンを埋め直す。DB にトークンが平文で残らないようにするための仕組み。
class HolderRequestCredentialsTest {
    // 【補足】次を検証する:
    //   1. strip: writerToken だけが消え、同じオブジェクト内の leaseDurationMs や他のフィールドは残る。
    //      小数 0.10 も 0.1 に変わらずそのまま（BigDecimal で精度を保つ）
    //   2. restore: 供給関数（Supplier）が返した新しいトークンが writerToken として入る
    //   3. Store 接続を含まない本文（別の JSON、配列、JSON でない文字列、空）は同一の byte[] がそのまま返り、
    //      トークン発行関数も呼ばれない（呼ばれたら AssertionError）
    //   4. null を渡すと null を返す
    @Test
    void removesAndReissuesOnlyTheStoreWriterTokenAndLeavesOtherBodiesByteForByte() throws Exception {
        byte[] body = ("{\"sessionId\":\"s\",\"managedSessionStore\":{\"writerToken\":\"qwt1_secret\","
                + "\"leaseDurationMs\":45000},\"ratio\":0.10}").getBytes(StandardCharsets.UTF_8);
        byte[] stripped = HolderRequestCredentials.strip(body);
        var json = new ObjectMapper().readTree(stripped);
        assertThat(json.path("managedSessionStore").has("writerToken")).isFalse();
        assertThat(json.path("managedSessionStore").path("leaseDurationMs").asLong()).isEqualTo(45_000);
        assertThat(new String(stripped, StandardCharsets.UTF_8)).doesNotContain("qwt1_secret").contains("0.10");

        byte[] restored = HolderRequestCredentials.restore(stripped, () -> "qwt1_reissued");
        assertThat(new ObjectMapper().readTree(restored).path("managedSessionStore").path("writerToken").asText())
                .isEqualTo("qwt1_reissued");

        for (String other : List.of("{\"decision\":\"approve\"}", "[1]", "not json", "")) {
            byte[] bytes = other.getBytes(StandardCharsets.UTF_8);
            assertThat(HolderRequestCredentials.strip(bytes)).isSameAs(bytes);
            assertThat(HolderRequestCredentials.restore(bytes, () -> {
                throw new AssertionError("No token is issued for a body without a Store connection");
            })).isSameAs(bytes);
        }
        assertThat(HolderRequestCredentials.strip(null)).isNull();
    }
}
