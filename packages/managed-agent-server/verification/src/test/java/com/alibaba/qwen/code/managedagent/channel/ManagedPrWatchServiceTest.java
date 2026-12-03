package com.alibaba.qwen.code.managedagent.channel;

import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.ChannelPolicy;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchAdmission;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchBindingView;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchCreateRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchInjectRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchRetireRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.RegisterChannelRequest;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.PrWatchInjectionRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.PrWatchInjectionRepository.PrWatchInjection;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChannelInstanceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcPrWatchBindingStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcPrWatchInjectionRepository;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.PrWatchBindingStore.PrWatchBinding;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertThrows;

/**
 * The PR-watch bound-session service against the real stores on H2 and a
 * recording Harness that answers submit_pr_event_input the way the hosted
 * funnel commits it: one admission per derived input id, replay answered
 * from the committed input.
 *
 * H2 の本物のストアと記録用 Harness で、セッションを関連付けた PR-watch サービスを検証する。
 * Harness はホスト型の共通処理のコミットに合わせ、submit_pr_event_input で導出済み入力 ID
 * ごとに 1 回受理し、再送時にはコミット済み入力から応答する。
 *
 * 【補足】このファイルの役割: ManagedPrWatchService（control-plane の channel パッケージ）の結合テスト。
 * PR-watch は「GitHub の PR を見張り、CI 失敗や head の更新などの遷移（transition）が起きたら、
 * 関連付け（binding）しておいたエージェントセッションに入力として注入（inject）する」機能。
 * 主な登場人物:
 *   - binding: (チャネル, owner/repo, PR 番号) → セッション の関連付け。create / list / retire で管理する。
 *   - ledger（台帳）: ma_operation テーブルの PR_WATCH_INJECT 行。注入ごとに staged（準備済み）→
 *     admitted（Harness が受理済み）と状態が進み、二重注入を防ぐ。
 *   - RecordingHarness: 本物の Harness（エージェント実行プロセス）の代わりに、送られた内容を記録し、
 *     障害（一時障害・応答消失・決定的な拒否など）をフラグで注入できる自作のテスト用実装（ファイル末尾）。
 * テストの多くは「Harness はコミットしたが台帳は知らない」といったクラッシュ途中の状態を作り、
 * 再送時に二重配送も取りこぼしも起きないことを確認している。
 * DB は H2 のインメモリ DB を MySQL 互換モードで使い、本物の JDBC ストアを Spring から注入する。
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-pr-watch-service;"
                + "MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedPrWatchServiceTest {
    private static final String TENANT = UUID.randomUUID().toString();
    private static final String WORKSPACE = "ws-prwatch";
    private static final String OTHER_WORKSPACE = "ws-prwatch-other";
    private static final String ACTOR = "prwatch-owner";
    private static final String OWNER = "octocat";
    private static final String REPO = "hello-world";
    private static final long PR = 42;
    private static final String HEAD = "a".repeat(40);
    /** Byte-for-byte the Harness gate regex (hosted-file-history-protocol.ts
     * HOSTED_UUID): a version 1-5, RFC 4122 variant UUID.
     *
     * 日本語
     * Harness のゲートの正規表現（hosted-file-history-protocol.ts の HOSTED_UUID）とバイト単位で同じ
     * ものを使用する。バージョン 1～5、RFC 4122 のバリアントの UUID を表す。 */
    private static final String HOSTED_UUID_REGEX =
            "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

    @Autowired
    private JdbcChannelInstanceStore instances;

    @Autowired
    private JdbcPrWatchBindingStore bindings;

    @Autowired
    private ManagedAgentService sessions;

    @Autowired
    private SessionQueryStore sessionQueries;

    @Autowired
    private ManagedChannelService channels;

    @Autowired
    private @Qualifier("managedAgentObjectMapper") ObjectMapper mapper;

    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;

    private String channel;
    private RecordingHarness harness;
    private JdbcPrWatchInjectionRepository injections;
    private ManagedPrWatchService service;

    // 【補足】各テスト前の準備:
    // 1. 2 つのワークスペース（自分用と「他所」用）と、ACTOR の OPERATOR 権限を DB に直接登録する
    //    （INSERT IGNORE なので 2 回目以降のテストでは何もしない）。
    // 2. テストごとに新しいチャネル ID と RecordingHarness を用意し、サービスを手動で組み立てる
    //    （Harness だけ差し替えるため、Spring Bean のサービスは使わない）。
    // 3. GitHub チャネルを WORKSPACE に紐付けて登録する。
    @BeforeEach
    void setUp() {
        for (String workspace : List.of(WORKSPACE, OTHER_WORKSPACE)) {
            jdbc.update("INSERT IGNORE INTO ma_workspace (tenant_id,"
                            + " workspace_id, workspace_generation, storage_id,"
                            + " display_name, config_ref, policy_ref, state)"
                            + " VALUES (?, ?, 1, 'storage', 'Workspace', ?, ?,"
                            + " 'ACTIVE')",
                    TENANT, workspace,
                    com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.CONFIG_REF,
                    com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT IGNORE INTO ma_workspace_access (tenant_id,"
                            + " workspace_id, actor_id, role)"
                            + " VALUES (?, ?, ?, 'OPERATOR')",
                    TENANT, workspace, ACTOR.getBytes(StandardCharsets.UTF_8));
        }
        channel = "github-" + UUID.randomUUID();
        harness = new RecordingHarness(sessionQueries);
        injections = new JdbcPrWatchInjectionRepository(jdbc);
        service = new ManagedPrWatchService(instances, sessionQueries,
                bindings, injections, harness, mapper);
        channels.register(TENANT, channel, new RegisterChannelRequest(
                "github", "bot-account", 1, ACTOR, WORKSPACE, ".",
                new ChannelPolicy("github", "allowlist",
                        List.of("maintainer"), "followup")));
    }

    // 【補足】以下はテスト用ヘルパー。
    // createSession(): 指定ワークスペースにセッションを作って ID を返す。
    // bind(): そのセッションを固定の PR（OWNER/REPO#PR）に ci_failure・head_change で関連付ける。
    // inject(): GitHub アダプターから届く「遷移が起きた」通知の要求を作る（episode は同じ遷移の何回目かを表す）。
    // ledgerRows(): 台帳（ma_operation）にある、そのセッション宛ての PR_WATCH_INJECT 行を読む。
    private String createSession(String workspace) {
        return sessions.createWorkspaceSession(TENANT, ACTOR,
                "prwatch-create-" + UUID.randomUUID(), "qwen-code", null,
                "PR watch target", null, List.of(),
                new WorkspaceSelection(workspace, ".")).sessionId();
    }

    private PrWatchBindingView bind(String sessionId) {
        return service.create(TENANT, channel, new PrWatchCreateRequest(
                sessionId, OWNER, REPO, PR,
                List.of("ci_failure", "head_change")));
    }

    private static PrWatchInjectRequest inject(String transition,
            String headSha, String text) {
        return inject(transition, headSha, 1, text);
    }

    private static PrWatchInjectRequest inject(String transition,
            String headSha, long episode, String text) {
        return new PrWatchInjectRequest(OWNER, REPO, PR, transition, headSha,
                episode, "checks: build / test", text);
    }

    private List<Map<String, Object>> ledgerRows(String sessionId) {
        return jdbc.queryForList("SELECT operation_id, session_id, state,"
                + " request_json FROM ma_operation WHERE operation_kind ="
                + " 'PR_WATCH_INJECT' AND tenant_id = ? AND session_id = ?",
                TENANT, sessionId);
    }

    // 【補足】正常系: 関連付けの ID は (テナント, チャネル, owner, repo, PR) から決定的に導出され、
    // 指定した遷移の一覧と作成時刻を持ち、ストアにも保存される。
    @Test
    void createBindsAnActiveSessionOfTheChannelWorkspace() {
        String sessionId = createSession(WORKSPACE);
        PrWatchBindingView view = bind(sessionId);
        assertThat(view.bindingId()).isEqualTo(PrWatchOperations
                .prWatchBindingId(TENANT, channel, OWNER, REPO, PR));
        assertThat(view.sessionId()).isEqualTo(sessionId);
        assertThat(view.events()).containsExactly("ci_failure", "head_change");
        assertThat(view.createdAt()).isPositive();
        assertThat(bindings.findBinding(TENANT, channel, OWNER, REPO, PR))
                .isPresent().get()
                .extracting(b -> b.sessionId()).isEqualTo(sessionId);
    }

    // 【補足】関連付けできないセッションの拒否: 存在しない・別ワークスペース・削除済み（DELETED）は 404、
    // クローズ済み（CLOSED）は 409 session_not_active。別ワークスペースを 404 にするのは存在自体を隠すため。
    @Test
    void createRefusesUnknownForeignAndInactiveSessions() {
        assertThatThrownBy(() -> bind("session-missing"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("session_not_found");
                });
        // A Session of another Workspace is invisible to this channel.
        // 別ワークスペースに属するセッションは、このチャネルからは見えない。
        String foreign = createSession(OTHER_WORKSPACE);
        assertThatThrownBy(() -> bind(foreign))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("session_not_found");
                });
        String closed = createSession(WORKSPACE);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, closed);
        assertThatThrownBy(() -> bind(closed))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("session_not_active");
                });
        String deleted = createSession(WORKSPACE);
        jdbc.update("UPDATE ma_session SET status = 'DELETED'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, deleted);
        assertThatThrownBy(() -> bind(deleted))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("session_not_found"));
    }

    // 【補足】同じ内容での再作成は冪等（同じ結果を返し、行は 1 件のまま、台帳にも何も書かない）。
    // 一方、同じ PR を別セッションに付け替える、または遷移の一覧を変える再作成は 409 pr_watch_binding_conflict。
    // 付け替えたい場合は先に retire する必要がある。
    @Test
    void createIsIdempotentAndRefusesAConflictingRebind() {
        String first = createSession(WORKSPACE);
        PrWatchBindingView view = bind(first);
        assertThat(bind(first)).isEqualTo(view);
        assertThat(ledgerRows(first)).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM"
                + " ma_pr_watch_binding WHERE tenant_id = ?"
                + " AND channel_id = ?", Long.class,
                TENANT, channel)).isEqualTo(1);
        String second = createSession(WORKSPACE);
        assertThatThrownBy(() -> service.create(TENANT, channel,
                new PrWatchCreateRequest(second, OWNER, REPO, PR,
                        List.of("ci_failure", "head_change"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("pr_watch_binding_conflict");
                });
        assertThatThrownBy(() -> service.create(TENANT, channel,
                new PrWatchCreateRequest(first, OWNER, REPO, PR,
                        List.of("merge_conflict"))))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("pr_watch_binding_conflict"));
    }

    // 【補足】未知の遷移名（state_change）での関連付けは入力エラー（400 invalid_request）。
    @Test
    void createRefusesAnUnknownTransition() {
        String sessionId = createSession(WORKSPACE);
        assertThatThrownBy(() -> service.create(TENANT, channel,
                new PrWatchCreateRequest(sessionId, OWNER, REPO, PR,
                        List.of("state_change"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_request");
                });
    }

    // 【補足】一覧と退役（retire）: 2 件の関連付けを作り、1 件を退役すると一覧が 1 件に減る。
    // すでに退役した関連付けを再度退役すると pr_watch_binding_not_found。
    @Test
    void listAndRetireServeTheChannelsBindings() {
        String sessionId = createSession(WORKSPACE);
        PrWatchBindingView view = bind(sessionId);
        service.create(TENANT, channel, new PrWatchCreateRequest(sessionId,
                OWNER, REPO, PR + 1, List.of("merge_conflict")));
        assertThat(service.list(TENANT, channel).bindings()).hasSize(2);
        PrWatchBindingView retired = service.retire(TENANT, channel,
                new PrWatchRetireRequest(OWNER, REPO, PR));
        assertThat(retired.bindingId()).isEqualTo(view.bindingId());
        assertThat(service.list(TENANT, channel).bindings()).hasSize(1);
        assertThatThrownBy(() -> service.retire(TENANT, channel,
                new PrWatchRetireRequest(OWNER, REPO, PR)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("pr_watch_binding_not_found"));
    }

    // 【補足】注入の正常系。確認すること:
    // 1. inputId / turnId は (テナント, チャネル, PR, 遷移, headSha, episode) から決定的に導出される
    //    （同じ出来事の再送は同じ ID になり、重複排除の鍵になる）。
    // 2. Harness に送るのは関連付け済みのセッション宛てで、本文（エンベロープ）に PR 情報・遷移・証跡などが入る。
    // 3. operationId は inputId から作る名前ベース UUID（UUID.nameUUIDFromBytes = バージョン 3）。
    // 4. 台帳の行は admitted になり、チャネルへの配送（ma_delivery）は作られない。
    @Test
    void injectForcesTheBoundSessionAndPinsTheEnvelope() {
        String sessionId = createSession(WORKSPACE);
        PrWatchBindingView binding = bind(sessionId);
        PrWatchAdmission admission = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "the build went red"));
        String inputId = PrWatchOperations.prWatchInputId(TENANT, channel,
                OWNER, REPO, PR, "ci_failure", HEAD, 1);
        assertThat(admission.inputId()).isEqualTo(inputId);
        assertThat(admission.turnId()).isEqualTo(inputId);
        assertThat(admission.sessionId()).isEqualTo(sessionId);
        assertThat(admission.bindingId()).isEqualTo(binding.bindingId());
        assertThat(admission.replayed()).isFalse();
        // The Harness saw exactly the bound Session, never a caller-chosen one.
        // Harness に届くのは関連付け済みのセッションだけで、呼び出し元が選んだセッションではない。
        assertThat(harness.calls).hasSize(1);
        assertThat(harness.calls.getFirst().sessionId()).isEqualTo(sessionId);
        Map<String, Object> body = harness.calls.getFirst().body();
        assertThat(body.get("kind")).isEqualTo("submit_pr_event_input");
        // The Harness channel-operation gate admits only a UUID operationId
        // (hosted-harness-session.ts HOSTED_UUID), never the prw-… input id.
        // Pin the exact regex the Harness enforces so a non-UUID transport
        // token (which the recording Harness would silently accept) fails here.
        // Harness のチャネル操作ガードは UUID 形式の operationId だけを受け付け、prw-… の入力 ID
        // は認めない（hosted-harness-session.ts の HOSTED_UUID）。記録用 Harness だけでは UUID
        // でないトランスポートトークンも通るため、実際の Harness と同じ正規表現で検出する。
        assertThat(String.valueOf(body.get("operationId")))
                .matches(HOSTED_UUID_REGEX);
        assertThat(body.get("operationId")).isEqualTo(UUID.nameUUIDFromBytes(
                inputId.getBytes(StandardCharsets.UTF_8)).toString());
        assertThat(body.get("inputId")).isEqualTo(inputId);
        assertThat(body.get("turnId")).isEqualTo(inputId);
        assertThat(body.get("bindingId")).isEqualTo(binding.bindingId());
        assertThat(body.get("owner")).isEqualTo(OWNER);
        assertThat(body.get("repo")).isEqualTo(REPO);
        assertThat(body.get("prNumber")).isEqualTo(PR);
        assertThat(body.get("transition")).isEqualTo("ci_failure");
        assertThat(body.get("headSha")).isEqualTo(HEAD);
        assertThat(body.get("episode")).isEqualTo(1L);
        assertThat(body.get("evidence")).isEqualTo("checks: build / test");
        assertThat(body.get("text")).isEqualTo("the build went red");
        assertThat(ledgerRows(sessionId)).singleElement()
                .satisfies(row -> {
                    assertThat(row.get("state")).isEqualTo("admitted");
                    assertThat(row.get("session_id")).isEqualTo(sessionId);
                });
        // Private-only: a pr_event input plans no channel delivery.
        // 非公開の入力だけを扱う。pr_event 入力がチャネル配送を計画することはない。
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_delivery"
                + " WHERE tenant_id = ? AND channel_id = ?", Long.class,
                TENANT, channel)).isZero();
    }

    // 【補足】同じ出来事を 2 回注入すると、2 回目は replayed=true で同じ受付結果を返し、
    // 台帳の行も Harness に入った入力も 1 件のまま（GitHub の Webhook 再送などで二重に動かないため）。
    @Test
    void injectReplaysTheSameAdmission() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        PrWatchAdmission first = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "the build went red"));
        PrWatchAdmission again = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "the build went red"));
        assertThat(again.inputId()).isEqualTo(first.inputId());
        assertThat(again.sessionId()).isEqualTo(sessionId);
        assertThat(again.replayed()).isTrue();
        assertThat(ledgerRows(sessionId)).hasSize(1);
        // The Harness deduped the redelivery onto the one committed input.
        // Harness は再配送を重複排除し、すでにコミット済みの 1 件の入力に対応付けた。
        assertThat(harness.inputs).hasSize(1);
    }

    // 【補足】「Harness はコミットしたが応答が失われた」クラッシュの再現（loseAnswerOnce）。
    // 台帳は staged のまま残り、再試行では最初に固定（pin）したエンベロープ（元のテキスト）を再送して
    // Harness 側の重複排除で同じ入力に着地させ、台帳を admitted に進める。
    @Test
    void crashBetweenHarnessCommitAndLedgerReplaysThePinnedEnvelope() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        harness.loseAnswerOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "the build went red")))
                .isInstanceOf(IllegalStateException.class);
        // The Harness committed; the ledger never saw the answer.
        // Harness のコミットは成立したが、台帳は応答を受け取っていない。
        assertThat(harness.inputs).hasSize(1);
        assertThat(ledgerRows(sessionId)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("staged");
        // The adapter retries with a different presentation text: the replay
        // must send the pinned envelope, not the new request's.
        // アダプターが表示用テキストを変えて再試行しても、再生で送信するのは新しい要求のエンベロープで
        // なく、固定済みのエンベロープである。
        PrWatchAdmission replay = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "another wording"));
        assertThat(replay.replayed()).isTrue();
        assertThat(replay.inputId()).isEqualTo(PrWatchOperations
                .prWatchInputId(TENANT, channel, OWNER, REPO, PR,
                        "ci_failure", HEAD, 1));
        assertThat(harness.calls).hasSize(2);
        assertThat(harness.calls.get(1).body().get("text"))
                .isEqualTo("the build went red");
        assertThat(ledgerRows(sessionId)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("admitted");
    }

    // 【補足】注入の拒否パターン: 関連付けが無い（pr_watch_binding_not_found）、関連付けで有効にしていない遷移
    // （409 pr_watch_transition_not_enabled）、未知の遷移（invalid_request）。いずれも Harness は呼ばれない。
    @Test
    void injectRefusesUnknownBindingAndDisabledTransitions() {
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("pr_watch_binding_not_found"));
        String sessionId = createSession(WORKSPACE);
        service.create(TENANT, channel, new PrWatchCreateRequest(sessionId,
                OWNER, REPO, PR, List.of("ci_failure")));
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("merge_conflict", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("pr_watch_transition_not_enabled");
                });
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("state_change", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("invalid_request"));
        assertThat(harness.calls).isEmpty();
    }

    // 【補足】セッション A で受理済み（admitted）の出来事を、付け替え後のセッション B に同じ ID で再注入すると
    // 409 pr_watch_injection_conflict。同じ出来事を 2 つのセッションに配送しないため（Harness 呼び出しは 1 回だけ）。
    @Test
    void injectRefusesATransitionAlreadyAdmittedToAnotherSession() {
        String first = createSession(WORKSPACE);
        bind(first);
        service.inject(TENANT, channel, inject("ci_failure", HEAD, "text"));
        service.retire(TENANT, channel, new PrWatchRetireRequest(OWNER, REPO, PR));
        String second = createSession(WORKSPACE);
        bind(second);
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("pr_watch_injection_conflict");
                });
        assertThat(harness.calls).hasSize(1);
    }

    @Test
    void injectReleasesAStagedRowAndDeliversToTheReboundSession() {
        // A transient Harness failure stages the row for Session A without
        // admitting it. After retire + rebind to Session B the adapter
        // re-drives the identical occurrence: the pre-release replay against
        // the pinned Session proves it never committed (A is closed, so the
        // replay cannot answer), and the staged row is released and re-staged
        // for B — not refused as a conflict that would reserve the identity
        // for a dead binding forever.
        // Harness の一時障害で、行はセッション A 用に準備されたが未受理である。退役してセッション B
        // に関連付け直した後、アダプターは同一の発生を再送する。解放前に固定済みの A で再生を試みると A
        // はクローズ済みで応答できず、未コミットと確認できる。準備行を解放して B 用に準備し直す。
        // 競合として拒否して停止済みの関連付けに識別情報を占有させ続けることはない。
        String first = createSession(WORKSPACE);
        bind(first);
        harness.failTransientOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(503));
        assertThat(ledgerRows(first)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("staged");
        service.retire(TENANT, channel, new PrWatchRetireRequest(OWNER, REPO, PR));
        // CLOSED is terminal: the pinned Session can never accept the input,
        // so the replay against it fails and the receipt is releasable.
        // CLOSED は終端であり、固定されたセッションは二度と入力を受理しない。このセッションでの再生は
        // 失敗し、受領記録を解放できる。
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, first);
        String second = createSession(WORKSPACE);
        bind(second);
        PrWatchAdmission admission = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text"));
        assertThat(admission.sessionId()).isEqualTo(second);
        assertThat(admission.replayed()).isFalse();
        assertThat(ledgerRows(first)).isEmpty();
        assertThat(ledgerRows(second)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("admitted");
    }

    @Test
    void aCommittedStagedRowIsNotRedeliveredToTheReboundSession() {
        // The Harness committed the input into Session A, then the answer
        // was lost before admit(): the row stays staged while A already
        // acted on the occurrence. After retire + rebind to Session B (A
        // stays alive), the re-inject must replay against the pinned
        // Session, admit its row and return the original admission — never
        // release and re-deliver the occurrence to B as a fresh turn.
        // Harness はセッション A に入力をコミットしたが、admit() 前に応答を失った。行は staged
        // のままでも、A はすでにその発生を処理した。A が生存したまま退役して B に再関連付けした後、
        // 再入力は固定済みの A で再生し、その行を受理済みにして元の受付を返す。行を解放して B
        // に新しいターンとして再配送してはならない。
        String first = createSession(WORKSPACE);
        bind(first);
        harness.loseAnswerOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOf(IllegalStateException.class);
        assertThat(ledgerRows(first)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("staged");
        service.retire(TENANT, channel,
                new PrWatchRetireRequest(OWNER, REPO, PR));
        String second = createSession(WORKSPACE);
        bind(second);
        PrWatchAdmission admission = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text"));
        // B received no input: the only commit is A's original one.
        // B に届いた入力はなく、コミットは A の最初の 1 件だけである。
        assertThat(harness.commits).singleElement()
                .satisfies(commit -> assertThat(commit.sessionId())
                        .isEqualTo(first));
        assertThat(admission.sessionId()).isEqualTo(first);
        assertThat(admission.replayed()).isTrue();
        assertThat(ledgerRows(first)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("admitted");
        assertThat(ledgerRows(second)).isEmpty();
    }

    @Test
    void aStagedRowIsNotReplayedIntoASessionThatLeftTheWorkspace() {
        // A staged receipt for Session A survives a retire. A then leaves the
        // instance's Workspace (still ACTIVE). After rebind to Session B the
        // re-inject must revalidate the pinned Session against the current
        // Workspace and refuse to replay into A — release the row and deliver
        // to B instead, never landing PR-watch content outside the owner's
        // grant. The Harness resolves a Session by id and would answer A, so
        // only the Workspace revalidation can refuse the replay.
        // A 用に準備した受領記録が退役後も残り、ACTIVE のまま A がインスタンスの Workspace から離れた
        // 場合を扱う。B に再関連付けした後の再入力では、固定済みの A が現在の Workspace に属すかを再検証
        // する。A への再生を拒否して行を解放し、代わりに B に届け、所有者が許可されていない場所には
        // PR-watch の内容を送らない。Harness は ID でセッションを解決して A に応答し得るため、この再生を
        // 拒否できるのは Workspace の再検証だけである。
        String first = createSession(WORKSPACE);
        bind(first);
        harness.failTransientOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(503));
        assertThat(ledgerRows(first)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("staged");
        service.retire(TENANT, channel,
                new PrWatchRetireRequest(OWNER, REPO, PR));
        jdbc.update("UPDATE ma_session SET workspace_id = ?"
                + " WHERE tenant_id = ? AND session_id = ?",
                OTHER_WORKSPACE, TENANT, first);
        String second = createSession(WORKSPACE);
        bind(second);
        PrWatchAdmission admission = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text"));
        assertThat(admission.sessionId()).isEqualTo(second);
        assertThat(admission.replayed()).isFalse();
        assertThat(harness.commits).singleElement()
                .satisfies(commit -> assertThat(commit.sessionId())
                        .isEqualTo(second));
        assertThat(ledgerRows(first)).isEmpty();
        assertThat(ledgerRows(second)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("admitted");
    }

    @Test
    void anOutcomeUnknownReplayDoesNotReleaseThePinnedRow() {
        // The replay against the pinned Session fails with an outcome-unknown
        // transport error: it may have committed. The row must stay pinned to
        // A (retryable), never released and re-delivered to B. Once the replay
        // can answer, A's original admission is returned.
        // 固定済みセッションへの再生が結果不明の通信エラーで失敗した場合、すでにコミットした可能性が
        // ある。行は再試行可能なまま A に固定し、解放して B に再配送しない。再生が応答できるようになれ
        // ば、A の最初の受付結果を返す。
        String first = createSession(WORKSPACE);
        bind(first);
        harness.failTransientOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(503));
        service.retire(TENANT, channel,
                new PrWatchRetireRequest(OWNER, REPO, PR));
        String second = createSession(WORKSPACE);
        bind(second);
        harness.failUnknownOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(503));
        assertThat(ledgerRows(first)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("staged");
        assertThat(ledgerRows(second)).isEmpty();
        assertThat(harness.commits).isEmpty();
        PrWatchAdmission admission = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text"));
        assertThat(admission.sessionId()).isEqualTo(first);
        assertThat(admission.replayed()).isFalse();
        assertThat(harness.commits).singleElement()
                .satisfies(commit -> assertThat(commit.sessionId())
                        .isEqualTo(first));
        assertThat(ledgerRows(second)).isEmpty();
    }

    // 【補足】Harness が決定的な拒否（400、再試行しても変わらない）を返した場合は、確実に未コミットなので
    // 準備済みの台帳行を解放（削除）する。残すと誰も片付けない孤立した行になる。
    @Test
    void aDeterministicRefusalReleasesTheStagedRow() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        harness.refuseDeterministicOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(400));
        // A refusal verdict proves non-commit: the staged receipt is released,
        // not orphaned for a binding the adapter will poison and unsubscribe.
        // 拒否の判定は未コミットを証明する。アダプターが無効とみなして購読解除する関連付けに準備済みの
        // 受領記録を残さず、解放する。
        String inputId = PrWatchOperations.prWatchInputId(TENANT, channel,
                OWNER, REPO, PR, "ci_failure", HEAD, 1);
        assertThat(injections.find(TENANT, inputId)).isEmpty();
        assertThat(ledgerRows(sessionId)).isEmpty();
    }

    @Test
    void aConcurrentAdmissionOfTheSameOccurrenceIsNotAConflict() {
        // A concurrent inject of the same occurrence already admitted the row
        // to this Session between submit and admit: admit() matches no staged
        // row, but the re-read shows the same-Session admission — return it,
        // not a false 409.
        // 送信から admit の間に別の同一発生の入力がこのセッションの行を受理済みにした場合、admit()
        // に一致する準備行はない。再読して同じセッションへの受付を確認できるので、不正な 409
        // を返さずその結果を返す。
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        // 【補足】競合状態を決定的に再現する仕掛け: 本物の JDBC 実装に委譲するラッパーを匿名クラスで作り、
        // 1 回目の admit() だけ「DB は更新したのに結果を null で返す」ようにする（＝別スレッドが先に受理した
        // 状態をサービスから見せる）。boolean[] を使うのは、匿名クラス内から書き換えられる可変フラグにするため
        // （Java のラムダ/匿名クラスは実質 final なローカル変数しか参照できない）。
        final boolean[] swallowOnce = {true};
        PrWatchInjectionRepository racing = new PrWatchInjectionRepository() {
            private final JdbcPrWatchInjectionRepository delegate =
                    new JdbcPrWatchInjectionRepository(jdbc);

            @Override
            public PrWatchInjection findOrCreate(PrWatchInjection candidate) {
                return delegate.findOrCreate(candidate);
            }

            @Override
            public Optional<PrWatchInjection> find(String tenantId,
                    String inputId) {
                return delegate.find(tenantId, inputId);
            }

            @Override
            public PrWatchInjection admit(String tenantId, String inputId,
                    String admitSessionId) {
                PrWatchInjection result = delegate.admit(tenantId, inputId,
                        admitSessionId);
                if (swallowOnce[0]) {
                    swallowOnce[0] = false;
                    return null;
                }
                return result;
            }

            @Override
            public boolean releaseStaged(String tenantId, String inputId) {
                return delegate.releaseStaged(tenantId, inputId);
            }
        };
        ManagedPrWatchService racingService = new ManagedPrWatchService(
                instances, sessionQueries, bindings, racing, harness, mapper);
        PrWatchAdmission admission = racingService.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text"));
        assertThat(admission.sessionId()).isEqualTo(sessionId);
        assertThat(admission.replayed()).isFalse();
        assertThat(ledgerRows(sessionId)).singleElement()
                .extracting(row -> row.get("state")).isEqualTo("admitted");
    }

    // 【補足】リポジトリ（JdbcPrWatchInjectionRepository）単体の不変条件: findOrCreate() に最初から
    // state=admitted の候補を渡すと IllegalArgumentException になり、行は作られない。
    @Test
    void findOrCreateRefusesACandidateThatClaimsAdmission() {
        String sessionId = createSession(WORKSPACE);
        PrWatchBindingView binding = bind(sessionId);
        String inputId = PrWatchOperations.prWatchInputId(TENANT, channel,
                OWNER, REPO, PR, "ci_failure", HEAD, 1);
        // Ingress only ever stages: admission is recorded by admit() after
        // the Harness commits, never claimed by the candidate itself.
        // 受信経路は準備だけを行う。受理を記録するのは Harness のコミット後の admit() で、候補自身が受理
        // 済みと申告することはない。
        PrWatchInjection candidate = new PrWatchInjection(TENANT, inputId,
                channel, binding.bindingId(), sessionId, OWNER, REPO, PR,
                "ci_failure", HEAD, 1, "checks: build / test", "text",
                "admitted", 0, 0);
        assertThatThrownBy(() -> injections.findOrCreate(candidate))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(injections.find(TENANT, inputId)).isEmpty();
    }

    // 【補足】一時障害で staged のまま残った行に対し、admit() は「その行が指すセッション」を指定した場合だけ
    // admitted に切り替える（SQL の WHERE 条件にセッション ID を含める楽観的な状態遷移）。
    @Test
    void admitOnlyFlipsTheStagedRowOfTheExpectedSession() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        harness.failTransientOnce = true;
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(503));
        String inputId = PrWatchOperations.prWatchInputId(TENANT, channel,
                OWNER, REPO, PR, "ci_failure", HEAD, 1);
        // A concurrent rebind must not let admit() flip another Session's
        // row: the identity predicate matches no staged row, so the result
        // is null and the row keeps its owner.
        // 並行した再関連付けで admit() が別セッションの行を切り替えてはならない。同一性条件が準備行に
        // 一致しなければ結果は null で、行は元の所有者を維持する。
        assertThat(injections.admit(TENANT, inputId, "session-other")).isNull();
        assertThat(injections.find(TENANT, inputId)).get()
                .extracting(PrWatchInjection::state).isEqualTo("staged");
        assertThat(injections.admit(TENANT, inputId, sessionId)).isNotNull();
        assertThat(injections.find(TENANT, inputId)).get()
                .extracting(PrWatchInjection::state).isEqualTo("admitted");
    }

    // 【補足】遷移の種類や head SHA が違えば別の出来事として別の inputId になり、それぞれ台帳行ができる
    // （重複排除が広すぎて正当な通知を捨てないことの確認）。
    @Test
    void distinctTransitionsAndHeadsDeriveDistinctInputs() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        PrWatchAdmission failure = service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "red"));
        PrWatchAdmission moved = service.inject(TENANT, channel,
                inject("head_change", "b".repeat(40), "moved"));
        PrWatchAdmission movedAgain = service.inject(TENANT, channel,
                inject("head_change", "c".repeat(40), "moved again"));
        assertThat(List.of(failure.inputId(), moved.inputId(),
                movedAgain.inputId())).doesNotHaveDuplicates();
        assertThat(ledgerRows(sessionId)).hasSize(3);
    }

    @Test
    void aRecurrenceWithANewEpisodeDerivesANewInput() {
        String sessionId = createSession(WORKSPACE);
        service.create(TENANT, channel, new PrWatchCreateRequest(sessionId,
                OWNER, REPO, PR, List.of("merge_conflict")));
        PrWatchAdmission first = service.inject(TENANT, channel,
                inject("merge_conflict", HEAD, 1, "dirty"));
        // dirty -> clean -> dirty on the SAME head: a legitimate recurrence
        // is a new episode and must not dedupe into the first admission.
        // 同じ HEAD で dirty、clean、再び dirty と遷移した場合、正当な再発は新たなエピソードである。
        // 最初の受付と重複排除してはならない。
        PrWatchAdmission recurrence = service.inject(TENANT, channel,
                inject("merge_conflict", HEAD, 2, "dirty again"));
        assertThat(recurrence.inputId()).isNotEqualTo(first.inputId());
        assertThat(recurrence.replayed()).isFalse();
        assertThat(ledgerRows(sessionId)).hasSize(2);
        // A redelivery of the SAME occurrence still replays its admission.
        // 同じ発生そのものを再配送した場合は、引き続き元の受付を再生する。
        assertThat(service.inject(TENANT, channel,
                inject("merge_conflict", HEAD, 2, "dirty again")).replayed())
                .isTrue();
        assertThat(ledgerRows(sessionId)).hasSize(2);
    }

    // 【補足】チャネルが切断状態（disconnected）なら channel_disconnected、別テナントから同じチャネル ID を
    // 指定しても channel_not_found（テナント間でチャネルが見えないこと）を確認する。
    @Test
    void injectRequiresAConnectedChannelAndTheRightTenant() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        instances.setState(TENANT, channel, "disconnected");
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("channel_disconnected"));
        assertThatThrownBy(() -> service.inject("tenant-other", channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("channel_not_found"));
    }

    @Test
    void ownershipMoveRefusedWhilePrWatchBindingsRetained() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId); // a PR-watch binding, zero channel route bindings（PR-watch のバインディングが 1 件あり、チャネルルートのバインディングは 0 件である。）
        // Re-registering the same channel into another Workspace must be
        // refused: the retained PR-watch binding still names a Session of the
        // old Workspace. Counting only ma_channel_binding would let the move
        // through and inject into a Session the new owner's grant never covered.
        // 同じチャネルを別の Workspace に再登録することは拒否する。保持済みの PR-watch バインディングが
        // 元の Workspace のセッションを示すためである。ma_channel_binding だけを数えると移動を認め、
        // 新しい所有者の許可範囲外のセッションに入力を送ってしまう。
        assertThatThrownBy(() -> channels.register(TENANT, channel,
                new RegisterChannelRequest("github", "bot-account", 2, ACTOR,
                        OTHER_WORKSPACE, ".",
                        new ChannelPolicy("github", "allowlist",
                                List.of("maintainer"), "followup"))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode())
                            .isEqualTo("channel_ownership_conflict");
                });
    }

    @Test
    void keepsTheOwnershipGuardAtomicAgainstARacingPrWatchBind()
            throws InterruptedException {
        // The ownership-move UPDATE counts PR-watch bindings in its own
        // subquery: a bind committed between the pre-check and the write
        // must still flatten the write to zero rows. The channel starts
        // with zero bindings of either class, so the pre-check passes and
        // only the UPDATE's own count can refuse the move.
        //
        // 日本語
        // 所有者移動の UPDATE は、自身のサブクエリで PR-watch の関連付けを数える。事前検査と書き込みの
        // 間にコミットされた関連付けがあっても、書き込みの更新行数は 0 にならなければならない。チャネルは
        // どちらの種類の関連付けも 0 件の状態から始めるので事前検査は通り、移動を拒否できるのは
        // UPDATE 自身の件数チェックだけになる。
        // 【補足】競合を確実に起こす手順（CountDownLatch でスレッドの順序を固定する）:
        // 1. latching（JdbcTemplate の匿名サブクラス）は、事前検査の SELECT COUNT(*) を実行した直後に
        //    atCount を開放し、bound が開放されるまで待機する。
        // 2. 別スレッド binder は atCount を待ち、事前検査が終わった瞬間に PR-watch の関連付けを挿入して bound を開放する。
        // 3. メインスレッドの register() は UPDATE に進み、サブクエリが新しい関連付けを数えて更新 0 行 →
        //    IllegalStateException("channel_ownership_conflict") になる。
        java.util.concurrent.CountDownLatch atCount =
                new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch bound =
                new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.atomic.AtomicLong preCheck =
                new java.util.concurrent.atomic.AtomicLong(-1);
        JdbcTemplate latching = new ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> T queryForObject(String sql, Class<T> requiredType,
                    Object... args) {
                T value = super.queryForObject(sql, requiredType, args);
                if (sql.contains(
                        "SELECT COUNT(*) FROM ma_channel_binding")) {
                    preCheck.set(((Number) value).longValue());
                    atCount.countDown();
                    try {
                        bound.await();
                    } catch (InterruptedException error) {
                        throw new RuntimeException(error);
                    }
                }
                return value;
            }
        };
        JdbcChannelInstanceStore.ChannelInstance snapshot = instances
                .findInstance(TENANT, channel).orElseThrow();
        JdbcChannelInstanceStore racingStore =
                new JdbcChannelInstanceStore(latching);
        String sessionId = createSession(WORKSPACE);
        Thread binder = new Thread(() -> {
            try {
                atCount.await();
                bindings.bind(new PrWatchBinding(TENANT, channel,
                        PrWatchOperations.prWatchBindingId(TENANT, channel,
                                OWNER, REPO, PR),
                        OWNER, REPO, PR, sessionId, "[\"ci_failure\"]", 0));
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            } finally {
                bound.countDown();
            }
        });
        binder.start();
        try {
            IllegalStateException error = assertThrows(
                    IllegalStateException.class,
                    () -> racingStore.register(
                            new JdbcChannelInstanceStore.ChannelInstance(TENANT,
                                    channel, "github", "bot-account", 2,
                                    "connected", "other-actor", WORKSPACE, ".",
                                    snapshot.policyJson(), 0, 0)));
            assertThat(error.getMessage())
                    .isEqualTo("channel_ownership_conflict");
        } finally {
            binder.interrupt();
            binder.join(10_000);
        }
        // The pre-check saw zero bindings: the refusal came from the
        // UPDATE's own PR-watch count, not from the earlier SELECT. The
        // stored connection keeps its owner and the raced-in binding stays.
        // 事前検査ではバインディングが 0 件だったため、拒否したのは先の SELECT ではなく UPDATE
        // 自身が数えた PR-watch の件数である。保存済み接続は所有者を維持し、途中で追加された
        // バインディングも残る。
        assertThat(preCheck.get()).isZero();
        assertThat(instances.findInstance(TENANT, channel)).get()
                .extracting(JdbcChannelInstanceStore.ChannelInstance::actorId)
                .isEqualTo(ACTOR);
        assertThat(bindings.findBinding(TENANT, channel, OWNER, REPO, PR))
                .isPresent();
    }

    @Test
    void injectRefusesAndRetiresWhenTheBoundSessionIsGone() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        jdbc.update("UPDATE ma_session SET status = 'DELETED'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, sessionId);
        // inject re-validates the bound Session's Workspace/liveness and fails
        // closed instead of starting a turn in a Session that is gone.
        // inject は関連付け済みセッションの Workspace と生存状態を再検証し、なくなったセッションでターン
        // を開始せず拒否する。
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode())
                                .isEqualTo("session_not_found"));
        // The dead binding is lazily retired so the PR can be rebound.
        // 無効になった関連付けを必要時に退役させ、PR を再び関連付けられるようにする。
        assertThat(bindings.findBinding(TENANT, channel, OWNER, REPO, PR))
                .isEmpty();
        String fresh = createSession(WORKSPACE);
        assertThat(bind(fresh).sessionId()).isEqualTo(fresh);
    }

    @Test
    void injectRefusesAndRetiresWhenTheBoundSessionIsClosed() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        jdbc.update("UPDATE ma_session SET status = 'CLOSED'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, sessionId);
        // CLOSED is terminal — the Session can never accept an input again.
        // inject fails closed with the liveness refusal, and the lazy-retire
        // fires on session_not_active too, so the PR can be rebound instead
        // of being blocked by the dead binding forever.
        // CLOSED は終端で、そのセッションは二度と入力を受け付けない。inject は生存条件によって拒否し、
        // session_not_active でも必要時の退役を行う。停止済みの関連付けが永久に PR の再関連付けを妨げる
        // ことを防ぐ。
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("session_not_active");
                });
        assertThat(bindings.findBinding(TENANT, channel, OWNER, REPO, PR))
                .isEmpty();
        String fresh = createSession(WORKSPACE);
        assertThat(bind(fresh).sessionId()).isEqualTo(fresh);
    }

    @Test
    void injectRefusesAnUnadmittableWrappedPromptBeforeStaging() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        // A raw text at the wire maximum wraps past the Harness char cap. The
        // route must refuse before staging, or the row would stay staged
        // forever and every redelivery would replay the un-admittable payload.
        // 通信上の上限ぴったりの生テキストでも、プロンプト用に包む（wrap）と Harness の文字数上限を超える。
        // ルートは準備（staging）の前に拒否しなければならない。さもないと行が永久に staged のまま残り、
        // 再配送のたびに受理不能なペイロードを再送し続けることになる。
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, "x".repeat(32_000))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_request");
                });
        assertThat(ledgerRows(sessionId)).isEmpty();
        assertThat(harness.calls).isEmpty();
    }

    @Test
    void injectRefusesEvidenceOverTheCharacterBoundBeforeStaging() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        // Defence in depth beside the @Size wire bound: the service itself
        // refuses evidence past the contract's character cap.
        // 通信時の @Size 上限に加え、サービス本体でも契約の文字数上限を超えた証拠を拒否する。
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                new PrWatchInjectRequest(OWNER, REPO, PR, "ci_failure", HEAD,
                        1, "x".repeat(4_001), "text")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_request");
                });
        assertThat(ledgerRows(sessionId)).isEmpty();
        assertThat(harness.calls).isEmpty();
    }

    @Test
    void injectRefusesAnEnvelopeOverTheByteBoundBeforeStaging() {
        String sessionId = createSession(WORKSPACE);
        bind(sessionId);
        // Each control character JSON-serializes to a 6-byte escape: 12000
        // of them stay under the wrapped char cap yet push the envelope past
        // the byte cap — the branch the plain-text char-bound test never
        // reaches.
        // 制御文字は JSON にすると 1 文字あたり 6 バイトのエスケープ（U+0001 なら「バックスラッシュ + u0001」）になる。12000 個なら
        // 包んだ後の文字数上限には収まるが、エンベロープのバイト数上限は超える。普通のテキストで文字数上限を
        // 試すテストでは到達しない分岐を、ここで通す。
        String text = "\u0001".repeat(12_000);
        String wrapped = PrWatchOperations.prWatchInputText(OWNER, REPO, PR,
                "ci_failure", HEAD, "checks: build / test", text);
        assertThat(wrapped.length())
                .isLessThanOrEqualTo(PrWatchOperations.MAX_TEXT_CHARS);
        assertThatThrownBy(() -> service.inject(TENANT, channel,
                inject("ci_failure", HEAD, text)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(400);
                    assertThat(error.getCode()).isEqualTo("invalid_request");
                });
        assertThat(ledgerRows(sessionId)).isEmpty();
        assertThat(harness.calls).isEmpty();
    }

    // 【補足】Call: Harness への呼び出し 1 回分（宛先セッションと本文）。record は Java 16+ の不変データクラス。
    private record Call(String sessionId, Map<String, Object> body) {
    }

    // 【補足】本物の Harness の代わりに使うテスト用実装（HarnessConnector インターフェースを実装）。
    // PR-watch が使う runChannelOperation() だけを実装し、他のメソッドはダミー応答か未対応例外にしてある。
    // calls: 呼び出しをすべて記録（失敗した呼び出しも含む）、inputs/commits: 実際にコミットされた入力。
    // 各 xxxOnce フラグを true にすると、次の 1 回だけ対応する障害を起こして自動で false に戻る:
    //   loseAnswerOnce          … コミットした後で応答を失う（IllegalStateException）
    //   failTransientOnce       … コミット前の一時障害（HarnessFailure、サービスは 503 にする）
    //   failUnknownOnce         … 結果不明の通信障害（HarnessTransportFailure、コミット有無が分からない）
    //   refuseDeterministicOnce … 再試行しても変わらない 400 拒否（HarnessHttpFailure）
    static final class RecordingHarness implements HarnessConnector {
        final List<Call> calls = new ArrayList<>();
        /** Committed inputs keyed by Session + input id: each Session has
         * its own journal, so the same input id committed into two Sessions
         * is two commits, exactly as the hosted funnel records them.
         *
         * 日本語
         * コミット済みの入力はセッションと入力 ID の組で識別する。セッションごとに独立したジャーナルを
         * 持つため、同じ入力 ID を 2 つのセッションにコミットすれば、ホスト型の共通処理が記録するとおり
         * 2 コミットとなる。 */
        final Map<String, Map<String, Object>> inputs = new LinkedHashMap<>();
        /** First-time commits, each naming the Session that received it. （各入力の初回コミットと、それを受け取ったセッション。） */
        final List<Call> commits = new ArrayList<>();
        boolean loseAnswerOnce;
        boolean failTransientOnce;
        boolean failUnknownOnce;
        boolean refuseDeterministicOnce;
        private final SessionQueryStore sessions;

        RecordingHarness(SessionQueryStore sessions) {
            this.sessions = sessions;
        }

        @Override
        public boolean isAvailable() {
            return true;
        }

        @Override
        public Attachment createOrLoad(String tenantId, String sessionId,
                boolean loadExisting) {
            return new Attachment("boot");
        }

        @Override
        public Admission submit(String tenantId, String sessionId,
                String promptId, List<Map<String, Object>> input,
                String payloadDigest) {
            throw new UnsupportedOperationException();
        }

        @Override
        public SourceStream stream(String tenantId, String sessionId,
                long lastEventId, String eventEpoch) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void cancel(String tenantId, String sessionId) {
        }

        @Override
        public void rename(String tenantId, String sessionId, String title) {
        }

        @Override
        public String closeSession(String tenantId, String sessionId) {
            return "boot";
        }

        @Override
        public Map<String, Object> runChannelOperation(String tenantId,
                String sessionId, Map<String, Object> body) {
            calls.add(new Call(sessionId, new LinkedHashMap<>(body)));
            assertThat(body.get("kind")).isEqualTo("submit_pr_event_input");
            // A non-ACTIVE Session can never accept an input again, as the
            // hosted funnel refuses it: a replay against a dead binding
            // fails instead of answering.
            // ACTIVE でなくなったセッションは、ホスト型の共通処理で拒否されるため再び入力を受理できない。
            // 無効な関連付けに再生しても、応答することなく失敗する。
            SessionRecord session = sessions.findSession(tenantId, sessionId)
                    .orElse(null);
            if (session == null || !"ACTIVE".equals(session.status())) {
                throw new HarnessFailure("the session is not active");
            }
            if (failTransientOnce) {
                failTransientOnce = false;
                throw new HarnessFailure("transient harness failure");
            }
            if (failUnknownOnce) {
                failUnknownOnce = false;
                throw new HarnessTransportFailure("outcome unknown", null);
            }
            if (refuseDeterministicOnce) {
                refuseDeterministicOnce = false;
                throw new HarnessHttpFailure("refused", null, 400,
                        "{\"code\":\"invalid_request\"}",
                        Map.of("code", "invalid_request"));
            }
            // 【補足】本物の Harness の重複排除を模す: (セッション, inputId) が初出ならコミットとして記録し、
            // 既出なら replayed=true で同じ結果を返す。区切りに NUL 文字を使い、ID 同士の連結が衝突しないようにしている。
            String inputId = String.valueOf(body.get("inputId"));
            String journalKey = sessionId + "\u0000" + inputId;
            boolean replayed = inputs.containsKey(journalKey);
            if (inputs.putIfAbsent(journalKey, body) == null) {
                commits.add(new Call(sessionId, new LinkedHashMap<>(body)));
            }
            if (loseAnswerOnce) {
                loseAnswerOnce = false;
                throw new IllegalStateException("answer lost after commit");
            }
            Map<String, Object> answer = new LinkedHashMap<>();
            answer.put("operationId", body.get("operationId"));
            answer.put("state", "settled");
            answer.put("inputId", inputId);
            answer.put("turnId", inputId);
            answer.put("replayed", replayed);
            return answer;
        }
    }
}
