package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ParkedTurn;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Exchange;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Outcome;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.Reply;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore.State;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: JdbcHarnessPlacementStore（Session をどの Harness プロセスが担当するかという
// 「配置（placement）」を DB（ma_session の harness_* 列）に永続化するストア）のテスト。
// JdbcManagedSessionStore の書き込み権（writer）とも連携するため、両方を組み合わせて検証する。
// 用語:
// - 配置 Placement: (instanceId=Pod 名, bootId=プロセスの起動 ID, epoch=世代番号, state)。
//   state は UNASSIGNED → ACTIVE →（QUIESCING: 停止準備中）→ RELEASED。所有者が変わるたびに epoch が +1 される。
// - 書き込み権 writer: Session の先頭レコード（ma_session_head）のリース。配置ごとに発行される資格情報（token）で取得し、
//   世代（writerGeneration）でフェンシングする。古い配置の token は無効になる。
// - push と pull: コントロールプレーンが配置を割り当てる（assign / takeover）のが push、Harness 側のポーラーが
//   需要（recordDemand）のある Session を自分で取りに行く（claim + 予約 reservation）のが pull。
// - seal（封印）/ release（解放）: Harness が Session を停止するとき書き込み権を封印し、配置を解放して受領記録を残す。
// 安全上の不変条件: エンドポイントが消えただけでは別の書き込み主体を許可しない（所有者がまだ生きていれば
// harness_owner_still_live で拒否）。HarnessPlacementMySqlIT がこのクラスを継承して実 MySQL でも実行する。
public class HarnessPlacementStoreTest {
    protected JdbcTemplate jdbc;
    protected TransactionTemplate tx;
    protected JdbcHarnessPlacementStore placements;
    protected JdbcManagedSessionStore store;
    protected WriterCredentialPolicy credentials;
    private static final String TENANT = "tenant";
    private static final String SESSION = "session";
    private static final String WORKSPACE = "workspace";

