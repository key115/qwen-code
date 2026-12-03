package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeAccess;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SshRuntimeProviderFactory（runtime-ssh モジュール）の単体テスト。
// このファクトリーは設定 provisioner=ssh-process（または local-process との併用）のときに、
// リモートホストへ SSH 接続して Qwen Code のワーカープロセスを起動する SshRuntimeProvisioner を生成する。
// ここでは主に validate()（起動前の設定チェック）と create()（プロバイダー生成）の振る舞いを確認する:
// - リモート実行なのでローカルのファイル/ディレクトリを要求・作成しないこと
// - SSH 接続はファクトリーが自前で作らず、共有の接続管理（SshConnections）を「借りる」こと
// - SSH ノード構成や、SSH と両立しない設定（ローカル復旧・Session-create warm 等）を起動前に拒否すること
// Mockito の mock()/verify() で「どのメソッドが呼ばれたか（呼ばれなかったか）」を検証している。
class SshRuntimeProviderFactoryTest {
    // 【補足】@TempDir は JUnit 5 がテストごとに一時ディレクトリを作って注入し、終了後に削除する仕組み。
    @TempDir
    Path temporary;

    // 【補足】状態ディレクトリ・node 実行ファイル・cli.js をすべて「存在しないパス」にしても、
    // validate() と preflight()（起動前診断）が通り、しかもそのディレクトリを作成しないことを確認する。
    // SSH プロバイダーではワーカーはリモートホストで動くため、ブローカー側のローカルパスは使われない。
    // ここでローカルの存在確認やディレクトリ作成をしてしまうと、不要な副作用や誤った起動失敗につながる。
    // usesLocalWorkspace()=false は「ローカルのワークスペースディレクトリを前提にしない」宣言。
    @Test
    void validatesRemoteSettingsWithoutRequiringLocalFilesOrCreatingConnections() {
        var settings = settings();
        Path absent = temporary.resolve("not-created");
        settings.getRuntimeBroker().setStateDirectory(absent.toString());
        settings.getRuntimeBroker().setNodeExecutable(absent.resolve("node").toString());
        settings.getRuntimeBroker().setWorkerEntry(absent.resolve("cli.js").toString());
        var factory = new SshRuntimeProviderFactory();
        assertThat(factory.kinds()).containsExactly("ssh-process");
        assertThat(factory.usesLocalWorkspace()).isFalse();
        factory.validate(settings);
        assertThat(factory.preflight(settings)).allMatch(check -> check.status()
                == com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory.Status.PASS);
        assertThat(absent).doesNotExist();
    }

    // 【補足】ssh.enabled=false（SSH ノードの登録機能を無効化）でも create() でプロバイダーを生成でき、
    // そのとき SshRuntimeAccess からは connections()（共有 SSH 接続管理）を 1 回取得するだけで、
    // 接続そのもの（SshConnections）には一切触れない（＝生成時に SSH 接続を張らない）ことを確認する。
    // RuntimeProviderDependencies を匿名クラスで実装し、ssh() だけモックを返すようにしている。
    // try-with-resources（try (var provider = ...)）で、テスト終了時に provider.close() が自動で呼ばれる。
    @Test
    void createsOnlySshAndBorrowsTheSharedConnectionsWhenRegistrationIsDisabled() {
        var settings = settings();
        settings.getRuntimeBroker().getSsh().setEnabled(false);
        var connections = mock(SshConnections.class);
        var access = mock(SshRuntimeAccess.class);
        when(access.connections()).thenReturn(connections);
        var dependencies = new RuntimeProviderDependencies() {
            @Override
            public SshRuntimeAccess ssh() {
                return access;
            }
        };
        try (var provider = new SshRuntimeProviderFactory().create(settings, new HttpRuntimeTransport(), dependencies)) {
            assertThat(provider.kind()).isEqualTo("ssh-process");
            assertThat(provider.supportsDrainedStop()).isTrue();
        }
        verify(access).connections();
        verifyNoMoreInteractions(access);
        verifyNoInteractions(connections);
    }

