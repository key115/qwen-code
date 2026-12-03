package com.alibaba.qwen.code.managedagent.adapters.artifact;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.aliyun.oss.ClientBuilderConfiguration;
import com.aliyun.oss.OSS;
import com.aliyun.oss.OSSClientBuilder;
import com.aliyun.oss.common.auth.CredentialsProvider;
import com.aliyun.oss.common.auth.CredentialsProviderFactory;
import com.aliyun.oss.common.comm.SignVersion;
import org.apache.commons.lang3.StringUtils;

import java.net.URI;
// 【補足】このファイルの役割: Alibaba Cloud OSS（Object Storage Service、S3 相当のオブジェクトストレージ）の
// SDK クライアントを生成・保持する薄いラッパー。ツール公開（tool publication）の成果物を保存する
// AliyunToolPublicationObjectStore を bucket ごとに作る入口になる。
// - environment(): server/.../config/AliyunToolPublicationStorageAutoConfiguration から呼ばれる（通常運用）
// - regional(): server/.../maintenance/MaintenanceObjectStores から呼ばれる（保守用ツール）
// 認証情報はどちらも環境変数（OSS_ACCESS_KEY_ID 等）から SDK が読み込む。署名は V4。
// AutoCloseable なので try-with-resources で使え、close() で SDK の接続を解放する。
public final class AliyunObjectStoreClient implements AutoCloseable {
    private final OSS client;
    public AliyunObjectStoreClient(OSS client) { this.client = client; }
    public static AliyunObjectStoreClient environment(ManagedAgentSettings settings) throws Exception {
        return new AliyunObjectStoreClient(buildOss(settings, CredentialsProviderFactory.newEnvironmentVariableCredentialsProvider()));
    }
    public static AliyunObjectStoreClient regional(URI endpoint, String region) throws Exception {
        var configuration = new ClientBuilderConfiguration();
        configuration.setSignatureVersion(SignVersion.V4);
        AliyunToolPublicationObjectStore.configureClientRetries(configuration);
        return new AliyunObjectStoreClient(OSSClientBuilder.create().endpoint(endpoint.toString()).region(region)
                .credentialsProvider(CredentialsProviderFactory.newEnvironmentVariableCredentialsProvider())
                .clientConfiguration(configuration).build());
    }
    public AliyunToolPublicationObjectStore objects(String bucket) { return new AliyunToolPublicationObjectStore(client, bucket); }
    public void shutdown() { client.shutdown(); }
    @Override
    public void close() { shutdown(); }
    // 【補足】設定値から OSS クライアントを作る。エンドポイントは
    // "https://oss-<region>.aliyuncs.com" と完全に一致する形しか許さない（パス・クエリ・user-info も不可）。
    // 任意のホストを指定できると、認証付きリクエストを想定外のサーバーへ送ってしまうため（設定ミス・改ざん対策）。
    // bucket は必須チェックだけ行い、実際の bucket 指定は objects(bucket) で行う。
    public static OSS buildOss(ManagedAgentSettings properties, CredentialsProvider credentials) {
        var settings = properties.getToolPublication();
        URI endpoint = URI.create(required(settings.getOssEndpoint(), "OSS endpoint"));
        String region = required(settings.getOssRegion(), "OSS region");
        if (!"https".equals(endpoint.getScheme()) || endpoint.getHost() == null
                || endpoint.getRawPath() != null && !endpoint.getRawPath().isEmpty()
                || endpoint.getRawQuery() != null || endpoint.getRawUserInfo() != null
                || !endpoint.getHost().equals("oss-" + region + ".aliyuncs.com")) {
            throw new IllegalStateException("Tool publication requires a fixed regional HTTPS OSS endpoint");
        }
        required(settings.getOssBucket(), "OSS bucket");
        var client = new ClientBuilderConfiguration();
        client.setSignatureVersion(SignVersion.V4);
        AliyunToolPublicationObjectStore.configureClientRetries(client);
        return OSSClientBuilder.create().endpoint(endpoint.toString())
                .region(region)
                .credentialsProvider(credentials)
                .clientConfiguration(client).build();
    }

    private static String required(String value, String label) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException("Tool publication " + label + " is required");
        }
        return value;
    }
}
