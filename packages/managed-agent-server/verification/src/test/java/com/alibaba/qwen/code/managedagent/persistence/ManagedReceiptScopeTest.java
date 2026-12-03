package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 要求の受領記録（request receipt: 冪等性キーごとに「この要求はもう処理済みで、
// 結果はこのセッション」と記録する ma_request_receipt の行）が、操作者（actor）ごとに正しく区別されることを検証する。
// ConsolidatedStoreFixture により、通常は H2、managed.schema.mysql.port 指定時は実 MySQL で動く。
class ManagedReceiptScopeTest {
    // 【補足】操作者名の長さ上限（36 コードポイント）ぎりぎりの名前（漢字 35/36 文字、絵文字 18 文字）でも、
    // セッション作成とその再送（同じ冪等性キー）が成功し、再送は同じセッションを返してセッションは 1 件だけ、
    // 受領記録は 2 件（作成用とワークスペース用など【推測】）、ManagedReceipts.creation で引けることを確認する。
    // 長い多バイト名で DB 列の長さ制限に引っかかると、作成はできても再送時の照合が壊れるおそれがある。
    @Test
    void workspaceCreationAndReplaySupportTheFullUnicodeActorLimit() {
        try (var fixture = ConsolidatedStoreFixture.open("receipt_scope")) {
            ManagedSchema.initialize(fixture.source());
            var jdbc = new ManagedSchemaJdbcTemplate(fixture.source());
            var tx = new TransactionTemplate(new DataSourceTransactionManager(fixture.source()));
            var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                    new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            // The budget is code points, not bytes; H2's VARCHAR bound counts
            // UTF-16 units, so the supplementary-plane case stays within 36.
            // 長さの上限はバイト数でなくコードポイント数である。H2 の VARCHAR は UTF-16 のコード単位数を
            // 数えるため、補助平面のケースは36以内に収める。
            for (String admitted : List.of("工".repeat(35), "工".repeat(36), "😀".repeat(18))) {
                String tenant = "tenant-" + admitted.codePointCount(0, admitted.length());
                String actor = new WorkspaceActor(tenant, admitted).getActorId();
                byte[] actorBytes = actor.getBytes(StandardCharsets.UTF_8);
                jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                                + " display_name, config_ref, policy_ref, state)"
                                + " VALUES (?, 'workspace', 1, 'storage', 'workspace', 'config', 'policy', 'ACTIVE')",
                        tenant);
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                                + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, actor);
                var admission = tx.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId(actor)
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .title("title")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()));
                var replay = tx.execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId(actor)
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .title("title")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build()));
                assertThat(replay.sessionId()).isEqualTo(admission.sessionId());
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?",
                        Integer.class, tenant)).isOne();
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE tenant_id = ?",
                        Integer.class, tenant)).isEqualTo(2);
                assertThat(ManagedReceipts.creation(jdbc, tenant, actorBytes, "create").sessionId())
                        .isEqualTo(admission.sessionId());
            }
        }
    }

    // 【補足】"actor" と "Actor" は別人として扱い、同じ冪等性キーでも受領記録が混ざらないこと（大文字小文字を区別）、
    // 末尾に空白のある操作者名はそもそも作れないことを確認する。MySQL の既定照合順序は大文字小文字や末尾空白を
    // 無視して比較することがあるため、別人の受領記録を取り違えないかを検証している【推測】。
    @Test
    void actorReceiptScopesPreserveCaseAndRejectTrailingSpace() {
        try (var fixture = ConsolidatedStoreFixture.open("receipt_identity")) {
            ManagedSchema.initialize(fixture.source());
            var jdbc = new ManagedSchemaJdbcTemplate(fixture.source());
            for (String actor : List.of("actor", "Actor")) {
                byte[] bytes = new WorkspaceActor("tenant", actor).getActorId().getBytes(StandardCharsets.UTF_8);
                ManagedReceipts.insertCreation(jdbc, "tenant", bytes, "same-key", "digest", actor, null, 1);
            }
            for (String actor : List.of("actor", "Actor")) {
                assertThat(ManagedReceipts.creation(jdbc, "tenant", actor.getBytes(StandardCharsets.UTF_8), "same-key")
                        .sessionId()).isEqualTo(actor);
            }
            assertThatThrownBy(() -> new WorkspaceActor("tenant", "actor "))
                    .isInstanceOf(IllegalArgumentException.class);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt", Integer.class)).isEqualTo(2);
        }
    }
}
