package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedToolMeasurements;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.session.ManagedSessionActivityService;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.PreparedStatementSetter;
import org.springframework.jdbc.core.ResultSetExtractor;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: 「アクティビティ診断（activity diagnostics）」の永続化・集計・復旧を検証する単体テスト。
// アクティビティ診断とは、エージェントが要求したツール呼び出しごとに
//   admission（許可されたか: allowed/denied…）、execution（実行結果: success/error/cancelled…）、
//   delivery（結果がモデルへ届いたか: complete/partial…）、対象ファイル・スキル
// といった「事実（fact）」を記録し、セッション単位の統計（tools/files/skills の件数）と一覧を提供する仕組み。
// データの流れ:
//   1. Harness がメッセージをジャーナルにコミットする際、診断の証拠（evidence, KIND=managed-execution-diagnostics）
//      をリソースとして添付する（このテストでは message()/results() で組み立てる）。
//   2. コミット時に JdbcManagedExtensionRecordStore が証拠を集約し、ma_session_record に
//      一覧行と統計（射影 projection）を書く。集約ロジックは contracts の ManagedActivityDiagnostics。
//   3. 射影が失われても、書き手の再取得（journal.acquire()）時にジャーナルから再構築（rebuild）できる。
// 公開 API からは ManagedSessionActivityService 経由で読む。MySQL での同じ検証は ManagedActivityDiagnosticsMySqlIT（このクラスを継承）。
class ManagedActivityDiagnosticsTest {
    private static final String TENANT = "activity-tenant";
    private static final String SESSION = "activity-session";
    private final ObjectMapper json = new ObjectMapper();
    private ObservedJdbc jdbc;
    private JdbcManagedSessionStore sessions;
    private JdbcManagedExtensionRecordStore records;
    private TransactionTemplate transactions;
    private ExtensionRecordJournal journal;

