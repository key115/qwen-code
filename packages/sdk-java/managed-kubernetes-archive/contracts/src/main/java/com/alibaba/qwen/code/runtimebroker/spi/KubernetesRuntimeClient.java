package com.alibaba.qwen.code.runtimebroker.spi;

import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

/** Explicit API operations needed for Runtime resources and their storage identity. （ランタイムのリソースとそのストレージの識別に必要な明示的 API 操作。） */
public interface KubernetesRuntimeClient {
    /** Returns null only when the API authoritatively answers 404. （API が対象の不在を示す 404 を正式に返した場合に限り null を返す。） */
    public CompletionStage<Map<String, Object>> get(String resource, String namespace, String name);

    /** Read-only cluster objects; implementations must reject unsupported resource kinds. （クラスター内のオブジェクトを読み取り専用で扱う。実装は対応していない種類のリソースを拒否しなければならない。） */
    public default CompletionStage<Map<String, Object>> getCluster(String resource, String name) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Cluster reads are unavailable"));
    }

    public CompletionStage<Map<String, Object>> create(String resource, String namespace, Map<String, Object> body);
}
