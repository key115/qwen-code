package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import java.util.Map;
import java.util.concurrent.CompletionStage;

/**
 * Trusted host operations needed by native external-Workspace recovery and
 * retirement. Implementations hold the original provider credentials inside
 * the process boundary; callers only receive a redacted snapshot or a
 * recovered durable binding.
 *
 * 日本語
 * ネイティブな外部 Workspace の復旧（recovery）と廃止（retirement）に必要な、信頼されたホスト側の操作群。
 * 実装は元のプロバイダー認証情報をプロセス境界の内側に保持し、呼び出し元には秘密情報を伏せた（redacted）スナップショットか、
 * 復旧済みの永続バインディングだけを返す。
 *
 * 【補足】このファイルの役割: 復旧処理（server モジュールの WorkspaceMaintenanceRecoveryMain など）が
 * 認証情報に直接触れずに済むよう間に立つゲートウェイ。プロバイダー側の対になる操作は ExternalWorkspaceRecoverySupport。
 * recoverExternalWorkspaceBinding の expectedGeneration / expectedVersion は楽観的ロック
 * （更新前の値が想定どおりか確認し、並行更新を検出する）のための期待値。
 */
public interface ExternalWorkspaceRecoveryGateway {
    Map<String, Object> externalRecoveryProviderRequest(
            RuntimeBindingRecord binding);

    CompletionStage<RuntimeBindingRecord> recoverExternalWorkspaceBinding(
            String bindingId, long expectedGeneration, long expectedVersion);

    void validateExternalTerminalOriginal(RuntimeBindingRecord binding);
}
