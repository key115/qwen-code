package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.Attachment;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.UnavailableHarnessConnector;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.assertj.core.api.ThrowableAssert;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: Workspace に結び付いた Session（bound Session）に対する冪等な再送（replay）の
// 振る舞いを、H2 インメモリ DB 上の実物の ManagedAgentStore / JdbcManagedWorkspaceRegistry で検証する結合寄りのテスト。
// 背景: 各 API（ターン送信・キャンセル・名前変更など）は Idempotency-Key（冪等キー）付きで呼ばれ、同じキーの
// 再送には記録済みの結果を返す。その際、次の「門（gate）」をどの順で評価するかが仕様の要点になる:
//   - 論理削除（tombstone）の門: 削除済み Session は 404（記録者本人の再送だけは記録済み結果を返す）
//   - アクター（権限・記録者・作成者）の門: 再送の判定より前に評価し、記録した本人と Session 作成者にだけ結果を返す
//   - 可用性（Workspace ファイルが使えるか）の門: 再送の判定より後で評価し、障害中でも記録済み結果は返す
// また、別スレッドで並行に記録中の要求と競合したときに、事前読み取りをすり抜けて記録済み結果が漏れないこと
// （RaceGate / raceSecondCaller で競合を決定的に再現）も検証する。
class ManagedAgentWorkspaceReplayTest {
    private JdbcTemplate jdbc;
    private TransactionTemplate transaction;
    private JdbcManagedWorkspaceRegistry registry;
    private ManagedAgentStore store;
    private ManagedAgentProperties properties;
    private HarnessCoordinator coordinator;

    // 【補足】テスト対象サービスを作るヘルパー。files は Workspace ファイル機能が使えるかを外から切り替えるフラグ。
    private ManagedAgentService service(AtomicBoolean files) {
        return service(files, null);
    }

    // A one-shot gate on the Workspace-files probe both Turn routes run
    // after the replay pre-read: while armed, the first caller to reach it
    // parks until the test lets it through, so a race's pre-read provably
    // precedes the recorder's commit.
    // 再送時の事前読み取りに続き、両ターン経路が行う Workspace ファイルの可用性確認に、一度限りの待機
    // を入れる。有効化後に最初に到達した呼び出し元をテストが許すまで止め、競合側の事前読み取りが記録側
    // のコミットより確実に前になるようにする。
    private static final class RaceGate {
        private final CountDownLatch parked = new CountDownLatch(1);
        private final CountDownLatch through = new CountDownLatch(1);
        private final AtomicBoolean armed = new AtomicBoolean(false);
    }

    // Parks the first caller to reach a gated probe after the gate is
    // armed, so a race's pre-read provably precedes the recorder's commit.
    // 待機を有効にしてから最初に検査へ到達した呼び出し元を止め、競合側の事前読み取りが記録側のコミット
    // より確実に前になるようにする。
    private static void park(RaceGate gate) {
        if (gate != null && gate.armed.compareAndSet(true, false)) {
            gate.parked.countDown();
            try {
                if (!gate.through.await(30, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("race release timed out");
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(error);
            }
        }
    }

    // 【補足】常に利用可能と答える Harness のスタブ（UnavailableHarnessConnector の匿名サブクラス）を使ってサービスを作る。
    // isWorkspaceFilesAvailable() の中で park(gate) を呼ぶので、競合テストではここで呼び出し元を止められる。
    // HarnessCoordinator（ディスパッチ担当）は mock にして、再ディスパッチの有無を verify で確認できるようにする。
    private ManagedAgentService service(AtomicBoolean files, RaceGate gate) {
        UnavailableHarnessConnector harness =
                new UnavailableHarnessConnector() {
                    @Override
                    public boolean isAvailable() {
                        return true;
                    }

                    @Override
                    public boolean isWorkspaceFilesAvailable() {
                        park(gate);
                        return files.get();
                    }

                    @Override
                    public boolean supportsFencedTitles() {
                        return true;
                    }

                    @Override
                    public Attachment createOrLoad(String tenantId,
                            String sessionId, boolean loadExisting) {
                        return new Attachment("boot");
                    }

                    @Override
                    public void rename(String tenantId, String sessionId,
                            String title) {
                    }
                };
        coordinator = mock(HarnessCoordinator.class);
        return new ManagedAgentService(store, new RequestDigests(),
                coordinator, harness, registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】Workspace "ws-a" を作り、actor-a と actor-b に OPERATOR 権限を与え、actor-a を作成者として
    // その Workspace に結び付いた Session を作る（Session ID を返す）。
    private String boundSession(String tenant) {
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                        + " workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state)"
                        + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE')",
                tenant, "ws-a", "storage-a", "ws-a",
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant, "ws-a",
                "actor-a".getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')",
                tenant, "ws-a",
                "actor-b".getBytes(StandardCharsets.UTF_8));
        return transaction.execute(status -> store
                .insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor-a")
                        .idempotencyKey("create")
                        .requestDigest("sha256:" + "a".repeat(64))
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("ws-a", "."))
                        .build())
                .sessionId());
    }

    // 【補足】テストごとに独立した H2 DB を作り、Workspace ファイル機能を有効にした設定で各ストアを組み立てる。
    // TransactionTemplate は Spring のプログラム的トランザクション（コード中で明示的に開始・コミットする）用。
    private void freshDatabase() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:workspace-replay-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"
                + ";LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transaction = new TransactionTemplate(
                new DataSourceTransactionManager(source));
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(),
                Clock.systemUTC(), events -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // The recorded submit must answer through a Workspace-files outage, like
    // the recorded create does: the availability gate waits below the replay,
    // while the actor gate stays above it.
    // 記録済みの送信は記録済みの作成と同じく、Workspace のファイル障害中も応答しなければならない。
    // 再送の判定より後で可用性を調べ、アクターの検査はその前に行う。
    @Test
    void aRecordedSubmitAnswersThroughAWorkspaceFilesOutage() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        AtomicBoolean files = new AtomicBoolean(true);
        ManagedAgentService service = service(files);
        List<InputBlock> input = List.of(new InputBlock("text", "go"));

