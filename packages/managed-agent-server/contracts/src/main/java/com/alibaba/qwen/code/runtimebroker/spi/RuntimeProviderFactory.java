package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;

import java.util.List;
import java.util.Set;

/** Classpath plugin. Construction and kind discovery must not allocate Runtime resources. （クラスパスプラグイン。インスタンス生成と種別の列挙で Runtime 資源を確保してはならない。） */
// 【補足】このファイルの役割: Runtime プロバイダーのプラグイン入口（SPI: Service Provider Interface）。
// 各 runtime-* モジュール（runtime-local / runtime-ssh / runtime-external / runtime-static）が
// META-INF/services に実装クラスを登録し、server モジュールの RuntimeProviderRegistry が
// java.util.ServiceLoader で読み込む。選ばれていない種別のファクトリも生成されるため、生成時に重い処理をしてはいけない。
// ライフサイクル: kinds()（対応種別）→ validate()（設定検証）→ preflight()（事前チェック）→ create()（本生成）。
public interface RuntimeProviderFactory {
    public Set<String> kinds();

    /** Configuration-only validation; no clients, workers or host probes. （設定値だけの検証。クライアント生成・Worker 起動・ホストへの疎通確認はしない。） */
    public default void validate(ManagedAgentSettings settings) {
    }

    /** The caller owns and closes the returned provider. Clean up partial creation on failure. （返したプロバイダーは呼び出し元が所有し close する。失敗時は途中まで作ったものを片付けること。） */
    public RuntimeProvisioner create(ManagedAgentSettings settings, RuntimeTransport transport,
            RuntimeProviderDependencies dependencies);

    // 【補足】起動前の診断チェック結果を返す（各 Check は名前・状態・詳細・対処方法を持つ）。既定では何もしない。
    public default List<Check> preflight(ManagedAgentSettings settings) {
        return List.of();
    }

    // 【補足】このプロバイダーが管理サーバーと同じホスト上のローカル Workspace を使うかどうか。
    public default boolean usesLocalWorkspace() {
        return false;
    }

    /** Offline recovery only: this path must never acquire or launch a worker. （オフライン復旧専用。この経路で Worker を確保・起動してはならない。） */
    public default OperatorRuntimeRecovery createForMaintenance(ManagedAgentSettings.RuntimeBroker settings,
            RuntimeTransport transport) {
        throw new IllegalStateException("Runtime provider does not support offline operator recovery");
    }

    public record Check(String name, Status status, String detail, String remediation) {
    }

    public enum Status { PASS, WARN, FAIL, SKIP }
}
