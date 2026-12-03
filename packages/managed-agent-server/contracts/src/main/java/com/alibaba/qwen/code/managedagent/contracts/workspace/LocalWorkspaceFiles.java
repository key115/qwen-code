package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.util.Map;
// 【補足】このファイルの役割: ローカル（コントロールプレーンと同じホスト）の Workspace に対する
// ファイルの読み取り・アップロードの契約。実装は runtime-host の WorkspaceFileProcess で、
// ローカルの Qwen Code CLI（`<node> <entry> managed-runtime-bootstrap`）を子プロセスとして起動し、
// 標準入出力で JSON をやり取りしてファイルを読み書きさせる。
// server の ManagedAgentConfiguration が Bean 化し、persistence の WorkspaceFileStore /
// WorkspaceFileUploadStore が使う（SSH 先の Workspace は SshWorkspaceFiles が担当）。
// - node: Node.js 実行ファイルのパス、entry: CLI のエントリスクリプト、request: CLI へ渡す要求 JSON
public interface LocalWorkspaceFiles {
    // 【補足】1 回のアップロードで受け付ける最大バイト数（8 MiB）。インターフェースのフィールドは暗黙に public static final。
    int MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
    Map<String, Object> readFiles(String node, String entry, Map<String, Object> request);
    Map<String, Object> uploadFiles(String node, String entry, Map<String, Object> request);
    // 【補足】CLI が古くてファイル操作に未対応な場合などに返す 409 エラー（再試行不可）。
    static RuntimeBrokerException unsupported() {
        return new RuntimeBrokerException(409, "workspace_files_unsupported", "Workspace file access requires an updated CLI.", false);
    }
}
