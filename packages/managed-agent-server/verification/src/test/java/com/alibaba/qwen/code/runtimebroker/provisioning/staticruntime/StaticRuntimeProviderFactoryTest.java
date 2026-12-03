package com.alibaba.qwen.code.runtimebroker.provisioning.staticruntime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: StaticRuntimeProviderFactory（runtime-static モジュール）の単体テスト。
// 「static」プロバイダーはランタイムを自分で起動せず、設定で与えた固定のエンドポイント・トークン・
// リース情報（runtimeInstanceId / leaseId / epoch）をそのまま返すだけの最も単純な方式
// （既に起動済みの Qwen Code ランタイムに接続する開発・検証用途）【推測】。
// ここでは、(1) 設定値どおりのリースが返ること、(2) 起動前診断（preflight）で状態ディレクトリを確認すること、
// (3) static では成り立たない設定（Session 分離・トークンなし・ローカル復旧）を拒否すること、を確認する。
// AssertJ（assertThat(...).isEqualTo(...) 形式のアサーションライブラリ）を使っている。
class StaticRuntimeProviderFactoryTest {
    @TempDir
    Path temporary;

    // 【補足】create() の第 2 引数（transport）に null、依存に NONE を渡しても動くこと、
    // つまり static プロバイダーは HTTP 通信や SSH 等の他の部品（ports）に触れないことを確認する。
    // provision() は CompletionStage（Java の非同期結果。JS の Promise に相当）を返すので、
    // toCompletableFuture().join() で完了を待って結果のリースを取り出している。
    // エンドポイント末尾に "/" が補われること、requiresDurableIdentity()=false（永続的な識別子を要求しない）、
    // supportsDrainedStop()=false（作業を捌き切ってから止める停止方式に非対応）も確認している。
    @Test
    void returnsTheConfiguredLeaseWithoutAccessingOtherProviderPorts() {
        var settings = settings();
        var factory = new StaticRuntimeProviderFactory();
        try (var provider = factory.create(settings, null, RuntimeProviderDependencies.NONE)) {
            var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", "sha256:"
                    + "0".repeat(64), "workspace");
            var request = provider.createRequest(scope, null);
            var lease = provider.provision(request).toCompletableFuture().join();
            assertThat(provider.kind()).isEqualTo("static");
            assertThat(request.requiresDurableIdentity()).isFalse();
            assertThat(provider.supportsDrainedStop()).isFalse();
            assertThat(lease.getEndpoint()).isEqualTo(URI.create("http://127.0.0.1:41270/"));
            assertThat(lease.getToken()).isEqualTo("static-token");
            assertThat(lease.getRuntimeInstanceId()).isEqualTo("original-runtime");
            assertThat(lease.getLeaseId()).isEqualTo("original-lease");
            assertThat(lease.getEpoch()).isEqualTo(7);
        }
    }

    // 【補足】static はローカルのワークスペースを前提とする（usesLocalWorkspace()=true）ため、
    // preflight() はブローカーの状態ディレクトリ（broker-state）を確認する。
    // 未設定なら FAIL、書き込み可能な一時ディレクトリを設定すれば PASS になることを確認する。
    // singleElement() は「結果がちょうど 1 件であること」を検証しつつ、その要素に対して検査を続ける AssertJ の書き方。
    @Test
    void keepsStateAndWorkspaceDirectoryPreflightRequirements() {
        var settings = settings();
        var factory = new StaticRuntimeProviderFactory();
        assertThat(factory.usesLocalWorkspace()).isTrue();
        assertThat(factory.preflight(settings)).singleElement()
                .satisfies(check -> assertThat(check.status()).isEqualTo(RuntimeProviderFactory.Status.FAIL));
        settings.getRuntimeBroker().setStateDirectory(temporary.toString());
        assertThat(factory.preflight(settings)).singleElement().satisfies(check -> {
            assertThat(check.name()).isEqualTo("broker-state");
            assertThat(check.status()).isEqualTo(RuntimeProviderFactory.Status.PASS);
        });
    }

    // 【補足】validate() が次の 3 つを順に拒否することを確認する:
    // 1. isolationClass=session: 固定の 1 ランタイムしかないので Session ごとの分離はできない（workspace 分離のみ）。
    // 2. トークンが空: ランタイムへの認証ができない。
    // 3. trustedLocalRebootRecovery=true: 自前で起動していないランタイムを再起動後に復旧することはできない。
    @Test
    void refusesSessionIsolationMissingCredentialsAndLocalRecovery() {
        var settings = settings();
        var broker = settings.getRuntimeBroker();
        var factory = new StaticRuntimeProviderFactory();
        broker.setIsolationClass("session");
        assertThatThrownBy(() -> factory.validate(settings)).hasMessageContaining("workspace isolation");
        broker.setIsolationClass("workspace");
        broker.setStaticToken("");
        assertThatThrownBy(() -> factory.validate(settings)).hasMessageContaining("token is required");
        broker.setStaticToken("static-token");
        broker.setTrustedLocalRebootRecovery(true);
        assertThatThrownBy(() -> factory.validate(settings)).hasMessageContaining("trusted-local-reboot-recovery=false");
    }

    // 【補足】テスト共通の正しい static 設定（固定エンドポイント・トークン・リース情報、epoch=7）を作るヘルパー。
    private static ManagedAgentProperties settings() {
        var settings = new ManagedAgentProperties();
        var broker = settings.getRuntimeBroker();
        broker.setProvisioner("static");
        broker.setIsolationClass("workspace");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setStaticEndpoint("http://127.0.0.1:41270");
        broker.setStaticToken("static-token");
        broker.setStaticRuntimeInstanceId("original-runtime");
        broker.setStaticLeaseId("original-lease");
        broker.setStaticEpoch(7);
        return settings;
    }
}
