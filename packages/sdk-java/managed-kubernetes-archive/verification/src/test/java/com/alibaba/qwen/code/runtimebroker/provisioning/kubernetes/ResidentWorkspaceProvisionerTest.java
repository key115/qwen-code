package com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ResidentWorkspaces;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.MockedConstruction;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import javax.sql.DataSource;

import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockConstruction;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.same;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ResidentWorkspaceProvisioner（runtime-kubernetes/.../ResidentWorkspaceProvisioner.java）の単体テスト。
// ResidentWorkspaceProvisioner は設定（ManagedAgentProperties の residentWorkspaces）に列挙された常駐ワークスペースごとに
// WorkspaceCsiRuntimeProvisioner（実際に Pod を作る委譲先）を用意し、要求をスコープで振り分けるラッパー。
// また KubernetesRuntimeProviderFactory 経由で "kubernetes-workspace" プロバイダーとして Broker に組み込まれる。
// モックの方針:
// - Mockito の mockConstruction() で、テスト中に new される KubernetesHttpRuntimeClient と WorkspaceCsiRuntimeProvisioner を
//   自動的にモックに差し替える（実ネットワークに出ない・委譲先の呼び出しを検証できる）。close() で差し替えを解除する。
// - JdbcTemplate / DataSource / JdbcRuntimeBindingRepository もモックにし、CSI 登録情報の読み出し結果だけ固定値を返す。
class ResidentWorkspaceProvisionerTest {
    private MockedConstruction<KubernetesHttpRuntimeClient> clients;
    private MockedConstruction<WorkspaceCsiRuntimeProvisioner> delegates;
    private ResidentWorkspaceProvisioner wrapper;
    private RuntimeProvisionRequest request;
    private ManagedAgentProperties properties;
    private JdbcTemplate jdbc;
    private JdbcRuntimeBindingRepository bindings;
    private final RuntimeProvisionSeed seed = new RuntimeProvisionSeed("request", "runtime", "incarnation",
            "lease", 1, "inert-test-token");

    // 【補足】共通準備。手順:
    // 1. コンストラクタのモック化を開始。
    // 2. CSI 登録情報（PVC/PV/ディスク等）と保護 ID・イメージ・コマンドを持つ常駐ワークスペース設定（mapping）を 1 件作る。
    // 3. Broker 設定: 分離単位 workspace、ローカル再起動復旧などは無効、Kubernetes API の URL/トークン/CA は
    //    到達不能なダミー（.invalid ドメイン）にする（モック化されているので実際には使われない）。
    // 4. JdbcTemplate.queryForList が登録情報の JSON を返すようにし、WorkspaceCsiReservationStore 経由で
    //    ResidentWorkspaceProvisioner を生成する（この時点で委譲先が 1 つ new される）。
    @BeforeEach
    void setUp() throws Exception {
        clients = mockConstruction(KubernetesHttpRuntimeClient.class);
        delegates = mockConstruction(WorkspaceCsiRuntimeProvisioner.class);
        var registration = new WorkspaceCsiRegistration("tenant", "storage", "cluster", "resident", "claim",
                "pvc-uid", "volume", "pv-uid", "diskplugin.csi.alibabacloud.com", "handle", "backend", "serial",
                "/workspace", 1);
        var mapping = new ManagedAgentProperties.RuntimeBroker.ResidentWorkspace("workspace", 1, registration,
                new com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity("namespace", "policy", "policy-uid", 1,
                        "binding", "binding-uid", 1), "worker@sha256:" + "a".repeat(64),
                List.of("node", "/worker/cli.js"), List.of());
        properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setWorkspaceShellEnabled(false);
        var config = properties.getRuntimeBroker();
        config.setIsolationClass("workspace");
        config.setResidentWorkspaces(List.of(mapping));
        config.setTrustedLocalRebootRecovery(false);
        config.setVerifiedWorkspaceRecoveryEnabled(false);
        config.setChildWorkspacesEnabled(false);
        config.setResidentKubernetesApiUrl("https://no-network.invalid");
        config.setResidentKubernetesTokenFile("/inert/token");
        config.setResidentKubernetesCaFile("/inert/ca");
        jdbc = mock(JdbcTemplate.class);
        var source = mock(DataSource.class);
        when(jdbc.getDataSource()).thenReturn(source);
        when(jdbc.queryForList(anyString(), eq(String.class), any(), any(), any(), any(), any()))
                .thenReturn(List.of(new ObjectMapper().writeValueAsString(registration)));
        bindings = mock(JdbcRuntimeBindingRepository.class);
        when(bindings.usesDataSource(source)).thenReturn(true);
        wrapper = new ResidentWorkspaceProvisioner(properties, new com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiReservationStore(jdbc, mock(PlatformTransactionManager.class), new ObjectMapper()), bindings);
        request = new RuntimeProvisionRequest(ResidentWorkspaces.scope(mapping), null, "kubernetes-workspace", "storage");
    }

