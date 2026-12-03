package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchCreateRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchInjectRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchRetireRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.IngestEventsRequest;
import com.alibaba.qwen.code.managedagent.security.PublicSurface;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.MediaType;
import org.springframework.http.converter.HttpMessageConverter;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.lang.reflect.Type;
import java.util.List;

// 【補足】このファイルの役割: Spring MVC の HTTP ボディ ⇔ Java オブジェクト変換
// （HttpMessageConverter、Jackson による JSON 変換）を、エンドポイントや型ごとに細かく調整する。
// ManagedAgentWebConfiguration / ManagedAgentInternalConfiguration から @Import される。
// 調整内容:
// 1. /internal/managed-session-store/v1/ 配下（内部 Session Store プロトコル）のリクエストだけは、
//    プロトコル専用 ObjectMapper（managedAgentObjectMapper のコピー）を使う変換器を最優先で使う。
//    Jackson は既定で巨大な文字列を拒否するので、Base64 のインラインリソースを受けられるよう
//    文字列長の上限を MAX_INLINE_RESOURCE_BASE64_CHARS まで引き上げている。
// 2. 一般の Jackson 変換器にも、特定の型（コミット要求・イベント取り込み・pr-watch）専用の
//    ObjectMapper を登録し、その型だけ別の読み取り規則を適用する。
@Configuration
public class ManagedSessionJsonConfiguration implements WebMvcConfigurer {
    private final ObjectMapper protocol;

    public ManagedSessionJsonConfiguration(
            @Qualifier("managedAgentObjectMapper") ObjectMapper protocol) {
        this.protocol = protocol;
    }

    @Override
    public void extendMessageConverters(List<HttpMessageConverter<?>> converters) {
        ObjectMapper internal = protocol.copy();
        internal.getFactory().setStreamReadConstraints(internal.getFactory().streamReadConstraints()
                .rebuild().maxStringLength(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BASE64_CHARS).build());
        converters.addFirst(new InternalProtocolConverter(internal));
        for (HttpMessageConverter<?> converter : converters) {
            if (converter instanceof MappingJackson2HttpMessageConverter jackson) {
                // 【補足】CommitTransactionRequest（Session Store へのコミット）は大きな Base64 を含みうるので、
                // 内部用と同じく文字列長上限を引き上げた ObjectMapper を、対応する全メディアタイプに登録する。
                ObjectMapper commits = protocol.copy();
                commits.getFactory().setStreamReadConstraints(commits.getFactory().streamReadConstraints()
                        .rebuild().maxStringLength(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BASE64_CHARS).build());
                jackson.registerObjectMappersForType(CommitTransactionRequest.class,
                        mappings -> jackson.getSupportedMediaTypes().forEach(type -> mappings.put(type, commits)));
                // Ingested envelopes decode as the SDK stream decoder does:
                // decimals stay exact and duplicate keys are refused.
                //
                // 日本語
                // 受信したエンベロープは SDK のストリームデコーダーと
                // 同様にデコードし、小数の精度を保ち、重複キーを拒否する。
                ObjectMapper ingest = protocol.copy()
                        .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS)
                        .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION);
                jackson.registerObjectMappersForType(IngestEventsRequest.class,
                        mappings -> jackson.getSupportedMediaTypes().forEach(type -> mappings.put(type, ingest)));
                // The three pr-watch wire records bind integers exactly (TS
                // parity): a fractional prNumber/episode must fail body binding
                // with a 400, never truncate into the route's long fields. The
                // strictness is scoped to these records so the rest of the MVC
                // surface (public /v1/** included) keeps its default binding.
                //
                // 日本語
                // pr-watch の 3 種類の通信レコードでは TypeScript と
                // 同様に整数を厳密にバインドする。prNumber や episode に
                // 小数が来たらルートの long フィールドへ切り捨てず、本文のバインドを
                // 400 で失敗させる。この厳格な検証はこの 3 種類に限り、
                // 公開 /v1/** など、それ以外の MVC 経路では既定のバインドを維持する。
                ObjectMapper strictInts = jackson.getObjectMapper().copy()
                        .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT);
                for (Class<?> record : new Class<?>[] {PrWatchCreateRequest.class,
                        PrWatchInjectRequest.class, PrWatchRetireRequest.class}) {
                    jackson.registerObjectMappersForType(record,
                            mappings -> jackson.getSupportedMediaTypes().forEach(type -> mappings.put(type, strictInts)));
                }
            }
        }
    }

    // 【補足】内部プロトコル専用の変換器。canRead / canWrite を上書きし、現在処理中の
    // HTTP リクエストのパスが /internal/managed-session-store/v1/ で始まるときだけ「変換できる」と
    // 答える。それ以外のリクエストでは false を返すので、Spring は次の（通常の）変換器を使う。
    // 現在のリクエストは RequestContextHolder（スレッドに紐づいたリクエスト情報）から取得する。
    private static class InternalProtocolConverter extends MappingJackson2HttpMessageConverter {
        InternalProtocolConverter(ObjectMapper mapper) {
            super(mapper);
        }

        private boolean internalRequest() {
            var attributes = RequestContextHolder.getRequestAttributes();
            return attributes instanceof ServletRequestAttributes servlet
                    && PublicSurface.pathWithinApplication(servlet.getRequest())
                    .startsWith("/internal/managed-session-store/v1/");
        }

        @Override
        public boolean canRead(Type type, Class<?> context, MediaType mediaType) {
            return internalRequest() && super.canRead(type, context, mediaType);
        }

        @Override
        public boolean canWrite(Type type, Class<?> target, MediaType mediaType) {
            return internalRequest() && super.canWrite(type, target, mediaType);
        }

        @Override
        public boolean canRead(Class<?> target, MediaType mediaType) {
            return internalRequest() && super.canRead(target, mediaType);
        }

        @Override
        public boolean canWrite(Class<?> target, MediaType mediaType) {
            return internalRequest() && super.canWrite(target, mediaType);
        }
    }
}
