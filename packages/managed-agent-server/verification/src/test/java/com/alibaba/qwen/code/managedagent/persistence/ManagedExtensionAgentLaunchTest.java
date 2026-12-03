package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: 拡張機能（extension）のエージェントを親セッションのランタイム上で起動する前に呼ばれる
// ManagedExtensionAgentLaunch.requireRuntimeOwner()（起動要求に書かれた「ランタイム所有者」が、親セッションの
// 現在有効なランタイムと完全に一致するかを確認するチェック）を H2 で検証する単体テスト。
// setup では、親セッション用のランタイムスロット（ma_runtime_slot）と READY のバインディング（ma_runtime_binding）を作り、
// それを指す owner JSON（実行モード developer-process-group、bindingId/generation/workspaceGeneration）を用意する。
// 一致しない所有者を受け入れると、別セッションや古いランタイムの権限を「借りて」エージェントが起動してしまう。
class ManagedExtensionAgentLaunchTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final SessionRecord parent = new SessionRecord("tenant", "parent", "agent", null, "Parent", "ACTIVE",
            null, null, 0, 0, 0, 0, 0, null, 0, new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1),
            "yolo", WorkspaceToolProfiles.SHELL);
    private JdbcTemplate jdbc;
    private ObjectNode owner;

    @BeforeEach
    void setup() {
        var source = new DriverManagerDataSource("jdbc:h2:mem:extension-agent-owner-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        jdbc = new JdbcTemplate(source);
        String capability = ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST;
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", capability, "session");
        String request = RuntimeRequestKeys.requestKey(new RuntimeProvisionRequest(scope, "parent"));
        jdbc.update("INSERT INTO ma_runtime_slot (request_id, tenant_id, workspace_id, workspace_generation,"
                + " canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind, storage_id,"
                + " last_generation, active_binding_id) VALUES (?, 'tenant', 'workspace', '1', '/workspace', ?,"
                + " 'session', 'parent', 'local-process', 'storage', 1, 'binding')", request, capability);
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class, isolation_key, provisioner_kind,"
                + " storage_id, runtime_generation, binding_state, runtime_instance_id, runtime_lease_id,"
                + " attestation_generation, is_drain_requested, operation_generation, record_version, last_active_at)"
                + " VALUES ('binding', ?, ?, 'tenant', 'workspace', '1', '/workspace', ?, 'session', 'parent',"
                + " 'local-process', 'storage', 1, 'READY', 'worker', 'lease', 1, FALSE, 0, 1, 0)",
                request, RuntimeRequestKeys.scopeKey(scope), capability);
        owner = JSON.createObjectNode().put("executionMode", "developer-process-group");
        owner.putObject("runtime").put("bindingId", "binding").put("generation", "1").put("workspaceGeneration", "1");
    }

    // 【補足】元の状態なら通る。スロットの有効バインディングが別物に替わった、ドレイン（停止準備）要求中、
    // 世代（generation）が進んだ、のいずれでも拒否されることを確認する。
    @Test
    void onlyTheOriginalReadyParentOwnerCanLaunchFromTheActivePackageSnapshot() {
        verify();
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id='replacement'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_slot SET active_binding_id='binding'");
        jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested=TRUE");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET is_drain_requested=FALSE, runtime_generation=2");
        jdbc.update("UPDATE ma_runtime_slot SET last_generation=2");
        assertThrows(ManagedAgentException.class, this::verify);
    }

    // 【補足】分離キー（別の子セッション用）、ストレージ、能力ダイジェスト（通常ワークスペース用プロファイル）、
    // 実行モード（linux-cgroup）、ワークスペース世代のどれか 1 つでも食い違えば拒否されることを、1 項目ずつ変えて確認する。
    @Test
    void rejectsAnotherHarnessStorageOrExecutionProfileWithoutBorrowingItsOwner() {
        jdbc.update("UPDATE ma_runtime_binding SET isolation_key='child'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET isolation_key='parent', storage_id='other-storage'");
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET storage_id='storage', capability_digest=?", WorkspaceExecutionProfile.CAPABILITY_DIGEST);
        assertThrows(ManagedAgentException.class, this::verify);
        jdbc.update("UPDATE ma_runtime_binding SET capability_digest=?", ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST);
        owner.put("executionMode", "linux-cgroup");
        assertThrows(ManagedAgentException.class, this::verify);
        owner.put("executionMode", "developer-process-group");
        ((ObjectNode) owner.get("runtime")).put("workspaceGeneration", "2");
        assertThrows(ManagedAgentException.class, this::verify);
    }

    private void verify() {
        ManagedExtensionAgentLaunch.requireRuntimeOwner(jdbc, parent, owner);
    }
}
