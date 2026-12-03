package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.ManagedHookRecordContractTest;
import com.alibaba.qwen.code.managedagent.PublicationJournalFixture;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceLifecycleStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ツールプロファイル（tool profile）ごとのセッション・ライフサイクル操作（CLOSE / DELETE）の単体テスト。
// ツールプロファイルは、セッションが使えるツール群の種類（例: hosted-workspace-shell/1 = シェル、mcp/1 = MCP、files、external-files）。
// ライフサイクルには 2 つのプロトコル版がある:
//   v1: 旧方式。external-files など一部プロファイルで継続使用。
//   v2: 新方式。受付（admission）→ 担当（claim）→ ドレイン（DRAINING: 新規作業停止）→ 副作用の復元（recoverEffects）→
//       資源の確定確認（verifyResources / verifyPublications）→ 完了（completeOperation）の順で進む。
// 主な検証観点:
// - 担当者が交代（takeover）したとき、古い担当者の権限（authority = 操作 ID + claim 世代）では何もできないこと。
// - 書き込み者（writer）のリースが受付をまたいで 1 回だけ引き継がれ、期限切れの writer を勝手に復活させないこと。
// - シェルの実行結果（出力キャプチャ・公開・バックグラウンドシェル）の証跡が揃っていない限り CLOSE を完了させないこと。
// H2 版の Fixture を使う。WorkspaceProfileLifecycleMySqlIT がこのクラスを継承し、同じテストを MySQL で再実行する。
class WorkspaceProfileLifecycleTest {
    // 【補足】テスト用の DB・ストア一式。MySQL 版サブクラスがオーバーライドする（Java のメソッドのオーバーライドによる差し替え）。
    WorkspaceLifecycleStoreTest.Fixture fixture() {
        return new WorkspaceLifecycleStoreTest.Fixture();
    }

    // 【補足】セッションのツールプロファイルを設定し、v2 プロトコルでライフサイクル操作を受付け、"server-1" として担当（claim）する補助メソッド。
    // 戻り値の OperationRecord には claimGeneration（担当世代）や leaseOwner（担当者名）が入っている。
    OperationRecord admit(WorkspaceLifecycleStoreTest.Fixture f, String profile, OperationKind kind) {
        f.jdbc.update("UPDATE ma_session SET tool_profile = ?", profile);
        String id = f.transactions.execute(ignored -> f.store.beginWorkspaceLifecycle("tenant", f.session, kind,
                "owner", "a".repeat(64), "operation", "digest", true, 2).operation().operationId());
        return f.transactions.execute(ignored -> f.store.claimOperation("tenant", f.session, id, "server-1", Duration.ofSeconds(30)).orElseThrow());
    }

    // 【補足】シェルプロファイルの v3 / v4 が「公開シェル」でライフサイクル v2 を使うこと、廃止済みの shell/2 は拒否（プロトコル 0）されることを確認する。
    @Test
    void loopShellRevisionsArePublicShellOnLifecycleV2() {
        assertThat(WorkspaceToolProfiles.isPublicShell(WorkspaceToolProfiles.SHELL_V3)).isTrue();
        assertThat(WorkspaceToolProfiles.lifecycleProtocol(WorkspaceToolProfiles.SHELL_V3)).isEqualTo(2);
        assertThat(WorkspaceToolProfiles.isPublicShell(WorkspaceToolProfiles.SHELL_V4)).isTrue();
        assertThat(WorkspaceToolProfiles.lifecycleProtocol(WorkspaceToolProfiles.SHELL_V4)).isEqualTo(2);
        // The retired shell/2 stays refused by the canonical vocabulary.
        // 廃止済みの shell/2 は引き続き正規の語彙で拒否する。
        assertThat(WorkspaceToolProfiles.isPublicShell("hosted-workspace-shell/2")).isFalse();
        assertThat(WorkspaceToolProfiles.lifecycleProtocol("hosted-workspace-shell/2")).isEqualTo(0);
    }

