package com.alibaba.qwen.code.managedagent.persistence;
import com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Created;
import com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.Map;
// 【補足】このファイルの役割: Workspace CSI 専用の「プライベートセッション」を作成（CREATE）するコマンド。
// 保守用エントリポイント server/.../maintenance/WorkspaceCsiSessionMain.java から create() が呼ばれる。
// 1 つの DB トランザクションの中で、配置ドメインとテナントのロック → CSI 登録の検証 →
// ma_session への挿入（冪等キー付き）までを行い、作成されたセッション ID を返す。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
public final class WorkspaceCsiSessionCommands {
    private WorkspaceCsiSessionCommands() { }
    public static Created create(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ObjectMapper json, com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings properties, Request request, com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules harnessRules) {
        // 【補足】既存トランザクションの中から呼ばれると、ロックの順序や範囲が呼び出し元に混ざってしまうため、
        // 必ず新しいトランザクションで実行することを要求する（Spring の TransactionSynchronizationManager で判定）。
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Private CSI CREATE requires a fresh transaction");
        }
        var transaction = new TransactionTemplate(manager);
        transaction.setTimeout(10);
        var reservations = new WorkspaceCsiReservationStore(jdbc, manager, json);
        var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, harnessRules);
        // 【補足】リクエスト内容のダイジェスト。同じ冪等キー（idempotencyKey）で異なる内容が送られた場合の
        // 検出や、同一リクエストの再送（replayed）判定に使われる。
        String digest = new RequestDigests().digest(Map.of("profile", CsiFilesRetirementProfile.PROFILE,
                "request", request));
        // 【補足】トランザクション内の処理手順（タイムアウト 10 秒）:
        //   1. 接続が本当にこのトランザクションのもの（自動コミット無効）か確認し、テナントの配置ドメインをロックする。
        //   2. テナント単位のツール公開ロックを取る（他の処理とのロック順序をそろえるため）。
        //   3. CSI 登録が有効か検証し、セッションコマンドを挿入する（再送なら既存結果を返す）。
        //   4. 挿入したセッションの元リクエストキーを読み直し、Created として返す。
        return transaction.execute(status -> {
            jdbc.execute((ConnectionCallback<Void>) connection -> {
                if (connection.getAutoCommit() || !DataSourceUtils.isConnectionTransactional(
                        DataSourceUtils.getTargetConnection(connection), jdbc.getDataSource())) {
                    throw new IllegalStateException("Private CSI CREATE requires its original transaction connection");
                }
                JdbcRuntimeBindingRepository.lockPlacementDomain(connection, request.registration().tenantId(), 10);
                return null;
            });
            ToolPublicationRetentionStore.lockTenant(jdbc, request.registration().tenantId());
            reservations.verifyRegistration(request.registration());
            var admission = sessions.insertCsiSessionCommand(request.registration(), request.actorId(),
                    request.idempotencyKey(), digest, request.requestedRevision(), request.title(), request.workspace());
            var original = sessions.requireCsiRequest(request.registration(), admission.sessionId());
            return new Created(admission.sessionId(), original.requestKey(), admission.replayed());
        });
    }
}
