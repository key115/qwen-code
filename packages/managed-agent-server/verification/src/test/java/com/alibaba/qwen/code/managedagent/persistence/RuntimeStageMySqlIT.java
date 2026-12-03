package com.alibaba.qwen.code.managedagent.persistence;

// 【補足】このファイルの役割: JdbcRuntimeStageStore（ランタイムステージ = ツール実行（シェルなど）の出力を、
// セッションのライターが不在の間も一時保管しておく領域）を実 MySQL 8.4 で受け入れ検証する。
// 登場人物:
// - ライター（writer）: セッションのジャーナルに書き込む権利を持つプロセス。封印（seal）されると不在になる。
// - プラー（puller）: ランタイム側からツール出力を引き取り、ステージに書き込むブローカー。claimBindingPuller で 1 つだけ担当を取る。
// - 起床（wake）: ステージに未処理の出力が溜まったら is_wake_pending を立て、ライターを再び起こしてジャーナルへ取り込ませる仕組み。
// 流れ: ツール出力をステージ → 起床フラグ → ライター再取得 → listStagedDeliveries で読む → acknowledge で削除。
// 本番スキーマの符号なし（UNSIGNED）列や STRICT モードでの真偽値 CHECK 制約など、H2 では再現できない MySQL 固有の挙動も対象。
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.PullerClaim;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.StageBatchRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore.StageOutcome;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Phase 3b acceptance on real MySQL 8.4 (§10): the staging transaction, its
 * execution-row settlement, the wake/seal fences and Session retirement must
 * behave as they do on H2, including the unsigned columns and the strict-mode
 * boolean CHECKs the production schema relies on.
 *
 * 実際の MySQL 8.4 でのフェーズ3bの受け入れ検証（§10）。ステージングトランザクションとその実行
 * 行の確定、起床・封印のフェンス、セッション廃止は H2 と同様に動作する必要がある。
 * 本番スキーマが使う符号なし列と厳密モードの真偽値 CHECK も対象とする。
 */
class RuntimeStageMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TOKEN = "a".repeat(32);
    private static final String TENANT = "tenant";
    private static final String WORKSPACE = "workspace";
    private static final String PROCESS_SUFFIX = ":process";

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedSchemaJdbcTemplate jdbc;
    private TransactionTemplate tx;
    private JdbcManagedSessionStore sessionStore;
    private JdbcRuntimeBindingRepository bindingRepo;
    private JdbcRuntimeSessionRepository runtimeSessionRepo;
    private JdbcToolExecutionRepository executionRepo;
    private JdbcRuntimeStageStore stageStore;
    private String session;
    private String bindingId;
    private String runtimeSessionId;
    private long writerGeneration;

    // 【補足】各テストの準備:
    // 1. テスト専用 DB を作成しスキーマ初期化。ステージストアは stagedBytesWatermark=512（起床の閾値）, stagedBytesHardCap=1024（ハード上限）で作る。
    // 2. セッション行を作り、ライター取得 → 最初のジャーナル commit（genesis）。
    // 3. ランタイムのバインディング（実行環境の割り当て）とランタイムセッションを READY 状態で用意する。
    // バインディングのシークレットは AES-GCM で暗号化して保存される（テストではゼロ鍵）。
    @BeforeEach
    void setUp() throws Exception {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        tx = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        sessionStore = VerificationFixtures.managedSessionStore(jdbc);
        bindingRepo = new JdbcRuntimeBindingRepository(
                database.source(), new AesGcmSecretProtector("test", new byte[32]));
        runtimeSessionRepo = new JdbcRuntimeSessionRepository(database.source());
        executionRepo = new JdbcToolExecutionRepository(database.source());
        stageStore = new JdbcRuntimeStageStore(jdbc, 512L, 1_024L);

        session = "sess-" + UUID.randomUUID();
        runtimeSessionId = "rts-" + UUID.randomUUID();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                + " gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)",
                TENANT, session);
        acquireWriter();
        commitGenesis();
        seedReadyBindingAndSession();
    }

    @org.junit.jupiter.api.AfterEach
    void tearDown() throws Exception {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】一連の正常系を 1 トランザクションで処理できることの確認:
    // 1. プラーの担当は 1 つだけ（broker-2 は取れない）。
    // 2. ライターを封印（起床保留なし）した状態で、出力 1 件 + 終了（terminal）1 件をステージ。
    //    → コミット成功、2 まで記録、実行行（ma_tool_execution 相当）が success で確定、起床フラグが立つ。
    // 3. 同じ deliverySeq の再送は何も変えない（冪等）。
    // 4. リソースは本文 PUBLISHED / マニフェスト REFERENCED、ステージからの参照は 3 件。
    // 5. ライターを再取得してステージを読み、acknowledge すると一覧も参照も 0 件になる。
    @Test
    void stagesResourcesRowsWakeAndSettlementInOneMySqlTransaction() {
        String callId = "call-my-1";
        seedPreparedProcess(callId);
        PullerClaim claim = stageStore.claimBindingPuller(
                bindingId, 1L, "broker-1", Duration.ofSeconds(30));
        assertThat(claim).isNotNull();
        assertThat(stageStore.claimBindingPuller(
                bindingId, 1L, "broker-2", Duration.ofSeconds(30))).isNull();

        sealWriter(new WakeStamp(1, false, System.currentTimeMillis() + 3_600_000L));
        assertThat(headInt("is_wake_pending")).isZero();

        StageOutcome outcome = stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(outputEntry(callId, 1L, "my-seg-1", "my-page-1", "my-man-1", "hello\n"),
                        terminalEntry(callId, 2L, "my-man-2", "success", false))));
        assertThat(outcome.committed()).isTrue();
        assertThat(outcome.stagedThrough()).isEqualTo(2L);
        assertThat(outcome.terminalSettled()).isTrue();
        assertThat(outcome.wakeMarked()).isTrue();

        // A replay of the same (executionCallId, deliverySeq) changes nothing.
        // 同じ (executionCallId, deliverySeq) を再送しても何も変わらない。
        assertThat(stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(outputEntry(callId, 1L, "my-seg-1", "my-page-1", "my-man-1", "hello\n"),
                        terminalEntry(callId, 2L, "my-man-2", "success", false)))).committed()).isTrue();
        assertThat(stageStore.highestStagedSequence(callId)).isEqualTo(2L);

        assertThat(jdbc.queryForObject(
                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, TENANT, session, "my-seg-1")).isEqualTo("PUBLISHED");
        assertThat(jdbc.queryForObject(
                "SELECT state FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                String.class, TENANT, session, "my-man-1")).isEqualTo("REFERENCED");
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'RUNTIME_STAGE'", Integer.class, TENANT, session)).isEqualTo(3);
        assertThat(executionRepo.findByExecutionCallId(callId + PROCESS_SUFFIX).getExecutionStatus())
                .isEqualTo("success");
        assertThat(headInt("is_wake_pending")).isEqualTo(1);

        acquireWriter();
        assertThat(stageStore.listStagedDeliveries(TENANT, session, "writer", writerGeneration))
                .hasSize(2);
        stageStore.acknowledgeStagedDeliveries(
                TENANT, session, "writer", writerGeneration, callId, 2L);
        assertThat(stageStore.listStagedDeliveries(TENANT, session, "writer", writerGeneration))
                .isEmpty();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'RUNTIME_STAGE'", Integer.class, TENANT, session)).isZero();
    }

    // 【補足】起床フラグが「誤って消されない」ことの確認:
    // - 封印時に「保留中の起床なし」と申告しても、ステージに未処理分があれば is_wake_pending は 1 のままで、再試行時刻も「今」に保たれる。
    // - 起床復旧ストア（JdbcWakeRecoveryStore）から見ても保留入力ありで、recordPending(false) で消そうとしても拒否される。
    // - ライターが acknowledge で取り込み切った後の封印でようやく 0 になる。
    // これが崩れると、ツール出力が取り込まれずにセッションが眠ったままになる。
    @Test
    void fencesSealAndRecordPendingThenClearsOnceDrainedOnMySql() {
        String callId = "call-my-fence";
        seedPreparedProcess(callId);
        PullerClaim claim = stageStore.claimBindingPuller(
                bindingId, 1L, "broker-1", Duration.ofSeconds(30));
        stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(terminalEntry(callId, 1L, "my-fence-man", "success", false))));

        // The detach->seal window: a stamp that claims no pending wake must not
        // clear the staged one, and must keep the retry due now.
        // 切断から封印までの間。保留中の起床なしと示す印でステージング済みの起床を消してはならず、
        // 再試行の期限も現在時刻のままにする。
        long future = System.currentTimeMillis() + 3_600_000L;
        sealWriter(new WakeStamp(1, false, future));
        assertThat(headInt("is_wake_pending")).isEqualTo(1);
        assertThat(headLong("wake_retry_at")).isLessThanOrEqualTo(System.currentTimeMillis() + 5_000L);

        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = NULL WHERE session_id = ?",
                session);
        JdbcWakeRecoveryStore wakeStore = new JdbcWakeRecoveryStore(jdbc);
        var candidates = wakeStore.findPending(WORKSPACE, 8);
        assertThat(candidates).hasSize(1);
        assertThat(wakeStore.hasPendingInput(candidates.getFirst())).isEqualTo(Optional.of(true));
        assertThat(wakeStore.recordPending(candidates.getFirst(), false)).isFalse();
        assertThat(headInt("is_wake_pending")).isEqualTo(1);

        acquireWriter();
        stageStore.acknowledgeStagedDeliveries(
                TENANT, session, "writer", writerGeneration, callId, 1L);
        sealWriter(new WakeStamp(1, false, future));
        assertThat(headInt("is_wake_pending")).isZero();
    }

    // 【補足】ステージ容量の制御:
    // 1. 550 バイトの出力で起床閾値（512）を超え、起床フラグが立つ。
    // 2. さらに 550 バイト + 小さな出力を送ると、合計がハード上限（1024）を超えるため seq 2 までで止まり hardCapReached=true。
    // 3. それでも終了（terminal）イベントのための枠は予約されているので、seq 3 の終了は受け付けられ、実行は cancelled で確定する。
    // → 出力が溢れても「終わった」という事実は必ず記録できる設計。
    @Test
    void enforcesTheWatermarkHardCapAndReservedTerminalSlotOnMySql() {
        String callId = "call-my-cap";
        seedPreparedProcess(callId);
        PullerClaim claim = stageStore.claimBindingPuller(
                bindingId, 1L, "broker-1", Duration.ofSeconds(30));
        sealWriter(new WakeStamp(1, false, System.currentTimeMillis() + 3_600_000L));

        String payload = "x".repeat(550);
        assertThat(stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(outputEntry(callId, 1L, "cap-s1", "cap-p1", "cap-m1", payload))))
                .wakeMarked()).isTrue();
        assertThat(headInt("is_wake_pending")).isEqualTo(1);

        StageOutcome capped = stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(outputEntry(callId, 2L, "cap-s2", "cap-p2", "cap-m2", payload),
                        outputEntry(callId, 3L, "cap-s3", "cap-p3", "cap-m3", "blocked\n"))));
        assertThat(capped.stagedThrough()).isEqualTo(2L);
        assertThat(capped.hardCapReached()).isTrue();
        assertThat(stageStore.isSessionAtHardCap(TENANT, session)).isTrue();

        StageOutcome terminal = stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(terminalEntry(callId, 3L, "cap-term", "cancelled", true))));
        assertThat(terminal.stagedThrough()).isEqualTo(3L);
        assertThat(terminal.terminalSettled()).isTrue();
        assertThat(executionRepo.findByExecutionCallId(callId + PROCESS_SUFFIX).getExecutionStatus())
                .isEqualTo("cancelled");
    }

    // 【補足】セッションの廃止（retire）でステージの行と参照が全部消えること、その後に遅れて届いた終了バッチは
    // ステージし直さずに実行行だけを確定（error）させることを確認する。
    // deleteOwnerBatch は 1 回 10 件ずつ削除し、まだ残っていれば true を返すので、while で空になるまで回す。
    @Test
    void retirementClearsStagedRowsAndRefsOnMySql() {
        String callId = "call-my-retire";
        seedPreparedProcess(callId);
        PullerClaim claim = stageStore.claimBindingPuller(
                bindingId, 1L, "broker-1", Duration.ofSeconds(30));
        stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(outputEntry(callId, 1L, "ret-s1", "ret-p1", "ret-m1", "retire\n"))));

        sealWriter(new WakeStamp(1, true, System.currentTimeMillis() + 60_000L));
        String opKey = "op-gc-" + UUID.randomUUID();
        tx.executeWithoutResult(status ->
                ToolPublicationRetentionStore.retire(jdbc, TENANT, session, opKey));
        assertThat(headInt("is_wake_pending")).isZero();
        while (Boolean.TRUE.equals(tx.execute(status ->
                ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, TENANT, session, 10)))) {
            /* drain every owner batch （すべての所有者のバッチを処理し切る。） */
        }
        String scope = ManagedSessionStore.sessionScopeKey(TENANT, session);
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_runtime_stage WHERE runtime_session_key = ?",
                Integer.class, scope)).isZero();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ?"
                        + " AND owner_kind = 'RUNTIME_STAGE'", Integer.class, TENANT, session)).isZero();

        // A trailing batch after retirement settles the row without re-staging.
        // 廃止後に遅れて届いたバッチはステージングし直さず行を確定する。
        StageOutcome trailing = stageStore.stageBatch(new StageBatchRequest(
                claim, TENANT, WORKSPACE, session, callId,
                List.of(terminalEntry(callId, 2L, "ret-m2", "error", false))));
        assertThat(trailing.terminalSettled()).isTrue();
        assertThat(jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_runtime_stage WHERE runtime_session_key = ?",
                Integer.class, scope)).isZero();
        assertThat(executionRepo.findByExecutionCallId(callId + PROCESS_SUFFIX).getExecutionStatus())
                .isEqualTo("error");
    }

    // 【補足】ライターを（再）取得し、新しい世代番号を保存する。
    private void acquireWriter() {
        writerGeneration = tx.execute(status -> sessionStore.acquireWriter(
                TENANT, session, TOKEN, new AcquireWriterRequest(WORKSPACE, "writer", 60_000L)))
                .writerGeneration();
    }

    // 【補足】ライターを封印する。WakeStamp は（版数, 保留中の起床があるか, 再試行時刻）を申告する情報。
    private void sealWriter(WakeStamp wake) {
        tx.execute(status -> sessionStore.sealWriter(TENANT, session, TOKEN,
                new SealWriterRequest(WORKSPACE, "writer", writerGeneration, wake)));
    }

    // 【補足】最初のジャーナル commit を JSON から CommitTransactionRequest に変換して実行する
    // （本番の HTTP リクエスト経路と同じく Jackson でデシリアライズする形）。
    private void commitGenesis() throws Exception {
        String records = "{\"subtype\":\"session_execution_engine\"}\n"
                + "{\"subtype\":\"managed_session_header_v1\"}\n";
        String digest = DigestUtils.sha256Hex(records.getBytes(StandardCharsets.UTF_8));
        var node = JSON.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", "writer")
                .put("writerGeneration", writerGeneration)
                .put("expectedJournalRevision", 0)
                .put("expectedCommittedSequence", 0)
                .put("transactionId", "genesis")
                .put("operation", "session.create")
                .put("commandId", "genesis")
                .put("contentDigest", digest)
                .put("firstSequence", 0)
                .put("lastSequence", 0)
                .put("eventCount", 0)
                .put("activationEpoch", 0)
                .put("recordCount", 2)
                .put("recordDigest", digest)
                .put("recordBytesBase64",
                        Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)));
        var request = JSON.treeToValue(node, CommitTransactionRequest.class);
        tx.execute(status -> sessionStore.commit(TENANT, session, TOKEN, request));
    }

    // 【補足】ランタイムバインディングを作成 → 操作権を claim → READY に CAS 更新 → 操作権を解放し、
    // 続いてランタイムセッションを ACQUIRING で登録して READY に更新する。ステージ処理が前提とする「実行環境が使える」状態を作る。
    private void seedReadyBindingAndSession() {
        RuntimeScope scope = new RuntimeScope(TENANT, WORKSPACE, "1", "/workspace",
                "sha256:" + "1".repeat(64), "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, "harness");
        bindingId = bindingRepo.findOrCreate(request).getBindingId();
        RuntimeBindingRecord claimed = bindingRepo.claimOperation(
                bindingId, "owner-1", Duration.ofSeconds(60));
        Instant now = Instant.now();
        RuntimeLease lease = new RuntimeLease(
                "inst-1", URI.create("http://127.0.0.1:9999"), "tok-1", "lease-1", 1L); // 実際には接続しないダミーのインスタンス URL
        bindingRepo.compareAndSet(claimed,
                claimed.withState(RuntimeBindingRecord.State.READY, lease, now));
        bindingRepo.releaseOperation(bindingId, "owner-1", claimed.getOperationGeneration());
        RuntimeSession runtimeSession = new RuntimeSession(
                session, runtimeSessionId, "bootstrap", scope);
        RuntimeSessionRecord acquiring = bindingRepo.admitSession(runtimeSessionRepo,
                new RuntimeSessionRecord(runtimeSession, bindingId, 1L,
                        RuntimeSessionRecord.State.ACQUIRING, 0L, now));
        runtimeSessionRepo.compareAndSet(acquiring,
                acquiring.withState(RuntimeSessionRecord.State.READY, now));
    }

    // 【補足】シェル実行（kind=shell）のツール実行行を PREPARED 状態で登録する。ID には ":process" 接尾辞を付ける。
    private void seedPreparedProcess(String executionCallId) {
        String digest = "sha256:" + "2".repeat(64);
        ToolExecutionRecord candidate = new ToolExecutionRecord(
                executionCallId + PROCESS_SUFFIX, "idem-" + executionCallId, bindingId, 1L,
                session, runtimeSessionId, "turn-1", "tool-1", digest,
                Map.of("sessionId", runtimeSessionId, "promptId", "turn-1", "callId", "tool-1",
                        "argsDigest", digest, "processOf", executionCallId, "kind", "shell"),
                ToolExecutionRecord.State.PREPARED, null, null,
                0L, false, null, null, 0L, 0L, null);
        bindingRepo.admitExecution(runtimeSessionRepo, executionRepo, candidate);
    }

    // 【補足】ツール出力 1 件分のステージ要素（本文セグメント・ページ・マニフェストの 3 リソース）を組み立てる。
    private static Map<String, Object> outputEntry(
            String callId, long seq, String segId, String pageId, String manId, String content) {
        byte[] segment = content.getBytes(StandardCharsets.UTF_8);
        byte[] page = ("{\"page\":\"" + pageId + "\"}").getBytes(StandardCharsets.UTF_8);
        byte[] manifest = ("{\"manifest\":\"" + manId + "\",\"revision\":" + seq + "}")
                .getBytes(StandardCharsets.UTF_8);
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("schemaVersion", 1);
        entry.put("kind", "output");
        entry.put("executionCallId", callId);
        entry.put("deliverySeq", seq);
        entry.put("manifestRef", ref(manId, "managed-tool-result-manifest", manifest));
        entry.put("manifestRevision", seq);
        entry.put("resources", List.of(
                resource(segId, "managed-tool-result-content", segment),
                resource(pageId, "managed-tool-result-page", page),
                resource(manId, "managed-tool-result-manifest", manifest)));
        return entry;
    }

    // 【補足】ツール実行の終了を表すステージ要素（封印済みマニフェスト 1 リソース + 終了状態）を組み立てる。
    private static Map<String, Object> terminalEntry(
            String callId, long seq, String manId, String executionStatus, boolean stopRequested) {
        byte[] manifest = ("{\"manifest\":\"" + manId + "\",\"sealed\":true}")
                .getBytes(StandardCharsets.UTF_8);
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("schemaVersion", 1);
        entry.put("kind", "terminal");
        entry.put("executionCallId", callId);
        entry.put("deliverySeq", seq);
        entry.put("outcome", stopRequested ? "stop_requested" : "exited");
        entry.put("executionStatus", executionStatus);
        entry.put("stopRequested", stopRequested);
        entry.put("evidence", Map.of("exitCode", 0));
        entry.put("manifestRef", ref(manId, "managed-tool-result-manifest", manifest));
        entry.put("envelope", Map.of("protocol", "managed-tool-result/1"));
        entry.put("resources", List.of(resource(manId, "managed-tool-result-manifest", manifest)));
        return entry;
    }

    // 【補足】リソース参照（ID・種類・長さ・SHA-256）を作る。
    private static Map<String, Object> ref(String id, String kind, byte[] bytes) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("resourceId", id);
        map.put("kind", kind);
        map.put("schemaVersion", 1);
        map.put("byteLength", (long) bytes.length);
        map.put("digest", DigestUtils.sha256Hex(bytes));
        return map;
    }

    // 【補足】リソース参照に本体（Base64）を添えた要素を作る。
    private static Map<String, Object> resource(String id, String kind, byte[] bytes) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("ref", ref(id, kind, bytes));
        map.put("bytesBase64", Base64.getEncoder().encodeToString(bytes));
        return map;
    }

    // 【補足】ma_session_head の指定列を読む（NULL は 0 扱い）。列名を文字列連結しているがテスト内の固定値のみ。
    private int headInt(String column) {
        Integer value = jdbc.queryForObject(
                "SELECT " + column + " FROM ma_session_head WHERE session_id = ?",
                Integer.class, session);
        return value == null ? 0 : value;
    }

    private long headLong(String column) {
        Long value = jdbc.queryForObject(
                "SELECT " + column + " FROM ma_session_head WHERE session_id = ?",
                Long.class, session);
        return value == null ? 0L : value;
    }
}
