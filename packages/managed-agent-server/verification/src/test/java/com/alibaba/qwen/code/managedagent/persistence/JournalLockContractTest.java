package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.*;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: セッションのジャーナル（履歴の追記ログ）を書き込む各経路が、決められた
// ロック順序を守ることを検証する「ロック契約」テスト。
// 契約の要点:
//   - まずセッションの「ルート」行（ma_session）をロックし、その後で「ヘッド」行（ma_session_head）を扱う（root → head）
//   - ルートとヘッドの操作は同じ 1 つのトランザクション内で行う
//   - 不要なロック（テナントガード ma_tenant_guard、ストレージ行の FOR UPDATE など）を取らない
// 順序がばらばらだと、複数の書き込みが逆順にロックを取り合ってデッドロックが起きるため、この契約が重要。
// 仕組み: StoreLockTrace（DataSource をラップして発行 SQL・接続・トランザクション境界を記録するテスト用部品）で
// 実際に発行された SQL を観測し、assertRootBeforeHead / assertOneTransaction で順序を検査する。
// raw はストア本体、proxy は AgentLockContractTest.transactional() でトランザクション境界を付けた版。
// notifications はコミット後通知の回数で、通知時点で既に COMMIT 済みであることもチェックしている。
class JournalLockContractTest {
    private static final String TENANT = "journal-tenant";
    private static final String SESSION = "journal-session";
    private static final String TOKEN = "a".repeat(32);
    protected StoreLockTrace trace;
    private JdbcManagedSessionStore raw;
    private JdbcManagedSessionStore proxy;
    private TransactionTemplate transactions;
    private int notifications;

