package com.alibaba.qwen.code.managedagent.adapters.workspace;

import com.alibaba.qwen.code.managedagent.contracts.workspace.RecoveryWorker;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol;
import com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.BufferedInputStream;
import java.io.BufferedWriter;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.function.BiFunction;

import static com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.check;
import static com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol.text;
// 【補足】このファイルの役割: ワークスペース復旧（workspace recovery）処理を、Node.js 製 CLI の
// 子プロセス（`<node> <cliEntry> --workspace-recovery-worker`）として起動し、標準入出力上の
// 1 行 1 JSON の RPC（JSON Lines）で対話しながら実行させる RecoveryWorker 実装。
// - 呼び出し元: server/.../maintenance/WorkspaceRecoveryMain、WorkspaceMigrationMain（保守用コマンド）
// - 子プロセス側: packages/cli/src/serve/workspace-recovery-worker.ts の runRecoveryWorker()
// 子プロセスが「この操作をして」と要求（call）を送り、Java 側が calls 関数で実行して応答を返す、
// という逆向きの RPC になっている（Java 側が DB やストレージへのアクセスを握り、子は手順だけを担う）。
public final class LocalRecoveryWorker implements RecoveryWorker {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】処理の流れ:
    //   1. 子プロセスを起動。環境変数から W1_* / OSS_*（ストレージの認証情報など）を取り除き、子に渡さない
    //   2. 子の stdout から 1 行ずつ要求を読み、id が 1, 2, 3… と連番であることを確認
    //      （欠番・重複はプロトコル違反として中断）
    //   3. calls.apply(method, params) で処理し、{"id":..,"result":..} または {"id":..,"error":..} を
    //      子の stdin へ 1 行で返す。RecoveryFailure 以外の想定外の例外なら store.workerFailed() を記録する
    //   4. 子が EOF に達したら、30 秒以内に終了コード 0 で終わること、および復旧レシートの状態が
    //      SEALED / VERIFIED（完了）であることを確認
    //   5. 失敗時は workerFailed() を記録して例外を再送出し、finally で子プロセスが残っていれば強制終了する
    public void execute(JsonNode request, Session store,
            BiFunction<String, JsonNode, JsonNode> calls) throws Exception {
        var command = new ProcessBuilder(text(request, "nodeExecutable"), text(request, "cliEntry"),
                "--workspace-recovery-worker").redirectError(ProcessBuilder.Redirect.INHERIT);
        command.environment().keySet().removeIf(key -> key.startsWith("W1_") || key.startsWith("OSS_"));
        Process worker;
        try {
            worker = command.start();
        } catch (IOException error) {
            store.workerFailed();
            throw error;
        }
        try (var output = new BufferedInputStream(worker.getInputStream());
                var replies = new BufferedWriter(new OutputStreamWriter(worker.getOutputStream(), StandardCharsets.UTF_8))) {
            long lastId = 0;
            byte[] line;
            while ((line = message(output)) != null) {
                JsonNode call = WorkspaceRecoveryProtocol.parse(line);
                long callId = WorkspaceRecoveryProtocol.positive(call, "id");
                check(callId == lastId + 1, "worker_protocol_error");
                lastId = callId;
                ObjectNode response = JSON.createObjectNode().put("id", callId);
                try {
                    response.set("result", calls.apply(text(call, "method"), call.path("params")));
                } catch (RuntimeException error) {
                    String code = error instanceof WorkspaceRecoveryProtocol.RecoveryFailure failure
                            ? failure.code : "recovery_read_failed";
                    if (!(error instanceof WorkspaceRecoveryProtocol.RecoveryFailure)) {
                        store.workerFailed();
                    }
                    response.putObject("error").put("code", code).put("message", "Workspace recovery: " + code);
                }
                replies.write(response.toString());
                replies.newLine();
                replies.flush();
            }
            check(worker.waitFor(30, TimeUnit.SECONDS) && worker.exitValue() == 0, "worker_failed");
            JsonNode receipt = store.inspect();
            check(Set.of("SEALED", "VERIFIED").contains(receipt.path("state").asText()), "worker_incomplete");
        } catch (Exception error) {
            store.workerFailed();
            throw error;
        } finally {
            if (worker.isAlive()) {
                worker.destroyForcibly();
            }
        }
    }

    // 【補足】改行までの 1 メッセージを読む（最大 16MiB）。ストリーム終端なら null。
    // 改行なしで途中で終わった場合は、不完全なメッセージとしてプロトコル違反にする。
    private static byte[] message(InputStream input) throws IOException {
        var bytes = new ByteArrayOutputStream();
        int next;
        while ((next = input.read()) != -1 && next != '\n') {
            check(bytes.size() < 16 * 1024 * 1024, "worker_message_too_large");
            bytes.write(next);
        }
        check(next != -1 || bytes.size() == 0, "worker_protocol_error");
        return next == -1 ? null : bytes.toByteArray();
    }

    public void validateStateDirectory(Path directory) throws IOException {
        RuntimeStateFiles.validateDirectory(directory);
    }
}
