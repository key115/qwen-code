package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRecoveryContract;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ワークスペース（作業ディレクトリ）の「物理的な保持者（physical holder）」に関する
// 復旧契約を、Spring Boot + H2（MySQL 互換モード）上で実行するテスト。
// - 検査の本体は同じパッケージ外の workspace/runtime/WorkspaceRecoveryContract.java にあり、ここでは
//   Spring が組み立てた DataSource・JdbcTemplate・ManagedAgentStore・JdbcWorkspaceExecutionStore を渡すだけ。
// - 同じ契約は MySQL 統合テスト（ManagedAgentMySqlIT など）からも呼ばれ、H2 と MySQL で同じ振る舞いになることを保証する。
// - qwen.managed-agent.harness.enabled=false で Harness（エージェント実行ランタイム）接続を無効にし、DB 層の判定だけを検証する。
// - JDBC URL の DB_CLOSE_DELAY=-1 は、接続が全て閉じてもインメモリ DB を破棄しない指定。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-recovery;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
class WorkspaceRecoveryTest {
    @Autowired private DataSource source;
    @Qualifier("managedJdbcTemplate")
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ManagedAgentStore store;
    @Autowired private JdbcWorkspaceExecutionStore authority;

    // 【補足】同じワークスペースを 2 つのランタイムが並行して claim（使用権取得）したとき、どちらか一方でも
    // 物理的に保持・巻き戻し（rewind）中であれば、保守作業（holdForMaintenance）が拒否され続けることを検証する。
    // ライフサイクル行がローカルで RELEASED になっただけでは保持の終了とみなさない点が重要。
    @Test
    void sharedExecutionRetainsEveryPhysicalMaintenanceBlocker() throws Exception {
        WorkspaceRecoveryContract.verifySharedExecution(source, jdbc, store, authority);
    }

    // 【補足】ランタイムの束縛（binding）が LOST になった後の後片付けが「元の物理的な所有者」を基準に行われること、
    // そして LOST 化と競合して遅れて届いた claim（遅延取得）がフェンス（拒否）されることを検証する。
    // これが無いと、失われたランタイムの後片付け中に別のランタイムが同じワークスペースを掴んでしまう。
    @Test
    void cleanupUsesOriginalPhysicalOwnershipAndFencesLateAcquisition() throws Exception {
        WorkspaceRecoveryContract.verify(source, jdbc, store, authority);
    }

    // 【補足】運用者（operator）が手動復旧の準備に入ったワークスペースには、新しい配置（placement）も
    // 通常の自動復旧も行われないこと（OPERATOR_RECOVERY 状態が優先されること）を検証する。
    @Test
    void operatorPreparationBlocksPlacementAndOrdinaryRecovery() throws Exception {
        WorkspaceRecoveryContract.verifyOperatorPrepare(source, jdbc, store, authority);
    }
}
