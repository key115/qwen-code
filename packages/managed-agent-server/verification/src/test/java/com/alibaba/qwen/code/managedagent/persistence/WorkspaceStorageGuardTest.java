package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.harness.QwenHostedHarnessConnector;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.DefaultTransactionStatus;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doNothing;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: WorkspaceStorageGuard（ローカルストレージの「なりすまし・差し替え」防止ガード）の単体テスト。
// ガードは、ストレージのルートディレクトリを登録（register）するとき、その識別情報（ホスト・デバイス・inode・作成時刻 birthTime）を
// DB（ma_storage_owner）とルート直下のマーカーファイル .qwen-managed-storage.json の両方に記録し、以後の利用時（verify）に
// 実ディレクトリと照合する。ディレクトリが削除・再作成・移動・シンボリックリンク化されていれば workspace_unavailable で拒否する。
// フェンス（fence）は移行・復旧中にストレージを止める仕組みで、restoreOriginal で解除するとマウントリビジョンが 1 上がる。
// 多くのテストは差し替え可能な StorageIdentityReader（ラムダ）で識別情報を模擬し、一部は OS 固有の実装（NativeStorageIdentityReader）を使う。
// verify（取得経路・判定は確定的）と verifyProbe / アクション応答（一時的な I/O 失敗なら再試行可能と返す）の違いも重要な検証点。
class WorkspaceStorageGuardTest {
    @TempDir
    Path temp;
    private JdbcTemplate jdbc;
    private DriverManagerDataSource dataSource;
    private ManagedAgentProperties properties;
    private Path root;
    private ContextBinding binding;

