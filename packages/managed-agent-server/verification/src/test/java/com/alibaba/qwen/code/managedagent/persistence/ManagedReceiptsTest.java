package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedReceipts（要求の受領記録 ma_request_receipt を読み書きするヘルパー）の単体テスト。
// 作成用の受領（insertCreation / creation）とコマンド用の受領（insertCommand / command）を往復させ、
// 値が型どおりに保存・復元されることを確認する。
class ManagedReceiptsTest {
    // 【補足】確認する点:
    //   - 作成受領は操作者のバイト列ごとに区別される。"用户 "（末尾空白あり）で保存したものは "用户" では見つからない
    //   - NULL を許す列（turnId、コマンド受領の workspaceBound / sessionStatusBefore）は null のまま戻る
    //   - 作成受領では createdAt と updatedAt に指定時刻が入る
    @Test
    void preservesActorScopedReplayAndNullableCommandFields() {
        try (var fixture = ConsolidatedStoreFixture.open("typed_receipt")) {
            ManagedSchema.initialize(fixture.source());
            var jdbc = new ManagedSchemaJdbcTemplate(fixture.source());
            byte[] actor = "用户 ".getBytes(StandardCharsets.UTF_8);
            ManagedReceipts.insertCreation(jdbc, "tenant", actor, "create", "digest", "session", null, 123L);
            var receipt = ManagedReceipts.creation(jdbc, "tenant", actor, "create");
            assertThat(receipt.sessionId()).isEqualTo("session");
            assertThat(receipt.turnId()).isNull();
            assertThat(receipt.workspaceBound()).isTrue();
            assertThat(receipt.createdAt()).isEqualTo(123L);
            assertThat(receipt.updatedAt()).isEqualTo(123L);
            assertThat(ManagedReceipts.creation(jdbc, "tenant", "用户".getBytes(StandardCharsets.UTF_8), "create"))
                    .isNull();
            ManagedReceipts.insertCommand(jdbc, "tenant", "CLOSE", "close", "digest", "session", null,
                    "PENDING", null, 456L);
            var command = ManagedReceipts.command(jdbc, "tenant", "CLOSE", "close", false);
            assertThat(command.workspaceBound()).isNull();
            assertThat(command.sessionStatusBefore()).isNull();
            assertThat(command.state()).isEqualTo("PENDING");
        }
    }
}
