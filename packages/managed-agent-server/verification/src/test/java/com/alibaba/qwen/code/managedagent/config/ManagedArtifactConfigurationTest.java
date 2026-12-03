package com.alibaba.qwen.code.managedagent.config;

import org.junit.jupiter.api.Test;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedArtifactConfiguration（server の config パッケージ）が作る Bean の単体テスト。
// - managedArtifactPolicy(): 成果物（artifact: エージェントが作ったファイル等）の公開・閲覧を許可するかを
//   設定から判断するポリシー。メタデータの有効化・原本（original）の公開・共有プレビュー（preview）の公開を
//   それぞれ別のスイッチで承認させる。
// - automationScannerExecutor(): 自動化スキャナーが行（row）ごとの処理に使うスレッドプール。
// Spring を起動せず、Bean ファクトリーメソッドを直接呼んで結果を検査する。
class ManagedArtifactConfigurationTest {
    // 【補足】artifacts.enabled（メタデータ機能）を有効にしただけでは、原本の公開・閲覧も共有プレビューの公開も許可されない。
    // publish-preview だけを true にしても、原本の公開が承認されていなければプレビューは許可されない。
    @Test
    void enablingMetadataDoesNotApproveOriginalsOrSharedPreviews() {
        var properties = new ManagedAgentProperties();
        var policy = new ManagedArtifactConfiguration().managedArtifactPolicy(properties);
        assertThat(policy.publishOriginal("tenant", "workspace", "session")).isFalse();
        properties.getArtifacts().setEnabled(true);
        assertThat(policy.publishOriginal("tenant", "workspace", "session")).isFalse();
        assertThat(policy.publishPreview("tenant", "workspace", "session")).isFalse();
        assertThat(policy.readOriginal("tenant", "actor", "workspace", "session")).isFalse();
        properties.getArtifacts().setPublishPreview(true);
        assertThat(policy.publishPreview("tenant", "workspace", "session")).isFalse();
    }

    // 【補足】承認を段階的に増やしたときの振る舞い:
    // 1. publish-original を true → 原本の公開と（actor が特定できる場合の）閲覧が許可。actor が空/null なら閲覧不可。
    // 2. publish-preview も true → 共有プレビューも許可。
    // 3. enabled を false → すべて不許可に戻る。
    // 設定が変わるたびに version()（ポリシーのフィンガープリント）が変わることも確認する。
    // ManagedToolResultProjector はこの値を投影結果と一緒に保存しており、値が変われば判定し直す必要があると分かる。
    @Test
    void originalAndSharedPreviewApprovalAreSeparateAndVersioned() {
        var properties = new ManagedAgentProperties();
        var settings = properties.getArtifacts();
        settings.setEnabled(true);
        var policy = new ManagedArtifactConfiguration().managedArtifactPolicy(properties);
        String metadataVersion = policy.version();
        settings.setPublishOriginal(true);
        assertThat(policy.version()).isNotEqualTo(metadataVersion);
        assertThat(policy.publishOriginal("tenant", "workspace", "session")).isTrue();
        assertThat(policy.publishPreview("tenant", "workspace", "session")).isFalse();
        assertThat(policy.readOriginal("tenant", "actor", "workspace", "session")).isTrue();
        assertThat(policy.readOriginal("tenant", "", "workspace", "session")).isFalse();
        assertThat(policy.readOriginal("tenant", null, "workspace", "session")).isFalse();
        String originalVersion = policy.version();
        settings.setPublishPreview(true);
        assertThat(policy.version()).isNotEqualTo(originalVersion);
        assertThat(policy.publishPreview("tenant", "workspace", "session")).isTrue();
        String previewVersion = policy.version();
        settings.setEnabled(false);
        assertThat(policy.version()).isNotEqualTo(previewVersion);
        assertThat(policy.publishOriginal("tenant", "workspace", "session")).isFalse();
        assertThat(policy.readOriginal("tenant", "actor", "workspace", "session")).isFalse();
    }

    @Test
    void theScannerRowPoolNeverInterruptsRowTasksAndClosesWithoutWaiting()
            throws Exception {
        // The scan tick's shutdown contract (#15418): a context close must
        // neither interrupt a row task nor park the close behind the relay's
        // timeouts. It does not promise an in-flight row finishes: nothing
        // awaits (`awaitTerminationSeconds(0)`), so `finished` below holds
        // only because this test awaits termination itself.
        // 走査のティックの終了契約（#15418）。コンテキストを閉じるときに行タスクを中断せず、
        // リレーのタイムアウトを待って終了処理が止まることもない。ただし実行中の行が最後まで終わる保証は
        // ない。awaitTerminationSeconds(0) により終了待ちは行わず、下で finished が成立するのはこの
        // テスト自身が終了を待つためである。
        // 【補足】検証の流れ:
        // 1. スレッド数 3 のプールを作り、2 秒眠るタスクを投入して開始を待つ（CountDownLatch）。
        // 2. destroy()（コンテキスト終了時に呼ばれる）が 1.5 秒未満で戻る = タスク完了を待たない。
        // 3. その後テスト自身が終了を待つと、タスクは割り込み（interrupt）されずに最後まで実行されている。
        var properties = new ManagedAgentProperties();
        properties.getAutomation().setScannerThreads(3);
        var executor = new ManagedArtifactConfiguration()
                .automationScannerExecutor(properties);
        executor.afterPropertiesSet();
        try {
            assertThat(executor.getCorePoolSize()).isEqualTo(3);
            assertThat(executor.getMaxPoolSize()).isEqualTo(3);
            assertThat(executor.getThreadNamePrefix())
                    .isEqualTo("automation-scan-");
            CountDownLatch started = new CountDownLatch(1);
            AtomicBoolean interrupted = new AtomicBoolean(true);
            AtomicBoolean finished = new AtomicBoolean();
            Future<?> task = executor.submit(() -> {
                started.countDown();
                try {
                    Thread.sleep(2_000);
                    interrupted.set(false);
                    finished.set(true);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            });
            assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
            long closed = System.currentTimeMillis();
            executor.destroy();
            assertThat(System.currentTimeMillis() - closed).isLessThan(1_500);
            assertThat(executor.getThreadPoolExecutor()
                    .awaitTermination(5, TimeUnit.SECONDS)).isTrue();
            assertThat(interrupted).isFalse();
            assertThat(finished).isTrue();
            assertThat(task.isDone()).isTrue();
        } finally {
            executor.getThreadPoolExecutor().shutdownNow();
        }
    }

    @Test
    void theScannerRowPoolStillBootsWithAnUnvalidatedSizeWhileAutomationIsOff() {
        // Automation-off skips the positive-count validation, and the pool
        // is unused while the scanner is off, so a dormant 0 must not crash
        // the context that used to boot fine.
        // 自動化が無効なら正数であることの検証を省き、スキャナーが無効な間はプールを使わない。
        // 休止中の設定値 0 のために、以前は起動できたコンテキストが失敗してはならない。
        // 【補足】スレッド数 0 を渡しても、プールは最小 1 スレッドで作られ例外にならない。
        var properties = new ManagedAgentProperties();
        properties.getAutomation().setScannerThreads(0);
        var executor = new ManagedArtifactConfiguration()
                .automationScannerExecutor(properties);
        assertThat(executor.getCorePoolSize()).isEqualTo(1);
        assertThat(executor.getMaxPoolSize()).isEqualTo(1);
    }
}
