package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.SshRuntimeSettings;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeBackendSelection;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: RuntimeBackendSelection.from(settings)（runtime-broker の SPI）が、設定から
// 「実際に有効にするランタイムバックエンド（種別）の集合」を正しく決めるかを検証するテスト。
// provisioner 設定は主バックエンド（primary）を 1 つ選ぶもので、例外として local-process と ssh-process
// だけは組み合わせ（ローカル + SSH ノード）が許される。SSH ノードの有無や broker 有効/無効との関係も確認する。
class RuntimeBackendSelectionTest {
    // 【補足】各主バックエンドを選ぶと、その 1 種別だけが選ばれ、他のバックエンドが勝手に追加されないことを検証する。
    @Test
    void selectsEachPrimaryWithoutAddingOtherBackends() {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setEnabled(true);
        for (String primary : List.of("local-process", "static", "external-scratch", "external-workspace")) {
            settings.getRuntimeBroker().setProvisioner(primary);
            assertThat(RuntimeBackendSelection.from(settings).kinds()).containsExactly(primary);
        }
    }

    // 【補足】SSH ノードが設定されているとき:
    //   - provisioner=ssh-process なら SSH のみ（local-process は含まない）
    //   - provisioner=local-process なら local-process + ssh-process の組み合わせ
    // になることを検証する。ssh.enabled（登録用フラグ）の true/false に関係なく同じ結果になることもループで確認する。
    @Test
    void selectsSshOnlyOrTheAdmittedLocalAndSshCombinationIndependentlyOfRegistration() {
        var settings = settingsWithNodes();
        for (boolean registration : List.of(true, false)) {
            settings.getRuntimeBroker().getSsh().setEnabled(registration);
            settings.getRuntimeBroker().setProvisioner("ssh-process");
            var ssh = RuntimeBackendSelection.from(settings);
            assertThat(ssh.kinds()).containsExactly("ssh-process");
            assertThat(ssh.includes("local-process")).isFalse();
            settings.getRuntimeBroker().setProvisioner("local-process");
            assertThat(RuntimeBackendSelection.from(settings).kinds()).containsExactlyInAnyOrder("local-process", "ssh-process");
        }
    }

    // 【補足】不正な組み合わせを例外で拒否することを検証する:
    //   1. SSH ノードがあるのに主バックエンドが static / external-* → SSH と組めるのは local-process か ssh-process だけ
    //   2. ssh-process なのにノードが 0 件 → 実行先が無いので "configured nodes" エラー
    @Test
    void rejectsSshWithoutNodesAndCombinationsWithOtherPrimaryBackends() {
        var settings = settingsWithNodes();
        for (String primary : List.of("static", "external-scratch", "external-workspace")) {
            settings.getRuntimeBroker().setProvisioner(primary);
            assertThatThrownBy(() -> RuntimeBackendSelection.from(settings))
                    .isInstanceOf(IllegalStateException.class).hasMessageContaining("local-process or ssh-process");
        }
        settings.getRuntimeBroker().setProvisioner("ssh-process");
        settings.getRuntimeBroker().getSsh().setNodes(List.of());
        assertThatThrownBy(() -> RuntimeBackendSelection.from(settings))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("configured nodes");
    }

    // 【補足】broker 自体が無効なら、バックエンド設定を解釈する前に「何も選ばない（空集合）」を返すことを検証する。
    // そのため本来ならエラーになる設定（ノード 0 件の ssh-process）でも例外にならない。
    // 使わない機能の設定ミスで起動できなくなるのを防ぐための順序。
    @Test
    void disablingTheBrokerSelectsNothingBeforeInterpretingInactiveBackendConfiguration() {
        var settings = settingsWithNodes();
        settings.getRuntimeBroker().setEnabled(false);
        settings.getRuntimeBroker().setProvisioner("external-workspace");
        assertThat(RuntimeBackendSelection.from(settings).kinds()).isEmpty();
        settings.getRuntimeBroker().setProvisioner("ssh-process");
        settings.getRuntimeBroker().getSsh().setNodes(List.of());
        assertThat(RuntimeBackendSelection.from(settings).kinds()).isEmpty();
    }

    // 【補足】broker 有効 + SSH ノードを 1 台（ID "worker"、リモートの node/cli.js/状態ディレクトリ/許可ワークスペース、
    // ポート、CLI バージョン、アクセス許可するテナント/アクター）設定した状態を作るヘルパー。
    private static ManagedAgentProperties settingsWithNodes() {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setEnabled(true);
        settings.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node("worker", "Worker", "remote-host",
                "/remote/node", "/remote/cli.js", "/remote/state", List.of("/remote/workspace"),
                41270, "0.26.4", List.of(new SshRuntimeSettings.Access("tenant", "actor")))));
        return settings;
    }
}
