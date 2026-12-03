package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.util.UUID;

// 【補足】このファイルの役割: ToolPublicationStoreTest（ツール成果物公開ストアの単体テスト。通常は H2 で実行）の
// うち、「期限切れ・中断からの回復」と「ロック待ちの順序」に関わるテストだけを本物の MySQL 上で再実行する結合テスト。
// - テスト本体は ToolPublicationStoreTest にあり、ここでは匿名サブクラスで publicationDataSource() を
//   上書きして DB だけを MySQL に差し替え、各メソッドをそのまま呼び出している（委譲）。
// - 回復処理やロックの挙動は、H2 と MySQL（InnoDB の行ロック・ギャップロック）で差が出やすいため、
//   本番と同じ MySQL での確認が必要。
// - 実行には -Dmysql.url / -Dmysql.user（任意で -Dmysql.password）が必要。テストごとに専用 DB を作り、終了後に DROP する。
class ToolPublicationRecoveryMySqlIT {
    // 【補足】admin は CREATE/DROP DATABASE 用の管理接続、schema はこのテスト専用 DB 名、
    // fixture は委譲先の ToolPublicationStoreTest インスタンス。
    private JdbcTemplate admin;
    private String schema;
    private ToolPublicationStoreTest fixture;

    // 【補足】ToolPublicationStoreTest の匿名サブクラスを作り、DB の取得先だけを差し替える。
    // ToolPublicationRecoveryMySqlIT.this.～ は「外側クラスのメソッド」を明示的に呼ぶ Java の書き方
    // （匿名クラス自身の同名メソッドとの取り違えを避ける）。その後 fixture.setup() でスキーマを準備する。
    @BeforeEach
    void setup() {
        fixture = new ToolPublicationStoreTest() {
            @Override
            DataSource publicationDataSource() {
                return ToolPublicationRecoveryMySqlIT.this.publicationDataSource();
            }
        };
        fixture.setup();
    }

    // 【補足】MySQL にテスト専用 DB（publication_recovery_<UUID>）を作り、その DB を指す DataSource を返す。
    //   1. mysql.url が "jdbc:mysql://ホスト/DB名[?オプション]" の形かを正規表現で検査する。
    //   2. 管理接続で CREATE DATABASE する。
    //   3. URL の DB 名部分（"/" から "?" または末尾まで）を新しい DB 名に置き換えて接続先にする。
    private DataSource publicationDataSource() {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "publication_recovery_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        return new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
    }

    // 【補足】以下の各テストは ToolPublicationStoreTest の同名メソッドへの委譲。内容の要約（主にメソッド名からの要約。
    // 詳細は ToolPublicationStoreTest 側を参照）:
    // - recoversExpired...: 期限切れの候補を回復しても、バイト数・クォータ・元の締め切りが変わらない
    //   （terminal = 終端状態か否かの 2 パターン）。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void recoversExpiredCandidatesWithoutChangingBytesQuotaOrOriginalDeadline(boolean terminal) throws Exception {
        fixture.recoversExpiredCandidatesWithoutChangingBytesQuotaOrOriginalDeadline(terminal);
    }

    // 【補足】締め切り超過またはクレーム（処理権）失効の後でも、保留中の書き込みを再開できるか
    // （terminal × expired の 4 通りを CsvSource で列挙）。
    @ParameterizedTest
    @CsvSource({"false,false", "false,true", "true,false", "true,true"})
    void resumesHeldWriteAfterDeadlineOrClaimExpiry(boolean terminal, boolean expired) throws Exception {
        fixture.resumesHeldWriteAfterDeadlineOrClaimExpiry(terminal, expired);
    }

    // 【補足】封印（seal）処理はカタログに記録されたバイト数から検証時間を見積もり、基本の締め切りを超えても完了できるか。
    @Test
    void sealUsesCatalogBytesToFinishBeyondTheBaseDeadline() {
        fixture.sealUsesCatalogBytesToFinishBeyondTheBaseDeadline();
    }

    // 【補足】期限切れになった部分は期限切れのまま残り、フェンス（失効扱い）された公開は回復できないこと。
    @Test
    void expiredPrefixRemainsExpiredAndFencedPublicationCannotRecover() {
        fixture.expiredPrefixRemainsExpiredAndFencedPublicationCannotRecover();
    }

    // 【補足】フェーズは有効でも締め切りが過ぎていれば、予約・更新・ディスパッチを受け付けないこと。
    @Test
    void activePhaseWithExpiredDeadlinePreventsReserveRenewAndDispatch() {
        fixture.activePhaseWithExpiredDeadlinePreventsReserveRenewAndDispatch();
    }

    // 【補足】以下 3 つはローカル予約（local reservation）とロックの関係を確認する。
    // - ライフサイクルの配置処理や公開ガードのロック解放を待たずに予約できること。
    @Test
    void localReservationDoesNotWaitForLifecyclePlacementOrThePublicationGuard() throws Exception {
        fixture.localReservationDoesNotWaitForLifecyclePlacementOrThePublicationGuard();
    }

    // 【補足】- 公開トランザクションがコミットされるまで、ブローカー側の 2 行（ma_runtime_binding と
    //   ma_tool_execution）の行ロックを保持し続けること。
    @Test
    void localReservationHoldsBothBrokerRowsUntilThePublicationCommits() throws Exception {
        fixture.localReservationHoldsBothBrokerRowsUntilThePublicationCommits();
    }

    // 【補足】- 退役（retirement）処理の完了を待った後、バインディングを再確認してから予約すること
    //   （待っている間に状態が変わっている可能性があるため）。
    @Test
    void localReservationRechecksBindingAfterWaitingForRetirement() throws Exception {
        fixture.localReservationRechecksBindingAfterWaitingForRetirement();
    }

    // 【補足】setup の途中で失敗した場合も考え、admin・schema が設定済みのときだけ DB を削除する。
    @AfterEach
    void removeTestSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }
}
