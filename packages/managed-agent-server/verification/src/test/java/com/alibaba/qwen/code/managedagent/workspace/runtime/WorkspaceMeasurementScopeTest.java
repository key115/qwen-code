package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: WorkspaceRuntimeResolver.matchesRecordedScope(next, recorded) の単体テスト。
// RuntimeScope は (tenant, workspace, generation, cwd, capabilityDigest=実行プロファイルのダイジェスト, isolationClass)
// の組で、保存済みランタイム束縛を再利用してよいかの判定に使う。
// 機能フラグ（計測 measurement や Web ターミナルの opt-in）の切り替えで「通常プロファイル」のダイジェストが
// 変わっても既存セッションを使い続けられるよう、通常プロファイル同士の差だけは許容し、それ以外の項目の違いや
// 別種のプロファイル（managed extension の Linux プロファイル等）への変化は拒否する、という仕様を確認する。
class WorkspaceMeasurementScopeTest {
    private static RuntimeScope scope(String tenant, String workspace, String generation,
            String cwd, String profile, String isolation) {
        return new RuntimeScope(tenant, workspace, generation, cwd, profile, isolation);
    }

    // 【補足】旧ダイジェスト ⇔ 計測済みダイジェストの切り替えは両方向で一致扱い。一方でテナント・ワークスペース・
    // 世代・cwd・隔離クラスのどれか 1 つでも違えば不一致、別種プロファイルとの比較も不一致になることを確認する。
    @Test
    void recordedOrdinaryProfileSurvivesEnableAndDisableButOtherScopeChangesStayClosed() {
        String old = WorkspaceExecutionProfile.CAPABILITY_DIGEST;
        String measured = WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST;
        for (String isolation : List.of("session", "workspace")) {
            var original = scope("tenant", "workspace", "1", "/workspace", old, isolation);
            var next = scope("tenant", "workspace", "1", "/workspace", measured, isolation);
            assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(next, original)).isTrue();
            assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(original, next)).isTrue();
            for (var changed : List.of(
                    scope("other", "workspace", "1", "/workspace", measured, isolation),
                    scope("tenant", "other", "1", "/workspace", measured, isolation),
                    scope("tenant", "workspace", "2", "/workspace", measured, isolation),
                    scope("tenant", "workspace", "1", "/other", measured, isolation),
                    scope("tenant", "workspace", "1", "/workspace", measured, isolation.equals("session") ? "workspace" : "session"))) {
                assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(changed, original)).isFalse();
            }
            var foreign = scope("tenant", "workspace", "1", "/workspace",
                    ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST, isolation);
            assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(next, foreign)).isFalse();
            assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(foreign, original)).isFalse();
        }
    }

    // 【補足】Web ターミナル opt-in を有効化するとダイジェストが TERMINAL_CAPABILITY_DIGEST に替わる。
    // 記録が旧/計測済みどちらでも、ターミナル版との比較は両方向で一致扱いになることを確認する。
    @Test
    void recordedOrdinaryProfileSurvivesTheWebTerminalOptInToggle() {
        String old = WorkspaceExecutionProfile.CAPABILITY_DIGEST;
        String measured = WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST;
        String terminal = WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST;
        for (String isolation : List.of("session", "workspace")) {
            // Enabling the opt-in substitutes the terminal digest on a Session whose
            // binding was recorded at the measured (or pre-measurement) digest; the
            // scope match must tolerate both directions, and disabling it again.
            // 明示的な有効化により、計測済みまたは計測導入前のダイジェストでバインディングを記録した
            // セッションでも、端末用ダイジェストへの切り替えが起きる。スコープの照合は両方向と、再び無効に
            // した場合を許容する必要がある。
            for (String recorded : List.of(old, measured)) {
                var original = scope("tenant", "workspace", "1", "/workspace", recorded, isolation);
                var next = scope("tenant", "workspace", "1", "/workspace", terminal, isolation);
                assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(next, original)).isTrue();
                assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(original, next)).isTrue();
            }
            // The tolerance stays closed against non-ordinary profiles in both directions.
            // 通常のプロファイル以外については、どちら向きの変更も引き続き許容しない。
            var terminalScope = scope("tenant", "workspace", "1", "/workspace", terminal, isolation);
            for (String unrelated : List.of(ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST)) {
                var foreign = scope("tenant", "workspace", "1", "/workspace", unrelated, isolation);
                assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(terminalScope, foreign)).isFalse();
                assertThat(WorkspaceRuntimeResolver.matchesRecordedScope(foreign, terminalScope)).isFalse();
            }
        }
    }
}
