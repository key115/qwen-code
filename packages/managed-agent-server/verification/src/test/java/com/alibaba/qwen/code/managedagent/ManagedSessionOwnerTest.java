package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Session を作成するすべての経路で、所有者（owner_actor_key）が作成者
// （creator_actor_key）と同じ値で ma_session テーブルに書き込まれることを検証するテスト。
// 所有者は後で「誰がこの Session を読める／操作できるか」の判定に使われるため、作成経路ごとに漏れがあると
// 認可が崩れる。Spring は起動せず、H2（MySQL 互換モード）＋ Flyway マイグレーションで本番と同じスキーマを作り、
// VerificationFixtures.managedAgentStore() でストアを直接組み立てる。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedSessionOwnerTest {
    // 【補足】検証する 3 つの作成経路:
    // 1. ワークスペース付き作成 insertWorkspaceSessionCommand（actor 指定あり）→ owner = creator = "actor"。
    //    事前に ma_workspace と ma_workspace_access（actor に OPERATOR 権限）を INSERT しておく必要がある。
    // 2. 従来の insertSessionCommand（actor 指定あり）→ owner = creator（この時点で一致する行が 2 件）。
    // 3. actor 無しのオーバーロード（匿名作成）→ owner も creator も NULL（1 件）。
    // actor ID は DB 上ではバイト列（byte[]、UTF-8）で保存されている点に注意。
    @Test
    void writesTheOwnerAsTheCreatorOnEveryCreationPath() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:session-owner-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                + " workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES"
                + " ('tenant', 'workspace', 1, 'storage', 'Workspace', ?, ?,"
                + " 'ACTIVE')", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES ('tenant',"
                + " 'workspace', ?, 'OPERATOR')",
                "actor".getBytes(StandardCharsets.UTF_8));
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(),
                Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(source));

        String bound = transactions.execute(ignored -> store
                .insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant")
                        .actorId("actor")
                        .idempotencyKey("bound")
                        .requestDigest("digest-bound")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build())
                .sessionId());
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM"
                + " ma_session WHERE session_id = ?",
                byte[].class, bound))
                .isEqualTo("actor".getBytes(StandardCharsets.UTF_8));
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM"
                + " ma_session WHERE session_id = ?",
                byte[].class, bound))
                .isEqualTo(jdbc.queryForObject("SELECT creator_actor_key FROM"
                        + " ma_session WHERE session_id = ?",
                        byte[].class, bound));

        store.insertSessionCommand("tenant", "actor", "CREATE_SESSION",
                "legacy", "digest-legacy", "qwen-code", null, null, List.of(),
                null);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_session WHERE owner_actor_key"
                + " = creator_actor_key AND creator_actor_key IS NOT NULL",
                Integer.class)).isEqualTo(2);

        store.insertSessionCommand("tenant", "CREATE_SESSION", "anonymous",
                "digest-anonymous", "qwen-code", null, null, List.of(),
                null);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_session WHERE owner_actor_key IS NULL"
                + " AND creator_actor_key IS NULL", Integer.class))
                .isEqualTo(1);
    }
}
