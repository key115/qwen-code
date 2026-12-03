package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedAgentStore.deferTurnRetry()（外部障害などでターンをすぐ実行できないときに、
// 一定時間後まで再実行を先送りする処理）の DB 上の効果を H2 で検証する単体テスト。
// 検証の流れ: ターンを owner-a が claim → retryAfter=60 秒後で defer →
//   status は ACCEPTED のまま、retry_count=1、retry_after が設定され、担当者（dispatch_owner）とリース期限は解除される
//   → 30 秒後時点の findDispatchable では出てこず、120 秒後時点では再び配車（dispatch）候補として出てくる。
class ManagedAgentTurnDeferralTest {
    // deferTurnRetry carries the outage hold: it must free the lease so the
    // availability-gated sweep can re-offer the Turn, hold it back until
    // retry_after, and still spend the pre-admission budget so a permanent
    // outage terminates instead of holding the Turn ACCEPTED forever.
    // deferTurnRetry は障害中の保留を記録する。リースを解放して可用性を確認する走査が再提示できるよう
    // にし、retry_after までは保留する。受付前の回数も消費し、永続障害でターンが永久に ACCEPTED
    // とならず終了するようにする。
    @Test
    void deferTurnRetryHoldsTheTurnUntilItsBackoffElapses() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:defer-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"
                + ";LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc,
                new ObjectMapper(), Clock.systemUTC(), events -> {},
                org.mockito.Mockito.mock(JdbcManagedWorkspaceRegistry.class),
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        String tenant = "tenant-defer";
        Admission session = store.insertSessionCommand(tenant,
                "CREATE_SESSION", "create-key", "digest-create", "qwen-code",
                "1", null, List.of(), null);
        Admission turn = store.insertTurnCommand(tenant, "SUBMIT",
                "submit-key", "digest-submit", session.sessionId(),
                List.of(Map.of("type", "text", "text", "hi")), "payload");
        long now = System.currentTimeMillis();
        assertThat(store.claimTurn(tenant, session.sessionId(), turn.turnId(),
                "owner-a", Duration.ofSeconds(30))).isPresent();

        long retryAfter = now + 60_000L;
        store.deferTurnRetry(tenant, session.sessionId(), turn.turnId(),
                "owner-a", retryAfter);

        assertThat(jdbc.queryForObject("SELECT status FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", String.class, tenant, turn.turnId()))
                .isEqualTo("ACCEPTED");
        assertThat(jdbc.queryForObject("SELECT retry_count FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", Integer.class, tenant,
                turn.turnId())).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT retry_after FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", Long.class, tenant, turn.turnId()))
                .isEqualTo(retryAfter);
        assertThat(jdbc.queryForObject("SELECT dispatch_owner FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", String.class, tenant,
                turn.turnId())).isNull();
        assertThat(jdbc.queryForObject("SELECT dispatch_lease_until FROM"
                        + " ma_turn WHERE tenant_id = ? AND"
                        + " turn_id = ?", Long.class, tenant,
                turn.turnId())).isNull();

        assertThat(store.findDispatchable(now + 30_000L, 10)).isEmpty();
        assertThat(store.findDispatchable(now + 120_000L, 10))
                .extracting(DispatchTarget::turnId)
                .containsExactly(turn.turnId());
    }
}
