package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: JdbcWakeRecoveryStore（ウェイク復旧ストア）の単体テスト。
// ウェイク復旧とは、writer（セッションを実行する Harness プロセス）が落ちた後も、ジャーナルに
// コミット済みで未処理の入力（monitor/channel/loop などからの自動入力）が残っているセッションを
// 定期走査で見つけ、Harness に読み込み直させる仕組み（docs/design/2026-10-18-hosted-wake-recovery.md）。
// 用語:
// - ジャーナル（ma_session_journal_tx）: セッションのイベントを追記していく台帳。1 行 = 1 リビジョン。
// - ヘッド（ma_session_head）: セッションの現在位置（journal_revision / committed_sequence）と writer 情報。
// - 証明（proof）: ジャーナルを先頭から再生し「input.accepted に対応する turn.settled が無い入力がある」
//   ことを確かめる処理。hasPendingInput() の戻り値 Optional<Boolean> は
//   true=未処理入力あり / false=すべて処理済み / 空=今回は判定できない（読みかけ・延期中）を表す。
// - ヒント（is_wake_pending など）: 走査を速くするためにヘッド行に付ける印。
// テスト用 DataSource は H2 の MySQL 互換モード。サブクラス WakeRecoveryMySqlIT が dataSource() を上書きして
// 同じテストを実 MySQL で再実行する（そのため protected になっている）。
public class WakeRecoveryStoreTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    protected ManagedSchemaJdbcTemplate jdbc;
    protected JdbcWakeRecoveryStore store;
    // 【補足】revision / sequence は appendBatch() が採番するジャーナルのリビジョン番号とイベント通番。
    private long revision;
    private long sequence;

    // 【補足】テストごとに UUID 付きの新しい H2 インメモリ DB を作る。MODE=MySQL で MySQL 方言を受け付け、
    // DB_CLOSE_DELAY=-1 で接続が全部閉じても DB を破棄しない（テスト中に何度も接続し直すため）。
    // MySQL 版の結合テストはこのメソッドを上書きする。
    protected DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:wake-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    // 【補足】各テストの前に、スキーマを作成（ManagedSchema.initialize）し、
    // ACTIVE な公開セッション 1 件とそのヘッド行を挿入する。ヘッドは writer_lease_until = 1（とっくに期限切れ）
    // なので「writer がいないセッション」＝復旧候補になり得る状態から各テストが始まる。
    @BeforeEach
    void setup() {
        var source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new JdbcWakeRecoveryStore(jdbc);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create,"
                + " gmt_modified) VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1)");
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id,"
                        + " session_id, harness_session_id, head_kind, state, journal_revision,"
                        + " committed_sequence, compacted_through_revision, writer_generation, activation_epoch,"
                        + " writer_lease_until, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 'workspace', 'session', 'session', 'MANAGED_SESSION',"
                        + " 'ACTIVE', 0, 0, 0, 1, 0, 1, 1, 1)");
    }

    // 【補足】MQ（メッセージキュー）通知に頼らずジャーナルだけから未処理入力を見つけられること、
    // および同じターン ID の turn.settled だけがその入力を「処理済み」にできることを検証する。
    // 1. 8 種類の自動入力ソースの input.accepted を追記（ユーザー入力 "user" は対象外）。
    // 2. 別ターンの settled や model.attempt（試行）では処理済みにならない → true のまま。
    // 3. 全ソースのターンを settled にすると false になり、recordPending(false) で候補から外れる。
    // 4. ヒントを更新しない旧 writer がジャーナルだけ進めても、ヘッド位置の変化で再び検出される。
    @Test
    void discoversEverySourceWithoutMqAndOnlyMatchingSettlementConsumesIt() {
        for (String source : List.of("monitor", "channel", "child_agent", "workflow", "automation", "session_message", "loop", "pr_event")) {
            append("input.accepted", "turn-" + source, source);
        }
        // Cross the journal page boundary; neither an attempt nor a different Turn settles this input.
        // ジャーナルのページ境界をまたぐ。実行の試行だけでも別のターンでも、この入力は確定しない。
        append("input.accepted", "foreground", "user");
        append("turn.settled", "foreground", null);
        append("model.attempt", "turn-monitor", null);
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id,"
                + " wake_covered_sequence, gmt_modified) VALUES ('tenant', 'session', 'SESSION', '', 999, 1)");
        assertThat(store.hasPendingInput(candidate())).contains(true);
        for (String source : List.of("monitor", "channel", "child_agent", "workflow", "automation", "loop", "pr_event")) {
            append("turn.settled", "turn-" + source, null);
            assertThat(store.hasPendingInput(candidate())).contains(true);
        }
        append("turn.settled", "turn-session_message", null);
        var settled = candidate();
        assertThat(store.hasPendingInput(settled)).contains(false);
        assertThat(store.recordPending(settled, false)).isTrue();
        assertThat(store.findPending("workspace", 8)).isEmpty();

        // A legacy writer advances the journal without maintaining the hint: the stamp exposes it.
        // 旧書き込み側がヒントを維持せずジャーナルを進めた場合、その印から不整合が分かる。
        append("input.accepted", "later", "monitor");
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    // 【補足】claim（処理権の取得）は DB に記録されるので、ワーカーを作り直しても（再起動相当）
    // 同じ候補を二重に claim できないこと、また claim しただけでは入力を処理済み扱いにしないことを検証する。
    // wake_retry_at を 0 に戻す（再試行時刻が来た）と再び候補になり claim できる。
    @Test
    void claimSurvivesWorkerRestartAndNeverConsumesPendingInput() {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        assertThat(store.claim(pending)).isTrue();
        var restarted = new JdbcWakeRecoveryStore(jdbc);
        assertThat(restarted.claim(pending)).isFalse();
        assertThat(restarted.findPending("workspace", 8)).isEmpty();
        assertThat(restarted.hasPendingInput(pending)).contains(true);
        assertThat(restarted.recordPending(pending, true)).isTrue();
        jdbc.update("UPDATE ma_session_head SET wake_retry_at = 0");
        assertThat(restarted.findPending("workspace", 8)).containsExactly(pending);
        assertThat(restarted.claim(candidate())).isTrue();
    }

    // 【補足】2 つのスレッドが同時に同じ候補を claim したとき、ちょうど 1 つだけが成功することを検証する。
    // CountDownLatch で両スレッドの準備完了を待ってから一斉にスタートさせ、競合状態を意図的に作っている。
    // 複数ノードで走査が動いても同じセッションを二重に復旧しないための保証。
    @Test
    void concurrentScannersClaimOneRecoveryAttempt() throws Exception {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        var ready = new CountDownLatch(2);
        var start = new CountDownLatch(1);
        var workers = Executors.newFixedThreadPool(2);
        try {
            java.util.concurrent.Callable<Boolean> claim = () -> {
                ready.countDown();
                if (!start.await(5, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("claim did not start");
                }
                return new JdbcWakeRecoveryStore(jdbc).claim(pending);
            };
            var first = workers.submit(claim);
            var second = workers.submit(claim);
            assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
            start.countDown();
            assertThat(List.of(first.get(10, TimeUnit.SECONDS), second.get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(true, false);
        } finally {
            start.countDown();
            workers.shutdownNow();
        }
    }

    // 【補足】走査で候補を取った後に新しい入力が追記された場合、古い候補（ヘッド位置が古い）では
    // claim も recordPending もできないことを検証する。古いスナップショットで「未処理なし」と記録して
    // 新しい入力を見落とす、という競合を防ぐため。
    @Test
    void concurrentAdmissionCannotBeClearedByAnOlderScan() {
        var empty = candidate();
        append("input.accepted", "new", "monitor");
        assertThat(store.claim(empty)).isFalse();
        assertThat(store.recordPending(empty, false)).isFalse();
        var fresh = candidate();
        assertThat(store.hasPendingInput(fresh)).contains(true);
        assertThat(store.claim(fresh)).isTrue();
    }

    // 【補足】claim 後にセッションが CLOSING/CLOSED になった場合でも、新しい writer が acquireWriter で
    // ヘッドを乗っ取れない（writer_generation が 1 のまま）ことを検証する。閉じかけのセッションを
    // 復旧処理と新 writer が同時に触らないようにするフェンス（排他の柵）。
    @Test
    void publicCloseAfterClaimFencesUnboundWriterTakeover() {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        assertThat(store.claim(pending)).isTrue();
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        for (String status : List.of("CLOSING", "CLOSED")) {
            jdbc.update("UPDATE ma_session SET status = ?", status);
            assertThat(store.hasPendingInput(pending)).contains(true);
            assertThat(store.recordPending(pending, true)).isTrue();
            assertThatThrownBy(() -> transactions.execute(ignored -> sessions.acquireWriter(
                    "tenant", "session", "wake-recovery-writer-token-0123456789",
                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "replacement", 30_000L))))
                    .hasMessageContaining("closing or closed");
            assertThat(jdbc.queryForObject("SELECT writer_generation FROM ma_session_head", Long.class)).isEqualTo(1L);
        }
    }

    // 【補足】候補にしてはいけない状態を網羅的に検証する:
    // 別ワークスペース / セッションが CLOSING・CLOSED・退役済み（retired_at）/ ヘッドが DELETING・DELETED /
    // writer のリースが有効（生きている writer がいる）/ CONTROL 種別のセッション。
    // SEALED（封印＝正常停止）されたヘッドは候補になれるが、その後状態が変わると claim は失敗する。
    @Test
    void liveWritersAndLifecycleAndWrongScopesNeverBecomeCandidates() {
        assertThat(store.findPending("another-workspace", 8)).isEmpty();
        for (String status : List.of("CLOSING", "CLOSED")) {
            jdbc.update("UPDATE ma_session SET status = ?", status);
            assertThat(store.findPending("workspace", 8)).isEmpty();
        }
        jdbc.update("UPDATE ma_session SET status = 'ACTIVE', retired_at = 1");
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session SET retired_at = NULL");
        for (String state : List.of("DELETING", "DELETED")) {
            jdbc.update("UPDATE ma_session_head SET state = ?", state);
            assertThat(store.findPending("workspace", 8)).isEmpty();
        }
        jdbc.update("UPDATE ma_session_head SET state = 'ACTIVE', writer_lease_until = ?", Long.MAX_VALUE);
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED'");
        var sealed = candidate();
        assertThat(store.claim(sealed)).isTrue();
        jdbc.update("UPDATE ma_session_head SET wake_retry_at = 0");
        jdbc.update("UPDATE ma_session SET retired_at = 1");
        assertThat(store.claim(sealed)).isFalse();
        jdbc.update("UPDATE ma_session SET retired_at = NULL, session_kind = 'CONTROL'");
        assertThat(store.claim(sealed)).isFalse();
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session SET session_kind = 'PUBLIC'");
        jdbc.update("UPDATE ma_session_head SET wake_retry_at = 0, state = 'ACTIVE'");
        assertThat(store.claim(sealed)).isFalse();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1");
        jdbc.update("UPDATE ma_session SET status = 'CLOSING'");
        assertThat(store.claim(sealed)).isFalse();
    }

    // 【補足】候補取得後にヘッドのワークスペースやテナントが変わったら、古い候補で記録・claim できないこと、
    // テナント ID の大文字小文字違い（'Tenant'）も別テナントとして扱われることを検証する（バイナリ比較）。
    @Test
    void tenantAndWorkspaceChangesCannotHideOrConsumeAnotherScope() {
        var before = candidate();
        jdbc.update("UPDATE ma_session_head SET workspace_id = 'other'");
        assertThat(store.recordPending(before, false)).isFalse();
        assertThat(store.claim(before)).isFalse();
        assertThat(store.findPending("workspace", 8)).isEmpty();
        jdbc.update("UPDATE ma_session_head SET workspace_id = 'workspace', tenant_id = 'Tenant'");
        assertThat(store.findPending("workspace", 8)).isEmpty();
    }

    // 【補足】ジャーナルが改ざん（ダイジェスト不一致）・欠落・圧縮（compaction で古い部分が消えた）されていて
    // 証明できないときは、例外 "cannot prove" を投げ、決して「処理済み（false）」とみなさないことを検証する。
    // 安全側に倒さないと、未処理入力を黙って捨ててしまうため。
    @Test
    void missingOrCorruptOrCompactedProofIsNeverTreatedAsConsumption() {
        append("input.accepted", "turn", "monitor");
        var pending = candidate();
        jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ?", "b".repeat(64));
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        jdbc.update("DELETE FROM ma_session_journal_tx");
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        jdbc.update("UPDATE ma_session_head SET compacted_through_revision = 1");
        var compacted = new JdbcWakeRecoveryStore.Candidate("tenant", "workspace", "session",
                pending.journalRevision(), pending.committedSequence(), 1, null, null, false);
        assertThatThrownBy(() -> store.hasPendingInput(compacted)).hasMessageContaining("cannot prove");
        assertThat(store.findPending("workspace", 8)).isEmpty();
        assertThat(store.claim(pending)).isFalse();
        assertThat(store.recordPending(pending, false)).isFalse();
    }

    // 【補足】ヘッドの位置より先にある（まだコミットされていない）settled は入力を処理済みにしないこと、
    // 別ワークスペースのジャーナル行が混ざっていると証明できず例外になることを検証する。
    @Test
    void aFutureSettlementOutsideTheHeadCannotConsumeTheInput() {
        append("input.accepted", "turn", "monitor");
        append("turn.settled", "turn", null);
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 1");
        assertThat(store.hasPendingInput(candidate())).contains(true);
        jdbc.update("UPDATE ma_session_journal_tx SET workspace_id = 'other' WHERE journal_revision = 1");
        assertThatThrownBy(() -> new JdbcWakeRecoveryStore(jdbc).hasPendingInput(candidate())).hasMessageContaining("cannot prove");
    }

    // 【補足】isWakeInput() が自動入力ソース 8 種の input.accepted だけを「起床対象」と判定し、
    // ユーザー入力や turn.settled は対象外であることを検証する（ヒントを付けるかどうかの判定）。
    @Test
    void hintOnlyMarksSupportedInputAdmissions() {
        for (String source : List.of("monitor", "channel", "child_agent", "workflow", "automation", "session_message", "loop", "pr_event")) {
            assertThat(JdbcWakeRecoveryStore.isWakeInput(event("input.accepted", "turn", source))).isTrue();
        }
        assertThat(JdbcWakeRecoveryStore.isWakeInput(event("input.accepted", "turn", "user"))).isFalse();
        assertThat(JdbcWakeRecoveryStore.isWakeInput(event("turn.settled", "turn", null))).isFalse();
    }

    // 【補足】ヒント（is_wake_pending）付きのセッションは、キー順で後ろにあっても、ヒント無しの
    // セッション群（遅延バックフィル対象）より先に返されることを検証する。limit=1 でもヒント付きが選ばれる。
    @Test
    void hintedWorkPrecedesLazyBackfillEvenWhenItsKeySortsLast() {
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        for (int index = 0; index < 12; index++) {
            String id = "idle-" + index;
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                    + " VALUES ('tenant', ?, 'qwen-code', 1, 1)", id);
            jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id,"
                            + " harness_session_id, workspace_id, head_kind, state, journal_revision,"
                            + " committed_sequence, compacted_through_revision, writer_generation,"
                            + " activation_epoch, gmt_create, gmt_modified)"
                            + " SELECT tenant_id, ?, ?, workspace_id, head_kind, state,"
                            + " journal_revision, committed_sequence, compacted_through_revision, 1, 0, 1, 1"
                            + " FROM ma_session_head WHERE session_id = ?",
                    id, id, "session");
        }
        assertThat(store.findPending("workspace", 1)).extracting(JdbcWakeRecoveryStore.Candidate::sessionId)
                .containsExactly("session");
        assertThat(store.findPending("workspace", 8)).hasSize(8);
    }

    // 【補足】HARNESS 種別のヘッド行（Harness の排出管理用）は候補に含まれず、
    // 本来の MANAGED_SESSION 候補の枠を奪わないことを検証する。
    @Test
    void harnessDrainRowsCannotDisplaceManagedSessionCandidates() {
        var expected = candidate();
        jdbc.update("INSERT INTO ma_session_head (tenant_id, session_id,"
                        + " harness_session_id, workspace_id, head_kind, phase, gmt_create, gmt_modified)"
                        + " VALUES ('tenant', 'harness', 'harness', 'workspace', 'HARNESS', 'OPEN', 1, 1)");
        assertThat(store.findPending("workspace", 1)).containsExactly(expected);
    }

    // 【補足】ヘッドの committed_sequence がジャーナルで確認できる範囲より大きい（整合しない）場合、
    // 証明を拒否して例外にすることを検証する。
    @Test
    void aHeadWhoseSequenceOutrunsTheProvenPrefixIsRefused() {
        append("input.accepted", "turn", "monitor");
        append("turn.settled", "turn", null);
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 2");
        assertThatThrownBy(() -> store.hasPendingInput(candidate())).hasMessageContaining("cannot prove");
    }

    // 【補足】1 つのジャーナル行に複数イベントがまとめて書かれた（バッチ）場合も、
    // 入力と対応する settled を正しく突き合わせられることを検証する。
    @Test
    void batchedEventsPreservePendingInputsAndTheirMatchingSettlement() {
        appendBatch(event("input.accepted", "turn", "monitor"), event("model.attempt", "turn", null));
        assertThat(store.hasPendingInput(candidate())).contains(true);
        appendBatch(event("input.accepted", "other", "channel"), event("turn.settled", "turn", null),
                event("turn.settled", "other", null));
        assertThat(store.hasPendingInput(candidate())).contains(false);
    }

    // 【補足】長いジャーナルの証明は 1 回の呼び出しで 32 リビジョンまでしか読まず、途中で一旦返して（空を返す）
    // 次回はその続きから読むことを検証する。1 回の走査が DB を長時間占有しないための分割処理。
    // CountingJdbcTemplate で読んだリビジョン番号を記録し、0〜64 を重複なく順に読んだこと、
    // 完了後の再呼び出しではキャッシュにより追加の読み込みが発生しないことを確認している。
    @Test
    void longPendingProofYieldsAndResumesWithoutLosingAnEarlierInput() {
        append("input.accepted", "turn", "monitor");
        for (int index = 0; index < 64; index++) {
            append("model.attempt", "turn", null);
        }
        var pending = candidate();
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        for (int pass = 0; pass < 2; pass++) {
            assertThat(store.hasPendingInput(pending)).isEmpty();
            assertThat(reads.revisions).hasSize(32 * (pass + 1));
            assertThat(jdbc.queryForObject("SELECT wake_head_revision FROM ma_session_head", Long.class)).isNull();
            assertThat(store.findPending("workspace", 8)).containsExactly(pending);
        }
        assertThat(store.hasPendingInput(pending)).contains(true);
        assertThat(reads.revisions).hasSize(65);
        for (int index = 0; index < reads.revisions.size(); index++) {
            assertThat(reads.revisions.get(index)).isEqualTo((long) index);
        }
        assertThat(store.hasPendingInput(pending)).contains(true);
        assertThat(reads.revisions).hasSize(65);
    }

    // 【補足】証明を途中で中断・再開しても、「受理された入力の集合」と「確定したターンの集合」の両方を
    // 保持し続けること、settled が input より先に現れても最後まで読めば正しく false になることを検証する。
    @Test
    void resumedProofKeepsBothTurnSetsUntilTheCompleteSequenceIsVerified() {
        append("input.accepted", "pending", "monitor");
        append("turn.settled", "settled", null);
        for (int index = 0; index < 30; index++) {
            append("model.attempt", "pending", null);
        }
        append("input.accepted", "settled", "channel");
        for (int index = 0; index < 31; index++) {
            append("model.attempt", "pending", null);
        }
        append("turn.settled", "pending", null);
        var settled = candidate();
        assertThat(store.hasPendingInput(settled)).isEmpty();
        assertThat(store.hasPendingInput(settled)).isEmpty();
        assertThat(store.hasPendingInput(settled)).contains(false);
        assertThat(store.recordPending(settled, false)).isTrue();
        assertThat(store.findPending("workspace", 8)).isEmpty();
    }

    // 【補足】ストアの作り直し（再起動）やヘッドの前進があった場合、途中まで進んだ証明を捨てて
    // リビジョン 0 から読み直すこと、古い候補では処理済みを記録できないことを検証する。
    @Test
    void restartAndNewHeadDiscardPartialProofWithoutCertifyingConsumption() {
        append("input.accepted", "pending", "monitor");
        for (int index = 0; index < 32; index++) {
            append("model.attempt", "pending", null);
        }
        var before = candidate();
        assertThat(store.hasPendingInput(before)).isEmpty();
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        assertThat(store.hasPendingInput(before)).isEmpty();
        assertThat(reads.revisions.getFirst()).isZero();
        append("turn.settled", "pending", null);
        var after = candidate();
        assertThat(store.recordPending(before, false)).isFalse();
        assertThat(store.hasPendingInput(after)).isEmpty();
        assertThat(reads.revisions.get(32)).isZero();
        assertThat(store.hasPendingInput(after)).contains(false);
    }

    // 【補足】証明を中断した後に、続きの部分や読み済みの部分が改ざんされたら例外になり、
    // 中断状態（continuation）も破棄されて次は 0 から読み直すことを検証する。
    @Test
    void corruptionAfterAYieldDiscardsItsContinuation() {
        append("input.accepted", "pending", "monitor");
        for (int index = 0; index < 32; index++) {
            append("model.attempt", "pending", null);
        }
        var pending = candidate();
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        assertThat(store.hasPendingInput(pending)).isEmpty();
        jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ? WHERE journal_revision = 33", "c".repeat(64));
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ? WHERE journal_revision = 1", "c".repeat(64));
        assertThatThrownBy(() -> store.hasPendingInput(pending)).hasMessageContaining("cannot prove");
        assertThat(reads.revisions.getLast()).isZero();
    }

    // 【補足】証明の途中状態キャッシュの容量（128 件）を超える大量の候補（129 件）があっても、
    // 走査を繰り返せば全件の証明が進むこと、また閉じられて不適格になったセッションのキャッシュ枠が
    // 解放され、待っていた候補が処理されることを検証する。
    // 大量の INSERT を高速にするため、全体を 1 つのトランザクション（1 接続）で実行している。
    @Test
    void backlogBeyondCacheCapacityKeepsProgressAndReclaimsIneligibleHolders() {
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(jdbc.getDataSource()));
        // This large fixture needs one connection, not thousands of short-lived connections.
        // この大きなフィクスチャには、短命な接続を何千回も作るのではなく、1本の接続を使う。
        transactions.executeWithoutResult(ignored -> {
            append("input.accepted", "pending", "monitor");
            for (int index = 0; index < 32; index++) {
                append("model.attempt", "pending", null);
            }
            for (int index = 0; index < 128; index++) {
                copySession("backlog-" + index);
            }
            var candidates = store.findPending("workspace", 200);
            assertThat(candidates).hasSize(129);
            var completed = new HashSet<JdbcWakeRecoveryStore.Candidate>();
            for (int pass = 0; pass < 4 && completed.size() < candidates.size(); pass++) {
                for (var row : candidates) {
                    if (!completed.contains(row) && store.hasPendingInput(row).equals(java.util.Optional.of(true))) {
                        completed.add(row);
                    }
                }
            }
            assertThat(completed).containsExactlyInAnyOrderElementsOf(candidates);

            store = new JdbcWakeRecoveryStore(jdbc);
            for (var row : candidates.subList(0, 128)) {
                assertThat(store.hasPendingInput(row)).isEmpty();
            }
            var waiting = candidates.getLast();
            jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE session_id <> ?", waiting.sessionId());
            assertThat(store.hasPendingInput(waiting)).isEmpty();
            assertThat(store.hasPendingInput(waiting)).contains(true);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE is_wake_scan_pending = TRUE",
                    Long.class)).isEqualTo(129L);
        });
    }

    // 【補足】テスト用ヘルパー。基準セッション "session" のセッション行・ヘッド行・ジャーナル行を
    // 別名でコピーする。ジャーナル本文中の sessionId も書き換え、ダイジェスト（SHA-256）を再計算する。
    private void copySession(String session) {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                + " VALUES ('tenant', ?, 'qwen-code', 'ACTIVE', 1, 1)", session);
        jdbc.update("INSERT INTO ma_session_head (tenant_id, workspace_id,"
                        + " session_id, harness_session_id, head_kind, state, journal_revision, committed_sequence,"
                        + " compacted_through_revision, writer_generation, activation_epoch,"
                        + " writer_lease_until, gmt_create, gmt_modified) SELECT tenant_id, workspace_id,"
                        + " ?, ?, head_kind, state, journal_revision, committed_sequence, compacted_through_revision,"
                        + " writer_generation, activation_epoch, writer_lease_until, gmt_create, gmt_modified"
                        + " FROM ma_session_head WHERE session_id = ?",
                session, session, "session");
        for (var row : jdbc.queryForList("SELECT * FROM ma_session_journal_tx WHERE session_id = ?", "session")) {
            byte[] bytes = new String((byte[]) row.get("record_bytes"), StandardCharsets.UTF_8)
                    .replace("\"sessionId\":\"session\"", "\"sessionId\":\"" + session + "\"")
                    .getBytes(StandardCharsets.UTF_8);
            jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                            + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                            + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                            + " record_encoding, record_bytes, byte_length, record_digest, gmt_create)"
                            + " VALUES ('tenant', 'workspace', ?, ?, ?, ?, 'fixture', ?, ?, ?, ?, ?, 1, 'writer', ?,"
                            + " 0, 'identity', ?, ?, ?, 1)",
                    session, row.get("journal_revision"), row.get("command_ref"), row.get("transaction_id"),
                    row.get("command_id"), row.get("content_digest"), row.get("first_sequence"),
                    row.get("last_sequence"), row.get("event_count"), "b".repeat(64), bytes, bytes.length,
                    DigestUtils.sha256Hex(bytes));
        }
    }

    // 【補足】ジャーナル（ma_session_journal_tx）を読むクエリが呼ばれるたびに、読もうとしたリビジョン番号
    // （3 番目の引数）を記録するテスト用 JdbcTemplate。証明が何リビジョンずつ・どこから読んだかを検証するのに使う。
    private static final class CountingJdbcTemplate extends ManagedSchemaJdbcTemplate {
        private final List<Long> revisions = new ArrayList<>();

        private CountingJdbcTemplate(DataSource source) {
            super(source);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
            if (sql.contains("FROM ma_session_journal_tx")) {
                revisions.add((Long) arguments[2]);
            }
            return super.query(sql, mapper, arguments);
        }
    }

    // 【補足】現在の候補一覧の先頭を取得するヘルパー（ヘッド位置はその時点の最新値になる）。
    private JdbcWakeRecoveryStore.Candidate candidate() {
        return store.findPending("workspace", 8).getFirst();
    }

    // 【補足】ジャーナルに入れるイベント JSON を組み立てるヘルパー。
    // kind（input.accepted / turn.settled / model.attempt）、turnId、source（入力元）を持つ。
    private ObjectNode event(String kind, String turn, String source) {
        ObjectNode event = JSON.createObjectNode().put("v", 1).put("sequence", sequence + 1).put("kind", kind);
        event.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace")
                .put("sessionId", "session");
        var payload = event.putObject("payload").put("turnId", turn).put("inputId", turn);
        if (source != null) {
            payload.put("source", source);
        }
        return event;
    }

    // 【補足】loop（定期実行）の起床入力に notBefore（この時刻より前は実行しない）が付いている場合、
    // 期限前は「空（判定保留）」を返して延期し、期限後に true を返すことを検証する。
    // setNowMillis() で現在時刻を差し替えて時間経過を再現している。
    @Test
    void futureOnlyLoopWakeupIsDeferredNotParked() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        // The only unsettled wake input is a not-yet-due wakeup: the proof
        // certifies nothing (empty keeps the durable hint) rather than clearing
        // it, so recovery must not attach yet but must not drop the wakeup.
        // 未確定の起床入力は期限前の起床1件だけである。証明はヒントを消さず結果なしとする（空なら永続
        // ヒントを維持する）。そのため復旧はまだ接続してはならないが、起床を捨ててもならない。
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        // Once the fire time passes, the same journal attaches the Harness.
        // 実行予定時刻を過ぎると、同じジャーナルをもとに Harness に接続する。
        store.setNowMillis(() -> 3_000_000L);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    // 【補足】notBefore が既に過ぎた loop 起床は即座に true（復旧対象）になることを検証する。
    @Test
    void dueLoopWakeupStillAttaches() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode due = event("input.accepted", "loop-due", "loop");
        ((ObjectNode) due.get("payload")).put("notBefore", 500_000L);
        appendBatch(due);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    // 【補足】notBefore を持たない loop 入力は通常の入力と同じく即 true になることを検証する。
    @Test
    void immediateLoopWakeupWithoutNotBeforeStillAttaches() {
        store.setNowMillis(() -> 1_000_000L);
        append("input.accepted", "loop-now", "loop");
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    // 【補足】延期中の loop 起床があっても、他の期限到達済み入力（monitor）があれば true になり、
    // loop の延期ルールが他の入力の復旧を妨げないことを検証する。
    @Test
    void nonLoopPendingInputIsUnaffectedByTheLoopExemption() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        ObjectNode monitor = event("input.accepted", "monitor-turn", "monitor");
        appendBatch(future, monitor);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    // 【補足】センチネル起床（autonomous/loop.md 由来の特殊な loop 入力）も、Harness 側（TypeScript）と
    // 同じく notBefore まで延期されることを検証する（Java と TS の挙動の一致＝parity）。
    @Test
    void sentinelLoopWakeupReplaysWithNotBeforeParity() {
        // A fire-time sentinel wakeup (the autonomous/loop.md sentinel prompt the
        // Harness expands) is a loop input carrying notBefore; the Java replay
        // proof must treat it exactly like the Harness's deferral, not attach early.
        // 実行予定時刻を持つセンチネル起床（Harness が展開する autonomous/loop.md
        // のセンチネルプロンプト）は notBefore を持つループ入力である。Java の再生による証明でも
        // Harness と同様に延期し、早く接続しない。
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode sentinel = event("input.accepted", "loop:wakeup-sentinel", "loop");
        ((ObjectNode) sentinel.get("payload")).put("notBefore", 5_000_000L);
        appendBatch(sentinel);
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        store.setNowMillis(() -> 6_000_000L);
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    // 【補足】延期中の起床だけを持つジャーナルでは、ヒント（is_wake_pending）が消えずに残り、
    // 期限到達後に再び候補として見つかることを検証する。ヒントを誤って消すと起床が永久に失われるため。
    @Test
    void aDeferredOnlyJournalKeepsTheRecoveryHintUntilTheWakeupIsDue() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        // Production arms the hint in the same commit as the wake input
        // (JournalCommit writes is_wake_pending beside the revision). With the
        // hint set, only the hinted pass can return the row — the unhinted
        // fallback filters is_wake_pending = FALSE — so the assertions below
        // exercise the path a real armed Session is discovered through.
        // 本番では起床入力と同じコミットでヒントを有効にする。JournalCommit がリビジョンとともに
        // is_wake_pending を書く。印のない行の代替検索には is_wake_pending = FALSE の条件があるので、
        // ヒントを設定した行を返せるのはヒント用の走査だけである。以下では本番で起床を予約したセッション
        // を実際に見つける経路を検証する。
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        var deferred = candidate();
        var answer = store.hasPendingInput(deferred);
        assertThat(answer).isEmpty();
        // WakeRecovery.scan records only a present answer; an empty proof keeps
        // the durable hint. Clearing it here (the old false answer) would make
        // findPending drop the Session and the armed wakeup would never fire.
        // WakeRecovery.scan は結果があるときだけ記録し、証明が空なら永続ヒントを維持する。ここで以前の
        // false 応答のようにヒントを消すと、findPending がセッションを対象から外し、予約した起床が二度と
        // 動かない。
        answer.ifPresent(pending -> store.recordPending(deferred, pending));
        assertThat(store.findPending("workspace", 8)).isNotEmpty();
        // Once due, the same journal is discovered and recorded pending.
        // 予定時刻に達すると同じジャーナルが検出され、保留中として記録される。
        store.setNowMillis(() -> 3_000_000L);
        var due = candidate();
        assertThat(store.hasPendingInput(due)).contains(true);
        assertThat(store.recordPending(due, true)).isTrue();
        assertThat(store.findPending("workspace", 8)).isNotEmpty();
    }

    // 【補足】200 リビジョン超の長いジャーナルで、延期中の起床がある場合のページ分割証明を検証する:
    // 1. 32 リビジョンずつ読み進め、延期中でも進捗（読んだ位置）は保持する。
    // 2. 先頭まで読み切ったら結果（延期のみ）をキャッシュし、以後は読み直さない。
    // 3. 期限が来るとキャッシュが失効し、新しい証明で true になる。
    @Test
    void aPagedProofDoesNotForgetADeferredLoopWakeup() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        // Push the journal well past the 32-revision per-call proof bound so
        // the deferred input and the head land in different proof pages.
        // ジャーナルを1回の呼び出しで証明できる32リビジョンの上限より十分先まで進め、延期した入力と先頭
        // 行を別々の証明ページに置く。
        for (int i = 0; i < 200; i++) {
            append("turn.settled", "settled-" + i, null);
        }
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        store.setNowMillis(() -> 1_000_000L);
        // The first scan pages past the deferred input and certifies nothing.
        // 初回の走査は延期した入力を越えてページを読み進めるが、まだ何も証明しない。
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        assertThat(reads.revisions).hasSize(32);
        // The next scan resumes at the page boundary instead of restarting:
        // a deferred proof refuses the answer, not the progress. Throwing the
        // partial proof away would restart every scan at revision 0 and stop
        // in the same window forever.
        // 次の走査は最初からでなくページ境界から再開する。延期中の証明では結論を出せないが、そこまでの
        // 進捗は維持する。途中結果を捨てると毎回リビジョン0から始めて同じ範囲で止まり続ける。
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        assertThat(reads.revisions).hasSize(64);
        assertThat(reads.revisions.get(32)).isEqualTo(32L);
        // Drain to the head; the deferred-only journal keeps the hint (empty).
        // 先頭まで読み切る。延期中の入力だけのジャーナルは結果なしとなり、ヒントを維持する。
        var answer = store.hasPendingInput(candidate());
        for (int i = 0; i < 5 && answer.isEmpty(); i++) {
            answer = store.hasPendingInput(candidate());
        }
        assertThat(answer).isEmpty();
        int readsAtHead = reads.revisions.size();
        assertThat(readsAtHead).isEqualTo(201);
        // The head-reached deferred proof is cached: the next scan re-reads
        // nothing and still keeps the hint.
        // 先頭に到達した延期中の証明はキャッシュする。次の走査は何も読み直さず、引き続きヒントを維持
        // する。
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        assertThat(reads.revisions).hasSize(readsAtHead);
        // Once due, the cached deferred proof expires and a fresh proof span
        // counts the input; it attaches at that span's head. A proof that kept
        // skipping the input as deferred would never answer true.
        // 予定時刻に達するとキャッシュした延期中の証明が失効し、新しい証明範囲が入力を数える。
        // その範囲の先頭で接続する。いつまでも延期として飛ばすと true を返せない。
        store.setNowMillis(() -> 3_000_000L);
        var due = store.hasPendingInput(candidate());
        for (int i = 0; i < 9 && due.isEmpty(); i++) {
            due = store.hasPendingInput(candidate());
        }
        assertThat(due).contains(true);
    }

    // 【補足】延期中の起床の後ろ（32 リビジョンの窓の外）に通常の入力がある場合でも、
    // 証明を再開して読み進めることでその入力に到達し true になることを検証する。
    @Test
    void aWakeInputPastTheProofWindowIsReachedByResumedDeferredProofs() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        for (int i = 0; i < 40; i++) {
            append("turn.settled", "settled-" + i, null);
        }
        // A crashed turn's monitor input lands at the head, past the 32-page
        // window the first call can read.
        // 停止したターンの監視入力は先頭に入り、初回の呼び出しが読める32ページの範囲より先にある。
        append("input.accepted", "monitor-turn", "monitor");
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        // The resumed proof reaches the monitor input and attaches. A proof
        // that restarted at zero every scan would never read past revision 32
        // and would strand the crashed turn for the whole deferral window.
        // 再開した証明が監視入力に達し、接続する。毎回ゼロから始めるとリビジョン32を越えて読めず、
        // 延期期間中ずっと停止したターンを取り残してしまう。
        assertThat(store.hasPendingInput(candidate())).contains(true);
    }

    // 【補足】延期中の起床が実行前にキャンセル（settled）された場合、期限を待たずに false になり、
    // ヒントを解除して候補から外れることを検証する。
    @Test
    void aSettledDeferredWakeupReleasesTheHintBeforeItsFireTime() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        appendBatch(future);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        assertThat(store.hasPendingInput(candidate())).isEmpty();
        // The wakeup is cancelled (its turn settles) while still unfired: the
        // deferred latch must clear so the hint can be retired instead of
        // staying armed until the fire time.
        // 起床が一度も発動しないうちにキャンセルされた（そのターンが確定した）。予定時刻まで予約状態を
        // 残すことなくヒントを廃止できるよう、延期の印を消す必要がある。
        append("turn.settled", "loop-future", null);
        var settled = candidate();
        assertThat(store.hasPendingInput(settled)).contains(false);
        assertThat(store.recordPending(settled, false)).isTrue();
        assertThat(store.findPending("workspace", 8)).isEmpty();
    }

    // 【補足】延期中の起床と期限到達済みの入力が混在して true と判定できた証明は記憶（memoize）され、
    // 次回の走査でジャーナルを読み直さないことを検証する（読み込み回数が増えない）。
    @Test
    void aCompleteDeferredProofIsMemoizedAcrossScans() {
        store.setNowMillis(() -> 1_000_000L);
        ObjectNode future = event("input.accepted", "loop-future", "loop");
        ((ObjectNode) future.get("payload")).put("notBefore", 2_000_000L);
        ObjectNode monitor = event("input.accepted", "monitor-turn", "monitor");
        appendBatch(future, monitor);
        jdbc.update("UPDATE ma_session_head SET is_wake_pending = TRUE");
        var reads = new CountingJdbcTemplate(jdbc.getDataSource());
        store = new JdbcWakeRecoveryStore(reads);
        store.setNowMillis(() -> 1_000_000L);
        var pending = candidate();
        // The due monitor input makes the proof complete even though a deferred
        // wakeup sits beside it: recovery attaches now.
        // 期限に達した監視入力があれば、隣に延期中の起床があっても証明は完了し、復旧は直ちに接続する。
        assertThat(store.hasPendingInput(pending)).contains(true);
        int readsAfterFirst = reads.revisions.size();
        // The complete proof is memoized, so the next scan answers true without
        // re-reading the journal. An early return before the put would skip the
        // cache and re-prove from revision zero on every scan.
        // 完了した証明を記憶し、次の走査ではジャーナルを読み直さず true を返す。キャッシュに格納する前
        // に return すると、走査のたびにリビジョン0から証明をやり直すことになる。
        assertThat(store.hasPendingInput(pending)).contains(true);
        assertThat(reads.revisions).hasSize(readsAfterFirst);
    }

    // 【補足】イベント 1 件をジャーナルに追記するヘルパー（appendBatch の 1 件版）。
    private void append(String kind, String turn, String source) {
        appendBatch(event(kind, turn, source));
    }

    // 【補足】複数イベントを 1 つのジャーナル行（1 リビジョン）として追記し、ヘッドの位置も進めるヘルパー。
    // 各イベントを managed_session_event_v1 レコードとして改行区切り JSON（NDJSON）にし、
    // バイト長と SHA-256 ダイジェストを本番と同じ形式で保存する。
    private void appendBatch(ObjectNode... events) {
        long firstSequence = sequence + 1;
        StringBuilder records = new StringBuilder();
        for (var event : events) {
            event.put("sequence", ++sequence);
            ObjectNode record = JSON.createObjectNode().put("subtype", "managed_session_event_v1");
            record.set("managedSession", event);
            records.append(record).append('\n');
        }
        byte[] bytes = records.toString().getBytes(StandardCharsets.UTF_8);
        revision++;
        jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision,"
                        + " command_ref, transaction_id, operation, command_id, content_digest, first_sequence,"
                        + " last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch,"
                        + " record_encoding, record_bytes, byte_length, record_digest, gmt_create)"
                        + " VALUES ('tenant', 'workspace', 'session', ?, ?, ?, 'fixture', ?, ?, ?, ?, ?, 1, 'writer', ?,"
                        + " 0, 'identity', ?, ?, ?, 1)",
                revision, ManagedIdentityRefs.commandRef("fixture", "command-" + revision), "tx-" + revision, "command-" + revision,
                "a".repeat(64), firstSequence, sequence, events.length, "b".repeat(64), bytes, bytes.length, DigestUtils.sha256Hex(bytes));
        jdbc.update("UPDATE ma_session_head SET journal_revision = ?, committed_sequence = ?", revision, sequence);
    }
}
