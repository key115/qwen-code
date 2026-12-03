package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Session ジャーナルへのコミット（journal.commit）が原子的（atomic）であること、
// つまり途中で落ちても「全部書かれる」か「何も書かれない」かのどちらかになることを検証するテスト。
// - 1 回のコミットは複数テーブルへ書く: ma_resource（本体）→ ma_resource_ref（参照）→ ma_session_record（索引）
//   → ma_session_journal_tx（トランザクション記録）→ ma_session_head（最新リビジョン）。スケジュールなら ma_schedule も。
// - FaultJdbc（このファイル末尾）が、指定した SQL の実行直後に SimulatedCrash を投げて「その時点でのクラッシュ」を再現する。
// - あわせて、ウェイク（wake。監視などの通知で Session を自動で起こす仕組み）用ヒント列と、
//   自動化スケジュール（schedule）の投影がジャーナルと一緒にコミット／ロールバックされることも確認する。
// MySQL 版は ManagedSchemaJournalMySqlIT（dataSource() を上書き）。

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.persistence.JdbcAutomationLedgerStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedSchemaJournalAtomicityTest {
    private FaultJdbc jdbc;
    private TransactionTemplate transactions;
    private ExtensionRecordJournal journal;
    private JdbcAutomationLedgerStore automationLedger;
    private final String tenant = "atomic-tenant";
    private final String session = "atomic-session";

    // 【補足】DB を差し替えるためのフック（既定はテストごとの H2 インメモリ DB）。
    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:atomic32-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    // 【補足】スキーマを作成し、故障注入できる FaultJdbc で Session ストアを組み立てて、ジャーナルを開く
    // （genesis トランザクションが記録され、journal_revision=1 の状態になる）。
    @BeforeEach
    void setup() {
        var source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new FaultJdbc(source);
        automationLedger = new JdbcAutomationLedgerStore(jdbc);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        journal =
                new ExtensionRecordJournal(
                        com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc), tenant, "workspace", session);
        transactions.executeWithoutResult(status -> journal.open());
    }

    // 【補足】5 つの書き込み境界それぞれの直後でクラッシュさせ、毎回次を確認する:
    // 1. リソース・参照・索引の各テーブルに行が 1 つも残らない。ジャーナルは genesis の 1 件のみ、リビジョンは 1 のまま。
    // 2. 故障を解除して同じ要求を再コミットすると成功し（リビジョン 2）、さらにもう一度送ると「再生（replayed）」扱いになる。
    // ＝不完全な書き込みが残らず、再試行で正しく完了できる（完全な接頭部分＝prefix だけが残る）。
    @ParameterizedTest
    @ValueSource(
            strings = {
                "INSERT INTO ma_resource ",
                "INSERT INTO ma_resource_ref ",
                "INSERT INTO ma_session_record ",
                "INSERT INTO ma_session_journal_tx ",
                "UPDATE ma_session_head SET journal_revision"
            })
    void failureAfterEveryPersistenceBoundaryLeavesOnlyTheCompletePrefix(String boundary)
            throws Exception {
        var revision =
                ManagedExtensionProjectionContractTest.fixtures()
                        .required("monitorChainCases")
                        .get(0)
                        .required("revisions")
                        .get(0);
        var request =
                journal.request(
                        "atomic-command",
                        revision.required("monitorRun"),
                        revision.required("occurredAt").longValue());
        jdbc.boundary = boundary;
        assertThatThrownBy(
                        () -> transactions.executeWithoutResult(status -> journal.commit(request)))
                .isInstanceOf(SimulatedCrash.class);
        assertThat(jdbc.injected).isTrue();
        for (String table : new String[] {"ma_resource", "ma_resource_ref", "ma_session_record"}) {
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT COUNT(*) FROM "
                                            + table
                                            + " WHERE tenant_id = ? AND session_id = ?",
                                    Integer.class,
                                    tenant,
                                    session))
                    .as(table)
                    .isZero();
        }
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id = ? AND"
                                    + " session_id = ?",
                                Integer.class,
                                tenant,
                                session))
                .isEqualTo(1);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT journal_revision FROM ma_session_head WHERE tenant_id = ?"
                                    + " AND session_id = ?",
                                Long.class,
                                tenant,
                                session))
                .isEqualTo(1);
        jdbc.boundary = null;
        var committed = transactions.execute(status -> journal.commit(request));
        assertThat(committed.journalRevision()).isEqualTo(2);
        assertThat(transactions.execute(status -> journal.commit(request)).replayed()).isTrue();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session_journal_tx WHERE tenant_id = ? AND"
                                    + " session_id = ?",
                                Integer.class,
                                tenant,
                                session))
                .isEqualTo(2);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_session_record WHERE tenant_id = ? AND"
                                    + " session_id = ?",
                                Integer.class,
                                tenant,
                                session))
                .isPositive();
    }

    // 【補足】ウェイクのヒント列（is_wake_pending / wake_head_revision / is_wake_scan_pending）の検証。
    // knownPrefix=true は「どこまで検査済みか（wake_head_revision）が分かっている」状態、false は不明（null）の状態。
    // 1. 入力（通知）付きの監視レコードをコミットすると、同じトランザクション内でヒントが立つ（pending=true, revision=2 など）。
    // 2. そのトランザクションが失敗するとヒントも元に戻る（ロールバック）。再コミットすれば立つ。
    // 3. 後半: 旧来の受付でヒントが更新されていない状態から、無関係な普通のコミットをしても
    //    wake_head_revision を進めず（1 のまま）、代わりに scan_pending=true で再走査を促す。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void wakeHintCommitsAndRollsBackWithItsAcceptedInput(boolean knownPrefix) throws Exception {
        assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT is_wake_scan_pending FROM ma_session_head", Boolean.class)).isFalse();
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = FALSE, wake_head_revision = ?", knownPrefix ? 1L : null);
        var monitor = ManagedExtensionProjectionContractTest.fixtures()
                .required("monitorChainCases").get(0).required("revisions").get(0).required("monitorRun");
        var prepared = journal.request("wake-admit", monitor, 1_000);
        var body = prepared.resources().stream().filter(resource -> resource.kind().equals("managed-monitor_run"))
                .findFirst().orElseThrow();
        monitor = new ObjectMapper().readTree(Base64.getDecoder().decode(body.bytesBase64()));
        var closure = prepared.resources().stream().filter(resource -> !resource.kind().equals("managed-monitor_run"))
                .toList();
        var input = hookResource("wake-input", "managed-input", "notification".getBytes(StandardCharsets.UTF_8));
        var request = journal.requestDomainWithInput("wake-admit", "monitor_run", monitor, closure, "wake-turn", input);
        assertThatThrownBy(() -> transactions.executeWithoutResult(status -> {
            journal.commit(request);
            assertThat(jdbc.queryForObject("SELECT is_wake_pending FROM ma_session_head", Boolean.class)).isTrue();
            assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class))
                    .isEqualTo(knownPrefix ? 2L : null);
            assertThat(jdbc.queryForObject("SELECT is_wake_scan_pending FROM ma_session_head", Boolean.class)).isTrue();
            throw new SimulatedCrash();
        })).isInstanceOf(SimulatedCrash.class);
        assertThat(jdbc.queryForObject("SELECT is_wake_pending FROM ma_session_head", Boolean.class)).isFalse();
        assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class))
                .isEqualTo(knownPrefix ? 1L : null);
        transactions.executeWithoutResult(status -> journal.commit(request));
        assertThat(jdbc.queryForObject("SELECT is_wake_pending FROM ma_session_head", Boolean.class)).isTrue();
        assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class))
                .isEqualTo(knownPrefix ? 2L : null);
        journal.committed(request);

        // A legacy admission did not maintain the hint; an unrelated modern
        // commit must not mark that unexamined prefix as current.
        // 従来の受付ではヒントを更新していなかった。無関係の現行コミットが、未検査の接頭部分を最新とみ
        // なしてはならない。
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = FALSE, wake_head_revision = 1");
        var next = ManagedExtensionProjectionContractTest.fixtures()
                .required("monitorChainCases").get(0).required("revisions").get(1);
        var ordinary = journal.request("ordinary-update", next.required("monitorRun"),
                next.required("occurredAt").longValue());
        transactions.executeWithoutResult(status -> journal.commit(ordinary));
        assertThat(jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class)).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT is_wake_pending FROM ma_session_head", Boolean.class)).isFalse();
        assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT is_wake_scan_pending FROM ma_session_head", Boolean.class)).isTrue();
    }

    // 【補足】すでにウェイク待ち（is_wake_pending=true）のとき、普通のコミットでその印を消さないことを確認する（通知の取りこぼし防止）。
    @Test
    void anOrdinaryCommitPreservesAnAlreadyPendingWake() throws Exception {
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE, wake_head_revision = 1");
        var monitor = ManagedExtensionProjectionContractTest.fixtures()
                .required("monitorChainCases").get(0).required("revisions").get(0).required("monitorRun");
        var ordinary = journal.request("ordinary-update", monitor, 1_000);
        transactions.executeWithoutResult(status -> journal.commit(ordinary));
        assertThat(jdbc.queryForObject("SELECT is_wake_pending FROM ma_session_head", Boolean.class)).isTrue();
        assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT is_wake_scan_pending FROM ma_session_head", Boolean.class)).isTrue();
    }

    // 【補足】自動化スケジュール（schedule）レコードのコミット中、ma_schedule への投影はトランザクション内では見えるが、
    // 例外でロールバックすると投影もリソースも消え、リビジョンは 1 のまま。再コミット後は投影が作られ
    // （recordRevision=1、armedAt＝次回起動予定時刻が設定される）、同じ要求の再送は再生扱いで投影も変わらない。
    @Test
    void scheduleProjectionRollsBackWithJournalResourcesAndHead() throws Exception {
        ObjectNode schedule = ((ObjectNode) ManagedAutomationRecordContractTest
                .fixtures().get("templates").get("schedule")).deepCopy();
        schedule.put("scheduleId", "schedule-" + session);
        schedule.put("targetSessionId", session);
        CommitResource prompt = hookResource("schedule-prompt", "managed-automation-prompt",
                "Run it.".getBytes(StandardCharsets.UTF_8));
        schedule.set("promptRef", hookRef(prompt));
        var request = journal.requestDomain("schedule-open", "schedule", schedule,
                List.of(prompt), 1_000);
        assertThatThrownBy(() -> transactions
                .executeWithoutResult(status -> {
                    journal.commit(request);
                    assertThat(automationLedger.findSchedule(tenant, schedule.get("scheduleId").asText()))
                            .isPresent();
                    throw new IllegalStateException("crash before journal transaction commit");
                })).isInstanceOf(IllegalStateException.class);
        assertThat(automationLedger.findSchedule(tenant, schedule.get("scheduleId").asText())).isEmpty();
        for (String table : List.of("ma_resource", "ma_resource_ref", "ma_session_record")) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + table
                    + " WHERE tenant_id = ? AND session_id = ?", Integer.class, tenant, session))
                    .as(table).isZero();
        }
        assertThat(jdbc.queryForObject("SELECT journal_revision FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                + " WHERE tenant_id = ? AND session_id = ?", Integer.class, tenant, session)).isEqualTo(1);
        transactions.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
        var projected = automationLedger.findSchedule(tenant, schedule.get("scheduleId").asText()).orElseThrow();
        assertThat(projected.recordRevision()).isEqualTo(1);
        assertThat(projected.goal()).isEqualTo(schedule.get("goal").asText());
        assertThat(projected.armedAt()).isGreaterThan(1_000);
        assertThat(transactions.execute(status -> journal.commit(request)).replayed()).isTrue();
        assertThat(automationLedger.findSchedule(tenant, projected.scheduleId()).orElseThrow()).isEqualTo(projected);
    }

    // 【補足】スケジュール定義の更新と、スキャナー（期限の来たスケジュールを拾って実行する処理）の状態の関係:
    // 1. スキャナーが claim（リース取得・fence 番号発行）して watermark（処理済み位置）を 77 に進める。
    // 2. 定義を無効化（enabled=false）してコミット → armedAt は 10 のまま（再設定しない）。
    // 3. 再び有効化 → armedAt が再設定される（10 より後）。リース所有者・期限・fence・watermark はそのまま保たれる。
    // 定義の更新がスキャナーの実行中の作業を横取り・巻き戻ししないことの確認。
    @Test
    void definitionCommitKeepsScannerOwnershipAndRearmsOnlyWhenEnabled() throws Exception {
        ObjectNode schedule = ((ObjectNode) ManagedAutomationRecordContractTest
                .fixtures().get("templates").get("schedule")).deepCopy();
        String id = "schedule-" + session;
        schedule.put("scheduleId", id).put("targetSessionId", session).put("enabled", true);
        CommitResource prompt = hookResource("schedule-prompt", "managed-automation-prompt",
                "Run it.".getBytes(StandardCharsets.UTF_8));
        schedule.set("promptRef", hookRef(prompt));
        commitSchedule("schedule-open", "schedule", schedule, List.of(prompt));
        jdbc.update("UPDATE ma_schedule SET armed_at = 10 WHERE tenant_id = ? AND schedule_id = ?", tenant, id);
        long fence = automationLedger.claim(tenant, id, "scanner", Long.MAX_VALUE, 20);
        automationLedger.advanceWatermark(tenant, id, "scanner", fence, 77, 20);
        ObjectNode disabled = schedule.deepCopy().put("enabled", false)
                .put("definitionRevision", 2).put("definitionDigest", "b".repeat(64));
        commitSchedule("schedule-disable", "schedule", disabled, List.of());
        assertThat(automationLedger.findSchedule(tenant, id).orElseThrow().armedAt()).isEqualTo(10);
        ObjectNode enabled = disabled.deepCopy().put("enabled", true)
                .put("definitionRevision", 3).put("definitionDigest", "c".repeat(64));
        commitSchedule("schedule-enable", "schedule", enabled, List.of());
        var row = automationLedger.findSchedule(tenant, id).orElseThrow();
        assertThat(row.armedAt()).isGreaterThan(10);
        assertThat(row.recordRevision()).isEqualTo(3);
        assertThat(row.leaseOwner()).isEqualTo("scanner");
        assertThat(row.leaseUntil()).isEqualTo(Long.MAX_VALUE);
        assertThat(row.fence()).isEqualTo(fence);
        assertThat(row.watermarkSlot()).isEqualTo(77);
    }

    // 【補足】スケジュール投影の後の各境界でクラッシュさせても、スケジュール・索引・参照が残らず、リビジョンは 1 のまま。
    // 故障を解除して再コミットすればスケジュールが作られることを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"INSERT INTO ma_schedule ", "INSERT INTO ma_session_journal_tx ",
            "UPDATE ma_session_head SET journal_revision"})
    void failureAfterScheduleProjectionRollsBackTheDefinition(String boundary) throws Exception {
        ObjectNode schedule = schedule();
        CommitResource prompt = prompt();
        schedule.set("promptRef", hookRef(prompt));
        var request = journal.requestDomain("schedule-open", "schedule", schedule, List.of(prompt), 1_000);
        jdbc.boundary = boundary;
        assertThatThrownBy(() -> transactions.executeWithoutResult(status -> journal.commit(request)))
                .isInstanceOf(SimulatedCrash.class);
        assertThat(jdbc.injected).isTrue();
        assertThat(automationLedger.findSchedule(tenant, schedule.get("scheduleId").asText())).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT journal_revision FROM ma_session_head", Long.class)).isEqualTo(1);
        jdbc.boundary = null;
        transactions.executeWithoutResult(status -> journal.commit(request));
        assertThat(automationLedger.findSchedule(tenant, schedule.get("scheduleId").asText()))
                .isPresent();
    }

    // 【補足】契約上の最大サイズ（cron 式 4096 文字、タイムゾーン 194 文字、goal 4096 文字）のスケジュールが
    // ma_schedule の列に切り詰められずにそのまま保存・取得できることを確認する（列の長さ不足の検出）。
    @Test
    void scheduleProjectionPreservesPrivateDefinitionSizeContract() throws Exception {
        ObjectNode schedule = schedule();
        String cron = "0,".repeat(2042) + "0000 * * * *";
        String timezone = "A".repeat(64) + "/" + "B".repeat(64) + "/" + "C".repeat(64);
        assertThat(cron.length()).isEqualTo(4096);
        assertThat(timezone.length()).isEqualTo(194);
        schedule.put("cron", cron).put("timezone", timezone).put("goal", "g".repeat(4096));
        CommitResource prompt = prompt();
        schedule.set("promptRef", hookRef(prompt));
        commitSchedule("long-schedule", "schedule", schedule, List.of(prompt));
        var row = automationLedger.findSchedule(tenant, schedule.get("scheduleId").asText()).orElseThrow();
        assertThat(row.cron()).isEqualTo(cron);
        assertThat(row.timezone()).isEqualTo(timezone);
        assertThat(row.goal()).hasSize(4096);
    }

    // 【補足】以下は補助メソッド: schedule()=共有フィクスチャのスケジュールのテンプレート、prompt()=プロンプト本文のリソース、
    // commitSchedule()=スケジュールをコミットして完了記録まで行う、hookResource()/hookRef()=リソースとその参照 JSON を作る。
    private ObjectNode schedule() throws Exception {
        return ((ObjectNode) ManagedAutomationRecordContractTest.fixtures()
                .get("templates").get("schedule")).deepCopy()
                .put("scheduleId", "schedule-" + session).put("targetSessionId", session);
    }

    private CommitResource prompt() {
        return hookResource("schedule-prompt", "managed-automation-prompt",
                "Run it.".getBytes(StandardCharsets.UTF_8));
    }

    private void commitSchedule(String commandId, String domain, ObjectNode schedule,
            List<CommitResource> resources) {
        var request = journal.requestDomain(commandId, domain, schedule, resources, 1_000);
        transactions.executeWithoutResult(status -> journal.commit(request));
        journal.committed(request);
    }

    private static CommitResource hookResource(String id, String kind, byte[] bytes) {
        return new CommitResource(id, kind, 1, bytes.length, ExtensionRecordJournal.sha256(bytes),
                Base64.getEncoder().encodeToString(bytes));
    }

    private static ObjectNode hookRef(CommitResource resource) {
        return JsonNodeFactory.instance.objectNode().put("resourceId", resource.resourceId())
                .put("kind", resource.kind()).put("schemaVersion", resource.schemaVersion())
                .put("byteLength", resource.byteLength()).put("digest", resource.digest());
    }

    // 【補足】故障注入で投げる専用の例外。他の例外と区別して「意図したクラッシュ」であることを確認するため。
    private static final class SimulatedCrash extends RuntimeException {}

    // 【補足】update() を上書きした JdbcTemplate。SQL を実行した後、その SQL（空白を正規化）が boundary で始まっていれば
    // injected=true にして SimulatedCrash を投げる。SQL は実行済みなので「書いた直後に落ちた」状態を再現できる。
    private static final class FaultJdbc extends ManagedSchemaJdbcTemplate {
        private String boundary;
        private boolean injected;

        FaultJdbc(DataSource source) {
            super(source);
        }

        @Override
        public int update(String sql, Object... arguments) {
            int changed = super.update(sql, arguments);
            if (boundary != null && sql.replaceAll("\\s+", " ").startsWith(boundary)) {
                injected = true;
                throw new SimulatedCrash();
            }
            return changed;
        }
    }
}
