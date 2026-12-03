package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.adapters.extensions.ManagedExtensionArchiveStore;
import com.alibaba.qwen.code.managedagent.config.ExtensionArchiveStorageAutoConfiguration;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchiveStorage;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 拡張アーカイブの保存層 ManagedExtensionArchiveStore（adapters モジュール）と、
// その保存先 ExtensionArchiveStorage の自動構成（ExtensionArchiveStorageAutoConfiguration）を検証するテスト。
// ManagedExtensionArchiveStore は put（保存）/ verify（読み出して一時ファイルに展開し digest を検証）を提供し、
// 同時に展開できる一時ファイル数をセマフォ（Semaphore、許可数 4）で制限している。
// ここでは主に「許可（permit）の取りこぼし・二重解放がないこと」「一時ファイルが適切に消えること」
// 「破損データやテナント違いを 503 で拒否すること」を確認する。保存先はメモリ上の MemoryStorage で代用する。
class ExtensionArchiveStorageTest {
    // 【補足】保存先への書き込み自体は成功したが応答が失われた（書けたか分からない）ケースの検証。
    //   1. 1 回目の put は 503 extension_package_unavailable（結果不明）で失敗する
    //   2. 同じ内容で put を再送（replay）すると成功する（保存は putIfAbsent なので冪等）
    //   3. その後 verify を上限の 4 回同時に取得できる＝1 回目の失敗でセマフォの許可が漏れていない
    // 許可が漏れると、失敗のたびに同時展開数の上限が減り、最終的に常に 503 busy になってしまう。
    @Test
    void unknownWriteCanBeReplayedWithoutLeakingAStagingPermit() throws Exception {
        var storage = new MemoryStorage();
        var archives = new ManagedExtensionArchiveStore(storage);
        byte[] bytes = new byte[] {1, 2, 3};
        String digest = DigestUtils.sha256Hex(bytes);
        storage.failAfterPut = true;
        assertThatThrownBy(() -> archives.put("tenant", "workspace", digest, new ByteArrayInputStream(bytes)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("extension_package_unavailable");
                });
        storage.failAfterPut = false;
        assertThat(archives.put("tenant", "workspace", digest, new ByteArrayInputStream(bytes))).isEqualTo(bytes.length);
        var leases = new java.util.ArrayList<com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives.Archive>();
        try {
            for (int i = 0; i < 4; i++) {
                leases.add(archives.verify("tenant", "workspace", digest, bytes.length));
            }
            assertThat(storage.objects).hasSize(1);
        } finally {
            leases.forEach(com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives.Archive::close);
        }
    }

    // 【補足】利用者が独自の ExtensionArchiveStorage Bean を登録した場合、自動構成はデフォルトの
    // ディレクトリ保存実装を作らずに引き下がる（back off、Spring Boot の @ConditionalOnMissingBean 相当）こと、
    // かつローカルの永続ディレクトリ設定がなくても「構成済み（configured）」と判定されることを確認する。
    // ApplicationContextRunner は Spring の小さなコンテキストをテスト内で起動するためのユーティリティ。
    @Test
    void customBeanBacksOffDirectoryAndNeedsNoPersistentLocalPath() {
        var storage = new MemoryStorage();
        new ApplicationContextRunner().withConfiguration(AutoConfigurations.of(ExtensionArchiveStorageAutoConfiguration.class))
                .withBean(ManagedAgentProperties.class, ManagedAgentProperties::new)
                .withBean(ExtensionArchiveStorage.class, () -> storage)
                .run(context -> {
                    assertThat(context).hasSingleBean(ExtensionArchiveStorage.class);
                    assertThat(context.getBean(ExtensionArchiveStorage.class)).isSameAs(storage);
                    assertThat(new ManagedExtensionArchiveStore(context.getBean(ExtensionArchiveStorage.class)).configured()).isTrue();
                });
    }

    // 【補足】verify が返すリース（Archive）と一時ファイルの寿命を検証する。手順:
    //   1. 同時に 4 件まで取得でき、5 件目は ManagedAgentException（503 busy）になる＝一時ファイル数に上限がある
    //   2. close するまでファイルは読める。close を 2 回呼んでも安全（冪等。許可を二重解放しない）で、ファイルは消える
    //   3. 1 件閉じると許可が空き、新たに verify できる
    //   4. 保存データを書き換える（破損させる）と digest 不一致で 503、元に戻すと再び読める
    //   5. 別テナント（"other"）からは同じ digest でも読めない＝テナント分離
    @Test
    void leasesBoundTemporaryFilesAndDeleteOnlyAfterTheConsumerCloses() throws Exception {
        var storage = new MemoryStorage();
        var archives = new ManagedExtensionArchiveStore(storage);
        byte[] bytes = new byte[] {1, 2, 3};
        String digest = DigestUtils.sha256Hex(bytes);
        archives.put("tenant", "workspace", digest, new ByteArrayInputStream(bytes));
        var leases = new java.util.ArrayList<com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives.Archive>();
        try {
            for (int i = 0; i < 4; i++) {
                leases.add(archives.verify("tenant", "workspace", digest, bytes.length));
            }
            assertThatThrownBy(() -> archives.verify("tenant", "workspace", digest, bytes.length)).isInstanceOf(ManagedAgentException.class);
            var path = leases.getFirst().path();
            assertThat(Files.readAllBytes(path)).isEqualTo(bytes);
            leases.getFirst().close();
            leases.getFirst().close();
            assertThat(Files.exists(path)).isFalse();
            try (var extra = archives.verify("tenant", "workspace", digest, bytes.length)) {
                assertThat(Files.readAllBytes(extra.path())).isEqualTo(bytes);
            }
        } finally {
            leases.forEach(com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives.Archive::close);
        }
        storage.objects.put(new ExtensionArchiveStorage.Key("tenant", "workspace", digest), new byte[] {1, 2, 4});
        assertThatThrownBy(() -> archives.verify("tenant", "workspace", digest, bytes.length))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("extension_package_unavailable"));
        storage.objects.put(new ExtensionArchiveStorage.Key("tenant", "workspace", digest), bytes);
        try (var recovered = archives.verify("tenant", "workspace", digest, bytes.length)) {
            assertThat(Files.exists(recovered.path())).isTrue();
        }
        assertThatThrownBy(() -> archives.verify("other", "workspace", digest, bytes.length))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("extension_package_unavailable");
                });
    }

    // 【補足】テスト用のメモリ内保存先。failAfterPut=true のときは「保存はしたが応答で I/O エラー」を再現する。
    private static final class MemoryStorage implements ExtensionArchiveStorage {
        private final Map<Key, byte[]> objects = new ConcurrentHashMap<>();
        private boolean failAfterPut;
        public void validateConfiguration() { }
        public void putIfAbsent(Key key, long length, InputStream content) throws IOException {
            objects.putIfAbsent(key, content.readAllBytes());
            if (failAfterPut) {
                throw new IOException("Write response lost after the immutable object was stored");
            }
        }
        public InputStream open(Key key) throws IOException {
            byte[] bytes = objects.get(key);
            if (bytes == null) {
                throw new IOException("Missing archive");
            }
            return new ByteArrayInputStream(bytes);
        }
    }
}