    // 【補足】プロバイダー生成前に設定ミスを検出することを確認する。
    // 1. 依存（ports）が RuntimeProviderDependencies.NONE のとき、その ssh() が
    //    "SSH Workspace access is unavailable" を投げるので create() が失敗する。
    // 2. 同じ nodeId のノードを 2 つ登録すると validate() が "unique" を含む例外を投げる。
    // 重複ノードを許すと、どのホストに Session を割り当てたか一意に決まらなくなるため。
    @Test
    void rejectsMissingPortsAndDuplicateNodesBeforeCreatingAProvider() {
        var settings = settings();
        var factory = new SshRuntimeProviderFactory();
        assertThatThrownBy(() -> factory.create(settings, new HttpRuntimeTransport(), RuntimeProviderDependencies.NONE))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("SSH Workspace access");
        var node = settings.getRuntimeBroker().getSsh().getNodes().getFirst();
        settings.getRuntimeBroker().getSsh().setNodes(List.of(node, node));
        assertThatThrownBy(() -> factory.validate(settings))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("unique");
    }

    // 【補足】ローカル向けの設定（bound Session の workspace 分離、ローカル再起動復旧）が許されるのは
    // 「local-process が主方式で SSH ノードを併用する混在モード」のときだけであることを確認する。
    // 1. ssh-process 単独で bound Session 分離を "workspace" にすると拒否される。
    // 2. provisioner を local-process に変え、ローカル復旧を有効にすると通る（ローカル側が担当するため）。
    // 3. provisioner が static だと SSH ノード自体が使えないので "local-process or ssh-process" で拒否される。
    @Test
    void preservesLocalBoundSessionSettingsOnlyInTheAdmittedMixedMode() {
        var settings = settings();
        var broker = settings.getRuntimeBroker();
        var factory = new SshRuntimeProviderFactory();
        broker.setBoundSessionIsolationClass("workspace");
        assertThatThrownBy(() -> factory.validate(settings)).isInstanceOf(IllegalStateException.class);
        broker.setProvisioner("local-process");
        broker.setTrustedLocalRebootRecovery(true);
        factory.validate(settings);
        broker.setProvisioner("static");
        assertThatThrownBy(() -> factory.validate(settings))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("local-process or ssh-process");
    }

    // 【補足】ssh-process 単独モードで、SSH と両立しない機能を拒否することを確認する。
    // - trustedLocalRebootRecovery（ローカルホスト再起動後の復旧）: リモートのワーカーには適用できない。
    // - sessionCreateWarm（Session 作成時にランタイムを事前起動しておく機能）: SSH Runtime では未対応。
    @Test
    void rejectsSshOnlyLocalRecoveryAndSessionCreateWarm() {
        var settings = settings();
        var factory = new SshRuntimeProviderFactory();
        settings.getRuntimeBroker().setTrustedLocalRebootRecovery(true);
        assertThatThrownBy(() -> factory.validate(settings)).isInstanceOf(IllegalStateException.class);
        settings.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        settings.getRuntimeBroker().setSessionCreateWarm(true);
        assertThatThrownBy(() -> factory.validate(settings))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("Session-create warm");
    }

    // 【補足】テスト共通の「正しい」設定を作るヘルパー。ssh-process を主方式にし、SSH ノードを 1 台登録する。
    // Node（SshRuntimeSettings.Node record）の引数は順に nodeId・表示名・SSH ホスト・リモートの node パス・
    // cli.js パス・状態ディレクトリ・許可ルート（allowedRoots）・公開ポート 41270・固定する qwenVersion・
    // アクセス許可（tenantId と actorId の組）。
    // 各テストはこの設定の一部だけを変えて、どの項目で失敗/成功するかを確かめる。
    private static ManagedAgentProperties settings() {
        var settings = new ManagedAgentProperties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        var broker = settings.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setProvisioner("ssh-process");
        broker.setTrustedLocalRebootRecovery(false);
        broker.getSsh().setEnabled(true);
        broker.getSsh().setNodes(List.of(new SshRuntimeSettings.Node("worker", "Worker", "remote-host",
                "/remote/node", "/remote/cli.js", "/remote/state", List.of("/remote/workspace"),
                41270, "0.26.4", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        return settings;
    }
}
