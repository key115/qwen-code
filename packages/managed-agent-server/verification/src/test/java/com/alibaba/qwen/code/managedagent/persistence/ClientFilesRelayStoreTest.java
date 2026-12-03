package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.QueuedRequest;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ClientFilesRelayStore（クライアント側ファイルシステムを Runtime/Harness から
// JSON-RPC で読み書きする「クライアントファイル中継」の永続化）の単体テスト。H2 インメモリ DB を使う。
// 主な検証観点:
// - 登録（binding）: トークンはハッシュだけを保存し、再登録のたびに世代（generation）が +1 される。
// - 要求キュー（request）: 投入順の取得、重複 ID の拒否、応答（answer）/失敗（fail）は QUEUED の行にだけ効く。
// - フェンシング（fencing）: 古い世代・別の接続 ID・期限切れからの遅れた操作で状態を壊さない。
// - 補償（restore）: 登録が途中で失敗したとき、前の接続の世代へ安全に巻き戻す。
// - 定期掃除: 期限切れ要求の EXPIRED 化、古い確定済み行の削除、期限切れ接続のクローズ。
// 実際の呼び出し元は control-plane の ClientFilesRelayService。
// 実 MySQL での同時登録デッドロックは ClientFilesRelayRegistrationMySqlIT が別途検証する。
class ClientFilesRelayStoreTest {
    private JdbcTemplate jdbc;
    private ClientFilesRelayStore store;
    private TransactionTemplate transactions;
    private String tenant;
    private final String session = "session";
    private final String actor = "actor";

