package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.ResidentWorkspace;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
// 【補足】このファイルの役割: Workspace CSI のボリューム登録に対する「予約（reservation）」を管理するインターフェース。
// あるボリュームを、どのランタイムバインディングが使っているか（排他的な所有）を記録する。
// 実装は persistence の WorkspaceCsiReservationStore、利用側は runtime-kubernetes の WorkspaceCsiRuntimeProvisioner など。
// - inspect: 登録の現在の予約状態を返す
// - reserve: 元のバインディングに対して予約を取る
// - usesSameDataSource: バインディング用リポジトリと同じ DB を使っているか（同一トランザクションで扱えるかの確認）【推測】
// - requireRegistration: 選択されたワークスペースの登録が有効か確認する
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public interface WorkspaceCsiReservations {
    String PROVISIONER_KIND = "kubernetes-workspace";
    public record Reservation(String phase, long revision, String reservationId,
            String registrationKey, Long registrationRevision, String bindingId,
            Long runtimeGeneration, String provisionRequestId) {
    }

    Reservation inspect(WorkspaceCsiRegistration registration);
    Reservation reserve(WorkspaceCsiRegistration registration, RuntimeBindingRepository bindings,
            RuntimeBindingRecord original, String reservationId);
    boolean usesSameDataSource(RuntimeBindingRepository bindings);
    void requireRegistration(ResidentWorkspace selected);
}