    // 【補足】H2 DB とスキーマ、ルートディレクトリ root（と子ディレクトリ child）、マウント設定、child を作業ディレクトリとする
    // コンテキスト束縛（ContextBinding）を用意する。main() からも手動で呼ばれる。
    @BeforeEach
    void setUp() throws Exception {
        dataSource = new DriverManagerDataSource("jdbc:h2:mem:w1-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(dataSource);
        jdbc = new ManagedSchemaJdbcTemplate(dataSource);
        root = Files.createDirectory(temp.resolve("root")).toRealPath();
        Files.createDirectory(root.resolve("child"));
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new WorkspaceMount("tenant", "storage", root.toString())));
        binding = new ContextBinding("tenant", "workspace", 1, "storage", "child",
                "config", 1);
    }

    // 【補足】macOS 専用（@EnabledOnOs）。空のルートでも、ネイティブ実装が記録する作成時刻がナノ秒精度で Node.js の
    // fs.lstatSync(..., {bigint: true}).birthtimeNs と一致することを確認する（Java と Node.js の両側で同じ識別情報を得るため）。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.MAC)
    void nativeMacRegistrationPreservesTheIndependentNanosecondBirthOfAnEmptyRoot() throws Exception {
        root = Files.createDirectory(temp.resolve("empty-native-root")).toRealPath();
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new WorkspaceMount("tenant", "storage", root.toString())));
        var guard = new WorkspaceStorageGuard(jdbc, new DataSourceTransactionManager(dataSource), properties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
        guard.register("tenant", "storage", UUID.randomUUID().toString());
        Process probe = new ProcessBuilder("node", "-e",
                "console.log(require('node:fs').lstatSync(process.argv[1],{bigint:true}).birthtimeNs.toString())",
                root.toString()).start();
        try {
            assertThat(probe.waitFor(5, TimeUnit.SECONDS)).isTrue();
            assertThat(probe.exitValue()).isZero();
            long nanos = Long.parseLong(new String(probe.getInputStream().readAllBytes(),
                    java.nio.charset.StandardCharsets.UTF_8).strip());
            String expected = Instant.ofEpochSecond(nanos / 1_000_000_000L, nanos % 1_000_000_000L).toString();
            assertThat(new ObjectMapper().readTree(Files.readString(root.resolve(".qwen-managed-storage.json")))
                    .path("birthTime").asText()).isEqualTo(expected);
            assertThat(guard.inspect("tenant", "storage")).contains("identity=match");
        } finally {
            probe.destroyForcibly();
        }
    }

    // 【補足】ネイティブ実装で、(1) ガードを作り直しても（＝サーバー再起動）登録は有効、(2) 更新時刻（mtime）が変わっても有効、
    // (3) マーカー内容が壊れたら拒否・戻せば復帰、(4) ルートを移動して同名ディレクトリを作り直しマーカーをコピーしても拒否、を確認する。
    // Linux では mtime を作成時刻と同じ値にして「mtime を作成時刻と取り違えていない」ことも確かめる。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs({org.junit.jupiter.api.condition.OS.MAC,
            org.junit.jupiter.api.condition.OS.LINUX})
    void nativeRegistrationSurvivesNewGuardAndMtimeChangesButRefusesRootReplacement() throws Exception {
        if ("Linux".equals(System.getProperty("os.name"))) {
            Files.setLastModifiedTime(root, FileTime.fromMillis(1));
        }
        var manager = new DataSourceTransactionManager(dataSource);
        var first = new WorkspaceStorageGuard(jdbc, manager, properties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
        String operation = UUID.randomUUID().toString();
        first.register("tenant", "storage", operation);
        var restarted = new WorkspaceStorageGuard(jdbc, manager, properties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader());
        if ("Linux".equals(System.getProperty("os.name"))) {
            FileTime birth = Files.readAttributes(root, BasicFileAttributes.class).creationTime();
            Files.setLastModifiedTime(root, birth);
            BasicFileAttributes ambiguous = Files.readAttributes(root, BasicFileAttributes.class);
            assertThat(ambiguous.lastModifiedTime()).isEqualTo(ambiguous.creationTime());
        }
        restarted.verify(binding);
        Files.createDirectory(root.resolve("another-child"));
        restarted.verify(binding);
        Path marker = root.resolve(".qwen-managed-storage.json");
        byte[] savedMarker = Files.readAllBytes(marker);
        Files.writeString(marker, "{}");
        assertUnavailable(() -> restarted.verify(binding));
        assertUnavailable(() -> restarted.register("tenant", "storage", operation));
        Files.write(marker, savedMarker);
        restarted.verify(binding);
        Path previous = root.resolveSibling("previous-native-root");
        Files.move(root, previous);
        Files.createDirectory(root);
        Files.createDirectory(root.resolve("child"));
        Files.write(root.resolve(".qwen-managed-storage.json"), savedMarker);
        assertUnavailable(() -> restarted.verify(binding));
        assertUnavailable(() -> restarted.register("tenant", "storage", operation));
    }

    // 【補足】未登録のストレージは verify できない（unverified）。登録後は別インスタンスからも検証が通る。
    // ルートを移動して新しいディレクトリに元のマーカーをコピーしても、識別情報（inode 等）が違うので identity=mismatch で拒否し、
    // 同じ操作 ID での再登録でも上書きできないことを確認する。
    @Test
    void requiresRegistrationAcrossInstancesAndRejectsReplacedRoot() throws Exception {
        WorkspaceStorageGuard first = guard();
        assertThat(first.inspect("tenant", "storage")).isEqualTo("unverified");
        assertUnavailable(() -> first.verify(binding));
        String operation = UUID.randomUUID().toString();
        first.register("tenant", "storage", operation);
        first.verify(binding);
        guard().verify(binding);
        assertThat(guard().inspect("tenant", "storage")).contains("state=ready revision=1", "holder=false identity=match marker=match");

        Path previous = temp.resolve("previous");
        Files.move(root, previous);
        Files.createDirectory(root);
        Files.createDirectory(root.resolve("child"));
        Files.copy(previous.resolve(".qwen-managed-storage.json"),
                root.resolve(".qwen-managed-storage.json"));
        assertUnavailable(() -> guard().verify(binding));
        assertThat(guard().inspect("tenant", "storage")).contains("identity=mismatch");
        assertUnavailable(() -> guard().register("tenant", "storage", operation));
    }

    // 【補足】マウント状態が READY でも、論理ストレージに移行フェンスが立っていれば verify も verifyProbe も拒否し、
    // フェンスのない別ストレージは影響を受けず、所有者行も変更しないことを確認する。
    @Test
    void probeEnforcesMigrationFenceEvenWhileMountIsReady() throws Exception {
        Path other = Files.createDirectory(temp.resolve("other")).toRealPath();
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new WorkspaceMount("tenant", "storage", root.toString()),
                new WorkspaceMount("tenant", "other", other.toString())));
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        guard().register("tenant", "other", UUID.randomUUID().toString());
        guard().verifyProbe(binding);
        var registrations = jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner ORDER BY physical_id");
        jdbc.update("UPDATE ma_storage SET fence_operation_id = ? WHERE tenant_id = ? AND storage_id = ?",
                UUID.randomUUID().toString(), "tenant", "storage");
        assertUnavailable(() -> guard().verify(binding));
        assertUnavailable(() -> guard().verifyProbe(binding));
        guard().verifyProbe(new ContextBinding("tenant", "other-workspace", 1, "other", ".", "config", 1));
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner ORDER BY physical_id"))
                .isEqualTo(registrations);
    }

    // 【補足】完了済みの移行記録に残る履歴ディレクトリの識別情報が、実在のディレクトリと一致しない場合は拒否し、DB を書き換えないことを確認する。
    @Test
    void probeRejectsCompletedMigrationWithMismatchedHistoryWithoutMutating() {
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        guard().verifyProbe(binding);
        new WorkspaceOperations(jdbc, "tenant").create(WorkspaceOperations.Kind.STORAGE_MIGRATION, UUID.randomUUID().toString(),
                WorkspaceOperations.values("storage_id", "storage", "state", "COMPLETED", "history_identity_json",
                        "{\"root\":\"" + temp.resolve("missing-history") + "\",\"hostId\":\"test-host\",\"device\":\"test-device\",\"inode\":\"missing\",\"birthTime\":\"missing\"}",
                        "target_registration_id", UUID.randomUUID().toString()));
        var registration = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        var migration = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation");
        assertUnavailable(() -> guard().verify(binding));
        assertUnavailable(() -> guard().verifyProbe(binding));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(registration);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation")).isEqualTo(migration);
    }

    // 【補足】このテストは別プロセスの JVM で下の main() を実行する。環境変数 QWEN_HOME（履歴ディレクトリの場所）を
    // テスト専用の値にする必要があり、実行中の JVM では環境変数を変更できないため。60 秒以内に終了コード 0 で終われば成功。
    @Test
    void historyProbeRetriesIoWithoutChangingAcquireOrStructuralVerdicts() throws Exception {
        Path home = Files.createDirectory(temp.resolve("home")).toRealPath();
        Path fixture = Files.createDirectory(temp.resolve("fork"));
        Path output = temp.resolve("history-probe.log");
        var builder = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")),
                WorkspaceStorageGuardTest.class.getName(), fixture.toString())
                .redirectErrorStream(true).redirectOutput(output.toFile());
        builder.environment().put("QWEN_HOME", home.toString());
        Process child = builder.start();
        try {
            assertThat(child.waitFor(60, TimeUnit.SECONDS)).isTrue();
            assertThat(child.exitValue()).withFailMessage(Files.readString(output)).isZero();
        } finally {
            if (child.isAlive()) {
                child.destroyForcibly();
                child.waitFor(10, TimeUnit.SECONDS);
            }
        }
    }

    // 【補足】上のテストから子プロセスとして起動される本体。手順:
    // 1. 正常な履歴ディレクトリ識別情報を持つ完了済み移行記録を作り、verifyProbe / verify が通ることを確認。
    // 2. 履歴ディレクトリの読み取りだけが I/O エラーになるガードでは、verifyProbe は「再試行可能」な workspace_unavailable、
    //    verify は「再試行不可」になる（一時的障害の扱いを経路で分ける）。DB は一切変わらない。
    // 3. 記録した識別情報が別ホスト、または壊れた JSON の場合は、構造的な問題なので verifyProbe も再試行不可で拒否する。
    public static void main(String[] args) throws Exception {
        var fixture = new WorkspaceStorageGuardTest();
        fixture.temp = Path.of(args[0]);
        fixture.setUp();
        Path history = Files.createDirectory(Path.of(System.getenv("QWEN_HOME")).resolve("file-history"));
        WorkspaceStorageGuard stable = fixture.guard();
        stable.register("tenant", "storage", UUID.randomUUID().toString());
        var attributes = Files.readAttributes(history, BasicFileAttributes.class);
        String identity = new ObjectMapper().writeValueAsString(new StorageIdentityReader.Identity(
                history.toString(), "test-host", "test-device", attributes.fileKey().toString(),
                attributes.creationTime().toInstant().toString()));
        String migrationId = UUID.randomUUID().toString();
        var migrationOperations = new WorkspaceOperations(fixture.jdbc, "tenant");
        migrationOperations.create(WorkspaceOperations.Kind.STORAGE_MIGRATION, migrationId,
                WorkspaceOperations.values("storage_id", "storage", "state", "COMPLETED", "history_identity_json", identity,
                        "target_registration_id", UUID.randomUUID().toString()));
        stable.verifyProbe(fixture.binding);
        stable.verify(fixture.binding);
        var lease = fixture.jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        var migration = fixture.jdbc.queryForList("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation");
        IOException fault = new IOException("Input/output error");
        var transientHistory = new WorkspaceStorageGuard(fixture.jdbc, new DataSourceTransactionManager(fixture.dataSource),
                fixture.properties, path -> {
                    if (path.equals(history)) {
                        throw fault;
                    }
                    return stable.migrationIdentity(path);
                });
        assertThatThrownBy(() -> transientHistory.verifyProbe(fixture.binding))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                    assertThat(error.getCause()).isSameAs(fault);
                });
        assertThatThrownBy(() -> transientHistory.verify(fixture.binding))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.isRetryable()).isFalse());
        assertThat(fixture.jdbc.queryForList("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(lease);
        assertThat(fixture.jdbc.queryForList("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation")).isEqualTo(migration);
        for (String invalid : List.of(identity.replace("test-host", "mismatched-host"), "{broken")) {
            migrationOperations.update(WorkspaceOperations.Kind.STORAGE_MIGRATION, migrationId, WorkspaceOperations.values("history_identity_json", invalid));
            assertThatThrownBy(() -> stable.verifyProbe(fixture.binding))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.isRetryable()).isFalse());
        }
    }

    // 【補足】ルートを削除して作り直した結果、偶然 inode 番号が再利用されても、作成時刻（ナノ秒の 1 桁差）が違えば別物として拒否することを確認する。
    // inode だけで同一性を判定すると、削除・再作成されたディレクトリを元のものと誤認してしまう。fence も含めて登録情報は変わらない。
    @Test
    void rejectsDeletedAndRestoredRootWhenInodeIsReusedButBirthTimeChanges() throws Exception {
        AtomicReference<String> birth = new AtomicReference<>("2026-09-30T00:00:00.123456789Z");
        StorageIdentityReader reader = path -> new StorageIdentityReader.Identity(
                path.toString(), "test-host", "same-device", "reused-inode", birth.get());
        var manager = new DataSourceTransactionManager(dataSource);
        var original = new WorkspaceStorageGuard(jdbc, manager, properties, reader);
        String operation = UUID.randomUUID().toString();
        original.register("tenant", "storage", operation);
        original.verify(binding);
        Path marker = root.resolve(".qwen-managed-storage.json");
        byte[] backup = Files.readAllBytes(marker);
        var registration = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        Files.delete(marker);
        Files.delete(root.resolve("child"));
        Files.delete(root);
        Files.createDirectory(root);
        Files.createDirectory(root.resolve("child"));
        Files.write(marker, backup);
        birth.set("2026-09-30T00:00:00.123456790Z");
        var restarted = new WorkspaceStorageGuard(jdbc, manager, properties, reader);
        assertThat(restarted.inspect("tenant", "storage"))
                .contains("identity=mismatch", "marker=match");
        assertUnavailable(() -> restarted.verify(binding));
        assertUnavailable(() -> restarted.register("tenant", "storage", operation));
        assertUnavailable(() -> restarted.fence("tenant", "storage", 1, UUID.randomUUID().toString()));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner"))
                .isEqualTo(registration);
    }

    // 【補足】DB に保存された作成時刻が欠けている場合は照合できないので、安全側に倒して mismatch として拒否する。
    @Test
    void refusesMissingPersistedBirthTime() {
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        jdbc.update("UPDATE ma_storage_owner SET mount_birth_time = NULL");
        assertUnavailable(() -> guard().verify(binding));
        assertThat(guard().inspect("tenant", "storage")).contains("identity=mismatch");
    }

    // 【補足】識別情報が読めない（I/O エラー）場合、inspect は「不一致」と断定せず identity=unavailable と報告する（運用者が原因を誤解しないため）。
    @Test
    void reportsUnreadableIdentityWithoutClaimingMismatch() {
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        var unavailable = new WorkspaceStorageGuard(jdbc,
                new DataSourceTransactionManager(dataSource), properties, path -> {
                    throw new IOException("identity is unreadable");
                });
        assertThat(unavailable.inspect("tenant", "storage"))
                .contains("identity=unavailable", "marker=match");
        assertUnavailable(() -> unavailable.verify(binding));
    }

    // 【補足】ユーザーの承認応答（action response）を Hosted Harness へ届ける経路で、マウントの読み取りが一時的に失敗した場合の扱いを検証する。
    // 1. 一時的失敗中の resolveAction は「再試行可能」な workspace_unavailable で失敗し、Harness への送信は行われない。
    // 2. 同じ状況で通常の verify は再試行不可（取得経路の判定は変えない）。
    // 3. 読み取りが回復すれば同じ応答を再送でき、Harness に届く。
    // QwenHostedHarnessConnector の依存（セッションストア、Harness クライアント等）は Mockito のモック／spy で差し替え、
    // ReflectionTestUtils で private フィールド client を注入している。
    @Test
    void actionResponseRetriesAMomentaryMountReadWithoutChangingAcquireVerdicts() {
        AtomicInteger unreadable = new AtomicInteger();
        var manager = new DataSourceTransactionManager(dataSource);
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties, path -> {
            if (unreadable.get() != 0) {
                throw new IOException("momentary mount failure");
            }
            return new StorageIdentityReader.Identity(path.toString(), "host", "device", "inode",
                    "2026-10-07T00:00:00Z");
        });
        guard.register("tenant", "storage", UUID.randomUUID().toString());
        String sessionId = UUID.randomUUID().toString();
        var session = new SessionRecord("tenant", sessionId, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                binding, "default", "hosted-workspace-files/1");
        var execution = spy(com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager, guard)));
        doNothing().when(execution).authorizeActionResponse(session);
        doNothing().when(execution).authorizePassiveAttachment(session);
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant", sessionId)).thenReturn(session);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant", sessionId)).thenReturn("default");
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        String bootId = UUID.randomUUID().toString();
        when(capabilities.getBootId()).thenReturn(bootId);
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(bootId);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.loadSession(any())).thenReturn(attached);
        ReflectionTestUtils.setField(connector, "client", client);
        var response = new ObjectMapper().createObjectNode().put("optionId", "allow")
                .put("inputRevision", 1).put("policyRevision", "policy");
        unreadable.set(1);
        assertThatThrownBy(() -> connector.resolveAction("tenant", sessionId, "action", response))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                    assertThat(error.getCause()).isInstanceOf(IOException.class);
                });
        verify(client, never()).resolveAction(any(), any(), any(), anyLong(), any());
        assertThatThrownBy(() -> guard.verify(binding))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.isRetryable()).isFalse());
        unreadable.set(0);
        connector.resolveAction("tenant", sessionId, "action", response);
        verify(client).resolveAction(attached, "action", "allow", 1L, "policy");
        // Positive control: the probe-only retry leaves the shared acquire
        // path's verdict untouched — a settled mount still authorizes.
        // 正の対照。検査だけを再試行しても共有の取得経路の判定は変化せず、確定済みのマウントを引き続き
        // 認可する。
        guard.verify(binding);
    }

    // 【補足】承認応答の配送時、作成者の権限が取り消された・レジストリが ACTIVE でない、といった「運用者が戻せる」理由の拒否は
    // 再試行可能に保ち、権限が戻れば応答が届くことを確認する。一方、再登録による世代の食い違いのような構造的な問題は終端（再試行不可）のまま。
    @Test
    void actionResponseRetriesARevokedGrantWhileKeepingStructuralRefusalsTerminal() {
        var manager = new DataSourceTransactionManager(dataSource);
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties, path ->
                new StorageIdentityReader.Identity(path.toString(), "host", "device", "inode",
                        "2026-10-07T00:00:00Z"));
        guard.register("tenant", "storage", UUID.randomUUID().toString());
        // The action-response authority is derived from the real grant rows,
        // not injected.
        // アクション応答の権限は注入せず、本物の許可行から導く。
        var execution = spy(com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager, guard)));
        var bound = new ContextBinding("tenant", "workspace", 1, "storage", "child",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        String sessionId = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                + " gmt_create, gmt_modified, workspace_id, workspace_generation, workspace_storage_id,"
                + " cwd_relative, context_config_ref, context_revision, workspace_config_ref,"
                + " workspace_policy_ref) VALUES ('tenant', ?, 'qwen-code', 'ACTIVE', 0, 0,"
                + " 'workspace', 1, 'storage', 'child', ?, 1, ?, ?)",
                sessionId, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id,"
                + " workspace_generation, storage_id, display_name, config_ref, policy_ref, state)"
                + " VALUES ('tenant', 'workspace', 1, 'storage', 'workspace', ?, ?, 'ACTIVE')",
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("UPDATE ma_session SET creator_actor_key = ?, owner_actor_key = ? WHERE tenant_id = 'tenant' AND session_id = ?",
                "owner", "owner", sessionId);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id,"
                + " role) VALUES ('tenant', 'workspace', ?, 'OPERATOR')",
                "owner".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        var session = new SessionRecord("tenant", sessionId, "qwen-code", null,
                null, "ACTIVE", null, null, 0, 0, 0, 1, 1, null, 1,
                bound, "default", "hosted-workspace-files/1");
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant", sessionId)).thenReturn(session);
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant", sessionId)).thenReturn("default");
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var connector = new QwenHostedHarnessConnector(properties, sessions, execution, actions);
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        String bootId = UUID.randomUUID().toString();
        when(capabilities.getBootId()).thenReturn(bootId);
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(bootId);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.loadSession(any())).thenReturn(attached);
        ReflectionTestUtils.setField(connector, "client", client);
        var response = new ObjectMapper().createObjectNode().put("optionId", "allow")
                .put("inputRevision", 1).put("policyRevision", "policy");
        doAnswer(invocation -> {
            invocation.callRealMethod();
            assertThat(jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                    + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace'")).isEqualTo(1);
            return null;
        }).doCallRealMethod().when(execution).authorizeActionResponse(session);
        assertThatThrownBy(() -> connector.resolveAction("tenant", sessionId, "action", response))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
        // A revoked creation grant is operator-reversible: the refusal must
        // stay retryable so a restored grant still delivers the answer.
        // 取り消された作成許可は運用者が戻せる。許可を戻したときに応答を配送できるよう、拒否を再試行可能
        // に保つ必要がある。
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace'");
        assertThatThrownBy(() -> connector.resolveAction("tenant", sessionId, "action", response))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
        // So is a registry that left ACTIVE.
        // レジストリが ACTIVE でなくなった場合も同様である。
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'"
                + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace'");
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'"
                + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace'");
        assertThatThrownBy(() -> connector.resolveAction("tenant", sessionId, "action", response))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isTrue();
                });
        verify(client, never()).resolveAction(any(), any(), any(), anyLong(), any());
        // Restored, the committed decision reaches the Harness.
        // 許可を元に戻すと、コミット済みの決定が Harness に届く。
        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE'"
                + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace'");
        connector.resolveAction("tenant", sessionId, "action", response);
        verify(client).resolveAction(attached, "action", "allow", 1L, "policy");
        // Generation drift after a re-registration stays structural: the
        // terminal exit keeps its verdict.
        // 再登録後の世代の食い違いは引き続き構造上の問題なので、終端の分岐ではその判定を維持する。
        jdbc.update("UPDATE ma_workspace SET workspace_generation = 2"
                + " WHERE tenant_id = 'tenant' AND workspace_id = 'workspace'");
        assertThatThrownBy(() -> connector.resolveAction("tenant", sessionId, "action", response))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                    assertThat(error.isRetryable()).isFalse();
                });
        verify(client).resolveAction(any(), any(), any(), anyLong(), any());
    }

    // 【補足】マーカーファイルがディレクトリやシンボリックリンクに置き換えられている場合は marker=unavailable として拒否し、
    // 登録・フェンスもできず、DB の登録情報は変わらない。元のファイルに戻せば再び検証が通る。
    @Test
    void refusesDirectoryAndSymlinkMarkersWithoutChangingRegistration() throws Exception {
        String operation = UUID.randomUUID().toString();
        guard().register("tenant", "storage", operation);
        var registration = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        Path marker = root.resolve(".qwen-managed-storage.json");
        Path saved = temp.resolve("marker-backup");
        Files.move(marker, saved);
        Files.createDirectory(marker);
        assertUnavailable(() -> guard().verify(binding));
        assertThat(guard().inspect("tenant", "storage")).contains("marker=unavailable");
        assertUnavailable(() -> guard().register("tenant", "storage", operation));
        assertUnavailable(() -> guard().fence("tenant", "storage", 1, UUID.randomUUID().toString()));
        Files.delete(marker);
        Files.createSymbolicLink(marker, saved);
        assertUnavailable(() -> guard().verify(binding));
        assertThat(guard().inspect("tenant", "storage")).contains("marker=unavailable");
        assertUnavailable(() -> guard().register("tenant", "storage", operation));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner"))
                .isEqualTo(registration);
        Files.delete(marker);
        Files.move(saved, marker);
        guard().verify(binding);
    }

    // 【補足】ネイティブコマンド（stat 等）の出力 "デバイス|inode|作成時刻" を解析する verifiedNativeBirthTime の入力検査。
    // デバイス・inode が違う、ナノ秒が違う、"-"（不明）、エポック 0、存在しない日付（2 月 30 日）、余分なフィールド付きはすべて IOException。
    @Test
    void nativeBirthEvidenceRequiresTheSameRootAndFullNanosecondBirthTime() throws Exception {
        FileTime birth = FileTime.from(Instant.parse("2026-09-30T00:00:00.123456789Z"));
        String evidence = "7|42|2026-09-30 00:00:00.123456789 +0000";
        assertThat(com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader.verifiedNativeBirthTime(evidence, "7", "42", birth))
                .isEqualTo(birth.toInstant().toString());
        for (String invalid : List.of(
                "8|42|2026-09-30 00:00:00.123456789 +0000",
                "7|43|2026-09-30 00:00:00.123456789 +0000",
                "7|42|2026-09-30 00:00:00.987654321 +0000",
                "7|42|-",
                "7|42|1970-01-01 00:00:00.000000000 +0000",
                "7|42|2026-02-30 00:00:00.123456789 +0000",
                evidence + "|extra")) {
            assertThatThrownBy(() -> com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader.verifiedNativeBirthTime(invalid, "7", "42", birth))
                    .isInstanceOf(IOException.class);
        }
    }

    // 【補足】verifiedBirthTime(作成時刻, 更新時刻) は、作成時刻が更新時刻と同じ（OS が作成時刻を持たず mtime で代用している疑い）か
    // 0 の場合は IOException とし、mtime を識別情報として使わないことを確認する。
    @Test
    void rejectsUnavailableAndAmbiguousBirthTimeWithoutUsingDirectoryMtimeAsIdentity() throws Exception {
        FileTime birth = FileTime.from(Instant.parse("2026-09-30T00:00:00.123456789Z"));
        assertThatThrownBy(() -> com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader.verifiedBirthTime(birth, birth))
                .isInstanceOf(java.io.IOException.class);
        assertThatThrownBy(() -> com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader.verifiedBirthTime(FileTime.fromMillis(0), birth))
                .isInstanceOf(java.io.IOException.class);
        assertThat(com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader.verifiedBirthTime(birth, FileTime.fromMillis(1)))
                .isEqualTo("2026-09-30T00:00:00.123456789Z");
        assertThat(com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader.verifiedBirthTime(birth, FileTime.fromMillis(2)))
                .isEqualTo("2026-09-30T00:00:00.123456789Z");
    }

    // 【補足】登録の再試行は、途中で止まった元の操作 ID でのみ許され、別の操作 ID では拒否される。
    // 登録後にマーカーファイルが消えた場合、verify は拒否し、再登録でマーカーを勝手に作り直さない（差し替えを正当化しないため）。
    @Test
    void retriesOnlyOriginalRegistrationAndNeverRecreatesMissingMarker() throws Exception {
        String operation = UUID.randomUUID().toString();
        guard().register("tenant", "storage", operation);
        assertUnavailable(() -> guard().register("tenant", "storage", UUID.randomUUID().toString()));
        jdbc.update("UPDATE ma_storage_owner"
                + " SET mount_state = 'UNVERIFIED', mount_revision = 0, mount_operation_id = ?",
                operation);
        assertUnavailable(() -> guard().register("tenant", "storage", UUID.randomUUID().toString()));
        guard().register("tenant", "storage", operation);
        assertThat(jdbc.queryForObject("SELECT mount_revision FROM ma_storage_owner",
                Long.class)).isEqualTo(1);
        Files.delete(root.resolve(".qwen-managed-storage.json"));
        assertUnavailable(() -> guard().verify(binding));
        assertThat(guard().inspect("tenant", "storage")).contains("marker=unavailable");
        assertUnavailable(() -> guard().register("tenant", "storage", operation));
        assertThat(Files.exists(root.resolve(".qwen-managed-storage.json"))).isFalse();
    }

    // 【補足】フェンスはリビジョンが完全一致する場合だけ設置でき、同じ操作 ID なら再実行しても成功（冪等）、別操作 ID は拒否。
    // フェンス中は verify が拒否される。restoreOriginal は同じ操作 ID のみ許可され、解除後はリビジョンが 2 に上がり、
    // 古いリビジョン 1 でのフェンスはもうできない。
    @Test
    void persistedFenceBlocksNewWorkAndRequiresExactRevision() {
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        String operation = UUID.randomUUID().toString();
        assertUnavailable(() -> guard().fence("tenant", "storage", 0, operation));
        guard().fence("tenant", "storage", 1, operation);
        guard().fence("tenant", "storage", 1, operation);
        assertThat(guard().inspect("tenant", "storage")).contains("state=fenced revision=1", "operation=" + operation);
        assertUnavailable(() -> guard().verify(binding));
        assertUnavailable(() -> guard().fence("tenant", "storage", 1,
                UUID.randomUUID().toString()));
        assertThat(jdbc.queryForObject("SELECT mount_operation_id"
                + " FROM ma_storage_owner", String.class)).isEqualTo(operation);
        assertUnavailable(() -> guard().restoreOriginal("tenant", "storage", 1,
                UUID.randomUUID().toString()));
        guard().restoreOriginal("tenant", "storage", 1, operation);
        guard().restoreOriginal("tenant", "storage", 1, operation);
        assertThat(guard().inspect("tenant", "storage")).contains("state=ready revision=2", "identity=match marker=match");
        assertUnavailable(() -> guard().fence("tenant", "storage", 1, operation));
        guard().verify(binding);
    }

    // 【補足】同じ操作 ID の登録が 2 スレッドで同時に走った場合でも、最終的に 1 つの登録（リビジョン 1）に収束することを検証する。
    // DataSourceTransactionManager の doCommit をオーバーライドし、両スレッドが 1 回目のコミット（準備段階）を終えるまで
    // CountDownLatch で待ち合わせて、競合のタイミングを確実に作り出している。
    @Test
    void concurrentRegistrationConvergesAfterBothPreparedTransactionsCommit() throws Exception {
        CountDownLatch prepared = new CountDownLatch(2);
        ThreadLocal<Integer> commits = ThreadLocal.withInitial(() -> 0);
        DataSourceTransactionManager manager = new DataSourceTransactionManager(dataSource) {
            @Override
            protected void doCommit(DefaultTransactionStatus status) {
                super.doCommit(status);
                commits.set(commits.get() + 1);
                if (commits.get() == 1) {
                    prepared.countDown();
                    try {
                        if (!prepared.await(5, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("Both registrations must prepare");
                        }
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(error);
                    }
                }
            }
        };
        String operation = UUID.randomUUID().toString();
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> guard(manager).register("tenant", "storage", operation));
            var second = executor.submit(() -> guard(manager).register("tenant", "storage", operation));
            first.get(10, TimeUnit.SECONDS);
            second.get(10, TimeUnit.SECONDS);
        }
        assertThat(jdbc.queryForObject("SELECT mount_revision FROM ma_storage_owner",
                Long.class)).isEqualTo(1);
        guard().verify(binding);
        guard().register("tenant", "storage", operation);
    }

    // 【補足】READY への更新はコミットされたのに、その応答（acknowledgment）が失われて例外になった場合を模擬する（2 回目の doCommit 後に例外）。
    // 同じ操作 ID で再登録すると、DB を変えずに成功として扱われ、以後の verify も通ることを確認する（ネットワーク障害時の再試行の安全性）。
    @Test
    void retriesRegistrationAfterReadyCommitAcknowledgmentIsLost() {
        AtomicInteger commits = new AtomicInteger();
        DataSourceTransactionManager manager = new DataSourceTransactionManager(dataSource) {
            @Override
            protected void doCommit(DefaultTransactionStatus status) {
                super.doCommit(status);
                if (commits.incrementAndGet() == 2) {
                    throw new IllegalStateException("READY acknowledgment lost");
                }
            }
        };
        String operation = UUID.randomUUID().toString();
        assertThatThrownBy(() -> guard(manager).register("tenant", "storage", operation))
                .isInstanceOf(IllegalStateException.class);
        var committed = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertThat(committed.get("mount_state")).isEqualTo("READY");
        guard().register("tenant", "storage", operation);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(committed);
        guard().verify(binding);
    }

    // 【補足】解放済み（RELEASED）でもストレージ所属（execution_storage_id / member_count）が残っているランタイムセッションがあると、
    // 再登録・フェンス・復旧登録・restoreOriginal といった物理的な手順をすべて拒否することを確認する（使用者が残っている可能性があるため）。
    // ただし restoreOriginal が一度完了した後の再実行（replay）は、新たに所属が付いていても成功し、その所属を消さない。
    @Test
    void retainedReleasedMembershipBlocksPhysicalStepsAndPreservesCompletedRestoreReplay() throws Exception {
        String registration = UUID.randomUUID().toString();
        var guard = guard();
        guard.register("tenant", "storage", registration);
        String key = jdbc.queryForObject("SELECT physical_id FROM ma_storage_owner", String.class);
        jdbc.update("INSERT INTO ma_runtime_session (scope_id, runtime_session_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class, harness_session_id, turn_kind,"
                + " binding_id, runtime_generation, session_state, record_version, last_active_at, execution_storage_id)"
                + " VALUES (?, 'retained', 'tenant', 'workspace', '1', '/workspace', 'digest', 'session', 'session',"
                + " 'bootstrap', 'binding', 1, 'RELEASED', 0, 1, ?)", "a".repeat(64), key);
        jdbc.update("UPDATE ma_storage_owner SET member_count = 1 WHERE physical_id = ?", key);
        assertThat(guard.inspect("tenant", "storage")).contains("holder=true");
        assertUnavailable(() -> guard.register("tenant", "storage", registration));
        String operation = UUID.randomUUID().toString();
        assertUnavailable(() -> guard.fence("tenant", "storage", 1, operation));
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL WHERE runtime_session_id = ?", "retained");
        jdbc.update("UPDATE ma_storage_owner SET member_count = 0 WHERE physical_id = ?", key);
        guard.fence("tenant", "storage", 1, operation);
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = ?", key, "retained");
        jdbc.update("UPDATE ma_storage_owner SET member_count = 1 WHERE physical_id = ?", key);
        assertUnavailable(() -> guard.recoveryRegistration("tenant", "storage", 1, operation));
        assertUnavailable(() -> guard.restoreOriginal("tenant", "storage", 1, operation));
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL WHERE runtime_session_id = ?", "retained");
        jdbc.update("UPDATE ma_storage_owner SET member_count = 0 WHERE physical_id = ?", key);
        guard.restoreOriginal("tenant", "storage", 1, operation);
        jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE runtime_session_id = ?", key, "retained");
        guard.restoreOriginal("tenant", "storage", 1, operation);
        assertThat(jdbc.queryForObject("SELECT execution_storage_id FROM ma_runtime_session WHERE runtime_session_id = ?", String.class, "retained"))
                .isEqualTo(key);
    }

    // 【補足】restoreOriginal 完了後の再実行は、新しい保持者（holder_id）を上書きしない。
    // また再実行時も物理状態を確認し、マーカーが消えている・ルートが差し替えられている場合は拒否する（DB は変えない）。
    @Test
    void restoreRetryVerifiesPhysicalStateAndPreservesNewHolder() throws Exception {
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        String operation = UUID.randomUUID().toString();
        guard().fence("tenant", "storage", 1, operation);
        guard().restoreOriginal("tenant", "storage", 1, operation);
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'new-holder'");
        var committed = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        guard().restoreOriginal("tenant", "storage", 1, operation);
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(committed);
        Path marker = root.resolve(".qwen-managed-storage.json");
        byte[] original = Files.readAllBytes(marker);
        Files.delete(marker);
        assertUnavailable(() -> guard().restoreOriginal("tenant", "storage", 1, operation));
        Files.write(marker, original);
        Files.move(root, temp.resolve("old-root"));
        Files.createDirectory(root);
        Files.write(root.resolve(".qwen-managed-storage.json"), original);
        assertUnavailable(() -> guard().restoreOriginal("tenant", "storage", 1, operation));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(committed);
    }

    // 【補足】フェンス中に inspect すると、ルートの差し替え（identity=mismatch, marker=unavailable）や保持者の存在を報告するだけで、
    // DB もファイルも変更しない（調査用の読み取り専用操作）ことを確認する。
    @Test
    void fencedInspectionReportsPhysicalDamageAndHolderWithoutMutating() throws Exception {
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        String operation = UUID.randomUUID().toString();
        guard().fence("tenant", "storage", 1, operation);
        jdbc.update("UPDATE ma_storage_owner SET holder_id = 'retained-owner'");
        Files.move(root, temp.resolve("old-root"));
        Files.createDirectory(root);
        var committed = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        assertThat(guard().inspect("tenant", "storage"))
                .contains("state=fenced revision=1", "operation=" + operation,
                        "holder=true", "identity=mismatch", "marker=unavailable");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(committed);
        assertThat(Files.exists(root.resolve(".qwen-managed-storage.json"))).isFalse();
    }

    // 【補足】同じ操作 ID のフェンスを 2 スレッドで同時に実行しても両方成功して 1 つに収束し、別の操作 ID のフェンスは拒否される。
    @Test
    void sameOperationConcurrentFencesConvergeAndOtherOperationsRefuse() throws Exception {
        guard().register("tenant", "storage", UUID.randomUUID().toString());
        String operation = UUID.randomUUID().toString();
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> guard().fence("tenant", "storage", 1, operation));
            var second = executor.submit(() -> guard().fence("tenant", "storage", 1, operation));
            first.get(10, TimeUnit.SECONDS);
            second.get(10, TimeUnit.SECONDS);
        }
        assertUnavailable(() -> guard().fence("tenant", "storage", 1, UUID.randomUUID().toString()));
        assertThat(guard().inspect("tenant", "storage")).contains("operation=" + operation);
    }

    // 【補足】実ファイルシステムの属性（fileKey = inode 相当、creationTime）から識別情報を作るガードを生成する。
    // ディレクトリでない、または実パスと一致しない（シンボリックリンク経由など）場合は IOException を投げる。
    private WorkspaceStorageGuard guard() {
        return guard(new DataSourceTransactionManager(dataSource));
    }

    private WorkspaceStorageGuard guard(PlatformTransactionManager manager) {
        return new WorkspaceStorageGuard(jdbc, manager, properties, path -> {
            BasicFileAttributes attributes = Files.readAttributes(path,
                            BasicFileAttributes.class);
            if (!attributes.isDirectory() || !path.equals(path.toRealPath())) {
                throw new java.io.IOException("Root changed");
            }
            return new StorageIdentityReader.Identity(path.toString(), "test-host",
            "test-device", attributes.fileKey().toString(), attributes.creationTime().toInstant().toString());
        });
    }

    // 【補足】処理が RuntimeBrokerException（コード workspace_unavailable）で拒否されることを確認する共通アサーション。
    private static void assertUnavailable(Runnable action) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
    }
}
