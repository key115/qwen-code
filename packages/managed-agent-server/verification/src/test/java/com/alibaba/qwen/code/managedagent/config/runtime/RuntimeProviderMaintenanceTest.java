package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.maintenance.WorkspaceMigrationMain;
import com.alibaba.qwen.code.managedagent.maintenance.WorkspaceRecoveryCommand;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.InvocationTargetException;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 保守用コマンド（WorkspaceRecoveryCommand / WorkspaceMigrationMain）と、
// 保守用に生成するランタイムプロバイダー（RuntimeProviderFactory.createForMaintenance()）の前提条件を検証するテスト。
// ランタイムプロバイダーは Java の ServiceLoader（META-INF/services による実装の発見）で読み込まれるプラグイン方式。
// Windows ではパス/権限の扱いが異なるため @DisabledOnOs で除外している。
@DisabledOnOs(OS.WINDOWS)
class RuntimeProviderMaintenanceTest {
    // 【補足】local-process プロバイダーがインストールされていない（ServiceLoader から見えない）環境では、
    // 保守コマンドが DB アクセスやファイル操作を始める前に "not installed: local-process" で失敗することを検証する。
    // 手順:
    //   1. RuntimeProviderLoaders.withoutFactoryServices() で、ファクトリーのサービス記述子だけを隠した ClassLoader を作る
    //   2. そのローダーでコマンドクラスを読み直し、リフレクションで main() を呼ぶ
    //      （例外は InvocationTargetException に包まれるので rootCause() で中身を確認）
    //   3. migration の retire は対象ファイル missing.json を作っていないこと（ファイル操作前に止まったこと）も確認する
    @Test
    void localMaintenanceRequiresItsFactoryBeforeSqlOrFilesystemAccess(@TempDir Path directory) throws Exception {
        try (var loader = RuntimeProviderLoaders.withoutFactoryServices()) {
            RuntimeProviderLoaders.withContextLoader(loader, () -> {
                var recovery = loader.loadClass(WorkspaceRecoveryCommand.class.getName());
                assertThatThrownBy(() -> recovery.getMethod("main", String[].class)
                        .invoke(null, (Object) new String[]{"inspect", "unused", "1"}))
                        .isInstanceOf(InvocationTargetException.class)
                        .rootCause().hasMessageContaining("not installed: local-process");
                Path absent = directory.resolve("missing.json");
                var migration = loader.loadClass(WorkspaceMigrationMain.class.getName());
                assertThatThrownBy(() -> migration.getMethod("main", String[].class)
                        .invoke(null, (Object) new String[]{"retire", absent.toString(), "--offline-confirmed"}))
                        .isInstanceOf(InvocationTargetException.class)
                        .rootCause().hasMessageContaining("not installed: local-process");
                assertThat(absent).doesNotExist();
            });
        }
    }

    // 【補足】保守用（オフライン）のプロバイダー生成は、ワーカー起動用の設定は不要だが、
    // 元のランタイム状態ディレクトリが存在することは必須であることを検証する。
    //   - 既存ディレクトリ指定: 生成でき（種別は既定の local-process）、ディレクトリに何も書き込まない
    //   - 存在しないディレクトリ指定: "Original Runtime state directory is unavailable" で失敗し、勝手に作成もしない
    // 保守作業で誤って新しい空の状態を作ると、元の状態を見失う危険があるため。
    @Test
    void offlineFactoryNeedsOriginalStateButNoWorkerConfiguration(@TempDir Path directory) throws Exception {
        var options = new ManagedAgentProperties.RuntimeBroker();
        options.setTrustedLocalRebootRecovery(false);
        options.setStateDirectory(directory.toRealPath().toString());
        var factory = new RuntimeProviderRegistry().require(options.getProvisioner());
        try (var recovery = factory.createForMaintenance(options, new HttpRuntimeTransport())) {
            assertThat(recovery.kind()).isEqualTo("local-process");
            try (var entries = Files.list(directory)) {
                assertThat(entries).isEmpty();
            }
        }
        options.setStateDirectory(directory.resolve("missing").toString());
        assertThatThrownBy(() -> factory.createForMaintenance(options, new HttpRuntimeTransport()))
                .hasMessageContaining("Original Runtime state directory is unavailable");
        assertThat(directory.resolve("missing")).doesNotExist();
    }
}
