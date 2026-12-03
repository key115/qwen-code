package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Session ジャーナル（ma_session_journal_tx。Session の状態変更をトランザクション単位で
// 追記していく記録）を読む 2 つの問い合わせ API を検証するテスト。
// - recentTransactions(): 新しい順の一定範囲をページ単位で取得する（throughRevision でスナップショットを固定し、
//   nextBeforeRevision でさらに古いページへ進む）。
// - commandTransaction(): 操作名＋コマンド ID で特定のトランザクションを 1 件引く。
// 両 API とも Hosted Harness の「書き込み権を持つ Writer」がトークン（TOKEN）を提示して呼ぶ前提で、
// ワークスペース・トークン・Writer の入れ替わりを厳密に確認する。
// 既定は H2 だが、dataSource() を MySQL 用に差し替えた ManagedSessionQueryMySqlIT からも同じテストが実行される。

import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.IOException;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedSessionQueryTest {
    private static final String TENANT = "query-tenant";
    private static final String WORKSPACE = "query-workspace";
    private static final String SESSION = "query-session";
    private static final String TOKEN = "extension-writer-token-0123456789";
    protected JdbcTemplate jdbc;
    private JdbcManagedSessionStore sessions;
    private TransactionTemplate tx;
    private ExtensionRecordJournal journal;

    // 【補足】DB 接続を作るフックメソッド。protected にしてサブクラス（MySQL 版 IT）がオーバーライドできるようにしている。
    // テストごとにランダム名の H2 インメモリ DB を作るので、テスト間でデータは共有されない。
    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:query-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    // 【補足】各テスト前に、スキーマ初期化 → Session ストア作成 → ExtensionRecordJournal で Session を開く
    // （genesis＝最初のトランザクション command-genesis が記録され、TOKEN の Writer が書き込み権を持つ状態になる）。
    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        sessions = VerificationFixtures.managedSessionStore(jdbc);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        journal = new ExtensionRecordJournal(sessions, TENANT, WORKSPACE, SESSION);
        tx.executeWithoutResult(status -> journal.open());
    }

    // 【補足】共有フィクスチャ（monitorChainCases の 1 件目）の revision 番目の監視（monitor）レコードを、
    // command という ID のジャーナルトランザクションとして 1 件コミットする補助メソッド。
    private void commit(String command, int revision) throws IOException {
        var value = ManagedExtensionProjectionContractTest.fixtures().required("monitorChainCases").get(0)
                .required("revisions").get(revision);
        tx.executeWithoutResult(status -> journal.commitMonitor(command, value.required("monitorRun"),
                value.required("occurredAt").longValue()));
    }

    // 【補足】ページングの性質を確認する:
    // 1. first をコミット後、件数 1 で取得 → first だけ。throughRevision=2（genesis=1, first=2）でスナップショットを固定。
    // 2. その後 second をコミットしても、固定したスナップショット（throughRevision=2）で古い側へ進むと
    //    genesis だけが返り、hasMore=false・nextBeforeRevision=null（これ以上古いものは無い）。
    //    ＝ページ送り中に新しい書き込みが来ても、取得済みの範囲（prefix）がずれない。
    // 3. 最新から 2 件取ると first, second の時系列順（古い→新しい）で返り、合計サイズは 8MiB 以下に制限される。
    @Test
    void recentPagesAreChronologicalBoundedAndKeepTheirOriginalPrefix() throws IOException {
        commit("first", 0);
        var frozen = sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN, null, null, 1);
        assertThat(frozen.transactions()).extracting(value -> value.commandId()).containsExactly("first");
        assertThat(frozen.throughRevision()).isEqualTo(2);
        assertThat(frozen.nextBeforeRevision()).isEqualTo(2);
        commit("second", 1);
        var older = sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN,
                frozen.throughRevision(), frozen.nextBeforeRevision(), 1);
        assertThat(older.transactions()).extracting(value -> value.commandId()).containsExactly("command-genesis");
        assertThat(older.hasMore()).isFalse();
        assertThat(older.nextBeforeRevision()).isNull();
        var latest = sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN, null, null, 2);
        assertThat(latest.transactions()).extracting(value -> value.commandId()).containsExactly("first", "second");
        assertThat(latest.transactions().stream().mapToLong(value -> value.byteLength()).sum())
                .isLessThanOrEqualTo(8 * 1024 * 1024);
    }

    // 【補足】commandTransaction() の検索条件を確認する:
    // - 上限 revision=2 の範囲では first は見つかるが、revision 3 の second は範囲外なので null。
    // - 操作名が違う（another-operation）と、コマンド ID が同じでも見つからない（操作名＋ID の完全一致）。
    // - 上限なし（null）なら second が見つかり、その journalRevision は 3。
    @Test
    void commandLookupUsesExactIdentityWithinTheCapturedPrefix() throws IOException {
        commit("first", 0);
        commit("second", 1);
        assertThat(sessions.commandTransaction(TENANT, WORKSPACE, SESSION, TOKEN, 2L,
                ExtensionRecordJournal.OPERATION, "first").transaction().commandId()).isEqualTo("first");
        assertThat(sessions.commandTransaction(TENANT, WORKSPACE, SESSION, TOKEN, 2L,
                ExtensionRecordJournal.OPERATION, "second").transaction()).isNull();
        assertThat(sessions.commandTransaction(TENANT, WORKSPACE, SESSION, TOKEN, null,
                "another-operation", "first").transaction()).isNull();
        assertThat(sessions.commandTransaction(TENANT, WORKSPACE, SESSION, TOKEN, null,
                ExtensionRecordJournal.OPERATION, "second").transaction().journalRevision()).isEqualTo(3);
    }

    // 【補足】不正な引数とデータ異常の拒否を確認する:
    // 1. まだ存在しない未来の revision（2）を上限に指定 → "prefix" を含むエラー。
    // 2. beforeRevision=0 や件数 101（上限 100 超え）→ "position" を含むエラー。
    // 3. DB の行を直接書き換えて 8MiB+1 バイトのレコードにすると、どちらの API も ManagedAgentException で拒否
    //    （巨大な行をメモリに読み込んだり応答に載せたりしないため）。
    // 4. ジャーナル行を全削除した状態での検索も例外になる（データ欠損を「見つからない」で隠さない）。
    @Test
    void rejectsFutureBoundsMissingPrefixAndOversizedRows() {
        assertThatThrownBy(() -> sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN, 2L, null, 1))
                .hasMessageContaining("prefix");
        assertThatThrownBy(() -> sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN, null, 0L, 1))
                .hasMessageContaining("position");
        assertThatThrownBy(() -> sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN, null, null, 101))
                .hasMessageContaining("position");
        byte[] oversized = new byte[8 * 1024 * 1024 + 1];
        jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?"
                        + " WHERE tenant_id = ? AND session_id = ?",
                oversized, oversized.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(oversized), TENANT, SESSION);
        assertThatThrownBy(() -> sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN, null, null, 1))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        assertThatThrownBy(() -> sessions.commandTransaction(TENANT, WORKSPACE, SESSION, TOKEN, null,
                "session.create", "command-genesis"))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        jdbc.update("DELETE FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThatThrownBy(() -> sessions.commandTransaction(TENANT, WORKSPACE, SESSION, TOKEN, null,
                "session.create", "missing"))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
    }

    // 【補足】別ワークスペースの指定や、誤ったトークン（"x"×32）での呼び出しは拒否され、しかも拒否の前後で
    // Session の状態（restore() の結果）が変わらないことを確認する。失敗した問い合わせが Writer の権利や
    // リース（lease）を書き換えてしまう副作用が無いことの保証。
    @Test
    void queriesPreserveCredentialsScopeAndWriterOwnership() {
        var before = sessions.restore(TENANT, WORKSPACE, SESSION, TOKEN);
        assertThatThrownBy(() -> sessions.recentTransactions(TENANT, "other-workspace", SESSION, TOKEN, null, null, 1))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        assertThatThrownBy(() -> sessions.commandTransaction(TENANT, WORKSPACE, SESSION, "x".repeat(32), null,
                "session.create", "command-genesis"))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        var after = sessions.restore(TENANT, WORKSPACE, SESSION, TOKEN);
        assertThat(after).isEqualTo(before);
    }

    // 【補足】Writer の入れ替わり後の振る舞い:
    // 1. writer_lease_until を 0 にしてリースを期限切れにし、新しいトークンで acquireWriter（書き込み権の取得）を行う。
    // 2. 古い TOKEN では両 API とも拒否され、新しいトークンでは読める。
    // 取って代わられた古い Harness プロセスが、もう権利の無い Session の内容を読み続けないようにするための検証。
    @Test
    void replacedWriterCannotReadEitherQuerySurface() {
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        String replacement = "replacement-writer-token-0123456789";
        tx.executeWithoutResult(status -> sessions.acquireWriter(TENANT, SESSION, replacement,
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest(
                        WORKSPACE, "replacement", 60_000L)));
        assertThatThrownBy(() -> sessions.recentTransactions(TENANT, WORKSPACE, SESSION, TOKEN, null, null, 1))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        assertThatThrownBy(() -> sessions.commandTransaction(TENANT, WORKSPACE, SESSION, TOKEN, null,
                "session.create", "command-genesis"))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        assertThat(sessions.commandTransaction(TENANT, WORKSPACE, SESSION, replacement, null,
                "session.create", "command-genesis").transaction()).isNotNull();
    }
}
