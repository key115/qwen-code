package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;

/** Explicit operator evidence operations, unavailable on ordinary provider implementations. （運用者が明示的に行う証拠（evidence）系操作。通常のプロバイダー実装では使えない。） */
// 【補足】このファイルの役割: オフライン保守（RuntimeProviderFactory.createForMaintenance()）でのみ作られる
// 特別なプロビジョナー。verifyOperatorRegistration は運用者登録の正当性確認、attestOperatorStop は
// Runtime が確かに停止したことを運用者の証拠として記録する（recoveryId で復旧作業を識別）。
// 通常運転の経路から呼べないよう、別インターフェースに分けている。
public interface OperatorRuntimeRecovery extends RuntimeProvisioner {
    public void verifyOperatorRegistration(RuntimeBindingRecord binding);

    public RuntimeObservation attestOperatorStop(RuntimeBindingRecord binding, String recoveryId);
}
