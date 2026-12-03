package com.alibaba.qwen.code.managedagent.persistence;

// 【補足】このファイルの役割: 本物の Alibaba Cloud OSS（オブジェクトストレージ）に対して、ツール出力公開物
// （tool publication）の回収（GC: ToolPublicationCollector）が正しく動くかを確かめる任意実行（オプトイン）の検証ゲート。
// 継承関係: ToolPublicationCollectorTest（ローカルの基本テスト）→ O4MySqlGate（実 MySQL + 障害注入）→ 本クラス（+ 実 OSS）。
// 親クラスのテストもすべて継承して実 OSS 環境で再実行される。システムプロパティ qwen.o4.oss.test-bucket が無ければ
// スキップ（qwen.o4.required=true のときは設定漏れを失敗にする）。
// 安全策: バケット名に "o4-test" を含むことを強制し、オブジェクトはランダムなプレフィックス配下だけに作り、終了時に削除する。
// 認証情報は環境変数から読み、値はログに出さない。

import com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationStorageException;
import com.aliyun.oss.OSS;
import com.aliyun.oss.common.auth.DefaultCredentialProvider;
import com.aliyun.oss.common.auth.DefaultCredentials;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.InputStream;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** Opt-in real OSS gates, including inherited real SQL/process gates. No credential values are logged.
 * オプトインで実際の OSS を検証し、継承した実 DB の SQL・プロセス検証も含む。
 * 認証情報の値はログに出さない。
 */
public class O4OssGate extends O4MySqlGate {
    // 【補足】全テストの前に 1 回だけ（@BeforeAll）、必要な設定と認証情報がそろっているかを確認する。
    // 通常の資格情報に加えて、「削除を拒否される」制限付き資格情報（OSS_DELETE_DENIED_*）も必須。
    @BeforeAll
    static void requireOssEnvironment() {
        if (!Boolean.getBoolean("qwen.o4.required")) {
            org.junit.jupiter.api.Assumptions.assumeTrue(System.getProperty("qwen.o4.oss.test-bucket") != null,
                    "O4 OSS not configured");
        }
        bucket();
        required("qwen.o4.oss.region");
        for (String name : List.of("OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET",
                "OSS_DELETE_DENIED_ACCESS_KEY_ID", "OSS_DELETE_DENIED_ACCESS_KEY_SECRET")) {
            secret(name);
        }
    }

