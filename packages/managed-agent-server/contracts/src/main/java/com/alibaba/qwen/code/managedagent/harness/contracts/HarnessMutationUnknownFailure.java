package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: 状態を変える要求（mutation）を送ったが、Harness 側で実行されたか
// どうか分からない（応答が届かなかった等）ことを表す例外（SDK の MutationOutcomeUnknownException から変換）。
// - operation: 結果不明になった操作名
// - 「失敗した」と決めつけて単純に再送すると二重実行になりうるため、呼び出し側
//   （SessionLifecycleCoordinator, HostedCleanupRetryCoordinator）は HTTP 失敗と同様に
//   拒否コードを確認して待機・再確認の扱いにする。
public class HarnessMutationUnknownFailure extends HarnessFailure {
    private final String operation;
    public HarnessMutationUnknownFailure(String message, Throwable cause, String operation) {
        super(message, cause);
        this.operation = operation;
    }
    public String getOperation() { return operation; }
}
