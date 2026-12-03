package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.ssh.SshConnectionManager;
import com.alibaba.qwen.code.runtimebroker.provisioning.ssh.SshRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.support.AbstractBeanDefinition;
import org.springframework.beans.factory.support.RootBeanDefinition;
import org.springframework.context.annotation.Bean;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.test.util.ReflectionTestUtils;

import java.lang.reflect.InvocationTargetException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SSH ランタイム（ssh-process: リモートホスト上で SSH 経由でエージェントを動かす方式）の
// 配線を検証するテスト。主な対象は
//   - ManagedAgentConfiguration.managedSshConnections(): SSH 接続管理（SshConnections）Bean を作るファクトリーメソッド
//   - EmbeddedRuntimeBroker: SSH のみ構成のとき、ローカルプロバイダーやローカルファイルを一切使わないこと
// SSH を選んでいない構成に影響しないこと、起動失敗時に接続のロックを解放すること、
// 権限（Workspace execution authority）の無いスコープを拒否することを確認する。
class SshRuntimeWiringTest {
    @TempDir
    Path temporary;

    // 【補足】SSH プロバイダーのファクトリーが未インストール（ServiceLoader から隠したローダー）の場合:
    //   1. broker 無効なら構成クラスは生成でき、managedSshConnections() は null（SSH 不要）
    //   2. ssh-process を選んで broker 有効にすると、構成の生成も接続 Bean の生成も "not installed: ssh-process" で失敗
    //   3. local-process に戻しノードも空にすれば、再び null（SSH 不要）
    // を検証する。ServiceBaseUrl に "not a URI" を入れているのは、【推測】ツール公開の設定が不正でも
    // この経路では評価されない（無関係な設定に引きずられない）ことを示すため。
    // 隔離ローダーのクラスを扱うため、setter 等はすべてリフレクションで呼んでいる。
    @Test
    void missingFactoriesAreRequiredOnlyWhenSshIsSelected() throws Exception {
        try (var loader = RuntimeProviderLoaders.withoutFactoryServices()) {
            RuntimeProviderLoaders.withContextLoader(loader, () -> {
                var settings = loader.loadClass(ManagedAgentProperties.class.getName()).getConstructor().newInstance();
                var publication = settings.getClass().getMethod("getToolPublication").invoke(settings);
                publication.getClass().getMethod("setServiceBaseUrl", String.class).invoke(publication, "not a URI");
                var broker = settings.getClass().getMethod("getRuntimeBroker").invoke(settings);
                var setEnabled = broker.getClass().getMethod("setEnabled", boolean.class);
                var setProvisioner = broker.getClass().getMethod("setProvisioner", String.class);
                var configurationClass = loader.loadClass(ManagedAgentConfiguration.class.getName());
                var constructor = configurationClass.getConstructor(settings.getClass());
                var sshConnections = configurationClass.getMethod("managedSshConnections", settings.getClass());
                setEnabled.invoke(broker, false);
                var configuration = constructor.newInstance(settings);
                assertThat(sshConnections.invoke(configuration, settings)).isNull();
                var ssh = broker.getClass().getMethod("getSsh").invoke(broker);
                var accessClass = loader.loadClass(SshRuntimeSettings.Access.class.getName());
                var node = loader.loadClass(SshRuntimeSettings.Node.class.getName())
                        .getConstructor(String.class, String.class, String.class, String.class, String.class,
                                String.class, List.class, int.class, String.class, List.class)
                        .newInstance("worker", "Worker", "remote-host", "/remote/node", "/remote/cli.js",
                                "/remote/state", List.of("/remote/workspace"), 41270, "0.26.4",
                                List.of(accessClass.getConstructor(String.class, String.class)
                                        .newInstance("tenant", "actor")));
                var setNodes = ssh.getClass().getMethod("setNodes", List.class);
                setNodes.invoke(ssh, List.of(node));
                setProvisioner.invoke(broker, "ssh-process");
                setEnabled.invoke(broker, true);
                assertThatThrownBy(() -> constructor.newInstance(settings))
                        .isInstanceOf(InvocationTargetException.class)
                        .rootCause().hasMessageContaining("not installed: ssh-process");
                assertThatThrownBy(() -> sshConnections.invoke(configuration, settings))
                        .isInstanceOf(InvocationTargetException.class)
                        .rootCause().hasMessageContaining("not installed: ssh-process");
                setProvisioner.invoke(broker, "local-process");
                setNodes.invoke(ssh, List.of());
                assertThat(sshConnections.invoke(configuration, settings)).isNull();
            });
        }
    }

