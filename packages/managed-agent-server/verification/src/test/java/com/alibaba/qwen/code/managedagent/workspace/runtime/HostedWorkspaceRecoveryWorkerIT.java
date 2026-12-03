package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.runtimebroker.*;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalRebootTestSupport;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.annotation.DirtiesContext;

import javax.sql.DataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.*;

// 【補足】このファイルの役割: 本物のランタイムワーカー（ビルド済み dist/cli.js を `node ... managed-runtime-worker`
// で起動した子プロセス）と Spring + H2 の SQL を使い、「ホスト再起動（reboot）を模擬した後でも、保存済みの
// ワークスペース保持者（holder）を正しく後始末できる」ことを確かめる統合テスト（IT = Integration Test、
// Maven Failsafe プラグインで実行）。事前に npm run build && npm run bundle が必要（dist/cli.js が無いと失敗）。
// 主な登場人物:
//   - RuntimeBrokerService: ランタイムの取得（acquire）・復旧（recoverBinding）を司るブローカー
//   - WorkspaceRuntimeProvisioner / WorkspaceRuntimeTransport: ワークスペース用のプロセス起動と HTTP 通信
//   - LocalRebootTestSupport: ローカルプロセス用プロビジョナーを、再起動を模擬できる形で作るテスト支援
//   - WorkspaceRecoveryContract.Fixture: テナント・セッション・リポジトリ一式を用意する共通フィクスチャ

