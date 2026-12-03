package com.alibaba.qwen.code.managedagent.contracts.event;

import java.io.Closeable;
import java.util.Set;
// 【補足】このファイルの役割: 受信側 Consumer が購読している LiteTopic（軽量サブトピック）を
// 参照・追加・削除する操作を、SDK 非依存で表すインターフェース。
// 実装は adapters/.../RocketMqMessages.subscriptions() の匿名クラス（RocketMQ の LitePushConsumer へ委譲）。
// セッション所有者用の購読管理（OwnerSubscriptions）が、セッションごとの LiteTopic の購読に使う。
// close() で Consumer 自体を閉じる。
public interface EventSubscriptions extends Closeable {
    Set<String> getLiteTopicSet();
    void subscribeLite(String topic) throws Exception;
    void unsubscribeLite(String topic) throws Exception;
}
