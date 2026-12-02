package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcJournalPacks;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;

/**
 * Object-store construction for the hand-constructed maintenance entry points, which are not
 * Spring-managed and therefore cannot inject the {@code ToolPublicationObjectStore} bean. Each
 * factory mirrors {@code AliyunToolPublicationStorageAutoConfiguration}: when the tool-publication
 * OSS settings are present a real store is built so evicted journal bytes resolve from the published
 * pack; when they are absent the factory returns null and the caller keeps a null bundle, so every
 * evicted read stays fail-closed. The returned client is {@link AutoCloseable}; the entry point must
 * shut it down.
 *
 * 日本語
 * Spring の管理外で手動構築するメンテナンスの入口では、{@code ToolPublicationObjectStore} の
 * Bean を注入できないため、ここでオブジェクトストアを構築する。各ファクトリーは
 * {@code AliyunToolPublicationStorageAutoConfiguration} と同じ動作を採る。
 * ツール公開用の OSS 設定があれば実ストアを構築し、退避済みのジャーナルのバイト列を公開済みパックから解決する。
 * 未設定なら null を返し、呼び出し側もバンドルを null に保つため、退避済みのデータを安全に読めない場合は必ず拒否する。
 * 返すクライアントは {@link AutoCloseable} であり、終了時に入口側で閉じる必要がある。
 */
final class MaintenanceObjectStores {
    private MaintenanceObjectStores() {
    }

    /** K2 CSI operators read the same tool-publication OSS environment as the worker ACK command. （K2 の CSI 運用処理はワーカー ACK コマンドと同じツール公開用 OSS 環境を読む。） */
    static AliyunObjectStoreClient k2Oss() throws Exception {
        return regional("QWEN_MANAGED_AGENT_TOOL_PUBLICATION_OSS_ENDPOINT",
                "QWEN_MANAGED_AGENT_TOOL_PUBLICATION_OSS_REGION",
                "QWEN_MANAGED_AGENT_TOOL_PUBLICATION_OSS_BUCKET");
    }

    /** W1 offline operators read the recovery OSS environment. （W1 のオフライン運用処理は復旧用の OSS 環境を読む。） */
    static AliyunObjectStoreClient w1Oss() throws Exception {
        return regional("W1_OSS_ENDPOINT", "W1_OSS_REGION", "W1_OSS_BUCKET");
    }

    /**
     * Spring-context maintenance commands already bind {@link ManagedAgentSettings}; build the store
     * exactly as the auto-configuration does, gated on tool-publication being enabled and configured.
     *
     * 日本語
     * Spring コンテキストを使うメンテナンスコマンドでは {@link ManagedAgentSettings} が
     * すでにバインドされている。自動設定と同様、ツール公開が有効かつ設定済みのときだけストアを構築する。
     */
    static AliyunObjectStoreClient settingsOss(
            ManagedAgentSettings settings) throws Exception {
        ManagedAgentSettings.ToolPublication publication = settings.getToolPublication();
        if (publication == null || !publication.isEnabled()
                || StringUtils.isBlank(publication.getOssEndpoint())
                || StringUtils.isBlank(publication.getOssRegion())
                || StringUtils.isBlank(publication.getOssBucket())) {
            return null;
        }
        return AliyunObjectStoreClient.environment(settings);
    }

    /**
     * Read-only journal-pack bundle for a binding repository: null when no store is configured, so
     * admission stays fail-closed. Settings are null because these entry points only resolve reads;
     * {@code resolveBytes} never consults the compaction settings.
     *
     * 日本語
     * 紐付けリポジトリ用の読み取り専用ジャーナルパックのバンドル。ストア未設定時は null とし、
     * 安全を確認できない場合は受け入れを拒否する。これらの入口は読み取りの解決だけを行い、
     * {@code resolveBytes} は圧縮設定を参照しないため、設定は null である。
     */
    static JdbcJournalPacks readPacks(JdbcTemplate jdbc, ToolPublicationObjectStore objects) {
        return objects == null ? null : new JdbcJournalPacks(jdbc, objects, null);
    }

    private static AliyunObjectStoreClient regional(
            String endpointKey, String regionKey, String bucketKey) throws Exception {
        if (System.getenv(endpointKey) == null && System.getenv(regionKey) == null
                && System.getenv(bucketKey) == null) {
            return null;
        }
        URI endpoint = URI.create(required(endpointKey));
        String region = required(regionKey);
        required(bucketKey);
        if (!"https".equals(endpoint.getScheme()) || endpoint.getRawUserInfo() != null
                || endpoint.getRawQuery() != null || endpoint.getRawFragment() != null
                || endpoint.getPort() != -1 || endpoint.getRawPath() != null && !endpoint.getRawPath().isEmpty()
                || !endpoint.getHost().equals("oss-" + region + ".aliyuncs.com")) {
            throw new IllegalArgumentException("Private regional OSS endpoint is required");
        }
        return AliyunObjectStoreClient.regional(endpoint, region);
    }

    private static String required(String name) {
        String value = System.getenv(name);
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException("Required maintenance OSS setting is unavailable: " + name);
        }
        return value;
    }
}
