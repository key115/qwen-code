package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

// 【補足】このファイルの役割: ワークスペース用ストレージ（ma_storage テーブル）の「種別」に関するガード処理を
// まとめた小さなユーティリティ。WorkspaceStorageGuard、JdbcWorkspaceExecutionStore、JdbcChildWorkspaceStore、
// JdbcSessionWorktreeStore など managedagent/persistence 配下の各ストアから呼ばれる。
// 提供するのは次の 3 種類:
//   - requireFreshTransaction: 既存トランザクションの内側で呼ばれていないことの確認
//   - lockDomain: テナント単位の配置ドメイン（placement domain）ロックの取得
//   - requireLocalAlias / requireExecutionAlias: storage_id が別種別のストレージを指していないことの確認
// いずれも違反時は WorkspaceExecutionStore.unavailable()（呼び出し元では「利用不可」エラー）を投げる。
final class WorkspaceStorageKindGuard {
    private WorkspaceStorageKindGuard() {
    }

    // 【補足】Spring のトランザクションが既に有効なら拒否する。呼び出し元は自分で新しいトランザクションを
    // 開始し、ロック順序（配置ドメイン → 行）を自分で管理する前提のため、外側のトランザクションに
    // 巻き込まれるとロック順序やコミットのタイミングが崩れる【推測】。
    static void requireFreshTransaction() {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】タイムアウトなし（0）でテナントの配置ドメインをロックする。実体は
    // JdbcRuntimeBindingRepository.lockPlacementDomain() で、Runtime バインディング側と同じロックを共有する。
    // これにより、ストレージ登録・ワークスペース作成と Runtime の配置変更が同じテナント内で直列化される。
    static void lockDomain(JdbcTemplate jdbc, String tenantId) {
        lockDomain(jdbc, tenantId, 0);
    }

    // Bounded variant: caps each lock acquisition statement at timeoutSeconds
    // so a caller cannot be frozen behind a long holder of the guard row.
    // 時間制限付き版。各ロック取得ステートメントに timeoutSeconds の上限を設け、ガード行を長く保持する
    // 処理の後ろで呼び出し側が動けなくなることを防ぐ。
    static void lockDomain(JdbcTemplate jdbc, String tenantId, int timeoutSeconds) {
        jdbc.execute((ConnectionCallback<Void>) connection -> {
            JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenantId, timeoutSeconds);
            return null;
        });
    }

    // 【補足】ConnectionCallback は Spring の JdbcTemplate に生の java.sql.Connection を渡してもらうための
    // コールバック。lockDomain はこれを使って、JdbcTemplate が管理する接続上でロック用 SQL を実行する。
    //
    // 【補足】requireLocalAlias: 指定 storage_id が SSH_LOCAL / EXTERNAL / EPHEMERAL 種別のストレージとして
    // 登録されていれば拒否する。名前に反して「ローカル別名であることを要求」ではなく、管理対象の
    // ストレージ ID がこれらの種別と同じ ID（別名）で使われていないことを保証する検査である。
    // 種別を取り違えると、別のマウント方式・寿命のストレージを誤って操作してしまうため。
    static void requireLocalAlias(JdbcTemplate jdbc, String tenantId, String storageId) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind IN ('SSH_LOCAL', 'EXTERNAL', 'EPHEMERAL')",
                Long.class, tenantId, storageId) != 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】requireExecutionAlias: 実行（execution）経路向けの同様の検査。こちらは EXTERNAL / EPHEMERAL のみを
    // 拒否し、SSH_LOCAL は許可する（SSH ローカルストレージ上での実行は正当な経路のため【推測】）。
    static void requireExecutionAlias(JdbcTemplate jdbc, String tenantId, String storageId) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE tenant_id = ? AND storage_id = ? AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')",
                Long.class, tenantId, storageId) != 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }
}
