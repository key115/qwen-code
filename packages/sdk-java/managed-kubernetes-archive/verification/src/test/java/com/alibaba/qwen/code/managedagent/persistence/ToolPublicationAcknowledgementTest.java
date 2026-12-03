package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.COMMIT_MARKER;
import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: CSI ワーカーの「受領確認（ACK: acknowledgement）」の根拠となる権限・証跡の検証を確認するテスト。
// 対象は ToolPublicationAdmissionStore.verifyOriginalAcknowledgement() / lockOriginalAcknowledgement() と、
// それを使って ACK を送る WorkspaceCsiWorkerAckStore（コーディネーター）。
// 【補足】用語:
// - ツール公開（tool publication）: ツール実行（例: シェルコマンド）の出力を、セグメント・ページ・マニフェストとして
//   ストレージに公開し、セッションのジャーナル（履歴）に受領記録（tool.receipt）としてコミットする仕組み。
// - original: 退役対象である「元の」ランタイム・セッション・書き込み者のこと。
// - ACK: 退役中に、元のワーカーへ「この結果は受け取って記録済み」と伝える最終通知。誤った根拠で送ると
//   未記録の結果が失われる恐れがあるため、DB 上の実際の権限を厳密に再検証する。
// 【補足】検証は 2 段階: (1) verify〜: トランザクション外でオブジェクトストレージも読み、全証跡を検証して
// 不変の bundle を作る。(2) lock〜: 最終トランザクション内で、オブジェクト I/O をせずに DB 上の権限だけを再確認する。
// dataSource() は MySQL 版（ToolPublicationAcknowledgementMySqlIT）で上書きされる。
class ToolPublicationAcknowledgementTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String WRITER_TOKEN = "a".repeat(32);
    private static final String PRODUCER_TOKEN = Base64.getUrlEncoder().withoutPadding().encodeToString(new byte[32]);
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private JdbcManagedSessionStore sessions;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository runtimeSessions;
    private JdbcToolExecutionRepository executions;
    private ToolPublicationStore grants;
    private ToolPublicationDataStore data;
    private ToolPublicationAdmissionStore admissions;
    private WorkspaceCsiReservationStore csi;
    private WorkspaceCsiRegistration registration;
    private WorkspaceCsiReservationStore.Reservation reservation;
    private RuntimeBindingRecord runtime;
    private RuntimeSessionRecord runtimeSession;
    private ToolExecutionRecord execution;
    private ObjectNode binding;
    private long revision;
    private long sequence;
    private String commitDigest;
    private int objectReads;
    private String retirementId;
    // 【補足】オブジェクト読み取り中に割り込ませる処理（検証中にデータが変わるケースの再現用）。
    private Runnable duringObjectRead = () -> {};

    // 【補足】既定は H2（MySQL 互換、ロック待ちタイムアウト 10 秒）。MySQL 版のサブクラスが上書きする。
    protected javax.sql.DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:ack-authority-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        return source;
    }

    // 【補足】「元のワーカーがツール実行を終え、その結果が受領記録としてコミット済みで、ストレージは退役中」という状態を作る。手順:
    // 1. スキーマ初期化、インメモリのオブジェクトストア、各ストア/リポジトリを用意する。
    // 2. CSI ストレージを登録・予約し、ランタイム binding を attestation で稼働状態にし、ランタイムセッションを READY にする。
    // 3. ツール公開の binding（どのセッション・実行・書き込み者・キャプチャに属するか）と、引数・チェックポイントのリソースを組み立てる。
    // 4. ツール実行を受け付け（admitExecution）、書き込み権を取得し、ジャーナルに session.create と tool.dispatch をコミットする。
    // 5. 公開枠を予約（reserve）し、dispatch を認可し、ストレージの退役を開始（DRAINING）する。
    // 6. finishAndCommitOriginalReceipt() で出力を公開し、受領記録をコミットする。
    @BeforeEach
    void prepareOriginalPublicApiAuthority() {
        var source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        var objects = new HashMap<String, byte[]>();
        // 【補足】メモリ上の Map を使う簡易オブジェクトストア（OSS の代わり）。書き込み・読み取りが
        // トランザクション外で行われることを毎回 assert し、読み取り回数（objectReads）を数える。
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            public void putIfAbsent(String key, byte[] value) {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                objects.putIfAbsent(key, value.clone());
            }
            public InputStream open(String key) {
                assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                objectReads++;
                duringObjectRead.run();
                return new ByteArrayInputStream(objects.get(key));
            }
            public void validateConfiguration() { }
        };
        sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc,
                new JdbcManagedExtensionRecordStore(jdbc), null, null, null, bucket, null, null,
                com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy.unbound(), null);
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("fixture", new byte[32]));
        runtimeSessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
        csi = new WorkspaceCsiReservationStore(jdbc, manager, JSON);
        registration = WorkspaceCsiReservationStoreTest.registration("tenant-1", "storage", "backend", "handle", 1);
        csi.register(registration);
        var scope = new RuntimeScope("tenant-1", "workspace-1", "1", "/workspace", "sha256:" + "a".repeat(64), "workspace");
        runtime = bindings.claimOperation(bindings.findOrCreate(new RuntimeProvisionRequest(scope, null,
                "kubernetes-workspace", registration.storageId())).getBindingId(), "fixture", Duration.ofMinutes(5));
        reservation = csi.reserve(registration, bindings, runtime, UUID.randomUUID().toString());
        var seed = runtime.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        // This component fixture qualifies SQL authorities, not trusted Pod provenance or a durable ACK.
        // このコンポーネントテストのデータで検証するのは SQL 側の権限の根拠である。
        // Pod の出所が信頼できることや、ACK が永続化されたことまでは証明しない。
        runtime = bindings.compareAndSet(runtime, runtime.withAttestation(lease,
                new RuntimeResourceHandle("kubernetes-workspace", 1, Map.of("fixture", "sql-only")), Instant.now(), Instant.now()));
        var acquiring = bindings.admitSession(runtimeSessions, new RuntimeSessionRecord(new RuntimeSession(
                "session-1", "runtime-1", "bootstrap", scope), runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        runtimeSession = runtimeSessions.compareAndSet(acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        grants = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(2048, 16 * 1024 * 1024, 16 * 1024 * 1024, 10));
        data = new ToolPublicationDataStore(jdbc, manager, grants, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30),
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
        admissions = new ToolPublicationAdmissionStore(jdbc, manager, sessions, data);
        binding = JSON.createObjectNode().put("publication", ToolPublicationContract.PROTOCOL).put("publicationId", "pub-1")
                .put("turnId", "harness-turn").put("executionCallId", "execution-1").put("modelCallId", "model-1")
                .put("runtimeBindingId", runtime.getBindingId()).put("bindingGeneration", Long.toString(runtime.getGeneration()))
                .put("captureId", "capture-1").put("revision", 1).put("captureScope", "process_pipes")
                .put("capturePolicy", "complete_required").put("writerId", "writer-1").put("writerGeneration", 1)
                .put("activationId", "activation-1").put("activationEpoch", 1).put("intentSequence", 2);
        binding.set("sessionKey", JSON.createObjectNode().put("tenantId", "tenant-1").put("workspaceId", "workspace-1").put("sessionId", "session-1"));
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf abc\"}}";
        binding.put("requestDigest", "sha256:" + digest(payload.getBytes(StandardCharsets.UTF_8)));
        binding.set("reference", JSON.createObjectNode().put("sessionId", "runtime-1").put("promptId", "runtime-prompt")
                .put("callId", "call-1").put("argsDigest", "sha256:" + digest("{\"command\":\"printf abc\"}".getBytes(StandardCharsets.UTF_8))));
        ObjectNode args = JSON.createObjectNode().put("harnessSessionId", "session-1").put("runtimeSessionId", "runtime-1").put("payloadJson", payload);
        binding.set("argsRef", ref("args-1", "managed-tool-input", args));
        ObjectNode checkpoint = JSON.createObjectNode();
        checkpoint.set("identity", JSON.createObjectNode().put("schemaVersion", 1).put("engine", "managed")
                .put("turnId", "harness-turn").put("promptId", "runtime-prompt").put("activationId", "activation-1")
                .put("coveredSequence", 2).set("sessionKey", key()));
        checkpoint.set("continuation", JSON.createObjectNode().put("phase", "await_runtime"));
        checkpoint.set("tools", JSON.createObjectNode().set("items", JSON.createArrayNode().add(JSON.createObjectNode()
                .put("executionCallId", "execution-1").put("functionCallId", "model-1").put("toolName", "run_shell_command")
                .put("state", "in_progress").put("outcomeSource", "runtime")
                .put("inputDigest", binding.path("reference").path("argsDigest").asText().substring(7)))));
        binding.set("checkpointRef", ref("checkpoint-1", "managed-checkpoint", checkpoint));
        var reference = new HashMap<String, Object>();
        for (String field : List.of("sessionId", "promptId", "callId", "argsDigest")) {
            reference.put(field, binding.path("reference").path(field).asText());
        }
        reference.put("dispatchMode", "deferred_v3");
        reference.put("publicationId", "pub-1");
        reference.put("payloadDigest", binding.path("requestDigest").asText());
        execution = bindings.admitExecution(runtimeSessions, executions, ToolExecutionRecord.prepared("execution-1", "idempotency-1",
                runtime.getBindingId(), runtime.getGeneration(), "session-1", "runtime-1", "runtime-prompt", "call-1",
                binding.path("requestDigest").asText(), reference));
        tx().executeWithoutResult(status -> sessions.acquireWriter("tenant-1", "session-1", WRITER_TOKEN,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer-1", 300000L)));
        append("session.create", "{}\n{}\n", 0, List.of(), null);
        ObjectNode activation = JSON.createObjectNode().put("activationId", "activation-1").put("epoch", 1).put("phase", "active")
                .put("expiresAt", System.currentTimeMillis() + 300000);
        ObjectNode intent = JSON.createObjectNode().put("executionCallId", "execution-1").put("outcomeSource", "runtime");
        intent.set("argsRef", binding.path("argsRef"));
        append("tool.dispatch", event(1, "activation.changed", activation) + event(2, "tool.intent", intent) + COMMIT_MARKER, 2,
                List.of(resource(binding.path("argsRef"), args), resource(binding.path("checkpointRef"), checkpoint)), "checkpoint-1");
        ObjectNode reserve = JSON.createObjectNode().put("publication", ToolPublicationContract.PROTOCOL).put("operation", "reserve").put("captureBytes", 1024);
        reserve.set("sessionKey", key());
        reserve.set("owner", JSON.createObjectNode().put("writerId", "writer-1").put("writerGeneration", 1));
        reserve.set("binding", binding);
        grants.apply(reserve, WRITER_TOKEN, PRODUCER_TOKEN);
        var claim = executions.claimDispatch("execution-1", "dispatcher", Duration.ofMinutes(3));
        execution = bindings.authorizeDispatch(runtimeSessions, executions, claim, "dispatcher", claim.getDispatchGeneration());
        retirementId = UUID.randomUUID().toString();
        csi.beginRetirement(registration, bindings, runtime, reservation, retirementId);
        finishAndCommitOriginalReceipt();
    }

    // 【補足】検証内容: verify で作った bundle を、呼び出し側が書き換えても（executionStatus や historyRevision を改変）、
    // lock の段階では bundle の値を信用せず DB 上の実際の権限で再検証し、オブジェクトストレージを読まない（読み取り回数が増えない）こと。
    // 結果のツール実行は SETTLED、受領記録の historyRevision は実際の値のまま。ストレージは DRAINING のまま。
    // 【推測】bundle.receipt() の historyRevision を 999 に変えても sequence と等しいことを確認しており、
    // receipt() は防御的コピーを返しているように見える。
    @Test
    void immutableBundleRevalidatesActualAuthorityWithoutObjectIoInsideFinalTransaction() {
        var bundle = admissions.verifyOriginalAcknowledgement(execution);
        assertThat(objectReads).isPositive();
        assertThat(bundle.captureIdentity().path("sessionId").asText()).isEqualTo("session-1");
        assertThat(bundle.captureIdentity().path("turnId").asText()).isEqualTo("harness-turn");
        assertThat(bundle.finished().path("binding").path("reference").path("promptId").asText()).isEqualTo("runtime-prompt");
        ((ObjectNode) bundle.finished().path("result")).put("executionStatus", "not_started");
        ((ObjectNode) bundle.receipt()).put("historyRevision", 999);
        int reads = objectReads;
        ToolExecutionRecord actual = tx().execute(status -> admissions.lockOriginalAcknowledgement(bundle));
        assertThat(actual.getExecutionCallId()).isEqualTo(execution.getExecutionCallId());
        assertThat(actual.getState()).isEqualTo(ToolExecutionRecord.State.SETTLED);
        assertThat(objectReads).isEqualTo(reads);
        assertThat(bundle.receipt().path("historyRevision").longValue()).isEqualTo(sequence);
        assertThat(csi.inspect(registration).phase()).isEqualTo("DRAINING");
    }

    // 【補足】検証内容: 既存トランザクション内での verify、別 DataSource のトランザクションマネージャーを持つストア、
    // トランザクション外での lock は、いずれもオブジェクト I/O の前に IllegalArgumentException で拒否されること。
    @Test
    void ambientAndMismatchedManagersRefuseBeforeResourceIo() {
        int reads = objectReads;
        assertThatThrownBy(() -> tx().execute(status -> admissions.verifyOriginalAcknowledgement(execution))).isInstanceOf(IllegalArgumentException.class);
        assertThat(objectReads).isEqualTo(reads);
        var other = new JdbcDataSource();
        other.setURL("jdbc:h2:mem:other-" + UUID.randomUUID());
        var wrong = new ToolPublicationAdmissionStore(jdbc, new DataSourceTransactionManager(other), sessions, data);
        assertThat(wrong.usesDataSource(jdbc.getDataSource())).isFalse();
        assertThatThrownBy(() -> wrong.verifyOriginalAcknowledgement(execution)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> admissions.lockOriginalAcknowledgement(admissions.verifyOriginalAcknowledgement(execution)))
                .isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】検証内容: verify の後、lock の前に次のいずれかの変化が起きたら lock は失敗すること:
    // キャプチャの隔離（quarantine）/ オブジェクトの隔離 / シール済みマニフェストのハッシュ変化 / ジャーナルからの参照削除 /
    // 参照の所有者の変更 / 受領記録の通番変化 / 実行の認可マーカーの消去 / ジャーナル記録のダイジェスト変化。
    // X'6d616e69666573743a31' は "manifest:1" の 16 進表記（スロットキー）。
    @ParameterizedTest
    @ValueSource(strings = {"quarantine", "object", "seal", "reference", "reference-owner", "receipt", "marker", "journal"})
    void lateAuthorityChangesRefuse(String damage) {
        var bundle = admissions.verifyOriginalAcknowledgement(execution);
        switch (damage) {
            case "quarantine" -> jdbc.update("UPDATE ma_output_capture SET is_quarantined = TRUE");
            case "object" -> jdbc.update("UPDATE ma_resource SET capture_state = 'QUARANTINED' WHERE slot_key = X'6d616e69666573743a31'");
            case "seal" -> jdbc.update("UPDATE ma_output_capture SET seal_manifest_sha256 = ?", "f".repeat(64));
            case "reference" -> jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'JOURNAL' AND journal_revision = ?", revision);
            case "reference-owner" -> jdbc.update("UPDATE ma_resource_ref SET owner_kind = 'SESSION_RECORD', owner_key = ?"
                    + " WHERE owner_kind = 'JOURNAL' AND journal_revision = ?", ManagedSchemaKeys.key("non-journal-owner"), revision);
            case "receipt" -> jdbc.update("UPDATE ma_output_capture SET receipt_sequence = 9");
            case "marker" -> jdbc.update("UPDATE ma_tool_execution SET authorized_binding_version = NULL, authorized_dispatch_generation = NULL");
            default -> jdbc.update("UPDATE ma_session_journal_tx SET record_digest = ? WHERE journal_revision = ?", "f".repeat(64), revision);
        }
        assertThatThrownBy(() -> tx().execute(status -> admissions.lockOriginalAcknowledgement(bundle))).isInstanceOf(RuntimeException.class);
        assertThat(csi.inspect(registration).phase()).isEqualTo("DRAINING");
    }

    // 【補足】検証内容: verify の後で元のランタイムセッションが RELEASING になったら、lock は失敗すること。
    @Test
    void releasedSessionAndOriginalWriterCannotAuthorizeAckTail() {
        var bundle = admissions.verifyOriginalAcknowledgement(execution);
        runtimeSessions.compareAndSet(runtimeSession, runtimeSession.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        assertThatThrownBy(() -> tx().execute(status -> admissions.lockOriginalAcknowledgement(bundle)))
                .hasMessageContaining("Original Runtime Session");
    }

    // 【補足】検証内容: verify（事前確認）の後で元の書き込み者がシールされたら、lock は失敗すること。
    @Test
    void originalWriterSealRefusesAfterPreflight() {
        var bundle = admissions.verifyOriginalAcknowledgement(execution);
        tx().executeWithoutResult(status -> sessions.sealWriter("tenant-1", "session-1", WRITER_TOKEN,
                new ManagedSessionStoreModels.SealWriterRequest("workspace-1", "writer-1", 1)));
        assertThatThrownBy(() -> tx().execute(status -> admissions.lockOriginalAcknowledgement(bundle)))
                .hasMessageContaining("Original Session owner");
    }

    // 【補足】検証内容: 保存された結果の生バイトで 0.5 を 0.50000000000000000001 に変える（double に丸めると同じ値になる）改変は、
    // ダイジェストを更新しても「元の完全なブローカー結果」と一致しないとして拒否されること。JSON を数値として比較せず、生バイトで比較する設計の確認。
    // X'7465726d696e616c' は "terminal" の 16 進表記。
    @Test
    void rawPrecisionDifferenceCannotBeRoundedIntoOriginalResult() {
        var object = jdbc.queryForMap("SELECT inline_bytes FROM ma_resource WHERE slot_key = X'7465726d696e616c'");
        String original = new String((byte[]) object.get("inline_bytes"), StandardCharsets.UTF_8);
        byte[] changed = original.replace("\"score\":0.5", "\"score\":0.50000000000000000001").getBytes(StandardCharsets.UTF_8);
        assertThat(changed).isNotEqualTo((byte[]) object.get("inline_bytes"));
        jdbc.update("UPDATE ma_resource SET inline_bytes = ?, byte_length = ?, sha256 = ? WHERE slot_key = X'7465726d696e616c'",
                changed, changed.length, digest(changed));
        assertThatThrownBy(() -> admissions.verifyOriginalAcknowledgement(execution)).hasMessageContaining("Original complete Broker result");
    }

    // 【補足】検証内容: リソース検証中（オブジェクト読み取り中）にカタログ行が変わったら、検証済みとして記録せず失敗すること。
    @Test
    void changedCatalogDuringResourceVerificationCannotBeRecordedAsVerified() {
        duringObjectRead = () -> jdbc.update("UPDATE ma_resource SET operation_id = 'changed' WHERE slot_key = X'6d616e69666573743a31'");
        assertThatThrownBy(() -> admissions.verifyOriginalAcknowledgement(execution))
                .hasMessageContaining("changed during verification");
    }

    // 【補足】検証内容: ジャーナルの受領記録の生バイトに不正な UTF-8（0xFF）を混ぜ、ダイジェストを合わせて更新しても、
    // 「UTF-8 ではない」として拒否されること。
    @Test
    void invalidRawReceiptUtf8RefusesEvenWithUpdatedByteDigest() {
        var row = jdbc.queryForMap("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = ?", revision);
        byte[] valid = (byte[]) row.get("record_bytes");
        byte[] changed = (new String(valid, StandardCharsets.UTF_8).replace(COMMIT_MARKER, "{\"unknown\":\"?\"}\n"))
                .getBytes(StandardCharsets.UTF_8);
        for (int index = 0; index < changed.length; index++) {
            if (changed[index] == '?') {
                changed[index] = (byte) 0xff;
                break;
            }
        }
        jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ? WHERE journal_revision = ?",
                changed, changed.length, digest(changed), revision);
        assertThatThrownBy(() -> admissions.verifyOriginalAcknowledgement(execution)).hasMessageContaining("not UTF-8");
    }

    // 【補足】検証内容: 受領記録中の v / sequence / historyRevision を、32/64 ビットで桁あふれ（wrap）させると元の値と同じになる巨大な数に
    // 書き換えても、元の値として扱われず拒否されること（例: 2^64 + sequence は long に変換すると sequence に戻る）。
    @ParameterizedTest
    @ValueSource(strings = {"v", "sequence", "historyRevision"})
    void rawReceiptIntegerOverflowCannotWrapIntoOriginalFields(String field) {
        byte[] valid = (byte[]) jdbc.queryForMap("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = ?",
                revision).get("record_bytes");
        long original = "v".equals(field) ? 1 : sequence;
        String overflow = "v".equals(field) ? "4294967297" : java.math.BigInteger.ONE.shiftLeft(64).add(java.math.BigInteger.valueOf(sequence)).toString();
        byte[] changed = new String(valid, StandardCharsets.UTF_8).replace("\"" + field + "\":" + original,
                "\"" + field + "\":" + overflow).getBytes(StandardCharsets.UTF_8);
        assertThat(changed).isNotEqualTo(valid);
        jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ? WHERE journal_revision = ?",
                changed, changed.length, digest(changed), revision);
        assertThatThrownBy(() -> admissions.verifyOriginalAcknowledgement(execution)).hasMessageContaining("Original");
    }

    // 【補足】検証内容: ランタイムの出所（provenance）が信頼できない場合（旧形式 legacy の fixture、ハンドルなし null、
    // 旧世代 k1 形式の Pod 情報）、コーディネーターはワーカーへの RPC を一切行わず、ACK の作業記録も作らず失敗すること。
    @ParameterizedTest
    @ValueSource(strings = {"legacy", "null", "k1"})
    void coordinatorRefusesUntrustedProvenanceWithoutRpcOrAckWrite(String provenance) {
        if ("null".equals(provenance)) {
            jdbc.update("UPDATE ma_runtime_binding SET resource_handle_version = NULL, resource_handle_json = NULL");
        } else if ("k1".equals(provenance)) {
            jdbc.update("UPDATE ma_runtime_binding SET resource_handle_json = ?",
                    "{\"cluster\":\"cluster\",\"namespace\":\"runtime\",\"podName\":\"old-pod\",\"podUid\":\"legacy\"}");
        }
        RuntimeTransport transport = mock(RuntimeTransport.class);
        var coordinator = coordinator(transport);
        assertThatThrownBy(() -> coordinator.acknowledge(selector())).isInstanceOf(RuntimeException.class);
        verifyNoInteractions(transport);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation_work WHERE work_kind = 'CSI_WORKER_ACK'", Long.class)).isZero();
        assertThat(csi.inspect(registration).phase()).isEqualTo("DRAINING");
    }

    // 【補足】検証内容: 既存トランザクション内での acknowledge や、異なる DataSource を使う部品を組み合わせたコーディネーターの構築は、
    // RPC やオブジェクト読み取りの前に拒否されること。
    @Test
    void coordinatorRejectsAmbientAndDifferentDataSourceBeforeRpc() {
        RuntimeTransport transport = mock(RuntimeTransport.class);
        var coordinator = coordinator(transport);
        int reads = objectReads;
        assertThatThrownBy(() -> tx().execute(status -> coordinator.acknowledge(selector())))
                .hasMessageContaining("ambient transaction");
        assertThat(objectReads).isEqualTo(reads);
        var other = new JdbcDataSource();
        other.setURL("jdbc:h2:mem:ack-other-" + UUID.randomUUID());
        assertThatThrownBy(() -> new WorkspaceCsiWorkerAckStore(jdbc.getDataSource(), new DataSourceTransactionManager(other),
                bindings, runtimeSessions, executions, admissions, transport, Duration.ofSeconds(1)))
                .hasMessageContaining("one DataSource");
        assertThatThrownBy(() -> new WorkspaceCsiWorkerAckStore(jdbc.getDataSource(), manager,
                bindings, new JdbcRuntimeSessionRepository(other), executions, admissions, transport, Duration.ofSeconds(1)))
                .hasMessageContaining("one DataSource");
        verifyNoInteractions(transport);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation_work WHERE work_kind = 'CSI_WORKER_ACK'", Long.class)).isZero();
    }

    // 【補足】検証内容: FOR UPDATE でランタイムセッション・ツール実行を読むメソッドは、autoCommit=true（トランザクション外）なら拒否し、
    // トランザクション内では 10 秒のクエリタイムアウトを必ず設定すること。JDBC はモックで、SQL の中身ではなく呼び出しの形を確認する。
    @Test
    void nativeSessionAndExecutionLockReadsRequireTransactionAndPinTheirTimeout() throws Exception {
        var connection = mock(Connection.class);
        var statement = mock(PreparedStatement.class);
        var result = mock(ResultSet.class);
        when(connection.getAutoCommit()).thenReturn(true);
        assertThatThrownBy(() -> executions.findByExecutionCallIdForUpdate(connection, "execution-1"))
                .hasMessageContaining("active transaction");
        assertThatThrownBy(() -> runtimeSessions.findByIdForUpdate(connection, runtime.getRequest().getScope(), "runtime-1"))
                .hasMessageContaining("active transaction");
        verifyNoInteractions(statement);
        when(connection.getAutoCommit()).thenReturn(false);
        when(connection.prepareStatement(anyString())).thenReturn(statement);
        when(statement.executeQuery()).thenReturn(result);
        assertThat(runtimeSessions.findByIdForUpdate(connection, runtime.getRequest().getScope(), "runtime-1")).isNull();
        assertThat(executions.findByExecutionCallIdForUpdate(connection, "execution-1")).isNull();
        verify(statement, org.mockito.Mockito.times(2)).setQueryTimeout(10);
    }

    // 【補足】検証内容: セッションストアを注入する 3 か所（grants / data / admission）のどれか 1 つでも別 DB のものが混ざっていれば、
    // コーディネーターの構築時に "one DataSource" で拒否され、RPC・オブジェクト読み取り・ACK 記録は一切発生しないこと。
    @ParameterizedTest
    @ValueSource(strings = {"grants", "data", "admission"})
    void mismatchedSessionAuthorityAtEveryInjectionSiteRefusesBeforeRpcAndObjectReads(String component) {
        var other = new JdbcDataSource();
        other.setURL("jdbc:h2:mem:foreign-session-" + UUID.randomUUID());
        var foreignSessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(new ManagedSchemaJdbcTemplate(other));
        var selectedGrants = new ToolPublicationStore(jdbc, manager,
                "grants".equals(component) ? foreignSessions : sessions, executions, bindings,
                new ToolPublicationStore.Capacity(2048, 16 * 1024 * 1024, 16 * 1024 * 1024, 10));
        var objects = mock(ToolPublicationObjectStore.class);
        var selectedData = new ToolPublicationDataStore(jdbc, manager, selectedGrants,
                "data".equals(component) ? foreignSessions : sessions, objects,
                Duration.ofMinutes(2), Duration.ofSeconds(30),
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
        var selectedAdmission = new ToolPublicationAdmissionStore(jdbc, manager,
                "admission".equals(component) ? foreignSessions : sessions, selectedData);
        RuntimeTransport transport = mock(RuntimeTransport.class);
        int reads = objectReads;
        assertThat(selectedAdmission.usesDataSource(jdbc.getDataSource())).isFalse();
        assertThatThrownBy(() -> new WorkspaceCsiWorkerAckStore(jdbc.getDataSource(), manager,
                bindings, runtimeSessions, executions, selectedAdmission, transport, Duration.ofSeconds(1)))
                .hasMessageContaining("one DataSource");
        verifyNoInteractions(transport, objects);
        assertThat(objectReads).isEqualTo(reads);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation_work WHERE work_kind = 'CSI_WORKER_ACK'", Long.class)).isZero();
    }

    // 【補足】テスト用のコーディネーター（WorkspaceCsiWorkerAckStore）を作る。トランスポートはモックを渡す。
    private WorkspaceCsiWorkerAckStore coordinator(RuntimeTransport transport) {
        return new WorkspaceCsiWorkerAckStore(jdbc.getDataSource(), manager, bindings,
                runtimeSessions, executions, admissions, transport, Duration.ofSeconds(1));
    }

    // 【補足】ACK 対象を特定するセレクター（退役 ID・テナント・ワークスペース・セッション・公開 ID）。
    private WorkspaceCsiWorkerAckStore.Selector selector() {
        return new WorkspaceCsiWorkerAckStore.Selector(retirementId, "tenant-1", "workspace-1", "session-1", "pub-1");
    }

    // 【補足】元のワーカーの出力公開と受領記録のコミットを再現する。手順:
    // 1. stdout にセグメント "abc" を公開し、stdout / stderr をシールする。
    // 2. ページ（セグメント一覧）とマニフェスト（ストリームごとの内容とページ参照）をリソースとして公開する。
    // 3. 結果（responseParts に score 0.5 を含む）で finish し、ツール実行にも結果を記録する。
    // 4. 結果・マニフェスト・履歴メッセージから outcome を作って admission を準備し、tool.receipt イベントをジャーナルにコミットする。
    private void finishAndCommitOriginalReceipt() {
        byte[] output = "abc".getBytes(StandardCharsets.UTF_8);
        verified(data).publishSegment(key(), "pub-1", PRODUCER_TOKEN, "segment-0", "stdout", 0, output, digest(output));
        verified(data).seal(key(), "pub-1", PRODUCER_TOKEN, "seal-stdout", "stdout", 1, 3, digest(output));
        verified(data).seal(key(), "pub-1", PRODUCER_TOKEN, "seal-stderr", "stderr", 0, 0, digest(new byte[0]));
        var page = JSON.createObjectNode().put("toolResult", "managed-tool-result/1").put("type", "page").put("captureId", "capture-1")
                .put("streamId", "stdout").put("firstOrdinal", 0).put("offset", 0);
        page.putArray("segments").add(JSON.createObjectNode().put("byteLength", 3).put("digest", digest(output)));
        JsonNode pageRef = verified(data).publishResource(key(), "pub-1", PRODUCER_TOKEN, "page-0", "page:stdout:0", "managed-tool-result-page", bytes(page));
        ObjectNode manifest = JSON.createObjectNode().put("toolResult", "managed-tool-result/1").put("type", "manifest");
        for (String field : List.of("turnId", "executionCallId", "bindingGeneration", "captureId", "revision", "captureScope", "capturePolicy")) {
            manifest.set(field, binding.path(field));
        }
        manifest.put("tenantId", "tenant-1").put("sessionId", "session-1").put("callId", "call-1")
                .put("invocationDigest", binding.path("reference").path("argsDigest").asText()).put("executionStatus", "success")
                .put("exitCode", 0).putNull("signal").put("captureStatus", "complete").putNull("captureReason").put("upstreamTruncated", false);
        var contents = manifest.putArray("contents");
        for (String stream : List.of("stdout", "stderr")) {
            ObjectNode content = JSON.createObjectNode().put("streamId", stream).put("role", stream).put("mimeType", "application/octet-stream")
                    .put("state", "sealed").put("byteLength", stream.equals("stdout") ? 3 : 0).put("digest", digest(stream.equals("stdout") ? output : new byte[0]));
            content.putArray("missingRanges");
            var pages = JSON.createObjectNode().putArray("pages");
            if (stream.equals("stdout")) {
                pages.add(JSON.createObjectNode().put("segmentCount", 1).put("byteLength", 3).set("ref", pageRef));
            }
            content.set("body", JSON.createObjectNode().set("pages", pages));
            contents.add(content);
        }
        JsonNode manifestRef = verified(data).publishResource(key(), "pub-1", PRODUCER_TOKEN, "manifest-1", "manifest:1", "managed-tool-result-manifest", bytes(manifest));
        ObjectNode result = JSON.createObjectNode().put("executionStatus", "success");
        result.putArray("responseParts").addObject().put("score", 0.5);
        result.set("capture", JSON.createObjectNode().put("captureStatus", "complete").putNull("captureReason")
                .put("previewTruncated", false).put("deliveryStatus", "pending").set("manifest", manifestRef));
        verified(data).finish(key(), "pub-1", PRODUCER_TOKEN, "finish-1", bytes(result));
        execution = executions.compareAndSet(execution, execution.withResult(JSON.convertValue(result, Map.class), 0, Instant.now()),
                "dispatcher", execution.getDispatchGeneration());
        ObjectNode outcome = JSON.createObjectNode().put("schemaVersion", 1).put("decision", "committed");
        outcome.set("envelope", result);
        outcome.set("manifestRef", manifestRef);
        ObjectNode history = JSON.createObjectNode().put("messageId", "22222222-2222-4222-8222-222222222222")
                .put("timestamp", Instant.now().toString()).put("model", "fixture");
        history.putArray("parts");
        outcome.set("history", history);
        JsonNode admission = data.prepareAdmission(key(), "pub-1", "writer-1", 1, WRITER_TOKEN, outcome);
        ObjectNode payload = JSON.createObjectNode().put("executionCallId", "execution-1").put("historyRevision", sequence + 1);
        payload.set("toolOutcomeRef", admission);
        payload.set("resultRef", manifestRef);
        payload.putArray("resources").add(manifestRef);
        String records = event(sequence + 1, "tool.receipt", payload) + COMMIT_MARKER;
        var request = request("recordToolResult", "execution-1", admission.path("digest").asText(), records, 1,
                List.of(resource(admission, null), resource(manifestRef, null)), null);
        admissions.commitReceipt(key(), "pub-1", WRITER_TOKEN, request);
        revision++;
        sequence++;
        commitDigest = digest(records.getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】以下は JSON・ジャーナル記録を組み立てる小さなヘルパー群（トランザクション生成、セッションキー、バイト列化、SHA-256）。
    private TransactionTemplate tx() { return new TransactionTemplate(manager); }
    private JsonNode key() { return binding.path("sessionKey"); }
    private static byte[] bytes(JsonNode value) { return value.toString().getBytes(StandardCharsets.UTF_8); }
    private static String digest(byte[] value) { return ToolPublicationContract.sha256(value); }
    // 【補足】リソース参照（ID・種類・長さ・ダイジェスト）を作る。
    private static JsonNode ref(String id, String kind, JsonNode value) {
        return JSON.createObjectNode().put("resourceId", id).put("kind", kind).put("schemaVersion", 1)
                .put("byteLength", bytes(value).length).put("digest", digest(bytes(value)));
    }
    // 【補足】コミット時に添付するリソース。value が null なら本文なし（既に公開済み）の参照だけを渡す。
    private static ManagedSessionStoreModels.CommitResource resource(JsonNode ref, JsonNode value) {
        return new ManagedSessionStoreModels.CommitResource(ref.path("resourceId").asText(), ref.path("kind").asText(), 1,
                ref.path("byteLength").longValue(), ref.path("digest").asText(), value == null ? null : Base64.getEncoder().encodeToString(bytes(value)));
    }
    // 【補足】ジャーナルに書く 1 行分のマネージドセッションイベント（JSON Lines 形式）を作る。
    private String event(long number, String kind, JsonNode payload) {
        ObjectNode event = JSON.createObjectNode().put("v", 1).put("sequence", number).put("kind", kind);
        event.set("sessionKey", key());
        event.set("payload", payload);
        event.put("eventId", "event-" + number);
        event.put("occurredAt", 1_000L * number);
        event.set("subject", JSON.createObjectNode().put("type", "activation").put("scopeId", "activation-1").put("activationId", "activation-1").put("epoch", 1));
        return JSON.createObjectNode().put("subtype", "managed_session_event_v1").set("managedSession", event) + "\n";
    }
    // 【補足】ジャーナルのコミット要求を組み立てる。現在の revision / sequence / 直前のコミットダイジェストを使い、
    // イベント数に応じて次の通番範囲やダイジェストを計算する。
    private ManagedSessionStoreModels.CommitTransactionRequest request(String operation, String command, String digest,
            String records, int events, List<ManagedSessionStoreModels.CommitResource> resources, String checkpoint) {
        String next = events == 0 ? null : ToolPublicationContract.sha256(records.getBytes(StandardCharsets.UTF_8));
        return new ManagedSessionStoreModels.CommitTransactionRequest("workspace-1", "writer-1", 1, revision, sequence,
                "transaction-" + revision, operation, command, digest, events == 0 ? 0 : sequence + 1, sequence + events,
                events, next, commitDigest, next, events == 0 ? 0 : 1, checkpoint, events == 0 ? 2 : events + 1,
                Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)),
                ToolPublicationContract.sha256(records.getBytes(StandardCharsets.UTF_8)), resources);
    }
    // 【補足】コミット要求を作ってジャーナルに追記し、revision・sequence・直前ダイジェストを進める。
    private void append(String operation, String records, int events, List<ManagedSessionStoreModels.CommitResource> resources, String checkpoint) {
        var request = request(operation, "command-" + revision, digest(records.getBytes(StandardCharsets.UTF_8)), records, events, resources, checkpoint);
        tx().executeWithoutResult(status -> sessions.commit("tenant-1", "session-1", WRITER_TOKEN, request));
        revision++;
        sequence += events;
        commitDigest = events == 0 ? null : digest(records.getBytes(StandardCharsets.UTF_8));
    }
}
