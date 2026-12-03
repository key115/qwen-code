package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Hook 実行レコード（hook_execution）をジャーナルに受け付ける際の重複チェックが、
// 履歴全体を読み直すのではなく ma_session_record の索引列（hook_once_key / hook_occurrence_id / hook_ordinal）と
// 一意インデックス（unique index）で効率よく行われることを検証するテスト。
// - once キー: 「1 回だけ実行する」Hook の消費済み印。同じキーは二度使えない。
// - 発生（occurrence）と通し番号（ordinal）: 1 つのイベント発生に対する何番目の Hook 実行か。同じ組は重複不可。
// - HookAdmissionHistory（同ディレクトリのヘルパー）が、実行 i を「発生 i/4 の ordinal i%4、奇数 i は once キーを消費」
//   という規則で大量に受け付け、その際の SQL 実行回数を数える。

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Hook admission checks once keys, occurrence ordinals and catalog pins through indexed
 * projections, on H2 in MySQL mode; ManagedAgentMySqlIT runs the same current admission contracts
 * on MySQL.
 *
 * H2 の MySQL モードで、Hook の受付がインデックス付き投影を通して once キー、各発生の通し番号、
 * カタログの固定値を確認する。同じ現行の受付契約を MySQL 上で検証するのは ManagedAgentMySqlIT
 * である。
 */
class ManagedHookAdmissionIndexTest {
    private static final String TENANT = "tenant-hook-index";
    private static final String WORKSPACE = "workspace-hook-index";

    // 【補足】履歴が 9 件のときと 401 件のときで、1 回の受付に要する SELECT 数・SQL 文の数が同じであることを確認する。
    // 履歴量に比例して問い合わせが増える（O(n)）実装になっていない＝索引で O(1) に判定できていることの検証。
    @Test
    void admitsWithoutReadingTheAccumulatedHistory() throws Exception {
        JdbcDataSource dataSource = migrated();
        HookAdmissionHistory history =
                new HookAdmissionHistory(
                        dataSource, TENANT, WORKSPACE, UUID.randomUUID().toString());
        // Equal modulo 4: both are ordinal 1 of their occurrence, beside a
        // committed sibling, and both consume a once key.
        // 4 で割った余りが等しい。どちらもそれぞれの発生における通し番号が 1 で、すでにコミット済みの
        // 兄弟があり、once キーを 1 つ消費する。
        HookAdmissionHistory.Admission early = history.admitUntil(10);
        HookAdmissionHistory.Admission late = history.admitUntil(402);
        assertThat(early.history()).isEqualTo(9);
        assertThat(late.history()).isEqualTo(401);
        assertThat(early.selects())
                .as("lookups admitting execution %d", early.history())
                .isPositive();
        assertThat(early.statements()).isPositive();
        assertThat(late.selects())
                .as("SELECTs of execution %d vs %d", late.history(), early.history())
                .isEqualTo(early.selects());
        assertThat(late.statements()).isEqualTo(early.statements());
    }

