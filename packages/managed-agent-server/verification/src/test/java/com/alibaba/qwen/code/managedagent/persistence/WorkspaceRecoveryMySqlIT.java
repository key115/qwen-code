package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.UUID;

// 【補足】このファイルの役割: WorkspaceRecoveryStoreTest（ワークスペース復旧用のキャプチャ／検証の単体テスト、H2 版）の
// 一部のテストを実 MySQL 上で実行する結合テスト（IT）。
// 継承ではなく「委譲」方式: setup() で WorkspaceRecoveryStoreTest の匿名サブクラスを作り、DB 接続を返すメソッド
// recoveryDataSource だけを MySQL 用に差し替える。各 @Test は同名のメソッドをそのまま fixture に呼び出す。
// 継承にしない理由【推測】: 親の全テストではなく、MySQL で意味のあるテストだけを選んで実行したいため。
// 実行には -Dmysql.url / -Dmysql.user が必要。テストごとに使い捨てデータベースを作成し @AfterEach で削除する。
class WorkspaceRecoveryMySqlIT {
    @TempDir Path temporary;
    private JdbcTemplate admin;
    private String schema;
    private String url;
    private String user;
    private String password;
    private WorkspaceRecoveryStoreTest fixture;

    // 【補足】使い捨てデータベースを作り、そこへ接続する recoveryDataSource を持つ fixture（WorkspaceRecoveryStoreTest）を構築して
    // 親の setUp() を手動で呼ぶ（委譲なので JUnit が自動で呼んでくれないため）。@TempDir の一時ディレクトリも手渡す。
    // connectionTimeZone 付きの版は、接続ごとのタイムゾーン差異を試すテストから使われる。
    @BeforeEach
    void setup() throws Exception {
        url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        user = System.getProperty("mysql.user");
        password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "workspace_recovery_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        url = url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema);
        fixture = new WorkspaceRecoveryStoreTest() {
            @Override
            DataSource recoveryDataSource() {
                return recoveryDataSource("UTC");
            }

            @Override
            DataSource recoveryDataSource(String connectionTimeZone) {
                return new DriverManagerDataSource(url + (url.contains("?") ? "&" : "?")
                        + "connectionTimeZone=" + URLEncoder.encode(connectionTimeZone, StandardCharsets.UTF_8),
                        user, password);
            }
        };
        fixture.temporary = temporary;
        fixture.setUp();
    }

    // 【補足】以下のテストはすべて fixture の同名テストへの委譲。各テストの意味は WorkspaceRecoveryStoreTest 側のコメントを参照。
    @Test
    void capturesAndVerifiesSessionsThatPinStoredDefinitions() throws Exception {
        fixture.capturesAndVerifiesSessionsThatPinStoredDefinitions();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void corruptSessionSkillsInvalidatesCaptureInsteadOfRetrying(boolean badVersion) throws Exception {
        fixture.corruptSessionSkillsInvalidatesCaptureInsteadOfRetrying(badVersion);
    }

    @Test
    void recoveryAdmissionIgnoresOtherOperationKindsButBlocksUnresolvedSessionEffects() {
        fixture.recoveryAdmissionIgnoresOtherOperationKindsButBlocksUnresolvedSessionEffects();
    }

    @Test
    void pinsRetainedRetirementWithoutReopeningItsCheckpointOrWriter() {
        fixture.pinsRetainedRetirementWithoutReopeningItsCheckpointOrWriter();
    }

    @Test
    void retirementDriftInvalidatesThePinnedCut() {
        fixture.retirementDriftInvalidatesThePinnedCut();
    }

    // 【補足】MySQL の接続タイムゾーン設定に影響されずにリースの指紋（時刻の精度）が保たれることを確認する。H2 では再現しにくい観点。
    @Test
    void leaseFingerprintKeepsWallClockPrecisionAcrossConnectionTimeZones() {
        fixture.leaseFingerprintKeepsWallClockPrecisionAcrossConnectionTimeZones();
    }

    @Test
    void registrationRejectsExistingPhysicalDeleteIntentAndRollsBackItsProtection() {
        fixture.registrationRejectsExistingPhysicalDeleteIntentAndRollsBackItsProtection();
    }

    @Test
    void registrationRejectsAPrivateClosureResourceDeleteIntent() {
        fixture.registrationRejectsAPrivateClosureResourceDeleteIntent();
    }

    // 【補足】セッションのルート行のロック待ちの後で削除予定（delete intent）を読み直すことを確認する。実際の行ロックが必要なので MySQL での実行が重要。
    @Test
    void registrationReadsDeleteIntentAfterWaitingForTheSessionRoot() throws Exception {
        fixture.registrationReadsDeleteIntentAfterWaitingForTheSessionRoot();
    }

    @Test
    void completedGcRetirementExportsItsAuthorityAndVerifiesWithoutResettingCounters() throws Exception {
        fixture.completedGcRetirementExportsItsAuthorityAndVerifiesWithoutResettingCounters();
    }

    @Test
    void partialOrUnknownGcCannotBePresentedAsACollectedRetirement() {
        fixture.partialOrUnknownGcCannotBePresentedAsACollectedRetirement();
    }

    // 【補足】使い捨てデータベースを削除する。
    @AfterEach
    void cleanup() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }
}
