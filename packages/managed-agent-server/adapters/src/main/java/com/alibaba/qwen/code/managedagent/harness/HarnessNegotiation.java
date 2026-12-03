package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilities;

import java.net.URI;
import java.time.Duration;
// 【補足】このファイルの役割: Harness（Qwen Code デーモン）に接続して、その能力情報
// （対応プロトコル版・起動 ID・capability digest・機能一覧など）を取得する。
// 呼び出し元: server/.../preflight/ManagedAgentPreflight（起動前チェックで、設定した Harness と
// 期待する capability digest が一致するかを確認する）。
// SDK（com.alibaba.qwen.code.daemon）の型を contracts 側の HarnessCapabilities に詰め替え、
// SDK の例外も HarnessSdkValues.runtime() で contracts 側の例外型に変換して投げる。
public final class HarnessNegotiation implements AutoCloseable {
    private final HostedHarnessClient client;
    public HarnessNegotiation(URI uri, String token, String digest) {
        this(uri, token, digest, null);
    }
    // 【補足】token は Bearer 認証トークン、digest は期待する capability digest（不一致なら
    // HarnessCapabilityFailure になる）。timeout を指定すると接続・リクエストの両方に適用する。
    public HarnessNegotiation(URI uri, String token, String digest, Duration timeout) {
        try {
            var builder = HostedHarnessClient.builder().baseUri(uri).bearerToken(token).capabilityDigest(digest);
            if (timeout != null) {
                builder.connectTimeout(timeout).requestTimeout(timeout);
            }
            client = builder.build();
        } catch (RuntimeException failure) {
            throw HarnessSdkValues.runtime(failure);
        }
    }
    public HarnessCapabilities capabilities() {
        try {
            var value = client.capabilities();
            return new HarnessCapabilities(value.getCurrentProtocolVersion(), value.getSupportedProtocolVersions(), value.getBootId(), value.getInstanceId(), value.getCapabilityDigest(), value.getLifecycleProtocolVersion(), value.getFeatures(), value.getTitleProtocolVersion(), value.getLifecycleV2Profiles());
        } catch (RuntimeException failure) {
            throw HarnessSdkValues.runtime(failure);
        }
    }
    @Override
    public void close() { client.close(); }
}