    // 【補足】200 件の履歴がある状態で、次の不正な受付がすべて拒否され、リビジョン総数が変わらないことを確認する:
    // 1. 最古の once キー once-1 の再利用 → "onceKey"。
    // 2. 発生 0 の使用済み ordinal 2 の再利用、イベント名を変えた同じ発生 → "unique ordinals"。
    // 3. 存在するが別の計画（plan）を指す同じ発生 → "unique ordinals"。
    // 4. カタログ置き換え後: 既存の発生を新しい登録に付け替えるのは拒否、新しい発生と、元の登録のままの次の ordinal は受理（+2 件）。
    @Test
    void refusesConsumedOnceKeysAndOrdinalsAcrossALongHistory() throws Exception {
        JdbcDataSource dataSource = migrated();
        String sessionId = UUID.randomUUID().toString();
        HookAdmissionHistory history =
                new HookAdmissionHistory(dataSource, TENANT, WORKSPACE, sessionId);
        history.admitUntil(200);
        JdbcTemplate jdbc = new JdbcTemplate(dataSource);
        int committed = revisions(jdbc, sessionId);

        // The oldest once key, not only a recent one, is still consumed.
        // 最近の once キーだけでなく、最も古い once キーも使用済みのままである。
        ObjectNode once = history.execution(1000);
        once.put("onceKey", "once-1");
        assertRefused(history, "reuse-once", once, "onceKey");
        // Ordinal 2 of the first occurrence is taken; its next one is not
        // when it keeps the occurrence's registration, event and plan.
        // 最初の発生の通し番号 2 は使用済みだが、同じ登録、イベント、計画のままであれば、次の通し番号は
        // 空いている。
        ObjectNode ordinal = history.execution(1000);
        ordinal.put("occurrenceId", "occurrence-0").put("ordinal", 2);
        assertRefused(history, "reuse-ordinal", ordinal, "unique ordinals");
        ObjectNode moved = history.execution(1000);
        moved.put("occurrenceId", "occurrence-0").put("ordinal", 9).put("eventName", "AfterTool");
        assertRefused(history, "moved-event", moved, "unique ordinals");
        // A plan that exists, but is not the occurrence's.
        // 存在はするが、この発生に属さない計画。
        byte[] other = "{\"hooks\":[]}".getBytes(StandardCharsets.UTF_8);
        CommitResource plan =
                new CommitResource(
                        "other-plan",
                        "hook-data",
                        1,
                        other.length,
                        ExtensionRecordJournal.sha256(other),
                        Base64.getEncoder().encodeToString(other));
        ObjectNode replanned = history.execution(1000);
        replanned.put("occurrenceId", "occurrence-0").put("ordinal", 9);
        replanned
                .withObject("/planRef")
                .put("resourceId", plan.resourceId())
                .put("byteLength", plan.byteLength())
                .put("digest", plan.digest());
        assertThatThrownBy(
                        () ->
                                history.commit(
                                        "replanned", "hook_execution", replanned, List.of(plan)))
                .as("replanned")
                .isInstanceOf(ManagedAgentException.class)
                .hasMessageContaining("unique ordinals");
        assertThat(revisions(jdbc, sessionId)).isEqualTo(committed);

        // After a catalog replacement, new occurrences bind to the new
        // registration while an existing occurrence keeps its own.
        // カタログを置き換えると、新たな発生は新しい登録に結び付き、既存の発生は元の登録を保持する。
        ObjectNode replaced = history.replaceCatalog("registration-2", "catalog-2");
        committed = revisions(jdbc, sessionId);
        ObjectNode rebound = replaced.deepCopy();
        rebound.put("hookExecutionId", "rebound")
                .put("occurrenceId", "occurrence-0")
                .put("ordinal", 9)
                .putNull("onceKey");
        rebound.withObject("/run").put("effectId", "rebound");
        assertRefused(history, "rebound", rebound, "unique ordinals");
        ObjectNode fresh = replaced.deepCopy();
        fresh.put("hookExecutionId", "fresh")
                .put("occurrenceId", "occurrence-new")
                .put("onceKey", "once-new");
        fresh.withObject("/run").put("effectId", "fresh");
        history.commit("fresh", "hook_execution", fresh, List.of());
        ObjectNode next = history.execution(1001);
        next.put("occurrenceId", "occurrence-0").put("ordinal", 9).putNull("onceKey");
        history.commit("next-ordinal", "hook_execution", next, List.of());
        assertThat(revisions(jdbc, sessionId)).isEqualTo(committed + 2);
    }