    // 【補足】テスト用 DB。既定はテストごとに一意な H2 インメモリ DB（MySQL 互換モード）。
    // サブクラス ManagedActivityDiagnosticsMySqlIT がオーバーライドして実 MySQL に差し替える。
    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:activity-" + UUID.randomUUID() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    // 【補足】各テスト前に、スキーマ作成 → SQL 監視付き JdbcTemplate（ObservedJdbc）→ ストア群 → セッション行の作成
    // → ExtensionRecordJournal（テスト用の書き手。acquire と genesis コミットを行う）を準備する。
    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ObservedJdbc(source);
        records = new JdbcManagedExtensionRecordStore(jdbc);
        sessions = VerificationFixtures.managedSessionStore(jdbc, records);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, SESSION);
        journal = transactions.execute(status -> new ExtensionRecordJournal(sessions, TENANT, "w1", SESSION).open());
    }

    // 【補足】TypeScript 側（packages/core/src/managed-runtime/contracts）と共有するフィクスチャ JSON を読み、
    // Java 側でも同じ invocationId（UTF-8 を含む ID から決定的に計算）になること、
    // また未知のフィールド（例: credential）を含む証拠は拒否されることを確認する。
    // 言語をまたいで計算結果がずれると、同じツール呼び出しが別物として二重計上されてしまう。
    @Test
    void sharedFixturePreservesUtf8IdentityAndRejectsOpaqueFields() throws Exception {
        JsonNode fixture = json.readTree(Files.readString(Path.of("..", "..", "core", "src", "managed-runtime", "contracts", "managed-execution-diagnostics-v1.fixtures.json")));
        assertThat(ManagedActivityDiagnostics.invocationId(fixture.path("sessionKey").path("tenantId").asText(),
                fixture.path("sessionKey").path("sessionId").asText(), fixture.path("messageId").asText(), 0))
                .isEqualTo(fixture.path("invocationId").asText());
        ManagedActivityDiagnostics.requireEvidence(fixture.path("evidence"));
        ObjectNode bad = fixture.path("evidence").deepCopy();
        bad.put("credential", "private");
        assertThatThrownBy(() -> ManagedActivityDiagnostics.requireEvidence(bad)).isInstanceOf(RuntimeException.class);
    }

    // 【補足】ツール要求 4 件（read_file/edit/run_shell_command/skill）と、その結果をコミットした後の統計を検証する。
    // 結果コミットを 2 回行い（2 回目は冪等な再実行）、件数が二重に増えないことも確認する。
    // さらにページング、他テナントからは見えないこと、ストアを作り直しても（再起動相当）同じ統計が読めることを見る。
    @Test
    void committedOccurrencesAndTypedOutcomesRemainDurableAndReplaySafe() {
        commitRequests();
        CommitTransactionRequest results = results();
        commit(results);
        transactions.executeWithoutResult(status -> journal.commit(results));
        JsonNode summary = records.findActivityStatistics(TENANT, SESSION);
        assertThat(summary.path("tools").path("requested").longValue()).isEqualTo(4);
        assertThat(summary.path("tools").path("execution").path("success").longValue()).isEqualTo(2);
        assertThat(summary.path("tools").path("execution").path("error").longValue()).isZero();
        assertThat(summary.path("tools").path("admission").path("denied").longValue()).isEqualTo(1);
        assertThat(summary.path("files").path("execution").path("success").longValue()).isEqualTo(1);
        assertThat(summary.path("fileOperations").path("read").path("execution").path("success").longValue()).isEqualTo(1);
        assertThat(summary.path("fileOperations").path("edit").path("admission").path("denied").longValue()).isEqualTo(1);
        assertThat(summary.path("skills").path("execution").path("success").longValue()).isEqualTo(1);
        var page = records.listActivity(TENANT, SESSION, ManagedActivityDiagnostics.TOOLS, 2, null, null, 2);
        assertThat(page.items()).hasSize(2);
        assertThat(page.hasMore()).isTrue();
        assertThat(records.listActivity(TENANT, SESSION, ManagedActivityDiagnostics.TOOLS, 2, page.lastTime(), page.lastKey(), 2).items()).hasSize(2);
        assertThat(records.findActivityStatistics("other-tenant", SESSION)).isNull();
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head WHERE session_id = ?", Boolean.class, SESSION)).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE task_kind IS NOT NULL", Integer.class)).isZero();
        JdbcManagedExtensionRecordStore restarted = new JdbcManagedExtensionRecordStore(jdbc);
        assertThat(restarted.findActivityStatistics(TENANT, SESSION)).isEqualTo(summary);
    }

    // 【補足】ツール実行の計測値（measurements: 実行時間、追加行数など）を recordIntent → recordToolMeasurements の
    // 順でコミットし、統計に反映されることを検証する。再実行しても二重計上しないこと、公開 API の応答に
    // 内部用フィールド（_measurementEvidenceDigest など）が漏れないこと、射影を消しても acquire で再構築されることも確認する。
    @Test
    void measuredExecutionCommitsWithItsProjectionAndReplaysWithoutDoubleCounting() throws Exception {
        commitRequests();
        String execution = "execution-measured";
        ObjectNode observation = fact(1, "edit").put("executionCallId", execution).put("admission", "allowed");
        observation.putObject("file").put("operation", "edit").put("path", "src/file.ts").put("cwdRelative", ".");
        ObjectNode source = evidence("intent:" + execution);
        source.withArray("observations").add(observation);
        CommitResource diagnostics = resource(ManagedActivityDiagnostics.KIND, ExtensionRecordJournal.bytes(source));
        CommitResource args = resource("managed-tool-args", "{}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        var intent = journal.request("recordIntent", execution, args.digest().getBytes(java.nio.charset.StandardCharsets.UTF_8), 1001, event -> {
            event.put("kind", "tool.intent").put("eventId", "intent:" + execution);
            ObjectNode payload = event.putObject("payload").put("executionCallId", execution).put("batchId", "assistant").put("ordinal", 1)
                    .put("outcomeSource", "runtime");
            payload.set("toolDefinitionRef", ManagedExtensionRecordStoreTest.hookRef(args));
            payload.set("argsRef", ManagedExtensionRecordStoreTest.hookRef(args));
            payload.set("diagnosticsRef", ManagedExtensionRecordStoreTest.hookRef(diagnostics));
        }, lines -> lines);
        commit(withResources(intent, ManagedActivityDiagnostics.commitDigest(args.digest(), ManagedExtensionRecordStoreTest.hookRef(diagnostics)), List.of(args, diagnostics)));
        JsonNode fixture = json.readTree(Files.readString(Path.of("..", "..", "core", "src", "managed-runtime", "contracts", "managed-tool-measurements-v1.fixtures.json")));
        ObjectNode body = fixture.path("evidence").deepCopy();
        body.put("executionCallId", execution).set("invocationId", observation.get("invocationId"));
        CommitResource measured = resource(ManagedToolMeasurements.KIND, ExtensionRecordJournal.bytes(body));
        CommitResource outcome = resource("managed-tool-outcome", ExtensionRecordJournal.bytes(json.createObjectNode().put("executionCallId", execution)));
        ObjectNode carrier = json.createObjectNode().put("executionCallId", execution);
        carrier.set("toolOutcomeRef", ManagedExtensionRecordStoreTest.hookRef(outcome));
        carrier.set("measurementsRef", ManagedExtensionRecordStoreTest.hookRef(measured));
        var base = journal.request("recordToolMeasurements", execution, ExtensionRecordJournal.bytes(body), 1002, event -> {
            event.put("kind", "tool.measured").put("eventId", "tool-measured:" + execution).set("payload", carrier);
        }, lines -> lines);
        var request = withResources(base, ManagedToolMeasurements.commitDigest(carrier), List.of(outcome, measured));
        commit(request);
        JsonNode summary = records.findActivityStatistics(TENANT, SESSION).deepCopy();
        transactions.executeWithoutResult(status -> journal.commit(request));
        assertThat(records.findActivityStatistics(TENANT, SESSION)).isEqualTo(summary);
        assertThat(summary.path("tools").path("requested").asInt()).isEqualTo(4);
        assertThat(summary.path("files").path("measurements").path("executionDurationSamples").asText()).isEqualTo("1");
        assertThat(summary.path("files").path("measurements").path("modelLinesAdded").asText()).isEqualTo("3");
        assertThat(summary.path("files").path("measurements").path("appliedLinesAdded").asText()).isEqualTo("2");
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head WHERE session_id = ?", Boolean.class, SESSION)).isTrue();
        var api = new ManagedSessionActivityService(mock(ManagedAgentService.class), records);
        assertThat(api.list(TENANT, "reader", SESSION, "tools", null, 100).toString()).doesNotContain("_measurementEvidenceDigest", "_measurementOutcomeKnown", "resultDigest");
        transactions.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'SESSION_RECORD' AND session_id = ?", SESSION);
            jdbc.update("DELETE FROM ma_session_record WHERE session_id = ?", SESSION);
        });
        journal.acquire();
        assertThat(records.findActivityStatistics(TENANT, SESSION)).isEqualTo(summary);
    }

    // 【補足】既存の要求と矛盾する証拠（invocationId を不正な値にしたもの）をコミットすると例外になり、
    // ジャーナル・一覧・統計がすべてロールバックされる（トランザクション件数が genesis + 要求の 2 のまま）ことを検証する。
    @Test
    void conflictingSourceRollsBackJournalDetailsAndSummary() {
        commitRequests();
        ObjectNode bad = evidence("message:bad");
        ObjectNode fact = fact(0, "read_file");
        fact.put("invocationId", "f".repeat(64));
        bad.withArray("observations").add(fact);
        var request = message("bad", "tool_result", bad, json.createArrayNode().addObject().putObject("functionResponse").put("id", "call-0"));
        JsonNode before = records.findActivityStatistics(TENANT, SESSION);
        assertThatThrownBy(() -> transactions.executeWithoutResult(status -> journal.commit(request))).isInstanceOf(RuntimeException.class);
        assertThat(records.findActivityStatistics(TENANT, SESSION)).isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(2);
    }

    // 【補足】2 つの性質を検証する:
    //   1. ツール別バケット（toolBuckets）は最大 64 種類で、それを超えた分は otherTools にまとめても合計は正確なまま。
    //      統計 JSON は 64 KiB 未満に収まる（無制限に増えないための上限）。
    //   2. merge() は「弱い情報で強い情報を上書きしない」。確定した success は not_started で上書きされず、
    //      delivery の unknown は既知の値を上書きしない。
    @Test
    void unknownDeliveryCannotOverwriteConfirmedExecutionAndBucketOverflowStaysExact() {
        ObjectNode summary = ManagedActivityDiagnostics.summary(evidence("message:assistant"), 1, 1000);
        ObjectNode last = null;
        for (int index = 0; index < 80; index++) {
            last = fact(index, "tool-" + index).put("execution", "success").put("delivery", "partial");
            ManagedActivityDiagnostics.contribute(summary, null, last);
        }
        assertThat(summary.path("toolBuckets").size()).isEqualTo(64);
        assertThat(summary.path("otherTools").path("requested").longValue()).isEqualTo(16);
        ObjectNode weaker = last.deepCopy().put("execution", "not_started").put("delivery", "unavailable");
        ObjectNode merged = ManagedActivityDiagnostics.merge(last, weaker, false);
        ManagedActivityDiagnostics.contribute(summary, last, merged);
        assertThat(merged.path("execution").asText()).isEqualTo("success");
        assertThat(merged.path("delivery").asText()).isEqualTo("unavailable");
        assertThat(summary.path("tools").path("requested").longValue()).isEqualTo(80);
        assertThat(summary.path("tools").path("execution").path("success").longValue()).isEqualTo(80);
        assertThat(summary.path("otherTools").path("requested").longValue()).isEqualTo(16);
        assertThat(summary.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8).length).isLessThan(65_536);
        ObjectNode unknown = merged.deepCopy().put("delivery", "unknown");
        ObjectNode known = ManagedActivityDiagnostics.merge(merged, unknown, false);
        assertThat(known.path("delivery").asText()).isEqualTo("unavailable");
        ObjectNode partial = last.deepCopy().put("delivery", "unknown");
        assertThat(ManagedActivityDiagnostics.merge(last, partial, false).path("delivery").asText()).isEqualTo("partial");
    }

    // 【補足】merge() の第 3 引数 executorAuthority の意味を検証する。通常の観測では確定済みの execution（error）は
    // 変えずに conflictingEvidence（矛盾あり）を立てるだけだが、実行者（executor）自身の証拠なら success へ訂正できる。
    @Test
    void executorEvidenceCanCorrectAWeakerTerminalObservation() {
        ObjectNode before = fact(0, "read_file").put("execution", "error").put("delivery", "partial");
        ObjectNode executor = before.deepCopy().put("execution", "success");
        assertThat(ManagedActivityDiagnostics.merge(before, executor, false).path("execution").asText()).isEqualTo("error");
        assertThat(ManagedActivityDiagnostics.merge(before, executor, false).path("conflictingEvidence").asBoolean()).isTrue();
        ObjectNode merged = ManagedActivityDiagnostics.merge(before, executor, true);
        assertThat(merged.path("execution").asText()).isEqualTo("success");
        assertThat(merged.path("delivery").asText()).isEqualTo("partial");
    }

    // 【補足】同名スキル "review" でも pin（バージョン固定値）が違えば別バケットとして集計され、
    // 拡張コマンド（extension_command）はスキル読み込みとは別に数えられることを検証する。
    // バケットの識別子には origin/delivery のような状態を含めない（含めると同じスキルが分裂してしまう）。
    @Test
    void sameNameSkillsAtDifferentPinsAndCommandExpansionHaveSeparateMetrics() {
        ObjectNode summary = ManagedActivityDiagnostics.summary(evidence("message:assistant"), 1, 1000);
        for (int index = 0; index < 3; index++) {
            ObjectNode fact = fact(index, "skill").put("toolKind", "hosted").put("execution", "success");
            fact.putObject("skill").put("resourceKind", index == 2 ? "extension_command" : "skill")
                    .put("name", "review").put("pin", "pin-" + index).put("origin", index == 0 ? "user" : "model")
                    .put("delivery", index == 0 ? "partial" : "complete");
            ManagedActivityDiagnostics.contribute(summary, null, fact);
        }
        assertThat(summary.path("tools").path("requested").longValue()).isEqualTo(3);
        assertThat(summary.path("skillLoads").path("requested").longValue()).isEqualTo(2);
        assertThat(summary.path("extensionCommands").path("requested").longValue()).isEqualTo(1);
        assertThat(summary.path("skillBuckets").size()).isEqualTo(3);
        for (JsonNode bucket : summary.path("skillBuckets")) {
            assertThat(bucket.path("resource").size()).isEqualTo(3);
            assertThat(bucket.path("resource").has("origin")).isFalse();
            assertThat(bucket.path("resource").has("delivery")).isFalse();
        }
    }

    // 【補足】ファイル/スキルのリソース情報について、既知の path を別の値で上書きせず矛盾として記録すること、
    // および partial の delivery が pending や unknown で後退しないことを検証する。
    @Test
    void resourceEvidenceRetainsKnownPathsAndPartialSkillDelivery() {
        ObjectNode before = fact(0, "read_file").put("delivery", "partial");
        before.putObject("file").put("operation", "read").put("path", "unknown").put("cwdRelative", ".");
        ManagedActivityDiagnostics.requireFact(before);
        ObjectNode observation = before.deepCopy().put("delivery", "pending");
        ((ObjectNode) observation.path("file")).put("path", "different");
        ObjectNode merged = ManagedActivityDiagnostics.merge(before, observation, false);
        assertThat(merged.path("file").path("path").asText()).isEqualTo("unknown");
        assertThat(merged.path("delivery").asText()).isEqualTo("partial");
        assertThat(merged.path("conflictingEvidence").asBoolean()).isTrue();
        ObjectNode skill = fact(1, "skill").put("toolKind", "hosted");
        skill.putObject("skill").put("resourceKind", "skill").put("name", "unknown").put("pin", "pin")
                .put("origin", "user").put("delivery", "partial");
        ManagedActivityDiagnostics.requireFact(skill);
        ObjectNode weaker = skill.deepCopy();
        ((ObjectNode) weaker.path("skill")).put("delivery", "unknown");
        assertThat(ManagedActivityDiagnostics.merge(skill, weaker, false).path("skill").path("delivery").asText()).isEqualTo("partial");
    }

    // 【補足】公開 API（ManagedSessionActivityService）の認可とカーソルの束縛を検証する。
    // 次ページ用カーソルは発行した実行主体と種類（tools/files）に結び付いており、別の実行主体や別の種類で
    // 使うと拒否される。ManagedAgentService はモックで、requireReadableSession が 404 を投げると統計取得も失敗する。
    @Test
    void passiveQueriesAuthorizeAndBindPaginationToActorAndKind() {
        commitRequests();
        ManagedAgentService authorization = mock(ManagedAgentService.class);
        ManagedSessionActivityService api = new ManagedSessionActivityService(authorization, records);
        JsonNode page = api.list(TENANT, "reader", SESSION, "tools", null, 2);
        String cursor = page.path("nextCursor").asText();
        assertThat(api.list(TENANT, "reader", SESSION, "tools", cursor, 2).path("items").size()).isEqualTo(2);
        assertThatThrownBy(() -> api.list(TENANT, "another", SESSION, "tools", cursor, 2)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> api.list(TENANT, "reader", SESSION, "files", cursor, 2)).isInstanceOf(ManagedAgentException.class);
        when(authorization.requireReadableSession(TENANT, "denied", SESSION)).thenThrow(new ManagedAgentException(404, "not_found", "Not found"));
        assertThatThrownBy(() -> api.statistics(TENANT, "denied", SESSION)).isInstanceOf(ManagedAgentException.class);
        verify(authorization).requireReadableSession(TENANT, "denied", SESSION);
    }

    // 【補足】射影（一覧・統計）を全削除した後、journal.acquire()（書き手の受け入れ）で再構築され、
    // 削除前と完全に同じ内容に戻ることを検証する。あわせて実行された SQL を ObservedJdbc で数え、
    //   - サイズ確認クエリは 32 リビジョンずつ（65 件 → 32, 32, 1）
    //   - 本文の読み込みは 1 バッチで 65 件
    // となること、つまり 1 件ずつ問い合わせる N+1 や無制限の読み込みをしていないことを確認する。
    @Test
    void writerAdmissionRebuildsMissingDerivedStateFromCommittedSource() {
        commitRebuildHistory();
        JsonNode before = records.findActivityStatistics(TENANT, SESSION).deepCopy();
        var domains = List.of(ManagedActivityDiagnostics.TOOLS, ManagedActivityDiagnostics.FILES, ManagedActivityDiagnostics.SKILLS);
        var pages = domains.stream().map(domain -> records.listActivity(TENANT, SESSION, domain, 64, null, null, 100)).toList();
        clearActivity();
        assertThat(records.findActivityStatistics(TENANT, SESSION)).isNull();
        jdbc.queries.clear();
        journal.acquire();
        assertThat(records.findActivityStatistics(TENANT, SESSION)).isEqualTo(before);
        assertThat(domains.stream().map(domain -> records.listActivity(TENANT, SESSION, domain, 64, null, null, 100)).toList()).isEqualTo(pages);
        assertResourceSizeQueries(32, 32, 1);
        assertThat(rebuildBodyReadsPerBatch()).containsExactly(65);
    }

    // 【補足】再構築は 1 バッチあたり 8 MiB の予算で区切って読む。ダミーのリソース参照（addBudgetReference）で
    // サイズを水増しし、予算ちょうどの境界でバッチがどう分割されるかを検証する。
    // 別の owner_kind・別の owner・別テナントの参照は予算に数えてはいけない（スコープ外の巨大データで誤判定しないため）。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void rebuildPreservesEightMiBTransactionAndBatchBoundaries(boolean fullTransactionBudget) {
        commitRequests();
        commit(results());
        JsonNode before = records.findActivityStatistics(TENANT, SESSION).deepCopy();
        long padding = 8L * 1024 * 1024 - rebuildCost(2) - (fullTransactionBudget ? 0 : rebuildCost(1));
        String journalOwner = ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, TENANT, SESSION);
        addBudgetReference(TENANT, "JOURNAL", journalOwner, 2, "padding-a", padding / 2);
        addBudgetReference(TENANT, "JOURNAL", journalOwner, 2, "padding-b", padding - padding / 2);
        addBudgetReference(TENANT, "MESSAGE",
                ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, TENANT, SESSION, "other-kind"),
                2, "other-kind", 8L * 1024 * 1024);
        addBudgetReference(TENANT, "JOURNAL",
                ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, TENANT, SESSION, "other-owner"),
                2, "other-owner", 8L * 1024 * 1024);
        addBudgetReference("other-tenant", "JOURNAL", journalOwner, 2, "other-scope", 8L * 1024 * 1024);
        clearActivity();
        jdbc.queries.clear();
        journal.acquire();
        assertThat(records.findActivityStatistics(TENANT, SESSION)).isEqualTo(before);
        if (fullTransactionBudget) {
            assertResourceSizeQueries(3, 2, 1);
            assertThat(rebuildBodyReadsPerBatch()).containsExactly(1, 1, 1);
        } else {
            assertResourceSizeQueries(3, 1);
            assertThat(rebuildBodyReadsPerBatch()).containsExactly(2, 1);
        }
    }

    // 【補足】最初のトランザクション単体で 8 MiB を 1 バイト超える場合、再構築は本文を 1 件も読まずに失敗し、
    // 統計の readiness は "rebuilding" のまま残る（不完全な統計を ready として公開しない）。
    @Test
    void rebuildRejectsOversizedFirstTransactionWithoutScanningAllCandidatesOrReadingBodies() {
        commitRebuildHistory();
        String journalOwner = ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, TENANT, SESSION);
        long padding = 8L * 1024 * 1024 + 1 - rebuildCost(1);
        addBudgetReference(TENANT, "JOURNAL", journalOwner, 1, "padding-a", padding / 2);
        addBudgetReference(TENANT, "JOURNAL", journalOwner, 1, "padding-b", padding - padding / 2);
        clearActivity();
        jdbc.queries.clear();
        assertThatThrownBy(() -> journal.acquire()).isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("Diagnostic recovery source exceeds its bounded batch");
        assertThat(records.findActivityStatistics(TENANT, SESSION).path("readiness").asText()).isEqualTo("rebuilding");
        assertResourceSizeQueries(32);
        assertThat(rebuildBodyReadsPerBatch()).containsExactly(0);
    }

    // 【補足】ヘッダーには「診断あり」と記録されているのに射影が消えている状態では、新しいコミットは
    // managed_activity_rebuilding で拒否される。acquire で再構築して ready になれば受け付けられる。
    // 再構築前に追記を許すと、欠けた統計に新しい分だけ足されて不正確になるためである。
    @Test
    void commitIsRefusedWhileTheActivityProjectionRebuildsAndAdmittedOnceReady() {
        commitRequests();
        commit(results());
        transactions.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'SESSION_RECORD' AND session_id = ?", SESSION);
            jdbc.update("DELETE FROM ma_session_record WHERE session_id = ?", SESSION);
        });
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head WHERE session_id = ?", Boolean.class, SESSION)).isTrue();
        var next = message("after-wipe", "assistant", evidence("message:after-wipe"), json.createArrayNode());
        assertThatThrownBy(() -> transactions.executeWithoutResult(status -> journal.commit(next)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_activity_rebuilding"));
        journal.acquire();
        assertThat(records.findActivityStatistics(TENANT, SESSION).path("readiness").asText()).isEqualTo("ready");
        commit(next);
    }

    // 【補足】listActivity の第 4 引数 upperSequence（ここでは 1 や 2）は、一覧に含めるイベントシーケンスの上限。
    // 上限 1 で取った後に結果（シーケンス 2）をコミットしても、上限 1 の一覧には混ざらないことを検証する。
    // これにより、ページをめくっている途中で新しい行が割り込んで順序や件数がずれることを防ぐ。
    @Test
    void pagingMembershipDoesNotAdmitRowsCreatedAfterTheFirstPage() {
        commitRequests();
        var first = records.listActivity(TENANT, SESSION, ManagedActivityDiagnostics.FILES, 1, null, null, 100);
        assertThat(first.items()).isEmpty();
        commit(results());
        assertThat(records.listActivity(TENANT, SESSION, ManagedActivityDiagnostics.FILES, 1, null, null, 100).items()).isEmpty();
        assertThat(records.listActivity(TENANT, SESSION, ManagedActivityDiagnostics.FILES, 2, null, null, 100).items()).hasSize(2);
    }

    // 【補足】ジャーナルの途中のリビジョン（2 または 33＝2 つ目のサイズ確認クエリの先頭）を削除すると、
    // 再構築は「source chain is incomplete」で失敗する。欠けたまま集計して少なすぎる合計を ready として公開しないため。
    // 欠落位置の直前までしか本文を読まないことも確認する。
    @ParameterizedTest
    @ValueSource(ints = {2, 33})
    void rebuildRejectsMissingMiddleTransactionsInsteadOfPublishingSmallerTotals(int missingRevision) {
        commitRebuildHistory();
        clearActivity();
        jdbc.update("DELETE FROM ma_session_journal_tx WHERE session_id = ? AND journal_revision = ?", SESSION, missingRevision);
        jdbc.queries.clear();
        assertThatThrownBy(() -> journal.acquire()).hasMessageContaining("source chain is incomplete");
        JsonNode statistics = records.findActivityStatistics(TENANT, SESSION);
        assertThat(statistics == null || !"ready".equals(statistics.path("readiness").asText())).isTrue();
        assertResourceSizeQueries(32);
        assertThat(rebuildBodyReadsPerBatch()).containsExactly(missingRevision - 1);
    }

    // 【補足】範囲外の候補行を 512 件直接挿入し、1 ページ目は候補走査の上限に達して空・partial=true になるが、
    // カーソルで次へ進めば本来の 4 件に到達できることを検証する（走査量を有限に保ちつつ取りこぼさない）。
    @Test
    void paginationBoundsCandidateScanningAndAdvancesPastNewMembers() {
        commitRequests();
        String resource = jdbc.queryForObject("SELECT record_resource_id FROM ma_session_record WHERE session_id = ? AND domain = ? LIMIT 1",
                String.class, SESSION, ManagedActivityDiagnostics.TOOLS);
        for (int index = 0; index < 512; index++) {
            String id = "new-" + index;
            jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id, domain, record_id, revision, record_resource_id, gmt_create, first_sequence) VALUES (?, 'w1', ?, ?, ?, 2, ?, ?, 2)", TENANT, SESSION, ManagedActivityDiagnostics.TOOLS, id, resource, 100000 + index);
        }
        var first = records.listActivity(TENANT, SESSION, ManagedActivityDiagnostics.TOOLS, 1, null, null, 50);
        assertThat(first.items()).isEmpty();
        assertThat(first.partial()).isTrue();
        assertThat(first.hasMore()).isTrue();
        var next = records.listActivity(TENANT, SESSION, ManagedActivityDiagnostics.TOOLS, 1, first.lastTime(), first.lastKey(), 50);
        assertThat(next.items()).hasSize(4);
        assertThat(next.hasMore()).isFalse();
    }

    // 【補足】以下はテスト用の補助メソッド群。
    // commitRebuildHistory: 要求・結果に加えて 62 件のメッセージをコミットし、ジャーナルを計 65 トランザクションにする
    // （genesis 1 + 要求 1 + 結果 1 + 62）。サイズ確認クエリの 32 件区切りをまたぐ件数にするため。
    private void commitRebuildHistory() {
        commitRequests();
        commit(results());
        for (int index = 0; index < 62; index++) {
            String id = "extra-" + index;
            commit(message(id, "assistant", evidence("message:" + id), json.createArrayNode()));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, SESSION)).isEqualTo(65);
    }

    // 【補足】射影（ma_session_record とそのリソース参照）だけを削除し、ジャーナル本体は残す。再構築テストの前提作り。
    private void clearActivity() {
        transactions.executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'SESSION_RECORD' AND session_id = ?", SESSION);
            jdbc.update("DELETE FROM ma_session_record WHERE session_id = ?", SESSION);
        });
    }

    // 【補足】指定リビジョンを再構築するのに必要なバイト数（トランザクション本文＋参照リソースの合計）を DB から計算する。
    private long rebuildCost(long revision) {
        String journalOwner = ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, TENANT, SESSION);
        return jdbc.queryForObject("SELECT byte_length FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? AND journal_revision = ?",
                Long.class, TENANT, SESSION, revision)
                + jdbc.queryForObject("SELECT COALESCE(SUM(r.byte_length), 0) FROM ma_resource_ref f JOIN ma_resource r"
                        + " ON r.resource_id = f.resource_id AND r.tenant_id = f.tenant_id AND r.session_id = f.session_id"
                        + " WHERE f.tenant_id = ? AND f.session_id = ? AND f.owner_kind = 'JOURNAL'"
                        + " AND f.owner_ref = ? AND f.owner_revision = ?", Long.class, TENANT, SESSION, journalOwner, revision);
    }

    // 【補足】サイズだけを持つ外部リソース（OBJECT_STORE 上にある想定）とその参照行を直接挿入し、予算計算を水増しする。
    private void addBudgetReference(String tenant, String ownerKind, String ownerRef, long revision, String id, long bytes) {
        // Size-only external resources are not diagnostic evidence and must never be fetched by the reducer.
        // サイズしか示さない外部リソースは診断の証拠ではなく、リデューサーが取得してはならない。
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id, resource_id,"
                        + " kind, schema_version, byte_length, sha256, storage_kind, object_key, state, gmt_create)"
                        + " VALUES (?, 'w1', ?, ?, 'managed-tool-outcome', 1, ?, ?, 'OBJECT_STORE', ?, 'REFERENCED', 1)",
                tenant, SESSION, id, bytes, ManagedSchemaKeys.key(id), id);
        jdbc.update("INSERT INTO ma_resource_ref (owner_kind, owner_ref, owner_revision,"
                        + " tenant_id, workspace_id, session_id, resource_id, gmt_create) VALUES (?, ?, ?, ?, 'w1', ?, ?, 1)", ownerKind, ownerRef, revision, tenant, SESSION, id);
    }

    // 【補足】記録した SQL のうちサイズ集計クエリ（SUM(r.byte_length)）の数と、各クエリの IN 句のリビジョン数
    // （プレースホルダー ? の数 - 固定の 3 個）を検証する。本文列（record_bytes 等）を読んでいないことも確認する。
    private void assertResourceSizeQueries(int... revisionsPerQuery) {
        var queries = jdbc.queries.stream().filter(sql -> sql.contains("SUM(r.byte_length)")).toList();
        assertThat(queries).hasSize(revisionsPerQuery.length);
        for (int index = 0; index < queries.size(); index++) {
            String sql = queries.get(index);
            assertThat(sql).contains("f.tenant_id = ?", "f.session_id = ?", "f.owner_kind = 'JOURNAL'", "f.owner_ref = ?",
                    "f.owner_revision IN (", "GROUP BY f.owner_revision").doesNotContain("record_bytes", "inline_bytes");
            assertThat(sql.chars().filter(value -> value == '?').count()).isEqualTo(3L + revisionsPerQuery[index]);
        }
    }

    // 【補足】記録した SQL から「バッチ開始クエリ」ごとに区切って、各バッチで本文読み込みクエリが何回走ったかを数える。
    private List<Integer> rebuildBodyReadsPerBatch() {
        List<Integer> counts = new ArrayList<>();
        for (String sql : jdbc.queries) {
            if (sql.startsWith("SELECT journal_revision, first_sequence")) {
                counts.add(0);
            } else if (sql.startsWith("SELECT record_bytes, record_digest FROM ma_session_journal_tx")) {
                counts.set(counts.size() - 1, counts.getLast() + 1);
            }
        }
        return counts;
    }

    // 【補足】query() をオーバーライドして実行された SQL 文字列を記録するテスト用 JdbcTemplate。
    // 再構築が何回・どんな SQL を発行したかを検証するために使う（モックではなく実 DB に流しつつ観測する）。
    private static final class ObservedJdbc extends ManagedSchemaJdbcTemplate {
        private final List<String> queries = new ArrayList<>();

        private ObservedJdbc(DataSource source) {
            super(source);
        }

        @Override
        public <T> T query(String sql, PreparedStatementSetter setter, ResultSetExtractor<T> extractor) {
            queries.add(sql);
            return super.query(sql, setter, extractor);
        }
    }

    // 【補足】アシスタントが 4 つのツール（call-0〜call-3）を呼ぶメッセージをコミットする。統計上は「要求 4 件」になる。
    private void commitRequests() {
        var parts = json.createArrayNode();
        int ordinal = 0;
        for (String name : List.of("read_file", "edit", "run_shell_command", "skill")) {
            parts.addObject().putObject("functionCall").put("id", "call-" + ordinal++).put("name", name).putObject("args");
        }
        commit(message("assistant", "assistant", evidence("message:assistant"), parts));
    }

    // 【補足】4 件のツール結果メッセージを作る。ordinal ごとの事実は次のとおり:
    //   0 read_file: 許可・成功・partial（ファイル docs/说明.md を read）
    //   1 edit: 拒否（denied）・未実行・complete（同ファイルを edit）
    //   2 run_shell_command: 許可・キャンセル・complete
    //   3 skill: 許可・成功・partial（スキル review）
    private CommitTransactionRequest results() {
        ObjectNode evidence = evidence("message:results");
        var parts = json.createArrayNode();
        int ordinal = 0;
        for (String name : List.of("read_file", "edit", "run_shell_command", "skill")) {
            ObjectNode fact = fact(ordinal, name).put("admission", ordinal == 1 ? "denied" : "allowed")
                    .put("execution", ordinal == 1 ? "not_started" : ordinal == 2 ? "cancelled" : "success")
                    .put("delivery", ordinal == 0 || ordinal == 3 ? "partial" : "complete");
            if (ordinal < 2) {
                fact.putObject("file").put("operation", ordinal == 0 ? "read" : "edit").put("path", "docs/说明.md").put("cwdRelative", ".");
            }
            if (ordinal == 3) {
                fact.put("toolKind", "hosted");
                fact.putObject("skill").put("resourceKind", "skill").put("name", "review").put("pin", "a".repeat(64)).put("origin", "user").put("delivery", "partial");
            }
            evidence.withArray("observations").add(fact);
            parts.addObject().putObject("functionResponse").put("id", "call-" + ordinal++).put("name", name).putObject("response");
        }
        return message("results", "tool_result", evidence, parts);
    }

    // 【補足】1 件のツール呼び出しの初期事実を作る。requestSequence/requestedAt はコミット時に決まる値なので取り除く。
    private ObjectNode fact(int ordinal, String name) {
        ObjectNode call = json.createObjectNode().put("id", "call-" + ordinal).put("name", name);
        ObjectNode fact = ManagedActivityDiagnostics.request(TENANT, SESSION, "assistant", ordinal, call, 1, 1000);
        fact.remove(List.of("requestSequence", "requestedAt"));
        return fact.put("toolKind", "builtin");
    }

    // 【補足】診断の証拠（evidence）の外枠を作る。observations に事実を追加して使う。
    private ObjectNode evidence(String source) {
        ObjectNode value = json.createObjectNode().put("schemaVersion", 1).put("reducerVersion", 1).put("epochId", "epoch-1")
                .put("startEventId", "message:assistant").put("sourceEventId", source).put("omittedObservationCount", 0);
        value.putArray("observations");
        value.putArray("coverageReasons");
        return value;
    }

    // 【補足】メッセージ本文と診断証拠を 2 つのリソースとして添付した commitMessage トランザクションを組み立てる。
    // contentDigest は本文ダイジェストと診断参照を合わせた値（ManagedActivityDiagnostics.commitDigest）に差し替える。
    // Java の record はイミュータブルなので、1 項目変えるだけでも全引数を渡して作り直している。
    private CommitTransactionRequest message(String id, String role, ObjectNode evidence, JsonNode parts) {
        ObjectNode message = json.createObjectNode().put("uuid", id).put("type", role);
        message.putObject("message").set("parts", parts);
        byte[] body = ExtensionRecordJournal.bytes(message);
        CommitResource content = resource("managed-message", body);
        CommitResource diagnostics = resource(ManagedActivityDiagnostics.KIND, ExtensionRecordJournal.bytes(evidence));
        var base = journal.request("commitMessage", id, body, 1000, event -> {
            event.put("kind", "message.committed").put("eventId", "message:" + id);
            ObjectNode payload = event.putObject("payload").put("messageId", id).put("role", role).putNull("parentMessageId");
            payload.set("contentRef", ManagedExtensionRecordStoreTest.hookRef(content));
            payload.set("diagnosticsRef", ManagedExtensionRecordStoreTest.hookRef(diagnostics));
        }, lines -> lines);
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(), base.expectedJournalRevision(),
                base.expectedCommittedSequence(), base.transactionId(), base.operation(), base.commandId(),
                ManagedActivityDiagnostics.commitDigest(content.digest(), ManagedExtensionRecordStoreTest.hookRef(diagnostics)),
                base.firstSequence(), base.lastSequence(), base.eventCount(), base.eventsDigest(), base.previousCommitDigest(), base.commitDigest(),
                base.activationEpoch(), base.latestCheckpointResourceId(), base.recordCount(), base.recordBytesBase64(), base.recordDigest(), List.of(content, diagnostics));
    }

    // 【補足】本文をインラインに持つ（Base64）コミット用リソースを作る。ID は "種類:SHA-256"。
    private CommitResource resource(String kind, byte[] body) {
        return new CommitResource(kind + ":" + ExtensionRecordJournal.sha256(body), kind, 1, body.length,
                ExtensionRecordJournal.sha256(body), Base64.getEncoder().encodeToString(body));
    }

    private CommitTransactionRequest withResources(CommitTransactionRequest base, String digest, List<CommitResource> resources) {
        return new CommitTransactionRequest(base.workspaceId(), base.writerId(), base.writerGeneration(), base.expectedJournalRevision(),
                base.expectedCommittedSequence(), base.transactionId(), base.operation(), base.commandId(), digest,
                base.firstSequence(), base.lastSequence(), base.eventCount(), base.eventsDigest(), base.previousCommitDigest(), base.commitDigest(),
                base.activationEpoch(), base.latestCheckpointResourceId(), base.recordCount(), base.recordBytesBase64(), base.recordDigest(), resources);
    }

    // 【補足】トランザクション内でコミットし、テスト用ジャーナルの内部状態（リビジョン・シーケンス）を進める。
    private void commit(CommitTransactionRequest request) {
        transactions.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
    }
}
