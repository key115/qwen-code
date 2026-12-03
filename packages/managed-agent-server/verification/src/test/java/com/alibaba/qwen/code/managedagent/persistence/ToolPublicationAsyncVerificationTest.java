package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.PublicationJournalFixture;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.PUBLICATION_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.WRITER_TOKEN;
import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.spy;

// 【補足】このファイルの役割: ToolPublicationDataStore の「非同期検証（asynchronous verification）」の単体テスト。
// ツール公開（tool publication）とは、Harness がツール実行結果（stdout/stderr のセグメント、リソース、
// 最終結果 terminal など）をオブジェクトストレージ（OSS）に PUT し、その記録を DB に残す仕組み。
// 流れ:
//   1. publishSegment / publishResource / seal / prefix / finish などの API がバイト列を受け取り、
//      トランザクションの外でストレージに PUT し、操作（ma_operation）を PENDING として受け付ける。
//   2. 後から ToolPublicationVerifier（バックグラウンドのワーカー）が verifyNextOperation() で
//      ストレージから読み戻し（readback）、ダイジェスト（SHA-256）を照合して SUCCEEDED / FAILED にする。
//   3. 一時的な失敗は verification_next_at を先に延ばして再試行、恒久的な失敗（改ざん・権限拒否）は FAILED で確定。
// 主に検証している観点: 受付と検証の分離・再起動耐性、一時/恒久エラーの区別、claim（処理権）の
// リースと世代番号（claim_generation）による古いワーカーの締め出し（フェンス）、セッション復旧ブロック時の挙動。
// - Bucket: メモリ上の偽オブジェクトストア。PUT/読み込みの回数を数え、CountDownLatch で処理を途中停止させたり、
//   失敗を注入したりできる（Mockito ではなく手書きのテストダブル）。
// - サブクラス ToolPublicationAsyncVerificationMySqlIT が dataSource() を上書きして実 MySQL で再実行する。
public class ToolPublicationAsyncVerificationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private PublicationJournalFixture fixture;
    private ToolPublicationDataStore data;
    private Bucket bucket;
    private JsonNode key;

    // 【補足】各テストの前に、スキーマ作成 → 偽バケット作成 → PublicationJournalFixture でセッション・実行・
    // 出力キャプチャ（capture-1）・公開 ID（pub-1）を予約（reserve）し、検証対象のデータストアを作る。
    // key はセッションを識別する JSON（tenantId / workspaceId / sessionId）。
    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        bucket = new Bucket();
        fixture = PublicationJournalFixture.create(source, bucket, null);
        fixture.reserve();
        key = fixture.binding.path("sessionKey");
        data = replacement();
    }

    // 【補足】テストごとの H2 インメモリ DB。LOCK_TIMEOUT=10000 は並行テストでロック待ちが起きても
    // 10 秒までは待つための設定。MySQL 版の結合テストはこのメソッドを上書きする。
    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:async-publication-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        return source;
    }

    // 【補足】同じ DB を使う新しい ToolPublicationDataStore を作る（＝サーバー再起動後の別インスタンスを模擬）。
    // operationTimeout は操作全体の期限、claimTimeout は検証ワーカーが claim を保持できる時間。
    // VerificationBudget は検証時の読み込み量の上限（16MiB/秒相当、最大 25 分）。
    private ToolPublicationDataStore replacement() {
        return replacement(Duration.ofSeconds(10), Duration.ofSeconds(2));
    }

    private ToolPublicationDataStore replacement(Duration operationTimeout, Duration claimTimeout) {
        return new ToolPublicationDataStore(fixture.jdbc, fixture.manager, fixture.store, fixture.sessions, bucket,
                operationTimeout, claimTimeout,
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
    }

    // 【補足】自動起床（wake）を無効にした検証ワーカーを作る。runOnce() を手動で呼んだときだけ検証が進むので、
    // テストが検証のタイミングを完全に制御できる。try-with-resources で close() される。
    private ToolPublicationVerifier manualVerifier(ToolPublicationDataStore store) {
        ToolPublicationVerifier verifier = new ToolPublicationVerifier(store, 2);
        store.setVerificationWakeup(() -> {});
        return verifier;
    }

    // 【補足】操作 ID の現在状態（state / receipt / error を持つ JSON）を取得するヘルパー。
    private JsonNode status(String operation) {
        return data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, operation);
    }

    // 【補足】文字列を stdout のセグメント（ordinal 番目）として公開するヘルパー。期待ダイジェストも渡す。
    private JsonNode publish(String operation, int ordinal, String value) {
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        return data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, operation, "stdout", ordinal,
                bytes, ToolPublicationContract.sha256(bytes));
    }

    // 【補足】セグメントの公開は即座には PENDING を返し、検証ワーカーが 1 回動くと SUCCEEDED になること、
    // その受領記録（receipt: captureId / streamId / ordinal / byteLength / digest）が正しいこと、
    // 同じ要求を再送すると同じ結果（冪等）が返ることを、stdout と stderr の両方で検証する。
    @ParameterizedTest
    @ValueSource(strings = {"stdout", "stderr"})
    void asynchronousSegmentVerificationPreservesTheSegmentReceipt(String stream) {
        byte[] bytes = "captured output".getBytes(StandardCharsets.UTF_8);
        String digest = ToolPublicationContract.sha256(bytes);
        assertThat(data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "segment-receipt", stream, 0,
                bytes, digest).path("state").asText()).isEqualTo("PENDING");
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        JsonNode verified = status("segment-receipt");
        assertThat(verified.path("state").asText()).isEqualTo("SUCCEEDED");
        JsonNode expected = JSON.createObjectNode().put("captureId", "capture-1").put("streamId", stream)
                .put("ordinal", 0).put("byteLength", bytes.length).put("digest", digest);
        assertThat(verified.path("receipt")).isEqualTo(expected);
        assertThat(data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "segment-receipt", stream, 0,
                bytes, digest)).isEqualTo(verified);
    }

    // 【補足】指定操作の次回検証時刻を「今」にして、すぐ検証対象になるようにするヘルパー（再試行待ちのスキップ）。
    private void due(String operation) {
        fixture.jdbc.update("UPDATE ma_operation SET verification_next_at = " + ManagedSchemaTime.SQL_NOW + " WHERE operation_id = ?", operation);
    }

    // 【補足】セッションの recovery_status を BLOCKED_* に変える（障害で復旧がブロックされた状態を作る）ヘルパー。
    private void blockRecovery(String recovery) {
        new TransactionTemplate(fixture.manager).executeWithoutResult(status ->
                assertThat(fixture.sessions.blockRecovery("tenant-1", "session-1", WRITER_TOKEN,
                        new ManagedSessionStoreModels.BlockRecoveryRequest("workspace-1", "writer-1", 1,
                                recovery, "test_recovery")).recoveryStatus()).isEqualTo(recovery));
    }

    // 【補足】DB 内の検証要求 JSON が壊れている（null や不完全な "{"）操作があっても、例外が走査ループの外に
    // 漏れず、その操作だけ invalid_request で FAILED になり、後ろの正常な操作の検証は続くことを検証する。
    // 1 件の壊れたデータで検証キュー全体が止まるのを防ぐため。
    @ParameterizedTest
    @ValueSource(strings = {"null", "{"})
    void malformedCandidateInputsFailWithoutEscapingTheScan(String encoded) {
        publish("healthy", 0, "bytes");
        data.finish(key, "pub-1", PUBLICATION_TOKEN, "bad-inputs", terminal(10));
        fixture.jdbc.update("UPDATE ma_operation SET verification_request_json = ?,"
                        + " verification_next_at = ? WHERE operation_id = 'bad-inputs'",
                encoded.equals("null") ? null : encoded, Timestamp.valueOf("2000-01-01 00:00:00"));
        fixture.jdbc.update("UPDATE ma_operation SET verification_next_at = ?"
                        + " WHERE operation_id = 'healthy'",
                Timestamp.valueOf("2000-01-02 00:00:00"));
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("bad-inputs").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("bad-inputs").path("error").path("code").asText()).isEqualTo("invalid_request");
        assertThat(status("healthy").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(data.verifyNextOperation()).isFalse();
        assertThat(bucket.opens).hasValue(1);
    }

    // 【補足】7 種類の操作（セグメント、インライン/オブジェクトのリソース、seal、prefix、インライン/オブジェクトの terminal）
    // について、受付直後は PENDING で読み込みも VERIFIED もまだ無いこと、データストアを作り直しても
    // （再起動相当）クライアントが再送せずに検証が完了し SUCCEEDED になることを検証する。
    // 受付時に検証要求を DB に永続化しているので、プロセスが落ちても検証が失われない。
    @ParameterizedTest
    @ValueSource(strings = {"segment", "inline-resource", "object-resource", "seal", "prefix", "inline-terminal", "object-terminal"})
    void acceptedInputsSurviveReplacementWithoutReposting(String kind) {
        if (kind.equals("seal") || kind.equals("prefix")) {
            verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seed", "stdout", 0,
                    new byte[] {1, 2}, null);
            bucket.opens.set(0);
        }
        JsonNode response;
        if (kind.equals("segment")) {
            response = publish("accepted", 0, "stored");
        } else if (kind.endsWith("resource")) {
            response = data.publishResource(key, "pub-1", PUBLICATION_TOKEN, "accepted", "content:test",
                    "managed-tool-result-content", new byte[kind.startsWith("inline") ? 10 : 70000]);
        } else if (kind.equals("seal")) {
            response = data.seal(key, "pub-1", PUBLICATION_TOKEN, "accepted", "stdout", 1, 2,
                    ToolPublicationContract.sha256(new byte[] {1, 2}));
        } else if (kind.equals("prefix")) {
            response = data.prefix(key, "pub-1", PUBLICATION_TOKEN, "accepted", "stdout");
        } else {
            response = data.finish(key, "pub-1", PUBLICATION_TOKEN, "accepted",
                    terminal(kind.startsWith("object") ? 70000 : 10));
            assertThatThrownBy(() -> data.finished(key, "pub-1", WRITER_TOKEN)).hasMessageContaining("no finished");
        }
        assertThat(response.path("state").asText()).isEqualTo("PENDING");
        assertThat(status("accepted").path("state").asText()).isEqualTo("PENDING");
        assertThat(bucket.opens).hasValue(0);
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'"
                + " AND operation_id = 'accepted' AND capture_state = 'VERIFIED'", Integer.class)).isZero();
        data = replacement();
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("accepted").path("state").asText()).isEqualTo("SUCCEEDED");
        if (kind.endsWith("terminal")) {
            assertThat(data.finished(key, "pub-1", WRITER_TOKEN).path("terminal").path("digest").asText())
                    .isEqualTo(ToolPublicationContract.sha256(terminal(kind.startsWith("object") ? 70000 : 10)));
        }
    }

    @org.springframework.context.annotation.Configuration
    @org.springframework.scheduling.annotation.EnableScheduling
    @org.springframework.boot.context.properties.EnableConfigurationProperties(
            com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.class)
    // 【補足】springSchedulingDrainsAcceptedWork 用の最小 Spring 設定。@EnableScheduling で @Scheduled を有効にし、
    // ManagedAgentProperties（qwen.managed-agent.* の設定プロパティ）をバインドする。
    static class SchedulingHarness {}

    // 【補足】Spring の ApplicationContextRunner で本番に近い Bean 構成（設定プロパティ、スケジューラー、
    // 各リポジトリ）を組み立て、@Scheduled による定期起床で受付済みの操作が自動的に検証されることを検証する。
    // OSS クライアント Bean が作られない（偽バケットが使われる）ことや、並列度設定が反映されることも確認する。
    @Test
    void springSchedulingDrainsAcceptedWork() {
        data = replacement(Duration.ofMinutes(5), Duration.ofSeconds(2));
        publish("restart", 0, "bytes");
        new org.springframework.boot.test.context.runner.ApplicationContextRunner()
                .withConfiguration(org.springframework.boot.autoconfigure.AutoConfigurations.of(
                        com.alibaba.qwen.code.managedagent.config.AliyunToolPublicationStorageAutoConfiguration.class))
                .withUserConfiguration(SchedulingHarness.class,
                        com.alibaba.qwen.code.managedagent.config.ToolPublicationConfiguration.class)
                .withPropertyValues("qwen.managed-agent.tool-publication.enabled=true",
                        "qwen.managed-agent.tool-publication.service-base-url=https://test.invalid", // 実在しないダミー URL（.invalid ドメイン）
                        "qwen.managed-agent.tool-publication.execution-bytes=104857600",
                        "qwen.managed-agent.tool-publication.session-bytes=104857600",
                        "qwen.managed-agent.tool-publication.tenant-bytes=104857600",
                        "qwen.managed-agent.tool-publication.active-captures=10",
                        "qwen.managed-agent.tool-publication.entry-concurrency=2",
                        "qwen.managed-agent.tool-publication.verification-concurrency=3",
                        "qwen.managed-agent.tool-publication.operation-timeout=10s",
                        "qwen.managed-agent.tool-publication.claim-timeout=2s",
                        "qwen.managed-agent.tool-publication.max-verification-timeout=25m",
                        "qwen.managed-agent.tool-publication.verification-bytes-per-second=16777216")
                .withBean("managedJdbcTemplate", org.springframework.jdbc.core.JdbcTemplate.class, () -> fixture.jdbc)
                .withBean("managedAgentTransactionManager", PlatformTransactionManager.class, () -> fixture.manager)
                .withBean(WriterCredentialPolicy.class, WriterCredentialPolicy::unbound)
                .withBean(JdbcManagedSessionStore.class, () -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(
                        fixture.jdbc, new JdbcManagedExtensionRecordStore(fixture.jdbc), null, null, null, bucket, null, null,
                        WriterCredentialPolicy.unbound()))
                .withBean(HarnessRules.class, SdkHarnessRules::new)
                .withBean(com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository.class, () -> fixture.executions)
                .withBean(com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository.class, () -> fixture.bindings)
                .withBean(org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder.class,
                        org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder::new)
                .withBean(ToolPublicationObjectStore.class, () -> bucket)
                .run(context -> {
                    assertThat(context).hasNotFailed().hasSingleBean(ToolPublicationVerifier.class)
                            .hasSingleBean(ToolPublicationDataStore.class).doesNotHaveBean(com.aliyun.oss.OSS.class);
                    var settings = context.getBean(com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.class)
                            .getToolPublication();
                    assertThat(settings.getVerificationConcurrency()).isEqualTo(3);
                    await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                            assertThat(status("restart").path("state").asText()).isEqualTo("SUCCEEDED"));
                });
    }

    // 【補足】PUT はリクエスト処理の中で完了してから応答する（PUT が終わるまで応答しない）一方、
    // 読み戻し検証はリクエストの外（ワーカー）で行われ、その間状態は PENDING のままであることを検証する。
    // Bucket の putStarted/putRelease、readStarted/readRelease の Latch で処理を途中で止めて状態を観察する。
    // Bucket 側でも「トランザクション中にストレージ I/O をしていない」ことを assert している（DB ロック長時間保持の防止）。
    @Test
    void readbackRunsOutsideTheRequestAndTransactionsWhilePutMustFinishFirst() throws Exception {
        bucket.blockPut = true;
        try (var requests = Executors.newSingleThreadExecutor()) {
            var request = requests.submit(() -> publish("blocked", 0, "bytes"));
            assertThat(bucket.putStarted.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(request.isDone()).isFalse();
            bucket.putRelease.countDown();
            assertThat(request.get(5, TimeUnit.SECONDS).path("state").asText()).isEqualTo("PENDING");
        }
        bucket.blockOpen = 1;
        try (var verifier = manualVerifier(data); var workers = Executors.newSingleThreadExecutor()) {
            var verification = workers.submit(verifier::runOnce);
            assertThat(bucket.readStarted.await(5, TimeUnit.SECONDS)).isTrue();
            assertThat(status("blocked").path("state").asText()).isEqualTo("PENDING");
            assertThat(verification.isDone()).isFalse();
            bucket.readRelease.countDown();
            assertThat(verification.get(5, TimeUnit.SECONDS)).isTrue();
        }
        assertThat(status("blocked").path("state").asText()).isEqualTo("SUCCEEDED");
    }

    // 【補足】is_verification_ready（検証可能フラグ）を立てたトランザクションがコミットされるまで、
    // publishSegment は応答を返さないことを検証する。
    // トランザクションマネージャーを匿名クラスでラップし、コミット直前で Latch により停止させる。
    // 停止中は他接続から見てフラグが false（未コミット）、解放後に true になる。
    @Test
    void acceptanceWaitsForTheReadyTransactionToCommit() throws Exception {
        CountDownLatch ready = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        PlatformTransactionManager manager = new PlatformTransactionManager() {
            @Override
            public TransactionStatus getTransaction(TransactionDefinition definition) {
                return fixture.manager.getTransaction(definition);
            }

            @Override
            public void commit(TransactionStatus transaction) {
                var values = fixture.jdbc.queryForList("SELECT is_verification_ready FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')"
                        + " AND operation_id = 'commit'", Boolean.class);
                if (values.size() == 1 && values.getFirst()) {
                    ready.countDown();
                    Bucket.await(release);
                }
                fixture.manager.commit(transaction);
            }

            @Override
            public void rollback(TransactionStatus transaction) {
                fixture.manager.rollback(transaction);
            }
        };
        ToolPublicationDataStore accepting = new ToolPublicationDataStore(fixture.jdbc, manager,
                fixture.store, fixture.sessions, bucket, Duration.ofSeconds(10), Duration.ofSeconds(2),
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
        try (var requests = Executors.newSingleThreadExecutor()) {
            var request = requests.submit(() -> accepting.publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                    "commit", "stdout", 0, new byte[] {1}, null));
            try {
                assertThat(ready.await(5, TimeUnit.SECONDS)).isTrue();
                assertThat(request.isDone()).isFalse();
                assertThat(bucket.puts).hasValue(1);
                assertThat(fixture.jdbc.queryForObject("SELECT is_verification_ready FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                        Boolean.class)).isFalse();
            } finally {
                release.countDown();
            }
            assertThat(request.get(5, TimeUnit.SECONDS).path("state").asText()).isEqualTo("PENDING");
            assertThat(fixture.jdbc.queryForObject("SELECT is_verification_ready FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                    Boolean.class)).isTrue();
        }
    }

    // 【補足】prefix 操作の検証中に一時的な読み込み失敗が起きた場合、PENDING のまま再試行待ちになり、
    // その間スロット（キャプチャごとに同時 1 操作）は保持されて次の公開は busy で拒否されること、
    // 再試行で成功し、再アップロード（PUT）は発生しないことを検証する。
    @Test
    void temporaryFailureKeepsThePrefixSlotAndRetriesWithoutReuploading() {
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seed", "stdout", 0, new byte[] {1}, null);
        int puts = bucket.puts.get();
        data.prefix(key, "pub-1", PUBLICATION_TOKEN, "prefix", "stdout");
        bucket.failRead = true;
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
            assertThat(status("prefix").path("state").asText()).isEqualTo("PENDING");
            assertThat(verifier.runOnce()).isFalse();
            assertThatThrownBy(() -> publish("next", 1, "later"))
                    .isInstanceOf(ManagedAgentException.class).hasMessageContaining("busy");
            due("prefix");
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("prefix").path("receipt").path("segmentCount").asInt()).isEqualTo(1);
        assertThat(bucket.puts).hasValue(puts);
    }

    // 【補足】ストレージ上のバイト列が改ざんされていた（ダイジェスト不一致）場合は恒久的失敗として FAILED、
    // リソースは QUARANTINED（隔離）になり、期限切れ後に状態を見ても、同じ要求を再送しても、
    // recoverOperation でも復活しないことを検証する。使用バイト数（5 バイト）はそのまま計上される。
    @Test
    void permanentFailureRemainsTerminalAndSameRequestDoesNotReviveIt() {
        publish("bad", 0, "bytes");
        bucket.objects.values().iterator().next()[0] = 'x';
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("bad").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("bad").path("error").path("code").asText()).isEqualTo("invalid_request");
        assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                .isEqualTo("QUARANTINED");
        fixture.jdbc.update("UPDATE ma_operation SET deadline = ?",
                Timestamp.valueOf("2000-01-01 00:00:00"));
        assertThat(status("bad").path("state").asText()).isEqualTo("FAILED");
        assertThat(publish("bad", 0, "bytes").path("state").asText()).isEqualTo("FAILED");
        assertThatThrownBy(() -> data.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "bad"))
                .hasMessageContaining("cannot be recovered");
        assertThat(bucket.puts).hasValue(1);
        assertThat(fixture.jdbc.queryForObject("SELECT capture_used_bytes FROM ma_output_capture", Long.class))
                .isEqualTo(5);
    }

    // 【補足】権限拒否（ACCESS_DENIED）による恒久的失敗では、期限を待たずにスロットが解放され、
    // 次の公開をすぐ受け付けて検証できることを検証する。
    @Test
    void permanentFailureReleasesItsSlotBeforeItsDeadline() {
        publish("denied", 0, "bytes");
        bucket.readFailure = new ToolPublicationStorageException(ToolPublicationStorageException.Reason.ACCESS_DENIED,
                new IllegalStateException("denied"));
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("denied").path("state").asText()).isEqualTo("FAILED");
        assertThat(publish("next", 1, "later").path("state").asText()).isEqualTo("PENDING");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("next").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(status("denied").path("state").asText()).isEqualTo("FAILED");
    }

    @ParameterizedTest
    @CsvSource({"true,managed_tool_publication_busy", "false,managed_tool_publication_busy",
            "true,managed_tool_publication_claim_lost", "false,managed_tool_publication_claim_lost",
            "true,managed_tool_publication_claim_expired", "false,managed_tool_publication_claim_expired",
            "true,managed_tool_publication_operation_expired", "false,managed_tool_publication_operation_expired"})
    // 【補足】409 系の一時的エラー（busy / claim_lost / claim_expired / operation_expired）が claim 前（Mockito の spy で
    // 1 回だけ例外を投げさせる）でも claim 後（読み込み時）でも、PENDING のまま再試行時刻が設定され、
    // 期限が来るまで再検証されず、期限後に成功することを検証する（@CsvSource で 8 通り）。
    // doThrow(error).doCallRealMethod(): 1 回目は例外、2 回目以降は本物のメソッドを呼ぶ Mockito の書き方。
    void transientVerificationErrorsRetryBeforeAndAfterClaim(boolean beforeClaim, String code) {
        data = replacement(Duration.ofMinutes(5), Duration.ofSeconds(2));
        publish("retry", 0, "bytes");
        var error = new ManagedAgentException(409, code, "Temporary contention");
        if (beforeClaim) {
            var grants = spy(fixture.store);
            doThrow(error).doCallRealMethod().when(grants)
                    .producerVerificationBindingLocked(anyString(), anyString(), anyString(), anyString());
            data = new ToolPublicationDataStore(fixture.jdbc, fixture.manager, grants, fixture.sessions, bucket,
                    Duration.ofMinutes(5), Duration.ofSeconds(2),
                    new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
        } else {
            bucket.readFailure = error;
        }
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("retry").path("state").asText()).isEqualTo("PENDING");
        assertThat(fixture.jdbc.queryForObject("SELECT active_operation_id FROM ma_output_capture", String.class))
                .isEqualTo("retry");
        assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                Timestamp.class)).isNotNull();
        // The deferral lands about a second out; pin it further ahead so the
        // not-yet-due rescan cannot lose that race on a loaded runner.
        // 延期の期限は約1秒先。負荷の高い環境でも期限前の再走査との競合を避けるため、さらに先に固定
        // する。
        assertThat(fixture.jdbc.update("UPDATE ma_operation SET verification_next_at = ?"
                + " WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND operation_id = ?",
                Timestamp.valueOf("2100-01-01 00:00:00"), "retry")).isOne();
        assertThat(data.verifyNextOperation()).isFalse();
        due("retry");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("retry").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】分類できない読み込み失敗（IllegalArgumentException など）は「データ破損」の証拠にならないので、
    // 隔離（QUARANTINED）せず CANDIDATE のまま再試行し、後で成功することを検証する。
    @Test
    void unclassifiedReadFailureCannotCertifyCorruption() {
        publish("retry", 0, "healthy");
        byte[] bytes = bucket.objects.values().iterator().next().clone();
        bucket.readFailure = new IllegalArgumentException("Unclassified storage read failure");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("retry").path("state").asText()).isEqualTo("PENDING");
        assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                .isEqualTo("CANDIDATE");
        assertThat(bucket.objects.values().iterator().next()).isEqualTo(bytes);
        due("retry");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("retry").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】読み込みの途中（midRead フック）でセッションの復旧がブロックされた場合、操作は fenced（締め出し）で
    // FAILED になるが、正常なデータ（CANDIDATE）を隔離したりストレージから消したりしないことを検証する。
    // midRead 実行後に 1.1 秒 sleep し、claim の期限切れなどが確実に効くタイミングを作っている【推測】。
    @Test
    void recoveryBlockDuringReadFailsWithoutQuarantiningHealthyCandidate() {
        data = replacement(Duration.ofMinutes(2), Duration.ofSeconds(3));
        byte[] bytes = "h".repeat(70000).getBytes(StandardCharsets.US_ASCII);
        data.publishResource(key, "pub-1", PUBLICATION_TOKEN, "resource", "content:test",
                "managed-tool-result-content", bytes);
        bucket.midRead = () -> blockRecovery("BLOCKED_EXECUTION");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(bucket.opens).hasValue(1);
        assertThat(fixture.jdbc.queryForObject("SELECT recovery_status FROM ma_session_head",
                String.class)).isEqualTo("BLOCKED_EXECUTION");
        assertThat(status("resource").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("resource").path("error").path("code").asText())
                .isEqualTo("managed_tool_publication_fenced");
        assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                .isEqualTo("CANDIDATE");
        assertThat(fixture.jdbc.queryForObject("SELECT sha256 FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                .isEqualTo(ToolPublicationContract.sha256(bytes));
        assertThat(bucket.objects.values().iterator().next()).isEqualTo(bytes);
        assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                Timestamp.class)).isNull();
        assertThat(data.verifyNextOperation()).isFalse();
        assertThat(status("resource").path("state").asText()).isEqualTo("FAILED");
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】claim 前に復旧ブロック（3 種）が起きていれば、ストレージを読みに行かずに fenced で FAILED にし、
    // データは CANDIDATE のまま残すことを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"BLOCKED_EXECUTION", "BLOCKED_RESOURCE", "BLOCKED_WORKSPACE"})
    void recoveryBlockBeforeClaimFailsWithoutReadingHealthyCandidate(String recovery) {
        byte[] bytes = "h".repeat(70000).getBytes(StandardCharsets.US_ASCII);
        data.publishResource(key, "pub-1", PUBLICATION_TOKEN, "resource", "content:test",
                "managed-tool-result-content", bytes);
        blockRecovery(recovery);
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("resource").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("resource").path("error").path("code").asText())
                .isEqualTo("managed_tool_publication_fenced");
        assertThat(bucket.opens).hasValue(0);
        assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                .isEqualTo("CANDIDATE");
        assertThat(bucket.objects.values().iterator().next()).isEqualTo(bytes);
        assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                Timestamp.class)).isNull();
        assertThat(data.verifyNextOperation()).isFalse();
        assertThat(status("resource").path("state").asText()).isEqualTo("FAILED");
    }

    // 【補足】最終結果（terminal）の finish 操作が claim 前に復旧ブロックされた場合、FAILED で確定し、
    // リソース行・使用量・ストレージのオブジェクトが片付けられる（ロールバック）ことを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"BLOCKED_EXECUTION", "BLOCKED_RESOURCE", "BLOCKED_WORKSPACE"})
    void recoveryBlockBeforeClaimPermanentlyFailsAcceptedTerminal(String recovery) {
        byte[] bytes = terminal(70000);
        data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish", bytes);
        blockRecovery(recovery);
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("finish").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("finish").path("error").path("code").asText())
                .isEqualTo("managed_tool_publication_fenced");
        assertThat(bucket.opens).hasValue(0);
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", Integer.class))
                .isZero();
        assertThat(fixture.jdbc.queryForObject("SELECT producer_used_bytes FROM ma_output_capture", Long.class))
                .isZero();
        assertThat(bucket.objects).isEmpty();
        assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                Timestamp.class)).isNull();
        assertThat(data.verifyNextOperation()).isFalse();
        assertThat(status("finish").path("state").asText()).isEqualTo("FAILED");
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】キャプチャのスロット（active_operation_id）が一時的に別の操作に取られていた場合、
    // 読み込みせず PENDING で待ち、スロットが戻れば再試行で成功することを検証する。
    @Test
    void lostSlotBeforeClaimCanRetryAfterTheSlotIsRestored() {
        publish("slot", 0, "bytes");
        fixture.jdbc.update("UPDATE ma_output_capture SET active_operation_id = 'other'");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("slot").path("state").asText()).isEqualTo("PENDING");
        assertThat(bucket.opens).hasValue(0);
        fixture.jdbc.update("UPDATE ma_output_capture SET active_operation_id = 'slot'");
        due("slot");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("slot").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】読み込み中に claim の期限が切れた試行は、失敗の種類（一時的/権限拒否）にかかわらず
    // すぐに再 claim されず、次回検証時刻を未来にして延期されることを検証する。
    // 期限切れの claim で得た結果を信用しないため。
    @ParameterizedTest
    @ValueSource(strings = {"temporary", "denied"})
    void expiredAttemptDefersInsteadOfImmediatelyReclaiming(String failure) throws Exception {
        publish("retry", 0, "bytes");
        bucket.blockOpen = 1;
        if (failure.equals("denied")) {
            bucket.readFailure = new ToolPublicationStorageException(ToolPublicationStorageException.Reason.ACCESS_DENIED,
                    new IllegalStateException("denied"));
        } else {
            bucket.failRead = true;
        }
        try (var verifier = manualVerifier(data); var worker = Executors.newSingleThreadExecutor()) {
            var attempt = worker.submit(verifier::runOnce);
            assertThat(bucket.readStarted.await(5, TimeUnit.SECONDS)).isTrue();
            fixture.jdbc.update("UPDATE ma_operation SET claim_until = ?, verification_next_at = ?",
                    Timestamp.valueOf("2000-01-01 00:00:00"), Timestamp.valueOf("2000-01-01 00:00:00"));
            bucket.readRelease.countDown();
            assertThat(attempt.get(5, TimeUnit.SECONDS)).isTrue();
            assertThat(status("retry").path("state").asText()).isEqualTo("PENDING");
            assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at > " + ManagedSchemaTime.SQL_NOW + " FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Boolean.class)).isTrue();
            assertThat(verifier.runOnce()).isFalse();
            assertThatThrownBy(() -> publish("next", 1, "later")).hasMessageContaining("busy");
            due("retry");
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("retry").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】ストレージの権限拒否は 403 / managed_tool_publication_storage_denied の恒久的失敗になり、
    // エラー応答に内部の診断メッセージ（"private backend diagnostics"）が漏れないことを検証する（情報漏えい防止）。
    @Test
    void storageDenialIsPermanentAndDoesNotExposeStorageDetails() {
        publish("denied", 0, "bytes");
        bucket.readFailure = new ToolPublicationStorageException(ToolPublicationStorageException.Reason.ACCESS_DENIED,
                new IllegalStateException("private backend diagnostics"));
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
            assertThat(verifier.runOnce()).isFalse();
        }
        JsonNode failure = status("denied");
        assertThat(failure.path("state").asText()).isEqualTo("FAILED");
        assertThat(failure.path("error").path("status").asInt()).isEqualTo(403);
        assertThat(failure.path("error").path("code").asText()).isEqualTo("managed_tool_publication_storage_denied");
        assertThat(failure.toString()).doesNotContain("private");
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】期限切れで EXPIRED になった操作を recoverOperation で復活させると、元の入力のまま検証が再開されて
    // SUCCEEDED になり、最初の期限（deadline）は延長されず、再 PUT もされないことを検証する。
    @Test
    void expiredQueueRecoversTheOriginalInputsWithoutChangingItsFirstDeadline() {
        publish("expired", 0, "bytes");
        Timestamp original = Timestamp.valueOf("2000-01-01 00:00:00");
        fixture.jdbc.update("UPDATE ma_operation SET deadline = ?", original);
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isFalse();
            assertThat(status("expired").path("state").asText()).isEqualTo("EXPIRED");
            assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                    Timestamp.class)).isNull();
            data.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "expired");
            assertThat(status("expired").path("state").asText()).isEqualTo("PENDING");
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("expired").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(fixture.jdbc.queryForObject("SELECT deadline FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Timestamp.class))
                .isEqualTo(original);
        assertThat(bucket.puts).hasValue(1);
    }

    // 【補足】prefix 操作は期限切れ後に復活できないこと、seal 操作は復活できるが、その間にセグメントが
    // 追加されていたら内容が変わったので managed_tool_result_conflict で FAILED になることを検証する。
    @Test
    void expiredPrefixCannotRecoverAndSealRecoveryRejectsAddedSegments() {
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seed", "stdout", 0, new byte[] {1}, null);
        data.prefix(key, "pub-1", PUBLICATION_TOKEN, "prefix", "stdout");
        fixture.jdbc.update("UPDATE ma_operation SET deadline = ? WHERE operation_id = 'prefix'",
                Timestamp.valueOf("2000-01-01 00:00:00"));
        try (var verifier = manualVerifier(data)) {
            verifier.runOnce();
            assertThatThrownBy(() -> data.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "prefix"))
                    .hasMessageContaining("prefix cannot be recovered");
            data.seal(key, "pub-1", PUBLICATION_TOKEN, "seal", "stdout", 1, 1,
                    ToolPublicationContract.sha256(new byte[] {1}));
            fixture.jdbc.update("UPDATE ma_operation SET deadline = ? WHERE operation_id = 'seal'",
                    Timestamp.valueOf("2000-01-01 00:00:00"));
            verifier.runOnce();
            verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "extra", "stdout", 1, new byte[] {2}, null);
            data.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "seal");
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("seal").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("seal").path("error").path("code").asText()).isEqualTo("managed_tool_result_conflict");
    }

    // 【補足】検証ワーカー 1 が読み込み中に止まっている間に、claim の期限が切れてワーカー 2 が引き継ぎ（takeover）、
    // claim_generation（世代番号）を進めて検証を完了させる。その後ワーカー 1 が再開しても、
    // 古い世代なので結果（改ざん後のデータによる失敗判定）を書き込めないことを検証する。
    @Test
    void leaseTakeoverFencesLateCorruptionAndCompletion() throws Exception {
        data = replacement(Duration.ofMinutes(2), Duration.ofMinutes(1));
        publish("takeover", 0, "bytes");
        bucket.blockOpen = 1;
        try (var first = manualVerifier(data); var second = manualVerifier(replacement(Duration.ofMinutes(2), Duration.ofMinutes(1)));
                var workers = Executors.newSingleThreadExecutor()) {
            var old = workers.submit(first::runOnce);
            assertThat(bucket.readStarted.await(5, TimeUnit.SECONDS)).isTrue();
            long firstEpoch = fixture.jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Long.class);
            due("takeover");
            assertThat(second.runOnce()).isFalse();
            assertThat(fixture.jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Long.class))
                    .isEqualTo(firstEpoch);
            fixture.jdbc.update("UPDATE ma_operation SET claim_until = ?, verification_next_at = ?",
                    Timestamp.valueOf("2000-01-01 00:00:00"), Timestamp.valueOf("2000-01-01 00:00:00"));
            assertThat(second.runOnce()).isTrue();
            long epoch = fixture.jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Long.class);
            bucket.objects.values().iterator().next()[0] = 'x';
            bucket.readRelease.countDown();
            assertThat(old.get(5, TimeUnit.SECONDS)).isTrue();
            assertThat(fixture.jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Long.class))
                    .isEqualTo(epoch);
        }
        assertThat(status("takeover").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                .isEqualTo("VERIFIED");
    }

    // 【補足】古いワーカーが「破損したデータ」を読んだとしても、後継ワーカーが claim 済みなら、
    // 古いワーカーがリソースやキャプチャを隔離（quarantine）できないことを検証する。
    // corruptBlockedRead で古いワーカーの読み込みだけを破損させ、blockSuccessor で後継を途中停止させて順序を制御する。
    @Test
    void staleCorruptReadCannotQuarantineTheSuccessorsCandidate() throws Exception {
        data = replacement(Duration.ofMinutes(2), Duration.ofMinutes(1));
        publish("takeover", 0, "bytes");
        bucket.blockOpen = 1;
        bucket.corruptBlockedRead = true;
        bucket.blockSuccessor = true;
        try (var first = manualVerifier(data); var second = manualVerifier(replacement(Duration.ofMinutes(2), Duration.ofMinutes(1)));
                var workers = Executors.newFixedThreadPool(2)) {
            var old = workers.submit(first::runOnce);
            try {
                assertThat(bucket.readStarted.await(5, TimeUnit.SECONDS)).isTrue();
                fixture.jdbc.update("UPDATE ma_operation SET claim_until = ?, verification_next_at = ?",
                        Timestamp.valueOf("2000-01-01 00:00:00"), Timestamp.valueOf("2000-01-01 00:00:00"));
                var successor = workers.submit(second::runOnce);
                try {
                    assertThat(bucket.successorStarted.await(5, TimeUnit.SECONDS)).isTrue();
                    bucket.readRelease.countDown();
                    assertThat(old.get(5, TimeUnit.SECONDS)).isTrue();
                    assertThat(status("takeover").path("state").asText()).isEqualTo("PENDING");
                    assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                            .isEqualTo("CANDIDATE");
                    assertThat(fixture.jdbc.queryForObject("SELECT is_quarantined FROM ma_output_capture", Boolean.class)).isFalse();
                } finally {
                    bucket.successorRelease.countDown();
                }
                assertThat(successor.get(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                bucket.readRelease.countDown();
                bucket.successorRelease.countDown();
            }
        }
        assertThat(status("takeover").path("state").asText()).isEqualTo("SUCCEEDED");
    }

    // 【補足】上と同じ締め出しを、seal / prefix 操作（キャプチャ全体を走査する検証）で確認する。
    // 後継が claim すると世代番号が 1 増え、古いワーカーの破損判定は反映されず最終的に SUCCEEDED になる。
    @ParameterizedTest
    @ValueSource(strings = {"seal", "prefix"})
    void staleCorruptScanCannotQuarantineTheSuccessorsPublication(String scan) throws Exception {
        data = replacement(Duration.ofMinutes(2), Duration.ofMinutes(1));
        byte[] bytes = new byte[] {1, 2};
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seed", "stdout", 0, bytes, null);
        bucket.opens.set(0);
        if (scan.equals("seal")) {
            data.seal(key, "pub-1", PUBLICATION_TOKEN, "takeover", "stdout", 1, bytes.length,
                    ToolPublicationContract.sha256(bytes));
        } else {
            data.prefix(key, "pub-1", PUBLICATION_TOKEN, "takeover", "stdout");
        }
        bucket.blockOpen = 1;
        bucket.corruptBlockedRead = true;
        bucket.blockSuccessor = true;
        try (var first = manualVerifier(data); var second = manualVerifier(replacement(Duration.ofMinutes(2), Duration.ofMinutes(1)));
                var workers = Executors.newFixedThreadPool(2)) {
            var old = workers.submit(first::runOnce);
            try {
                assertThat(bucket.readStarted.await(5, TimeUnit.SECONDS)).isTrue();
                long oldEpoch = fixture.jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')"
                        + " AND operation_id = 'takeover'", Long.class);
                fixture.jdbc.update("UPDATE ma_operation SET claim_until = ?, verification_next_at = ?"
                                + " WHERE operation_id = 'takeover'",
                        Timestamp.valueOf("2000-01-01 00:00:00"), Timestamp.valueOf("2000-01-01 00:00:00"));
                var successor = workers.submit(second::runOnce);
                try {
                    assertThat(bucket.successorStarted.await(5, TimeUnit.SECONDS)).isTrue();
                    assertThat(fixture.jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')"
                            + " AND operation_id = 'takeover'", Long.class)).isEqualTo(oldEpoch + 1);
                    bucket.readRelease.countDown();
                    assertThat(old.get(5, TimeUnit.SECONDS)).isTrue();
                    assertThat(status("takeover").path("state").asText()).isEqualTo("PENDING");
                    assertThat(fixture.jdbc.queryForObject("SELECT is_quarantined FROM ma_output_capture", Boolean.class)).isFalse();
                    assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'", String.class))
                            .isEqualTo("VERIFIED");
                } finally {
                    bucket.successorRelease.countDown();
                }
                assertThat(successor.get(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                bucket.readRelease.countDown();
                bucket.successorRelease.countDown();
            }
        }
        assertThat(status("takeover").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(status("takeover").path("receipt").path("segmentCount").asInt()).isEqualTo(1);
        assertThat(status("takeover").path("receipt").path("digest").asText())
                .isEqualTo(ToolPublicationContract.sha256(bytes));
    }

    // 【補足】検証済み操作の再送は保存済み結果を返すだけでストレージを読まないこと、
    // 同じスロット・同じ内容を別の操作 ID（alias）で送っても新しい操作を作らず直ちに完了することを検証する。
    // その後データが改ざんされると、実際に読み込む操作で検出されて隔離され、以後の再送も拒否される。
    @Test
    void historicalReplayDoesNotReadAndAnotherIdForTheSameSlotCompletesDirectly() {
        publish("original", 0, "bytes");
        try (var verifier = manualVerifier(data)) {
            verifier.runOnce();
        }
        int reads = bucket.opens.get();
        assertThat(publish("original", 0, "bytes").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(publish("alias", 0, "bytes").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(bucket.opens).hasValue(reads);
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Integer.class))
                .isEqualTo(1);
        bucket.objects.values().iterator().next()[0] = 'x';
        assertThat(publish("original", 0, "bytes").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThatThrownBy(() -> verified(data).prefix(key, "pub-1", PUBLICATION_TOKEN, "actual-read", "stdout"))
                .hasMessageContaining("invalid_request");
        assertThatThrownBy(() -> publish("original", 0, "bytes")).hasMessageContaining("quarantined");
    }

    // 【補足】PUT の結果が不明（例外）の場合、操作は RETRYABLE になり検証対象にならないこと、
    // クライアントが同じ要求を再送すると、既に PUT 済み（putIfAbsent）なので再 PUT せずに受け付けられることを検証する。
    @Test
    void unknownPutResultStaysRetryableUntilTheSameRequestIsAccepted() {
        bucket.failPut = true;
        assertThatThrownBy(() -> publish("retry", 0, "bytes")).hasMessageContaining("Unknown PUT result");
        assertThat(status("retry").path("state").asText()).isEqualTo("RETRYABLE");
        assertThat(data.verifyNextOperation()).isFalse();
        assertThat(publish("retry", 0, "bytes").path("state").asText()).isEqualTo("PENDING");
        assertThat(bucket.puts).hasValue(1);
        assertThat(fixture.jdbc.queryForObject("SELECT state FROM ma_operation WHERE operation_kind = 'OBJECT_PUT'",
                String.class)).isEqualTo("RETURNED");
        assertThat(data.verifyNextOperation()).isTrue();
        assertThat(status("retry").path("state").asText()).isEqualTo("SUCCEEDED");
    }

    // 【補足】通常構成の検証ワーカーは、受付コミット時の通知（wakeup）で自動的に検証を始めること、
    // データストアを作り直した後も wake() で以前に受け付けた操作を拾って検証することを検証する。
    @Test
    void configuredVerifierWakesOnCommitAndScansAcceptedWorkAfterReplacement() {
        try (var verifier = new ToolPublicationVerifier(data, 2)) {
            publish("wake", 0, "first");
            await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                    assertThat(status("wake").path("state").asText()).isEqualTo("SUCCEEDED"));
        }
        publish("restart", 1, "second");
        data = replacement();
        try (var verifier = new ToolPublicationVerifier(data, 2)) {
            verifier.wake();
            await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                    assertThat(status("restart").path("state").asText()).isEqualTo("SUCCEEDED"));
        }
    }

    // 【補足】セッションのアクティベーションやキャプチャの許可（grant）が期限切れの間は検証を延期し（PENDING）、
    // 期限が更新されたら検証が成功することを検証する。期限切れを恒久的失敗にしないための確認。
    @Test
    void lapsedActivationDefersAcceptedWorkUntilItIsRenewed() {
        publish("lapse", 0, "bytes");
        Number expires = fixture.jdbc.queryForObject(
                "SELECT activation_expires_at FROM ma_session_head", Number.class);
        Number grant = fixture.jdbc.queryForObject(
                "SELECT expires_at FROM ma_output_capture", Number.class);
        assertThat(expires).isNotNull();
        assertThat(grant).isNotNull();
        fixture.jdbc.update("UPDATE ma_session_head SET activation_expires_at = ?", 1L);
        fixture.jdbc.update("UPDATE ma_output_capture SET expires_at = ?", 1L);
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("lapse").path("state").asText()).isEqualTo("PENDING");
        assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at IS NOT NULL"
                + " FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND operation_id = 'lapse'", Boolean.class)).isTrue();
        fixture.jdbc.update("UPDATE ma_session_head SET activation_expires_at = ?",
                expires.longValue());
        fixture.jdbc.update("UPDATE ma_output_capture SET expires_at = ?", grant.longValue());
        due("lapse");
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("lapse").path("state").asText()).isEqualTo("SUCCEEDED");
    }

    // 【補足】finish（最終結果の確定）の検証が失敗した場合、キャプチャは OPEN に戻り、失敗した terminal リソースは
    // 削除されて、別の操作 ID で finish をやり直せることを検証する。
    @Test
    void failedFinishReleasesThePublicationForALaterFinish() {
        publish("segment", 0, "bytes");
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        byte[] body = terminal(10);
        assertThat(data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish", body).path("state").asText())
                .isEqualTo("PENDING");
        fixture.jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE slot_key = 'terminal'",
                new byte[] {1});
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("finish").path("state").asText()).isEqualTo("FAILED");
        assertThat(fixture.jdbc.queryForObject("SELECT producer_phase FROM ma_output_capture", String.class))
                .isEqualTo("OPEN");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'"
                + " AND slot_key = 'terminal'", Integer.class)).isZero();
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'"
                + " AND capture_state <> 'VERIFIED'", Integer.class)).isZero();
        assertThat(data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish-2", body).path("state").asText())
                .isEqualTo("PENDING");
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("finish-2").path("state").asText()).isEqualTo("SUCCEEDED");
        assertThat(status("finish").path("state").asText()).isEqualTo("FAILED");
    }

    // 【補足】writer のリース切れ・別 writer への引き継ぎ（takeover）で締め出された（fenced）操作は、
    // ストレージを読まずに FAILED になり、状態確認を何度しても期限が延長されず、再送でも復活しないこと、
    // 別のトークンでは状態を参照できない（scope conflicts）ことを検証する。
    @ParameterizedTest
    @CsvSource({"lease,READY", "takeover,READY", "lease,BLOCKED_EXECUTION", "takeover,BLOCKED_EXECUTION"})
    void fencedAcceptedWorkFailsWithoutReadingAndStatusDoesNotReviveOrRenewIt(String cause, String recovery) {
        publish("fenced", 0, "bytes");
        fixture.jdbc.update("UPDATE ma_session_head SET recovery_status = ?", recovery);
        Timestamp deadline = fixture.jdbc.queryForObject("SELECT deadline FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                Timestamp.class);
        Timestamp expired = Timestamp.valueOf("2000-01-01 00:00:00");
        fixture.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?", expired);
        fixture.jdbc.update("UPDATE ma_output_capture SET expires_at = ?", expired.getTime());
        if ("takeover".equals(cause)) {
            fixture.jdbc.update("UPDATE ma_session_head SET writer_id = 'other',"
                    + " writer_generation = writer_generation + 1, writer_lease_until = ?",
                    new Timestamp(System.currentTimeMillis() + 60000));
        }
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("fenced").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("fenced").path("error").path("code").asText()).isEqualTo("managed_tool_publication_fenced");
        assertThat(bucket.opens).hasValue(0);
        assertThat(fixture.jdbc.queryForObject("SELECT verification_next_at FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')",
                Timestamp.class)).isNull();
        for (int i = 0; i < 10; i++) {
            status("fenced");
        }
        assertThat(fixture.jdbc.queryForObject("SELECT deadline FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')", Timestamp.class))
                .isEqualTo(deadline);
        assertThat(publish("fenced", 0, "bytes").path("state").asText()).isEqualTo("FAILED");
        String otherToken = java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString("x".repeat(32).getBytes(StandardCharsets.US_ASCII));
        assertThatThrownBy(() -> data.operationStatus(key, "pub-1", otherToken, "fenced"))
                .hasMessageContaining("scope conflicts");
    }

    // 【補足】seal（ストリームの確定）の検証で、セグメント数が足りない・多すぎる・ダイジェスト不一致の場合、
    // FAILED になり、seal マニフェストがキャプチャに設定されないことを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"missing", "extra", "digest"})
    void sealValidationFailuresNeverInstallASeal(String damage) {
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "seed", "stdout", 0, new byte[] {1}, null);
        int count = damage.equals("missing") ? 2 : damage.equals("extra") ? 0 : 1;
        data.seal(key, "pub-1", PUBLICATION_TOKEN, "bad-seal", "stdout", count, 1,
                ToolPublicationContract.sha256(new byte[] {2}));
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("bad-seal").path("state").asText()).isEqualTo("FAILED");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture WHERE seal_manifest_resource_ref IS NOT NULL", Integer.class))
                .isZero();
    }

    // 【補足】完全なキャプチャ（stdout/stderr の seal、ページ、マニフェスト、最終結果 envelope）を一通り公開し、
    // finish の検証がマニフェストまで含めて整合性を確認することを検証する（@CsvSource で 3 通り）:
    // - 正常: SUCCEEDED になり finished() で結果 envelope が取れる。
    // - invalid: マニフェストのテナント ID が違う → FAILED。
    // - readFailure: 分類不能な読み込み失敗 → FINISHING / CANDIDATE のまま PENDING、再試行で成功。
    @ParameterizedTest
    @CsvSource({"false,false", "true,false", "false,true"})
    void finishVerifiesTheCompleteCaptureAndRejectsChangedManifestIdentity(boolean invalid, boolean readFailure) {
        byte[] bytes = new byte[] {1, 2};
        String digest = ToolPublicationContract.sha256(bytes);
        try (var verifier = manualVerifier(data)) {
            publish("segment", 0, new String(bytes, StandardCharsets.UTF_8));
            verifier.runOnce();
            data.seal(key, "pub-1", PUBLICATION_TOKEN, "seal-out", "stdout", 1, 2, digest);
            verifier.runOnce();
            data.seal(key, "pub-1", PUBLICATION_TOKEN, "seal-err", "stderr", 0, 0,
                    ToolPublicationContract.sha256(new byte[0]));
            verifier.runOnce();
            ObjectNode page = JSON.createObjectNode().put("toolResult", "managed-tool-result/1")
                    .put("type", "page").put("captureId", "capture-1").put("streamId", "stdout")
                    .put("firstOrdinal", 0).put("offset", 0);
            page.putArray("segments").add(JSON.createObjectNode().put("byteLength", 2).put("digest", digest));
            data.publishResource(key, "pub-1", PUBLICATION_TOKEN, "page", "page:stdout:0",
                    "managed-tool-result-page", page.toString().getBytes(StandardCharsets.UTF_8));
            verifier.runOnce();
            ObjectNode manifest = JSON.createObjectNode().put("toolResult", "managed-tool-result/1")
                    .put("type", "manifest").put("tenantId", invalid ? "wrong" : "tenant-1")
                    .put("sessionId", "session-1").put("turnId", "turn-1").put("executionCallId", "execution-1")
                    .put("callId", "runtime-call-1").put("bindingGeneration", "1").put("captureId", "capture-1")
                    .put("invocationDigest", fixture.binding.path("reference").path("argsDigest").asText())
                    .put("revision", 1).put("executionStatus", "success").put("exitCode", 0).putNull("signal")
                    .put("captureScope", "process_pipes").put("capturePolicy", "complete_required")
                    .put("captureStatus", "complete").putNull("captureReason").put("upstreamTruncated", false);
            var contents = manifest.putArray("contents");
            for (String stream : new String[] {"stdout", "stderr"}) {
                ObjectNode content = JSON.createObjectNode().put("streamId", stream).put("role", stream)
                        .put("mimeType", "application/octet-stream").put("state", "sealed")
                        .put("byteLength", stream.equals("stdout") ? 2 : 0)
                        .put("digest", stream.equals("stdout") ? digest : ToolPublicationContract.sha256(new byte[0]));
                content.putArray("missingRanges");
                var pages = content.putObject("body").putArray("pages");
                if (stream.equals("stdout")) {
                    ObjectNode link = JSON.createObjectNode().put("segmentCount", 1).put("byteLength", 2);
                    link.set("ref", status("page").path("receipt"));
                    pages.add(link);
                }
                contents.add(content);
            }
            data.publishResource(key, "pub-1", PUBLICATION_TOKEN, "manifest", "manifest:1",
                    "managed-tool-result-manifest", manifest.toString().getBytes(StandardCharsets.UTF_8));
            verifier.runOnce();
            ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
            envelope.putArray("responseParts");
            ObjectNode capture = envelope.putObject("capture").put("captureStatus", "complete")
                    .putNull("captureReason").put("previewTruncated", false).put("deliveryStatus", "pending");
            capture.set("manifest", status("manifest").path("receipt"));
            data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish",
                    envelope.toString().getBytes(StandardCharsets.UTF_8));
            bucket.opens.set(0);
            if (readFailure) {
                bucket.readFailure = new IllegalArgumentException("Unclassified capture read failure");
            }
            assertThat(verifier.runOnce()).isTrue();
            if (readFailure) {
                assertThat(status("finish").path("state").asText()).isEqualTo("PENDING");
                assertThat(fixture.jdbc.queryForObject("SELECT producer_phase FROM ma_output_capture", String.class))
                        .isEqualTo("FINISHING");
                assertThat(fixture.jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE publication_id IS NOT NULL AND kind <> X'6d616e616765642d746f6f6c2d7365616c2d6d616e6966657374'"
                        + " AND slot_key = 'terminal'", String.class)).isEqualTo("CANDIDATE");
                assertThat(fixture.jdbc.queryForObject("SELECT producer_used_bytes FROM ma_output_capture", Long.class))
                        .isPositive();
                due("finish");
                assertThat(verifier.runOnce()).isTrue();
            }
            assertThat(status("finish").path("state").asText()).isEqualTo(invalid ? "FAILED" : "SUCCEEDED");
            if (!invalid) {
                assertThat(bucket.opens.get()).isPositive();
                assertThat(data.finished(key, "pub-1", WRITER_TOKEN).path("result")).isEqualTo(envelope);
            }
        }
    }

    // 【補足】finish は先行する操作（predecessor）の検証完了を待ち、先行操作が失敗したら
    // managed_tool_publication_predecessor_failed で FAILED になることを検証する。
    @Test
    void finishWaitsForItsPredecessorAndFailsWhenThePredecessorFails() {
        publish("predecessor", 0, "bytes");
        data.finish(key, "pub-1", PUBLICATION_TOKEN, "finish", terminal(10));
        bucket.objects.values().iterator().next()[0] = 'x';
        fixture.jdbc.update("UPDATE ma_operation SET verification_next_at = deadline"
                + " WHERE operation_id = ?", "predecessor");
        try (var verifier = manualVerifier(data)) {
            assertThat(verifier.runOnce()).isTrue();
            assertThat(status("predecessor").path("state").asText()).isEqualTo("PENDING");
            assertThat(status("finish").path("state").asText()).isEqualTo("PENDING");
            assertThatThrownBy(() -> data.finished(key, "pub-1", WRITER_TOKEN)).hasMessageContaining("no finished");
            fixture.jdbc.update("UPDATE ma_operation SET verification_next_at = deadline"
                    + " WHERE operation_id = ?", "finish");
            due("predecessor");
            assertThat(verifier.runOnce()).isTrue();
            assertThat(status("predecessor").path("state").asText()).isEqualTo("FAILED");
            due("finish");
            assertThat(verifier.runOnce()).isTrue();
        }
        assertThat(status("finish").path("state").asText()).isEqualTo("FAILED");
        assertThat(status("finish").path("error").path("code").asText())
                .isEqualTo("managed_tool_publication_predecessor_failed");
        assertThatThrownBy(() -> data.finished(key, "pub-1", WRITER_TOKEN)).hasMessageContaining("no finished");
    }

    // 【補足】ツール実行の最終結果（terminal）の JSON を作るヘルパー。textLength で大きさを変え、
    // 小さければ DB にインライン保存、大きければ（70000 など）オブジェクトストレージ保存の経路を通す。
    private static byte[] terminal(int textLength) {
        var result = JSON.createObjectNode().put("executionStatus", "success");
        result.putArray("responseParts").add("x".repeat(textLength));
        result.set("capture", JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest"));
        return (" " + result).getBytes(StandardCharsets.UTF_8);
    }

    // 【補足】テスト用の偽オブジェクトストア（ToolPublicationObjectStore の実装）。
    // - objects: キー → バイト列のメモリ上の保存先。puts / opens: PUT 回数と読み込み回数。
    // - *Started / *Release の CountDownLatch: 処理を途中で止め、テスト側から再開させるための仕掛け。
    // - failRead / failPut / readFailure: 1 回だけ失敗を注入するフラグ。midRead: 読み込み途中で実行するフック。
    // - 各メソッドで「DB トランザクション中に呼ばれていない」ことを assert する。
    private static final class Bucket implements ToolPublicationObjectStore {
        private final Map<String, byte[]> objects = new ConcurrentHashMap<>();
        private final AtomicInteger puts = new AtomicInteger();
        private final AtomicInteger opens = new AtomicInteger();
        private final CountDownLatch putStarted = new CountDownLatch(1);
        private final CountDownLatch putRelease = new CountDownLatch(1);
        private final CountDownLatch readStarted = new CountDownLatch(1);
        private final CountDownLatch readRelease = new CountDownLatch(1);
        private final CountDownLatch successorStarted = new CountDownLatch(1);
        private final CountDownLatch successorRelease = new CountDownLatch(1);
        private boolean corruptBlockedRead;
        private boolean blockSuccessor;
        private boolean blockPut;
        private int blockOpen;
        private boolean failRead;
        private boolean failPut;
        private RuntimeException readFailure;
        private Runnable midRead;

        @Override
        public void putIfAbsent(String objectKey, byte[] bytes) {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            puts.incrementAndGet();
            putStarted.countDown();
            if (blockPut) {
                await(putRelease);
            }
            objects.putIfAbsent(objectKey, bytes.clone());
            if (failPut) {
                failPut = false;
                throw new IllegalStateException("Unknown PUT result");
            }
        }

        @Override
        public InputStream openRange(String objectKey, long offset, long length, Runnable guard) {
            guard.run();
            try (InputStream full = open(objectKey)) {
                byte[] bytes = full.readAllBytes();
                if (offset < 0 || length < 0 || offset + length > bytes.length) {
                    throw new IllegalArgumentException("Invalid object range");
                }
                return new ByteArrayInputStream(bytes, (int) offset, (int) length);
            } catch (java.io.IOException error) {
                throw new IllegalStateException("Test range read failed", error);
            }
        }

        @Override
        public InputStream open(String objectKey) {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            int read = opens.incrementAndGet();
            byte[] bytes = objects.get(objectKey);
            if (read == blockOpen) {
                if (corruptBlockedRead) {
                    bytes = bytes.clone();
                    bytes[0] = 'x';
                }
                readStarted.countDown();
                await(readRelease);
            } else if (blockSuccessor && read == 2) {
                successorStarted.countDown();
                await(successorRelease);
            }
            if (failRead) {
                failRead = false;
                throw new IllegalStateException("Temporary read failure");
            }
            if (readFailure != null) {
                RuntimeException failure = readFailure;
                readFailure = null;
                throw failure;
            }
            return new ByteArrayInputStream(bytes) {
                private int reads;

                @Override
                public synchronized int read(byte[] target, int offset, int length) {
                    if (++reads == 2 && midRead != null) {
                        midRead.run();
                        midRead = null;
                        try {
                            Thread.sleep(1100);
                        } catch (InterruptedException error) {
                            Thread.currentThread().interrupt();
                            throw new IllegalStateException(error);
                        }
                    }
                    return super.read(target, offset, length);
                }
            };
        }

        @Override
        public void validateConfiguration() {}

        @Override
        public void deleteIfPresent(String key) {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            objects.remove(key);
        }

        // 【補足】Latch を最大 10 秒待つヘルパー。タイムアウトしたらテストが永久に止まらないよう例外にする。
        private static void await(CountDownLatch latch) {
            try {
                if (!latch.await(10, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("Test latch timed out");
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(error);
            }
        }
    }
}