    // 【補足】once キーや発生 ID は Session ごとの名前空間であることを確認する。2 つの Session に同じ名前のキーを
    // 使わせても衝突せず、それぞれに once キー付きの行が 2 件（実行 1 と 3）ずつ記録される。
    @Test
    void consumesOnceKeysAndOrdinalsPerSession() throws Exception {
        JdbcDataSource dataSource = migrated();
        JdbcTemplate jdbc = new JdbcTemplate(dataSource);
        // Two Sessions of one tenant name the same once keys and occurrences.
        // 同じテナントの 2 つのセッションが、同じ名前の once キーと発生を持つ。
        List<String> sessions = List.of(UUID.randomUUID().toString(), UUID.randomUUID().toString());
        for (String sessionId : sessions) {
            new HookAdmissionHistory(dataSource, TENANT, WORKSPACE, sessionId).admitUntil(4);
        }
        for (String sessionId : sessions) {
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT COUNT(*) FROM"
                                            + " ma_session_record WHERE"
                                            + " session_id = ? AND hook_once_key IS NOT NULL",
                                    Integer.class,
                                    sessionId))
                    .isEqualTo(2);
        }
    }

    @Test
    void theUniqueIndexesRefuseADuplicateTheChecksMissed() throws Exception {
        JdbcDataSource dataSource = migrated();
        String sessionId = UUID.randomUUID().toString();
        new HookAdmissionHistory(dataSource, TENANT, WORKSPACE, sessionId).admitUntil(4);
        JdbcTemplate jdbc = new JdbcTemplate(dataSource);
        // A row written past the store's checks, as a concurrent writer
        // that skipped them would, collides with the committed projection.
        // ストアの検査を経ずに書かれた行（検査をすり抜けた並行書き込みが書くような行）は、
        // コミット済みの投影と衝突する。
        // 【補足】アプリ側の検査が漏れても、DB の一意インデックスが最後の防衛線として DuplicateKeyException を
        // 出すことを、INSERT ... SELECT で既存行の once キー（または発生 ID＋ordinal）を複製して確かめている。
        for (String column : List.of("hook_once_key", "hook_occurrence_id")) {
            assertThatThrownBy(
                            () ->
                                    jdbc.update(
                                            "INSERT INTO ma_session_record ("
                                                + "tenant_id, workspace_id,"
                                                + " session_id, domain, record_id, operation_id,"
                                                + " revision, record_resource_id, gmt_create,"
                                                + " hook_once_key, hook_occurrence_id,"
                                                + " hook_ordinal) SELECT"
                                                + " tenant_id, workspace_id, session_id, domain,"
                                                + " 'duplicate', ?, 1, record_resource_id,"
                                                + " gmt_create, "
                                                    + (column.equals("hook_once_key")
                                                            ? "hook_once_key, 'x', 0"
                                                            : "NULL, hook_occurrence_id,"
                                                                  + " hook_ordinal")
                                                    + " FROM ma_session_record"
                                                    + " WHERE session_id = ? AND record_id = ?",
                                            "operation-" + column,
                                            sessionId,
                                            "execution-1"))
                    .as(column)
                    .isInstanceOf(DuplicateKeyException.class);
        }
    }

    // 【補足】競合（race）のケース: アプリの検査では空いていた once キーが、INSERT の直前に別の書き込み（intruder）に
    // 取られた場合を interleaveOnceKey() で再現する。
    // 1. 受付は ERROR_REJECTED で拒否され、ma_session_record の行数は変わらない（トランザクション全体がロールバック）。
    // 2. ログ（Logback の ListAppender で捕捉）には WARN でインデックス名 uk_ma_hook_once が出るが、
    //    クライアントへの拒否メッセージには内部のインデックス名を含めない（内部構造を漏らさない）。
    // 3. 割り込みが無くなった後の再試行は成功し、intruder の行は残っていない。
    @Test
    void refusesAndRollsBackAnAdmissionThatLosesARaceToTheIndex() throws Exception {
        JdbcDataSource dataSource = migrated();
        String sessionId = UUID.randomUUID().toString();
        HookAdmissionHistory history =
                new HookAdmissionHistory(dataSource, TENANT, WORKSPACE, sessionId);
        history.admitUntil(4);
        JdbcTemplate jdbc = new JdbcTemplate(dataSource);
        int rows =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM" + " ma_session_record WHERE session_id = ?",
                        Integer.class,
                        sessionId);
        // A once key the checks found free is taken before the insert lands.
        // 検査時には空いていた once キーが、挿入の成立前に取得される。
        ObjectNode execution = history.execution(5);
        history.interleaveOnceKey("once-5");
        Logger log = (Logger) LoggerFactory.getLogger(JdbcManagedExtensionRecordStore.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        log.addAppender(logged);
        try {
            assertRefused(history, "race", execution, "repeats a record or a Hook once key");
        } finally {
            log.detachAppender(logged);
        }
        // Only the log names the index; the refusal does not.
        // インデックス名が現れるのはログだけで、拒否応答には含まれない。
        assertThat(logged.list)
                .singleElement()
                .satisfies(
                        event -> {
                            assertThat(event.getLevel()).isEqualTo(Level.WARN);
                            assertThat(event.getThrowableProxy().getMessage())
                                    .containsIgnoringCase("uk_ma_hook_once");
                        });
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM" + " ma_session_record WHERE session_id = ?",
                                Integer.class,
                                sessionId))
                .isEqualTo(rows);
        history.commit("after-race", "hook_execution", execution, List.of());
        assertThat(
                        jdbc.queryForList(
                                "SELECT record_id FROM" + " ma_session_record WHERE session_id = ?",
                                String.class,
                                sessionId))
                .hasSize(rows + 1)
                .contains("execution-5")
                .doesNotContain("intruder");
    }

    // 【補足】ManagedSchema.initialize() をもう一度実行しても（サーバー再起動に相当）、既存レコードは作り直されず、
    // 消費済みの once キーも引き続き拒否されることを確認する。
    @Test
    void reinitializationPreservesHookKeysAndDoesNotRebuildHistory() throws Exception {
        JdbcDataSource source = migrated();
        String session = UUID.randomUUID().toString();
        HookAdmissionHistory history = new HookAdmissionHistory(source, TENANT, WORKSPACE, session);
        history.admitUntil(40);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        int before = revisions(jdbc, session);
        ManagedSchema.initialize(source);
        assertThat(revisions(jdbc, session)).isEqualTo(before);
        ObjectNode reused = history.execution(100);
        reused.put("onceKey", "once-1");
        assertRefused(history, "reused-after-init", reused, "onceKey");
    }

    // 【補足】旧形式のテーブル（qwen_managed_session_extension_record）にデータが残っている DB では、スキーマ初期化が
    // IllegalStateException で中止され、旧データ（witness=42）も壊さず、新しいテーブルを 1 つも作らない
    // （public スキーマのテーブル数が 1 のまま）ことを確認する。中途半端な移行で旧データを失わないため。
    @Test
    void refusesLegacyHookCatalogBeforeAttemptingAnyBackfill() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:hook-legacy-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        JdbcTemplate jdbc = new JdbcTemplate(source);
        jdbc.execute("CREATE TABLE qwen_managed_session_extension_record (witness INT)");
        jdbc.update("INSERT INTO qwen_managed_session_extension_record VALUES (42)");
        assertThatThrownBy(() -> ManagedSchema.initialize(source))
                .isInstanceOf(IllegalStateException.class);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT witness FROM qwen_managed_session_extension_record",
                                Integer.class))
                .isEqualTo(42);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM information_schema.tables WHERE"
                                    + " table_schema='public'",
                                Integer.class))
                .isEqualTo(1);
    }

    // 【補足】hook_execution のコミットが ERROR_REJECTED コードで拒否され、メッセージに message を含むことを確認する補助メソッド。
    private static void assertRefused(
            HookAdmissionHistory history, String commandId, ObjectNode execution, String message) {
        assertThatThrownBy(() -> history.commit(commandId, "hook_execution", execution, List.of()))
                .as(commandId)
                .isInstanceOfSatisfying(
                        ManagedAgentException.class,
                        error ->
                                assertThat(error.getCode())
                                        .isEqualTo(JdbcManagedExtensionRecordStore.ERROR_REJECTED))
                .hasMessageContaining(message);
    }

    // 【補足】新しい H2 インメモリ DB を作り、最新スキーマを適用して返す。
    private static JdbcDataSource migrated() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:hook-index-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        return source;
    }

    // 【補足】Session のドメインレコードのリビジョン合計。拒否された受付で何も書かれていないことの確認に使う。
    private static int revisions(JdbcTemplate jdbc, String sessionId) {
        Integer total =
                jdbc.queryForObject(
                        "SELECT COALESCE(SUM(revision),0) FROM ma_session_record"
                                + " WHERE record_kind='DOMAIN' AND session_id=?",
                        Integer.class,
                        sessionId);
        return total == null ? 0 : total;
    }
}