    @AfterEach
    void tearDown() {
        delegates.close();
        clients.close();
    }

    // 【補足】埋め込み Broker（EmbeddedBrokerFixture）にこのプロビジョナーを組み込み、ワークスペースの論理クローズ
    // （RuntimeWarmer.supportsClose）が設定済みの常駐ワークスペースに対してだけ使え、別ワークスペースでは使えないことを検証する。
    @Test
    void logicalCloseIsAvailableOnlyForTheConfiguredResidentBinding() {
        var config = properties.getRuntimeBroker();
        config.setPort(0);
        config.setProvisioner("kubernetes-workspace");
        config.setToken("inert-broker-token");
        config.setWorkspaceId("workspace");
        config.setWorkspaceCwd("/workspace");
        properties.getHarness().setCapabilityDigest("test-capability");
        var binding = new ContextBinding("tenant", "workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var foreign = new ContextBinding("tenant", "other-workspace", 1, "storage", ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:resident-close-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        try (var broker = com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedBrokerFixture.create(mock(ManagedAgentStore.class), properties,
                bindings, new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source),
                mock(JdbcWorkspaceExecutionStore.class), null, null, jdbc,
                mock(PlatformTransactionManager.class), wrapper)) {
            assertThat(broker.supportsWorkspaceClose()).isTrue();
            assertThat(RuntimeWarmer.supportsClose(broker, binding)).isTrue();
            assertThat(RuntimeWarmer.supportsClose(broker, foreign)).isFalse();
        }
    }

    // 【補足】KubernetesRuntimeProviderFactory の検証:
    // - validate()（設定検証）では Kubernetes クライアントを生成しない（起動時の検証で副作用を出さない）。
    // - create() は依存ポート（RuntimeProviderDependencies）の bindings と csiReservations を使い、
    //   両者が同じ DataSource であること・各常駐ワークスペースの CSI 登録が存在することを確認する。
    // - プロバイダーを close すると委譲先も close される。
    // - 依存ポートなし（NONE）では "original JDBC authority" がないとして IllegalStateException。
    @Test
    void factoryUsesOnlyOriginalCsiPortsAndDoesNotCreateClientsDuringValidation() {
        var factory = new KubernetesRuntimeProviderFactory();
        int originalClients = clients.constructed().size();
        factory.validate(properties);
        assertThat(clients.constructed()).hasSize(originalClients);
        var storage = mock(com.alibaba.qwen.code.managedagent.repository.WorkspaceCsiReservations.class);
        when(storage.usesSameDataSource(bindings)).thenReturn(true);
        var ports = new com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies() {
            @Override
            public com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository bindings() { return bindings; }
            @Override
            public com.alibaba.qwen.code.managedagent.repository.WorkspaceCsiReservations csiReservations() { return storage; }
        };
        try (var provider = factory.create(properties, null, ports)) {
            assertThat(provider.kind()).isEqualTo("kubernetes-workspace");
            verify(storage).usesSameDataSource(bindings);
            verify(storage).requireRegistration(properties.getRuntimeBroker().getResidentWorkspaces().getFirst());
        }
        verify(delegates.constructed().getLast()).close();
        assertThat(factory.kinds()).containsExactly("kubernetes-workspace");
        assertThatThrownBy(() -> factory.create(properties, null,
                com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies.NONE))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("original JDBC authority");
    }

    // 【補足】常駐ワークスペースが 2 件あり、2 件目の CSI 登録確認で失敗した場合、
    // 既に作った 1 件目の委譲先を close してから例外を投げる（リソースリークを防ぐ）ことを検証する。
    @Test
    void laterRegistrationFailureClosesEarlierDelegates() {
        var config = properties.getRuntimeBroker();
        var first = config.getResidentWorkspaces().getFirst();
        var registration = new WorkspaceCsiRegistration("tenant", "other-storage", "cluster", "resident", "other-claim",
                "other-pvc-uid", "other-volume", "other-pv-uid", "diskplugin.csi.alibabacloud.com", "other-handle",
                "backend", "other-serial", "/other-workspace", 1);
        var second = new ManagedAgentProperties.RuntimeBroker.ResidentWorkspace("other-workspace", 1, registration,
                first.protection(), first.image(), first.command(), first.artifacts());
        config.setResidentWorkspaces(List.of(first, second));
        var storage = mock(com.alibaba.qwen.code.managedagent.repository.WorkspaceCsiReservations.class);
        when(storage.usesSameDataSource(bindings)).thenReturn(true);
        org.mockito.Mockito.doThrow(new IllegalStateException("second registration unavailable"))
                .when(storage).requireRegistration(second);
        int originalDelegates = delegates.constructed().size();
        assertThatThrownBy(() -> new ResidentWorkspaceProvisioner(properties, storage, bindings))
                .hasMessage("second registration unavailable");
        assertThat(delegates.constructed()).hasSize(originalDelegates + 1);
        verify(delegates.constructed().getLast()).close();
    }

    // 【補足】シード（DB に永続化済みのトークン・リース ID 等）付きの provision は、同じ request と seed のインスタンスを
    // そのまま選択された委譲先へ渡し、結果の Future も同一のものを返すことを検証する（same() で参照の同一性を確認）。
    // シードなし版は呼ばれず、ラッパー自身は Kubernetes クライアントに触れない。
    @Test
    void forwardsTheOriginalDurableSeedToTheSelectedProvider() {
        var provider = delegates.constructed().getFirst();
        var result = new CompletableFuture<RuntimeLease>();
        when(provider.provision(same(request), same(seed))).thenReturn(result);

        assertThat(wrapper.provision(request, seed)).isSameAs(result);
        verify(provider).provision(same(request), same(seed));
        verify(provider, never()).provision(any(RuntimeProvisionRequest.class));
        verifyNoInteractions(clients.constructed().getFirst());
    }

    // 【補足】シード付きでも、テナント・ワークスペース・ストレージ・プロビジョナー種別のいずれかが設定と異なる要求は
    // RuntimeBrokerException で拒否し、委譲先にもクライアントにも一切触れないことを検証する。
    @Test
    void seededProvisionStillRejectsUnselectedScopesAndPlacementIdentity() {
        var scope = request.getScope();
        var foreignTenant = new RuntimeScope("foreign", scope.getWorkspaceId(), scope.getWorkspaceGeneration(),
                scope.getCanonicalCwd(), scope.getCapabilityDigest(), scope.getIsolationClass());
        var foreignWorkspace = new RuntimeScope(scope.getTenantId(), "foreign", scope.getWorkspaceGeneration(),
                scope.getCanonicalCwd(), scope.getCapabilityDigest(), scope.getIsolationClass());
        for (var invalid : List.of(
                new RuntimeProvisionRequest(foreignTenant, null, "kubernetes-workspace", "storage"),
                new RuntimeProvisionRequest(foreignWorkspace, null, "kubernetes-workspace", "storage"),
                new RuntimeProvisionRequest(scope, null, "kubernetes-workspace", "foreign"),
                new RuntimeProvisionRequest(scope, null, "foreign", "storage"))) {
            assertThatThrownBy(() -> wrapper.provision(invalid, seed)).isInstanceOf(RuntimeBrokerException.class);
        }
        verifyNoInteractions(delegates.constructed().getFirst(), clients.constructed().getFirst());
    }

    // 【補足】シードなしの provision は、委譲先の本物の実装（thenCallRealMethod）を通っても
    // workspace_csi_provenance_unavailable で失敗することを検証する。永続化されたシード（出所の証明）なしに
    // Pod を作らせないための閉鎖。
    @Test
    void unseededProvisionRemainsClosed() {
        var provider = delegates.constructed().getFirst();
        when(provider.provision(request)).thenCallRealMethod();

        assertThatThrownBy(() -> wrapper.provision(request).toCompletableFuture().join())
                .hasCauseInstanceOf(RuntimeBrokerException.class)
                .satisfies(error -> assertThat(((RuntimeBrokerException) error.getCause()).getCode())
                        .isEqualTo("workspace_csi_provenance_unavailable"));
        verify(provider, never()).provision(any(RuntimeProvisionRequest.class), any(RuntimeProvisionSeed.class));
        verifyNoInteractions(clients.constructed().getFirst());
    }
}
