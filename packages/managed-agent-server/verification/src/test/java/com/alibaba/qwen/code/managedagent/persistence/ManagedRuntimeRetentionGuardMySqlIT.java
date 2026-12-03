package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedRuntimeRetentionGuardTest（ランタイムのバインディングを、未完了の子エージェント実行や
// バックグラウンドシェルなどが残っている間は回収させない「保持ガード」の契約テスト）を、実 MySQL で実行する IT。
// 継承ではなく、契約テストの匿名サブクラスを作って dataSource() だけ差し替え（contract フィールド）、各 @Test から
// 同名の契約メソッドを呼び出す「委譲」の形をとっている。テストごとに専用スキーマを CREATE し、@AfterEach で DROP する。
// MySQL 固有の確認として、照合順序（collation）が大文字小文字を区別しない設定でも所有者 ID が混同されないことなども検証する。
class ManagedRuntimeRetentionGuardMySqlIT {
    private static final String VARCHAR_512_PERMISSIVE =
            "ALTER TABLE ma_session_record MODIFY session_id VARCHAR(512)"
                    + " CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL";

    private JdbcTemplate admin;
    private String schema;
    private ManagedRuntimeRetentionGuardTest contract;

    @BeforeEach
    void setup() {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "retention_child_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        var source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
        contract = new ManagedRuntimeRetentionGuardTest() {
            @Override
            DataSource dataSource() { return source; }
        };
        contract.setup();
    }

    @Test
    void unsettledChildRetainsDrainedBindingUntilCanonicalRunSettles() throws Exception {
        contract.unsettledChildRetainsDrainedBindingUntilCanonicalRunSettles();
    }

    @Test
    void aDifferentRawIdentityCannotEndChildProtection() throws Exception {
        contract.aDifferentRawIdentityCannotEndChildProtection();
    }

    @Test
    void unsettledBackgroundShellRetainsBothIsolationModesUntilSettlement() throws Exception {
        contract.unsettledBackgroundShellRetainsBothIsolationModesUntilSettlement();
    }

    @Test
    void backgroundEvidenceRequiresExactIdentityGenerationKindAndProcessSuffix() throws Exception {
        contract.backgroundEvidenceRequiresExactIdentityGenerationKindAndProcessSuffix();
    }

    @Test
    void backgroundSettlementIsReadOnTheSweepConnection() throws Exception {
        contract.backgroundSettlementIsReadOnTheSweepConnection();
    }

    @Test
    void settledBackgroundVolumeWithOtherSessionNoiseDoesNotTimeoutTheGuard() throws Exception {
        contract.settledBackgroundVolumeWithOtherSessionNoiseDoesNotTimeoutTheGuard();
    }

    // 【補足】まず VARCHAR(512) のまま緩い照合順序（utf8mb4_general_ci: 大文字小文字を区別しない）に変えようとすると、
    // 複合キーが InnoDB の上限 3072 バイトを超えて失敗することを確認する（utf8mb4 は 1 文字最大 4 バイト）。
    // その後、契約テスト側が宣言どおりの幅で同じ照合順序を適用し、それでも所有者が区別されることを検証する。
    @Test
    void backgroundOwnersRemainDistinctUnderPermissiveCollation() throws Exception {
        // The contract then applies the same collation at the declared width,
        // required by ma_session_record's composite key byte limit.
        // 次に契約側で、宣言済みの幅を保って同じ照合順序を適用する。ma_session_record の複合キーのバイト
        // 数上限を満たすにはこの幅が必要である。
        assertThatThrownBy(() -> contract.configureSessionRecordIdentity(VARCHAR_512_PERMISSIVE))
                .hasStackTraceContaining("Specified key was too long; max key length is 3072 bytes");
        contract.backgroundOwnersRemainDistinctUnderPermissiveCollation();
    }

    @Test
    void childLineageIsReadOnTheSweepConnection() throws Exception {
        contract.childLineageIsReadOnTheSweepConnection();
    }

    @Test
    void releasedRuntimeSessionWithMembershipPinsItsBindingUntilEvidenceCleanup() throws Exception {
        contract.releasedRuntimeSessionWithMembershipPinsItsBindingUntilEvidenceCleanup();
    }

    @Test
    void workspaceRetirementRetainsItsExactBindingAndGeneration() throws Exception {
        contract.workspaceRetirementRetainsItsExactBindingAndGeneration();
    }

    @Test
    void collectedPublicationUsesRawHashWithoutReadingItsPayload() throws Exception {
        contract.collectedPublicationUsesRawHashWithoutReadingItsPayload();
    }

    @Test
    void anActionVariantCannotBeMistakenForAnUnsettledBackgroundRun() throws Exception {
        contract.anActionVariantCannotBeMistakenForAnUnsettledBackgroundRun();
    }

    @AfterEach
    void removeTestSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }
}
