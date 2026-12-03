package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: スキーマ統合（ma_workspace / ma_operation / ma_storage_owner などの共通テーブルへの集約）後の、
// 子ワークスペース（サブエージェント用に git で分岐した作業領域）と保守処理（maintenance）・証跡資源の振る舞いを検証する単体テスト。
// 主な観点:
// - 子ワークスペースの担当（claim）は世代番号で管理され、期限切れの古い担当者は状態遷移・更新・解放ができない。
// - 子ワークスペースの権限は「親ワークスペースの現在の権限」から導出され、合成された子アクター ID 自体には権限を与えない。
// - 物理ストレージの保守保持（holdForMaintenance）は 1 ステップごとに固有の実行 ID を持ち、古い世代では解放・置換できない。
// - 証跡資源（evidence）は削除予定が付くと新規参照・読み込みができず、作業行から到達可能で、記録後は変更できない。
// 既定は H2。-Dmanaged.schema.mysql.port を指定するとローカル MySQL（127.0.0.1）に使い捨てデータベースを作って実行する。
class WorkspaceSchemaConsolidationTest {
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private TransactionTemplate transaction;
    private DriverManagerDataSource mysqlAdmin;
    private String mysqlDatabase;

    // 【補足】ポート指定の有無で H2 / MySQL を切り替えてスキーマを初期化する。ポート文字列は数字 5 桁以内かつ 65535 以下のみ許可
    // （SQL や URL に不正な文字列を混ぜないための入力検査）。
    @BeforeEach
    void setUp() {
        DriverManagerDataSource source;
        String port = System.getProperty("managed.schema.mysql.port");
        if (port == null) {
            source = new DriverManagerDataSource("jdbc:h2:mem:workspace-consolidation-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        } else {
            if (!port.matches("[0-9]{1,5}") || Integer.parseInt(port) > 65535) {
                throw new IllegalArgumentException("Invalid task-local MySQL port");
            }
            mysqlDatabase = "managed_schema_workspace_" + UUID.randomUUID().toString().replace("-", "");
            mysqlAdmin = new DriverManagerDataSource("jdbc:mysql://127.0.0.1:" + port + "/mysql", "root", "");
            new ManagedSchemaJdbcTemplate(mysqlAdmin).execute("CREATE DATABASE " + mysqlDatabase);
            source = new DriverManagerDataSource("jdbc:mysql://127.0.0.1:" + port + "/" + mysqlDatabase, "root", "");
        }
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        transaction = new TransactionTemplate(manager);
    }

    // 【補足】MySQL で実行した場合だけ使い捨てデータベースを削除する（H2 はメモリ上なので不要）。
    @AfterEach
    void cleanUp() {
        if (mysqlAdmin != null && mysqlDatabase != null) {
            new ManagedSchemaJdbcTemplate(mysqlAdmin).execute("DROP DATABASE " + mysqlDatabase);
        }
    }

    // 【補足】子ワークスペースの識別情報は担当者の交代を越えて保たれることを検証する。
    // 1. old-worker が担当（期限 100ms）→ 期限後に new-worker が担当すると claimGeneration が +1 される。
    // 2. old-worker の状態遷移（READY へ）と期限延長（renew）は false（拒否）、new-worker の遷移は成功。
    // 3. old-worker の解放（release）は無視され、担当者は new-worker のまま。
    // 4. 解放後に同じ (親セッション, run) で再受付すると、前回の base_commit を引き継いだ同じ子ワークスペースが返り、行は 1 件ずつのまま。
    @Test
    void childWorkspaceIdentityOutlivesClaimsAndRejectsTheExpiredWorker() {
        root("root");
        var store = new JdbcChildWorkspaceStore(jdbc, manager);
        var parent = new ContextBinding("tenant", "root", 1, "storage", ".", "config", 1);
        long now = System.currentTimeMillis();
        var admitted = store.admit("tenant", "parent-session", "run", parent, now);
        var first = store.claim(admitted, "old-worker", now, 100);
        var second = store.claim(admitted, "new-worker", now + 101, 1000);
        assertThat(second.claimGeneration()).isEqualTo(first.claimGeneration() + 1);
        assertThat(store.transition(first, "old-worker", JdbcChildWorkspaceStore.READY, Map.of(), now + 102)).isFalse();
        assertThat(store.renew(first, "old-worker", now + 2000, now + 102)).isFalse();
        assertThat(store.transition(second, "new-worker", JdbcChildWorkspaceStore.READY,
                Map.of("base_commit", "base", "child_cwd_relative", "children/run"), now + 102)).isTrue();
        store.release(first, "old-worker", now + 103);
        assertThat(store.find("tenant", "parent-session", "run").claimedBy()).isEqualTo("new-worker");
        store.release(second, "new-worker", now + 104);
        assertThat(store.admit("tenant", "parent-session", "run", parent, now + 105).baseCommit()).isEqualTo("base");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace WHERE workspace_kind = 'CHILD_GIT'", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'CHILD_WORKSPACE'", Integer.class)).isEqualTo(1);
    }

    // 【補足】子ワークスペースへのアクセス権は親（root）の現在の権限を参照する。親の OWNER 権限を削除すると子も読めなくなる
    // （子の作成時に権限をコピーしていると、親の権限剥奪が子に反映されない問題が起きる）。
    @Test
    void childPermissionsUseTheCurrentParentGrant() {
        root("root");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, 'OWNER')",
                "tenant", "root", "actor".getBytes(StandardCharsets.UTF_8));
        var store = new JdbcChildWorkspaceStore(jdbc, manager);
        var child = store.admit("tenant", "parent", "run",
                new ContextBinding("tenant", "root", 1, "storage", ".", "config", 1), System.currentTimeMillis());
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        assertThat(registry.accessOf("tenant", "actor", child.childWorkspaceId()).name()).isEqualTo("OWNER");
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?", "tenant", "root");
        assertThat(registry.accessOf("tenant", "actor", child.childWorkspaceId()).canRead()).isFalse();
    }

    // 【補足】子セッションの実行権限は、親セッション作成者（actor）の権限で判定される。
    // 親の権限を消し、代わりに合成された子アクター ID（ChildActorId.of("parent")）に OWNER を付けても、実行は拒否される。
    // 合成 ID に権限が付くだけで実行できてしまうと、権限昇格の抜け道になるため。
    @Test
    void childSessionExecutionDoesNotAcquireAuthorityFromItsSyntheticActor() {
        root("root");
        long now = System.currentTimeMillis();
        for (String id : java.util.List.of("parent", "child")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                    + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                    + " context_revision, workspace_config_ref, workspace_policy_ref, creator_actor_key, parent_session_id)"
                    + " VALUES ('tenant', ?, 'qwen-code', 'ACTIVE', ?, ?, 'root', 1, 'storage', '.', ?, 1, ?, ?, ?, ?)",
                    id, now, now, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, ("parent".equals(id) ? "actor"
                            : com.alibaba.qwen.code.runtimebroker.managedworkspace.ChildActorId.of("parent")),
                    "parent".equals(id) ? null : "parent");
        }
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', 'root', ?, 'OWNER')",
                "actor".getBytes(StandardCharsets.UTF_8));
        var binding = new ContextBinding("tenant", "root", 1, "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        var child = new StoreModels.SessionRecord("tenant", "child", "qwen-code", "1", "Child", "ACTIVE", null,
                null, 0, 0, 0, now, now, null, 0, binding, "yolo", "hosted-workspace-files/1");
        var authority = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager));
        authority.authorize(child);
        jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ? AND workspace_id = ?", "tenant", "root");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', 'root', ?, 'OWNER')",
                com.alibaba.qwen.code.runtimebroker.managedworkspace.ChildActorId.of("parent")
                        .getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> authority.authorize(child)).isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class);
    }

    // 【補足】保守処理（物理ストレージを一時的に保持して行う作業）の担当が期限切れになった場合の安全性を検証する。
    // 1. original-worker が保守保持を取得。古い保守の自動解放（releaseStaleMaintenance）は、停止が確認できないので 0 件。
    // 2. 復旧調査（inspect）は maintenance_stop_unverified（停止未確認）を報告し、再起動後の照合（reconcileAfterReboot）も拒否される。
    // 3. 代わりの担当者は claim できず（null）、保持者（holder_id）・保守世代も元のまま。
    // 4. 違う世代での解放は無視され、元の世代・ステップでの解放後に初めて別の担当者が保持を取得できる。
    // 元の作業がまだ動いているかもしれない状況で保持を奪うと、2 つの作業が同時にストレージを書き換えてしまう。
    @Test
    void expiredMaintenanceClaimCannotReleaseOrReplaceTheOriginalPhysicalHolder() {
        root("root");
        var store = new JdbcChildWorkspaceStore(jdbc, manager);
        var authority = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager));
        var storage = new ContextBinding("tenant", "root", 1, "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        long now = System.currentTimeMillis();
        var admitted = store.admit("tenant", "parent", "run", storage, now);
        var original = store.claim(admitted, "original-worker", now, 1000);
        String step = authority.holdForMaintenance(storage, admitted.childWorkspaceId(), original.claimGeneration());
        String originalHolder = jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class);
        assertThat(authority.releaseStaleMaintenance(now + 60_000, 0)).isZero();
        var recovery = new WorkspaceMaintenanceRecovery(jdbc, manager, null);
        var identity = recovery.inspect(storage, admitted.childWorkspaceId(), original.claimGeneration());
        assertThat(identity.get("executionId")).isInstanceOf(String.class);
        assertThat(identity.get("recoveryBlocker")).isEqualTo("maintenance_stop_unverified");
        assertThatThrownBy(() -> recovery.reconcileAfterReboot(storage, admitted.childWorkspaceId(), original.claimGeneration(),
                (String) identity.get("executionId"))).isInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class);
        assertThat(store.claim(admitted, "replacement-worker", now + 1001, 60_000)).isNull();
        assertThat(recovery.inspect(storage, admitted.childWorkspaceId(), original.claimGeneration())).isEqualTo(identity);
        assertThat(jdbc.queryForObject("SELECT maintenance_generation FROM ma_storage_owner", Long.class))
                .isEqualTo(original.claimGeneration());
        authority.releaseMaintenance(storage, admitted.childWorkspaceId(), original.claimGeneration() + 1, step);
        assertThat(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class)).isEqualTo(originalHolder);
        authority.releaseMaintenance(storage, admitted.childWorkspaceId(), original.claimGeneration(), step);
        var replacement = store.claim(admitted, "replacement-worker", now + 1001, 60_000);
        authority.holdForMaintenance(storage, admitted.childWorkspaceId(), replacement.claimGeneration());
        assertThat(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class)).isNotEqualTo(originalHolder);
    }

    // 【補足】同じ担当（claim）の中でも、保守の各ステップは別々の実行 ID を持つことを検証する。
    // 実行中のステップがある間は 2 回目の保持取得が maintenance_stop_unverified で拒否され、解放後に取得した 2 回目は別の ID になる。
    // 1 回目の ID で再度解放しても 2 回目の保持は解除されず（holder は残る）、2 回目の ID で解放して初めて holder が null になる。
    // 各ステップの証跡（RECOVERY_EVIDENCE 作業行）は 2 件記録される。
    @Test
    void eachPhysicalStepKeepsItsOwnIdentityEvenWithinOneClaim() {
        root("root");
        var children = new JdbcChildWorkspaceStore(jdbc, manager);
        var authority = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager));
        var binding = new ContextBinding("tenant", "root", 1, "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        long now = System.currentTimeMillis();
        var admitted = children.admit("tenant", "parent", "run", binding, now);
        var claimed = children.claim(admitted, "worker", now, 60_000);
        String first = authority.holdForMaintenance(binding, claimed.childWorkspaceId(), claimed.claimGeneration());
        var recovery = new WorkspaceMaintenanceRecovery(jdbc, manager, null);
        var inFlight = recovery.inspect(binding, claimed.childWorkspaceId(), claimed.claimGeneration());
        assertThatThrownBy(() -> authority.holdForMaintenance(binding, claimed.childWorkspaceId(), claimed.claimGeneration()))
                .isInstanceOfSatisfying(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("maintenance_stop_unverified"));
        assertThat(recovery.inspect(binding, claimed.childWorkspaceId(), claimed.claimGeneration())).isEqualTo(inFlight);
        authority.releaseMaintenance(binding, claimed.childWorkspaceId(), claimed.claimGeneration(), first);
        String second = authority.holdForMaintenance(binding, claimed.childWorkspaceId(), claimed.claimGeneration());
        assertThat(second).isNotEqualTo(first);
        authority.releaseMaintenance(binding, claimed.childWorkspaceId(), claimed.claimGeneration(), first);
        assertThat(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class)).isNotNull();
        var current = new WorkspaceMaintenanceRecovery(jdbc, manager, null).inspect(binding,
                claimed.childWorkspaceId(), claimed.claimGeneration());
        assertThat(current.get("executionId")).isEqualTo(second);
        assertThat(current.get("state")).isEqualTo("EXECUTING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation_work WHERE work_kind = 'RECOVERY_EVIDENCE' AND evidence_resource_ref IS NOT NULL", Integer.class)).isEqualTo(2);
        authority.releaseMaintenance(binding, claimed.childWorkspaceId(), claimed.claimGeneration(), second);
        assertThat(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class)).isNull();
    }

    // 【補足】証跡資源に削除予定（deletion_operation_ref）が付いたら、同じ内容の再公開（新しい参照の追加）も読み込みも拒否し、
    // 参照行は元の 1 件のままであることを確認する（削除途中の資源を証拠として使わせない）。
    @Test
    void aDeleteIntentBlocksNewProofReferencesAndReads() {
        String owner = WorkspaceOperations.hash("proof-owner");
        byte[] bytes = "proof".getBytes(StandardCharsets.UTF_8);
        String resource = transaction.execute(ignored -> WorkspaceEvidenceResources.publish(jdbc, "tenant", "root", "session", owner, bytes));
        jdbc.update("UPDATE ma_resource SET deletion_operation_ref = ? WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                WorkspaceOperations.key(WorkspaceOperations.Kind.WORKSPACE_RETIREMENT, "tenant", "delete"), "tenant", "session",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef.decode(resource.getBytes(StandardCharsets.US_ASCII)).get(2));
        assertThatThrownBy(() -> transaction.execute(ignored -> WorkspaceEvidenceResources.publish(jdbc, "tenant", "root", "session", owner, bytes)))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> WorkspaceEvidenceResources.read(jdbc, resource, WorkspaceEvidenceResources.digest(bytes)))
                .isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref", Integer.class)).isOne();
    }

    // 【補足】運用者による復旧操作の証跡は、名前付きの作業行（RECOVERY_EVIDENCE）から参照をたどって読み出せ（OPERATION_WORK 所有の参照が 1 件）、
    // 証跡を持つ操作の状態を後から書き換えようとすると IllegalStateException で拒否される（証跡の不変性）。
    @Test
    void recoveryProofIsImmutableAndReachableThroughItsNamedWorkRoot() {
        String id = UUID.randomUUID().toString();
        var operations = new WorkspaceOperations(jdbc, "tenant");
        byte[] evidence = "original-worker-confirmation".getBytes(StandardCharsets.UTF_8);
        transaction.executeWithoutResult(status -> {
            operations.create(WorkspaceOperations.Kind.WORKSPACE_OPERATOR_RECOVERY, id,
                    WorkspaceOperations.values("binding_id", "original-binding", "runtime_generation", 4L,
                            "storage_id", "storage", "state", "PREPARED"));
            String owner = WorkspaceOperations.hash(operations.key(WorkspaceOperations.Kind.WORKSPACE_OPERATOR_RECOVERY, id), "proof");
            String resource = WorkspaceEvidenceResources.publish(jdbc, "tenant", "root", "session", owner, evidence);
            operations.insertWork(WorkspaceOperations.Kind.WORKSPACE_OPERATOR_RECOVERY, id, "RECOVERY_EVIDENCE",
                    "execution", "session",
                    WorkspaceOperations.values("evidence_resource_ref", resource,
                            "evidence_sha256", WorkspaceEvidenceResources.digest(evidence)), "COMPLETE");
        });
        var work = operations.findWork(WorkspaceOperations.Kind.WORKSPACE_OPERATOR_RECOVERY, id,
                "RECOVERY_EVIDENCE", "execution", false);
        assertThat(WorkspaceEvidenceResources.read(jdbc, (String) work.get("evidence_resource_ref"),
                (String) work.get("evidence_sha256"))).isEqualTo(evidence);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE owner_kind = 'OPERATION_WORK'", Integer.class)).isEqualTo(1);
        assertThatThrownBy(() -> transaction.executeWithoutResult(status -> operations.update(
                WorkspaceOperations.Kind.WORKSPACE_OPERATOR_RECOVERY, id, WorkspaceOperations.values("state", "COMPLETED"))))
                .isInstanceOf(IllegalStateException.class);
        assertThat(operations.find(WorkspaceOperations.Kind.WORKSPACE_OPERATOR_RECOVERY, id, false).get("state")).isEqualTo("PREPARED");
    }

    // 【補足】ストレージを登録し、ルートワークスペース行を作るテストデータ準備。
    private void root(String id) {
        WorkspaceTestStorage.register(jdbc, "tenant", "storage");
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES (?, ?, 1, 'storage', 'Root', ?, ?, 'ACTIVE')",
                "tenant", id, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
    }
}