    // 【補足】DB 取得フック（MySQL 版 IT がオーバーライドする）。
    protected DataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:placement-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    // 【補足】準備: スキーマを作り、障害注入用の ReleaseFaultJdbc（末尾参照）を JdbcTemplate として使う。
    // 書き込み資格情報のポリシーには固定の鍵（bindingKey）を設定し、配置の無い Session を 1 件作る。
    @BeforeEach
    void setup() {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ReleaseFaultJdbc(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        placements = new JdbcHarnessPlacementStore(jdbc);
        var properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        credentials = new WriterCredentialPolicy(properties);
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, credentials);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified)"
                + " VALUES (?, ?, 'qwen-code', 1, 1)", TENANT, SESSION);
    }

    // 【補足】新規 Session の配置は UNASSIGNED・epoch 0。boot ID（所有者）抜きで ACTIVE にする UPDATE は
    // DB の CHECK 制約 ck_ma_harness_placement で拒否される（アプリのバグがあっても不整合な行を作らせない）。
    @Test
    void freshBaselineRefusesAnAssignedPlacementWithoutItsOwner() {
        assertThat(jdbc.queryForMap("SELECT harness_instance_id, harness_owner_boot_id,"
                + " harness_placement_epoch, harness_placement_state FROM ma_session"))
                .containsEntry("harness_instance_id", null)
                .containsEntry("harness_owner_boot_id", null)
                .containsEntry("harness_placement_epoch", 0L)
                .containsEntry("harness_placement_state", "UNASSIGNED");
        assertThatThrownBy(() -> jdbc.update("UPDATE ma_session SET harness_instance_id = 'pod-a',"
                + " harness_placement_epoch = 1, harness_placement_state = 'ACTIVE'"))
                .isInstanceOfSatisfying(DataAccessException.class, error ->
                        assertThat(error.getMostSpecificCause().getMessage())
                                .containsIgnoringCase("ck_ma_harness_placement"));
        assertThat(placements.get(TENANT, SESSION)).isNull();
    }

    @ParameterizedTest
    @CsvSource({"CLOSE,CLOSING", "ARCHIVE,ARCHIVING", "DELETE,DELETING"})
    // 【補足】クローズ/アーカイブ/削除というライフサイクル操作が保留中の Session では、通常の takeover は拒否され、
    // ライフサイクル操作専用の takeoverForLifecycle だけが使える。それも書き込みリースが生きている間は拒否、
    // 期限切れ後に成功（epoch 2）。さらに操作の処理権世代（claim_generation）が変わると、古い操作記録による
    // 配置変更は workspace_lifecycle_claim_fenced で拒否される。
    void pendingLifecycleCanMoveOnlyUnderItsCurrentClaimAndWriterFence(OperationKind kind, String pendingStatus) {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        jdbc.update("UPDATE ma_session SET status = ? WHERE tenant_id = ? AND session_id = ?", pendingStatus, TENANT, SESSION);
        jdbc.update("UPDATE ma_session_head SET phase = 'LIFECYCLE_ONLY', operation_id = 'close'"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id, session_id,"
                + " target_kind, target_id, request_digest, request_json, state, phase, delivery_state, claim_owner,"
                + " claim_generation, claim_until, lifecycle_protocol_version, gmt_create, gmt_modified)"
                + " VALUES (?, 'SESSION', ?, 'close', ?, ?, ?, 'SESSION', ?, ?, '{}', 'PENDING', 'LIFECYCLE_ONLY',"
                + " 'LEASED', 'worker', 7, ?, 1, 1, 1)",
                ManagedIdentityRefs.operationRef(kind.name(), TENANT, "SESSION", SESSION, SESSION, "close"),
                SESSION, kind.name(), TENANT, SESSION, SESSION,
                "f".repeat(64), JdbcHarnessPlacementStore.now(jdbc) + 60_000);
        var operation = new OperationRecord(TENANT, SESSION, "close", kind, "request", "PENDING",
                "ADMITTED", "LEASED", "ACTIVE", null, "worker", 7, 0, null, 1);
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, owner, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_not_admitted");
        assertThatThrownBy(() -> tx.execute(status -> placements.takeoverForLifecycle(operation, owner, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        var successor = tx.execute(status -> placements.takeoverForLifecycle(operation, owner, "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(2);
        jdbc.update("UPDATE ma_operation SET claim_generation = 8 WHERE operation_id = ?", "close");
        assertThatThrownBy(() -> tx.execute(status -> placements.assignForLifecycle(operation, "pod-c", "boot-c")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("workspace_lifecycle_claim_fenced");
    }

    // 【補足】保持者が「生きている（live）」かの判定: claim 直後は予約期限（harness_claim_reserved_until）で判断し、
    // 書き込み権を取得したら予約を消してリース期限で判断する。takeover すると pull 保持の印（pullHeld）は消える。
    @Test
    void holderLivenessFollowsTheClaimReservationThenTheWriterLeaseAndTakeoverClearsPullHeld() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(placements.holder(TENANT, SESSION))
                .isEqualTo(new HarnessPlacementStore.Holder(owner, false, false));
        assertThat(placements.holder(TENANT, "absent")).isEqualTo(new HarnessPlacementStore.Holder(null, false, false));
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", false));
        assertThat(placements.holder(TENANT, SESSION).pullHeld()).isFalse();
        jdbc.update("UPDATE ma_session SET is_harness_pull_held = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holder(TENANT, SESSION))
                .isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));

        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holder(TENANT, SESSION).live()).isFalse();
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = ? WHERE tenant_id = ? AND session_id = ?",
                JdbcHarnessPlacementStore.now(jdbc) + 30_000, TENANT, SESSION);
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(jdbc.queryForObject("SELECT harness_claim_reserved_until FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", Long.class, TENANT, SESSION)).isNull();
        assertThat(placements.holder(TENANT, SESSION).live()).isTrue();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holder(TENANT, SESSION).live()).isFalse();

        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION, claim.placement(), "pod-c", "boot-c"));
        assertThat(placements.holder(TENANT, SESSION).placement()).isEqualTo(successor);
        assertThat(placements.holder(TENANT, SESSION).pullHeld()).isFalse();
    }

    // 【補足】claim の最後の引数 true は「チャネル（pull 用の常時接続）を持つポーラーによる取得」。その配置は
    // pullHeld となり、holdsPullHeld(instance, boot) はそのプロセスにだけ true を返す。チャネル無しの claim や
    // 解放（RELEASED）で印は無効になる。各 claim で epoch が 1 ずつ進む（合計 +3）。
    @Test
    void aChannelClaimMarksItsPlacementPullHeldUntilTheNextTakeoverWritesTheMarker() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", true));
        assertThat(placements.holder(TENANT, SESSION))
                .isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isTrue();
        assertThat(placements.holdsPullHeld("pod-b", "boot-other")).isFalse();
        assertThat(placements.holdsPullHeld("pod-a", "boot-a")).isFalse();

        // A claim by a poller without the channel leaves the next placement served by push.
        // チャネルを持たないポーラーが操作権を取得しても、次の配置は引き続きプッシュで提供される。
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        var plain = tx.execute(status -> placements.claim(TENANT, SESSION, claim.placement(), "pod-c", "boot-c",
                false));
        assertThat(placements.holder(TENANT, SESSION).pullHeld()).isFalse();
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isFalse();

        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        var held = tx.execute(status -> placements.claim(TENANT, SESSION, plain.placement(), "pod-b", "boot-b",
                true));
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isTrue();
        // A released placement keeps the marker but is no longer held.
        // 解放済みの配置には印が残るが、すでに保持されてはいない。
        jdbc.update("UPDATE ma_session SET harness_placement_state = 'RELEASED' WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.holdsPullHeld("pod-b", "boot-b")).isFalse();
        assertThat(held.placement().epoch()).isEqualTo(owner.epoch() + 3);
    }

    // 【補足】placementOf は instance と boot の両方が一致するプロセスにだけ配置を返す（再起動後の同じ Pod は別人扱い）。
    @Test
    void placementOfAnswersOnlyForTheHolderProcess() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(placements.placementOf("pod-a", "boot-a", SESSION)).isEqualTo(owner);
        assertThat(placements.placementOf("pod-a", "boot-b", SESSION)).isNull();
        assertThat(placements.placementOf("pod-b", "boot-a", SESSION)).isNull();
        assertThat(placements.placementOf("pod-a", "boot-a", "absent")).isNull();
    }

    // 【補足】hasUnreleasedOwnership（そのプロセスがまだ解放していない所有権を持つか）は、Session が CLOSED/ARCHIVED でも
    // 書き込み権が封印（SEALED）されるまでは true。CLOSING（処理中）なら封印済みでも true。
    // 終了済み Session のために古いクライアントを保持し続けないための判定。
    @Test
    void terminalSessionsDoNotRetainAnOldClientAfterTheirWriterStops() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isTrue();
        jdbc.update("UPDATE ma_session_head SET state = 'SEALED' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        jdbc.update("UPDATE ma_session SET status = 'ARCHIVED' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isTrue();
    }

    // 【補足】書き込み権を一度も取得していない配置は自由に takeover でき（epoch 2）、元の配置の token では
    // 書き込み権を取得できなくなる（writer_credential_invalid）。
    @Test
    void neverAcquiredPlacementCanMoveAndRejectsTheOriginalGrant() {
        var first = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        String originalToken = token(first);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                Integer.class, TENANT, SESSION)).isZero();
        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION, first, "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(2);
        assertThat(placements.get(TENANT, SESSION)).isEqualTo(successor);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, originalToken,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        var acquired = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(successor),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(acquired.writerGeneration()).isPositive();
    }

    // 【補足】配置は「粘着的（sticky）」: 2 回目の assign は既存の配置をそのまま返す。書き込みリースが生きている間は
    // takeover 不可、期限切れ後は可能。旧所有者の token は以後、取得・封印のどちらにも使えず、新所有者は
    // より大きい writerGeneration を得て更新（renew）できる。
    @Test
    void placementIsStickyAndAFormerOwnerCannotReacquireAfterExpiry() {
        var first = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        var repeated = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-b", "boot-b"));
        assertThat(repeated).isEqualTo(first);
        String token = token(first);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, first, "pod-b", "boot-b")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?"
                + " AND head_kind = 'MANAGED_SESSION'", TENANT, SESSION);
        var next = tx.execute(status -> placements.takeover(TENANT, SESSION, first, "pod-b", "boot-b"));
        assertThat(next.epoch()).isEqualTo(2);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        var successor = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(next),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(successor.writerGeneration()).isGreaterThan(grant.writerGeneration());
        assertThatThrownBy(() -> tx.execute(status -> store.sealWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.SealWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration()))))
                .isInstanceOf(ManagedAgentException.class);
        var renewed = tx.execute(status -> store.renewWriter(TENANT, SESSION, token(next),
                new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-b", successor.writerGeneration(), 60_000L)));
        assertThat(renewed)
                .extracting(ManagedSessionStoreModels.WriterGrant::writerGeneration).isEqualTo(successor.writerGeneration());
    }

    @ParameterizedTest
    @ValueSource(strings = {"ACTIVE", "QUIESCING"})
    // 【補足】「綺麗に中断（clean suspension）」された Session（ジャーナルを確定し、WakeStamp 付きで封印し、リースが切れた）は、
    // 所有者のインスタンスが生存リスト（excludedInstanceIds）に無い場合だけ回収（reaper）候補になる。
    // 候補を takeover すると旧所有者の未解放所有権は無くなり、解放受領記録は作られない。
    void expiredCleanSuspensionIsFoundOnlyForADepartedOwner(String state) {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        if ("QUIESCING".equals(state)) {
            tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                    new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                            WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        }
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1,"
                + " writer_lease_until = 0 WHERE tenant_id = ? AND session_id = ?",
                "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));

        var candidates = placements.findExpiredSuspensions(Set.of("pod-b"), 10);
        assertThat(candidates).hasSize(1);
        assertThat(candidates.getFirst().state()).isEqualTo(state);
        assertThat(placements.findExpiredSuspensions(Set.of("pod-a", "pod-b"), 10)).isEmpty();

        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION,
                candidates.getFirst(), "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(owner.epoch() + 1);
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record"
                + " WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
    }

    // 【補足】封印済みでも書き込みリースがまだ有効なら回収候補にしない。
    @Test
    void liveLeaseIsNotAReaperCandidate() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, activation_phase = 'released',"
                + " activation_head_revision = 1 WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));

        assertThat(placements.findExpiredSuspensions(Set.of("pod-b"), 10)).isEmpty();
    }

    // 【補足】WakeStamp の無い「素の封印（bare seal）」は綺麗な中断の証拠にならないので回収候補にしない。
    @Test
    void bareSealIsNotAReaperCandidate() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, activation_phase = 'released',"
                + " activation_head_revision = 1, writer_lease_until = 0"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1)));

        assertThat(placements.findExpiredSuspensions(Set.of("pod-b"), 10)).isEmpty();
    }

    // 【補足】解放（releaseOwnership）の総合テスト。手順:
    // 1. quiesce（停止準備）中は新規の書き込み権取得を拒否するが、既存の更新（renew）は許す。
    // 2. ジャーナルのコミット証明（シーケンスとダイジェスト）が DB と食い違えば harness_release_proof_conflict。
    // 3. 解放すると配置は RELEASED になり、未配送・配送済みの Harness への要求は EXPIRED になる（遅れた応答も無効）。
    // 4. 同じ解放要求の再実行は同じ受領記録を返す。旧 token での取得・更新・封印・認可・コミットは harness_placement_released。
    // 5. 後継者が takeover した後でも旧解放の再実行は同じ受領記録を返すが、操作 ID が違えば harness_release_operation_conflict。
    // 6. restore（ジャーナルからの復元）は新しい配置の token でのみ可能。
    @Test
    void releaseRevokesTheEpochBeforeSuccessorCasAndReplaysOnlyTheExactReceipt() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        String token = token(owner);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> placements.quiesce(TENANT, SESSION, owner));
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_quiescing");
        tx.executeWithoutResult(status -> store.renewWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 60_000L)));
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(),
                1, 1, "pod-a", "boot-a", "release-one", new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_release_proof_conflict");
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3, last_commit_digest = ?,"
                + " activation_epoch = 1, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'", "a".repeat(64), TENANT, SESSION);
        var requests = new JdbcHarnessRequestStore(jdbc);
        var exchange = new Exchange("POST", "/session/" + SESSION + "/cancel", Map.of(), null);
        tx.executeWithoutResult(status -> requests.enqueue(owner, "delivered", exchange, 60_000));
        var beforeRelease = tx.execute(status -> requests.deliver("boot-a", 1, 1024));
        assertThat(beforeRelease).hasSize(1);
        tx.executeWithoutResult(status -> requests.enqueue(owner, "pending", exchange, 60_000));
        var receipt = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release));
        assertThat(receipt.path("state").asText()).isEqualTo("RELEASED");
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("RELEASED");
        var afterRelease = tx.execute(status -> requests.deliver("boot-a", 1, 1024));
        assertThat(afterRelease).isEmpty();
        assertThat(tx.<Boolean>execute(status ->
                requests.reply(TENANT, "delivered", "boot-a", new Reply(200, Map.of(), null)))).isFalse();
        assertThat(requests.find(TENANT, "delivered")).isEqualTo(new Outcome(State.EXPIRED, true, null));
        assertThat(requests.find(TENANT, "pending")).isEqualTo(new Outcome(State.EXPIRED, false, null));
        assertThat(tx.<Boolean>execute(status -> placements.quiesce(TENANT, SESSION, owner))).isFalse();
        assertThat(placements.hasUnreleasedOwnership("pod-a", "boot-a")).isFalse();
        assertThat(placements.releaseReceipt(TENANT, SESSION, 1, "release-one")).containsEntry("state", "RELEASED");
        var repeated = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release));
        assertThat(repeated).isEqualTo(receipt);
        for (Runnable stale : List.<Runnable>of(
                () -> store.acquireWriter(TENANT, SESSION, token, new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)),
                () -> store.renewWriter(TENANT, SESSION, token, new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 60_000L)),
                () -> store.sealWriter(TENANT, SESSION, token, new ManagedSessionStoreModels.SealWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration())),
                () -> store.authorizeOrdinary(TENANT, SESSION, token, new ManagedSessionStoreModels.AuthorizeLifecycleRequest(WORKSPACE, "boot-a", grant.writerGeneration())),
                () -> store.commit(TENANT, SESSION, token, emptyCommit(grant.writerGeneration())))) {
            assertThatThrownBy(() -> tx.executeWithoutResult(status -> stale.run())).isInstanceOf(ManagedAgentException.class)
                    .extracting("code").isEqualTo("harness_placement_released");
        }
        var next = tx.execute(status -> placements.takeover(TENANT, SESSION, placements.get(TENANT, SESSION), "pod-b", "boot-b"));
        assertThat(next.epoch()).isEqualTo(2);
        var afterTakeover = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release));
        assertThat(afterTakeover).isEqualTo(receipt);
        assertThat(placements.hasUnreleasedOwnership("pod-b", "boot-b")).isTrue();
        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token,
                new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 1, 1,
                        "pod-a", "boot-a", "different-operation", release.commitProof()))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_release_operation_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE task_kind IS NOT NULL", Integer.class)).isZero();
        assertThatThrownBy(() -> store.restore(TENANT, WORKSPACE, SESSION, token)).isInstanceOf(ManagedAgentException.class);
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(next),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(store.restore(TENANT, WORKSPACE, SESSION, token(next)).journalRevision()).isEqualTo(1);
    }

    // 【補足】保留ターン（ParkedTurn）付きの WakeStamp で綺麗に封印した後の解放。封印内容（リビジョン・保留プロンプト・
    // 承認リビジョン・更新時刻）は解放で書き換えられない。その後、書き込み権を取らなかった割り当て（missed）を
    // さらに takeover で置き換えられ、後継者は writerGeneration 2 を得る。後継者が生きている間は takeover 不可。
    @Test
    void cleanSealedSuspensionCanReplaceAnAssignmentThatNeverAcquiredAWriter() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1,
                        new WakeStamp(1, false, 0, new ParkedTurn("prompt-1", 2_345, 7L)))));
        Long sealedModified = jdbc.queryForObject("SELECT gmt_modified FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, TENANT, SESSION);

        var request = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-clean-seal",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        var release = tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), request));

        assertThat(release.path("state").asText()).isEqualTo("RELEASED");
        assertThat(jdbc.queryForObject("SELECT writer_lease_until FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", Long.class, TENANT, SESSION))
                .isGreaterThan(System.currentTimeMillis());
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("RELEASED");
        assertThat(jdbc.queryForMap("SELECT state, wake_seal_revision, wake_seal_parked_prompt_id,"
                + " wake_seal_parked_approval_revision, gmt_modified FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION))
                .containsEntry("state", "SEALED")
                .containsEntry("wake_seal_revision", 1L)
                .containsEntry("wake_seal_parked_prompt_id", "prompt-1")
                .containsEntry("wake_seal_parked_approval_revision", 7L)
                .containsEntry("gmt_modified", sealedModified);
        var missed = tx.execute(status -> placements.takeover(TENANT, SESSION, owner, "pod-a", "boot-a"));
        assertThat(missed.epoch()).isEqualTo(owner.epoch() + 1);
        var successor = tx.execute(status -> placements.takeover(TENANT, SESSION, missed, "pod-b", "boot-b"));
        assertThat(successor.epoch()).isEqualTo(missed.epoch() + 1);
        assertThat(successor.instanceId()).isEqualTo("pod-b");
        assertThat(jdbc.queryForMap("SELECT writer_generation, wake_seal_revision, gmt_modified FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION))
                .containsEntry("writer_generation", 1L)
                .containsEntry("wake_seal_revision", 1L)
                .containsEntry("gmt_modified", sealedModified);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(successor),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(grant.writerGeneration()).isEqualTo(2);
        assertThat(tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), request))
                .equals(release)).isTrue();
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, successor, "pod-c", "boot-c")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        assertThat(placements.get(TENANT, SESSION)).isEqualTo(successor);
    }

    // 【補足】素の封印（WakeStamp 無し）では解放できない（managed_session_writer_conflict）。配置は QUIESCING のまま、
    // 受領記録も作られない。
    @Test
    void bareSealedWriterCannotReleaseItsPlacement() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1)));
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-bare-seal",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));

        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), release)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("QUIESCING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record"
                + " WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", String.class, TENANT, SESSION))
                .isEqualTo("SEALED");
    }

    // 【補足】封印リビジョン（wake_seal_revision）が古い（0 に戻された）場合も解放できない。
    @Test
    void staleWakeSealCannotReleaseItsPlacement() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));
        jdbc.update("UPDATE ma_session_head SET wake_seal_revision = 0"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION);
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-stale-wake",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));

        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), release)))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_writer_conflict"));
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("QUIESCING");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record"
                + " WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
    }

    // 【補足】障害注入: 配置を RELEASED にする UPDATE を失敗させると、同じトランザクションの受領記録（ma_session_record と
    // ma_resource）もロールバックされ、配置は QUIESCING、封印状態はそのまま残る。
    @Test
    void cleanSealedReleaseRollsBackItsReceiptWithoutRewritingTheSeal() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(
                        WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(
                WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a", "release-clean-seal-rollback",
                new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        ((ReleaseFaultJdbc) jdbc).failPlacement = true;

        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token(owner), release)))
                .isInstanceOf(IllegalStateException.class).hasMessage("injected placement release failure");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE domain = 'hosted_harness_release'",
                Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE kind = ?",
                Integer.class, "managed-hosted_harness_release")).isZero();
        assertThat(placements.get(TENANT, SESSION).state()).isEqualTo("QUIESCING");
        assertThat(jdbc.queryForMap("SELECT state, wake_seal_revision FROM ma_session_head"
                + " WHERE tenant_id = ? AND session_id = ?", TENANT, SESSION))
                .containsEntry("state", "SEALED")
                .containsEntry("wake_seal_revision", 1L);
    }

    // 【補足】前半: 封印の UPDATE を失敗させると受領記録も一緒にロールバックされる（原子性）。
    // 後半: セッション行をロックしたトランザクション内で解放を行い、その間に別スレッドで待たされていた
    // 書き込み権の更新（renew）が、ロック解除後に harness_placement_released で拒否されることを確認する
    // （解放と更新の競合で、解放後に古い所有者が書き込みを続けられないこと）。
    @Test
    void releaseReceiptAndSealRollBackTogetherAndFenceAWaitingRenewal() throws Exception {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        String token = token(owner);
        var grant = tx.execute(status -> store.acquireWriter(TENANT, SESSION, token,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token,
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3, last_commit_digest = ?,"
                + " activation_epoch = 1, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'", "a".repeat(64), TENANT, SESSION);
        var release = new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 1, 1,
                "pod-a", "boot-a", "release-atomic", new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)));
        ((ReleaseFaultJdbc) jdbc).failSeal = true;
        assertThatThrownBy(() -> tx.execute(status -> store.releaseOwnership(TENANT, SESSION, token, release)))
                .isInstanceOf(IllegalStateException.class).hasMessage("injected release seal failure");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_record WHERE domain = 'hosted_harness_release'", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE kind = ?", Integer.class,
                "managed-hosted_harness_release")).isZero();
        ((ReleaseFaultJdbc) jdbc).failSeal = false;
        var started = new CountDownLatch(1);
        var pending = new AtomicReference<Future<String>>();
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            tx.executeWithoutResult(status -> {
                jdbc.queryForList("SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE", TENANT, SESSION);
                pending.set(executor.submit(() -> {
                    started.countDown();
                    try {
                        tx.executeWithoutResult(inner -> store.renewWriter(TENANT, SESSION, token,
                                new ManagedSessionStoreModels.RenewWriterRequest(WORKSPACE, "boot-a", grant.writerGeneration(), 60_000L)));
                        return "renewed";
                    } catch (ManagedAgentException refused) {
                        return refused.getCode();
                    }
                }));
                try {
                    assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
                store.releaseOwnership(TENANT, SESSION, token, release);
            });
            assertThat(pending.get().get(10, TimeUnit.SECONDS)).isEqualTo("harness_placement_released");
        }
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION' AND tenant_id = ? AND session_id = ?",
                String.class, TENANT, SESSION)).isEqualTo("SEALED");
    }

    // 【補足】配置情報を含まないスコープ用の資格情報や、別テナントの token では書き込み権を取得できない。
    // また同じセッション ID の CONTROL セッションが複数テナントにある場合は ID が曖昧なので配置できない。
    @Test
    void scopeCredentialsAndAmbiguousControlIdsNeverEnterThePool() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION,
                credentials.issue(TENANT, WORKSPACE, SESSION),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter("other", SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        for (String tenant : List.of("one", "two")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, session_kind, workspace_id, gmt_create, gmt_modified)"
                    + " VALUES (?, 'control', 'CONTROL', 'workspace', 1, 1)", tenant);
        }
        assertThatThrownBy(() -> tx.execute(status -> placements.assign("one", "control", "pod-a", "boot-a")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_session_scope_ambiguous");
    }

    // 【補足】pull の基本形。解放済み Session に需要を記録（2 回目は最初の時刻を維持）すると claim 候補になる。
    // claim すると epoch が進み、そのポーラー用に予約され、他者の claim/takeover は拒否される。
    // 予約したポーラーが書き込み権を取得すると需要と予約の列はクリアされる。
    @Test
    void claimIsReservedForItsPollerUntilItsWriterAcquires() {
        var released = released();
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(tx.<Long>execute(status -> placements.recordDemand(TENANT, SESSION))).isNotNegative();
        Long requestedAt = jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session", Long.class);
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session", Long.class))
                .isEqualTo(requestedAt);
        assertThat(placements.findClaimCandidates(10)).containsExactly(released);

        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", false));
        assertThat(claim.placement().epoch()).isEqualTo(released.epoch() + 1);
        assertThat(claim.reservedUntil()).isGreaterThan(JdbcHarnessPlacementStore.now(jdbc));
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).containsExactly(claim);
        assertThat(placements.findReservedClaims("pod-c", "boot-c", 10)).isEmpty();
        for (Runnable other : List.<Runnable>of(
                () -> placements.claim(TENANT, SESSION, claim.placement(), "pod-c", "boot-c", false),
                () -> placements.takeover(TENANT, SESSION, claim.placement(), "pod-c", "boot-c"))) {
            assertThatThrownBy(() -> tx.executeWithoutResult(status -> other.run()))
                    .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
        }

        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
        assertThatThrownBy(() -> tx.execute(status -> placements.takeover(TENANT, SESSION, claim.placement(), "pod-c", "boot-c")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");
    }

    // 【補足】一度も配置されていない Session は「初回配置候補（findFirstPlacementCandidates）」として扱われる。
    // claim すると epoch 1 の ACTIVE（先頭レコードはまだ無い）。同じ未配置状態を前提にした 2 回目の claim は
    // harness_placement_changed。競合に負けた push 側の assign は claim 側の配置を受け取る。
    @Test
    void aNeverPlacedSessionIsClaimedPlacementOnlyUntilItsCreateAcquires() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var unplaced = new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, null, null, 0, "UNASSIGNED");
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.findFirstPlacementCandidates(10))
                .containsExactly(new HarnessPlacementStore.Candidate(unplaced, false));

        var claim = tx.execute(status -> placements.claim(TENANT, SESSION, unplaced, "pod-b", "boot-b", true));
        assertThat(claim.placement()).isEqualTo(
                new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, "pod-b", "boot-b", 1, "ACTIVE"));
        assertThat(claim.hasHead()).isFalse();
        assertThat(claim.reservedUntil()).isGreaterThan(JdbcHarnessPlacementStore.now(jdbc));
        assertThat(placements.holder(TENANT, SESSION)).isEqualTo(new HarnessPlacementStore.Holder(claim.placement(), true, true));
        assertThat(placements.findFirstPlacementCandidates(10)).isEmpty();
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).containsExactly(claim);
        assertThatThrownBy(() -> tx.execute(status -> placements.claim(TENANT, SESSION, unplaced, "pod-c", "boot-c", true)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_placement_changed");
        // A push fallback that loses the race gets the claimer's placement.
        // 代替のプッシュ処理が競合に負けると、操作権を取得した側の配置を受け取る。
        JdbcHarnessPlacementStore.Placement assigned = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(assigned).isEqualTo(claim.placement());

        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(claim.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L)));
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
    }

    // 【補足】初回配置の予約が期限切れになると再び候補になり、別のポーラーが claim できる（epoch 2）。
    // 最初の claimer の token では書き込み権を取得できない（フェンス）。
    @Test
    void aLapsedPlacementOnlyClaimIsClaimedAgainAndTheFirstClaimersCreateIsFenced() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var unplaced = new JdbcHarnessPlacementStore.Placement(TENANT, SESSION, null, null, null, 0, "UNASSIGNED");
        var first = tx.execute(status -> placements.claim(TENANT, SESSION, unplaced, "pod-b", "boot-b", true));
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
        assertThat(placements.findFirstPlacementCandidates(10))
                .containsExactly(new HarnessPlacementStore.Candidate(first.placement(), false));

        var second = tx.execute(status -> placements.claim(TENANT, SESSION, first.placement(), "pod-c", "boot-c", true));
        assertThat(second.placement().epoch()).isEqualTo(2);
        assertThat(second.hasHead()).isFalse();
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(first.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(second.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-c", 60_000L)));
        assertThat(placements.findReservedClaims("pod-c", "boot-c", 10)).isEmpty();
    }

    // 【補足】push の assign でも需要は満たされたものとしてクリアされる。ID が曖昧な CONTROL セッションは
    // 候補には出ても claim は harness_session_scope_ambiguous で拒否される。
    @Test
    void aPushAssignmentAnswersDemandAndAnAmbiguousIdIsNeverClaimed() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        assertThat(jdbc.queryForObject("SELECT harness_claim_requested_at FROM ma_session WHERE session_id = ?",
                Long.class, SESSION)).isNull();

        for (String tenant : List.of("one", "two")) {
            jdbc.update("INSERT INTO ma_session (tenant_id, session_id, session_kind, workspace_id, gmt_create, gmt_modified)"
                    + " VALUES (?, 'control', 'CONTROL', 'workspace', 1, 1)", tenant);
        }
        tx.execute(status -> placements.recordDemand("one", "control"));
        var unplaced = new JdbcHarnessPlacementStore.Placement("one", "control", "workspace", null, null, 0, "UNASSIGNED");
        assertThat(placements.findFirstPlacementCandidates(10))
                .containsExactly(new HarnessPlacementStore.Candidate(unplaced, false));
        assertThatThrownBy(() -> tx.execute(status -> placements.claim("one", "control", unplaced, "pod-b", "boot-b", true)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_session_scope_ambiguous");
    }

    // 【補足】解放済み Session の予約が期限切れになった場合も同様に再 claim でき、最初の claimer はフェンスされる。
    @Test
    void lapsedReservationReopensTheSessionAndFencesTheFirstClaimersGrant() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var first = tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", false));
        jdbc.update("UPDATE ma_session SET harness_claim_reserved_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
        assertThat(placements.findClaimCandidates(10)).containsExactly(first.placement());

        var second = tx.execute(status -> placements.claim(TENANT, SESSION, first.placement(), "pod-c", "boot-c", false));
        assertThat(second.placement().epoch()).isEqualTo(first.placement().epoch() + 1);
        assertThat(placements.findReservedClaims("pod-c", "boot-c", 10)).containsExactly(second);
        assertThatThrownBy(() -> tx.execute(status -> store.acquireWriter(TENANT, SESSION, token(first.placement()),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-b", 60_000L))))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("writer_credential_invalid");
    }

    // 【補足】push の takeover は予約を作らずに需要をクリアする（候補にも予約一覧にも出ない）。
    @Test
    void pushTakeoverAnswersTheDemandWithoutAReservation() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var pushed = tx.execute(status -> placements.takeover(TENANT, SESSION, released, "pod-b", "boot-b"));
        assertThat(pushed.epoch()).isEqualTo(released.epoch() + 1);
        assertThat(jdbc.queryForMap("SELECT harness_claim_requested_at, harness_claim_reserved_until FROM ma_session"))
                .containsEntry("harness_claim_requested_at", null)
                .containsEntry("harness_claim_reserved_until", null);
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThat(placements.findReservedClaims("pod-b", "boot-b", 10)).isEmpty();
    }

    // 【補足】claim 候補は需要の古い順に並び、件数上限が効き、CLOSED の Session は除外される。
    @Test
    void claimCandidatesAreOpenSessionsOldestDemandFirst() {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, harness_instance_id, harness_owner_boot_id,"
                + " harness_placement_epoch, harness_placement_state, harness_claim_requested_at, gmt_create, gmt_modified)"
                + " VALUES (?, 'older', 'qwen-code', 'pod-a', 'boot-a', 1, 'RELEASED', 1, 1, 1)", TENANT);
        assertThat(placements.findClaimCandidates(10)).extracting(JdbcHarnessPlacementStore.Placement::sessionId)
                .containsExactly("older", SESSION);
        assertThat(placements.findClaimCandidates(1)).extracting(JdbcHarnessPlacementStore.Placement::sessionId)
                .containsExactly("older");
        jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE tenant_id = ? AND session_id = 'older'", TENANT);
        assertThat(placements.findClaimCandidates(10)).containsExactly(released);
    }

    // 【補足】需要があっても、配置が無い・書き込み権が生きている場合は候補にならない。存在しない Session への需要記録は session_not_found。
    @Test
    void demandIsNotACandidateWithoutAPlacementOrUnderALiveWriter() {
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findClaimCandidates(10)).containsExactly(owner);
        assertThatThrownBy(() -> tx.execute(status -> placements.recordDemand(TENANT, "missing")))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("session_not_found");
    }

    // 【補足】書き込みリースが切れていても、活性化（activation）の期限が残っている間は takeover が許されないので
    // 候補にもならない。活性化期限が切れれば候補になり claim できる。候補の判定と claim の判定が一致していること。
    @Test
    void demandIsACandidateOnlyWhenTakeoverWouldAdmitTheClaim() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 1, activation_epoch = 1,"
                + " activation_phase = 'active', activation_head_revision = journal_revision, activation_expires_at = ?"
                + " WHERE tenant_id = ? AND session_id = ?", JdbcHarnessPlacementStore.now(jdbc) + 600_000, TENANT, SESSION);
        assertThat(placements.findClaimCandidates(10)).isEmpty();
        assertThatThrownBy(() -> tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", false)))
                .isInstanceOf(ManagedAgentException.class).extracting("code").isEqualTo("harness_owner_still_live");

        jdbc.update("UPDATE ma_session_head SET activation_expires_at = 1 WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        assertThat(placements.findClaimCandidates(10)).containsExactly(owner);
        assertThat(tx.execute(status -> placements.claim(TENANT, SESSION, owner, "pod-b", "boot-b", false))
                .placement().epoch()).isEqualTo(owner.epoch() + 1);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    // 【補足】2 スレッドが同じ解放済み配置を前提に同時に claim（または claim と push takeover）しても、成功は 1 つだけで、
    // もう一方は harness_placement_changed。epoch もちょうど 1 だけ進む（CAS による排他の確認）。
    void racingClaimsAndPushTakeoversAdmitOnePlacement(boolean pushRaces) throws Exception {
        var released = released();
        tx.execute(status -> placements.recordDemand(TENANT, SESSION));
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(2);
        try {
            List<Future<?>> attempts = List.of(
                    pool.submit(() -> {
                        start.await();
                        return tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-b", "boot-b", false));
                    }),
                    pool.submit(() -> {
                        start.await();
                        return pushRaces
                                ? tx.execute(status -> placements.takeover(TENANT, SESSION, released, "pod-c", "boot-c"))
                                : tx.execute(status -> placements.claim(TENANT, SESSION, released, "pod-c", "boot-c", false));
                    }));
            start.countDown();
            int admitted = 0;
            for (var attempt : attempts) {
                try {
                    attempt.get(30, TimeUnit.SECONDS);
                    admitted++;
                } catch (ExecutionException refused) {
                    assertThat(refused.getCause()).isInstanceOf(ManagedAgentException.class)
                            .extracting("code").isEqualTo("harness_placement_changed");
                }
            }
            assertThat(admitted).isEqualTo(1);
            assertThat(placements.get(TENANT, SESSION).epoch()).isEqualTo(released.epoch() + 1);
        } finally {
            pool.shutdownNow();
        }
    }

    // 【補足】pod-a に割り当て → 書き込み権取得 → quiesce → ジャーナル確定 → WakeStamp 付きで封印 → 解放、
    // という正規の手順で RELEASED の配置を作るヘルパー。
    private JdbcHarnessPlacementStore.Placement released() {
        var owner = tx.execute(status -> placements.assign(TENANT, SESSION, "pod-a", "boot-a"));
        tx.executeWithoutResult(status -> store.acquireWriter(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, "boot-a", 60_000L)));
        tx.executeWithoutResult(status -> store.quiesceOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.QuiesceOwnershipRequest(WORKSPACE, "boot-a", 1, 1, "pod-a", "boot-a")));
        jdbc.update("UPDATE ma_session_head SET journal_revision = 1, committed_sequence = 3,"
                + " last_commit_digest = ?, activation_phase = 'released', activation_head_revision = 1"
                + " WHERE tenant_id = ? AND session_id = ?", "a".repeat(64), TENANT, SESSION);
        tx.executeWithoutResult(status -> store.sealWriter(TENANT, SESSION, token(owner),
                new SealWriterRequest(WORKSPACE, "boot-a", 1, new WakeStamp(1, false, 0))));
        tx.executeWithoutResult(status -> store.releaseOwnership(TENANT, SESSION, token(owner),
                new ManagedSessionStoreModels.ReleaseOwnershipRequest(WORKSPACE, "boot-a", 1, 1, 1, "pod-a", "boot-a",
                        "release-claim", new ManagedSessionStoreModels.OwnershipCommitProof(3, "a".repeat(64)))));
        var released = placements.get(TENANT, SESSION);
        assertThat(released.state()).isEqualTo("RELEASED");
        return released;
    }

    // 【補足】配置（インスタンス・boot・epoch）に紐付いた書き込み用の資格情報を発行する。epoch が違えば別の token になる。
    private String token(JdbcHarnessPlacementStore.Placement placement) {
        return credentials.issue(TENANT, WORKSPACE, SESSION, placement.instanceId(), placement.bootId(), placement.epoch());
    }

    // 【補足】最小限のジャーナルコミット要求（ヘッダー 2 レコードのみ）。解放後の旧 token でのコミットが拒否されることの確認用。
    private ManagedSessionStoreModels.CommitTransactionRequest emptyCommit(long generation) {
        String records = "{\"subtype\":\"session_execution_engine\"}\n{\"subtype\":\"managed_session_header_v1\"}\n";
        return new ManagedSessionStoreModels.CommitTransactionRequest(WORKSPACE, "boot-a", generation, 1, 3,
                "transaction", "session.create", "stale-command", "0".repeat(64), 0, 0, 0, null, null, null, 0, null,
                2, Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)), DigestUtils.sha256Hex(records), List.of());
    }

    // 【補足】障害注入用の JdbcTemplate。フラグを立てると、封印（SEALED にする UPDATE）や配置の解放（RELEASED にする UPDATE）
    // だけを例外で失敗させ、トランザクションのロールバックが正しく働くかを検証できる。
    private static final class ReleaseFaultJdbc extends ManagedSchemaJdbcTemplate {
        private boolean failSeal;
        private boolean failPlacement;

        private ReleaseFaultJdbc(DataSource source) {
            super(source);
        }

        @Override
        public int update(String sql, Object... args) {
            if (failSeal && sql.startsWith("UPDATE ma_session_head SET state = 'SEALED'")) {
                throw new IllegalStateException("injected release seal failure");
            }
            if (failPlacement && sql.startsWith("UPDATE ma_session SET harness_placement_state = 'RELEASED'")) {
                throw new IllegalStateException("injected placement release failure");
            }
            return super.update(sql, args);
        }
    }
}
