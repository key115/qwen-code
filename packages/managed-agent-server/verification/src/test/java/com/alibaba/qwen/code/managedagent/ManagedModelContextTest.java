package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Session の「モデルコンテキスト情報」（直近のモデル呼び出しで使った入力トークン数と
// コンテキストウィンドウの大きさ＝ Web Shell のコンテキスト使用量バッジ）と「モデル診断・統計」（トークン統計など）を、
// Harness が書くジャーナル（model.attempt イベント＋使用量リソース）から投影・読み出す処理を検証するテスト。
// - 書き込み側: ExtensionRecordJournal で、Harness と同じ形式のトランザクション（hostedModelAttempt）をコミットする。
// - 読み出し側: JdbcManagedExtensionRecordStore.findModelContexts() / findModelDiagnostics()。
// - 方針: 不明・不正・古いデータを「既知の古い値」で埋め合わせない（分からないものは null）。外部へ漏らしてよい項目だけ返す。
// - 準備で Connection を動的プロキシで包み、prepareStatement の回数（statements）を数えて、一括読み出しが 1 クエリで済むかも確認する。
// MySQL 版は ManagedModelDiagnosticsMySqlIT（dataSource() を上書き）。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelContext;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class ManagedModelContextTest {
    private static final String TENANT = "model-context-tenant";
    private static final String WORKSPACE = "model-context-workspace";
    private static final String USAGE_KIND = "managed-hosted-model-usage";
    private final ObjectMapper json = new ObjectMapper();
    private final AtomicInteger statements = new AtomicInteger();
    private ManagedSchemaJdbcTemplate jdbc;
    private JdbcManagedSessionStore sessions;
    private JdbcManagedExtensionRecordStore records;
    private TransactionTemplate transactions;

    // 【補足】スキーマを作り、DataSource を DelegatingDataSource＋動的プロキシで包んで SQL 文の準備回数を数えられるようにした上で、
    // レコードストア・Session ストア・トランザクションを組み立てる。
    @BeforeEach
    void setUp() {
        var source = dataSource();
        ManagedSchema.initialize(source);
        var counted = new DelegatingDataSource(source) {
            @Override
            public java.sql.Connection getConnection() throws java.sql.SQLException {
                var connection = super.getConnection();
                return (java.sql.Connection) java.lang.reflect.Proxy.newProxyInstance(
                        getClass().getClassLoader(), new Class<?>[] {java.sql.Connection.class},
                        (proxy, method, arguments) -> {
                            if (method.getName().equals("prepareStatement")) {
                                statements.incrementAndGet();
                            }
                            try {
                                return method.invoke(connection, arguments);
                            } catch (java.lang.reflect.InvocationTargetException error) {
                                throw error.getCause();
                            }
                        });
            }
        };
        jdbc = new ManagedSchemaJdbcTemplate(counted);
        records = new JdbcManagedExtensionRecordStore(jdbc);
        sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, records);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(counted));
    }

    // 【補足】DB を差し替えるためのフック（既定はテストごとの H2 インメモリ DB）。
    protected javax.sql.DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:model-context-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    // 【補足】診断データは 2 種類の運び手（carrier）で届く: Turn 完了時の統計（STATS_KIND, turn.settled）と、
    // メインのモデル呼び出し（MAIN_KIND, model.attempt）。統計 1 → メイン 2 → 古い統計 1 の再到着、の順にコミットしても、
    // 最新の snapshotRevision=2 が保たれ（巻き戻らない）、レコード・参照行は 2 件のまま（同じ参照を二重に数えない）。
    // 他テナントからは見えない。
    @Test
    void diagnosticsFoldAcrossCarriersWithoutRewindingOrCountingAReferenceAgain() throws Exception {
        var journal = open(TENANT, "diagnostics", true);
        ObjectNode first = diagnosticBody("snapshot-zero", 1);
        commit(journal, diagnosticRequest(journal, "turn-before", first, ManagedModelDiagnostics.STATS_KIND, "completed"));
        ObjectNode main = diagnosticBody("main-zero", 2);
        var latest = diagnosticRequest(journal, "main", main, ManagedModelDiagnostics.MAIN_KIND, "output_committed");
        commit(journal, latest);
        commit(journal, diagnosticRequest(journal, "turn-after", first, ManagedModelDiagnostics.STATS_KIND, "completed"));

        var saved = records.findModelDiagnostics(TENANT, "diagnostics");
        assertThat(saved.statistics().path("snapshotRevision").longValue()).isEqualTo(2);
        assertThat(saved.statisticsSequence()).isEqualTo(latest.firstSequence());
        assertThat(saved.contextSequence()).isEqualTo(latest.firstSequence());
        assertThat(saved.stale()).isFalse();
        assertThat(context("diagnostics").modelId()).isEqualTo("qwen-test");
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head WHERE session_id = ?",
                Boolean.class, "diagnostics")).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind = 'SESSION_RECORD'", Integer.class)).isEqualTo(2);
        assertThat(records.findModelDiagnostics("another-tenant", "diagnostics").statistics()).isNull();
    }

    // 【補足】中断（abandoned）された呼び出しは、統計（エラー件数 1）は更新するが、コンテキスト（使用量）は
    // 直前に確定した呼び出しのものを保持する（失敗した呼び出しの不完全な値で上書きしない）。
    @Test
    void anAbandonedInvocationUpdatesStatisticsAndKeepsThePreviousCommittedContext() throws Exception {
        var journal = open(TENANT, "failed-diagnostic", true);
        var first = diagnosticRequest(journal, "main", diagnosticBody("main-zero", 1), ManagedModelDiagnostics.MAIN_KIND, "output_committed");
        commit(journal, first);
        ObjectNode failure = diagnosticBody("main-zero", 2).putNull("context");
        failure.withObject("/statistics").withObject("/totals").withObject("/requests").put("total", 1).put("error", 1);
        failure.withObject("/statistics").withObject("/sources").withObject("/main").withObject("/requests").put("total", 1).put("error", 1);
        commit(journal, diagnosticRequest(journal, "failed", failure, ManagedModelDiagnostics.MAIN_KIND, "abandoned"));
        var saved = records.findModelDiagnostics(TENANT, "failed-diagnostic");
        assertThat(saved.contextSequence()).isEqualTo(first.firstSequence());
        assertThat(saved.statistics().path("totals").path("requests").path("error").longValue()).isEqualTo(1);
    }

    // 【補足】同じ snapshotRevision で内容が違う統計（observedAt だけ変えたもの）は "conflicting" で拒否され、
    // トランザクション全体がロールバックされる（readRevision も統計値も元のまま）。
    @Test
    void conflictingStatisticsRevisionRollsBackTheOriginalTransaction() throws Exception {
        var journal = open(TENANT, "stats-conflict", true);
        commit(journal, diagnosticRequest(journal, "first", diagnosticBody("snapshot-zero", 1), ManagedModelDiagnostics.STATS_KIND, "completed"));
        long revision = records.findModelDiagnostics(TENANT, "stats-conflict").readRevision();
        ObjectNode conflict = diagnosticBody("snapshot-zero", 1);
        conflict.withObject("/statistics").put("observedAt", 1234);
        assertThatThrownBy(() -> commit(journal, diagnosticRequest(journal, "conflicting", conflict,
                ManagedModelDiagnostics.STATS_KIND, "completed"))).isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("conflicting");
        assertThat(records.findModelDiagnostics(TENANT, "stats-conflict").readRevision()).isEqualTo(revision);
        assertThat(records.findModelDiagnostics(TENANT, "stats-conflict").statistics().path("observedAt").longValue()).isEqualTo(0);
    }

    // 【補足】累積カウンター（overflow のリクエスト数）が減るような更新は "cannot decrease" で拒否・ロールバックされる。
    // 累積値は単調増加でなければならないため。
    @Test
    void decreasingOverflowStatisticsRollBackTheOriginalTransaction() throws Exception {
        var journal = open(TENANT, "overflow-regression", true);
        ObjectNode first = diagnosticBody("snapshot-zero", 1);
        for (String field : List.of("totals", "sources/main", "overflow")) {
            first.withObject("/statistics/" + field + "/requests").put("total", 2).put("success", 2);
        }
        commit(journal, diagnosticRequest(journal, "first", first, ManagedModelDiagnostics.STATS_KIND, "completed"));
        long revision = records.findModelDiagnostics(TENANT, "overflow-regression").readRevision();
        ObjectNode next = first.deepCopy();
        next.withObject("/statistics").put("snapshotRevision", 2);
        next.withObject("/statistics/overflow/requests").put("total", 1).put("success", 1);
        assertThatThrownBy(() -> commit(journal, diagnosticRequest(journal, "regressing", next,
                ManagedModelDiagnostics.STATS_KIND, "completed"))).isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("cannot decrease");
        var saved = records.findModelDiagnostics(TENANT, "overflow-regression");
        assertThat(saved.readRevision()).isEqualTo(revision);
        assertThat(saved.statistics().at("/overflow/requests/total").longValue()).isEqualTo(2);
    }

    // 【補足】小数を含む累積値（rawOutputTokensTotal 38.75 → 38.25）でも減少は拒否される。decimalValue() で比較し、
    // 浮動小数点の丸めで値が変わっていないことも確認する。
    @Test
    void decreasingFractionalRawOutputRollsBackTheOriginalTransaction() throws Exception {
        var journal = open(TENANT, "raw-output-regression", true);
        ObjectNode first = diagnosticBody("snapshot-zero", 1);
        first.withObject("/statistics").put("rawOutputTokensTotal", 38.75);
        commit(journal, diagnosticRequest(journal, "first", first, ManagedModelDiagnostics.STATS_KIND, "completed"));
        long revision = records.findModelDiagnostics(TENANT, "raw-output-regression").readRevision();
        ObjectNode next = first.deepCopy();
        next.withObject("/statistics").put("snapshotRevision", 2).put("rawOutputTokensTotal", 38.25);
        assertThatThrownBy(() -> commit(journal, diagnosticRequest(journal, "regressing", next,
                ManagedModelDiagnostics.STATS_KIND, "completed"))).isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("cannot decrease");
        var saved = records.findModelDiagnostics(TENANT, "raw-output-regression");
        assertThat(saved.readRevision()).isEqualTo(revision);
        assertThat(saved.statistics().path("snapshotRevision").longValue()).isEqualTo(1);
        assertThat(saved.statistics().path("rawOutputTokensTotal").decimalValue()).isEqualByComparingTo("38.75");
    }

    // 【補足】コンテキスト圧縮（context.compacted イベント）の後、診断のコンテキストは読めるが stale=true になり、
    // Web Shell 用のコンテキスト情報は null（バッジを隠す）。次のモデル呼び出しが確定すると stale が解除され、バッジが戻る。
    @Test
    void staleContextRemainsReadableAfterCompactionAndTheBadgeReturnsAfterTheNextModel() throws Exception {
        var journal = open(TENANT, "stale-diagnostic", true);
        commit(journal, diagnosticRequest(journal, "main", diagnosticBody("main-zero", 1), ManagedModelDiagnostics.MAIN_KIND, "output_committed"));
        byte[] summary = "{\"history\":[]}".getBytes(StandardCharsets.UTF_8);
        commit(journal, request(journal, "compact", summary, "managed-message", "unused", 2000, event -> {
            event.put("kind", "context.compacted").put("eventId", "compaction:compact");
            ObjectNode payload = event.putObject("payload").put("compactionId", "compact").put("fromSequence", 1).put("toSequence", 1);
            payload.set("summaryRef", ManagedExtensionRecordStoreTest.hookRef(
                    ManagedExtensionRecordStoreTest.hookResource(ExtensionRecordJournal.resourceId(summary), "managed-message", summary)));
            payload.putArray("replacedMessageIds");
            payload.putNull("tokenCountsRef");
        }));
        var stale = records.findModelDiagnostics(TENANT, "stale-diagnostic");
        assertThat(stale.context().path("model").asText()).isEqualTo("qwen-test");
        assertThat(stale.stale()).isTrue();
        assertThat(context("stale-diagnostic")).isNull();
        commit(journal, diagnosticRequest(journal, "next", diagnosticBody("main-zero", 2), ManagedModelDiagnostics.MAIN_KIND, "output_committed"));
        assertThat(records.findModelDiagnostics(TENANT, "stale-diagnostic").stale()).isFalse();
        assertThat(context("stale-diagnostic")).isNotNull();
    }

    // 【補足】最新のメイン呼び出しがコンテキスト無し（null）なら、古い既知の値に戻らず null になる。
    // contextSequence は最新呼び出しの位置を指し、統計は最新の snapshotRevision=2 になる。
    @Test
    void theLatestMainOutputWithoutContextReplacesAnOlderKnownSnapshot() throws Exception {
        var journal = open(TENANT, "missing-context", true);
        commit(journal, diagnosticRequest(journal, "main", diagnosticBody("main-zero", 1), ManagedModelDiagnostics.MAIN_KIND, "output_committed"));
        var latest = diagnosticRequest(journal, "unknown", diagnosticBody("main-zero", 2).putNull("context"),
                ManagedModelDiagnostics.MAIN_KIND, "output_committed");
        commit(journal, latest);
        var read = records.findModelDiagnostics(TENANT, "missing-context");
        assertThat(read.context()).isNull();
        assertThat(read.contextSequence()).isEqualTo(latest.firstSequence());
        assertThat(read.statistics().path("snapshotRevision").longValue()).isEqualTo(2);
        assertThat(context("missing-context")).isNull();
    }

    // 【補足】開始しただけ（started）の呼び出しはコンテキストも統計も作らず、coverageGaps（網羅性の欠け）も付けない。
    // ジャーナルのリビジョンが進んでいるだけで「旧形式の履歴がある」と誤推定しないことの確認。
    @Test
    void aStartedAttemptDoesNotInferLegacyCoverageFromItsJournalRevision() {
        var journal = open(TENANT, "started-diagnostics", true);
        ObjectNode route = json.createObjectNode().put("version", 1).put("turnId", "turn-1")
                .put("model", "probe").putNull("budget");
        commit(journal, request(journal, "started", ExtensionRecordJournal.bytes(route), "managed-hosted-model-route",
                "started", 1000, event -> {
                    ObjectNode payload = (ObjectNode) event.get("payload");
                    payload.set("routeRef", payload.get("usageRef"));
                    payload.putNull("usageRef").putNull("inputCheckpointRef");
                }));
        var read = records.findModelDiagnostics(TENANT, "started-diagnostics");
        assertThat(read.readRevision()).isEqualTo(2L);
        assertThat(read.context()).isNull();
        assertThat(read.statistics()).isNull();
        assertThat(read.coverageGaps()).isEmpty();
    }

    // 【補足】記録が無い Session と、旧形式の使用量しか無い Session では、観測時刻 observedAt を null のままにする
    // （でっち上げない）。旧形式の場合は coverageGaps に legacy_history が付く。
    @Test
    void absentAndLegacyDiagnosticsKeepUnknownObservationTimes() {
        var missing = records.findModelDiagnostics(TENANT, "absent");
        assertThat(missing.context()).isNull();
        assertThat(missing.statistics()).isNull();
        assertThat(missing.observedAt()).isNull();
        var journal = open(TENANT, "legacy-diagnostics", true);
        commit(journal, request(journal, "legacy", usage("legacy", 10, 100), USAGE_KIND, "output_committed", 1000));
        var legacy = records.findModelDiagnostics(TENANT, "legacy-diagnostics");
        assertThat(legacy.context()).isNull();
        assertThat(legacy.statistics()).isNull();
        assertThat(legacy.observedAt()).isNull();
        assertThat(legacy.coverageGaps()).containsExactly("legacy_history");
    }

    // 【補足】確定したメイン呼び出しの使用量は永続化され、attempts 配列の「最後」の要素（最新のリクエスト）だけを使う。
    // 予算（budget）・秘密のハンドル・モデル別合計などの内部項目は返さない。タスク一覧には現れず、参照行は 1 件。
    @Test
    void committedMainUsageIsDurableAndUsesOnlyTheLatestRequest() {
        var journal = open(TENANT, "main", true);
        var body = usage("actual-model", 120, 1_000);
        body.putObject("budget").put("secretHandle", "private-budget");
        body.putObject("models").put("totalTokenCount", 100_000_000);
        body.withArray("attempts").insert(0, json.createObjectNode()
                .put("promptTokenCount", 900).put("contextWindowSize", 2_000));
        commit(journal, request(journal, "first", body, USAGE_KIND, "output_committed", 1_000));

        var saved = new JdbcManagedExtensionRecordStore(jdbc).findModelContexts(TENANT, List.of("main"));
        assertThat(saved).containsEntry("main", new WebShellModelContext("actual-model", 120L, 1_000L, 1_000));
        assertThat(json.valueToTree(saved.get("main")).toString())
                .doesNotContain("budget", "secretHandle", "totalTokenCount", "models", "route");
        assertThat(records.listTasks(TENANT, "main", null, null, 10).tasks()).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind ="
                + " 'SESSION_RECORD'", Integer.class)).isEqualTo(1);
    }

    // 【補足】first → second の順に確定した後で first を再送しても（replayed）、新しい観測（second）は置き換わらない。
    // 投影行の revision は second の位置、first_sequence は最初の記録位置のまま固定、参照行の owner_revision も second。
    @Test
    void replayCannotReplaceANewerObservationAndFirstSequenceStaysFixed() {
        var journal = open(TENANT, "replay", true);
        var first = request(journal, "first", usage("first", 10, 100), USAGE_KIND,
                "output_committed", 1_000);
        commit(journal, first);
        var second = request(journal, "second", usage("second", 20, 200), USAGE_KIND,
                "output_committed", 900);
        commit(journal, second);
        assertThat(transactions.execute(status -> journal.commit(first)).replayed()).isTrue();

        assertThat(context("replay")).isEqualTo(new WebShellModelContext("second", 20L, 200L, 900));
        var row = jdbc.queryForMap("SELECT revision, first_sequence, gmt_create, settled_at FROM"
                + " ma_session_record WHERE domain = 'hosted_context_usage'");
        assertThat(((Number) row.get("revision")).longValue()).isEqualTo(second.lastSequence());
        assertThat(((Number) row.get("first_sequence")).longValue()).isEqualTo(first.lastSequence());
        assertThat(((Number) row.get("gmt_create")).longValue()).isEqualTo(1_000);
        assertThat(((Number) row.get("settled_at")).longValue()).isEqualTo(900);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind ="
                + " 'SESSION_RECORD'", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT owner_revision FROM ma_resource_ref WHERE"
                + " owner_kind = 'SESSION_RECORD'", Long.class)).isEqualTo(second.lastSequence());
    }

    // 【補足】次の呼び出しはコンテキスト観測を作らない: started / abandoned（未確定）、hook（Hook 用モデル呼び出し）、
    // unbound（ワークスペースに結び付かない Session）、control（制御用 Session）。投影行も 0 件。
    @ParameterizedTest
    @ValueSource(strings = {"started", "abandoned", "hook", "unbound", "control"})
    void unrelatedAttemptsNeverCreateAnObservation(String shape) {
        var journal = open(TENANT, "excluded", !shape.equals("unbound"));
        if (shape.equals("control")) {
            jdbc.update("UPDATE ma_session SET session_kind = 'CONTROL' WHERE session_id = ?", "excluded");
        }
        String kind = shape.equals("hook") ? "managed-hook-model-usage" : USAGE_KIND;
        String state = List.of("started", "abandoned").contains(shape) ? shape : "output_committed";
        commit(journal, request(journal, "excluded", usage("model", 10, 100), kind, state, 1_000));
        assertThat(records.findModelContexts(TENANT, List.of("excluded"))).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record", Integer.class)).isZero();
    }

    // 【補足】既知の観測の後に「新しいが一部不明」な観測が来た場合、古い既知の値へフォールバックしない:
    // old=ウィンドウサイズ無し、null-last=最後の要素が null、invalid-counts=負数など、では不明部分を null にしてモデル名・時刻は新しい値。
    // invalid-json / invalid-model（JSON 破損・空のモデル名）では全体が null。いずれも投影行のリビジョンは新しい記録の位置。
    @ParameterizedTest
    @ValueSource(strings = {"old", "null-last", "invalid-counts", "invalid-json", "invalid-model"})
    void newerUnknownNeverFallsBackToAnOlderKnownSnapshot(String shape) {
        var journal = open(TENANT, "unknown", true);
        commit(journal, request(journal, "known", usage("known-model", 10, 100), USAGE_KIND,
                "output_committed", 1_000));
        ObjectNode next = usage("new-model", 20, 200);
        if (shape.equals("old")) {
            ((ObjectNode) next.withArray("attempts").get(0)).remove("contextWindowSize");
        } else if (shape.equals("null-last")) {
            next.withArray("attempts").addNull();
        } else if (shape.equals("invalid-counts")) {
            ((ObjectNode) next.withArray("attempts").get(0))
                    .put("promptTokenCount", -1).put("contextWindowSize", 0);
        } else if (shape.equals("invalid-model")) {
            next.put("model", "");
        }
        byte[] bytes = shape.equals("invalid-json") ? "{bad".getBytes(StandardCharsets.UTF_8)
                : ExtensionRecordJournal.bytes(next);
        var request = request(journal, "unknown", bytes, USAGE_KIND, "output_committed", 2_000,
                event -> {});
        commit(journal, request);
        var context = context("unknown");
        if (List.of("invalid-json", "invalid-model").contains(shape)) {
            assertThat(context).isNull();
        } else {
            assertThat(context.modelId()).isEqualTo("new-model");
            assertThat(context.observedAt()).isEqualTo(2_000);
            assertThat(context.contextWindowSize()).isNull();
            assertThat(context.inputTokens()).isEqualTo(shape.equals("old") ? 20L : null);
        }
        assertThat(jdbc.queryForObject("SELECT revision FROM ma_session_record WHERE domain ="
                + " 'hosted_context_usage'", Long.class)).isEqualTo(request.lastSequence());
    }

    // 【補足】JavaScript で安全に扱えない値（2^53、小数、文字列、null、負数）のトークン数・ウィンドウサイズは不明（null）として扱う。
    @ParameterizedTest
    @ValueSource(strings = {"9007199254740992", "1.5", "\"123\"", "null", "-1"})
    void unsafeTokenValuesAreUnknown(String value) throws Exception {
        var journal = open(TENANT, "unsafe", true);
        ObjectNode body = usage("model", 0, 100);
        ObjectNode usage = (ObjectNode) body.withArray("attempts").get(0);
        usage.set("promptTokenCount", json.readTree(value));
        usage.set("contextWindowSize", json.readTree(value));
        commit(journal, request(journal, "unsafe", body, USAGE_KIND, "output_committed", 1_000));
        assertThat(context("unsafe")).isEqualTo(new WebShellModelContext("model", null, null, 1_000));
    }

    // 【補足】0 と、安全な整数の上限 9_007_199_254_740_991（2^53-1）はそのまま保持される（境界値の確認）。
    @Test
    void zeroUsageAndSafeIntegerCeilingsArePreserved() {
        var journal = open(TENANT, "zero", true);
        commit(journal, request(journal, "zero", usage("model", 0, 9_007_199_254_740_991L),
                USAGE_KIND, "output_committed", 1_000));
        assertThat(context("zero")).isEqualTo(new WebShellModelContext("model", 0L,
                9_007_199_254_740_991L, 1_000));
    }

    // 【補足】12.0 のような「整数値の小数表記」は有効な整数として扱う。一方、version が 64bit を超える巨大値なら観測全体を不明（null）にする。
    @Test
    void integralJsonNumbersRemainValidAndOverflowingVersionsAreUnknown() throws Exception {
        var journal = open(TENANT, "numeric", true);
        ObjectNode body = usage("model", 10, 100);
        ObjectNode last = (ObjectNode) body.withArray("attempts").get(0);
        last.set("promptTokenCount", json.readTree("12.0"));
        last.set("contextWindowSize", json.readTree("120.0"));
        commit(journal, request(journal, "integral", body, USAGE_KIND, "output_committed", 1_000));
        assertThat(context("numeric")).isEqualTo(new WebShellModelContext("model", 12L, 120L, 1_000));
        body.set("version", json.readTree("18446744073709551617"));
        commit(journal, request(journal, "overflow", body, USAGE_KIND, "output_committed", 2_000));
        assertThat(context("numeric")).isNull();
    }

    // 【補足】使用量リソースへの参照（usageRef）が、ダイジェスト不一致・別ワークスペース・未知のフィールド・存在しない ID のいずれかなら、
    // トランザクション全体が拒否され、レコードもリソースも書かれない（ジャーナルは genesis の 1 件のみ）。
    @ParameterizedTest
    @ValueSource(strings = {"digest", "scope", "missing", "fields"})
    void conflictingUsageReferencesRollBackTheWholeTransaction(String shape) {
        var journal = open(TENANT, "refused", true);
        var request = request(journal, "refused", ExtensionRecordJournal.bytes(usage("model", 10, 100)),
                USAGE_KIND, "output_committed", 1_000, event -> {
                    if (shape.equals("digest")) {
                        ((ObjectNode) event.path("payload").path("usageRef")).put("digest", "f".repeat(64));
                    } else if (shape.equals("scope")) {
                        ((ObjectNode) event.path("sessionKey")).put("workspaceId", "foreign");
                    } else if (shape.equals("fields")) {
                        ((ObjectNode) event.path("payload").path("usageRef")).put("unexpected", true);
                    } else {
                        ((ObjectNode) event.path("payload").path("usageRef")).put("resourceId", "missing");
                    }
                });
        assertThatThrownBy(() -> transactions.execute(status -> journal.commit(request)))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(1);
    }

    // 【補足】複数 Session の一括読み出しは SQL 1 回で済み（N+1 問題が無い）、他テナントの Session（foreign-session）は含まない。
    // 空のリストなら SQL を 1 回も発行しない。
    @Test
    void batchReadIsOneQueryAndNeverCrossesTenantOrSession() {
        for (String session : List.of("first", "second", "excluded")) {
            var journal = open(TENANT, session, true);
            commit(journal, request(journal, session, usage(session, 10, 100), USAGE_KIND,
                    "output_committed", 1_000));
        }
        var foreign = open("foreign", "foreign-session", true);
        commit(foreign, request(foreign, "foreign", usage("foreign-model", 10, 100), USAGE_KIND,
                "output_committed", 1_000));
        statements.set(0);
        assertThat(records.findModelContexts(TENANT, List.of("first", "second", "foreign-session")))
                .containsOnlyKeys("first", "second");
        assertThat(statements.get()).isEqualTo(1);
        statements.set(0);
        assertThat(records.findModelContexts(TENANT, List.of())).isEmpty();
        assertThat(statements.get()).isZero();
    }

    // 【補足】保存済みの本体がダイジェスト不一致・64KiB 超・スコープ違い・種別違いに改ざんされていたら、何も返さない（空）。
    @ParameterizedTest
    @ValueSource(strings = {"digest", "oversized", "scope", "kind"})
    void corruptedOrOversizedBodiesAreNotExposed(String corruption) {
        var journal = open(TENANT, "corrupt", true);
        commit(journal, request(journal, "corrupt", usage("model", 10, 100), USAGE_KIND,
                "output_committed", 1_000));
        switch (corruption) {
            case "digest" -> jdbc.update("UPDATE ma_resource SET sha256 = ?", "f".repeat(64));
            case "oversized" -> jdbc.update("UPDATE ma_resource SET inline_bytes = ?, byte_length = ?",
                    new byte[65_537], 65_537);
            case "scope" -> jdbc.update("UPDATE ma_resource SET workspace_id = ?", "foreign");
            case "kind" -> jdbc.update("UPDATE ma_resource SET kind = ?", "managed-hook-model-usage");
            default -> throw new IllegalArgumentException(corruption);
        }
        assertThat(records.findModelContexts(TENANT, List.of("corrupt"))).isEmpty();
    }

    // 【補足】Web Shell の Session 取得 API と一覧 API が同じコンテキスト情報を返し、権限の無い利用者（stranger）には
    // 取得は例外、一覧は空になる。JSON に変換したときの modelId も正しいことを確認する。
    @Test
    void webShellGetAndListReadTheSameAuthorizedObservation() {
        var journal = open(TENANT, "summary", true);
        commit(journal, request(journal, "summary", usage("actual-model", 12, 100), USAGE_KIND,
                "output_committed", 1_000));
        var properties = new ManagedAgentProperties();
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var state = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var service = new ManagedAgentService(state, new RequestDigests(), mock(HarnessCoordinator.class),
                mock(HarnessConnector.class), registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(service.getWebShellSession(TENANT, "reader", "summary").modelContext())
                .isEqualTo(context("summary"));
        assertThat(service.listWebShellSessions(TENANT, "reader", null, 100).data())
                .singleElement().satisfies(session -> assertThat(session.modelContext()).isEqualTo(context("summary")));
        assertThatThrownBy(() -> service.getWebShellSession(TENANT, "stranger", "summary"))
                .isInstanceOf(ManagedAgentException.class);
        assertThat(service.listWebShellSessions(TENANT, "stranger", null, 100).data()).isEmpty();
        assertThat(json.valueToTree(service.getWebShellSession(TENANT, "reader", "summary"))
                .path("modelContext").path("modelId").textValue()).isEqualTo("actual-model");
    }

    // 【補足】コンテキスト圧縮のコミットで、(1) 圧縮リビジョンが圧縮イベントの位置に進み、(2) それ以前の使用量は無効化（null）される。
    // ma_session の context_revision（【推測】ワークスペースのコンテキスト設定のリビジョンで、圧縮リビジョンとは別物）は 1 のまま変わらない。圧縮後の新しい使用量（after）は、
    // 圧縮トランザクションを再送しても再び無効化されない（無効化はちょうど 1 回だけ）。
    @Test
    void compactionCommitsItsIndependentRevisionAndInvalidatesUsageExactlyOnce() {
        var journal = open(TENANT, "compaction", true);
        var state = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(state.contextCompressionState(TENANT, "compaction").compactionRevision()).isZero();
        commit(journal, request(journal, "before", usage("before", 80, 100), USAGE_KIND,
                "output_committed", 1_000));
        byte[] summary = "{\"history\":[]}".getBytes(StandardCharsets.UTF_8);
        var compaction = request(journal, "compact", summary, "managed-message", "unused", 2_000, event -> {
            event.put("kind", "context.compacted").put("eventId", "compaction:compact");
            ObjectNode payload = event.putObject("payload").put("compactionId", "compact")
                    .put("fromSequence", 1).put("toSequence", 1);
            payload.set("summaryRef", ManagedExtensionRecordStoreTest.hookRef(
                    ManagedExtensionRecordStoreTest.hookResource(ExtensionRecordJournal.resourceId(summary),
                            "managed-message", summary)));
            payload.putArray("replacedMessageIds");
            payload.putNull("tokenCountsRef");
        });
        commit(journal, compaction);
        assertThat(context("compaction")).isNull();
        assertThat(state.contextCompressionState(TENANT, "compaction").compactionRevision())
                .isEqualTo(compaction.firstSequence());
        assertThat(jdbc.queryForObject("SELECT context_revision FROM ma_session WHERE session_id = ?",
                Long.class, "compaction")).isEqualTo(1);
        commit(journal, request(journal, "after", usage("after", 20, 100), USAGE_KIND,
                "output_committed", 3_000));
        transactions.executeWithoutResult(status -> journal.commit(compaction));
        assertThat(context("compaction").modelId()).isEqualTo("after");
        assertThat(state.contextCompressionState(TENANT, "compaction").compactionRevision())
                .isEqualTo(compaction.firstSequence());
    }

    // 【補足】旧バージョンで記録された圧縮（投影行 hosted_context_compaction が無い状態）でも、新しいストアは
    // ジャーナルから圧縮リビジョンを復元できる。その際、圧縮より後の新しい使用量（newer）を消さない。
    // ジャーナル行を削除した後も、一度復元した圧縮リビジョンは保たれる。
    @Test
    void upgradesRecoverTheCompactionRevisionWithoutClearingANewerUsageObservation() {
        var journal = open(TENANT, "old-compaction", true);
        byte[] summary = "{}".getBytes(StandardCharsets.UTF_8);
        var compaction = request(journal, "old-compact", summary, "managed-compaction-summary", "unused", 1_000, event -> {
            event.put("kind", "context.compacted").put("eventId", "compaction:old");
            ObjectNode payload = event.putObject("payload").put("compactionId", "old")
                    .put("fromSequence", 1).put("toSequence", 0);
            payload.set("summaryRef", ManagedExtensionRecordStoreTest.hookRef(
                    ManagedExtensionRecordStoreTest.hookResource(ExtensionRecordJournal.resourceId(summary),
                            "managed-compaction-summary", summary)));
            payload.putArray("replacedMessageIds");
            payload.putNull("tokenCountsRef");
        });
        commit(journal, compaction);
        commit(journal, request(journal, "newer-usage", usage("newer", 12, 100), USAGE_KIND,
                "output_committed", 2_000));
        jdbc.update("DELETE FROM ma_session_record WHERE domain = 'hosted_context_compaction'");
        var state = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(state.contextCompressionState(TENANT, "old-compaction").compactionRevision())
                .isEqualTo(compaction.firstSequence());
        assertThat(context("old-compaction").modelId()).isEqualTo("newer");
        jdbc.update("DELETE FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ?",
                TENANT, "old-compaction");
        assertThat(state.contextCompressionState(TENANT, "old-compaction").compactionRevision())
                .isEqualTo(compaction.firstSequence());
    }

    // 【補足】手動のコンテキスト圧縮（history_maintenance レコード）の確定が権限剥奪で拒否された場合:
    // 1. admitted → generating → candidate（要約候補あり）まで進める。
    // 2. 確定（settled＋context.compacted イベント）を、guard（モックの権限確認）が拒否 → 例外。レコードは candidate のまま残り、
    //    圧縮の投影も作られない（候補は失われず、後で再開できる）。
    // 3. 権限が戻っても、圧縮 ID が操作 ID と違うと "atomically" を含むエラー（レコードとイベントの一致を要求）。
    // 4. 正しい ID で再コミットすると outcome=compressed になり、圧縮の投影リビジョンはその確定トランザクションの位置になる。
    @Test
    void aRefusedNativeCommitKeepsItsDurableCandidateAndCanContinueAfterAuthorityReturns() {
        var allowed = new java.util.concurrent.atomic.AtomicBoolean(false);
        var guard = mock(com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore.class);
        org.mockito.Mockito.doAnswer(invocation -> {
            if (!allowed.get()) {
                throw new ManagedAgentException(409,
                        "context_compression_authorization_revoked", "Actor grant was revoked");
            }
            return null;
        }).when(guard).requireContextCompressionCommit(TENANT, "manual", "op_manual");
        records = new JdbcManagedExtensionRecordStore(jdbc, guard);
        sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, records);
        var journal = open(TENANT, "manual", true);
        byte[] bytes = "{}".getBytes(StandardCharsets.UTF_8);
        var pinned = ManagedExtensionRecordStoreTest.hookResource("pinned", "managed-message", bytes);
        var candidate = ManagedExtensionRecordStoreTest.hookResource("candidate", "managed-message", bytes);
        ObjectNode body = json.createObjectNode().put("schemaVersion", 1).put("kind", "context_compression")
                .put("operationId", "op_manual").put("expectedCompactionRevision", 0).put("historyCutSequence", 0)
                .put("phase", "admitted").put("attempt", 0);
        body.set("requestRef", ManagedExtensionRecordStoreTest.hookRef(pinned));
        for (String key : List.of("candidateRef", "outcome", "failureCode", "compactionRevision")) {
            body.putNull(key);
        }
        ObjectNode run = body.putObject("run").put("state", "admitted");
        for (String key : List.of("reason", "definition", "executionCallId", "effectId", "dispatchId",
                "deliveryId", "execution", "runtime", "delivery")) {
            run.putNull(key);
        }
        commit(journal, journal.requestDomain("manual-admit", "history_maintenance", body, List.of(pinned), 1_000));
        body.put("phase", "generating").put("attempt", 1);
        run.put("state", "running");
        commit(journal, journal.requestDomain("manual-generate", "history_maintenance", body, List.of(pinned), 2_000));
        body.put("phase", "candidate").set("candidateRef", ManagedExtensionRecordStoreTest.hookRef(candidate));
        commit(journal, journal.requestDomain("manual-candidate", "history_maintenance", body,
                List.of(pinned, candidate), 3_000));
        long compactionRevision = journal.committedSequence() + 1;
        body.put("phase", "settled").put("outcome", "compressed").put("compactionRevision", compactionRevision);
        run.put("state", "settled");
        var compaction = json.createObjectNode();
        var compactionId = new java.util.concurrent.atomic.AtomicReference<>("op_manual");
        java.util.function.Supplier<CommitTransactionRequest> terminalRequest = () -> journal.requestOrdinary(
                "manual-commit", "history_maintenance", body, event -> {
                    compaction.setAll(event.deepCopy());
                    compaction.put("kind", "context.compacted").put("eventId", "compaction:manual");
                    ObjectNode payload = compaction.putObject("payload").put("compactionId", compactionId.get())
                            .put("fromSequence", 1).put("toSequence", 0);
                    payload.set("summaryRef", ManagedExtensionRecordStoreTest.hookRef(candidate));
                    payload.putArray("replacedMessageIds");
                    payload.putNull("tokenCountsRef");
                    event.put("sequence", compactionRevision + 1);
                }, lines -> ExtensionRecordJournal.line("manual", "managed_session_event_v1", compaction) + lines, 1);
        var terminal = terminalRequest.get();
        assertThatThrownBy(() -> commit(journal, terminal)).isInstanceOf(ManagedAgentException.class);
        assertThat(records.findRecord(TENANT, "manual", "history_maintenance", "op_manual").orElseThrow()
                .path("phase").asText()).isEqualTo("candidate");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE domain ="
                + " 'hosted_context_compaction'", Integer.class)).isZero();
        allowed.set(true);
        compactionId.set("op_other");
        assertThatThrownBy(() -> commit(journal, terminalRequest.get()))
                .isInstanceOf(ManagedAgentException.class).hasMessageContaining("atomically");
        assertThat(records.findRecord(TENANT, "manual", "history_maintenance", "op_manual").orElseThrow()
                .path("phase").asText()).isEqualTo("candidate");
        compactionId.set("op_manual");
        commit(journal, terminal);
        assertThat(records.findRecord(TENANT, "manual", "history_maintenance", "op_manual").orElseThrow()
                .path("outcome").asText()).isEqualTo("compressed");
        assertThat(jdbc.queryForObject("SELECT revision FROM ma_session_record WHERE domain ="
                + " 'hosted_context_compaction'", Long.class)).isEqualTo(terminal.firstSequence());
    }

    // 【補足】Session を作ってジャーナルを開く補助メソッド。bound=true ならワークスペースと READER 権限（reader）を用意し、
    // ワークスペースに結び付いた Session を作る。false なら結び付きの無い Session を作る。
    private ExtensionRecordJournal open(String tenant, String session, boolean bound) {
        if (bound) {
            jdbc.update("INSERT IGNORE INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                    + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1,"
                    + " 'storage', 'Workspace', ?, ?, 'ACTIVE')", tenant, WORKSPACE,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT IGNORE INTO ma_workspace_access (tenant_id, workspace_id, actor_id,"
                    + " role) VALUES (?, ?, ?, 'READER')", tenant, WORKSPACE, "reader");
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified,"
                    + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative,"
                    + " context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref)"
                    + " VALUES (?, ?, 'qwen-code', 1, 1, ?, 1, 'storage', '.', ?, 1, ?, ?)", tenant,
                    session, WORKSPACE, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        } else {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, 'qwen-code', 1, 1)", tenant, session);
        }
        return transactions.execute(status -> new ExtensionRecordJournal(sessions, tenant, WORKSPACE, session).open());
    }

    // 【補足】旧形式の使用量本体（version 1・モデル名・attempts 1 件）を作る。totalTokenCount は返してはならない内部項目の例。
    private ObjectNode usage(String model, long input, long window) {
        ObjectNode body = json.createObjectNode().put("version", 1).put("model", model);
        body.putArray("attempts").addObject().put("promptTokenCount", input)
                .put("contextWindowSize", window).put("totalTokenCount", 999_999);
        return body;
    }

    // 【補足】共有フィクスチャ managed-model-statistics-v1 から名前で診断本体を取り出し、snapshotRevision を指定値にする。
    private ObjectNode diagnosticBody(String fixture, long revision) throws Exception {
        JsonNode fixtures = json.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile());
        for (JsonNode value : fixtures.get("valid")) {
            if (fixture.equals(value.path("name").asText())) {
                ObjectNode body = value.get("body").deepCopy();
                body.withObject("/statistics").put("snapshotRevision", revision);
                return body;
            }
        }
        throw new IllegalArgumentException("Unknown diagnostics fixture");
    }

    // 【補足】診断データのコミット要求を作る。STATS_KIND なら turn.settled イベントとして、MAIN_KIND なら model.attempt イベントに
    // ルート情報（managed-hosted-model-route リソース）を添えて作る。record 型は不変なので、resources だけ差し替えた新しいインスタンスを組み立てている。
    private CommitTransactionRequest diagnosticRequest(ExtensionRecordJournal journal, String command,
            ObjectNode body, String kind, String state) {
        if (ManagedModelDiagnostics.STATS_KIND.equals(kind)) {
            return request(journal, command, ExtensionRecordJournal.bytes(body), kind, state, 1000, event -> {
                JsonNode usage = event.path("payload").path("usageRef").deepCopy();
                event.put("kind", "turn.settled");
                ObjectNode payload = event.putObject("payload").put("turnId", "turn-1").put("outcome", "completed")
                        .put("stopReason", "end_turn").putNull("resultRef").putNull("pendingOwnersRef");
                payload.set("usageRef", usage);
            });
        }
        if (!body.path("context").isNull()) {
            body.withObject("/context").put("attemptId", command);
        }
        ObjectNode route = json.createObjectNode().put("version", 1).put("turnId", body.path("turnId").asText())
                .put("model", body.path("model").asText());
        route.set("budget", body.get("budget"));
        byte[] bytes = ExtensionRecordJournal.bytes(route);
        CommitResource resource = ManagedExtensionRecordStoreTest.hookResource(ExtensionRecordJournal.resourceId(bytes), "managed-hosted-model-route", bytes);
        var base = request(journal, command, ExtensionRecordJournal.bytes(body), kind, state, 1000, event -> {
            ObjectNode payload = (ObjectNode) event.get("payload");
            payload.set("routeRef", ManagedExtensionRecordStoreTest.hookRef(resource));
            payload.putNull("inputCheckpointRef");
        });
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(), base.operation(), base.commandId(),
                base.contentDigest(), base.firstSequence(), base.lastSequence(), base.eventCount(), base.eventsDigest(), base.previousCommitDigest(),
                base.commitDigest(), base.activationEpoch(), base.latestCheckpointResourceId(), base.recordCount(), base.recordBytesBase64(),
                base.recordDigest(), List.of(base.resources().getFirst(), resource));
    }

    // 【補足】request() の 2 つのオーバーロード: 下の JsonNode 版は簡易版で、その下の byte[] 版が本体。
    // model.attempt イベント（状態 state）と使用量リソース（種別 kind）からなるコミット要求を作り、edit でイベントを追加加工できる（不正な参照を作るため）。
    private CommitTransactionRequest request(ExtensionRecordJournal journal, String command,
            JsonNode body, String kind, String state, long at) {
        return request(journal, command, ExtensionRecordJournal.bytes(body), kind, state, at, event -> {});
    }

    private CommitTransactionRequest request(ExtensionRecordJournal journal, String command,
            byte[] body, String kind, String state, long at, Consumer<ObjectNode> edit) {
        String resource = ExtensionRecordJournal.resourceId(body);
        var base = journal.request("hostedModelAttempt", command, body, at, event -> {
            event.put("kind", "model.attempt").put("eventId", "attempt:" + command);
            ObjectNode payload = event.putObject("payload").put("attemptId", command).put("state", state);
            payload.putObject("usageRef").put("resourceId", resource).put("kind", kind)
                    .put("schemaVersion", 1).put("byteLength", body.length)
                    .put("digest", ExtensionRecordJournal.sha256(body));
            edit.accept(event);
        }, lines -> lines);
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(),
                base.expectedJournalRevision(), base.expectedCommittedSequence(), base.transactionId(),
                base.operation(), base.commandId(), base.contentDigest(), base.firstSequence(),
                base.lastSequence(), base.eventCount(), base.eventsDigest(), base.previousCommitDigest(),
                base.commitDigest(), base.activationEpoch(), base.latestCheckpointResourceId(), base.recordCount(),
                base.recordBytesBase64(), base.recordDigest(), List.of(new CommitResource(resource, kind, 1,
                        body.length, ExtensionRecordJournal.sha256(body), Base64.getEncoder().encodeToString(body))));
    }

    // 【補足】トランザクション内でコミットし、完了を記録する補助メソッド。
    private void commit(ExtensionRecordJournal journal, CommitTransactionRequest request) {
        transactions.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
    }

    // 【補足】1 Session 分の Web Shell 用コンテキスト情報を読む（無ければ null）。
    private WebShellModelContext context(String session) {
        return records.findModelContexts(TENANT, List.of(session)).get(session);
    }
}
