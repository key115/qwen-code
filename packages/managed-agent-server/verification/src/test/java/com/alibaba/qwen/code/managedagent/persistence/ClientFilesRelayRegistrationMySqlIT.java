package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Concurrent first registrations under real InnoDB. Without the Session-root
 * record lock, two tabs registering a Session with no binding row both take
 * non-conflicting gap locks on the absent row and their INSERTs deadlock
 * (error 1213), surfacing as a 500 instead of a registration. The H2 suite
 * cannot reproduce the gap-lock deadlock, so only MySQL witnesses the fix:
 * every concurrent registration must return, and the generations must be
 * exactly 1..N with no lost update.
 *
 * 日本語
 * 実際の InnoDB（MySQL のストレージエンジン）上で、初回登録が同時に行われるケースを検証する。
 * セッションのルート行に対するレコードロックが無いと、まだバインディング行が無いセッションを
 * 2 つのタブが同時に登録したとき、両者が「存在しない行」に対して互いに衝突しないギャップロック
 * （gap lock）を取り、その後の INSERT 同士がデッドロック（エラー 1213）する。結果は登録成功ではなく
 * HTTP 500 になってしまう。H2 のテストではギャップロックのデッドロックを再現できないので、修正を
 * 確認できるのは MySQL だけ。条件: 同時に行った登録がすべて返り、世代番号がちょうど 1..N で
 * 更新の取りこぼし（lost update）が無いこと。
 *
 * 【補足】ClientFilesRelayStore は「クライアント（ブラウザー等）側のファイルシステムを、サーバー上の
 * Runtime から読み書きするための中継接続」をセッションに紐付けて保存するストア。新しい登録は前の登録を
 * 置き換え、世代番号（generation）を 1 増やす（古い接続からの遅れた応答を世代で弾くため）。
 */
class ClientFilesRelayRegistrationMySqlIT {
    private static final String TENANT = "tenant-cf-register";
    private static final String SESSION = "session-cf-register";
    private static final String ACTOR = "operator";

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private JdbcTemplate jdbc;
    private TransactionTemplate transactions;
    private ClientFilesRelayStore store;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        transactions = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        store = new ClientFilesRelayStore(jdbc);
        // The service only registers sessions it has already resolved, so the
        // Session root row exists; the registration locks it to serialize.
        // サービスが登録するのは解決済みのセッションだけなので、セッションのルート行は既に存在する。
        // 登録はこの行をロックして直列化する。
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 0, 0)", TENANT, SESSION);
    }

    @AfterEach
    void cleanUp() {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】手順:
    // 1. 仮想スレッド（Java 21 の軽量スレッド, startVirtualThread）を 8 本起動し、全員 start ラッチで待機させる。
    // 2. start.countDown() で一斉に registerCapturingPrevious（前の登録を取得しつつ新規登録）を実行させる。
    // 3. done ラッチで全員の終了を待ち、例外ゼロ・世代番号が 1〜8 の重複なし連番であることを確認する。
    // 4. 最終的に残る登録は世代 8 で、有効（active）であること。
    // CountDownLatch は Java の同期プリミティブで、カウントが 0 になるまで await() が待つ。
    @Test
    @Timeout(60)
    void concurrentFirstRegistrationsSerializeWithoutDeadlock() throws Exception {
        int threads = 8;
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        List<Long> generations = Collections.synchronizedList(new ArrayList<>());
        List<Throwable> errors = Collections.synchronizedList(new ArrayList<>());
        for (int i = 0; i < threads; i++) {
            String tokenHash = Integer.toHexString(i + 1).repeat(64).substring(0, 64);
            String connectionId = "conn-" + i;
            Thread.startVirtualThread(() -> {
                try {
                    start.await();
                    Binding binding = transactions.execute(status ->
                            store.registerCapturingPrevious(TENANT, SESSION, ACTOR, "local-files",
                                    tokenHash, 9_000L, 1_000L, connectionId).binding());
                    generations.add(binding.generation());
                } catch (Throwable error) {
                    errors.add(error);
                } finally {
                    done.countDown();
                }
            });
        }
        start.countDown();
        assertThat(done.await(45, TimeUnit.SECONDS)).isTrue();
        assertThat(errors).isEmpty();
        assertThat(generations).hasSize(threads);
        Collections.sort(generations);
        assertThat(generations).containsExactly(1L, 2L, 3L, 4L, 5L, 6L, 7L, 8L);
        // The surviving binding is the last generation, still active.
        // 残ったバインディングは最後の世代であり、引き続き有効である。
        Binding current = transactions.execute(status -> store.find(TENANT, SESSION));
        assertThat(current.generation()).isEqualTo((long) threads);
        assertThat(current.active()).isTrue();
    }
}
