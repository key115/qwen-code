package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerIntegrationTest.FixtureHarness;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: Web Shell 向け API（/api/agent/web-shell/v1）のセッション名変更
// （/sessions/rename）を、Spring Boot アプリ全体を起動して MockMvc（実サーバーを立てずに HTTP 要求を
// 模擬する Spring のテスト機構）経由で検証する結合テスト。DB は H2（MySQL 互換モード）。
// Harness（実際にエージェントを動かす実行環境）は ManagedAgentServerIntegrationTest.FixtureHarness という
// テスト用の偽物に差し替えており、名前変更通知の送信回数（renameCount）や可用性を操作できる。
// 主な検証観点:
//   - タイトルの正本（source of truth）は SQL（ma_session.title）であり、Harness への通知は
//     ベストエフォート（失敗しても API は成功）である。
//   - idempotencyKey による冪等性: 同じキー＋同じ内容は記録済み結果を再生（replayed=true）し、
//     同じキー＋異なる内容は 409 idempotency_conflict になる。
//   - 入力検証エラー、テナント分離、非アクティブなセッションでの拒否。
// scan-delay や poll-interval を短くしているのは、非同期処理をテスト内で素早く進めるため。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-web-shell-rename;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.dispatch.scan-delay=50ms",
        "qwen.managed-agent.events.poll-interval=10ms",
        "qwen.managed-agent.events.materialize-interval=10ms"
})
@AutoConfigureMockMvc
@Import(ManagedAgentServerIntegrationTest.FixtureConfiguration.class)
class ManagedWebShellRenameTest {
    private static final String WEB_SHELL = "/api/agent/web-shell/v1";
    private static final String TENANT = TenantContextFilter.HEADER;

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper mapper;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private ManagedAgentStore store;

    @Autowired
    private FixtureHarness harness;

    // 【補足】FixtureHarness は Spring コンテキスト内で共有されるため、テストで変えた状態を毎回元に戻す。
    @AfterEach
    void restoreHarness() {
        harness.setAvailable(true);
        harness.releaseHeldTurns();
    }

