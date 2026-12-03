package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.sql.Connection;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Runtime Broker の JDBC 永続化層の共通ヘルパー
// JdbcRepositorySupport（persistence/src/main/java/.../persistence/JdbcRepositorySupport.java）の単体テスト。
// 各 Jdbc*Repository が共通で使う以下の部品を検証する:
//   - scopeKey()/requestKey(): DB の一意キーとして使う「正規参照（canonical reference）」文字列の生成
//   - databaseNow()/databaseNowPrecise(): アプリの時計ではなく DB サーバーの時計で現在時刻を取る処理
//   - leaseUntil(): リース（lease、一定時間の占有権）の期限計算
//   - setInstant(): Instant を epoch ミリ秒の BIGINT として PreparedStatement に詰める処理
// DB には H2 のインメモリ DB を MySQL 互換モード（MODE=MySQL）で使い、MySQL サーバー無しで素早く実行できるようにしている。
class JdbcRepositorySupportTest {
    // 【補足】同じスコープでも「managed なストレージ指定あり」「なし（legacy）」「別のストレージ名」の要求は
    // 別々のキーになることを確認する。キーが衝突すると、別の実行環境（runtime）を誤って再利用してしまう。
    // "v1|" はキー形式のバージョン接頭辞で、同じ入力からは毎回同じキーが得られる（決定的）ことも確認している。
    @Test
    void separatesManagedStorageIdentityWithCanonicalReferences() {
        RuntimeProvisionRequest managed = ManagedContextProtocolTest.request();
        RuntimeProvisionRequest legacy = new RuntimeProvisionRequest(
                managed.getScope(), null, managed.getProvisionerKind());
        // The de-hash replaces the legacy SHA-256 scope/request keys with
        // canonical references; identity separation must still hold.
        // ハッシュの廃止に伴い、旧来の SHA-256 のスコープ・要求キーを正規参照に置き換えても、異なる識別
        // 情報は引き続き分離する必要がある。
        String scopeRef = JdbcRepositorySupport.scopeKey(managed.getScope());
        assertTrue(scopeRef.startsWith("v1|"));
        assertEquals(scopeRef, JdbcRepositorySupport.scopeKey(managed.getScope()));
        assertTrue(JdbcRepositorySupport.requestKey(legacy).startsWith("v1|"));
        org.junit.jupiter.api.Assertions.assertNotEquals(JdbcRepositorySupport.requestKey(legacy),
                JdbcRepositorySupport.requestKey(managed));
        RuntimeProvisionRequest other = new RuntimeProvisionRequest(managed.getScope(), null,
                managed.getProvisionerKind(), "different-storage");
        org.junit.jupiter.api.Assertions.assertNotEquals(JdbcRepositorySupport.requestKey(managed),
                JdbcRepositorySupport.requestKey(other));
    }

    // 【補足】DB 時計の読み取りを検証する。databaseNowPrecise() はミリ秒精度（ナノ秒部の端数なし）、
    // databaseNow() は秒単位に切り捨てた値（保存しても丸め誤差が出ない "storage safe" な値）を返すこと、
    // かつ実時刻から 5 秒以上ずれていないことを確認する。
    // 複数のブローカープロセスがリース期限を比較するため、各プロセスのローカル時計ではなく共通の DB 時計を基準にしている。
    // UUID を URL に含めるのはテストごとに独立した DB にするため。DB_CLOSE_DELAY=-1 は接続を閉じても DB を残す H2 の指定。
    @Test
    void databaseClockProvidesPreciseAndStorageSafeReadings()
            throws Exception {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:runtime-broker-clock-"
                + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");

        try (Connection connection = dataSource.getConnection()) {
            assertDatabaseClock(JdbcRepositorySupport
                    .databaseNowPrecise(connection));
            assertStorageSafeClock(
                    JdbcRepositorySupport.databaseNow(connection));
        }
    }

    // 【補足】リース期限は秒単位に「切り上げ」られることを確認する。
    // 例: 00:00:00.750 + 1 秒 = 00:00:01.750 → 00:00:02 に切り上げ（切り捨てるとリースが 1 秒より短くなってしまう）。
    // 端数がない場合（00:00:00 + 1 秒）はそのまま 00:00:01。
    @Test
    void leaseDeadlineRoundsUpWithoutShorteningTheDuration() {
        Instant fractional = Instant.parse("2026-09-20T00:00:00.750123Z");
        assertEquals(Instant.parse("2026-09-20T00:00:02Z"),
                JdbcRepositorySupport.leaseUntil(fractional,
                        Duration.ofSeconds(1)));
        Instant exact = Instant.parse("2026-09-20T00:00:00Z");
        assertEquals(Instant.parse("2026-09-20T00:00:01Z"),
                JdbcRepositorySupport.leaseUntil(exact,
                        Duration.ofSeconds(1)));
    }

    // 【補足】setInstant() が範囲外の時刻を SQLException で拒否することを確認する。
    // 1970 年より前（負の epoch ミリ秒）と、long のミリ秒に収まらない Instant.MAX は保存できない。
    // 正常値はマイクロ秒以下が切り捨てられたミリ秒値（…123）として DB に渡ることを、SELECT で読み戻して確かめている。
    @Test
    void instantParametersRejectNegativeAndOverflowingEpochMilliseconds() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:instant-range-" + UUID.randomUUID() + ";MODE=MySQL");
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("SELECT CAST(? AS BIGINT)")) {
            assertThrows(java.sql.SQLException.class, () -> JdbcRepositorySupport.setInstant(
                    statement, 1, Instant.ofEpochMilli(-1)));
            assertThrows(java.sql.SQLException.class, () -> JdbcRepositorySupport.setInstant(
                    statement, 1, Instant.MAX));
            JdbcRepositorySupport.setInstant(statement, 1, Instant.parse("2040-01-01T00:00:00.123456Z"));
            try (var row = statement.executeQuery()) {
                assertTrue(row.next());
                assertEquals(2_208_988_800_123L, row.getLong(1));
            }
        }
    }

    // 【補足】DB 時計の検証ヘルパー。JdbcRuntimeBrokerMySqlIT.databaseClockIgnoresSessionTimeZone() からも
    // static で再利用され、本物の MySQL で同じ条件を確認する。
    // ミリ秒未満の端数がないこと、実時刻との差が 5 秒未満であることを確認する。
    static void assertDatabaseClock(Instant actual) {
        assertEquals(0, actual.getNano() % 1_000_000);
        Duration drift = Duration.between(Instant.now(), actual).abs();
        assertTrue(drift.compareTo(Duration.ofSeconds(5)) < 0,
                () -> "database clock drifted by " + drift);
    }

    // 【補足】秒単位に切り捨て済み（ナノ秒部が 0）であることも追加で確認する版。
    static void assertStorageSafeClock(Instant actual) {
        assertEquals(0, actual.getNano());
        assertDatabaseClock(actual);
    }
}
