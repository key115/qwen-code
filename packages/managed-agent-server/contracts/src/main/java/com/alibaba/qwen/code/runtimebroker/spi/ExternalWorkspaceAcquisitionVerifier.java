package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;

import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: 保存済みの外部 Workspace の「元の（original）Worker」を、実行用に確保（claim）する前に
// まだ正当か検証するための拡張点。検証に失敗すると CompletionStage が例外完了し、確保を中止する想定。

/** Verifies a saved external Workspace original before it is claimed for execution. （保存済みの外部 Workspace の元の Worker を、実行用に確保する前に検証する。） */
public interface ExternalWorkspaceAcquisitionVerifier {
    CompletionStage<Void> verifyAcquisition(RuntimeBindingRecord binding);
}