// Closed after the class, like every Hosted*IT Spring test context: the
// classes share one failsafe fork, and a cached context keeps its
// schedulers running for the rest of it.
// Hosted*IT の各 Spring テストコンテキストと同様、クラス終了後に閉じる。クラスは Failsafe
// の1つのフォークを共有し、キャッシュしたコンテキストを残すと、それ以後もスケジューラーが動き続ける
// ためである。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:workspace-recovery-worker;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver", "spring.datasource.username=sa", "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false"
})
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class HostedWorkspaceRecoveryWorkerIT {
    @Autowired private DataSource source;
    @Autowired private JdbcTemplate jdbc;
    @Autowired private ManagedAgentStore store;
    @Autowired private JdbcWorkspaceExecutionStore authority;

    @TempDir private Path temporary;

    // The Hosted*IT classes share one fork, budgeted by each case's
    // ceiling; every wait below is bounded in seconds.
    // Hosted*IT の各クラスは1つのフォークを共用し、各ケースには時間上限がある。以下のすべての待機に秒
    // 単位の制限を設ける。
    @Test
    @Timeout(120)
    void realWorkerAndSpringSqlRecoverSavedHolderAfterSyntheticReboot() throws Exception {
        // 【補足】テストの流れ:
        //   1. 1 つ目のブローカーでランタイムを取得し、ワーカープロセスの pid を状態ファイル（state/<id>.json）から得る
        //   2. ツール実行を準備（prepareExecution）した状態で、ワーカーを強制終了（destroyForcibly）
        //   3. recoverBinding() で束縛は LOST、準備中の実行は ABANDONED（放棄）になる。ただしワークスペースの
        //      物理的な保持（assertHeld）はまだ解放されない（プロセスの消滅を確実に証明できていないため）
        //   4. DB 上でアクセス権削除・セッション削除・ワークスペース REMOVED と「現在の認可」を全て壊す
        //   5. 再起動を模擬した 2 つ目のブローカー（新プロセスは起動不可 "must-not-run"、現在の認可を参照したら
        //      AssertionError）で recoverBinding() → 「信頼できるホスト再起動」を停止の証拠として RELEASED になる
        // つまり後始末は「保存済みの記録」だけを根拠に行い、現在の認可状態には依存しないことを確認している。
        Path bundle = Path.of(System.getProperty("qwen.runtime.worker.bundle",
                VerificationFixtures.repositoryRoot().resolve("dist/cli.js").toString()))
                .toAbsolutePath().normalize();
        assertThat(bundle).isRegularFile();
        temporary = temporary.toRealPath();
        Path workspace = Files.createDirectory(temporary.resolve("workspace"));
        Path state = temporary.resolve("state");
        var fixture = new WorkspaceRecoveryContract.Fixture(source, jdbc, store);
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                fixture.tenant, "storage", workspace.toString())));
        var resolver = new WorkspaceRuntimeResolver(store, authority, properties);
        var http = new HttpRuntimeTransport();
        RuntimeBindingRecord original;
        RuntimeRecoveryEvidence firstLoss;
        RuntimeSessionRecord runtimeSession;
        ProcessHandle worker = null;
        try {
            try (var local = LocalRebootTestSupport.provisioner(List.of("node", bundle.toString(), "managed-runtime-worker"),
                    state, http, false);
                    var broker = new RuntimeBrokerService(id -> CompletableFuture.completedFuture(resolver.resolve(id).scope()),
                            new WorkspaceRuntimeProvisioner(local, resolver, authority),
                            new WorkspaceRuntimeTransport(http, resolver, authority, fixture.bindings, fixture.sessions),
                            fixture.bindings, fixture.sessions, fixture.executions, "first", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
                runtimeSession = broker.acquire(fixture.session.sessionId(), fixture.tenant + "-runtime", "bootstrap")
                        .toCompletableFuture().get(10, TimeUnit.SECONDS);
                original = fixture.bindings.findById(runtimeSession.getBindingId());
                String key = original.getResourceHandle().getValue().get("resourceId").toString();
                long pid = new com.fasterxml.jackson.databind.ObjectMapper().readTree(state.resolve(key + ".json").toFile())
                        .get("pid").asLong();
                worker = ProcessHandle.of(pid).orElseThrow();
                authority.assertHeld(fixture.session.workspace(), runtimeSession);
                var receipt = broker.prepareExecution(fixture.session.sessionId(), runtimeSession.getRuntimeSessionId(),
                        fixture.tenant + "-call", Map.of("sessionId", runtimeSession.getRuntimeSessionId(), "promptId", "turn",
                                "callId", "call", "argsDigest", "sha256:" + "a".repeat(64)))
                        .toCompletableFuture().get(5, TimeUnit.SECONDS);
                worker.destroyForcibly();
                worker.onExit().get(5, TimeUnit.SECONDS);
                var pinned = broker.recoverBinding(original.getBindingId(), original.getGeneration()).toCompletableFuture()
                        .get(10, TimeUnit.SECONDS);
                assertThat(pinned.getState()).isEqualTo(RuntimeBindingRecord.State.LOST);
                firstLoss = pinned.getLossEvidence();
                assertThat(pinned.getStopEvidence()).isNull();
                authority.assertHeld(fixture.session.workspace(), runtimeSession);
                assertThat(fixture.executions.findByExecutionCallId(receipt.getExecutionCallId()).getState())
                        .isEqualTo(ToolExecutionRecord.State.ABANDONED);
            }
            jdbc.update("DELETE FROM ma_workspace_access WHERE tenant_id = ?", fixture.tenant);
            jdbc.update("UPDATE ma_session SET status = 'DELETED', deleted_at = 2 WHERE session_id = ?",
                    fixture.session.sessionId());
            jdbc.update("UPDATE ma_workspace SET storage_id = 'changed', state = 'REMOVED' WHERE tenant_id = ?",
                    fixture.tenant);
            var noMounts = new WorkspaceRuntimeResolver(store, authority, new ManagedAgentProperties());
            try (var local = LocalRebootTestSupport.provisioner(List.of("must-not-run"), state, http, true);
                    var restored = new RuntimeBrokerService(id -> { throw new AssertionError("Current authorization was consulted"); },
                            new WorkspaceRuntimeProvisioner(local, noMounts, authority),
                            new WorkspaceRuntimeTransport(http, noMounts, authority, fixture.bindings, fixture.sessions),
                            fixture.bindings, fixture.sessions, fixture.executions, "restored", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
                var released = restored.recoverBinding(original.getBindingId(), original.getGeneration()).toCompletableFuture()
                        .get(10, TimeUnit.SECONDS);
                assertThat(released.getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
                assertThat(released.getLossEvidence()).isEqualTo(firstLoss);
                assertThat(released.getStopEvidence().source()).isEqualTo("trusted-host-reboot");
                assertThat(fixture.sessions.countActiveByBinding(original.getBindingId(), original.getGeneration())).isZero();
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE binding_id = ? AND execution_storage_id IS NOT NULL",
                        Long.class, original.getBindingId())).isZero();
                assertThat(fixture.bindings.findActive(original.getRequest())).isNull();
                assertThat(worker.isAlive()).isFalse();
                try (var records = Files.list(state)) {
                    assertThat(records.filter(path -> path.toString().endsWith(".json")).count()).isEqualTo(1);
                }
            }
        } finally {
            if (worker != null && worker.isAlive()) {
                worker.destroyForcibly();
                worker.onExit().get(5, TimeUnit.SECONDS);
            }
        }
    }
}
