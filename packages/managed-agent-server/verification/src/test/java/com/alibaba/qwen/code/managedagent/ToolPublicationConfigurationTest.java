package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ToolPublicationConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;

import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: 「ツール成果物の公開（tool publication）」機能の設定値検証を確かめる単体テスト。
// - 対象: server/.../config/ToolPublicationConfiguration（Bean 生成時に設定の妥当性を検査）、
//   persistence/.../ToolPublicationDataStore.VerificationBudget（検証処理のタイムアウト計算）、
//   adapters/.../artifact/AliyunObjectStoreClient.buildOss()（Alibaba Cloud OSS クライアント生成）。
// - 方針: 予算（スループット・最大タイムアウト）を暗黙の既定値で補わず、明示されていなければ起動時に
//   失敗させる。設定ミスのまま本番で「検証が時間内に終わらない」事故を防ぐため。
// - Spring コンテキストは起動せず、設定クラスを new して依存は Mockito の mock で済ませている。
class ToolPublicationConfigurationTest {
    // 【補足】既定値の確認: 機能は無効、検証の同時実行数は 2、スループット下限と最大タイムアウトは
    // 未設定（null）。つまり有効化するなら運用者が予算を明示しなければならない。
    @Test
    void disabledPublicationHasNoImplicitVerificationBudget() {
        var settings = new ManagedAgentProperties().getToolPublication();
        assertThat(settings.isEnabled()).isFalse();
        assertThat(settings.getVerificationConcurrency()).isEqualTo(2);
        assertThat(settings.getVerificationBytesPerSecond()).isNull();
        assertThat(settings.getMaxVerificationTimeout()).isNull();
    }

    // 【補足】検証の同時実行数が 0 だと検証用スレッドプールを作れないので、Bean 生成時に拒否する。
    @Test
    void verificationRequiresASeparateBoundedPool() {
        var properties = new ManagedAgentProperties();
        properties.getToolPublication().setVerificationConcurrency(0);
        assertThatThrownBy(() -> new ToolPublicationConfiguration().toolPublicationVerifier(
                mock(ToolPublicationDataStore.class), properties)).hasMessageContaining("Invalid verification concurrency");
    }

    // 【補足】設定を 1 つずつ足しながら、どの段階で何のエラーになるかを順に確認する:
    //   1. 最大検証タイムアウト未設定 → "deadlines are required"
    //   2. スループット下限（bytes/秒）未設定 → "throughput floor"
    //   3. 1KiB/秒 では 1GiB の実行容量を検証しきれない（タイムアウト超過）→ "exceeds its configured budget"
    //   4. 1MiB/秒 なら約 1024 秒 + 基本 10 秒で 20 分以内に収まり成功
    //   5. 最大タイムアウト 26 分は上限 25 分を超える → "Invalid publication verification budget"
    @Test
    void requiresExplicitBudgetAndRejectsCapacityThatCannotFit() {
        var properties = new ManagedAgentProperties();
        var settings = properties.getToolPublication();
        settings.setOperationTimeout(Duration.ofSeconds(10));
        settings.setClaimTimeout(Duration.ofSeconds(5));
        settings.setExecutionBytes(1024L * 1024 * 1024);
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("deadlines are required");
        settings.setMaxVerificationTimeout(Duration.ofMinutes(20));
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("throughput floor");
        settings.setVerificationBytesPerSecond(1024L);
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("exceeds its configured budget");
        settings.setVerificationBytesPerSecond(1024L * 1024);
        assertThat(data(properties)).isNotNull();
        settings.setMaxVerificationTimeout(Duration.ofMinutes(26));
        assertThatThrownBy(() -> data(properties)).hasMessageContaining("Invalid publication verification budget");
    }

