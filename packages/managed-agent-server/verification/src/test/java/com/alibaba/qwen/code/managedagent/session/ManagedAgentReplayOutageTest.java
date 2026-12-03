package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.model.ApiModels.CommandAdmission;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

// 【補足】このファイルの役割: Harness（エージェント実行環境）が使えない障害中に、クライアントが同じ冪等キー
// （idempotency key）でターン送信を再試行したとき、ManagedAgentService.submitTurn() が
// 「記録済みの結果を返すだけで再ディスパッチしない」ことを、インメモリ H2 DB（MySQL 互換モード）と
// 実物の ManagedAgentStore を使って検証する結合寄りのテスト。
// HarnessCoordinator は mock、HarnessConnector は常に「利用不可」を返す UnavailableHarnessConnector を使う。
class ManagedAgentReplayOutageTest {
    // The replay contract during a Harness outage: a recorded submit must
    // answer its 202 to every client retry without re-dispatching. A
    // replay-driven dispatch would defer the Turn once per client retry,
    // spend the whole pre-admission budget inside one outage, and terminally
    // fail a Turn whose client kept reading 202s.
    // Harness 障害時の再送契約。記録済みの送信については、クライアントが何度再試行しても再ディスパッチ
    // せず、記録した 202 を返す。再送のたびにディスパッチすると同じ障害中にターンを何度も延期し、
    // クライアントには 202 を返し続けながら受付前の回数を使い切って最終失敗にしてしまう。
    @Test
    void defersWithoutBurningBudgetWhileTheHarnessIsDisabled() {
        // 【補足】テストごとに UUID 付きの独立したインメモリ DB を作り、ManagedSchema.initialize() で本番と同じスキーマを流す。
        // DB_CLOSE_DELAY=-1 は最後の接続が閉じても DB を消さない指定、LOCK_TIMEOUT はロック待ちの上限（ミリ秒）。
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:replay-outage-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"
                + ";LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                new ManagedSchemaJdbcTemplate(source), new ObjectMapper(),
                Clock.systemUTC(), events -> {},
                mock(JdbcManagedWorkspaceRegistry.class),
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        HarnessCoordinator coordinator = mock(HarnessCoordinator.class);
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector();
        RequestDigests digests = new RequestDigests();
        ManagedAgentService service = new ManagedAgentService(store, digests,
                coordinator, harness, mock(JdbcManagedWorkspaceRegistry.class), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        String tenant = "tenant-replay-outage";
        List<Map<String, Object>> input =
                List.of(Map.of("type", "text", "text", "hold"));
        // The recorded create and submit stand in for the 202s whose
        // responses the outage hid from the client.
        // 記録した作成と送信は、障害によりクライアントが 202 の応答を受け取れなかった場合を表す。
        Admission session = store.insertSessionCommand(tenant,
                "CREATE_SESSION", "outage-create", "digest-create",
                "qwen-code", null, null, List.of(), null);
        Admission turn = store.insertTurnCommand(tenant, "SUBMIT_TURN",
                "outage-submit", digests.digest(Map.of("sessionId",
                        session.sessionId(), "input", input)),
                session.sessionId(), input, "payload");

        List<InputBlock> blocks = List.of(new InputBlock("text", "hold"));
        // 【補足】受付前リトライ上限（maxPreAdmissionRetries）より 1 回多く再送する。もし再送ごとに
        // ディスパッチ→延期が起きていれば、この回数で上限を超えてターンが最終失敗になるはず、という境界を突いている。
        int replays = new ManagedAgentProperties().getDispatch()
                .getMaxPreAdmissionRetries() + 1;
        for (int attempt = 0; attempt < replays; attempt++) {
            CommandAdmission replayed = service.submitTurn(tenant, null,
                    "outage-submit", session.sessionId(), blocks);
            assertThat(replayed.replayed()).isTrue();
            assertThat(replayed.turnId()).isEqualTo(turn.turnId());
        }

        // No replay re-dispatched while the Harness was down...
        // Harness の停止中、再送による再ディスパッチは一度も発生しなかった。
        verify(coordinator, never()).dispatch(anyString(), anyString(),
                anyString());
        // ...so the Turn never deferred, never spent its pre-admission
        // budget, and stays parked where the availability-gated sweep can
        // re-offer it once the Harness returns.
        // このためターンは延期で受付前の回数を消費せず、Harness が戻れば可用性を確認する走査が再び処理
        // 対象にできる位置にとどまる。
        // 【補足】ターンは ACCEPTED のまま・retryCount=0 で、findDispatchable()（ディスパッチ待ち一覧）に含まれていれば、
        // Harness 復旧後の定期走査で正しく処理されることになる。
        TurnRecord row = store.findTurn(tenant, session.sessionId(),
                turn.turnId()).orElseThrow();
        assertThat(row.status()).isEqualTo("ACCEPTED");
        assertThat(row.retryCount()).isZero();
        assertThat(store.findDispatchable(System.currentTimeMillis(), 10))
                .extracting(DispatchTarget::turnId)
                .contains(turn.turnId());
    }
}
