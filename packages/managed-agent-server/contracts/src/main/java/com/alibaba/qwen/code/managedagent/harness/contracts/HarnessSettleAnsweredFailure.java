package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: ワークスペースのライフサイクル確定（settle）要求に Harness は応答したが、
// Java 側でその受領記録（receipt）を処理できなかったことを表す例外（SDK の HostedHarnessSettleAnsweredException から変換）。
// SessionLifecycleCoordinator がこれを catch すると「確定要求は Harness に届いた」という印（harnessSettled）を立てる。
// 単なる失敗と区別しないと、実際には届いた確定を「届かなかった」と誤認して、状態の判断を誤ってしまう。
public class HarnessSettleAnsweredFailure extends HarnessFailure {
    public HarnessSettleAnsweredFailure(String message, Throwable cause) { super(message, cause); }
}
