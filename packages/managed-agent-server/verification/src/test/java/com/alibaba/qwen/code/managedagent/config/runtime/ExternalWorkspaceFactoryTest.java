package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The provisioner factory must select the new kind, fail closed without its
 * durable registry, and leave every other kind exactly as it was (#15512 step 3a).
 *
 * プロビジョナーのファクトリーが新しい種別を選び、必要な永続レジストリがなければ起動を拒否し、
 * ほかのすべての種別で従来の動作を保つことを確認する（#15512 の段階 3a）。
 *
 * 【補足】このファイルの役割: EmbeddedRuntimeBroker.provisioner()（設定の provisioner 種別から
 * RuntimeProvisioner を生成するファクトリー）のうち、外部ランタイム系 2 種別の振り分けを検証する。
 *   - external-scratch: 外部プロバイダーが使い捨ての作業領域でランタイムを起動する種別
 *   - external-workspace: 永続ワークスペース（外部ストレージ）に紐づけて起動する種別。
 *     ストレージ登録を引くため ExternalStorageRegistry（Managed Session Store 由来）が必須
 * RuntimeProvisioner は AutoCloseable なので try-with-resources で確実に close している。
 */
class ExternalWorkspaceFactoryTest {
    // 【補足】ExternalStorageRegistry を「常に未登録（Optional.empty）」で返す最小のダミー依存。
    // 「レジストリは存在する」状態を作るためのもので、中身の登録内容はこのテストでは使わない。
    // Java の匿名クラスで RuntimeProviderDependencies を実装している（externalStorage() 以外は既定実装）。
    private static final RuntimeProviderDependencies EMPTY = new RuntimeProviderDependencies() {
        @Override
        public ExternalStorageRegistry externalStorage() { return (tenant, alias) -> Optional.empty(); }
    };

    // 【補足】指定した provisioner 種別を持つ Runtime Broker 設定を作るヘルパー。外部プロバイダーの URL は
    // 到達不能な .invalid ドメインで、実際の通信は起きない（生成時の振り分けだけを検証するため）。
    private static ManagedAgentProperties broker(String kind) {
        var properties = new ManagedAgentProperties();
        var broker = properties.getRuntimeBroker();
        broker.setWorkspaceId("fixture-workspace");
        broker.setWorkspaceCwd("/workspace");
        broker.setProvisioner(kind);
        broker.setTrustedLocalRebootRecovery(false);
        broker.setExternalProviderUrl("http://provider.invalid/api");
        broker.setExternalProviderToken("provider-token-for-tests");
        broker.setExternalProviderId("placement-service");
        broker.setExternalRequestTimeout(Duration.ofSeconds(7));
        broker.setExternalStartupTimeout(Duration.ofSeconds(90));
        return properties;
    }

    // 【補足】external-workspace を指定すると、その種別専用のプロビジョナーが返ることを検証する。
    // external-scratch は扱わないこと、ドレイン停止（drained stop: 処理中の作業を捌き切ってから止める停止方式）の
    // 対応が種別単位では external-workspace のみ true、全体・binding 指定（null）では false であることも確認する。
    @Test
    void theWorkspaceKindGetsTheStorageBoundProvisioner() {
        try (RuntimeProvisioner provisioner = EmbeddedRuntimeBroker.provisioner(
                broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE), new HttpRuntimeTransport(), EMPTY)) {
            assertEquals(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE, provisioner.kind());
            assertTrue(provisioner.supportsKind(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
            assertFalse(provisioner.supportsKind(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH));
            assertFalse(provisioner.supportsDrainedStop());
            assertTrue(provisioner.supportsDrainedStopKind("external-workspace"));
            assertFalse(provisioner.supportsDrainedStopKind("external-scratch"));
            assertFalse(provisioner.supportsDrainedStop((com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord) null));
        }
    }

    // 【補足】依存に ExternalStorageRegistry が無い（RuntimeProviderDependencies.NONE）場合、
    // external-workspace は起動を拒否し、エラーメッセージで必要な "Managed Session Store" を案内することを検証する。
    // 黙って動かす（fail open）とワークスペースの永続化が効かないため、起動時に失敗させる（fail closed）。
    @Test
    void theWorkspaceKindRefusesToStartWithoutItsRegistry() {
        var error = assertThrows(IllegalStateException.class, () -> EmbeddedRuntimeBroker
                .provisioner(broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE), new HttpRuntimeTransport(), RuntimeProviderDependencies.NONE));
        assertTrue(error.getMessage().contains("Managed Session Store"), error.getMessage());
    }

    // 【補足】既存の external-scratch 種別は新種別追加の影響を受けず、従来どおり自分専用のプロビジョナーになることを検証する。
    @Test
    void theScratchKindKeepsItsOwnProvisioner() {
        try (RuntimeProvisioner provisioner = EmbeddedRuntimeBroker.provisioner(
                broker(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH), new HttpRuntimeTransport(), EMPTY)) {
            assertEquals(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH, provisioner.kind());
            assertFalse(provisioner.supportsKind(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
        }
    }

    // 【補足】綴り間違いなど未知の種別は起動失敗となり、エラーメッセージに正しい選択肢として
    // 両方の外部種別名が含まれること（利用者が修正しやすい）を検証する。
    @Test
    void anUnknownKindStillFailsClosedAndNamesBothKinds() {
        var error = assertThrows(IllegalStateException.class, () -> EmbeddedRuntimeBroker
                .provisioner(broker("external-workspace-typo"), new HttpRuntimeTransport(), EMPTY));
        assertTrue(error.getMessage().contains(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH), error.getMessage());
        assertTrue(error.getMessage().contains(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE), error.getMessage());
    }
}
