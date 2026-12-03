package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.ResidentWorkspaceProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: 常駐ワークスペース（Resident Workspace）の配置（placement）で、
// 別ワークスペースのバインディング同士が誤って同一視（alias）されないこと、そして同じストレージを使う配置が
// 回復待ちのバインディングによって正しく止められる（fence）ことを、JdbcRuntimeBindingRepository で検証する。
// - verify() は DataSource を受け取る static メソッドで、H2 以外（例えば MySQL の結合テスト）からも再利用できる形にしてある【推測】。
// - 各ケースでリポジトリを作り直し（＝Broker 再起動の模擬）、DB 上の状態だけで判定できることを確認する。
class ResidentWorkspacePlacementTest {
    // 【補足】「バインディングが残っている（retained）」状態の一覧。これらの状態ではストレージがまだ解放されておらず、
    // 同じストレージへの新しい配置は回復（recovery）が終わるまで止める必要がある。
    private static final List<RuntimeBindingRecord.State> RETAINED = List.of(
            RuntimeBindingRecord.State.DRAINING, RuntimeBindingRecord.State.LOST,
            RuntimeBindingRecord.State.RECOVERY_BLOCKED, RuntimeBindingRecord.State.OPERATOR_RECOVERY,
            RuntimeBindingRecord.State.FAILED);

    @Test
    void independentResidentMountPathsDoNotAliasInJdbcAfterRestart() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:resident-placement-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        verify(source);
    }

    // 【補足】検証本体。RETAINED の各状態について:
    // 1. 同一テナントに original / independent / same-storage（original と同じストレージ）の 3 ワークスペースを作る。
    // 2. original のバインディングをその状態にして残す。
    // 3. 再起動後、別ストレージの independent は新しいバインディング（世代 1）を得られ、original の状態も保持されている。
    // 4. 同じストレージを使う same-storage と、ローカル実行（local-process、セッション分離）の要求は
    //    runtime_placement_recovery_required で拒否される。
    // 最後に逆パターン（ローカル実行のバインディングが DRAINING で残っていると常駐の配置が止まる）も確認する。
    static void verify(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        for (var state : RETAINED) {
            String tenant = "resident-placement-" + UUID.randomUUID();
            workspace(source, tenant, "original", "storage-original");
            workspace(source, tenant, "independent", "storage-independent");
            workspace(source, tenant, "same-storage", "storage-original");
            var bindings = repository(source);
            var original = retain(bindings, request(tenant, "original", "storage-original", true), state);
            var restarted = repository(source);
            var independent = restarted.findOrCreate(request(tenant, "independent", "storage-independent", true));
            assertNotEquals(original.getBindingId(), independent.getBindingId());
            assertEquals(1, independent.getGeneration());
            assertEquals(state, restarted.findById(original.getBindingId()).getState());
            assertFenced(restarted, request(tenant, "same-storage", "storage-original", true));
            assertFenced(restarted, request(tenant, "local", "storage-local", false));
        }
        String tenant = "local-placement-" + UUID.randomUUID();
        workspace(source, tenant, "resident", "storage-resident");
        var bindings = repository(source);
        retain(bindings, request(tenant, "local", "storage-local", false), RuntimeBindingRecord.State.DRAINING);
        assertFenced(repository(source), request(tenant, "resident", "storage-resident", true));
    }

    // 【補足】バインディングを作成→操作を claim→指定の状態へ compareAndSet で遷移させるヘルパー。
    private static RuntimeBindingRecord retain(RuntimeBindingRepository bindings, RuntimeProvisionRequest request,
            RuntimeBindingRecord.State state) {
        var created = bindings.findOrCreate(request);
        var claimed = bindings.claimOperation(created.getBindingId(), "setup", Duration.ofMinutes(1));
        return bindings.compareAndSet(claimed, claimed.withState(state, null, Instant.now()));
    }

    // 【補足】resident=true なら常駐ワークスペース用（ワークスペース分離・kubernetes-workspace）、
    // false なら通常のワークスペース実行用（セッション分離・分離キー "harness"・local-process）の要求を作る。
    private static RuntimeProvisionRequest request(String tenant, String workspace, String storage, boolean resident) {
        return new RuntimeProvisionRequest(new RuntimeScope(tenant, workspace, "1", "/workspace",
                resident ? ResidentWorkspaceProfile.CAPABILITY_DIGEST : WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                resident ? "workspace" : "session"), resident ? null : "harness",
                resident ? "kubernetes-workspace" : "local-process", storage);
    }

    private static void assertFenced(RuntimeBindingRepository bindings, RuntimeProvisionRequest request) {
        var refusal = assertThrows(RuntimeBrokerException.class, () -> bindings.findOrCreate(request));
        assertEquals("runtime_placement_recovery_required", refusal.getCode());
    }

    private static JdbcRuntimeBindingRepository repository(DataSource source) {
        return new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("placement", new byte[32]));
    }

    private static void workspace(DataSource source, String tenant, String workspace, String storage) throws Exception {
        try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                        + " display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?, 'Workspace', ?, ?, 'ACTIVE')")) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenant);
            JdbcRepositorySupport.setIdentity(statement, 2, workspace);
            JdbcRepositorySupport.setIdentity(statement, 3, storage);
            JdbcRepositorySupport.setIdentity(statement, 4, WorkspaceExecutionProfile.CONFIG_REF);
            JdbcRepositorySupport.setIdentity(statement, 5, WorkspaceExecutionProfile.POLICY_REF);
            statement.executeUpdate();
        }
    }
}