    // 【補足】必須のシステムプロパティを読む。無ければ名前だけを含むエラー（値は出さない）。
    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException("Missing " + name);
        }
        return value;
    }
    // 【補足】認証情報を環境変数から読む。エラーメッセージには変数名だけを含め、値は決して含めない。
    private static String secret(String name) {
        String value = System.getenv(name);
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException("Missing environment credential " + name);
        }
        return value;
    }
    // 【補足】誤って本番バケットを操作しないよう、名前に o4-test を含む専用バケットだけを許可する。
    private static String bucket() {
        String value = required("qwen.o4.oss.test-bucket");
        if (!value.matches("[a-z0-9-]*o4-test[a-z0-9-]*")) {
            throw new IllegalArgumentException("Use a dedicated private, never-versioned bucket named with o4-test");
        }
        return value;
    }
    // 【補足】通常権限の OSS クライアント。資格情報は SDK の環境変数プロバイダーが直接読む（コード中に値を持たない）。
    private static OSS client() throws Exception {
        secret("OSS_ACCESS_KEY_ID");
        secret("OSS_ACCESS_KEY_SECRET");
        return com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient.buildOss(properties(), com.aliyun.oss.common.auth.CredentialsProviderFactory.newEnvironmentVariableCredentialsProvider());
    }
    // 【補足】OSS 接続用の設定を組み立てる。serviceBaseUrl の .invalid は RFC で予約された「決して解決されない」ドメイン。
    private static ManagedAgentProperties properties() {
        var props = new ManagedAgentProperties();
        props.getToolPublication().setOssRegion(required("qwen.o4.oss.region"));
        props.getToolPublication().setOssEndpoint("https://oss-" + required("qwen.o4.oss.region") + ".aliyuncs.com"); // リージョン別の OSS エンドポイント
        props.getToolPublication().setOssBucket(bucket());
        props.getToolPublication().setServiceBaseUrl("https://o4-test.invalid"); // 実在しないダミー URL
        return props;
    }
    // 【補足】削除権限を持たない制限付き資格情報で作るクライアント（権限エラー時の挙動を確かめるため）。
    private static OSS deniedClient() {
        var credentials = new DefaultCredentials(secret("OSS_DELETE_DENIED_ACCESS_KEY_ID"),
                secret("OSS_DELETE_DENIED_ACCESS_KEY_SECRET"), System.getenv("OSS_DELETE_DENIED_SESSION_TOKEN"));
        return com.alibaba.qwen.code.managedagent.adapters.artifact.AliyunObjectStoreClient.buildOss(properties(), new DefaultCredentialProvider(credentials));
    }

    // 【補足】「DELETE は実際に成功したが、その応答がネットワーク等で失われた」状況の再現テスト。
    // 1. 1 回目の deleteIfPresent だけ、本物の削除を行った後で例外を投げるラッパー（uncertain）を作る。
    // 2. 回収を実行すると例外で失敗し、容量の確保分（held = 3000 バイト）はまだ解放されない。オブジェクトは実際には消えている。
    // 3. retryNow() で再試行時刻を今に戻し、もう一度回収すると「既に無い」ことを確認して成功、状態は COLLECTED、held は 0。
    // → 結果が不確かなときは容量を解放せず、再試行で事実を確かめてから解放する（二重解放や取りこぼしを防ぐ）ことの確認。
    @Test
    void realDeleteLostResponseRetriesAndConfirmsMissingObject() throws Exception {
        try (var real = new OssFixture(client())) {
            String objectKey = ownedPrefix() + "one";
            var uncertain = new ToolPublicationObjectStore() {
                @Override
                public InputStream openRange(String key, long offset, long length, Runnable guard) {
                    guard.run();
                    try (InputStream full = open(key)) {
                        byte[] bytes = full.readAllBytes();
                        return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                    } catch (java.io.IOException error) {
                        throw new IllegalStateException(error);
                    }
                }
                private boolean first = true;
                @Override public void putIfAbsent(String key, byte[] bytes) { real.putIfAbsent(key, bytes); }
                @Override public InputStream open(String key) { return real.open(key); }
                @Override public void validateConfiguration() { real.validateConfiguration(); }
                @Override public void deleteIfPresent(String key) {
                    real.deleteIfPresent(key);
                    if (first) {
                        first = false;
                        throw new IllegalStateException("discarded real DELETE response");
                    }
                }
            };
            retention.put(key, scope, "pub-1", objectKey, new byte[] {7}, real);
            addObject("one", objectKey, null);
            retire();
            var gc = collector(uncertain);
            assertThatThrownBy(gc::runOnce).isInstanceOf(IllegalStateException.class);
            assertThat(held()).isEqualTo(3000);
            assertThat(real.client.doesObjectExist(bucket(), objectKey)).isFalse();
            retryNow();
            assertThat(gc.runOnce()).isTrue();
            real.deleteIfPresent(objectKey);
            assertThat(state()).isEqualTo("COLLECTED");
            assertThat(held()).isZero();
        }
    }

    // 【補足】削除権限の無い資格情報で回収すると ACCESS_DENIED になり、オブジェクトは残り、容量確保も解放されず
    // 状態は DELETING のまま。権限のある資格情報で再試行すると回収が完了し held が 0 になることを確認する。
    @Test
    void realPermissionFailurePreservesQuotaUntilAuthorizedRetry() throws Exception {
        try (var restricted = new OssFixture(deniedClient(), false);
                var real = new OssFixture(client())) {
            String objectKey = ownedPrefix() + "denied";
            retention.put(key, scope, "pub-1", objectKey, new byte[] {7}, real);
            addObject("one", objectKey, null);
            retire();
            assertThatThrownBy(() -> collector(restricted).runOnce())
                    .isInstanceOfSatisfying(ToolPublicationStorageException.class,
                            error -> assertThat(error.getReason())
                                    .isEqualTo(ToolPublicationStorageException.Reason.ACCESS_DENIED));
            assertThat(real.client.doesObjectExist(bucket(), objectKey)).isTrue();
            assertThat(held()).isEqualTo(3000);
            assertThat(state()).isEqualTo("DELETING");
            retryNow();
            assertThat(collector(real).runOnce()).isTrue();
            assertThat(held()).isZero();
        }
    }

    // 【補足】親クラスの大容量テストを実 OSS 版に差し替える（100 MiB と 1 GiB）。大量のオブジェクトを一定サイズの
    // ページ単位で回収し、最終的に DB 上のどのオブジェクトキーも OSS に残っていないことを確認する。@Timeout は秒単位（30 分）。
    @Override
    @ParameterizedTest
    @ValueSource(longs = {100L * 1024 * 1024, 1024L * 1024 * 1024})
    @Timeout(value = 1800)
    void largeCatalogCollectionUsesBoundedPages(long bytes) throws Exception {
        try (var objects = new OssFixture(client())) {
            String prefix = ownedPrefix();
            collectCapacity(objects, bytes, prefix);
            List<String> keys = jdbc.queryForList("SELECT object_key FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ? AND object_key IS NOT NULL", String.class, tenant, session);
            for (String objectKey : keys) {
                assertThat(objects.client.doesObjectExist(bucket(), objectKey)).isFalse();
            }
        }
    }

    // 【補足】このテスト専用のランダムなキー接頭辞を作る。失敗時に手で掃除できるよう、一時ディレクトリのファイルと標準出力にも残す。
    private String ownedPrefix() throws java.io.IOException {
        String prefix = "o4-tests/" + UUID.randomUUID() + "/";
        Files.writeString(root.resolve("oss-prefix"), prefix);
        System.out.println("O4 OSS owned prefix: " + prefix);
        return prefix;
    }

    // 【補足】本物の AliyunToolPublicationObjectStore を包み、書き込んだキーを記録しておくテスト用ラッパー。
    // close() で残ったキーをすべて削除（失敗は addSuppressed でまとめて報告）してから OSS クライアントを停止する。
    private static final class OssFixture implements ToolPublicationObjectStore, AutoCloseable {
        private final OSS client;
        private final AliyunToolPublicationObjectStore objects;
        private final Set<String> keys = new HashSet<>();
        private final boolean probeConfiguration;
        private OssFixture(OSS client) {
            this(client, true);
        }
        private OssFixture(OSS client, boolean probeConfiguration) {
            this.client = client;
            this.probeConfiguration = probeConfiguration;
            try {
                objects = new AliyunToolPublicationObjectStore(client, bucket());
            } catch (RuntimeException error) {
                client.shutdown();
                throw error;
            }
        }
        @Override public void putIfAbsent(String key, byte[] bytes) {
            keys.add(key);
            objects.putIfAbsent(key, bytes);
        }
        @Override public InputStream open(String key) { return objects.open(key); }
        @Override public InputStream openRange(String key, long offset, long length, Runnable guard) {
            return objects.openRange(key, offset, length, guard);
        }
        @Override public void deleteIfPresent(String key) {
            objects.deleteIfPresent(key);
            keys.remove(key);
        }
        @Override public void validateConfiguration() {
            // A denied identity is expected to fail storage operations; the configuration
            // probe is itself an operation, so it is skipped for the restricted fixture.
            // 権限を拒否された識別主体ではストレージ操作が失敗する想定である。設定の検査も操作の一種
            // なので、権限を制限したフィクスチャでは省略する。
            if (probeConfiguration) {
                objects.validateConfiguration();
            }
        }
        @Override public void close() {
            RuntimeException failure = null;
            try {
                for (String key : keys) {
                    try {
                        objects.deleteIfPresent(key);
                    } catch (RuntimeException error) {
                        if (failure == null) {
                            failure = error;
                        } else {
                            failure.addSuppressed(error);
                        }
                    }
                }
            } finally {
                client.shutdown();
            }
            if (failure != null) {
                throw failure;
            }
        }
    }
}
