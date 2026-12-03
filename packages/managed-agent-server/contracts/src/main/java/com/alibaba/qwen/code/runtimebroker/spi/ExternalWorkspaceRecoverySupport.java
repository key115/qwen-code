package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import java.util.Map;

/**
 * Provider-side operations the trusted host needs for external-Workspace
 * retirement and recovery. Implemented only by the external Workspace
 * provisioner; the host discovers it by type, so the server never links a
 * provider class at compile time.
 *
 * 日本語
 * 外部 Workspace の廃止と復旧のために、信頼されたホストが必要とするプロバイダー側の操作。
 * 外部 Workspace プロビジョナーだけが実装する。ホストは型（instanceof）で見つけ出すので、
 * サーバーがコンパイル時にプロバイダーのクラスへリンクすることはない。
 *
 * 【補足】contracts モジュールにインターフェースだけを置き、実装は runtime-external モジュールに置くことで、
 * server モジュールが runtime-external に直接依存しない構成（プラグイン的な分離）にしている。
 */
public interface ExternalWorkspaceRecoverySupport {
    /** Validates an unleased first-start original without adopting a replacement endpoint. （リースされていない初回起動の元 Worker を、代替エンドポイントを採用せずに検証する。） */
    void validateTerminalOriginal(RuntimeBindingRecord binding);

    /** Exports the original boot only to the trusted local recovery host. （元の boot 情報を、信頼されたローカルの復旧ホストにだけ書き出す。） */
    Map<String, Object> recoveryProviderRequest(RuntimeBindingRecord binding);
}