    // 【補足】local-process + SSH ノードの混在構成では、SSH 接続を作る前にローカル側の必須設定
    // （状態ディレクトリ、Node.js 実行ファイル、ワーカーのエントリ、余計な環境変数の禁止）を検証することを確認する。
    // Map の各エントリは「期待するエラーメッセージ → 設定を壊す操作（Consumer）」。
    // どのケースでも構成クラスの生成と接続 Bean の生成が同じメッセージで失敗し、ローカルのディレクトリ（absent）が作られないこと。
    @Test
    void mixedBrokerValidatesLocalSettingsBeforeCreatingSshConnections() {
        Map<String, Consumer<ManagedAgentProperties.RuntimeBroker>> invalid = Map.of(
                "Runtime Broker state directory is required", broker -> broker.setStateDirectory(""),
                "Node.js executable is required", broker -> broker.setNodeExecutable(""),
                "Runtime worker entry is required", broker -> broker.setWorkerEntry(""),
                "Merged local Runtime provisioner does not accept extra environment",
                broker -> broker.setEnvironment(Map.of("EXTRA", "value")));
        for (var entry : invalid.entrySet()) {
            var settings = settings();
            var broker = settings.getRuntimeBroker();
            broker.setEnabled(false);
            broker.setProvisioner("local-process");
            Path absent = temporary.resolve("unused-local");
            broker.setStateDirectory(absent.resolve("state").toString());
            broker.setNodeExecutable(absent.resolve("node").toString());
            broker.setWorkerEntry(absent.resolve("cli.js").toString());
            settings.getToolPublication().setServiceBaseUrl("not a URI");
            var configuration = new ManagedAgentConfiguration(settings);
            broker.setEnabled(true);
            entry.getValue().accept(broker);
            assertThatThrownBy(() -> new ManagedAgentConfiguration(settings))
                    .isInstanceOf(IllegalStateException.class).hasMessage(entry.getKey());
            assertThatThrownBy(() -> configuration.managedSshConnections(settings))
                    .isInstanceOf(IllegalStateException.class).hasMessage(entry.getKey());
            assertThat(absent).doesNotExist();
        }
    }

    // 【補足】SshConnectionManager はエンドポイントごとにソケット用ディレクトリと controller.lock（排他ロック）を持ち、
    // 同じエンドポイントで 2 つ目を作ろうとすると "owned by another Broker" で失敗する。
    // このテストは、Spring 起動が後続 Bean の失敗で中断したとき、生成済みの接続 Bean の destroyMethod（close）が
    // 呼ばれてロックが解放されることを検証する。手順:
    //   1. 接続 Bean を使う "failingConsumer" Bean を登録。その中で接続 Bean を取得・記録し、
    //      ロック中は別インスタンスを作れないことを確認してから例外を投げる
    //   2. context.refresh() が "downstream fixture failed" で失敗する
    //   3. その後は同じエンドポイントで新しい SshConnectionManager を作れる（＝ロックが解放済み）
    // finally ではテスト失敗時でもロックファイルとディレクトリが残らないよう後片付けする。
    @Test
    @DisabledOnOs(OS.WINDOWS)
    void failedSpringStartupReleasesTheActualConnectionsBeanControllerLock() throws Exception {
        var settings = settings();
        URI endpoint = URI.create("http://127.0.0.1:41270/" + UUID.randomUUID());
        settings.getToolPublication().setServiceBaseUrl(endpoint.toString());
        var created = new AtomicReference<SshConnections>();
        var directory = new AtomicReference<Path>();
        try (var context = connectionsContext(settings)) {
            context.registerBean("failingConsumer", Object.class, () -> {
                var connections = context.getBean("managedSshConnections", SshConnections.class);
                created.set(connections);
                assertThat(connections).isInstanceOf(SshConnectionManager.class);
                directory.set((Path) ReflectionTestUtils.getField(connections, "socketDirectory"));
                assertThatThrownBy(() -> new SshConnectionManager(endpoint))
                        .isInstanceOf(RuntimeBrokerException.class).hasMessageContaining("owned by another Broker");
                throw new IllegalStateException("downstream fixture failed");
            });
            assertThatThrownBy(context::refresh).rootCause().hasMessage("downstream fixture failed");
            assertThat(created.get()).isNotNull();
            try (var replacement = new SshConnectionManager(endpoint)) {
                assertThat(replacement).isNotSameAs(created.get());
            }
        } finally {
            if (created.get() != null) {
                created.get().close();
            }
            if (directory.get() != null) {
                Files.deleteIfExists(directory.get().resolve("controller.lock"));
                Files.deleteIfExists(directory.get());
            }
        }
    }