    @BeforeEach
    void setup() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:client-files-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        store = new ClientFilesRelayStore(jdbc);
        tenant = UUID.randomUUID().toString();
    }

    // 【補足】register の引数は (tenant, session, actor, 種別, トークンのハッシュ, 有効期限, 現在時刻, 接続 ID)。
    // 時刻はテストで制御しやすいよう long のミリ秒値を直接渡している。
    @Test
    void registerPersistsOnlyTheTokenDigestAndFindReadsItBack() {
        String tokenHash = "a".repeat(64);
        Binding binding = tx(() -> store.register(tenant, session, actor, "local-files", tokenHash, 9_000L, 1_000L, "conn"));
        assertThat(binding.generation()).isEqualTo(1L);
        assertThat(binding.active()).isTrue();
        Binding read = tx(() -> store.find(tenant, session));
        assertThat(read).isEqualTo(binding);
        assertThat(jdbc.queryForObject("SELECT token_hash FROM ma_client_files_binding", String.class))
                .isEqualTo(tokenHash);
    }

    // 【補足】テナントが分からない経路（クライアントからの接続でセッション ID しか無い場合など）向けの検索。【推測】
    @Test
    void findBySessionResolvesTheBindingWithoutTheTenant() {
        Binding binding = tx(() -> store.register(tenant, session, actor, "local-files",
                "a".repeat(64), 9_000L, 1_000L, "conn"));
        assertThat(tx(() -> store.findBySession(session))).isEqualTo(binding);
        assertThat(tx(() -> store.findBySession("missing"))).isNull();
    }

    // 【補足】8 本の仮想スレッドが同時に再登録しても、世代番号が重複せず（全員違う値）、最終世代が 8 になること。
    // セッション行のロックで登録が直列化されていることの確認（MySQL 版は *MySqlIT 側）。
    @Test
    void concurrentRegistrationsAdvanceGenerationsWithoutLostUpdates() throws Exception {
        int threads = 8;
        var start = new java.util.concurrent.CountDownLatch(1);
        var done = new java.util.concurrent.CountDownLatch(threads);
        var generations = java.util.Collections.synchronizedList(new java.util.ArrayList<Long>());
        var errors = java.util.Collections.synchronizedList(new java.util.ArrayList<Throwable>());
        for (int i = 0; i < threads; i++) {
            String tokenHash = Integer.toHexString(i + 1).repeat(64).substring(0, 64);
            Thread.startVirtualThread(() -> {
                try {
                    start.await();
                    Binding binding = tx(() -> store.register(tenant, session, actor, "local-files",
                            tokenHash, 9_000L, 1_000L, "conn"));
                    generations.add(binding.generation());
                } catch (Throwable error) {
                    errors.add(error);
                } finally {
                    done.countDown();
                }
            });
        }
        start.countDown();
        assertThat(done.await(30, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
        assertThat(errors).isEmpty();
        assertThat(generations).hasSize(threads);
        assertThat(new java.util.HashSet<>(generations)).hasSize(threads);
        assertThat(tx(() -> store.find(tenant, session)).generation()).isEqualTo(threads);
    }

    // 【補足】再登録は同じ 1 行を更新する（行は増えない）。作成時刻は最初のまま、更新時刻・actor・トークンは新しい値。
    @Test
    void reRegisterAdvancesTheGenerationAndKeepsCreationTime() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        Binding second = tx(() -> store.register(tenant, session, "actor-2", "local-files", "b".repeat(64), 19_000L, 2_000L, "conn"));
        assertThat(second.generation()).isEqualTo(2L);
        assertThat(second.actorId()).isEqualTo("actor-2");
        assertThat(second.tokenHash()).isEqualTo("b".repeat(64));
        assertThat(second.createdAt()).isEqualTo(1_000L);
        assertThat(second.modifiedAt()).isEqualTo(2_000L);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_binding", Integer.class)).isEqualTo(1);
    }

    // 【補足】close(tenant, session, 世代, 時刻): 古い世代 1 からの close は無視され（接続は有効のまま）、
    // 現行世代 2 なら閉じられる。2 回目の close は false（既に閉じている）。
    @Test
    void closeFencesStaleGenerationsAndIsIdempotentOnlyForTheOwner() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.register(tenant, session, actor, "local-files", "b".repeat(64), 19_000L, 2_000L, "conn"));
        assertThat(tx(() -> store.close(tenant, session, 1L, 3_000L))).isFalse();
        assertThat(tx(() -> store.find(tenant, session)).active()).isTrue();
        assertThat(tx(() -> store.close(tenant, session, 2L, 3_000L))).isTrue();
        assertThat(tx(() -> store.close(tenant, session, 2L, 4_000L))).isFalse();
        assertThat(tx(() -> store.find(tenant, session)).state()).isEqualTo(ClientFilesModels.STATE_CLOSED);
    }

    // 【補足】要求は投入順に取り出され、同じ世代で同じ request_id を再投入すると一意制約違反
    // （DuplicateKeyException）になる。
    @Test
    void enqueueOrdersRequestsAndRejectsDuplicateIdentities() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "req-1", "{\"id\":\"req-1\"}", 9_000L, 1_000L));
        tx(() -> store.enqueue(tenant, session, 1L, "req-2", "{\"id\":\"req-2\"}", 9_000L, 1_100L));
        assertThat(tx(() -> store.queuedCount(tenant, session, 1L, 2_000L))).isEqualTo(2);
        List<QueuedRequest> queued = tx(() -> store.queued(tenant, session, 1L, 10, 2_000L));
        assertThat(queued).extracting(QueuedRequest::requestId).containsExactly("req-1", "req-2");
        assertThatThrownBy(() -> tx(() -> store.enqueue(tenant, session, 1L, "req-1", "{}", 9_000L, 1_200L)))
                .isInstanceOf(DuplicateKeyException.class);
    }

    // 【補足】応答（answer）と失敗（fail）はキュー上の要求を 1 回だけ確定させる。確定済みへの 2 回目の answer は
    // false で、最初の応答内容が残る。
    @Test
    void answerAndFailOnlyConsumeQueuedRequests() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "req-1", "{}", 9_000L, 1_000L));
        tx(() -> store.enqueue(tenant, session, 1L, "req-2", "{}", 9_000L, 1_000L));
        assertThat(tx(() -> store.answer(tenant, session, 1L, "conn", "req-1", "{\"ok\":true}", 2_000L))).isTrue();
        assertThat(tx(() -> store.answer(tenant, session, 1L, "conn", "req-1", "{\"ok\":false}", 2_100L))).isFalse();
        assertThat(tx(() -> store.fail(tenant, session, 1L, "conn", "req-2", ClientFilesModels.ERROR_OFFLINE, 2_200L))).isTrue();
        assertThat(tx(() -> store.queuedCount(tenant, session, 1L, 2_000L))).isZero();
        assertThat(jdbc.queryForObject("SELECT response_json FROM ma_client_files_request WHERE request_id='req-1'",
                String.class)).isEqualTo("{\"ok\":true}");
        assertThat(jdbc.queryForObject("SELECT error_code FROM ma_client_files_request WHERE request_id='req-2'",
                String.class)).isEqualTo(ClientFilesModels.ERROR_OFFLINE);
    }

    // 【補足】同じ request_id "0" がテナント違い・セッション違い・世代違いで存在しても、確定操作は
    // (tenant, session, 世代, request_id) が一致する 1 行にしか効かないこと。さらに StoreLockTrace で実際の
    // UPDATE 文を観測し、すべてのキー列と期限・接続 ID・接続状態の条件が WHERE 句に含まれることも確認する。
    @Test
    void settlementKeysIsolateRepeatedIdsAcrossTenantsSessionsAndGenerations() {
        for (String[] scope : List.of(new String[] {tenant, session}, new String[] {"other-tenant", session},
                new String[] {tenant, "other-session"})) {
            tx(() -> store.register(scope[0], scope[1], actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
            for (long generation : List.of(1L, 2L)) {
                tx(() -> store.enqueue(scope[0], scope[1], generation, "0", "{}", 9_000L, 1_000L));
            }
        }
        var trace = new StoreLockTrace(jdbc.getDataSource());
        var writer = new ClientFilesRelayStore(new ManagedSchemaJdbcTemplate(trace));
        assertThat(writer.answer(tenant, session, 1L, "conn", "0", "{\"ok\":true}", 2_000L)).isTrue();
        assertThat(writer.fail(tenant, session, 2L, "conn", "0", ClientFilesModels.ERROR_OFFLINE, 2_000L)).isTrue();
        assertThat(store.request(tenant, session, 1L, "0").responseJson()).isEqualTo("{\"ok\":true}");
        assertThat(store.request(tenant, session, 2L, "0").errorCode()).isEqualTo(ClientFilesModels.ERROR_OFFLINE);
        for (long generation : List.of(1L, 2L)) {
            assertThat(store.request("other-tenant", session, generation, "0").state()).isEqualTo(ClientFilesModels.REQUEST_QUEUED);
            assertThat(store.request(tenant, "other-session", generation, "0").state()).isEqualTo(ClientFilesModels.REQUEST_QUEUED);
        }
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).hasSize(2).allSatisfy(sql -> assertThat(sql)
                        .contains("where tenant_id = ?", "session_id = ?", "binding_generation = ?", "request_id = ?",
                                "expires_at>?", "b.connection_id = ?", "b.state = ?"));
    }

    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"session_id", "binding_generation", "request_id"})
    // 【補足】要求行の session_id / binding_generation / request_id のどれかを DB 上で直接書き換えて
    // 「キーの不整合」を作り、その状態では answer/fail のどちらも行を確定させないことを確認する。
    // 正規化した主キーと、元の要求の識別情報の両方が一致しなければならない、という二重チェックの検証。
    void settlementRequiresBothCanonicalKeyAndOriginalRequestIdentity(String corruption) {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.register(tenant, "other-session", actor, "local-files", "b".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "0", "{}", 9_000L, 1_000L));
        switch (corruption) {
            case "session_id" -> jdbc.update("UPDATE ma_client_files_request SET session_id='other-session'");
            case "binding_generation" -> jdbc.update("UPDATE ma_client_files_request SET binding_generation=2");
            case "request_id" -> jdbc.update("UPDATE ma_client_files_request SET request_id='other-id'");
            default -> throw new AssertionError(corruption);
        }
        assertThat(tx(() -> store.answer(tenant, session, 1L, "conn", "0", "{}", 2_000L))).isFalse();
        assertThat(tx(() -> store.fail(tenant, session, 1L, "conn", "0", ClientFilesModels.ERROR_OFFLINE, 2_000L))).isFalse();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request", String.class))
                .isEqualTo(ClientFilesModels.REQUEST_QUEUED);
    }

    // 【補足】failQueued（接続切断時に、その世代の未処理要求をまとめて失敗させる）は指定した世代 1 の要求だけを
    // 対象にし、新しい世代 2 の要求は残す。
    @Test
    void failQueuedTearsDownOnlyTheOwnedGeneration() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "req-1", "{}", 9_000L, 1_000L));
        tx(() -> store.register(tenant, session, actor, "local-files", "b".repeat(64), 19_000L, 2_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 2L, "req-2", "{}", 19_000L, 2_000L));
        assertThat(tx(() -> store.failQueued(tenant, session, 1L, ClientFilesModels.ERROR_OFFLINE, 3_000L))).isEqualTo(1);
        assertThat(tx(() -> store.queuedCount(tenant, session, 2L, 3_000L))).isEqualTo(1);
    }

    // 【補足】expireBefore(時刻, 上限件数): 期限切れかつ QUEUED の要求だけを EXPIRED にし、1 回あたりの件数を
    // 上限で抑える（大量行を 1 トランザクションで更新しないため）。応答済みの req-3 は対象外。
    @Test
    void expireBeforeSweepsOnlyOverdueQueuedRequestsBoundedByLimit() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "req-1", "{}", 1_500L, 1_000L));
        tx(() -> store.enqueue(tenant, session, 1L, "req-2", "{}", 1_600L, 1_000L));
        tx(() -> store.enqueue(tenant, session, 1L, "req-3", "{}", 9_000L, 1_000L));
        tx(() -> store.answer(tenant, session, 1L, "conn", "req-3", "{}", 1_200L));
        assertThat(tx(() -> store.expireBefore(2_000L, 1))).isEqualTo(1);
        assertThat(tx(() -> store.expireBefore(2_000L, 10))).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='req-3'",
                String.class)).isEqualTo(ClientFilesModels.REQUEST_ANSWERED);
        assertThat(tx(() -> store.queuedCount(tenant, session, 1L, 2_000L))).isZero();
    }

    // 【補足】掃除処理がまだ走っていなくても、期限切れの要求はキューの件数（上限判定に使う）に数えない。
    @Test
    void queuedCountExcludesExpiredButUnwalkedRows() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "req-1", "{}", 1_500L, 1_000L));
        // Still state=queued (the sweep has not run), but past its deadline: it
        // must not occupy a queue slot.
        // 走査前で state=queued のままだが期限を過ぎているため、キューの枠を消費してはならない。
        assertThat(tx(() -> store.queuedCount(tenant, session, 1L, 2_000L))).isZero();
        assertThat(tx(() -> store.queuedCount(tenant, session, 1L, 1_000L))).isEqualTo(1);
    }

    // 【補足】期限切れの有効な接続だけを閉じ、閉じた接続を返す（呼び出し側が後始末に使う）。
    @Test
    void closeExpiredBindingsClosesOnlyOverdueActiveBindings() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 5_000L, 1_000L, "conn"));
        tx(() -> store.register(tenant, "session-2", actor, "local-files", "b".repeat(64), 20_000L, 1_000L, "conn"));
        List<Binding> closed = tx(() -> store.closeExpiredBindings(10_000L, 10));
        assertThat(closed).hasSize(1);
        assertThat(closed.get(0).sessionId()).isEqualTo(session);
        assertThat(closed.get(0).generation()).isEqualTo(1L);
        assertThat(tx(() -> store.find(tenant, session)).state()).isEqualTo(ClientFilesModels.STATE_CLOSED);
        assertThat(tx(() -> store.find(tenant, "session-2")).state()).isEqualTo(ClientFilesModels.STATE_ACTIVE);
        // Idempotent: a closed binding is not returned again.
        // 冪等性を確認する。閉じたバインディングを再び返さない。
        assertThat(tx(() -> store.closeExpiredBindings(10_000L, 10))).isEmpty();
    }

    // 【補足】保持期間を過ぎた確定済み（応答済み・失敗）の要求行だけを物理削除し、新しい行と未処理の行は残す。
    @Test
    void deleteSettledBeforeDropsOnlyOldSettledRows() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "answered", "{}", 9_000L, 1_000L));
        tx(() -> store.answer(tenant, session, 1L, "conn", "answered", "{}", 1_000L));
        tx(() -> store.enqueue(tenant, session, 1L, "failed", "{}", 9_000L, 1_000L));
        tx(() -> store.fail(tenant, session, 1L, "conn", "failed", ClientFilesModels.ERROR_OFFLINE, 1_000L));
        tx(() -> store.enqueue(tenant, session, 1L, "recent", "{}", 9_000L, 1_000L));
        tx(() -> store.answer(tenant, session, 1L, "conn", "recent", "{}", 8_000L));
        tx(() -> store.enqueue(tenant, session, 1L, "queued", "{}", 9_000L, 1_000L));
        // Cutoff 5_000: the rows settled at 1_000 go; the row settled at 8_000
        // and the still-queued row stay.
        // 境界を 5_000 とする。1_000 で確定した行は削除し、8_000 で確定した行とキューにある行は残す。
        assertThat(tx(() -> store.deleteSettledBefore(5_000L, 10))).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request", Integer.class))
                .isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request WHERE request_id='queued'",
                Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request WHERE request_id='recent'",
                Integer.class)).isEqualTo(1);
    }

    // 【補足】要求のキーに世代を含めているので、再登録後に同じ JSON-RPC ID が再利用されても衝突しない。
    @Test
    void requestKeyIsGenerationScopedSoRestartedIdsDoNotCollide() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "0", "{\"gen\":1}", 9_000L, 1_000L));
        tx(() -> store.register(tenant, session, actor, "local-files", "b".repeat(64), 19_000L, 2_000L, "conn"));
        // A re-registered Harness restarts its JSON-RPC ids: "0" must land in a
        // new row, not attach to the previous generation's row, and a read by
        // generation must return that generation's payload.
        // 再登録した Harness は JSON-RPC の ID を先頭から使う。ID「0」は旧世代の行に結び付けず新しい行に
        // 記録し、世代を指定した読み取りではその世代のペイロードを返す。
        tx(() -> store.enqueue(tenant, session, 2L, "0", "{\"gen\":2}", 19_000L, 2_000L));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request WHERE request_id='0'",
                Integer.class)).isEqualTo(2);
        assertThat(tx(() -> store.request(tenant, session, 2L, "0")).payloadJson()).isEqualTo("{\"gen\":2}");
        assertThat(tx(() -> store.request(tenant, session, 1L, "0")).payloadJson()).isEqualTo("{\"gen\":1}");
    }

    // 【補足】マルチテナント分離: 別テナントが同じセッション ID を使っていても、検索・クローズは互いに影響しない。
    @Test
    void tenantsSharingASessionIdStayIsolated() {
        String otherTenant = UUID.randomUUID().toString();
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.register(otherTenant, session, actor, "local-files", "b".repeat(64), 9_000L, 1_000L, "conn"));
        assertThat(tx(() -> store.find(tenant, session)).tokenHash()).isEqualTo("a".repeat(64));
        assertThat(tx(() -> store.find(otherTenant, session)).tokenHash()).isEqualTo("b".repeat(64));
        assertThat(tx(() -> store.close(tenant, session, 1L, 2_000L))).isTrue();
        assertThat(tx(() -> store.find(otherTenant, session)).active()).isTrue();
    }

    // 【補足】期限切れの要求は、配送（queued）にも確定（answer/fail）にも使われない。
    @Test
    void expiredRequestsAreNeitherDeliveredNorSettled() {
        tx(() -> store.register(tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn"));
        tx(() -> store.enqueue(tenant, session, 1L, "req-1", "{}", 1_500L, 1_000L));
        // Past the deadline but before the sweep flips the row: a resumed
        // downlink must not receive the work, and a late answer must not settle
        // it (the Runtime has already been told it failed).
        // 期限後、走査が行を書き換える前の状態。再開した下りストリームに作業を渡さず、遅れて届いた応答も
        // 確定に使わない。Runtime にはすでに失敗を通知している。
        assertThat(tx(() -> store.queued(tenant, session, 1L, 10, 2_000L))).isEmpty();
        assertThat(tx(() -> store.answer(tenant, session, 1L, "conn", "req-1", "{}", 2_000L))).isFalse();
        assertThat(tx(() -> store.fail(tenant, session, 1L, "conn", "req-1", ClientFilesModels.ERROR_OFFLINE, 2_000L))).isFalse();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_client_files_request WHERE request_id='req-1'",
                String.class)).isEqualTo(ClientFilesModels.REQUEST_QUEUED);
    }

    // 【補足】restore(tenant, session, 失敗した世代, 戻し先の Binding, 時刻) は登録失敗時の補償処理。
    // 現在の世代が「失敗した世代」と一致するときだけ巻き戻し、2 回目以降は何もしない（冪等かつフェンス付き）。
    @Test
    void restoreIsFencedAndRewindsToTheConnectedGeneration() {
        Binding first = tx(() -> store.register(tenant, session, actor, "local-files",
                "a".repeat(64), 9_000L, 1_000L, "conn-a"));
        Binding failed = tx(() -> store.register(tenant, session, actor, "local-files",
                "b".repeat(64), 19_000L, 2_000L, "conn-b"));
        assertThat(failed.generation()).isEqualTo(2L);
        // The failed attempt left a request row in its own generation.
        // 失敗した試行が、その試行自身の世代に要求行を残した。
        tx(() -> store.enqueue(tenant, session, 2L, "0", "{}", 19_000L, 2_000L));
        // Compensation rewinds to the generation the previous client's downlink
        // was opened with (so it keeps draining) and drops the failed attempt's
        // request rows (so the next registration re-allocating that generation
        // does not attach to them).
        // 補償処理は、旧クライアントの下りストリームが開いた世代へ戻して配送を続けられるようにし、
        // 失敗した試行の要求行を削除する。次の登録でその世代を再割り当てしても古い要求行には接続しない。
        assertThat(tx(() -> store.restore(tenant, session, 2L, first, 3_000L))).isTrue();
        Binding restored = tx(() -> store.find(tenant, session));
        assertThat(restored.generation()).isEqualTo(first.generation());
        assertThat(restored.tokenHash()).isEqualTo("a".repeat(64));
        assertThat(restored.connectionId()).isEqualTo("conn-a");
        assertThat(restored.active()).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_client_files_request"
                + " WHERE binding_generation=2", Integer.class)).isZero();
        // A late compensation for the same failed attempt is a no-op: the
        // binding no longer sits at that generation.
        // 同じ試行に対する補償が遅れて再度届いても、バインディングは既にその世代を離れているため何も
        // しない。
        assertThat(tx(() -> store.restore(tenant, session, 2L, first, 4_000L))).isFalse();
        assertThat(tx(() -> store.find(tenant, session)).generation()).isEqualTo(first.generation());
    }

    // 【補足】補償が遅れて届く間に「登録解除」や「さらに新しい登録」がコミットされていた場合、
    // 補償はそれらを打ち消してはならない。
    @Test
    void restoreDoesNotReopenARevokedBindingOrClobberANewerRegistration() {
        Binding first = tx(() -> store.register(tenant, session, actor, "local-files",
                "a".repeat(64), 9_000L, 1_000L, "conn-a"));
        tx(() -> store.register(tenant, session, actor, "local-files",
                "b".repeat(64), 19_000L, 2_000L, "conn-b"));
        // An unregister committed after the failed attempt: compensation must
        // not reopen the revoked binding.
        // 失敗した試行の後に登録解除がコミットされた。補償処理は取り消されたバインディングを再び開いては
        // ならない。
        tx(() -> store.close(tenant, session, 2L, 3_000L));
        assertThat(tx(() -> store.restore(tenant, session, 2L, first, 4_000L))).isFalse();
        assertThat(tx(() -> store.find(tenant, session)).active()).isFalse();
        // A newer registration committed after the failed attempt: compensation
        // must not clobber its credential.
        // 失敗した試行の後に新しい登録がコミットされた。補償処理がその認証情報を上書きしてはならない。
        tx(() -> store.register(tenant, session, actor, "local-files",
                "c".repeat(64), 29_000L, 5_000L, "conn-c"));
        assertThat(tx(() -> store.restore(tenant, session, 2L, first, 6_000L))).isFalse();
        assertThat(tx(() -> store.find(tenant, session)).tokenHash()).isEqualTo("c".repeat(64));
    }

    // 【補足】registerCapturingPrevious は「新しい登録」と「それによって置き換えた直前の登録」を同じロックの中で
    // 取得して返す。補償処理の戻し先として正しい（実際に置き換えた）Binding を得るために必要。
    @Test
    void registerCapturingPreviousReturnsTheAtomicallyReplacedBinding() {
        ClientFilesModels.RegisterOutcome first = tx(() -> store.registerCapturingPrevious(
                tenant, session, actor, "local-files", "a".repeat(64), 9_000L, 1_000L, "conn-a"));
        assertThat(first.previous()).isNull();
        ClientFilesModels.RegisterOutcome second = tx(() -> store.registerCapturingPrevious(
                tenant, session, actor, "local-files", "b".repeat(64), 19_000L, 2_000L, "conn-b"));
        assertThat(second.previous().generation()).isEqualTo(first.binding().generation());
        ClientFilesModels.RegisterOutcome third = tx(() -> store.registerCapturingPrevious(
                tenant, session, actor, "local-files", "c".repeat(64), 29_000L, 3_000L, "conn-c"));
        // The compensation target for the third attempt is the binding it actually
        // replaced (generation 2), not the generation-1 snapshot an earlier read
        // outside the lock would have returned.
        // 3回目の試行で補償の対象になるのは、実際に置き換えた世代2のバインディングである。
        // それより前にロックの外で読めた世代1のスナップショットではない。
        assertThat(third.previous().generation()).isEqualTo(second.binding().generation());
        assertThat(third.previous().tokenHash()).isEqualTo("b".repeat(64));
        assertThat(tx(() -> store.restore(tenant, session, third.binding().generation(),
                third.previous(), 4_000L))).isTrue();
        assertThat(tx(() -> store.find(tenant, session)).generation())
                .isEqualTo(second.binding().generation());
    }

    // 【補足】補償後に同じ世代番号が再割り当てされるケース。世代番号だけでは古い接続 conn-b と新しい接続 conn-c を
    // 区別できないので、確定操作は接続 ID でもフェンスする必要がある。
    @Test
    void settlementIsFencedOnTheConnectionIdentityAcrossGenerationReuse() {
        tx(() -> store.register(tenant, session, actor, "local-files",
                "a".repeat(64), 9_000L, 1_000L, "conn-a"));
        ClientFilesModels.RegisterOutcome failed = tx(() -> store.registerCapturingPrevious(
                tenant, session, actor, "local-files", "b".repeat(64), 19_000L, 2_000L, "conn-b"));
        tx(() -> store.enqueue(tenant, session, failed.binding().generation(), "0", "{}",
                19_000L, 2_000L));
        // The refused attempt is compensated; the next registration re-allocates
        // its generation with a fresh connection identity.
        // 拒否した試行を補償した後、次の登録は新しい接続識別子でその世代を再割り当てする。
        tx(() -> store.restore(tenant, session, failed.binding().generation(), failed.previous(),
                3_000L));
        ClientFilesModels.RegisterOutcome fresh = tx(() -> store.registerCapturingPrevious(
                tenant, session, actor, "local-files", "c".repeat(64), 29_000L, 4_000L, "conn-c"));
        assertThat(fresh.binding().generation()).isEqualTo(failed.binding().generation());
        tx(() -> store.enqueue(tenant, session, fresh.binding().generation(), "0",
                "{\"new\":true}", 29_000L, 4_000L));
        // The failed attempt's in-flight response must not settle the fresh
        // connection's request even though the generation and request id match.
        // 失敗した試行から遅れて届く応答は、世代と要求 ID が一致しても新しい接続の要求を確定してはなら
        // ない。
        assertThat(tx(() -> store.answer(tenant, session, fresh.binding().generation(), "conn-b",
                "0", "{\"old\":true}", 5_000L))).isFalse();
        assertThat(tx(() -> store.fail(tenant, session, fresh.binding().generation(), "conn-b",
                "0", ClientFilesModels.ERROR_OFFLINE, 5_000L))).isFalse();
        assertThat(tx(() -> store.answer(tenant, session, fresh.binding().generation(), "conn-c",
                "0", "{\"new\":true}", 5_000L))).isTrue();
        assertThat(tx(() -> store.request(tenant, session, fresh.binding().generation(), "0"))
                .responseJson()).isEqualTo("{\"new\":true}");
    }

    // 【補足】各ストア操作を 1 トランザクションで実行するヘルパー（本番ではサービス層の @Transactional に相当）。
    // 戻り値あり（Supplier）と戻り値なし（Runnable）のオーバーロードがある。
    private <T> T tx(Supplier<T> work) {
        return transactions.execute(status -> work.get());
    }

    private void tx(Runnable work) {
        transactions.executeWithoutResult(status -> work.run());
    }
}
