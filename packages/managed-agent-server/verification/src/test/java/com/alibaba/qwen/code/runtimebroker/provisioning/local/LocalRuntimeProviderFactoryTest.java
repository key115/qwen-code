package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Path;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: LocalRuntimeProviderFactory（ローカルプロセス方式の Runtime プロバイダーを
// 設定 ManagedAgentProperties から組み立てる SPI 実装）のテスト。
// 起動時の設定検証（validate / create / preflight）が、状態ディレクトリを作ったりホスト識別子を読んだりといった
// 副作用を起こさずに行われることを確認する。設定ミスの検出だけでディスクに痕跡が残ると、
// 誤ったパスにディレクトリが作られるなどの事故につながるため。
// settings() は存在しないパス（temporary/not-created 配下）を指す設定を作り、テスト後にそのパスが
// 作られていないこと（doesNotExist）で副作用がないことを確かめる。アサーションには AssertJ（assertThat）を使っている。
class LocalRuntimeProviderFactoryTest {
    @TempDir
    Path temporary;

    // 【補足】既定設定では永続モード（durable-local-process）と信頼済み再起動復旧が有効であること、
    // validate() がファイルを作らずに通ることを確認する。
    @Test
    void validatesConfigurationWithoutReadingLocalFilesOrHostIdentity() {
        var settings = settings();
        var factory = new LocalRuntimeProviderFactory();
        assertThat(settings.getRuntimeBroker().isDurableLocalProcess()).isTrue();
        assertThat(settings.getRuntimeBroker().isTrustedLocalRebootRecovery()).isTrue();
        factory.validate(settings);
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    // 【補足】create() も先に validate と同じ検証を行い、ワーカーのエントリ（cli.js のパス）が空なら
    // 状態ディレクトリを開く前に IllegalStateException で失敗することを確認する。
    @Test
    void createReusesConfigurationValidationBeforeOpeningLocalState() {
        var settings = settings();
        settings.getRuntimeBroker().setWorkerEntry("");
        assertThatThrownBy(() -> new LocalRuntimeProviderFactory().create(settings, null, RuntimeProviderDependencies.NONE))
                .isInstanceOf(IllegalStateException.class).hasMessage("Runtime worker entry is required");
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    // 【補足】managed extensions（拡張機能）を有効にした場合、そのキャッシュディレクトリは絶対パス必須。
    // 相対パスはプロセスの作業ディレクトリ次第で場所が変わるため拒否する。
    @Test
    void rejectsRelativeExtensionCacheBeforeOpeningLocalState() {
        var settings = settings();
        settings.getManagedExtensions().setEnabled(true);
        settings.getManagedExtensions().setCacheDirectory("relative-cache");
        assertThatThrownBy(() -> new LocalRuntimeProviderFactory().validate(settings))
                .isInstanceOf(IllegalArgumentException.class).hasMessage("Extension cache must be absolute");
        assertThat(temporary.resolve("not-created")).doesNotExist();
    }

    // 【補足】preflight（起動前の診断チェック）で、workspaceCwd が空文字や空白だけなら「未設定」として扱うことを確認する。
    // 状態ディレクトリを現在の作業ディレクトリ配下に置いても、broker-state チェックは WARN のままで、
    // 「Workspace ルートの中にある」という誤った指摘をしないこと。
    @Test
    void preflightTreatsABlankWorkspaceCwdAsUnconfigured() throws IOException {
        Path stateUnderCwd = Path.of("").toRealPath().resolve("qwen-preflight-absent-state");
        for (String blank : List.of("", "   ")) {
            var settings = settings();
            settings.getRuntimeBroker().setWorkspaceCwd(blank);
            // `Path.of("")` is this process's working directory and whitespace
            // is not a configured path; neither may read as a Workspace root.
            // 空文字列から作った Path はこのプロセスの作業ディレクトリを指し、空白だけの文字列は設定された
            // パスを表さない。どちらも Workspace ルートとして読んではならない。
            settings.getRuntimeBroker().setStateDirectory(stateUnderCwd.toString());
            assertThat(new LocalRuntimeProviderFactory().preflight(settings))
                    .filteredOn(check -> check.name().equals("broker-state"))
                    .singleElement()
                    .satisfies(check -> {
                        assertThat(check.status())
                                .isEqualTo(RuntimeProviderFactory.Status.WARN);
                        assertThat(String.valueOf(check.remediation()))
                                .doesNotContain("outside every configured Workspace");
                        assertThat(String.valueOf(check.detail()))
                                .doesNotContain("Workspace root");
                    });
        }
    }

    // 【補足】状態ディレクトリ・node 実行ファイル・ワーカーエントリをすべて「存在しないパス」に向けた設定を作る。
    private ManagedAgentProperties settings() {
        var settings = new ManagedAgentProperties();
        var broker = settings.getRuntimeBroker();
        Path absent = temporary.resolve("not-created");
        broker.setStateDirectory(absent.resolve("state").toString());
        broker.setNodeExecutable(absent.resolve("node").toString());
        broker.setWorkerEntry(absent.resolve("cli.js").toString());
        return settings;
    }
}