        String turnId = transaction.execute(status -> {
            var admission = service.submitTurn(tenant, "actor-a", "submit",
                    sessionId, input);
            assertThat(admission.replayed()).isFalse();
            return admission.turnId();
        });

        files.set(false);
        clearInvocations(coordinator);
        transaction.executeWithoutResult(status -> {
            var replay = service.submitTurn(tenant, "actor-a", "submit",
                    sessionId, input);
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.turnId()).isEqualTo(turnId);
        });
        // The replay answers its recorded 202 but must not re-dispatch the
        // Turn: a client's own retries would otherwise spend the
        // pre-admission budget the files hold charges.
        // 再送には記録済みの 202 を返し、ターンを再ディスパッチしない。さもないとクライアント自身の再
        // 試行により、ファイル障害で保留するたびに受付前の回数を消費する。
        verify(coordinator, never()).dispatch(tenant, sessionId, turnId);
        // The same budget claim in durable form: the Turn never deferred,
        // so it stays parked where the availability-gated sweep can
        // re-offer it once the files return.
        // 永続状態でも同じ回数の扱いを確認する。ターンは一度も延期されず、ファイル復旧後に可用性を確認
        // する走査が再び処理対象にできる位置にとどまる。
        TurnRecord row = store.findTurn(tenant, sessionId, turnId)
                .orElseThrow();
        assertThat(row.status()).isEqualTo("ACCEPTED");
        assertThat(row.retryCount()).isZero();
        assertThat(store.findDispatchable(System.currentTimeMillis(), 10))
                .extracting(DispatchTarget::turnId)
                .contains(turnId);
        // The outage changes nothing about who the recorded outcome answers
        // to...
        // 障害があっても、記録済みの結果を受け取れる相手は変わらない。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-b",
                        "submit", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        // ...and a fresh key keeps the honest refusal.
        // 新しいキーに対しては、引き続き実際の状態どおりに拒否する。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-a",
                        "submit-fresh", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
    }

    // A delete-tolerant rename replay shows the Session as last visible, but
    // the capabilities must describe the tombstone: every route they gate
    // reads through requireVisibleSession and answers 404 once deleted_at is
    // set, so a replayed body must not advertise them.
    // 削除後も許す名前変更の再送は、セッションを最後に見えた状態で返すが、利用可能な操作は削除済みの
    // 実態を反映する必要がある。該当する全経路は requireVisibleSession を介して読み、deleted_at
    // 設定後は 404 を返すため、再送の本文でこれらを利用可能と表示しない。
    @Test
    void aDeletedBoundSessionReplaysItsRenameWithoutAdvertisingArtifacts() {
        freshDatabase();
        properties.getArtifacts().setEnabled(true);
        // A non-yolo approval mode keeps the actions capability live before
        // the delete; the store snapshots it at construction.
        // yolo 以外の承認モードを使い、削除前にはアクションが利用可能な状態にする。ストアは構築時にこの
        // 設定を取り込む。
        properties.getHarness().setApprovalMode("default");
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(),
                Clock.systemUTC(), events -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = service(new AtomicBoolean(true));
        ToolPublicationArtifactReader reader = mock(ToolPublicationArtifactReader.class);
        when(reader.supported()).thenReturn(true);
        service.configureArtifacts(properties, reader);

        transaction.executeWithoutResult(status -> {
            var renamed = service.renameSession(tenant, "actor-a", "rename",
                    sessionId, "new title");
            assertThat(renamed.replayed()).isFalse();
            // The capabilities are live before the delete, so their absence
            // in the replay is measured rather than defaulted.
            // 削除前には機能が利用可能なので、再送時の機能の欠落が既定値によるものでないことを確かめ
            // られる。
            assertThat(renamed.body().capabilities().artifacts()).isTrue();
            assertThat(renamed.body().capabilities().actions()).isTrue();
        });

        // The delete flow's durable footprint for a bound Session: the
        // operation row records the last-visible status — CLOSED or
        // ARCHIVED, the two pre-delete states a bound delete admits — and
        // the Session row becomes a tombstone.
        // 接続済みセッションの削除が永続ストアに残すもの。操作行には最後に見えた状態（削除の受付が可能
        // な CLOSED または ARCHIVED）が記録され、セッション行は論理削除済みになる。
        recordDelete(tenant, sessionId, "CLOSED");

        transaction.executeWithoutResult(status -> {
            var replay = service.renameSession(tenant, "actor-a", "rename",
                    sessionId, "new title");
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.body().status()).isEqualTo("closed");
            assertThat(replay.body().capabilities().items()).isFalse();
            assertThat(replay.body().capabilities().snapshots()).isFalse();
            assertThat(replay.body().capabilities().artifacts()).isFalse();
            assertThat(replay.body().capabilities().resync()).isFalse();
            assertThat(replay.body().capabilities().tasks()).isFalse();
            assertThat(replay.body().capabilities().actions()).isFalse();
        });
    }

    // The unbound shape: a legacy Session's delete admits from ACTIVE, its
    // operation row records that status, and the replay answers with it.
    // 未接続の場合、従来のセッションは ACTIVE から削除を受け付け、操作行にその状態を記録し、
    // 再送時もそれを返す。
    @Test
    void aDeletedLegacySessionReplaysItsRenameAsLastVisible() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        ManagedAgentService service = service(new AtomicBoolean(true));
        String sessionId = transaction.execute(status -> store
                .insertSessionCommand(tenant, "CREATE_SESSION", "create",
                        "create-digest", "qwen-code", null, null, List.of(),
                        null)
                .sessionId());

        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());

        recordDelete(tenant, sessionId, "ACTIVE");

        transaction.executeWithoutResult(status -> {
            var replay = service.renameSession(tenant, "actor-a", "rename",
                    sessionId, "new title");
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.body().status()).isEqualTo("active");
            // Every route the lifecycle flags gate answers 404 or 409 on
            // the tombstone, so the replayed body must not advertise them.
            // ライフサイクルのフラグで案内する全経路は論理削除済みのセッションに 404 または 409
            // を返すため、再送の本文で利用可能と表示しない。
            assertThat(replay.body().capabilities().sessionLifecycle())
                    .isFalse();
            assertThat(replay.body().capabilities().sessionClose()).isFalse();
            assertThat(replay.body().capabilities().sessionArchive())
                    .isFalse();
            assertThat(replay.body().capabilities().sessionUnarchive())
                    .isFalse();
            assertThat(replay.body().capabilities().sessionDelete()).isFalse();
        });
    }

    // The fresh-key half of the split gate: only a recorded outcome
    // survives the delete. A fresh Idempotency-Key against a tombstone
    // answers 404 on both routes — as every other Session read does — for
    // the unbound, the bound-creator and the bound readable-non-creator
    // shapes; the 409s the state and availability gates below would answer
    // are reserved for live Sessions.
    // 分けた受付条件のうち、新しいキーの場合を検証する。削除後も残るのは記録済みの結果だけである。
    // 論理削除済みのセッションに新しい Idempotency-Key を使うと、両経路ともほかのセッション読み取りと
    // 同じ 404 を返す。これは未接続、接続済みの作成者、接続済みで閲覧可能な作成者以外に共通する。
    // 状態または可用性の検査で返す 409 は生きているセッション用である。
    @Test
    void aFreshKeyAgainstADeletedSessionAnswers404() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        ManagedAgentService service = service(new AtomicBoolean(true));
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        String bound = boundSession(tenant);
        String legacy = transaction.execute(status -> store
                .insertSessionCommand(tenant, "CREATE_SESSION",
                        "create-legacy", "create-legacy-digest", "qwen-code",
                        null, null, List.of(), null)
                .sessionId());
        for (String sessionId : new String[] {bound, legacy}) {
            jdbc.update("UPDATE ma_session SET status ="
                            + " 'DELETED', deleted_at = 1, gmt_modified = 1,"
                            + " version = version + 1 WHERE tenant_id = ?"
                            + " AND session_id = ?",
                    tenant, sessionId);
        }

        assertNotFound(() -> service.submitTurn(tenant, "actor-a",
                "fresh-submit-bound", bound, input));
        assertNotFound(() -> service.renameSession(tenant, "actor-a",
                "fresh-rename-bound", bound, "after delete"));
        assertNotFound(() -> service.submitTurn(tenant, "actor-a",
                "fresh-submit-legacy", legacy, input));
        assertNotFound(() -> service.renameSession(tenant, "actor-a",
                "fresh-rename-legacy", legacy, "after delete"));
        // actor-b can read the Workspace but did not create the Session:
        // the tombstone fence must still beat the non-creator 409.
        // actor-b は Workspace を読めるがセッションの作成者ではない。この場合も作成者以外に対する 409
        // より先に論理削除を判定する必要がある。
        assertNotFound(() -> service.submitTurn(tenant, "actor-b",
                "fresh-submit-bound-noncreator", bound, input));
    }

    // A caller with no Workspace grant must not learn whether a key is
    // live: against a tombstoned bound Session, an Idempotency-Key already
    // recorded under a different SUBMIT_TURN digest answers the same 404 as
    // a fresh key — the read grant runs above the replay, so the digest
    // mismatch never reaches the 409 the replay branch would answer.
    // Workspace の権限を持たない呼び出し元に、キーが有効かどうかを知られてはならない。論理削除済みの
    // 接続 Session に対し、別の SUBMIT_TURN ダイジェストで記録済みの Idempotency-Key を使っても、
    // 新しいキーと同じ 404 を返す。読み取り権限の検査は再送判定より前に行うため、ダイジェスト不一致で
    // 再送分岐が返すはずの 409 には到達しない。
    @Test
    void aReusedKeyAgainstADeletedSessionAnswers404ToAGrantlessActor() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        ManagedAgentService service = service(new AtomicBoolean(true));
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        String bound = boundSession(tenant);

        transaction.executeWithoutResult(status -> assertThat(
                service.submitTurn(tenant, "actor-a", "submit", bound, input)
                        .replayed()).isFalse());
        jdbc.update("UPDATE ma_session SET status = 'DELETED',"
                        + " deleted_at = 1, gmt_modified = 1, version ="
                        + " version + 1 WHERE tenant_id = ? AND session_id"
                        + " = ?",
                tenant, bound);

        // actor-z holds no grant row at all.
        // actor-z には許可の行が1件もない。
        assertNotFound(() -> service.submitTurn(tenant, "actor-z", "submit",
                bound, List.of(new InputBlock("text", "other"))));
        assertNotFound(() -> service.submitTurn(tenant, "actor-z",
                "fresh-submit", bound, input));
    }

    // 【補足】call がトランザクション内で 404 session_not_found を投げることを確認するヘルパー。
    private void assertNotFound(ThrowableAssert.ThrowingCallable call) {
        transaction.executeWithoutResult(status -> assertThatThrownBy(call)
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus())
                            .isEqualTo(HttpStatus.NOT_FOUND.value());
                    assertThat(error.getCode()).isEqualTo("session_not_found");
                }));
    }

    // The other legal bound-delete footprint: an archived-then-deleted
    // bound Session records ARCHIVED as its last-visible status, and the
    // replay answers with it.
    // 接続済みセッションで許されるもう1つの削除形態。アーカイブしてから削除した場合は、最後に見えた
    // 状態として ARCHIVED を記録し、再送時にそれを返す。
    @Test
    void aDeletedArchivedBoundSessionReplaysItsRenameAsArchived() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        ManagedAgentService service = service(new AtomicBoolean(true));

        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename", sessionId,
                        "new title").replayed()).isFalse());

        recordDelete(tenant, sessionId, "ARCHIVED");

        transaction.executeWithoutResult(status -> {
            var replay = service.renameSession(tenant, "actor-a", "rename",
                    sessionId, "new title");
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.body().status()).isEqualTo("archived");
        });
    }

    // The cancel twin of the submit replay above: the recorded cancel must
    // also answer through a Workspace-files outage — cancelTurn runs the
    // same split gate, the actor check above the replay and the
    // availability refusal below it.
    // 上の送信再送と対になるキャンセルのケース。記録済みのキャンセルも Workspace のファイル障害中に
    // 応答する。cancelTurn は同じように検査を分け、再送の前でアクターを確認し、後で可用性による拒否を
    // 行う。
    @Test
    void aRecordedCancelAnswersThroughAWorkspaceFilesOutage() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        AtomicBoolean files = new AtomicBoolean(true);
        ManagedAgentService service = service(files);
        List<InputBlock> input = List.of(new InputBlock("text", "go"));

        String turnId = transaction.execute(status -> service.submitTurn(
                tenant, "actor-a", "submit", sessionId, input).turnId());
        transaction.executeWithoutResult(status -> assertThat(
                service.cancelTurn(tenant, "actor-a", "cancel", sessionId,
                        turnId).replayed()).isFalse());

        files.set(false);
        clearInvocations(coordinator);
        transaction.executeWithoutResult(status -> {
            var replay = service.cancelTurn(tenant, "actor-a", "cancel",
                    sessionId, turnId);
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.turnId()).isEqualTo(turnId);
        });
        // Same rule as the submit twin: the recorded cancel answers, the
        // Turn is not re-dispatched into the outage hold — and the durable
        // row proves the replay spent nothing: the first cancel's
        // CANCELLING stands, the budget is untouched, and the cancel
        // dispatch is still owed to the sweep.
        // 送信側と同じ規則。記録済みのキャンセルに応答しても、障害による保留へターンを再ディスパッチ
        // しない。永続行も、初回キャンセルの CANCELLING、未消費の回数、走査に残るキャンセル配送義務
        // によって、再送が何も消費しなかったことを示す。
        verify(coordinator, never()).dispatch(tenant, sessionId, turnId);
        TurnRecord row = store.findTurn(tenant, sessionId, turnId)
                .orElseThrow();
        assertThat(row.status()).isEqualTo("CANCELLING");
        assertThat(row.retryCount()).isZero();
        assertThat(store.findDispatchable(System.currentTimeMillis(), 10))
                .extracting(DispatchTarget::turnId)
                .contains(turnId);
        // The outage changes nothing about who the recorded outcome answers
        // to...
        // 障害があっても、記録済みの結果を受け取れる相手は変わらない。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.cancelTurn(tenant, "actor-b",
                        "cancel", sessionId, turnId))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        // ...and a fresh key keeps the honest refusal.
        // 新しいキーに対しては、引き続き実際の状態どおりに拒否する。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.cancelTurn(tenant, "actor-a",
                        "cancel-fresh", sessionId, turnId))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
    }

    // The recorder admission: a non-creator OPERATOR's retry of his
    // own recorded key replays the recorded outcome — the retry an
    // idempotency key exists for — while another OPERATOR who never
    // recorded the key keeps the refusal.
    // 記録者の受付。作成者でない OPERATOR が自分で記録したキーを再送すれば、その記録の結果を返す。
    // これが冪等キーの目的である。そのキーを記録していない別の OPERATOR は引き続き拒否する。
    @Test
    void aNonCreatorOperatorReplaysHisOwnRecordedCommands() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        // A third actor holding OPERATOR who never records a key.
        // キーを一度も記録していない、OPERATOR の3人目のアクター。
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role) VALUES (?, 'ws-a',"
                        + " ?, 'OPERATOR')",
                tenant, "actor-c".getBytes(StandardCharsets.UTF_8));
        ManagedAgentService service = service(new AtomicBoolean(true));
        List<InputBlock> input = List.of(new InputBlock("text", "go"));

        String turnId = transaction.execute(status -> {
            var admission = service.submitTurn(tenant, "actor-b", "submit-b",
                    sessionId, input);
            assertThat(admission.replayed()).isFalse();
            return admission.turnId();
        });
        transaction.executeWithoutResult(status -> {
            var replay = service.submitTurn(tenant, "actor-b", "submit-b",
                    sessionId, input);
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.turnId()).isEqualTo(turnId);
        });
        transaction.executeWithoutResult(status -> assertThat(
                service.cancelTurn(tenant, "actor-b", "cancel-b", sessionId,
                        turnId).replayed()).isFalse());
        transaction.executeWithoutResult(status -> {
            var replay = service.cancelTurn(tenant, "actor-b", "cancel-b",
                    sessionId, turnId);
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.turnId()).isEqualTo(turnId);
        });
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-b", "rename-b",
                        sessionId, "his title").replayed()).isFalse());
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-b", "rename-b",
                        sessionId, "his title").replayed()).isTrue());
        // Another OPERATOR who never recorded the keys keeps the refusal.
        // キーを記録していない別の OPERATOR は引き続き拒否される。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-c",
                        "submit-b", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-c", "rename-b", sessionId, "his title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
    }

    // Losing the recorder identity must not grant every OPERATOR access
    // to the recorded outcome; the Session creator gate still applies.
    // 記録した人の識別情報を失っても、すべての OPERATOR に記録済みの結果へのアクセスを許してはなら
    // ない。セッション作成者の検査は引き続き適用する。
    @Test
    void unstampedReceiptsRetainTheCreatorGate() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role) VALUES (?, 'ws-a',"
                        + " ?, 'OPERATOR')",
                tenant, "actor-c".getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role) VALUES (?, 'ws-a',"
                        + " ?, 'READER')",
                tenant, "actor-r".getBytes(StandardCharsets.UTF_8));
        ManagedAgentService service = service(new AtomicBoolean(true));
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        String turnId = transaction.execute(status -> service.submitTurn(
                tenant, "actor-b", "submit-b", sessionId, input).turnId());
        transaction.executeWithoutResult(status -> service.cancelTurn(tenant,
                "actor-b", "cancel-b", sessionId, turnId));
        transaction.executeWithoutResult(status -> service.renameSession(
                tenant, "actor-b", "rename-b", sessionId, "his title"));
        assertThat(jdbc.update("UPDATE ma_request_receipt SET actor_id = NULL"
                        + " WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                        + " AND operation IN ('SUBMIT_TURN', 'CANCEL_TURN',"
                        + " 'RENAME_SESSION')",
                tenant)).isEqualTo(3);

        for (String actor : List.of("actor-b", "actor-c")) {
            transaction.executeWithoutResult(status ->
                    assertThatThrownBy(() -> service.submitTurn(tenant,
                            actor, "submit-b", sessionId, input))
                            .isInstanceOfSatisfying(ManagedAgentException.class,
                                    error -> assertThat(error.getCode())
                                            .isEqualTo("workspace_unavailable")));
            transaction.executeWithoutResult(status ->
                    assertThatThrownBy(() -> service.cancelTurn(tenant,
                            actor, "cancel-b", sessionId, turnId))
                            .isInstanceOfSatisfying(ManagedAgentException.class,
                                    error -> assertThat(error.getCode())
                                            .isEqualTo("workspace_unavailable")));
            transaction.executeWithoutResult(status ->
                    assertThatThrownBy(() -> service.renameSession(tenant,
                            actor, "rename-b", sessionId, "his title"))
                            .isInstanceOfSatisfying(ManagedAgentException.class,
                                    error -> assertThat(error.getCode())
                                            .isEqualTo("workspace_unavailable")));
        }
        transaction.executeWithoutResult(status -> {
            var replay = service.submitTurn(tenant, "actor-a", "submit-b",
                    sessionId, input);
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.turnId()).isEqualTo(turnId);
        });
        transaction.executeWithoutResult(status -> {
            var replay = service.cancelTurn(tenant, "actor-a", "cancel-b",
                    sessionId, turnId);
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.turnId()).isEqualTo(turnId);
        });
        transaction.executeWithoutResult(status -> assertThat(
                service.renameSession(tenant, "actor-a", "rename-b",
                        sessionId, "his title").replayed()).isTrue());
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-c", "rename-b", sessionId, "other title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-a", "rename-b", sessionId, "other title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("idempotency_conflict")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.renameSession(tenant,
                        "actor-r", "rename-b", sessionId, "his title"))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("session_operation_forbidden")));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn"
                + " WHERE tenant_id = ?", Integer.class, tenant)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt"
                + " WHERE namespace = 'SESSION_COMMAND' AND tenant_id = ?"
                + " AND actor_id IS NULL", Integer.class, tenant)).isEqualTo(3);
    }

    // The tombstone fence stands above the role and replay gates: a
    // deleted bound Session answers the reads' 404 — never the
    // live-Session 403 or 409 — to a reader with a fresh key and to a
    // non-recorder OPERATOR reusing a recorded key, while the recorder's
    // own retry still answers the recorded outcome.
    // ロールや再送より先に論理削除を判定する。削除済みの接続セッションでは、新しいキーを使う読み取り者
    // にも、記録者以外で記録済みキーを再利用する OPERATOR にも、通常の読み取りと同じ 404 を返す。
    // 生きているセッションの 403 や 409 は返さない。記録者自身の再送には記録済みの結果を返す。
    @Test
    void aDeletedBoundSessionAnswers404AboveTheRoleAndReplayGates() {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        // actor-r can read the Workspace but is below OPERATOR; actor-c
        // holds OPERATOR but never records a key.
        // actor-r は Workspace を読めるが OPERATOR 未満。actor-c は OPERATOR だがキーを記録しない。
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role) VALUES (?, 'ws-a',"
                        + " ?, 'READER')",
                tenant, "actor-r".getBytes(StandardCharsets.UTF_8));
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role) VALUES (?, 'ws-a',"
                        + " ?, 'OPERATOR')",
                tenant, "actor-c".getBytes(StandardCharsets.UTF_8));
        ManagedAgentService service = service(new AtomicBoolean(true));
        List<InputBlock> input = List.of(new InputBlock("text", "go"));

        String turnId = transaction.execute(status -> service.submitTurn(
                tenant, "actor-a", "submit", sessionId, input).turnId());
        transaction.executeWithoutResult(status -> service.cancelTurn(tenant,
                "actor-a", "cancel", sessionId, turnId));
        // The live-Session refusals, pinned so the tombstone codes below
        // are measured against them.
        // 生きているセッションの拒否コードを確認し、以下の論理削除後のコードと比較できるようにする。
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-r",
                        "reader-live", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode()).isEqualTo(
                                        "session_operation_forbidden")));
        transaction.executeWithoutResult(status ->
                assertThatThrownBy(() -> service.submitTurn(tenant, "actor-c",
                        "submit", sessionId, input))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                                assertThat(error.getCode())
                                        .isEqualTo("workspace_unavailable")));
        jdbc.update("UPDATE ma_session SET status = 'DELETED',"
                        + " deleted_at = 1, gmt_modified = 1, version ="
                        + " version + 1 WHERE tenant_id = ? AND session_id"
                        + " = ?",
                tenant, sessionId);

        // A fresh key from the reader meets 404, not the role gate's 403.
        // 読み取り者の新しいキーには、ロール検査の 403 ではなく 404 を返す。
        assertNotFound(() -> service.submitTurn(tenant, "actor-r",
                "reader-submit", sessionId, input));
        assertNotFound(() -> service.cancelTurn(tenant, "actor-r",
                "reader-cancel", sessionId, turnId));
        // A recorded key answers the non-recorder OPERATOR 404, not the
        // creator gate's 409.
        // 記録者以外の OPERATOR が記録済みキーを使うと、作成者検査の 409 ではなく 404 を返す。
        assertNotFound(() -> service.submitTurn(tenant, "actor-c", "submit",
                sessionId, input));
        assertNotFound(() -> service.cancelTurn(tenant, "actor-c", "cancel",
                sessionId, turnId));
        // The recorder's own retries still answer the recorded outcome.
        // 記録者自身の再送には引き続き記録済みの結果を返す。
        transaction.executeWithoutResult(status -> assertThat(
                service.submitTurn(tenant, "actor-a", "submit", sessionId,
                        input).replayed()).isTrue());
        transaction.executeWithoutResult(status -> assertThat(
                service.cancelTurn(tenant, "actor-a", "cancel", sessionId,
                        turnId).replayed()).isTrue());
    }

    // The answer side of the recorder/creator gate: the pre-read can miss
    // a key the recorder holds in a still-open transaction, and the
    // in-store probe or the duplicate-key arm then answers the recorded
    // admission ungated. A non-creator OPERATOR losing that race must be
    // refused — the recorded outcome answers only to the actor who
    // recorded it and to the Session's creator.
    // 記録者／作成者の門の「応答側」。事前読み取りは、記録者がまだ開いているトランザクション内で保持している
    // キーを見落とすことがあり、その後のストア内の確認や重複キーの分岐が、門を通さずに記録済みの受付結果を
    // 返してしまいうる。この競合に負けた作成者以外の OPERATOR は拒否されなければならない。記録済みの結果を
    // 受け取れるのは、それを記録したアクターと Session の作成者だけである。
    @Test
    void aRecordedAdmissionRacedByANonCreatorOperatorIsRefused()
            throws Exception {
        freshDatabase();
        String tenant = UUID.randomUUID().toString();
        String sessionId = boundSession(tenant);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                        + " workspace_id, actor_id, role) VALUES (?, 'ws-a',"
                        + " ?, 'OPERATOR')",
                tenant, "actor-c".getBytes(StandardCharsets.UTF_8));
        List<InputBlock> input = List.of(new InputBlock("text", "go"));
        ExecutorService threads = Executors.newFixedThreadPool(2);
        RaceGate submitGate = new RaceGate();
        RaceGate cancelGate = new RaceGate();
        // One gate per race: each race's service parks its racer on the
        // gate that race arms.
        // 競合ケースごとに待機箇所を1つ用意する。各サービスはそのケースで有効化した箇所で、
        // 競合する呼び出し元を待機させる。
        ManagedAgentService submitService = service(
                new AtomicBoolean(true), submitGate);
        ManagedAgentService cancelService = service(
                new AtomicBoolean(true), cancelGate);
        // The submit race's recorded Turn is the cancel race's target.
        // 送信の競合ケースで記録したターンを、キャンセルの競合ケースの対象とする。
        AtomicReference<String> racedTurn = new AtomicReference<>();
        try {
            Object submitAnswer = raceSecondCaller(threads, submitGate,
                    () -> {
                        var admission = submitService.submitTurn(tenant,
                                "actor-a", "submit-race", sessionId, input);
                        assertThat(admission.replayed()).isFalse();
                        racedTurn.set(admission.turnId());
                        return admission;
                    },
                    () -> submitService.submitTurn(tenant, "actor-c",
                            "submit-race", sessionId, input));
            assertThat(submitAnswer).isInstanceOfSatisfying(
                    ManagedAgentException.class, error -> assertThat(error.getCode())
                            .isEqualTo("workspace_unavailable"));

            Object cancelAnswer = raceSecondCaller(threads, cancelGate,
                    () -> {
                        var admission = cancelService.cancelTurn(tenant,
                                "actor-a", "cancel-race", sessionId,
                                racedTurn.get());
                        assertThat(admission.replayed()).isFalse();
                        return admission;
                    },
                    () -> cancelService.cancelTurn(tenant, "actor-c",
                            "cancel-race", sessionId, racedTurn.get()));
            assertThat(cancelAnswer).isInstanceOfSatisfying(
                    ManagedAgentException.class, error -> assertThat(error.getCode())
                            .isEqualTo("workspace_unavailable"));
        } finally {
            submitGate.through.countDown();
            cancelGate.through.countDown();
            threads.shutdownNow();
        }
    }

    // Runs the recorder inside a transaction it holds open after the write,
    // then lets the racer — parked on the files probe, its replay pre-read
    // already done — through only once the recorder has committed. The
    // racer's insert therefore meets the committed key with no chance for
    // the pre-read gate to have seen it.
    // 記録側を、書き込み後も開いたままのトランザクション内で実行する。競合側はファイル可用性の確認で止まって
    // いる（再送の事前読み取りは済んでいる）が、記録側がコミットしてから初めて通す。したがって競合側の挿入は
    // コミット済みのキーにぶつかり、事前読み取りの門がそれを見る機会はない。
    // 【補足】手順: 1) 記録側をトランザクション内で実行し書き込み後に待機 2) gate を有効化して競合側を開始
    // 3) 競合側が park で止まったら記録側をコミット 4) 競合側を通し、その結果（戻り値または例外）を返す。
    private Object raceSecondCaller(ExecutorService threads, RaceGate gate,
            Supplier<Object> recorder, Supplier<Object> racer)
            throws Exception {
        CountDownLatch recorded = new CountDownLatch(1);
        CountDownLatch commit = new CountDownLatch(1);
        Future<?> recorderDone = threads.submit(() -> {
            transaction.executeWithoutResult(status -> {
                recorder.get();
                recorded.countDown();
                try {
                    if (!commit.await(30, TimeUnit.SECONDS)) {
                        throw new IllegalStateException("commit timed out");
                    }
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            });
        });
        try {
            assertThat(recorded.await(30, TimeUnit.SECONDS)).isTrue();
            gate.armed.set(true);
            Future<Object> racerDone = threads.submit(() -> {
                try {
                    return transaction.execute(status -> racer.get());
                } catch (ManagedAgentException error) {
                    return error;
                }
            });
            assertThat(gate.parked.await(30, TimeUnit.SECONDS)).isTrue();
            commit.countDown();
            recorderDone.get(30, TimeUnit.SECONDS);
            gate.through.countDown();
            return racerDone.get(30, TimeUnit.SECONDS);
        } finally {
            commit.countDown();
            gate.through.countDown();
        }
    }

    // The delete flow's durable footprint, as the lifecycle admission
    // writes it: a DELETE operation row naming the last-visible status,
    // then the Session row as a tombstone.
    // ライフサイクルの受付が削除時に残す永続記録。最後に見えた状態を記した DELETE 操作行を作り、
    // 続いてセッション行を論理削除済みにする。
    private void recordDelete(String tenant, String sessionId,
            String statusBefore) {
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id,"
                        + " operation_id, operation_kind,"
                        + " tenant_id, session_id, target_kind,"
                        + " target_id, actor_digest, idempotency_key,"
                        + " idempotency_digest, request_digest, request_json,"
                        + " state, phase, admission_stage, delivery_state,"
                        + " session_status_before, available_at, gmt_create,"
                        + " gmt_modified, completed_at) VALUES (?, 'SESSION', ?,"
                        + " 'op-del', 'DELETE', ?, ?, 'SESSION', ?, '',"
                        + " 'delete', ?, 'delete-digest', '{}', 'COMPLETED',"
                        + " 'COMPLETED', 'JAVA_DURABLE', 'CONFIRMED', ?, 0, 0,"
                        + " 0, 0)",
                ManagedIdentityRefs.operationRef("DELETE", tenant, "SESSION",
                        sessionId, sessionId, "op-del"),
                sessionId, tenant, sessionId, sessionId,
                ManagedSchemaKeys.key("delete"), statusBefore);
        jdbc.update("UPDATE ma_session SET status = 'DELETED',"
                        + " deleted_at = 1, gmt_modified = 1, version ="
                        + " version + 1 WHERE tenant_id = ? AND session_id"
                        + " = ?",
                tenant, sessionId);
    }
}