    // 【補足】ターンのない空セッションで、名前変更の一連のライフサイクルを検証する:
    //   1. 初回の名前変更は 200・replayed=false で、SQL と Harness の両方に反映される。
    //   2. 同じキー "first" で別タイトルを送ると 409 idempotency_conflict。
    //   3. Harness がオフラインでも 200 で SQL は更新され、通知は送られない（renameCount が増えない）。
    //   4. 古いキー "first" を再送すると、記録済み結果として「現在の永続化済みタイトル」（third title）を
    //      replayed=true で返す（最初に付けた名前ではない点に注意）。
    //   5. セッション削除後も既存キーの再生は成功するが、新しいキーでの変更は 404 になる。
    @Test
    void confirmsAnEmptySessionRenameAndReplaysTheCurrentPersistedTitle() throws Exception {
        String tenant = tenant();
        String session = create(tenant, false);
        get(tenant, session).andExpect(jsonPath("$.capabilities.rename").value(true))
                .andExpect(jsonPath("$.activeTurn").doesNotExist());
        int sends = harness.renameCount();

        rename(tenant, session, "first", "first title")
                .andExpect(status().isOk())
                .andExpect(header().string("X-Request-Id", "rename-trace"))
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "false"))
                .andExpect(jsonPath("$.sessionId").value(session))
                .andExpect(jsonPath("$.title").value("first title"))
                .andExpect(jsonPath("$.replayed").value(false));
        assertThat(harness.title(session)).isEqualTo("first title");
        assertThat(store.requireSession(tenant, session).title()).isEqualTo("first title");
        rename(tenant, session, "first", "conflicting title").andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("idempotency_conflict"));
        rename(tenant, session, "second", "second title").andExpect(status().isOk());
        assertThat(harness.renameCount()).isEqualTo(sends + 2);

        // An offline Harness no longer refuses the rename: the SQL title is
        // the display authority, so the mutation still answers 200. The
        // capability advertisement stays conservative, and the best-effort
        // journal notification is skipped while the Harness is unavailable.
        // Harness がオフラインでも名前変更を拒否しない。表示名の正本は SQL のタイトルなので、更新は 200
        // を返す。機能の有無は控えめに通知し、Harness を利用できない間は任意のジャーナル通知を省略する。
        harness.setAvailable(false);
        get(tenant, session).andExpect(jsonPath("$.capabilities.rename").value(false));
        rename(tenant, session, "offline", "third title")
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.title").value("third title"))
                .andExpect(jsonPath("$.replayed").value(false));
        assertThat(store.requireSession(tenant, session).title()).isEqualTo("third title");
        assertThat(harness.renameCount()).isEqualTo(sends + 2);
        rename(tenant, session, "first", "first title")
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "true"))
                .andExpect(jsonPath("$.title").value("third title"))
                .andExpect(jsonPath("$.replayed").value(true));
        assertThat(harness.renameCount()).isEqualTo(sends + 2);

        jdbc.update("UPDATE ma_session SET status='DELETED', deleted_at=? WHERE tenant_id=? AND session_id=?",
                System.currentTimeMillis(), tenant, session);
        get(tenant, session).andExpect(status().isNotFound());
        rename(tenant, session, "first", "first title")
                .andExpect(status().isOk()).andExpect(jsonPath("$.title").value("third title"))
                .andExpect(jsonPath("$.replayed").value(true));
        rename(tenant, session, "fresh", "third title").andExpect(status().isNotFound());
        assertThat(harness.renameCount()).isEqualTo(sends + 2);
    }

    // 【補足】ターン実行中（入力 "hold" で FixtureHarness がターンを保留させる）でも、名前変更機能が
    // 無効化されず変更も成功することを検証する。ターン開始は非同期なので Awaitility で最大 5 秒待つ。
    @Test
    void anActiveTurnDoesNotSuppressTheRenameCapabilityOrMutation() throws Exception {
        String tenant = tenant();
        String session = create(tenant, true);
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                get(tenant, session).andExpect(jsonPath("$.capabilities.rename").value(true))
                        .andExpect(jsonPath("$.activeTurn.status").value("running")));
        rename(tenant, session, "active", "working title").andExpect(status().isOk());
        assertThat(store.requireSession(tenant, session).title()).isEqualTo("working title");
        assertThat(harness.title(session)).isEqualTo("working title");
    }

    // 【補足】Harness への通知が失敗しても API は成功し、同じキーの再送で通知を再送信しない（重複通知防止）ことを検証する。
    @Test
    void aFailedTitleNotificationNeverFailsTheRenameOrResends() throws Exception {
        String tenant = tenant();
        String session = create(tenant, false);
        int sends = harness.renameCount();
        harness.failNextRename();
        // The notification is best-effort: its failure is logged and swallowed,
        // and the confirmed SQL title still answers 200.
        // 通知は可能な範囲で行う。失敗はログに記録して伝播させず、確認済み SQL タイトルを 200 で返す。
        rename(tenant, session, "unknown", "pending title")
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.title").value("pending title"))
                .andExpect(jsonPath("$.replayed").value(false));
        assertThat(store.requireSession(tenant, session).title()).isEqualTo("pending title");
        assertThat(harness.renameCount()).isEqualTo(sends + 1);
        // The same-key replay answers the recorded outcome without resending.
        // 同じキーの再送では再送信せず、記録済みの結果を返す。
        rename(tenant, session, "unknown", "pending title")
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Idempotent-Replay", "true"))
                .andExpect(jsonPath("$.replayed").value(true));
        assertThat(harness.renameCount()).isEqualTo(sends + 1);
    }

    // 【補足】旧バージョンが残した FAILED の受領記録（begin → abandon で再現）からの再試行は、
    // replayed=true と応答しつつも新規確定として通知を 1 回送ることを検証する（アップグレード互換性）。
    @Test
    void aLegacyFailedReceiptRetrySettlesAndNotifies() throws Exception {
        String tenant = tenant();
        String session = create(tenant, false);
        int sends = harness.renameCount();
        // A pre-upgrade binary left a FAILED RENAME_SESSION receipt. The
        // same-key retry re-settles under a new revision: it reports replayed,
        // but a fresh settlement must still send the journal notification.
        // アップグレード前のバイナリが FAILED の RENAME_SESSION 受領記録を残した場合、同じキーで再試行
        // すると新しいリビジョンで確定し直す。応答は replayed と示すが、新規の確定なのでジャーナル通知を
        // 送る必要がある。
        String digest = new RequestDigests().digest(Map.of(
                "sessionId", session, "title", "revived title"));
        store.beginSessionMutation(tenant, "RENAME_SESSION", "legacy", digest,
                session, SessionMutationKind.RENAME);
        store.abandonSessionMutation(tenant, "RENAME_SESSION", "legacy", session);
        rename(tenant, session, "legacy", "revived title")
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.title").value("revived title"))
                .andExpect(jsonPath("$.replayed").value(true));
        assertThat(store.requireSession(tenant, session).title()).isEqualTo("revived title");
        assertThat(harness.renameCount()).isEqualTo(sends + 1);
    }

    // 【補足】連続した名前変更の通知にはリビジョン番号が単調増加で付く（受信側が古い通知を捨てられるようにするため）ことを検証する。
    @Test
    void consecutiveRenamesCarryIncreasingNotificationRevisions() throws Exception {
        String tenant = tenant();
        String session = create(tenant, false);
        rename(tenant, session, "rev-1", "first title").andExpect(status().isOk());
        long first = harness.renameRevision(session);
        rename(tenant, session, "rev-2", "second title").andExpect(status().isOk());
        long second = harness.renameRevision(session);
        assertThat(first).isPositive();
        assertThat(second).isGreaterThan(first);
        // A COMPLETED replay settles no new revision and sends no notification,
        // so the recorded revision and the send count both stay put.
        // COMPLETED の再生時は新しいリビジョンを確定せず通知も送らない。記録済みのリビジョンと送信回数の
        // 両方が変わらない。
        int sends = harness.renameCount();
        rename(tenant, session, "rev-2", "second title")
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.replayed").value(true));
        assertThat(harness.renameCount()).isEqualTo(sends);
        assertThat(harness.renameRevision(session)).isEqualTo(second);
    }

    // 【補足】入力検証とテナント分離を検証する:
    //   - 空・空白のみ・NBSP（\u00a0）・BOM（\ufeff）・改行入り・257 文字以上のタイトルは 400 invalid_title。
    //   - 空・129 文字以上・空白入りの冪等キーは 400 invalid_idempotency_key。
    //   - 別テナントからの変更は存在を漏らさないよう 403 ではなく 404 session_not_found。
    //   いずれの場合もタイトルは "original" のまま変わらない。
    @Test
    void retainsNamedValidationAndTenantIsolationErrors() throws Exception {
        String tenant = tenant();
        String session = create(tenant, false);
        for (String title : List.of("", " ", "\u00a0", "\ufeff", "bad\nname", "x".repeat(257))) {
            rename(tenant, session, UUID.randomUUID().toString(), title)
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_title"));
        }
        for (String key : List.of("", "x".repeat(129), "space key")) {
            rename(tenant, session, key, "new title").andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_idempotency_key"));
        }
        rename(tenant(), session, "foreign", "new title").andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
        assertThat(store.requireSession(tenant, session).title()).isEqualTo("original");
    }

    // 【補足】@ParameterizedTest + @ValueSource で、3 種類の非アクティブ状態それぞれについて同じテストを実行する。
    // 非アクティブなセッションは rename 機能を false と通知し、新しい変更は 409 session_state_conflict で拒否する。
    @ParameterizedTest
    @ValueSource(strings = {"CLOSING", "CLOSED", "ARCHIVED"})
    void inactiveSessionsAdvertiseNoFreshRename(String lifecycle) throws Exception {
        String tenant = tenant();
        String session = create(tenant, false);
        jdbc.update("UPDATE ma_session SET status=? WHERE tenant_id=? AND session_id=?", lifecycle, tenant, session);
        get(tenant, session).andExpect(jsonPath("$.capabilities.rename").value(false));
        rename(tenant, session, "inactive", "new title").andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("session_state_conflict"));
        assertThat(store.requireSession(tenant, session).title()).isEqualTo("original");
    }

    // 【補足】タイトル "original" のセッションを API 経由で作成し、セッション ID を返すヘルパー。
    // activeTurn=true のときは初回入力 "hold" を付け、実行中のまま止まるターンを作る。
    private String create(String tenant, boolean activeTurn) throws Exception {
        List<Map<String, String>> input = activeTurn ? List.of(Map.of("type", "text", "text", "hold")) : List.of();
        JsonNode response = mapper.readTree(mvc.perform(post(WEB_SHELL + "/sessions/create").principal(tenantActor(tenant))
                        .header(TENANT, tenant).contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsString(Map.of("idempotencyKey", UUID.randomUUID().toString(),
                                "agentId", "qwen-code", "title", "original", "input", input))))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString());
        String id = response.get("sessionId").asText();
        // Creation requires a trusted actor; these probes read and rename
        // anonymously, so model the historical shared state.
        // 作成には信頼された実行主体が必要だが、これらのプローブは匿名で読み取りと名前変更を行うため、
        // 以前の共有状態を再現する。
        jdbc.update("UPDATE ma_session SET owner_only = 0 WHERE tenant_id = ? AND session_id = ?"
                + " AND memory_store_id IS NULL", tenant, id);
        return id;
    }

    // 【補足】/sessions/get と /sessions/rename を呼ぶヘルパー。テナントはヘッダー（TenantContextFilter.HEADER）で渡す。
    // ResultActions を返すので、呼び出し側で andExpect をつなげて応答を検証できる。
    private ResultActions get(String tenant, String session) throws Exception {
        return mvc.perform(post(WEB_SHELL + "/sessions/get").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsString(Map.of("sessionId", session))));
    }

    private ResultActions rename(String tenant, String session, String key, String title) throws Exception {
        return mvc.perform(post(WEB_SHELL + "/sessions/rename").header(TENANT, tenant)
                .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsString(Map.of("requestId", "rename-trace",
                        "sessionId", session, "idempotencyKey", key, "title", title))));
    }

    // 【補足】テストごとに一意なテナント ID を作り、共有 H2 DB 上でテスト間のデータが混ざらないようにする。
    private static String tenant() {
        return UUID.randomUUID().toString();
    }

    // 【補足】セッション作成に必要な「認証済みのテナント実行主体」を匿名クラスで用意する（Principal として渡す）。
    private static com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor tenantActor(String tenant) {
        return new com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor() {
            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return "actor-a";
            }

            @Override
            public String getName() {
                return "actor-a";
            }
        };
    }
}
