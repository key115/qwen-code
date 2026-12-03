package com.alibaba.qwen.code.runtimebroker;

import java.util.Map;

// 【補足】このファイルの役割: CSI ワークスペース上でネイティブに実行するツール（ファイル操作など）の
// 実行記録を準備・読み出すためのリポジトリインターフェース。
// - prepareCsiExecution: 候補となるツール実行記録を、入力とツール定義とともに保存可能な形に準備する
// - readCsiBatch: プロンプト ID・バッチ ID 単位でまとめて実行記録を読む（recoveryOwner 付きは障害復旧時用【推測】）
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public interface NativeCsiExecutionRepository {
    public ToolExecutionRecord prepareCsiExecution(
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions,
            RuntimeBindingRecord hint,
            ToolExecutionRecord candidate,
            byte[] input,
            byte[] definition);

    public Map<String, Object> readCsiBatch(
            RuntimeSessionRepository sessions, ToolExecutionRepository executions,
            RuntimeBindingRecord hint, String promptId, String batchId);

    public Map<String, Object> readCsiBatch(
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions,
            RuntimeBindingRecord hint,
            String promptId,
            String batchId, Map<String, Object> recoveryOwner);
}
