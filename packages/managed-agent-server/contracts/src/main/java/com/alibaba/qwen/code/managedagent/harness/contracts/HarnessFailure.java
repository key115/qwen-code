package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: Hosted Harness（実際にエージェントを動かす Node.js 側のデーモン）との
// 通信で起きた失敗を表す例外階層の基底クラス。
// - adapters モジュールの HarnessSdkValues.failure() が、デーモン SDK の例外（DaemonException 系）を
//   この階層（HarnessHttpFailure / HarnessTransportFailure など）へ詰め替えて投げ直す。
// - control-plane（HarnessCoordinator, SessionLifecycleCoordinator など）は SDK に依存せず、
//   この contracts の例外だけを catch して処理を分岐する。これにより「契約（contracts）」層を
//   SDK 実装から切り離している。
// - RuntimeException（非検査例外）なので、Java の throws 宣言なしで CompletableFuture などを通過できる。
// - サブクラスが特定できない DaemonException は、このクラスそのものとして投げられる。
public class HarnessFailure extends RuntimeException {
    public HarnessFailure(String message) { super(message); }
    public HarnessFailure(String message, Throwable cause) { super(message, cause); }
}
