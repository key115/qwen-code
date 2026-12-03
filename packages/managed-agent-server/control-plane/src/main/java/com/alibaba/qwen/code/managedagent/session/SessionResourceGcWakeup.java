package com.alibaba.qwen.code.managedagent.session;

// 【補足】このファイルの役割: セッションが削除（退役 retired）されたことを「セッション資源の GC（後片付け）」側へ
// 知らせるための通知口（コールバック用インターフェース）。
// - 呼び出し元: SessionLifecycleCoordinator（DELETE 操作が確定したとき retired(tenant, session) を呼ぶ）。
// - 実装: server モジュールの config/SessionResourceGcConfiguration.Dispatch。RocketMQ へ「猶予時間後に掃除せよ」
//   というメッセージを発行する。実装 Bean が無い構成では通知されず、定期ポーリング側の GC だけで片付く。
// - @FunctionalInterface なので、Java のラムダ式 (t, s) -> ... でも実装できる（テストで使いやすい）。
@FunctionalInterface
public interface SessionResourceGcWakeup {
    void retired(String tenant, String session);
}
