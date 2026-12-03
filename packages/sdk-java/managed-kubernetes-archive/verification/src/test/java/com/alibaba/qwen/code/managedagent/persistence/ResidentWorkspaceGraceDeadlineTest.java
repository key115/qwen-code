package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;

import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.map;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: 常駐ワークスペースの退役処理（ResidentWorkspaceRetirementService.reclaim）が、
// Kubernetes の Pod 削除猶予期限（grace deadline: deletionTimestamp と deletionGracePeriodSeconds）が
// まだ将来を指している場合でも正しく完了できることを確認する単体テスト。
// 【補足】Kubernetes では Pod を削除すると、まず deletionTimestamp（猶予の期限）が設定され、
// コンテナが終了するまでオブジェクトが残る。期限前にコンテナとボリュームの後始末が終わることは普通にあるので、
// 「期限がまだ先だから」という理由で回収を拒否してはいけない、というのがこのテストの主旨。
// DB は H2 のインメモリ DB を MySQL 互換モードで使い、Kubernetes API は ResidentRetirementFixture のモックを使う。
class ResidentWorkspaceGraceDeadlineTest {
    private ResidentRetirementFixture fixture;

    @BeforeEach
    void setUp() {
        fixture = new ResidentRetirementFixture(new DriverManagerDataSource(
                "jdbc:h2:mem:resident-grace-" + UUID.randomUUID()
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", ""));
        fixture.ready();
    }

    // 【補足】検証内容: 削除猶予期限が 27 秒後（猶予 30 秒）の状態で reclaim しても、
    // コンテナとボリュームの後始末が完了していれば退役は RELEASED まで進むこと。
    // try/catch で例外を捕まえているのは、失敗時に「どの状態で止まったか」（DRAINING / RESERVED）も
    // 合わせて検証し、原因を分かりやすくするため。
    @Test
    void normalCleanupCanFinishBeforeTheGraceDeadline() {
        var api = prepared();
        fixture.completePlatform();
        var metadata = map(fixture.objects.get("pods").get("metadata"));
        metadata.put("deletionTimestamp", Instant.now().plusSeconds(27).toString());
        metadata.put("deletionGracePeriodSeconds", 30);
        RuntimeException refusal = null;
        try {
            new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, api);
        } catch (RuntimeException failure) {
            refusal = failure;
        }
        if (refusal != null) {
            assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("DRAINING");
            assertThat(fixture.storage.inspect(fixture.mapping.registration()).phase()).isEqualTo("RESERVED");
        }
        assertThat(refusal).as("Original container and volume cleanup completed before the future grace deadline").isNull();
        assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("RELEASED");
    }

    // 【補足】検証内容: 後始末の受領記録（cleanup receipt）を保存した後で、Kubernetes API 側が同じ Pod の
    // 削除期限を短縮（猶予 0 秒、resourceVersion 更新）しても、保存済みの受領記録は有効なままで
    // 退役が RELEASED まで完了すること。
    // 2 回目の Pod 読み取りのタイミングで metadata を書き換えることで、処理途中の変化を模擬している。
    @Test
    void savedCleanupAllowsTheApiToShortenTheDeletionTimestamp() {
        var api = prepared();
        fixture.completePlatform();
        var metadata = map(fixture.objects.get("pods").get("metadata"));
        metadata.put("deletionTimestamp", Instant.now().plusSeconds(27).toString());
        metadata.put("deletionGracePeriodSeconds", 30);
        var podReads = new AtomicInteger();
        when(api.get(eq("pods"), anyString(), anyString())).thenAnswer(call -> {
            if (podReads.incrementAndGet() == 2) {
                metadata.put("deletionTimestamp", Instant.now().toString());
                metadata.put("deletionGracePeriodSeconds", 0);
                metadata.put("resourceVersion", "12");
            }
            return CompletableFuture.completedFuture(fixture.objects.get("pods"));
        });
        RuntimeException refusal = null;
        try {
            new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, api);
        } catch (RuntimeException failure) {
            refusal = failure;
        }
        if (refusal != null) {
            assertThat(podReads).hasValue(2);
            assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("PLATFORM_CLEANED");
            assertThat(fixture.storage.inspect(fixture.mapping.registration()).phase()).isEqualTo("RESERVED");
        }
        assertThat(refusal).as("Saved cleanup receipt remains valid after same-Pod grace shortening").isNull();
        assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("RELEASED");
    }

    // 【補足】reclaim の前提状態を作る共通手順:
    // 1. preparePlatform(): ノード・Lease・VolumeAttachment など「まだボリュームが使用中」の状態を作る。
    // 2. begin(): 退役を開始（DRAINING）。
    // 3. prepareReclamation(): resourceVersion "10" を基準として回収準備を記録。
    // 4. deletePod(): resourceVersion "11" で Pod 削除を要求。
    // 戻り値は以降の呼び出しで使う Kubernetes API クライアントのモック。
    private com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes.KubernetesHttpRuntimeClient prepared() {
        fixture.preparePlatform();
        fixture.store().begin(fixture.request);
        var api = fixture.api();
        new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).prepareReclamation(fixture.request, "10", api);
        new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "11", api);
        return api;
    }
}
