package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationTarget;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Pins the deferral SQL on H2 in MySQL mode against the two columns the
 * target scan reads: {@code gmt_modified} moves so the target rotates behind
 * fresher rows, {@code covered_sequence} stays put so the gap guard in
 * materializeNextBatch still freezes on a failure.
 *
 * H2 の MySQL モードで、対象走査が読む 2 列に対する延期時の SQL を確認する。gmt_modified
 * を更新して対象をより新しい行の後ろに回す一方、covered_sequence は進めない。これにより、
 * 失敗時も materializeNextBatch の欠落検査は同じ位置にとどまる。
 */
class ManagedMaterializationDeferTest {
    @Test
    void deferMovesUpdatedAtButNotTheCoveredSequence() {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:materialization-defer-"
                + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(dataSource)
                .locations("classpath:db/managed-schema").load().migrate();
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        jdbc.update("INSERT INTO ma_session (tenant_id,"
                        + " session_id, agent_id, status, gmt_create,"
                        + " gmt_modified) VALUES (?, ?, ?, ?,"
                        + " ?, ?)",
                "tenant", "session", "qwen-code", "ACTIVE", 1L, 1L);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id,"
                        + " session_id, stream_kind, stream_id, last_sequence, covered_sequence,"
                        + " gmt_modified) VALUES (?, ?, ?, ?, ?, ?, ?)",
                "tenant", "session", "SESSION", "", 9L, 9L, 1L);
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc,
                new ObjectMapper(),
                Clock.fixed(Instant.ofEpochMilli(123456789L),
                        ZoneOffset.UTC),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc),
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        store.deferMaterializationTarget("tenant", "session");

        var row = jdbc.queryForMap("SELECT covered_sequence, gmt_modified FROM"
                        + " ma_event_stream WHERE"
                        + " tenant_id = ? AND session_id = ? AND"
                        + " stream_kind = ? AND stream_id = ''",
                "tenant", "session", "SESSION");
        assertThat(row.get("gmt_modified")).isEqualTo(123456789L);
        assertThat(row.get("covered_sequence")).isEqualTo(9L);
    }

    /**
     * The deferral's purpose: rotate a poisoned target behind fresher rows
     * so it drops out of the selection window. Pins the composition with
     * {@code findMaterializationTargets}' {@code ORDER BY p.gmt_modified ASC}
     * — flipping it to DESC inverts the deferral and starves the sessions
     * outside the window.
     *
     * 延期は、失敗が続く対象を新しい行の後ろに回し、選択範囲から外すために行う。
     * findMaterializationTargets の ORDER BY p.gmt_modified ASC との組み合わせを確認する。DESC
     * に変えると延期が逆に働き、範囲外のセッションがいつまでも処理されない。
     */
    @Test
    void deferralRotatesTheTargetBehindFresherRows() {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:materialization-rotate-"
                + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(dataSource)
                .locations("classpath:db/managed-schema").load().migrate();
        JdbcTemplate jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(dataSource);
        for (int i = 0; i < 3; i++) {
            String session = "session-" + i;
            jdbc.update("INSERT INTO ma_session (tenant_id,"
                            + " session_id, agent_id, status, gmt_create,"
                            + " gmt_modified) VALUES (?, ?, ?,"
                            + " ?, ?, ?)",
                    "tenant", session, "qwen-code", "ACTIVE", 1L, 1L);
            // gmt_modified 1000/2000/3000, all below the fixed clock:
            // session-0 is the stalest row and heads the selection window.
            // gmt_modified は 1000、2000、3000 ですべて固定時計より前である。最も古い session-0 が選択範囲
            // の先頭になる。
            jdbc.update("INSERT INTO ma_event_stream"
                            + " (tenant_id, session_id, stream_kind, stream_id, last_sequence,"
                            + " covered_sequence, gmt_modified) VALUES"
                            + " (?, ?, ?, ?, ?, ?, ?)",
                    "tenant", session, "SESSION", "", 9L, 1L,
                    1000L * (i + 1));
        }
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc,
                new ObjectMapper(),
                Clock.fixed(Instant.ofEpochMilli(123456789L),
                        ZoneOffset.UTC),
                ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc),
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        assertThat(store.findMaterializationTargets(2))
                .containsExactly(
                        new MaterializationTarget("tenant", "session-0"),
                        new MaterializationTarget("tenant", "session-1"));

        store.deferMaterializationTarget("tenant", "session-0");

        assertThat(store.findMaterializationTargets(2))
                .containsExactly(
                        new MaterializationTarget("tenant", "session-1"),
                        new MaterializationTarget("tenant", "session-2"));
    }
}
