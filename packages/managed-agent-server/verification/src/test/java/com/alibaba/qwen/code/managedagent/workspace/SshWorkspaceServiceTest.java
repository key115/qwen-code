package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.provisioning.ssh.SshConnectionManager;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SshWorkspaceService（SSH 接続先ノード上のディレクトリを、マネージドエージェントの
// ワークスペースとして登録する非同期サービス）の単体テスト。
// - DB は UUID 付きの H2 インメモリ DB（MySQL 互換）をテストごとに新規作成し、ManagedSchema.initialize で本番と同じスキーマを作る。
// - SSH 通信（SshConnectionManager.bootstrap）だけをモックにし、ノードが返す「識別情報 identity（root/hostId/device/inode/birthTime）」
//   と「登録の印 marker（ノード上に書かれた登録 ID 入りの記録）」をテストから差し替える。
// - 登録の流れ: create（操作 operation を pending で記録）→ バックグラウンドで register-storage → completed / failed。
//   ノード応答が失われた等で結果不明になった操作は「保留（parked, 状態 recovery_blocked）」になり、
//   後で read()（読み取り専用の probe で証拠収集）→ settle()（確定）で決着させる。
class SshWorkspaceServiceTest {
    private ManagedAgentProperties properties;
    private JdbcSshWorkspaceStore store;
    private SshConnectionManager connections;
    private org.springframework.jdbc.core.JdbcTemplate jdbc;

    // 【補足】ノード "mac"（許可ルート /work、Qwen 固定バージョン 0.25.1、tenant/actor にのみアクセス許可）を設定し、
    // 新しい H2 DB とストアを用意する。runtime-broker は有効だが、SSH 受付（ssh.enabled）は既定で無効のまま。
    @BeforeEach
    void setup() {
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "test-host",
                "/node", "/cli.js", "/state", List.of("/work"), 41270, "0.25.1",
                List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        var source = new DriverManagerDataSource("jdbc:h2:mem:ssh-service-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = new JdbcSshWorkspaceStore(jdbc, new DataSourceTransactionManager(source));
        connections = mock(SshConnectionManager.class);
    }

    // 【補足】SSH 受付が無効な間は一覧が unsupported・check は拒否。有効化後は、アクセス許可されたアクター（actor）にだけ
    // ノードが見え、許可されていないアクター（other）は一覧が空で create も拒否されることを検証する。
    @Test
    void requiresEnabledAdmissionAndExactActorGrant() {
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(service.list("tenant", "actor").supported()).isFalse();
            assertThatThrownBy(() -> service.check("tenant", "actor", "mac", "/work/project"))
                    .isInstanceOf(ManagedAgentException.class);
            properties.getRuntimeBroker().getSsh().setEnabled(true);
            assertThat(service.list("tenant", "actor").data()).hasSize(1);
            assertThat(service.list("tenant", "other").data()).isEmpty();
            assertThatThrownBy(() -> service.create("tenant", "other", "mac", "/work/project", "Project", "key"))
                    .isInstanceOf(ManagedAgentException.class);
        }
    }

