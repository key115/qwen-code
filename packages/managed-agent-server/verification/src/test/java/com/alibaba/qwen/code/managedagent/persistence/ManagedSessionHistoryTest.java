package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedAgentStore のセッション一覧取得（listSessions）と、
// セッションごとの「最新のライフサイクル操作（CLOSE/ARCHIVE/DELETE）」の一括取得
// （findLatestLifecycleOperations）を検証する。いずれもセッション一覧 API で使われる読み取り処理で、
// ConsolidatedStoreFixture（既定は H2、指定があれば MySQL）上にスキーマを作り、SQL で直接データを投入して確認する。
class ManagedSessionHistoryTest {
    // 【補足】検証内容:
    // 1. listSessions の "archived" フィルタがページング（キーセット方式: 前ページ最後の gmt_create と
    //    session_id を次の起点に渡す）より先に適用されること。偶数番の ARCHIVED だけが 1 件ずつ返る。
    // 2. "unarchived" / フィルタなしで件数が変わること。
    // 3. CLOSE 開始でセッションが CLOSING になり、findLatestLifecycleOperations がその（失敗させた）CLOSE を
    //    返すこと。別テナントでは何も返さないこと。
    // 4. ARCHIVE が即 COMPLETED になりセッションが ARCHIVING 状態でなくなると、結果から外れること。
    // 5. DELETE 開始（DELETING）後は、失敗した DELETE がそのセッションの最新操作として返ること。
    // 対象の SQL は persistence/.../AgentSessionQueries.java の findLatestLifecycleOperations()。
    @Test
    void filtersBeforeKeysetPaginationAndBatchesLatestLifecycleOperations() {
        try (var fixture = ConsolidatedStoreFixture.open("session_history")) {
            ManagedSchema.initialize(fixture.source());
            JdbcTemplate jdbc = new JdbcTemplate(fixture.source());
            ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                    ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            for (int i = 1; i <= 5; i++) {
                String id = "session-" + i;
                jdbc.update("INSERT INTO ma_session (tenant_id,session_id,agent_id,status,gmt_create,gmt_modified)"
                                + " VALUES (?,?,?,?,?,0)",
                        "tenant", id, "qwen-code", i % 2 == 0 ? "ARCHIVED" : "ACTIVE", i);
                jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, gmt_modified)"
                        + " VALUES (?, ?, 'SESSION', '', 0)", "tenant", id);
            }
            var first = store.listSessions("tenant", null, null, null, 1, "archived");
            assertThat(first.sessions()).extracting(row -> row.sessionId()).containsExactly("session-4");
            assertThat(first.hasMore()).isTrue();
            var next = store.listSessions("tenant", null, 4L, "session-4", 1, "archived");
            assertThat(next.sessions()).extracting(row -> row.sessionId()).containsExactly("session-2");
            assertThat(next.hasMore()).isFalse();
            assertThat(store.listSessions("tenant", null, null, null, 100, "unarchived").sessions()).hasSize(3);
            assertThat(store.listSessions("tenant", null, null, null, 100).sessions()).hasSize(5);
            var close = store.beginOperation("tenant", "session-1", OperationKind.CLOSE, "", "close", "digest");
            jdbc.update("UPDATE ma_operation SET state='FAILED', failure_code='fixture', gmt_create=0 WHERE operation_id=?",
                    close.operation().operationId());
            var operations = store.findLatestLifecycleOperations("tenant", List.of("session-1", "session-3"));
            assertThat(operations).hasSize(1);
            assertThat(operations.get("session-1").operationId()).isEqualTo(close.operation().operationId());
            assertThat(operations.get("session-1").failureCode()).isEqualTo("fixture");
            assertThat(operations.get("session-1").status()).isEqualTo("failed");
            assertThat(store.findLatestLifecycleOperations("other", List.of("session-1"))).isEmpty();
            jdbc.update("UPDATE ma_session SET status='CLOSED' WHERE tenant_id=? AND session_id=?", "tenant", "session-1");
            var archived = store.beginOperation("tenant", "session-1", OperationKind.ARCHIVE, "", "archive", "digest-archive");
            assertThat(archived.operation().state()).isEqualTo("COMPLETED");
            assertThat(store.findLatestLifecycleOperations("tenant", List.of("session-1"))).isEmpty();
            var delete = store.beginOperation("tenant", "session-1", OperationKind.DELETE, "", "delete", "digest-delete");
            jdbc.update("UPDATE ma_operation SET state='FAILED', gmt_create=0 WHERE operation_id=?",
                    delete.operation().operationId());
            assertThat(store.findLatestLifecycleOperations("tenant", List.of("session-1")).get("session-1").operationId())
                    .isEqualTo(delete.operation().operationId());
            assertThat(jdbc.queryForList("SELECT session_id FROM ma_operation"
                            + " WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')", String.class))
                    .hasSize(3).containsOnly("session-1");
        }
    }

    // 【補足】「どの操作を最新として選ぶか」の優先順位とタイブレーク（同順位時の決め方）を検証する。
    // - セッション状態（CLOSING/DELETING/ARCHIVING）に対応する種類の操作だけが対象（wrong-kind は無視、
    //   ACTIVE のセッション "active" は結果に出ない）。
    // - 並び順（AgentSessionQueries の ROW_NUMBER() OVER (... ORDER BY ...)）は
    //   ① PENDING/RUNNING/RECOVERY_BLOCKED を優先 → ② gmt_modified 降順 → ③ gmt_create 降順 →
    //   ④ operation_id 降順。そのため close-b → (b を FAILED にすると) close-a → close-z の順に選ばれ、
    //   modified=900 の close-terminal(FAILED) は進行中の操作があるかぎり選ばれない。
    // - 進行中が無い "delete" では、終了済みの中で新しい delete-failed が選ばれる。
    // - 別テナント "other" の同名セッション "close" は混ざらない。
    @Test
    void lifecycleWindowKeepsActivePriorityTieBreakersAndTenantSessionScope() {
        try (var fixture = ConsolidatedStoreFixture.open("lifecycle_window")) {
            ManagedSchema.initialize(fixture.source());
            JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(fixture.source());
            ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(),
                    ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            seedSession(jdbc, "tenant", "close", "CLOSING", "PUBLIC");
            seedSession(jdbc, "tenant", "delete", "DELETING", "PUBLIC");
            seedSession(jdbc, "tenant", "archive", "ARCHIVING", "PUBLIC");
            seedSession(jdbc, "tenant", "active", "ACTIVE", "PUBLIC");
            seedSession(jdbc, "tenant", "unrequested", "CLOSING", "PUBLIC");
            // Another tenant reuses the same Session ID.
            // 別のテナントでも同じセッション ID を使う。
            seedSession(jdbc, "other", "close", "CLOSING", "CONTROL");
            seedOperation(jdbc, "tenant", "close", "close-terminal", "CLOSE", "FAILED", 900, 900);
            seedOperation(jdbc, "tenant", "close", "close-early", "CLOSE", "PENDING", 90, 100);
            seedOperation(jdbc, "tenant", "close", "close-z", "CLOSE", "RUNNING", 50, 200);
            seedOperation(jdbc, "tenant", "close", "close-a", "CLOSE", "RECOVERY_BLOCKED", 80, 200);
            seedOperation(jdbc, "tenant", "close", "close-b", "CLOSE", "PENDING", 80, 200);
            seedOperation(jdbc, "tenant", "close", "wrong-kind", "DELETE", "RUNNING", 1000, 1000);
            seedOperation(jdbc, "tenant", "delete", "delete-old", "DELETE", "COMPLETED", 10, 10);
            seedOperation(jdbc, "tenant", "delete", "delete-failed", "DELETE", "FAILED", 20, 20);
            seedOperation(jdbc, "tenant", "delete", "delete-wrong-kind", "CLOSE", "RUNNING", 1000, 1000);
            seedOperation(jdbc, "tenant", "archive", "archive-blocked", "ARCHIVE", "RECOVERY_BLOCKED", 30, 30);
            seedOperation(jdbc, "tenant", "active", "active-close", "CLOSE", "PENDING", 40, 40);
            seedOperation(jdbc, "tenant", "unrequested", "unrequested-close", "CLOSE", "PENDING", 50, 50);
            seedOperation(jdbc, "other", "close", "other-close", "CLOSE", "RUNNING", 2000, 2000);

            var operations = store.findLatestLifecycleOperations("tenant", List.of("close", "delete", "archive", "active"));
            assertThat(operations).containsOnlyKeys("close", "delete", "archive");
            assertThat(operations.get("close").operationId()).isEqualTo("close-b");
            assertThat(operations.get("close").status()).isEqualTo("pending");
            assertThat(operations.get("delete").operationId()).isEqualTo("delete-failed");
            assertThat(operations.get("delete").failureCode()).isEqualTo("fixture");
            assertThat(operations.get("archive").type()).isEqualTo("archive");
            assertThat(operations.get("archive").status()).isEqualTo("recovery_blocked");
            jdbc.update("UPDATE ma_operation SET state = 'FAILED' WHERE operation_id = ?", "close-b");
            assertThat(store.findLatestLifecycleOperations("tenant", List.of("close")).get("close").operationId())
                    .isEqualTo("close-a");
            jdbc.update("UPDATE ma_operation SET state = 'FAILED' WHERE operation_id = ?", "close-a");
            assertThat(store.findLatestLifecycleOperations("tenant", List.of("close")).get("close").operationId())
                    .isEqualTo("close-z");
            assertThat(store.findLatestLifecycleOperations("other", List.of("close")).get("close").operationId())
                    .isEqualTo("other-close");
            assertThat(store.findLatestLifecycleOperations("tenant", List.of())).isEmpty();
        }
    }

    // 【補足】ma_session に 1 行を直接 INSERT するテスト用ヘルパー（ストア API を通さず状態を自由に作るため）。
    private void seedSession(JdbcTemplate jdbc, String tenant, String session, String status, String kind) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                        + " session_kind) VALUES (?, ?, 'qwen-code', ?, 0, 0, ?)",
                tenant, session, status, kind);
    }

    // 【補足】ma_operation に 1 行を直接 INSERT する。operation_ref は本番と同じ AgentStoreRows.sessionOperationKey()
    // で作り、FAILED のときだけ failure_code に "fixture" を入れる。created/modified で並び順を制御する。
    private void seedOperation(JdbcTemplate jdbc, String tenant, String session, String id,
            String kind, String state, long created, long modified) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, tenant_id, session_id,"
                        + " operation_id, operation_kind, target_kind, target_id, request_digest, request_json,"
                        + " state, phase, failure_code, gmt_create, gmt_modified)"
                        + " VALUES (?, 'SESSION', ?, ?, ?, ?, ?, 'SESSION', ?, 'digest', '{}', ?, ?, ?, ?, ?)",
                AgentStoreRows.sessionOperationKey(tenant, session, OperationKind.valueOf(kind), id),
                session, tenant, session, id, kind,
                session, state, state, "FAILED".equals(state) ? "fixture" : null, created, modified);
    }
}
