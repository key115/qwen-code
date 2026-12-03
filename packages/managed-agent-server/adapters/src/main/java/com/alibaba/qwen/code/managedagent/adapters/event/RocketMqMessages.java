package com.alibaba.qwen.code.managedagent.adapters.event;

import com.alibaba.qwen.code.managedagent.contracts.event.EventMessageListener;
import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import org.apache.rocketmq.client.apis.consumer.ConsumeResult;
import org.apache.rocketmq.client.apis.consumer.LitePushConsumer;
import org.apache.rocketmq.client.apis.message.MessageView;

import java.io.IOException;
import java.util.Set;
// 【補足】このファイルの役割: RocketMQ SDK の型と、contracts モジュールの SDK 非依存インターフェース
// （EventMessageListener / EventSubscriptions）とを相互変換するユーティリティ。
// RocketMqEventClients が consumer を組み立てるときに使う。contracts 側を SDK に依存させないための橋渡し。
public final class RocketMqMessages {
    private RocketMqMessages() { }
    // 【補足】受信メッセージの本文をバイト配列に取り出し、メッセージ ID とともにリスナーへ渡す。
    // getBody() の ByteBuffer は SDK と共有されている可能性があるので duplicate() で読み取り位置を
    // 独立させてから読む。リスナーが例外を投げなければ SUCCESS（消費完了）を返す。
    // 例外時は SDK が再配信する【推測】。
    public static ConsumeResult consume(EventMessageListener listener, MessageView message) {
        var buffer = message.getBody().duplicate();
        byte[] bytes = new byte[buffer.remaining()];
        buffer.get(bytes);
        listener.consume(bytes, message.getMessageId().toString());
        return ConsumeResult.SUCCESS;
    }
    // 【補足】LitePushConsumer を EventSubscriptions として見せる匿名クラスのアダプター（Adapter パターン）。
    public static EventSubscriptions subscriptions(LitePushConsumer consumer) {
        return new EventSubscriptions() {
            public Set<String> getLiteTopicSet() { return consumer.getLiteTopicSet(); }
            public void subscribeLite(String topic) throws Exception { consumer.subscribeLite(topic); }
            public void unsubscribeLite(String topic) throws Exception { consumer.unsubscribeLite(topic); }
            public void close() throws IOException { consumer.close(); }
        };
    }
}
