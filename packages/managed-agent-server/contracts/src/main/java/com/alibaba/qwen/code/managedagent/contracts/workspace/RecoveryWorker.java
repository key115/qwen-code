package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.fasterxml.jackson.databind.JsonNode;

import java.io.IOException;
import java.nio.file.Path;
import java.util.function.BiFunction;
// 【補足】このファイルの役割: Workspace 復旧（recovery）・移行（migration）の保守処理を実行する「ワーカー」の契約。
// 実装は adapters の LocalRecoveryWorker で、Qwen Code CLI を `--workspace-recovery-worker` 付きの子プロセスとして
// 起動し、JSON Lines の RPC で「子が手順を指示し、Java 側が DB・ストレージ操作を実行する」形で処理を進める。
// 呼び出し元は persistence の WorkspaceRecoveryStore / WorkspaceMigrationStore（保守コマンドから起動）。
public interface RecoveryWorker {
    // 【補足】ワーカー実行中の復旧処理の状態を持つ側（実装: WorkspaceRecoveryStore）。
    // workerFailed(): ワーカーが想定外の理由で失敗したことを記録する。
    // inspect(): 復旧レシート（進捗・完了状態）を返す。実行後に SEALED / VERIFIED になっているかの確認に使う。
    interface Session {
        void workerFailed();
        JsonNode inspect();
    }
    // 【補足】ワーカーを起動して最後まで実行する。request には nodeExecutable / cliEntry など起動情報が入る。
    // calls は「メソッド名と引数 JSON を受け取り、結果 JSON を返す」関数で、子プロセスからの要求を Java 側で処理する。
    void execute(JsonNode request, Session session, BiFunction<String, JsonNode, JsonNode> calls) throws Exception;
    // 【補足】ランタイムの状態ディレクトリが安全に使えるか（正規化済みの実パスで、プロセスの所有者だけが読み書きできる rwx------ のディレクトリであること）を検証する。
    void validateStateDirectory(Path directory) throws IOException;
}
