package com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiReservationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceCsiRuntimeProvisioner を本物の RuntimeBrokerService（Broker 本体）に組み込み、
// 「Runtime を温める（warm）」要求が失敗するケースで、CSI ストレージ予約と DB 上のバインディング状態が正しく保たれるかを検証する。
// Kubernetes クライアントや転送路（transport）を渡さないコンストラクタを使うため、Pod 作成までは進まない（予約・状態遷移だけを見る）。
// DB は H2（Spring の DriverManagerDataSource 経由）。
class WorkspaceCsiRuntimeProvisionerTest {
    private DriverManagerDataSource source;
    private WorkspaceCsiReservationStore storage;
    private JdbcRuntimeBindingRepository bindings;

    @BeforeEach
    void setUp() {
        source = new DriverManagerDataSource("jdbc:h2:mem:csi-broker-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        storage = new WorkspaceCsiReservationStore(new ManagedSchemaJdbcTemplate(source),
                new DataSourceTransactionManager(source), new ObjectMapper());
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test-key", new byte[32]));
    }

    // 【補足】同じ物理ディスク（PVC/PV/ハンドルが同一）を、別テナント・別ストレージ ID（alias）として二重に登録したケース:
    // 1. first 側のバインディングが予約を取る。同じバインディングでの再予約は冪等（所有者情報は変わらない）。
    // 2. alias 側で Broker の warm を行うと、物理ディスクが使用中のため workspace_csi_busy で失敗する。
    // 3. Broker の再起動（2 回）・再試行（各 2 回）を繰り返しても、alias 側のバインディングは PROVISIONING のまま
    //    世代・シードが変わらず、ハンドル・操作所有者も残らない。first 側の所有者も奪われない。
    @Test
    void realBrokerBusyKeepsTheOriginalBindingAndOtherPhysicalOwnerAcrossRestart() {
        var first = registration("first", "storage");
        var alias = registration("second", "alias");
        storage.register(first);
        storage.register(alias);
        var firstProvider = new WorkspaceCsiRuntimeProvisioner(storage, bindings, first);
        var created = bindings.findOrCreate(firstProvider.createRequest(scope(first), "holder"));
        var claimed = bindings.claimOperation(created.getBindingId(), "holder", Duration.ofMinutes(5));
        firstProvider.reserveResource(claimed);
        var originalOwner = storage.inspect(first);
        new WorkspaceCsiRuntimeProvisioner(storage, bindings, first).reserveResource(claimed);
        assertThat(storage.inspect(first)).isEqualTo(originalOwner);

        var secondProvider = new WorkspaceCsiRuntimeProvisioner(storage, bindings, alias);
        var original = bindings.findOrCreate(secondProvider.createRequest(scope(alias), "harness"));
        for (int restart = 0; restart < 2; restart++) {
            try (var broker = broker(new WorkspaceCsiRuntimeProvisioner(storage, bindings, alias), alias)) {
                for (int retry = 0; retry < 2; retry++) {
                    assertFailure(broker.warm("harness"), "workspace_csi_busy");
                    var current = bindings.findById(original.getBindingId());
                    assertThat(current.getState()).isEqualTo(RuntimeBindingRecord.State.PROVISIONING);
                    assertThat(current.getGeneration()).isEqualTo(original.getGeneration());
                    assertThat(current.getProvisionSeed()).isEqualTo(original.getProvisionSeed());
                    assertThat(current.getResourceHandle()).isNull();
                    assertThat(current.getOperationOwner()).isNull();
                    assertThat(storage.inspect(first)).isEqualTo(originalOwner);
                }
            }
        }
    }

    // 【補足】予約自体は成功したが、ワーカーの出所証明（provenance）経路が閉じている（Pod を作れない）場合:
    // - warm は workspace_csi_provenance_unavailable で失敗し、バインディングは RECOVERY_BLOCKED（運用者の回復待ち）になる。
    // - 予約は RESERVED のまま、このバインディングとプロビジョン要求 ID に紐付いて保持される（勝手に解放しない）。
    // - Broker を作り直して再度 warm しても runtime_broker_recovery_blocked で止まり、予約は一切変化しない。
    @Test
    void successfulReservationRemainsHeldWhenWorkerProvenanceIsClosed() {
        var registration = registration("tenant", "storage");
        storage.register(registration);
        var provider = new WorkspaceCsiRuntimeProvisioner(storage, bindings, registration);
        var original = bindings.findOrCreate(provider.createRequest(scope(registration), "harness"));
        try (var broker = broker(provider, registration)) {
            assertFailure(broker.warm("harness"), "workspace_csi_provenance_unavailable");
            assertThat(bindings.findById(original.getBindingId()).getState())
                    .isEqualTo(RuntimeBindingRecord.State.RECOVERY_BLOCKED);
        }
        var reserved = storage.inspect(registration);
        assertThat(reserved.phase()).isEqualTo("RESERVED");
        assertThat(reserved.bindingId()).isEqualTo(original.getBindingId());
        assertThat(reserved.provisionRequestId()).isEqualTo(original.getProvisionSeed().getProvisionRequestId());
        try (var broker = broker(new WorkspaceCsiRuntimeProvisioner(storage, bindings, registration), registration)) {
            assertFailure(broker.warm("harness"), "runtime_broker_recovery_blocked");
        }
        assertThat(storage.inspect(registration)).isEqualTo(reserved);
    }

    // 【補足】テスト用の Broker を組み立てる。第 1 引数はワークスペース ID からスコープを解決する関数（常に固定スコープを返す）。
    // "coordinator" は Broker インスタンスの所有者名、2 つの Duration は操作リース等のタイムアウト【推測】。
    private RuntimeBrokerService broker(WorkspaceCsiRuntimeProvisioner provider, WorkspaceCsiRegistration registration) {
        return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope(registration)), provider,
                new HttpRuntimeTransport(), bindings, new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "coordinator", Duration.ofSeconds(30), Duration.ofSeconds(30));
    }

    private static RuntimeScope scope(WorkspaceCsiRegistration registration) {
        return new RuntimeScope(registration.tenantId(), "workspace", "1", registration.mountRoot(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    }

    // 【補足】テナントとストレージ ID だけを変え、物理的な実体（PVC/PV/ディスク）は常に同じ登録情報を作る。
    // そのため registration("first", ...) と registration("second", ...) は同じ物理ディスクの別名になる。
    private static WorkspaceCsiRegistration registration(String tenant, String storage) {
        return new WorkspaceCsiRegistration(tenant, storage, "cluster", "runtime-test", "claim", "pvc-uid",
                "volume", "pv-uid", "diskplugin.csi.alibabacloud.com", "opaque-handle", "backend", "serial", "/workspace", 1);
    }

    private static void assertFailure(CompletionStage<?> stage, String code) {
        assertThatThrownBy(() -> stage.toCompletableFuture().join()).hasCauseInstanceOf(RuntimeBrokerException.class)
                .satisfies(error -> assertThat(((RuntimeBrokerException) error.getCause()).getCode()).isEqualTo(code));
    }
}
