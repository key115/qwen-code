package com.alibaba.qwen.code.managedagent.contracts.event;

// 【補足】このファイルの役割: イベント配信基盤から受け取ったメッセージを処理するリスナー。
// RocketMQ などの SDK 型を contracts モジュールに持ち込まないよう、本文（byte[]）と
// メッセージ ID（重複排除やログ用）だけを受け取る。
// 実装: control-plane/.../event/EventTransportConsumer。呼び出し元: adapters/.../RocketMqMessages.consume()。
// @FunctionalInterface なのでラムダ式でも実装できる。
@FunctionalInterface
public interface EventMessageListener {
    void consume(byte[] body, String messageId);
}