    protected DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:journal-lock-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
    }

    @BeforeEach
    void setUp() {
        trace = new StoreLockTrace(dataSource());
        ManagedSchema.initialize(trace);
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        raw = VerificationFixtures.managedSessionStore(jdbc, new JdbcManagedExtensionRecordStore(jdbc),
                null, null, null, null, null, bytes -> {
                    assertThat(trace.events()).anyMatch(event -> event.phase() == StoreLockTrace.Phase.COMMIT);
                    notifications++;
                }, com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy.unbound());
        proxy = AgentLockContractTest.transactional(raw, trace);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(trace));
        proxy.acquireWriter(TENANT, SESSION, TOKEN, new AcquireWriterRequest("workspace", "writer", 60_000L));
        trace.clear();
    }

    // 【補足】ジャーナルを書く 6 つの経路（コミット・封印・復旧ブロック・公開・ツール結果公開・writer 更新）それぞれで、
    // root → head の順に、1 トランザクション内で、各 1 回だけロックされることを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"commit", "seal", "block", "publication", "tool-result", "renew"})
    void journalEntriesUseOneRootAndHeadInTheSameTransaction(String route) {
        switch (route) {
            case "commit" -> proxy.commit(TENANT, SESSION, TOKEN, genesis());
            case "seal" -> proxy.sealWriter(TENANT, SESSION, TOKEN, new SealWriterRequest("workspace", "writer", 1));
            case "block" -> proxy.blockRecovery(TENANT, SESSION, TOKEN,
                    new BlockRecoveryRequest("workspace", "writer", 1, "BLOCKED_EXECUTION", "failure"));
            case "publication" -> transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN));
            case "tool-result" -> proxy.publishToolResult(TENANT, SESSION, TOKEN,
                    new PublishToolResultRequest("workspace", "writer", 1, "result", "managed-tool-result-content", 1,
                            1, DigestUtils.sha256Hex(new byte[] {1}), "AQ=="));
            case "renew" -> proxy.renewWriter(TENANT, SESSION, TOKEN, new RenewWriterRequest("workspace", "writer", 1, 60_000L));
            default -> throw new IllegalArgumentException(route);
        }
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);
        assertThat(heads()).isEqualTo(1);
        assertThat(roots()).isEqualTo(1);
    }

    @Test
    void guardFreePublicationWriterTakesNoTenantGuard() {
        // An ordinary publication lane took the Session root instead of the
        // guards; the writer must not take either after it (design
        // 2026-11-04-managed-publication-placement).
        // 通常の公開レーンは各ガードに代えてセッションのルートを取得した。その後で書き込み側がどちらの
        // ガードも取得してはならない（設計 2026-11-04-managed-publication-placement）。
        transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN,
                false, false));
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).noneMatch(sql -> sql.contains("ma_tenant_guard"));
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);

        // 【補足】第 7 引数を true（配置を伴う公開）にすると、runtime_placement は参照するが output_publication 系は参照しない。
        trace.clear();
        transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN,
                true, false));
        assertThat(trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql)).anyMatch(sql -> sql.contains("runtime_placement"))
                .noneMatch(sql -> sql.contains("output_publication"));
    }

    // 【補足】セッションにストレージ（ma_storage / ma_storage_owner）を紐付けた状態で、各経路がストレージ行を 2 回読むことを確認する。
    // 通常の経路はロック無しの読み取りだけ、配置を伴う公開（placement-publication）だけが FOR UPDATE / FOR SHARE で
    // ロックする。通常経路で不必要にストレージをロックすると、同じストレージを使う他セッションと競合してしまう。
    @ParameterizedTest
    @ValueSource(strings = {"publication", "placement-publication", "commit", "tool-result"})
    void ordinaryJournalAndPublicationCheckStorageWithoutLocking(String route) {
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        String physical = "d".repeat(64);
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                        + " storage_kind, registration_state, registration_revision, registration_json)"
                        + " VALUES (?, 'storage', ?, 'LOCAL', 'REGISTERED', 1, '{}')",
                TENANT, physical);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, mount_state)"
                + " VALUES (?, 'LOCAL', 'READY')", physical);
        jdbc.update("UPDATE ma_session SET workspace_storage_id = 'storage' WHERE tenant_id = ?", TENANT);
        trace.clear();
        boolean placement = "placement-publication".equals(route);
        switch (route) {
            case "commit" -> proxy.commit(TENANT, SESSION, TOKEN, genesis());
            case "tool-result" -> proxy.publishToolResult(TENANT, SESSION, TOKEN, toolResult(new byte[] {1}));
            default -> transactions.execute(status -> raw.lockPublicationWriter(TENANT, "workspace", SESSION, "writer", 1, TOKEN,
                    placement, false));
        }
        var reads = trace.events().stream().filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).filter(sql -> sql.contains(" from ma_storage ")
                        || sql.contains(" from ma_storage_owner ")).toList();
        assertThat(reads).hasSize(2).allSatisfy(sql -> assertThat(sql.contains("for update") || sql.contains("for share")).isEqualTo(placement));
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);
    }

    // 【補足】同じコミットを再送（replay、冪等な再実行）すると、ヘッドをロックする前に「既に適用済み」として返り、
    // 通知も重複しないことを確認する。ルートのロックは 1 回だけ取る。
    @Test
    void ordinaryReplayReturnsBeforeLockingTheHead() {
        proxy.commit(TENANT, SESSION, TOKEN, genesis());
        trace.clear();
        assertThat(proxy.commit(TENANT, SESSION, TOKEN, genesis()).replayed()).isTrue();
        assertThat(heads()).isZero();
        assertThat(notifications).isEqualTo(1);
        assertThat(roots()).isEqualTo(1);
    }

    // 【補足】新しいツール結果の公開では、まだ存在しないリソース行を FOR UPDATE でロックしない（ロック無しの SELECT 1 回だけ）、
    // テナントガードも触らないことを確認する。【推測】存在しない行へのロックは MySQL ではギャップロックになり、
    // 無関係な挿入を妨げうるため避けている。
    @Test
    void newToolResultDoesNotLockAMissingResourceOrTenantGuard() {
        proxy.publishToolResult(TENANT, SESSION, TOKEN, toolResult(new byte[] {1}));
        var statements = trace.events().stream()
                .filter(event -> event.phase() == StoreLockTrace.Phase.SUCCEEDED)
                .map(StoreLockTrace.Event::sql).toList();
        assertThat(statements).noneMatch(sql -> sql.contains("ma_tenant_guard"));
        assertThat(statements).filteredOn(sql -> sql.startsWith("select ") && sql.contains(" from ma_resource "))
                .singleElement().satisfies(sql -> assertThat(sql).doesNotContain("for update"));
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.assertOneTransaction(TENANT, SESSION);
    }

    // 【補足】ツール結果の再送は「同じ内容」なら同じ結果を返し（冪等）、内容が違えば
    // managed_session_resource_conflict で拒否する。同じリソース ID で別内容を上書きされないため。
    @Test
    void toolResultReplayRequiresTheSameContent() {
        var request = toolResult(new byte[] {1});
        var first = proxy.publishToolResult(TENANT, SESSION, TOKEN, request);
        assertThat(proxy.publishToolResult(TENANT, SESSION, TOKEN, request)).isEqualTo(first);
        assertThatThrownBy(() -> proxy.publishToolResult(TENANT, SESSION, TOKEN, toolResult(new byte[] {2})))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_resource_conflict"));
    }

    // 【補足】ガベージコレクションで回収済み（COLLECTED、本文 NULL）のリソースに再送が来ても、復活させずに
    // managed_session_resource_corrupt で拒否し、行は COLLECTED のまま残ることを確認する。
    @Test
    void toolResultReplayDoesNotReviveACollectedResource() {
        var request = toolResult(new byte[] {1});
        proxy.publishToolResult(TENANT, SESSION, TOKEN, request);
        var jdbc = new ManagedSchemaJdbcTemplate(trace);
        jdbc.update("UPDATE ma_resource SET state = 'COLLECTED', inline_bytes = NULL"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", TENANT, SESSION, request.resourceId());
        assertThatThrownBy(() -> proxy.publishToolResult(TENANT, SESSION, TOKEN, request))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_resource_corrupt"));
        assertThat(jdbc.queryForObject("SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                + " AND resource_id = ?", String.class, TENANT, SESSION, request.resourceId())).isEqualTo("COLLECTED");
        assertThat(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                + " AND resource_id = ?", byte[].class, TENANT, SESSION, request.resourceId())).isNull();
    }

    private static PublishToolResultRequest toolResult(byte[] bytes) {
        return new PublishToolResultRequest("workspace", "writer", 1, "result", "managed-tool-result-content", 1,
                bytes.length, DigestUtils.sha256Hex(bytes), Base64.getEncoder().encodeToString(bytes));
    }

    // 【補足】トランザクション外（proxy を通さず raw を直接、自動コミット接続）で呼んでも、ルートのロックを省略しないことを確認する。
    @Test
    void standaloneStillPerformsItsRootRead() {
        raw.sealWriter(TENANT, SESSION, TOKEN, new SealWriterRequest("workspace", "writer", 1));
        assertThat(roots()).isEqualTo(1);
        assertThat(heads()).isEqualTo(1);
        assertThat(trace.successful(TENANT, SESSION)).allMatch(StoreLockTrace.Event::autoCommit);
    }

    @Test
    void anUnrelatedTransactionDoesNotProveTheAutocommitConnectionHoldsRoot() {
        var business = new DriverManagerDataSource("jdbc:h2:mem:business-" + UUID.randomUUID(), "sa", "");
        var external = new TransactionTemplate(new DataSourceTransactionManager(business));
        external.executeWithoutResult(status -> raw.sealWriter(TENANT, SESSION, TOKEN,
                new SealWriterRequest("workspace", "writer", 1)));
        // The unrelated transaction is not on this DataSource, so the standalone
        // path still takes its own root lock on the autocommit connection ahead
        // of the head row; it must not skip that lock just because a transaction
        // is active elsewhere.
        // 無関係なトランザクションはこの DataSource 上にはない。独立した経路では自動コミット接続で先頭行
        // より先に自分のルートロックを取得し、ほかでトランザクションが有効というだけで省略しない。
        assertThat(roots()).isEqualTo(1);
        assertThat(heads()).isEqualTo(1);
        assertThat(trace.successful(TENANT, SESSION)).allMatch(StoreLockTrace.Event::autoCommit);
    }

    // 【補足】外側トランザクションがロールバックされたら、コミット後通知は送られず（0 回）、次のコミットは
    // replay 扱いにならずに改めてルートを取り直して適用されること、さらに別トークン（古い writer）の更新は拒否されつつ
    // その拒否経路でも root → head の順序が守られることを確認する。
    @Test
    void rollbackReacquiresTheRootAndOldWritersAreRefused() {
        transactions.executeWithoutResult(status -> {
            proxy.commit(TENANT, SESSION, TOKEN, genesis());
            assertThat(notifications).isZero();
            status.setRollbackOnly();
        });
        assertThat(trace.events()).anyMatch(event -> event.phase() == StoreLockTrace.Phase.ROLLBACK);
        assertThat(notifications).isZero();
        trace.clear();
        assertThat(proxy.commit(TENANT, SESSION, TOKEN, genesis()).replayed()).isFalse();
        assertThat(notifications).isEqualTo(1);
        trace.assertRootBeforeHead(TENANT, SESSION);
        trace.clear();
        assertThatThrownBy(() -> proxy.renewWriter(TENANT, SESSION, "b".repeat(32),
                new RenewWriterRequest("workspace", "writer", 1, 60_000L))).isInstanceOf(RuntimeException.class);
        trace.assertRootBeforeHead(TENANT, SESSION);
    }

    // 【補足】roots(): ルート行（ma_session）を読む SELECT の回数。heads(): ヘッド行にマップされた SQL の回数。
    // genesis(): セッション作成時の最初のコミット要求（ヘッダーレコード 2 行と context リソース 1 つ）を組み立てる。
    private long roots() {
        return trace.successful(TENANT, SESSION).stream().filter(event -> event.sql().startsWith("select tenant_id, session_id from ma_session ")).count();
    }

    private long heads() {
        return trace.successful(TENANT, SESSION).stream().filter(StoreLockTrace.Event::mappedHead).count();
    }

    static CommitTransactionRequest genesis() {
        String records = "{\"subtype\":\"session_execution_engine\"}\n{\"subtype\":\"managed_session_header_v1\"}\n";
        byte[] bytes = records.getBytes(StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        byte[] resource = "context".getBytes(StandardCharsets.UTF_8);
        return new CommitTransactionRequest("workspace", "writer", 1, 0, 0, "transaction", "session.create", "command", digest,
                0, 0, 0, null, null, null, 0, null, 2, Base64.getEncoder().encodeToString(bytes), digest,
                List.of(new CommitResource("context", "managed-context", 1, resource.length,
                        DigestUtils.sha256Hex(resource), Base64.getEncoder().encodeToString(resource))));
    }
}