    @ParameterizedTest
    // D3: FILES joins the v2 settlement witnesses — its verifyResources branch
    // settles like MCP (no Shell capture/publication/monitor).
    // D3。v2 の確定の検証に FILES を加える。verifyResources の分岐は MCP と同様に確定し、Shell
    // のキャプチャ・公開・監視は使わない。
    @ValueSource(strings = {WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.SHELL_V3,
            WorkspaceToolProfiles.SHELL_V4, WorkspaceToolProfiles.MCP, WorkspaceToolProfiles.FILES})
    // 【補足】資源（副作用）が何もないセッションの DELETE が、各プロファイルで v2 の手順どおりに一括完了することを確認する。
    // 受付後は head が DRAINING、完了後はセッションが DELETED かつ retired_at（非公開の退役記録）付き、ワークスペースは ACTIVE のまま。
    void closesWithoutResourcesAndDeletesAtomicallyWithPrivateRetirement(String profile) {
        var f = fixture();
        var op = admit(f, profile, OperationKind.DELETE);
        assertThat(op.lifecycleProtocolVersion()).isEqualTo(2);
        var receipt = f.transactions.execute(ignored -> f.lifecycle.recoverEffects(op));
        assertThat(receipt.path("protocolVersion").asInt()).isEqualTo(2);
        assertThat(receipt.path("effects").size()).isZero();
        assertThat(f.jdbc.queryForObject("SELECT phase FROM ma_session_head", String.class)).isEqualTo("DRAINING");
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.verifyResources(op));
        assertThat(f.transactions.<Boolean>execute(ignored -> f.store.completeOperation("tenant", f.session, op.operationId(),
                op.leaseOwner(), op.claimGeneration(), true))).isTrue();
        assertThat(f.store.requireSession("tenant", f.session).status()).isEqualTo("DELETED");
        assertThat(f.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL", Integer.class)).isEqualTo(1);
        assertThat(f.jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
    }

    // 【補足】DRAINING 中に担当者が server-2 に交代した後、現在の担当権限（current）でのみ
    // ハーネス復旧と後片付け用 writer の取得ができることを検証する。権限なし（null）や古い権限（first）は拒否され、
    // フック受付は DRAINING 中なので現在の権限でも拒否される。取得した後片付け用 writer も、権限なしでは更新（renew）できない。
    @Test
    void drainingTakeoverAllowsOnlyTheCurrentCleanupWriterAndBrokerClaim() {
        var f = fixture();
        var first = admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(first));
        f.jdbc.update("UPDATE ma_operation SET claim_until = 946684800000 WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')");
        var next = f.transactions.execute(ignored -> f.store.claimOperation("tenant", f.session, first.operationId(),
                "server-2", Duration.ofSeconds(30)).orElseThrow());
        var current = WorkspaceLifecycleStore.authority(next);
        assertThat(f.bindings.requireHarnessRecovery(f.scope(), f.session, current)).isTrue();
        assertThatThrownBy(() -> f.bindings.requireHarnessRecovery(f.scope(), f.session, null)).hasMessageContaining("closed");
        assertThatThrownBy(() -> f.bindings.requireHarnessRecovery(f.scope(), f.session, WorkspaceLifecycleStore.authority(first))).hasMessageContaining("closed");
        assertThatThrownBy(() -> f.bindings.requireHookAdmission(f.scope(), f.session, current)).hasMessageContaining("closed");
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        var request = new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "cleanup", 60_000L);
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32), request)))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32), request,
                WorkspaceLifecycleStore.authority(first)))).isInstanceOf(ManagedAgentException.class);
        var writer = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32), request, current));
        assertThat(writer.writerGeneration()).isPositive();
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, "w".repeat(32),
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "cleanup", writer.writerGeneration(), 60_000L))))
                .isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】受付時に生きている writer（常駐プロセスの書き込み権）を、ライフサイクル処理へ 1 回だけ引き継ぐ（handoff）ことを検証する。
    // 1. リース 1 秒の writer を取得してから受付すると、リース期限が 30 秒以上延長されて保持される（処理中に失効させないため）。
    // 2. 権限なしの renew は workspace_lifecycle_claim_fenced で拒否される（通常の書き込みはもう不可）。
    // 3. 同じ受付の再送（replay）ではリースを再延長しない。
    // 4. 操作の権限（authority）を付ければ同じ世代のまま renew でき、ライフサイクル認可も通る。
    // CsvSource の文字列 "CLOSE" は JUnit が自動で enum OperationKind に変換する。
    @ParameterizedTest
    @CsvSource({"hosted-workspace-shell/1,CLOSE", "hosted-workspace-shell/1,DELETE",
            "hosted-workspace-mcp/1,CLOSE", "hosted-workspace-mcp/1,DELETE"})
    void initialAdmissionPreservesTheLiveWriterForOneHandoff(String profile, OperationKind kind) {
        var f = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        String token = "w".repeat(32);
        var writer = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "resident", 1000L)));
        long original = writer.leaseUntil();
        var operation = admit(f, profile, kind);
        long retained = f.jdbc.queryForObject("SELECT writer_lease_until FROM ma_session_head", Long.class);
        assertThat(retained).isGreaterThan(original + 30_000);
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "resident", writer.writerGeneration(), 60_000L))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced"));
        var replay = f.transactions.execute(ignored -> f.store.beginWorkspaceLifecycle("tenant", f.session, kind,
                "owner", "a".repeat(64), "operation", "digest", true, 2));
        assertThat(replay.replayed()).isTrue();
        assertThat(f.jdbc.queryForObject("SELECT writer_lease_until FROM ma_session_head", Long.class)).isEqualTo(retained);
        org.awaitility.Awaitility.await().atMost(Duration.ofSeconds(3)).until(() ->
                f.jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class) > original);
        var authority = WorkspaceLifecycleStore.authority(operation);
        var renewed = f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "resident", writer.writerGeneration(), 60_000L), authority));
        assertThat(renewed.writerGeneration()).isEqualTo(writer.writerGeneration());
        assertThat(renewed.journalRevision()).isEqualTo(writer.journalRevision());
        f.transactions.executeWithoutResult(ignored -> journal.authorizeLifecycle("tenant", f.session, token,
                new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "resident", writer.writerGeneration(),
                        kind.name().toLowerCase(java.util.Locale.ROOT)), authority));
    }

    // 【補足】すでにリース切れ（writer_lease_until = 0）の writer は、受付時に延長されない（死んだ writer を復活させない）ことを v1 / v2 両方で確認する。
    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void admissionNeverRevivesAnExpiredWriter(int protocol) {
        var f = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "expired", 60_000L)));
        f.jdbc.update("UPDATE ma_session_head SET writer_lease_until = 0");
        // D3: ordinary files is v2 now; external-files keeps the v1 witness.
        // D3。通常の files は現在 v2 であり、v1 の検証には external-files を引き続き使う。
        f.jdbc.update("UPDATE ma_session SET tool_profile = ?", protocol == 2 ? WorkspaceToolProfiles.SHELL : WorkspaceToolProfiles.EXTERNAL_FILES);
        f.transactions.execute(ignored -> f.store.beginWorkspaceLifecycle("tenant", f.session, OperationKind.CLOSE,
                "owner", "a".repeat(64), "close", "digest", true, protocol));
        assertThat(f.jdbc.queryForObject("SELECT writer_lease_until FROM ma_session_head", Long.class)).isZero();
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.MCP})
    // 【補足】受付時のリース延長（handoff）は 1 回限りで、その後の担当更新（renewLifecycleOperation）や担当者交代（claimOperation）で
    // 再び延長されないことを確認する。何度も延長されると、死んだ writer が無期限に居座ってしまう。
    void newClaimsNeverRefreshTheAdmissionHandoff(String profile) {
        var f = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "resident", 1000L)));
        var first = admit(f, profile, OperationKind.CLOSE);
        long retained = f.jdbc.queryForObject("SELECT writer_lease_until FROM ma_session_head", Long.class);
        f.transactions.execute(ignored -> f.store.renewLifecycleOperation("tenant", f.session, first.operationId(),
                first.leaseOwner(), first.claimGeneration(), Duration.ofSeconds(30)));
        f.jdbc.update("UPDATE ma_operation SET claim_until = 0");
        f.transactions.execute(ignored -> f.store.claimOperation("tenant", f.session, first.operationId(),
                "next-server", Duration.ofSeconds(30)).orElseThrow());
        assertThat(f.jdbc.queryForObject("SELECT writer_lease_until FROM ma_session_head", Long.class)).isEqualTo(retained);
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.MCP})
    // 【補足】リース切れの常駐 writer を更新できる条件を細かく検証する。
    // 1. 受付直後（資源フェーズ前）は、操作の権限があってもリース切れ writer の renew は writer_conflict で拒否。
    // 2. 副作用を復元して資源フェーズに入り、担当者が server-2 に交代した後は、権限なし・古い権限での renew は claim_fenced で拒否。
    // 3. 現在の担当権限なら同じ世代のまま renew でき、writer は生存扱いになる。
    // 4. 再びリース切れにして別トークンで acquire すると世代が上がり、元の writer の renew は writer_conflict で拒否される。
    void expiredResidentWriterRenewsOnlyUnderTheCurrentResourceClaim(String profile) {
        var f = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        String token = "w".repeat(32);
        var writer = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "resident", 60_000L)));
        var first = admit(f, profile, OperationKind.DELETE);
        var renew = new ManagedSessionStoreModels.RenewWriterRequest("workspace", "resident", writer.writerGeneration(), 60_000L);
        f.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?",
                java.sql.Timestamp.from(java.time.Instant.parse("2000-01-01T00:00:00Z")));
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                renew, WorkspaceLifecycleStore.authority(first))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(first));
        f.jdbc.update("UPDATE ma_operation SET claim_until = 946684800000 WHERE operation_kind IN ('CLOSE', 'ARCHIVE', 'DELETE')");
        var current = f.transactions.execute(ignored -> f.store.claimOperation("tenant", f.session, first.operationId(),
                "server-2", Duration.ofSeconds(30)).orElseThrow());
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token, renew)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced"));
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                renew, WorkspaceLifecycleStore.authority(first))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced"));
        var renewed = f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                renew, WorkspaceLifecycleStore.authority(current)));
        assertThat(renewed.writerGeneration()).isEqualTo(writer.writerGeneration());
        assertThat(journal.hasLiveWriter("tenant", f.session)).isTrue();
        f.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?",
                java.sql.Timestamp.from(java.time.Instant.parse("2000-01-01T00:00:00Z")));
        var replacement = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "r".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "recovery", 60_000L),
                WorkspaceLifecycleStore.authority(current)));
        assertThat(replacement.writerGeneration()).isGreaterThan(writer.writerGeneration());
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                renew, WorkspaceLifecycleStore.authority(current))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
    }

    // 【補足】v1 プロトコルのドレイン経路では、権限付きでもリース切れの writer を更新できない（writer_conflict）ことを確認する。
    @Test
    void externalFilesV1DrainingStillRejectsAnExpiredWriter() {
        var f = fixture();
        // D3: ordinary files moved to v2; external-files keeps the v1 draining
        // path, so the expired-writer witness rides external-files now.
        // D3。通常の files は v2 に移行したが external-files は v1 のドレイン経路を維持するため、
        // 失効した書き込み主体の検証には現在 external-files を使う。
        f.jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.EXTERNAL_FILES);
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        var writer = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, "w".repeat(32),
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "resident", 60_000L)));
        String id = f.transactions.execute(ignored -> f.store.beginWorkspaceLifecycle("tenant", f.session, OperationKind.CLOSE,
                "owner", "a".repeat(64), "close", "digest", true, 1).operation().operationId());
        var operation = f.transactions.execute(ignored -> f.store.claimOperation("tenant", f.session, id,
                "server-1", Duration.ofSeconds(30)).orElseThrow());
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(operation));
        f.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?",
                java.sql.Timestamp.from(java.time.Instant.parse("2000-01-01T00:00:00Z")));
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, "w".repeat(32),
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "resident", writer.writerGeneration(), 60_000L),
                WorkspaceLifecycleStore.authority(operation))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.MCP})
    // 【補足】元の writer を封印（seal）した後、後片付け用 writer を取り直せるのは現在の担当権限を持つ場合だけであることを検証する。
    // 権限なし・世代違いの権限（claimGeneration + 1）は拒否。取り直した writer は世代 +1・ジャーナルリビジョンは同じ。
    // 封印済みの元 writer の renew は writer_conflict、権限なしでの新 writer の renew も拒否される。
    void sealedCleanupWriterCanBeReacquiredOnlyWithTheCurrentResourceClaim(String profile) {
        var f = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        String token = "w".repeat(32);
        var original = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "original", 60_000L)));
        var operation = admit(f, profile, OperationKind.DELETE);
        f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(operation));
        var authority = WorkspaceLifecycleStore.authority(operation);
        f.transactions.execute(ignored -> journal.sealWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.SealWriterRequest("workspace", "original", original.writerGeneration()), authority));
        var recovery = new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "cleanup", 60_000L);
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, token, recovery)))
                .isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, token, recovery,
                new RuntimeLifecycleAuthority(operation.operationId(), operation.claimGeneration() + 1))))
                .isInstanceOf(ManagedAgentException.class);
        var next = f.transactions.execute(ignored -> journal.acquireWriter("tenant", f.session, token, recovery, authority));
        assertThat(next.writerGeneration()).isEqualTo(original.writerGeneration() + 1);
        assertThat(next.journalRevision()).isEqualTo(original.journalRevision());
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "original", original.writerGeneration(), 60_000L), authority)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.renewWriter("tenant", f.session, token,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", "cleanup", next.writerGeneration(), 60_000L))))
                .isInstanceOf(ManagedAgentException.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {WorkspaceToolProfiles.SHELL, WorkspaceToolProfiles.MCP})
    // 【補足】新しい実行機能の設定スイッチがオフ（既定の ManagedAgentProperties）のストアでも、後片付けのための CLOSE 受付は
    // v2 で行え、同じ冪等キーでの再受付は同じ操作 ID を返すことを確認する（機能オフで既存セッションを閉じられなくなるのを防ぐ）。
    void cleanupAdmissionDoesNotRequireTheNewExecutionSwitch(String profile) {
        var f = fixture();
        f.jdbc.update("UPDATE ma_session SET tool_profile = ?", profile);
        var disabled = new ManagedAgentProperties();
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(f.jdbc, f.json, Clock.systemUTC(), ignored -> {}, new JdbcManagedWorkspaceRegistry(f.jdbc), disabled, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var admission = f.transactions.execute(ignored -> store.beginWorkspaceLifecycle("tenant", f.session, OperationKind.CLOSE,
                "owner", "a".repeat(64), "cleanup", "digest", true, 2));
        assertThat(admission.operation().lifecycleProtocolVersion()).isEqualTo(2);
        assertThat(f.transactions.execute(ignored -> store.beginWorkspaceLifecycle("tenant", f.session, OperationKind.CLOSE,
                "owner", "a".repeat(64), "cleanup", "digest", false, 2)).operation().operationId()).isEqualTo(admission.operation().operationId());
    }

    // 【補足】準備済み（prepared）のまま結果不明のツール実行がある場合、recoverEffects は副作用を「でっち上げず」null を返し、
    // requireSettledExecutions は workspace_close_execution_unsettled で拒否し、セッションを退役させないことを確認する。
    // 外部に影響したか分からない実行を「無かったこと」にすると、業務上の副作用を取りこぼすため。
    @Test
    void cannotInventNeverInitializedOrClearAnUnknownBusinessEffect() {
        var f = fixture();
        var binding = f.bindings.findOrCreate(new RuntimeProvisionRequest(f.scope(), f.session));
        var ledger = new JdbcToolExecutionRepository(f.jdbc.getDataSource());
        ledger.findOrCreate(ToolExecutionRecord.prepared("call-1", "call-1", binding.getBindingId(), binding.getGeneration(),
                f.session, "original-owner", "turn-1", "tool-1", "a".repeat(64), Map.of("sessionId", "original-owner", "promptId", "turn-1", "callId", "tool-1", "argsDigest", "a".repeat(64))));
        var op = admit(f, WorkspaceToolProfiles.MCP, OperationKind.DELETE);
        assertThat(f.transactions.<com.fasterxml.jackson.databind.JsonNode>execute(ignored -> f.lifecycle.recoverEffects(op))).isNull();
        assertThatThrownBy(() -> f.transactions.executeWithoutResult(ignored -> f.lifecycle.requireSettledExecutions(op)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_close_execution_unsettled"));
        assertThat(f.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL", Integer.class)).isZero();
    }

    // 【補足】実行自体は確定（success）していても、その出力の受領記録（output receipt）が無い場合は、シェルの資源確認が
    // workspace_lifecycle_resources_unsettled で拒否され、セッションは CLOSING のままであることを確認する。
    // DefaultListableBeanFactory は空の Spring コンテナで、オプショナルな依存（BeanProvider）が「未登録」の状態を作るために使う。
    @Test
    void aSettledExecutionWithoutItsOutputReceiptStillBlocksShellResources() {
        var f = fixture();
        var binding = f.bindings.findOrCreate(new RuntimeProvisionRequest(f.scope(), f.session));
        var ledger = new JdbcToolExecutionRepository(f.jdbc.getDataSource());
        var execution = ledger.findOrCreate(ToolExecutionRecord.prepared("call-1", "call-1", binding.getBindingId(), binding.getGeneration(),
                f.session, "original-owner", "turn-1", "tool-1", "a".repeat(64), Map.of("sessionId", "original-owner", "promptId", "turn-1", "callId", "tool-1", "argsDigest", "a".repeat(64))));
        ledger.settlePrepared(execution, Map.of("executionStatus", "success"), java.time.Instant.now());
        var operation = admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE);
        var beans = new org.springframework.beans.factory.support.DefaultListableBeanFactory();
        var verifier = new WorkspaceProfileLifecycleVerifier(f.jdbc, beans.getBeanProvider(ToolPublicationDataStore.class),
                beans.getBeanProvider(JdbcManagedToolResultStore.class));
        assertThatThrownBy(() -> f.transactions.executeWithoutResult(ignored -> verifier.verifyResources(operation,
                java.util.List.of(binding), WorkspaceToolProfiles.SHELL)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_resources_unsettled"));
        assertThat(f.store.requireSession("tenant", f.session).status()).isEqualTo("CLOSING");
    }

    @ParameterizedTest
    @ValueSource(strings = {"read_file", "write_file", "edit", "glob", "web_fetch", "wrong_digest", "wrong_runtime", "wrong_harness",
            "shell", "v3", "publication", "unreferenced", "corrupt", "unsettled"})
    // 【補足】シェルプロファイルで、ファイル系などのネイティブツール入力の証跡を確認するテスト。mode ごとの期待:
    // - read_file / write_file / edit / glob / web_fetch: 正しい証跡があれば verifyResources が成功する。
    // - wrong_digest（引数ダイジェスト不一致）、wrong_runtime / wrong_harness（入力資源の所属セッション違い）、
    //   shell（シェル実行自体はこの経路で確定できない）、v3（runtimeProtocol 3）、publication（公開 ID 付き）、
    //   unreferenced（資源が別状態）、corrupt（ハッシュ破損）、unsettled（実行未確定）は、いずれも拒否される。
    // 元の実行と結び付いていることが証明できない入力を「確定済み」と誤認しないための網羅テスト。
    void shellProfileNativeFileInputsRequireOriginalIdentityAndKnownSettlement(String mode) throws Exception {
        var f = fixture();
        var binding = f.bindings.findOrCreate(new RuntimeProvisionRequest(f.scope(), f.session));
        String tool = java.util.List.of("read_file", "write_file", "edit", "glob", "web_fetch").contains(mode) ? mode
                : "shell".equals(mode) ? "run_shell_command" : "read_file";
        Map<String, String> input = "web_fetch".equals(tool)
                ? Map.of("url", "https://example.com/docs", "prompt", "Summarize") : Map.of("file_path", "proof.txt");
        String payload = f.json.writeValueAsString(Map.of("toolName", tool, "input", input));
        String requestDigest = "sha256:" + ("wrong_digest".equals(mode) ? "a".repeat(64)
                : ToolPublicationContract.sha256(payload.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        var reference = new java.util.HashMap<String, Object>(Map.of("sessionId", "original-owner", "promptId", "turn-1",
                "callId", "tool-1", "argsDigest", requestDigest, "dispatchMode", "deferred"));
        if ("v3".equals(mode)) {
            reference.put("runtimeProtocol", 3);
        }
        if ("publication".equals(mode)) {
            reference.put("publicationId", "pub-1");
        }
        var ledger = new JdbcToolExecutionRepository(f.jdbc.getDataSource());
        var execution = ledger.findOrCreate(ToolExecutionRecord.prepared("call-1", "call-1", binding.getBindingId(), binding.getGeneration(),
                f.session, "original-owner", "turn-1", "tool-1", requestDigest, reference));
        if (!"unsettled".equals(mode)) {
            ledger.settlePrepared(execution, Map.of("executionStatus", "success"), java.time.Instant.now());
        }
        f.resource("native-input", "managed-tool-input", f.json.createObjectNode()
                .put("harnessSessionId", "wrong_harness".equals(mode) ? "other-session" : f.session)
                .put("runtimeSessionId", "wrong_runtime".equals(mode) ? "other-owner" : "original-owner")
                .put("payloadJson", payload));
        if ("unreferenced".equals(mode)) {
            f.jdbc.update("UPDATE ma_resource SET state = 'PUBLISHED'");
        }
        if ("corrupt".equals(mode)) {
            f.jdbc.update("UPDATE ma_resource SET sha256 = ?", "f".repeat(64));
        }
        var operation = admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE);
        var beans = new org.springframework.beans.factory.support.DefaultListableBeanFactory();
        var verifier = new WorkspaceProfileLifecycleVerifier(f.jdbc, beans.getBeanProvider(ToolPublicationDataStore.class),
                beans.getBeanProvider(JdbcManagedToolResultStore.class));
        Runnable verify = () -> f.transactions.executeWithoutResult(ignored -> verifier.verifyResources(operation,
                java.util.List.of(binding), WorkspaceToolProfiles.SHELL));
        if (java.util.List.of("read_file", "write_file", "edit", "glob", "web_fetch").contains(mode)) {
            verify.run();
        } else {
            assertThatThrownBy(verify::run).isInstanceOf(ManagedAgentException.class);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"not_started", "pre_dispatch_cancel"})
    // 【補足】ツール結果の公開（publication）枠を予約したが実行が始まらなかった（not_started / ディスパッチ前キャンセル）場合の CLOSE を検証する。
    // 1. PublicationJournalFixture で公開枠を予約し、実行を not_started で確定させ、ツール受領イベントを記録する。
    // 2. 公開側をまだ閉じていない間は verifyPublications / verifyResources とも拒否。
    // 3. close_not_started 要求で公開を NOT_STARTED に閉じると両方成功する。
    // 4. 出力キャプチャ行を FENCED・FINISHING・隔離（quarantined）・予期しない終端資源のいずれかに変えると拒否され、
    //    束縛情報（binding_json）が別ランタイムを指すように変えても拒否される。
    // 「確実に未使用」と証明できる公開だけを閉じてよい、という規則を固定する。
    void closesOnlyAuthoritativelyUnusedPublicationsForTheOriginalExecution(String status) {
        var f = fixture();
        var publication = PublicationJournalFixture.createSessionIsolated(f.jdbc.getDataSource());
        publication.reserve();
        var original = publication.executions.findByExecutionCallId("execution-1");
        if ("pre_dispatch_cancel".equals(status)) {
            publication.executions.requestCancel(original.getExecutionCallId(), original.getVersion());
        } else {
            var dispatched = publication.executions.claimDispatch("execution-1", "dispatcher", Duration.ofSeconds(30));
            var result = new java.util.HashMap<String, Object>();
            result.put("executionStatus", "not_started");
            result.put("capture", null);
            assertThat(publication.executions.compareAndSet(dispatched,
                    dispatched.withResult(result, 0, java.time.Instant.now()), "dispatcher", dispatched.getDispatchGeneration())).isNotNull();
        }
        var settled = publication.executions.findByExecutionCallId("execution-1");
        assertThat(settled.isSettled()).isTrue();
        assertThat(settled.getExecutionStatus()).isEqualTo("not_started");
        assertThat(settled.getDispatchGeneration()).isEqualTo("pre_dispatch_cancel".equals(status) ? 0 : 1);
        var envelope = f.json.createObjectNode().put("executionStatus", settled.getExecutionStatus()).putNull("capture");
        envelope.putArray("responseParts");
        var outcome = f.json.createObjectNode().put("schemaVersion", 1).put("decision", "blocked").putNull("manifestRef");
        outcome.set("envelope", envelope);
        var outcomeRef = PublicationJournalFixture.ref("unused-outcome", "managed-tool-outcome", outcome);
        var receipt = f.json.createObjectNode().put("executionCallId", "execution-1")
                .put("historyRevision", publication.sequence + 1).putNull("resultRef");
        receipt.set("toolOutcomeRef", outcomeRef);
        receipt.putArray("resources");
        var event = PublicationJournalFixture.eventNode(publication.sequence + 1, "tool.receipt", receipt, publication.binding.path("sessionKey"), 1);
        publication.append("recordToolResult", publication.event(publication.sequence + 1, "tool.receipt", receipt)
                + PublicationJournalFixture.COMMIT_MARKER, 1, java.util.List.of(PublicationJournalFixture.resource(outcomeRef, outcome)), null);
        var results = new JdbcManagedToolResultStore(f.jdbc, publication.manager, f.store);
        results.captureEvents("tenant-1", "workspace-1", "session-1", publication.revision, java.util.List.of(event));
        var beans = new org.springframework.beans.factory.support.DefaultListableBeanFactory();
        beans.registerSingleton("results", results);
        var verifier = new WorkspaceProfileLifecycleVerifier(f.jdbc, beans.getBeanProvider(ToolPublicationDataStore.class),
                beans.getBeanProvider(JdbcManagedToolResultStore.class));
        var operation = new OperationRecord("tenant-1", "session-1", "close", OperationKind.CLOSE,
                "digest", "RUNNING", "ACCEPTED", "PENDING", "ACTIVE", null, "server", 1, 1, null, 2);
        Runnable verifyPublications = () -> f.transactions.executeWithoutResult(ignored -> verifier.verifyPublications(operation));
        Runnable verifyResources = () -> f.transactions.executeWithoutResult(ignored -> verifier.verifyResources(operation,
                java.util.List.of(publication.bindings.findById("binding-1")), WorkspaceToolProfiles.SHELL));
        assertThatThrownBy(verifyPublications::run).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(verifyResources::run).isInstanceOf(ManagedAgentException.class);
        assertThat(publication.store.apply(publication.request("close_not_started"), PublicationJournalFixture.WRITER_TOKEN, null)
                .path("state").asText()).isEqualTo("NOT_STARTED");
        assertThat(f.jdbc.queryForObject("SELECT producer_phase FROM ma_output_capture WHERE tenant_id = ?", String.class, "tenant-1")).isEqualTo("OPEN");
        verifyPublications.run();
        verifyResources.run();
        for (String mutation : java.util.List.of("state = 'FENCED'", "producer_phase = 'FINISHING'", "is_quarantined = TRUE", "terminal_resource_id = 'unexpected'")) {
            f.jdbc.update("UPDATE ma_output_capture SET " + mutation + " WHERE tenant_id = ?", "tenant-1");
            assertThatThrownBy(verifyPublications::run).isInstanceOf(ManagedAgentException.class);
            assertThatThrownBy(verifyResources::run).isInstanceOf(ManagedAgentException.class);
            f.jdbc.update("UPDATE ma_output_capture SET state = 'NOT_STARTED', producer_phase = 'OPEN', is_quarantined = FALSE, terminal_resource_id = NULL WHERE tenant_id = ?", "tenant-1");
        }
        var conflicting = publication.binding.deepCopy().put("runtimeBindingId", "other-binding");
        f.jdbc.update("UPDATE ma_output_capture SET binding_json = ?, binding_digest = ? WHERE tenant_id = ?",
                conflicting.toString(), ToolPublicationContract.bindingDigest(conflicting), "tenant-1");
        assertThatThrownBy(verifyPublications::run).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(verifyResources::run).isInstanceOf(ManagedAgentException.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"complete", "capture_failed", "wrong_identity", "missing_seal", "open", "receipt", "publication",
            "deferred_v3", "deferred_v3_input", "wrong_digest", "missing_input_digest", "invalid_input_digest"})
    // 【補足】フォアグラウンドのシェル実行の出力キャプチャ（stdout 等の記録）について、公開済みの証跡を検証するテスト。
    // complete / capture_failed / publication / deferred_v3 系は正常に確認でき、その後マニフェスト資源のハッシュを壊すと拒否、
    // 戻すと成功、削除すると拒否されることを確認する。wrong_identity・missing_seal（封印資源なし）・open（キャプチャ未完了）・
    // receipt・wrong_digest・missing/invalid_input_digest は最初から拒否される。
    // legacy は旧来の deferred 方式（runtimeProtocol 3）で、入力ダイジェストの有無・正しさも検証対象になる。
    void verifiesPublishedForegroundCaptureAndRejectsMissingOrChangedEvidence(String mode) throws Exception {
        boolean captureFailed = "capture_failed".equals(mode);
        boolean publication = "publication".equals(mode);
        boolean legacy = !publication && !mode.startsWith("deferred_v3");
        var f = fixture();
        var binding = f.bindings.findOrCreate(new RuntimeProvisionRequest(f.scope(), f.session));
        var ledger = new JdbcToolExecutionRepository(f.jdbc.getDataSource());
        var reference = new java.util.HashMap<String, Object>(Map.of("sessionId", "original-owner", "promptId", "turn-1", "callId", "runtime-call", "argsDigest", "sha256:" + "a".repeat(64)));
        reference.put("dispatchMode", legacy ? "deferred" : "deferred_v3");
        if (legacy) {
            reference.put("runtimeProtocol", 3);
            if (!"missing_input_digest".equals(mode)) {
                reference.put("inputDigest", "invalid_input_digest".equals(mode) ? "invalid" : "b".repeat(64));
            }
        } else {
            reference.put("payloadDigest", "sha256:" + "c".repeat(64));
            if ("deferred_v3_input".equals(mode)) {
                reference.put("inputDigest", "b".repeat(64));
            }
        }
        if (publication) {
            reference.put("publicationId", "pub-1");
        }
        ledger.findOrCreate(ToolExecutionRecord.prepared("call-1", "call-1", binding.getBindingId(), binding.getGeneration(),
                f.session, "original-owner", "turn-1", "runtime-call", "sha256:" + (legacy ? "a" : "c").repeat(64),
                reference));
        var execution = ledger.claimDispatch("call-1", "dispatcher", Duration.ofSeconds(30));
        ledger.compareAndSet(execution, execution.withResult(Map.of("executionStatus", "success"), 0, java.time.Instant.now()),
                "dispatcher", execution.getDispatchGeneration());
        var manifest = f.json.createObjectNode().put("toolResult", "managed-tool-result/1").put("type", "manifest")
                .put("tenantId", "tenant").put("sessionId", f.session).put("turnId", "turn-1").put("executionCallId", "call-1")
                .put("callId", "runtime-call").put("invocationDigest", legacy && !"wrong_digest".equals(mode) ? "b".repeat(64) : "sha256:" + "a".repeat(64)).put("bindingGeneration", "1")
                .put("captureId", "capture-1").put("revision", 1).put("executionStatus", "success")
                .put("captureScope", "process_pipes").put("capturePolicy", "complete_required")
                .put("captureStatus", captureFailed ? "unavailable" : "complete")
                .put("captureReason", captureFailed ? "storage_failed" : null).put("upstreamTruncated", false)
                .put("exitCode", 0).putNull("signal");
        var contents = manifest.putArray("contents");
        for (String stream : java.util.List.of("stdout", "stderr")) {
            String segmentId = ToolPublicationContract.sha256(f.json.writeValueAsBytes(java.util.List.of("capture-1", stream, 0)));
            var ref = f.resource(segmentId, "managed-tool-result-content", f.json.getNodeFactory().textNode("real output"));
            var content = contents.addObject().put("streamId", stream).put("role", stream).put("mimeType", "application/octet-stream")
                    .put("state", captureFailed ? "incomplete" : "sealed").put("byteLength", captureFailed ? 0 : ref.path("byteLength").asLong())
                    .put("digest", captureFailed ? ToolPublicationContract.sha256(new byte[0]) : ref.path("digest").asText());
            content.putArray("missingRanges");
            var pages = content.putObject("body").putArray("pages");
            if (!captureFailed) {
                var page = f.json.createObjectNode().put("toolResult", "managed-tool-result/1").put("type", "page")
                        .put("captureId", "capture-1").put("streamId", stream).put("firstOrdinal", 0).put("offset", 0);
                page.putArray("segments").addObject().put("byteLength", ref.path("byteLength").asLong()).put("digest", ref.path("digest").asText());
                var pageRef = f.resource(stream + "-page", "managed-tool-result-page", page);
                pages.addObject().put("segmentCount", 1).put("byteLength", ref.path("byteLength").asLong()).set("ref", pageRef);
                String sealId = ToolPublicationContract.sha256(f.json.writeValueAsBytes(java.util.List.of("capture-1", stream, "seal")));
                f.resource(sealId, "managed-tool-result-content", f.json.createObjectNode().put("segmentCount", 1)
                        .put("byteLength", ref.path("byteLength").asLong()).put("digest", ref.path("digest").asText()));
            }
        }
        if ("open".equals(mode)) {
            ((com.fasterxml.jackson.databind.node.ObjectNode) contents.get(0)).put("state", "open");
            manifest.put("captureStatus", "pending").putNull("captureReason");
        }
        ToolPublicationContract.parseToolResult("manifest", f.json.writeValueAsBytes(manifest), 64 * 1024);
        var manifestRef = f.resource("manifest", "managed-tool-result-manifest", manifest);
        f.jdbc.update("UPDATE ma_resource SET state = 'PUBLISHED' WHERE resource_id <> 'outcome'");
        boolean committed = !captureFailed && !"open".equals(mode);
        var outcome = f.json.createObjectNode().put("version", 1).put("decision", committed ? "committed" : "blocked");
        var identity = outcome.putObject("identity");
        for (String field : java.util.List.of("tenantId", "sessionId", "turnId", "executionCallId", "callId", "invocationDigest", "bindingGeneration", "captureId", "revision")) {
            identity.set(field, manifest.path(field));
        }
        if ("wrong_identity".equals(mode)) {
            identity.put("bindingGeneration", "2");
        }
        var envelope = outcome.putObject("envelope").put("executionStatus", "success");
        envelope.putArray("responseParts");
        envelope.putObject("capture").put("captureStatus", "open".equals(mode) ? "partial" : manifest.path("captureStatus").asText())
                .put("captureReason", committed ? null : "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", committed ? "committed" : "blocked").set("manifest", manifestRef);
        ToolPublicationContract.parseToolResult("result", f.json.writeValueAsBytes(envelope), 64 * 1024);
        var outcomeRef = f.resource("outcome", "managed-tool-outcome", outcome);
        var event = f.json.createObjectNode().put("kind", "tool.receipt").put("sequence", 1);
        event.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", f.session);
        var payload = event.putObject("payload").put("executionCallId", "call-1");
        payload.set("toolOutcomeRef", outcomeRef);
        payload.set("resultRef", !committed || "receipt".equals(mode) ? f.json.nullNode() : manifestRef);
        payload.putArray("resources").add(manifestRef);
        byte[] bytes = f.json.writeValueAsBytes(f.json.createObjectNode().put("subtype", "managed_session_event_v1").set("managedSession", event));
        f.jdbc.update("INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision, command_ref, transaction_id, operation, command_id, content_digest, first_sequence, last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes, byte_length, record_digest, gmt_create) VALUES ('tenant', 'workspace', ?, 1, ?, 'receipt', 'recordToolResult', 'call-1', ?, 1, 1, 1, 1, 'writer', ?, 0, 'identity', ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ")",
                f.session, ManagedIdentityRefs.commandRef("recordToolResult", "call-1"), "c".repeat(64), "c".repeat(64), bytes, bytes.length, ToolPublicationContract.sha256(bytes));
        var beans = new org.springframework.beans.factory.support.DefaultListableBeanFactory();
        var results = new JdbcManagedToolResultStore(f.jdbc, new org.springframework.jdbc.datasource.DataSourceTransactionManager(f.jdbc.getDataSource()), f.store);
        results.captureEvents("tenant", "workspace", f.session, 1, java.util.List.of(event));
        beans.registerSingleton("results", results);
        var verifier = new WorkspaceProfileLifecycleVerifier(f.jdbc, beans.getBeanProvider(ToolPublicationDataStore.class),
                beans.getBeanProvider(JdbcManagedToolResultStore.class));
        var operation = admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE);
        Runnable verify = () -> f.transactions.executeWithoutResult(ignored -> verifier.verifyResources(operation, java.util.List.of(binding), WorkspaceToolProfiles.SHELL));
        if (publication) {
            f.jdbc.update("INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id, publication_id, execution_call_id,"
                    + " capture_id, binding_json, binding_digest, token_hash, state, capture_bytes, producer_bytes, admission_bytes, producer_phase,"
                    + " admission_resource_id, receipt_sequence, receipt_revision) VALUES (?, 'tenant', 'workspace', ?, 'pub-1', ?, 'capture-1', '{}', ?, ?,"
                    + " 'READY', 1024, 1024, 1024, 'REFERENCED', 'outcome', 1, 1)",
                    ManagedIdentityRefs.publicationScopeRef("tenant", "workspace", f.session), f.session, "call-1", "b".repeat(64), "h".repeat(64));
            f.jdbc.update("UPDATE ma_resource SET storage_kind = 'TOOL_PUBLICATION', inline_bytes = NULL WHERE resource_id = 'outcome'");
            assertThatThrownBy(() -> verifier.verifyPublications(operation)).isInstanceOf(ManagedAgentException.class);
            verify.run();
            f.jdbc.update("UPDATE ma_output_capture SET is_quarantined = TRUE WHERE publication_id = 'pub-1'");
            assertThatThrownBy(verify::run).isInstanceOf(ManagedAgentException.class);
            return;
        }
        if ("missing_seal".equals(mode)) {
            String sealId = ToolPublicationContract.sha256(f.json.writeValueAsBytes(java.util.List.of("capture-1", "stdout", "seal")));
            f.jdbc.update("DELETE FROM ma_resource WHERE resource_id = ?", sealId);
        }
        if (java.util.List.of("wrong_identity", "missing_seal", "open", "receipt", "wrong_digest", "missing_input_digest", "invalid_input_digest").contains(mode)) {
            assertThatThrownBy(verify::run).isInstanceOf(ManagedAgentException.class);
            return;
        }
        verify.run();
        f.jdbc.update("UPDATE ma_resource SET sha256 = ? WHERE resource_id = 'manifest'", "0".repeat(64));
        assertThatThrownBy(verify::run).isInstanceOf(ManagedAgentException.class);
        f.jdbc.update("UPDATE ma_resource SET sha256 = ? WHERE resource_id = 'manifest'", manifestRef.path("digest").asText());
        verify.run();
        f.jdbc.update("DELETE FROM ma_resource WHERE resource_id = 'manifest'");
        assertThatThrownBy(verify::run).isInstanceOf(ManagedAgentException.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"exited", "signalled", "stop_requested", "capture_failed", "publication"})
    // 【補足】バックグラウンドシェル（child_run レコード）の終了証跡を検証する。正常終了・シグナル終了・停止要求・キャプチャ失敗・公開の
    // 各パターンで、元のランタイム束縛での終了と、封印済み（または失敗が既知）の出力があれば確認が通る。
    // その後マニフェスト資源を消すと拒否され、publication の場合は child_run レコードを消すと公開確認も拒否される。
    // child_run の雛形は TypeScript 側（packages/core/src/managed-runtime/contracts）の fixtures JSON を共有して使っている。
    void verifiesOriginalBackgroundExitAndSealedOrKnownFailedOutput(String mode) throws Exception {
        var f = fixture();
        var binding = f.bindings.findOrCreate(new RuntimeProvisionRequest(f.scope(), f.session));
        var ledger = new JdbcToolExecutionRepository(f.jdbc.getDataSource());
        var reference = new java.util.HashMap<String, Object>(Map.of("sessionId", "original-owner", "promptId", "turn-1", "callId", "runtime-call",
                "argsDigest", "sha256:" + "a".repeat(64), "dispatchMode", "deferred_v3", "payloadDigest", "sha256:" + "c".repeat(64)));
        if ("publication".equals(mode)) {
            reference.put("publicationId", "pub-1");
        }
        ledger.findOrCreate(ToolExecutionRecord.prepared("call-1", "call-1", binding.getBindingId(), binding.getGeneration(),
                f.session, "original-owner", "turn-1", "runtime-call", "sha256:" + "c".repeat(64), reference));
        var start = ledger.claimDispatch("call-1", "dispatcher", Duration.ofSeconds(30));
        ledger.compareAndSet(start, start.withResult(Map.of("executionStatus", "success"), 0, java.time.Instant.now()),
                "dispatcher", start.getDispatchGeneration());
        var processReference = new java.util.HashMap<>(reference);
        processReference.remove("payloadDigest");
        processReference.remove("publicationId");
        processReference.put("argsDigest", "sha256:" + "c".repeat(64));
        processReference.put("dispatchMode", "background_v3_process");
        processReference.put("processOf", "call-1");
        var process = ledger.findOrCreate(ToolExecutionRecord.prepared("call-1:process", "call-1:process", binding.getBindingId(), binding.getGeneration(),
                f.session, "original-owner", "turn-1", "runtime-call", "sha256:" + "c".repeat(64), processReference));
        boolean signal = "signalled".equals(mode) || "stop_requested".equals(mode);
        var evidence = signal ? Map.<String, Object>of("exitSignal", "SIGTERM") : Map.<String, Object>of("exitCode", 0);
        ledger.settlePrepared(process, Map.of("state", "exited", "executionStatus", signal ? "error" : "success", "evidence", evidence),
                java.time.Instant.now());
        var manifest = f.json.createObjectNode().put("toolResult", "managed-tool-result/1").put("type", "manifest")
                .put("tenantId", "tenant").put("sessionId", f.session).put("turnId", "turn-1").put("executionCallId", "call-1")
                .put("callId", "runtime-call").put("invocationDigest", "sha256:" + "a".repeat(64)).put("bindingGeneration", "1")
                .put("captureId", "capture-1").put("revision", 1).put("executionStatus", signal ? "error" : "success")
                .put("captureScope", "process_pipes").put("capturePolicy", "complete_required")
                .put("captureStatus", "capture_failed".equals(mode) ? "unavailable" : "complete")
                .put("captureReason", "capture_failed".equals(mode) ? "storage_failed" : null).put("upstreamTruncated", false);
        if (signal) {
            manifest.putNull("exitCode").put("signal", "SIGTERM");
        } else {
            manifest.put("exitCode", 0).putNull("signal");
        }
        var contents = manifest.putArray("contents");
        for (String stream : java.util.List.of("stdout", "stderr")) {
            var content = contents.addObject().put("streamId", stream).put("role", stream).put("mimeType", "application/octet-stream")
                    .put("state", "capture_failed".equals(mode) ? "incomplete" : "sealed").put("byteLength", 0)
                    .put("digest", ToolPublicationContract.sha256(new byte[0]));
            content.putArray("missingRanges");
            content.putObject("body").putArray("pages");
            String sealId = ToolPublicationContract.sha256(f.json.writeValueAsBytes(java.util.List.of("capture-1", stream, "seal")));
            f.resource(sealId, "managed-tool-result-content", f.json.createObjectNode().put("segmentCount", 0).put("byteLength", 0)
                    .put("digest", ToolPublicationContract.sha256(new byte[0])));
        }
        var record = f.json.readTree(VerificationFixtures.moduleRoot().resolve("../core/src/managed-runtime/contracts/managed-child-run-record-v1.fixtures.json").toFile())
                .path("templates").path("child_run").deepCopy();
        var shell = (com.fasterxml.jackson.databind.node.ObjectNode) record;
        shell.set("startReceiptRef", f.resource("receipt", "managed-runtime-receipt", f.json.createObjectNode()
                .put("executionCallId", "call-1").put("runtimeCallId", "runtime-call").put("bindingGeneration", "1")));
        shell.set("outputRef", f.resource("manifest", "managed-tool-result-manifest", manifest));
        shell.put("stopReason", "stop_requested".equals(mode) ? "stop_requested" : "exited")
                .put("stopRequested", "stop_requested".equals(mode));
        if (!"stop_requested".equals(mode)) {
            if (signal) {
                shell.put("exitSignal", "SIGTERM");
            } else {
                shell.put("exitCode", 0);
            }
        }
        shell.withObject("/run").put("state", "stop_requested".equals(mode) ? "cancelled" : "settled").put("execution", "settled")
                .putObject("runtime").put("runtimeBindingId", binding.getBindingId()).put("generation", "1");
        ManagedExtensionRecords.requireChildRun(shell);
        var ref = f.resource("background-record", "managed-child_run", shell);
        f.jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id, session_id,"
                + " domain, record_id, operation_id, revision, record_resource_id, task_kind, task_state, gmt_create)"
                + " VALUES ('tenant', 'workspace', ?, 'child_run', 'shell-1', ?, 1, ?, 'background_shell', 'settled', 1)", f.session, "o".repeat(64), ref.path("resourceId").asText());
        var operation = admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE);
        var beans = new org.springframework.beans.factory.support.DefaultListableBeanFactory();
        var verifier = new WorkspaceProfileLifecycleVerifier(f.jdbc, beans.getBeanProvider(ToolPublicationDataStore.class),
                beans.getBeanProvider(JdbcManagedToolResultStore.class));
        verifier.verifyPublications(operation);
        f.transactions.executeWithoutResult(ignored -> verifier.verifyResources(operation, java.util.List.of(binding), WorkspaceToolProfiles.SHELL));
        f.jdbc.update("DELETE FROM ma_resource WHERE resource_id = 'manifest'");
        assertThatThrownBy(() -> f.transactions.executeWithoutResult(ignored -> verifier.verifyResources(operation,
                java.util.List.of(binding), WorkspaceToolProfiles.SHELL))).isInstanceOf(ManagedAgentException.class);
        if ("publication".equals(mode)) {
            f.jdbc.update("DELETE FROM ma_session_record WHERE domain = 'child_run'");
            assertThatThrownBy(() -> verifier.verifyPublications(operation)).isInstanceOf(ManagedAgentException.class);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】モニター由来の通知入力が「キューに積まれただけ」なら後片付け対象として CLOSE を受付けるが、
    // activation.changed でターンとして起動済みなら turn_active で拒否することを確認する。
    // ジャーナルの記録バイト列（NDJSON: 1 行 1 JSON）を直接書き換えて状態を作っている。
    void queuedNotificationIsCleanupWorkButAnActivatedNotificationIsATurn(boolean activated) throws Exception {
        var f = fixture();
        var journal = new com.alibaba.qwen.code.managedagent.ExtensionRecordJournal(com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc), "tenant", "workspace", f.session);
        f.transactions.executeWithoutResult(ignored -> journal.open());
        var input = f.json.createObjectNode();
        var event = input.putObject("managedSession").put("kind", "input.accepted");
        event.putObject("payload").put("turnId", "queued-monitor").put("source", "monitor");
        String records = input + "\n";
        if (activated) {
            var activation = f.json.createObjectNode();
            activation.putObject("managedSession").put("kind", "activation.changed").putObject("payload")
                    .putObject("subject").put("type", "turn").put("turnId", "queued-monitor");
            records += activation + "\n";
        }
        byte[] rewritten = records.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        f.jdbc.update("UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest = ?",
                rewritten, rewritten.length, ToolPublicationContract.sha256(rewritten));
        if (activated) {
            assertThatThrownBy(() -> admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("turn_active"));
        } else {
            assertThat(admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE)).isNotNull();
        }
    }

    // 【補足】ライフサイクル処理中は、受付直後のフェーズでも資源フェーズでも、新しいモデル呼び出し（model.attempt started）の記録を
    // workspace_lifecycle_admission_closed で拒否することを確認する（閉じかけのセッションで LLM 呼び出しを始めさせない）。
    @Test
    void rejectsNewModelAttemptsDuringBothLifecyclePhases() {
        var f = fixture();
        var operation = admit(f, WorkspaceToolProfiles.SHELL, OperationKind.CLOSE);
        byte[] bytes = "{\"managedSession\":{\"kind\":\"model.attempt\",\"payload\":{\"state\":\"started\"}}}\n"
                .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        var records = new JdbcManagedExtensionRecordStore(f.jdbc);
        for (boolean resources : java.util.List.of(false, true)) {
            if (resources) {
                f.transactions.executeWithoutResult(ignored -> f.lifecycle.recoverEffects(operation));
            }
            boolean resourcePhase = JdbcWorkspaceLifecycleStore.resourceClaim(f.jdbc, "tenant", f.session,
                    WorkspaceLifecycleStore.authority(operation));
            assertThat(resourcePhase).isEqualTo(resources);
            assertThatThrownBy(() -> records.hasNewLifecycleDispatch("tenant", f.session, bytes, ignored -> null, true, resourcePhase))
                    .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_admission_closed"));
        }
    }

    // 【補足】DB に未知のプロトコル版（3）が保存されている操作では、ハーネス復旧の担当になれない（安全側に倒す）ことを確認する。
    @Test
    void unknownPersistedProtocolCannotAcquireARecoveryOwner() {
        var f = fixture();
        var operation = admit(f, WorkspaceToolProfiles.MCP, OperationKind.CLOSE);
        f.jdbc.update("UPDATE ma_operation SET lifecycle_protocol_version = 3");
        assertThatThrownBy(() -> f.bindings.requireHarnessRecovery(f.scope(), f.session, WorkspaceLifecycleStore.authority(operation)))
                .hasMessageContaining("closed");
    }

    @ParameterizedTest
    @ValueSource(strings = {"hosted-workspace-shell/2", "hosted-workspace-mcp/2"})
    // 【補足】廃止済みプロファイル（shell/2, mcp/2）やプロトコル 0 での受付は拒否され、操作行が 1 件も書かれないことを確認する。
    void rejectsUnsupportedProfilesBeforeWritingAnOperation(String profile) {
        var f = fixture();
        assertThatThrownBy(() -> admit(f, profile, OperationKind.CLOSE)).isInstanceOf(ManagedAgentException.class);
        assertThatThrownBy(() -> f.transactions.execute(ignored -> f.store.beginWorkspaceLifecycle("tenant", f.session,
                OperationKind.CLOSE, "owner", "a".repeat(64), "legacy", "digest", true, 0)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThat(f.jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isZero();
    }

    /**
     * An ordinary duplicate commit against a v2-claimed Session is refused
     * with the claim's name, like a first attempt; it must not replay the
     * earlier receipt and read the drained Session as writable (#13800).
     *
     * v2 の操作権があるセッションへの通常の重複コミットも、初回と同様に操作権を示す拒否コードを
     * 返す。以前の受領記録を返してドレイン済みセッションを書き込み可能に見せてはならない（#13800）。
     */
    @Test
    void duplicateOrdinaryCommitIsFencedByAVersionTwoClaim() throws Exception {
        var f = fixture();
        var sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(f.jdbc);
        var journal = f.transactions.execute(ignored ->
                new ExtensionRecordJournal(sessions, "tenant", "workspace", f.session).open());
        var templates = ManagedHookRecordContractTest.fixtures().get("templates");
        var data = new ManagedSessionStoreModels.CommitResource("hook-data", "hook-data", 1, 2,
                ToolPublicationContract.sha256("{}".getBytes(java.nio.charset.StandardCharsets.UTF_8)), "e30=");
        var registration = templates.get("hook_registration").deepCopy();
        ((com.fasterxml.jackson.databind.node.ObjectNode) registration).withObject("/catalogRef")
                .put("digest", data.digest());
        var request = journal.requestDomain("duplicate-under-claim", "hook_registration",
                registration, List.of(data), System.currentTimeMillis());
        f.transactions.execute(ignored -> journal.commit(request));
        assertThat(admit(f, WorkspaceToolProfiles.SHELL, OperationKind.DELETE).lifecycleProtocolVersion()).isEqualTo(2);
        assertThatThrownBy(() -> f.transactions.execute(ignored -> journal.commit(request)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_lifecycle_claim_fenced"));
    }
}