    // 【補足】ブローカー自体が無効化されても、既存の pending 操作は照会でき、同じ冪等キー（idempotency key "key"）での
    // create は既存の操作 ID を返す（再送の再生 replay）。新しい処理はエグゼキューターに投入されず（taskCount=0）、
    // 新しいキーでの create は拒否される。操作は pending のまま失敗扱いにならず、SSH にも触れない。
    @Test
    void aDisabledBrokerPreservesPendingRegistrationQueriesAndReplays() {
        var pending = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        properties.getRuntimeBroker().setEnabled(false);
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(service.configured()).isFalse();
            assertThat(service.list("tenant", "actor").supported()).isFalse();
            assertThat(service.get("tenant", "actor", pending.operationId()).status()).isEqualTo("pending");
            assertThat(service.create("tenant", "actor", "mac", "/work/project", "Project", "key").operationId())
                    .isEqualTo(pending.operationId());
            var executor = (ThreadPoolExecutor) ReflectionTestUtils.getField(service, "executor");
            assertThat(executor).isNotNull();
            assertThat(executor.getTaskCount()).isZero();
            assertThatThrownBy(() -> service.create("tenant", "actor", "mac", "/work/project", "Project", "new-key"))
                    .isInstanceOf(ManagedAgentException.class);
        }
        assertThat(store.get("tenant", "actor", pending.operationId()).status()).isEqualTo("pending");
        assertThat(store.get("tenant", "actor", pending.operationId()).failureCode()).isNull();
        verifyNoInteractions(connections);
    }

    // 【補足】SSH ノード設定が外された（バックエンド未選択）間は、保留中の登録の判定は unknown のまま recovery_blocked を保ち、
    // ストレージ所有者の行（ma_storage_owner）も消さない。ノード設定を戻すと probe で marker を確認でき、completed に確定する。
    @Test
    void anUnselectedSshBackendPreservesParkedRegistrationUntilItIsRestored() {
        var intent = parkedReservation();
        var nodes = properties.getRuntimeBroker().getSsh().getNodes();
        properties.getRuntimeBroker().getSsh().setNodes(List.of());
        try (var service = new SshWorkspaceService(properties, store, null)) {
            var parked = service.parked(10).getFirst();
            assertThat(service.read(parked)).contains(AcceptanceVerdict.unknown());
            assertThat(service.get("tenant", "actor", intent.operationId()).status()).isEqualTo("recovery_blocked");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isEqualTo(1);
        verifyNoInteractions(connections);
        properties.getRuntimeBroker().getSsh().setNodes(nodes);
        probeReturns(IDENTITY, marker(intent));
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(reconcile(service, intent)).isEqualTo(AcceptanceVerdict.committed());
            assertThat(service.get("tenant", "actor", intent.operationId()).status()).isEqualTo("completed");
        }
    }

    // 【補足】サービスの close() は、借りているだけの SSH 接続マネージャーを閉じない（所有者は別の Bean のため）。
    @Test
    void closingTheServiceLeavesBorrowedConnectionsWithTheirOwner() {
        var service = new SshWorkspaceService(properties, store, connections);
        service.close();
        verify(connections, never()).close();
    }

    // 【補足】正常系の登録の一連の流れを検証する:
    //   1. bootstrap（SSH 呼び出し）が SQL トランザクションの外で実行されること（遅いネットワーク処理で DB ロックを握らない）
    //   2. create 後、非同期処理をポーリングして completed になること
    //   3. SSH 受付を無効化しても完了済み操作は照会でき、同じキー＋同じ内容の create は同じ操作を返す
    //   4. 同じキーで別パスなら "another request" で拒否、新しいキーは拒否、他アクターからの照会も拒否
    @Test
    void completesRegistrationOutsideSqlTransactionsAndQueriesAfterAdmissionDisabled() throws Exception {
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        var marker = new AtomicReference<Map<String, Object>>();
        Map<String, Object> identity = Map.of("root", "/work/project", "hostId", "host", "device", "1", "inode", "2", "birthTime", "3");
        when(connections.bootstrap(any(), any())).thenAnswer(invocation -> {
            assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
            Map<String, Object> request = invocation.getArgument(1);
            if ("register-storage".equals(request.get("operation"))) {
                marker.set(SshWorkspaceStore.object(request, "marker"));
                return Map.of("identity", identity, "marker", marker.get());
            }
            var result = new LinkedHashMap<String, Object>();
            result.put("platform", "darwin");
            result.put("nodeVersion", "22.22.3");
            result.put("qwenVersion", "0.25.1");
            result.put("identity", identity);
            result.put("marker", marker.get());
            return result;
        });
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(service.check("tenant", "actor", "mac", "/work/project").canonicalPath()).isEqualTo("/work/project");
            var operation = service.create("tenant", "actor", "mac", "/work/project", "Project", "key");
            long until = System.nanoTime() + java.time.Duration.ofSeconds(5).toNanos();
            while (!"completed".equals(operation.status()) && System.nanoTime() < until) {
                Thread.sleep(10);
                operation = service.get("tenant", "actor", operation.operationId());
            }
            assertThat(operation.status()).isEqualTo("completed");
            String operationId = operation.operationId();
            properties.getRuntimeBroker().getSsh().setEnabled(false);
            assertThat(service.get("tenant", "actor", operation.operationId()).workspaceId()).isEqualTo(operation.workspaceId());
            assertThat(service.create("tenant", "actor", "mac", "/work/project", "Project", "key").operationId())
                    .isEqualTo(operation.operationId());
            assertThatThrownBy(() -> service.create("tenant", "actor", "mac", "/other", "Project", "key"))
                    .isInstanceOf(ManagedAgentException.class).hasMessageContaining("another request");
            assertThatThrownBy(() -> service.create("tenant", "actor", "mac", "/work/project", "Project", "new-key"))
                    .isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(() -> service.get("tenant", "other", operationId)).isInstanceOf(ManagedAgentException.class);
        }
    }

    // 【補足】ノード側の Qwen バージョンが設定の固定バージョン（pinned version）と違えば check は拒否する。
    @Test
    void refusesAnUnmatchedQwenInstallation() {
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        when(connections.bootstrap(any(), any())).thenReturn(Map.of("qwenVersion", "old"));
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThatThrownBy(() -> service.check("tenant", "actor", "mac", "/work/project"))
                    .isInstanceOf(ManagedAgentException.class).hasMessageContaining("pinned version");
        }
    }

    // D7-2: a parked registration reads its node, read-only, and settles
    // from what the node holds; the node is never asked to register again.
    // D7-2。保留した登録は、そのノードを読み取り専用で調べ、そこに存在するものを証拠に確定する。
    // ノードに登録をやり直すよう求めることはない。
    // 【補足】ノード上に自分の登録の marker が書かれていれば（＝登録は成功していた）、completed に確定する。
    @Test
    void aParkedRegistrationWhoseMarkerLandedCompletes() {
        var intent = parkedReservation();
        probeReturns(IDENTITY, marker(intent));
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(reconcile(service, intent)).isEqualTo(AcceptanceVerdict.committed());
            var completed = service.get("tenant", "actor", intent.operationId());
            assertThat(completed.status()).isEqualTo("completed");
            assertThat(completed.workspaceId()).isEqualTo(intent.workspaceId());
        }
        assertOnlyProbed();
    }

    // 【補足】識別情報は一致するが marker が無ければ登録は失敗と確定し、予約していたディレクトリの所有者行も解放する。
    @Test
    void aParkedRegistrationWithoutItsMarkerFailsAndReleasesTheDirectory() {
        var intent = parkedReservation();
        probeReturns(IDENTITY, null);
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(reconcile(service, intent))
                    .isEqualTo(AcceptanceVerdict.notCommitted("workspace_registration_failed"));
            var failed = service.get("tenant", "actor", intent.operationId());
            assertThat(failed.status()).isEqualTo("failed");
            assertThat(failed.failureCode()).isEqualTo("workspace_registration_failed");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage_owner", Integer.class)).isZero();
        assertOnlyProbed();
    }

    // 【補足】同じパスでも inode が違う（ディレクトリが別物に置き換わった）なら identity 不一致で失敗と確定する。
    @Test
    void anotherDirectoryAtTheRootFailsTheRegistration() {
        var intent = parkedReservation();
        var replaced = new LinkedHashMap<>(IDENTITY);
        replaced.put("inode", "99");
        probeReturns(replaced, null);
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(reconcile(service, intent))
                    .isEqualTo(AcceptanceVerdict.notCommitted("ssh_runtime_identity_mismatch"));
        }
        assertOnlyProbed();
    }

    // Nothing proven: another registration's marker, a node that no longer
    // admits the actor, and an unreadable node all leave it parked.
    // 別の登録の印しかない場合、ノードがそのアクターを受け付けなくなった場合、ノードを読めない場合は
    // いずれも証明にならず、保留を続ける。
    // 【補足】前半: 他の登録の marker → unknown、ノードに到達できない → read が例外。
    // 後半: ノードのアクセス許可から actor が外れた場合は、ノードに問い合わせすらせず unknown にとどめる。
    @Test
    void unprovenEvidenceKeepsTheRegistrationParked() {
        var intent = parkedReservation();
        var foreign = new LinkedHashMap<>(marker(intent));
        foreign.put("registrationId", UUID.randomUUID().toString());
        probeReturns(IDENTITY, foreign);
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(reconcile(service, intent)).isEqualTo(AcceptanceVerdict.unknown());
            assertThat(service.get("tenant", "actor", intent.operationId()).status()).isEqualTo("recovery_blocked");
            when(connections.bootstrap(any(), any())).thenThrow(new IllegalStateException("node unreachable"));
            var parked = new ParkedOperation("tenant", null, intent.operationId(), JdbcSshWorkspaceStore.OPERATION);
            assertThatThrownBy(() -> service.read(parked)).isInstanceOf(IllegalStateException.class);
        }
        properties.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac",
                "test-host", "/node", "/cli.js", "/state", List.of("/work"), 41270, "0.25.1",
                List.of(new SshRuntimeSettings.Access("tenant", "someone-else")))));
        org.mockito.Mockito.clearInvocations(connections);
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(reconcile(service, intent)).isEqualTo(AcceptanceVerdict.unknown());
        }
        org.mockito.Mockito.verify(connections, org.mockito.Mockito.never()).bootstrap(any(), any());
    }

    // A row parked before this change without a reservation never reached
    // its node: it fails at once, without a probe.
    // この変更以前に予約なしで保留された行はノードに届いていないため、検査せず直ちに失敗とする。
    @Test
    void anUnreservedParkedRegistrationFailsWithoutAProbe() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        jdbc.update("UPDATE ma_operation SET state = 'RECOVERY_BLOCKED', phase = 'RECOVERY_BLOCKED',"
                + " failure_code = 'ssh_runtime_version_mismatch', available_at = 0");
        try (var service = new SshWorkspaceService(properties, store, connections)) {
            assertThat(service.parked(10)).hasSize(1);
            var parked = service.parked(10).getFirst();
            var verdict = service.read(parked).orElseThrow();
            assertThat(verdict).isEqualTo(AcceptanceVerdict.notCommitted("ssh_runtime_version_mismatch"));
            assertThat(service.settle(null, parked, verdict, 0)).isTrue();
            assertThat(service.get("tenant", "actor", operation.operationId()).status()).isEqualTo("failed");
        }
        org.mockito.Mockito.verify(connections, org.mockito.Mockito.never()).bootstrap(any(), any());
    }

    private static final Map<String, Object> IDENTITY = Map.of("root", "/work/project", "hostId", "host",
            "device", "1", "inode", "2", "birthTime", "3");

    // 【補足】保留中の登録を作るヘルパー: begin（操作作成）→ claim（処理権取得）→ reserve（ノード・識別情報・marker を予約記録）
    // → fail(retryable=false)。予約済みの操作は FAILED にならず保留（recovery_blocked）になる。available_at=0 で即座に再処理対象にする。
    private JdbcSshWorkspaceStore.Intent parkedReservation() {
        var operation = store.begin("tenant", "actor", "key", "mac", "/work/project", "Project");
        var intent = store.claim("tenant", "actor", operation.operationId(), "owner");
        store.reserve(intent, "owner", Map.of("nodeId", "mac", "identity", IDENTITY, "marker", marker(intent),
                "qwenVersion", "0.25.1"));
        store.fail(intent, "owner", "workspace_registration_failed", false);
        jdbc.update("UPDATE ma_operation SET available_at = 0");
        return intent;
    }

    // 【補足】その登録に対応する正しい marker（識別情報 + version/tenantId/storageId/registrationId）を作る。
    private static Map<String, Object> marker(JdbcSshWorkspaceStore.Intent intent) {
        var marker = new LinkedHashMap<String, Object>(IDENTITY);
        marker.put("version", 2);
        marker.put("tenantId", intent.tenantId());
        marker.put("storageId", intent.storageId());
        marker.put("registrationId", intent.registrationId());
        return marker;
    }

    // 【補足】ノードへの bootstrap（probe）呼び出しが、指定した identity と marker を返すようにスタブする。
    private void probeReturns(Map<String, Object> identity, Map<String, Object> marker) {
        when(connections.bootstrap(any(), any())).thenAnswer(invocation -> {
            var result = new LinkedHashMap<String, Object>();
            result.put("platform", "darwin");
            result.put("qwenVersion", "0.25.1");
            result.put("identity", identity);
            result.put("marker", marker);
            return result;
        });
    }

    // 【補足】保留中の操作がちょうど 1 件であることを確認し、read() で判定を得て settle() で確定させ、その判定を返す。
    private AcceptanceVerdict reconcile(SshWorkspaceService service, JdbcSshWorkspaceStore.Intent intent) {
        assertThat(service.parked(10)).extracting(ParkedOperation::operationId).containsExactly(intent.operationId());
        var parked = service.parked(10).getFirst();
        var verdict = service.read(parked).orElseThrow();
        service.settle(null, parked, verdict, 0);
        return verdict;
    }

    // Every call the evidence made was a probe: the node was never asked to
    // register the storage again.
    // 証拠を得るための呼び出しはすべて検査だけだった。ストレージを登録し直すようノードに求めたことは
    // ない。
    private void assertOnlyProbed() {
        var captor = org.mockito.ArgumentCaptor.forClass(Map.class);
        org.mockito.Mockito.verify(connections, org.mockito.Mockito.atLeastOnce()).bootstrap(any(), captor.capture());
        assertThat(captor.getAllValues()).allSatisfy(request -> assertThat(request.get("operation")).isEqualTo("probe"));
    }
}