    // 【補足】SSH のみ構成の EmbeddedRuntimeBroker を組み立て、次を検証する:
    //   1. 主プロビジョナーは SshRuntimeProvisioner で、それを包む WorkspaceRuntimeProvisioner は ssh-process のみ対応
    //   2. ワークスペースの close / コンテキスト変更は SSH ストレージに紐づく binding（remote）だけ対応し、
    //      ローカルストレージの binding（local）や null は非対応
    //   3. SSH セッションの capabilities はリモートの作業ディレクトリ・ワークスペース ID・session 分離クラスを返す
    //   4. ワークスペース未割り当て（unbound）や旧ローカルセッション（old-local）の操作は
    //      "Workspace execution authority" で拒否され、ローカルのストレージルートを問い合わせもしない
    //   5. 保存済みランタイムの復旧（recoverSavedRuntimes）でもローカルディレクトリを作らず、SSH 接続にも触れない
    // モック: セッションストア（3 種のセッション）、SSH ワークスペースストア（remote の検証 OK とストレージ情報）、
    // 実行権限ストア（authority）、SSH 接続（verifyNoInteractions で未使用を確認）。DB は H2 インメモリ。
    @Test
    void sshOnlyBrokerUsesNoLocalProviderOrFilesAndRejectsUnboundAndLocalScopes() {
        var settings = settings();
        Path unusedLocal = temporary.resolve("unused-local");
        var options = settings.getRuntimeBroker();
        options.setStateDirectory(unusedLocal.resolve("state").toString());
        options.setNodeExecutable(unusedLocal.resolve("node").toString());
        options.setWorkerEntry(unusedLocal.resolve("cli.js").toString());
        var connections = mock(SshConnections.class);
        var storage = mock(SshWorkspaceStore.class);
        var sessions = mock(AgentStateStore.class);
        var unbound = mock(SessionRecord.class);
        when(unbound.tenantId()).thenReturn("tenant");
        when(sessions.findSessionById("unbound")).thenReturn(Optional.of(unbound));
        var local = new ContextBinding("tenant", "local-workspace", 1, "local-storage", ".", "context", 1);
        var remote = new ContextBinding("tenant", "remote-workspace", 1, "ssh-storage", ".", "context", 1);
        var localSession = mock(SessionRecord.class);
        when(localSession.tenantId()).thenReturn("tenant");
        when(localSession.workspace()).thenReturn(local);
        when(sessions.findSessionById("old-local")).thenReturn(Optional.of(localSession));
        var remoteSession = mock(SessionRecord.class);
        when(remoteSession.tenantId()).thenReturn("tenant");
        when(remoteSession.workspace()).thenReturn(remote);
        when(sessions.findSessionById("ssh-session")).thenReturn(Optional.of(remoteSession));
        var authority = mock(JdbcWorkspaceExecutionStore.class);
        when(authority.createdStorageRoot("tenant", "local-storage")).thenReturn(temporary);
        when(storage.verify(remote)).thenReturn(true);
        when(storage.runtimeStorage("tenant", "ssh-storage")).thenReturn(new SshRuntimeStorage("worker", "ssh-storage",
                "/remote/workspace", Map.of("identity", Map.of("root", "/remote/workspace"),
                        "marker", Map.of("root", "/remote/workspace", "storageId", "ssh-storage"), "qwenVersion", "0.26.4")));
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:ssh-wiring-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        try (var ssh = new SshWorkspaceService(settings, storage, connections, Clock.systemUTC());
                var broker = new EmbeddedRuntimeBroker(sessions, settings,
                        new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                        new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source),
                        authority, null, null, ssh)) {
            var primary = (RuntimeProvisioner) ReflectionTestUtils.getField(broker, "primaryProvisioner");
            assertThat(primary).isInstanceOf(SshRuntimeProvisioner.class);
            var assembled = (RuntimeProvisioner) ReflectionTestUtils.getField(broker.service(), "provisioner");
            assertThat(assembled).isInstanceOf(WorkspaceRuntimeProvisioner.class);
            assertThat(ReflectionTestUtils.getField(assembled, "delegate")).isSameAs(primary);
            assertThat(assembled.supportsKind("ssh-process")).isTrue();
            assertThat(assembled.supportsKind("local-process")).isFalse();
            assertThat(broker.supportsWorkspaceClose((ContextBinding) null)).isFalse();
            assertThat(broker.supportsWorkspaceClose(local)).isFalse();
            assertThat(broker.supportsWorkspaceClose(remote)).isTrue();
            assertThat(broker.supportsWorkspaceContextChange(local)).isFalse();
            assertThat(broker.supportsWorkspaceContextChange(remote)).isTrue();
            var scope = broker.service().capabilities("ssh-session", null).toCompletableFuture().join();
            assertThat(scope.getCanonicalCwd()).isEqualTo("/remote/workspace");
            assertThat(scope.getWorkspaceId()).isEqualTo("remote-workspace");
            assertThat(scope.getIsolationClass()).isEqualTo("session");
            assertThatThrownBy(() -> broker.warm("unbound").toCompletableFuture().join())
                    .hasRootCauseInstanceOf(RuntimeBrokerException.class).hasMessageContaining("Workspace execution authority");
            assertThatThrownBy(() -> broker.service().capabilities("old-local", null).toCompletableFuture().join())
                    .hasRootCauseInstanceOf(RuntimeBrokerException.class).hasMessageContaining("Workspace execution authority");
            assertThatThrownBy(() -> broker.verifyWorkspaceCwdTarget(local, "."))
                    .isInstanceOf(RuntimeBrokerException.class).hasMessageContaining("Workspace execution authority");
            verify(authority, never()).createdStorageRoot("tenant", "local-storage");
            broker.recoverSavedRuntimes();
            assertThat(unusedLocal).doesNotExist();
        }
        assertThat(unusedLocal).doesNotExist();
        verifyNoInteractions(connections);
    }

    // 【補足】managedSshConnections Bean だけを本番と同じ定義で登録した最小の Spring コンテキストを作るヘルパー。
    // 本番の @Bean アノテーションから destroyMethod（"close"）を読み取り、同じ値を BeanDefinition に設定することで、
    // 「コンテキスト破棄時に close される」という本番の挙動をそのまま再現している。
    private static GenericApplicationContext connectionsContext(ManagedAgentProperties settings) throws Exception {
        var context = new GenericApplicationContext();
        context.registerBean("settings", ManagedAgentProperties.class, () -> settings);
        context.registerBean("configuration", ManagedAgentConfiguration.class, () -> new ManagedAgentConfiguration(settings));
        var method = ManagedAgentConfiguration.class.getMethod("managedSshConnections", ManagedAgentProperties.class);
        var bean = method.getAnnotation(Bean.class);
        assertThat(bean).isNotNull();
        assertThat(bean.destroyMethod()).isEqualTo("close");
        var definition = new RootBeanDefinition();
        definition.setFactoryBeanName("configuration");
        definition.setFactoryMethodName(method.getName());
        definition.setAutowireMode(AbstractBeanDefinition.AUTOWIRE_CONSTRUCTOR);
        definition.setDestroyMethodName(bean.destroyMethod());
        context.registerBeanDefinition("managedSshConnections", definition);
        return context;
    }

    // 【補足】SSH のみ（ssh-process）で broker を有効にした基本設定。ワークスペースファイル機能を有効にし、
    // ハーネスの能力ダイジェスト（capability digest）とリモートノード 1 台（tenant/actor にアクセス許可）を設定する。
    private static ManagedAgentProperties settings() {
        var settings = new ManagedAgentProperties();
        settings.getHarness().setWorkspaceFilesEnabled(true);
        settings.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        var broker = settings.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setProvisioner("ssh-process");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setToken("fixture-broker-token");
        broker.setWorkspaceId("fixture-workspace");
        broker.setWorkspaceCwd("/remote/workspace");
        broker.getSsh().setEnabled(true);
        broker.getSsh().setNodes(List.of(new SshRuntimeSettings.Node("worker", "Worker", "remote-host",
                "/remote/node", "/remote/cli.js", "/remote/state", List.of("/remote/workspace"),
                41270, "0.26.4", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        return settings;
    }
}