    // 【補足】VerificationBudget.timeout(基本時間, バイト数) の計算を確認する（1024 bytes/秒、上限 5 秒）。
    //   - 0 バイト → 基本の 1 秒のまま
    //   - 1025 バイト → 1024 で割って切り上げ 2 秒、合計 3 秒（端数は必ず切り上げる）
    //   - 4097 バイト → 切り上げ 5 秒 + 1 秒 = 6 秒 > 上限 5 秒 → 上限に丸めず（clamp せず）例外
    //   - 負のバイト数 → 不正値として例外
    @Test
    void roundsWorkUpAndNeverClampsAnInsufficientBudget() {
        var budget = new ToolPublicationDataStore.VerificationBudget(1024, Duration.ofSeconds(5));
        assertThat(budget.timeout(Duration.ofSeconds(1), 0)).isEqualTo(Duration.ofSeconds(1));
        assertThat(budget.timeout(Duration.ofSeconds(1), 1025)).isEqualTo(Duration.ofSeconds(3));
        assertThatThrownBy(() -> budget.timeout(Duration.ofSeconds(1), 4097))
                .hasMessageContaining("exceeds its configured budget");
        assertThatThrownBy(() -> budget.timeout(Duration.ofSeconds(1), -1))
                .hasMessageContaining("Invalid publication verification size");
    }

    // 【補足】OSS（Alibaba Cloud のオブジェクトストレージ）クライアントの生成設定を確認する。
    //   - 渡した資格情報プロバイダーがそのまま使われる
    //   - 署名方式は V4、エラー時の再試行は最大 1 回
    //   - PUT（書き込み）が 503 で失敗しても自動再試行しない（二重書き込みを避けるため）
    //   - endpoint が https でなければ "regional HTTPS" エラーで拒否する
    // 資格情報は "test" のダミーで、実際の通信は行わない。
    @Test
    void sharedOssFactoryPreservesEndpointSigningAndRetryPolicy() {
        var properties = new ManagedAgentProperties();
        var settings = properties.getToolPublication();
        settings.setOssRegion("cn-hangzhou");
        settings.setOssEndpoint("https://oss-cn-hangzhou.aliyuncs.com");
        // 【補足】リージョン（cn-hangzhou）に対応する HTTPS の endpoint。下の http 版との対比で使う。
        settings.setOssBucket("private-test-bucket");
        settings.setServiceBaseUrl("https://test.invalid");
        // 【補足】.invalid は名前解決されない予約 TLD。誤って外部に通信しないためのダミー URL。
        var credentials = new com.aliyun.oss.common.auth.DefaultCredentialProvider(
                new com.aliyun.oss.common.auth.DefaultCredentials("test", "test"));
        var client = (com.aliyun.oss.OSSClient) com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient.buildOss(properties, credentials);
        try {
            assertThat(client.getCredentialsProvider()).isSameAs(credentials);
            assertThat(client.getClientConfiguration().getSignatureVersion())
                    .isEqualTo(com.aliyun.oss.common.comm.SignVersion.V4);
            assertThat(client.getClientConfiguration().getMaxErrorRetry()).isEqualTo(1);
            var request = new com.aliyun.oss.common.comm.RequestMessage("private-test-bucket", "key");
            request.setMethod(com.aliyun.oss.HttpMethod.PUT);
            var response = new com.aliyun.oss.common.comm.ResponseMessage(
                    new com.aliyun.oss.common.comm.ServiceClient.Request());
            response.setStatusCode(503);
            assertThat(client.getClientConfiguration().getRetryStrategy().shouldRetry(
                    new com.aliyun.oss.OSSException("write failure"), request, response, 0)).isFalse();
        } finally {
            client.shutdown();
        }
        settings.setOssEndpoint("http://oss-cn-hangzhou.aliyuncs.com");
        // 【補足】http（平文）の endpoint はクライアント生成時点で拒否されること。
        assertThatThrownBy(() -> com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient.buildOss(properties, credentials))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("regional HTTPS");
    }

    // 【補足】ToolPublicationDataStore の Bean 生成（設定検証を含む）だけを試すヘルパー。依存はすべて mock。
    private ToolPublicationDataStore data(ManagedAgentProperties properties) {
        return new ToolPublicationConfiguration().toolPublicationDataStore(mock(JdbcTemplate.class),
                mock(PlatformTransactionManager.class), mock(ToolPublicationStore.class),
                mock(JdbcManagedSessionStore.class), mock(ToolPublicationObjectStore.class), properties);
    }
}
