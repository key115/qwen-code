package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: JdbcAutomationLedgerStore（自動化コマンドの冪等受付台帳。
// テーブル ma_request_receipt の namespace='AUTOMATION' 行を使う）の settleCommand() が、
// 応答を書き込んだ時点で更新日時 gmt_modified を進めることと、ガード条件（同じ actor かつ未応答の
// 行だけ更新できる）を満たさない呼び出しでは行を一切変えないことを検証する。
// gmt_modified は保持期間による掃除や再試行判定の基準になるため、正しく進まないと
// 「完了したばかりの行が古い行として扱われる」などの不具合につながる。
class AutomationCommandTimestampTest {
    @Test
    void settlingACommandAdvancesItsModificationTimestamp() {
        try (var fixture = ConsolidatedStoreFixture.open("command_time")) {
            // 【補足】テストごとに専用の DB（既定は H2 インメモリ、managed.schema.mysql.port 指定時は
            // MySQL）を開き、本番と同じスキーマを作る。ma_request_receipt は ma_session を参照するので
            // 先に親となるセッション行を gmt_create/gmt_modified = 1000 で用意しておく。
            ManagedSchema.initialize(fixture.source());
            JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(fixture.source());
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                    + " gmt_create, gmt_modified) VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1000, 1000)");
            JdbcAutomationLedgerStore ledger = new JdbcAutomationLedgerStore(jdbc);
            JdbcAutomationLedgerStore.CommandRow command =
                    new JdbcAutomationLedgerStore.CommandRow("tenant", "command", "actor",
                            "request", "schedule", "");
            // 【補足】手順:
            // 1. claimCommand で処理権（未応答の受付行, result_json=''）を時刻 1000 で確保する。
            // 2. 別の actor による settle は拒否され（false）、gmt_modified も 1000 のまま変わらない。
            // 3. 本来の actor による settle は成功し、state=COMPLETED になり gmt_modified が 1000 より進む
            //    （SQL 側の現在時刻 ManagedSchemaTime.SQL_NOW で更新される）。
            // 4. 完了済みの行への再 settle は拒否され、gmt_modified も結果 JSON も最初の完了時のまま。
            assertThat(ledger.claimCommand("session", command, 1000L)).isTrue();
            assertThat(ledger.settleCommand("tenant", "command", "request", "another-actor",
                    "{\"accepted\":true}")).isFalse();
            assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_request_receipt"
                            + " WHERE tenant_id = ? AND idempotency_key = ?", Long.class, "tenant", "command"))
                    .isEqualTo(1000L);
            assertThat(ledger.settleCommand("tenant", "command", "request", "actor",
                    "{\"accepted\":true}")).isTrue();
            assertThat(jdbc.queryForObject("SELECT state FROM ma_request_receipt"
                            + " WHERE namespace = 'AUTOMATION' AND tenant_id = ?"
                            + " AND idempotency_key = ?", String.class, "tenant", "command"))
                    .isEqualTo("COMPLETED");
            Long completedAt = jdbc.queryForObject("SELECT gmt_modified FROM ma_request_receipt"
                            + " WHERE namespace = 'AUTOMATION' AND tenant_id = ?"
                            + " AND idempotency_key = ?", Long.class, "tenant", "command");
            assertThat(completedAt).isGreaterThan(1000L);
            assertThat(ledger.settleCommand("tenant", "command", "request", "actor",
                    "{\"accepted\":false}")).isFalse();
            assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_request_receipt"
                            + " WHERE tenant_id = ? AND idempotency_key = ?", Long.class, "tenant", "command"))
                    .isEqualTo(completedAt);
            assertThat(jdbc.queryForObject("SELECT result_json FROM ma_request_receipt"
                            + " WHERE tenant_id = ? AND idempotency_key = ?", String.class, "tenant", "command"))
                    .isEqualTo("{\"accepted\":true}");
        }
    }
}
