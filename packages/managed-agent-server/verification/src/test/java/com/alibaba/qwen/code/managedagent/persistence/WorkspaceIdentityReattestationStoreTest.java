package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore.Plan;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: WorkspaceIdentityReattestationStore（persistence モジュール）の単体テスト。
// 旧形式（legacy）のローカルストレージ識別情報は数値のデバイス番号（st_dev。例 "16777234"）を含むため、
// macOS の再起動などでデバイス番号が変わると同じディレクトリでも「別物」と判定されてしまう。
// このストアは、運用者が明示的に実行するオフライン処理で、変わっていないルートを
// ボリューム UUID ベースの安定した識別情報（stable identity）へ「再認証（re-attestation）」する。
// 処理は plan()（変更内容の棚卸し）→ begin()（DB にフェンス＝排他の印を立てる）→ complete()（ファイルと DB を書き換え）の 3 段階。
// テストは H2 インメモリ DB（MySQL 互換モード）と @TempDir の一時ディレクトリを使い、
// 実ファイルシステムの識別情報は StorageIdentityReader の差し替え（AtomicReference で値を切り替え）で模擬する。
class WorkspaceIdentityReattestationStoreTest {
    private static final ObjectMapper JSON = new ObjectMapper().enable(DeserializationFeature.USE_LONG_FOR_INTS);
    private static final String VOLUME = "0123456789abcdef0123456789abcdef";
    @TempDir Path temp;
    private Path root;
    private JdbcTemplate jdbc;
    private WorkspaceStorageGuard guard;
    private WorkspaceIdentityReattestationStore store;
    private WorktreeFiles worktrees;
    private AtomicReference<Identity> observed;
    private AtomicReference<Identity> numeric;
    private Identity legacy;
    private ObjectNode input;
    private ContextBinding binding;

    // 【補足】各テスト前の共通準備（JUnit 5 の @BeforeEach）:
    // 1. テストごとに別名の H2 DB を作り（UUID で衝突回避）、ManagedSchema.initialize で本番と同じテーブルを作成する。
    // 2. 一時ディレクトリ root をワークスペースのマウント先として設定し、検証済みリカバリ機能を有効化する。
    // 3. 識別情報リーダーを匿名クラスで用意する。read() は新形式、readLegacy() は旧形式（数値デバイス番号）を返し、
    //    それぞれ observed / numeric の AtomicReference をテストから書き換えて「ディスクの状態変化」を再現する。
    // 4. 旧形式の識別情報のままストレージを登録（guard.register）し、その後 observed をボリューム UUID 版に切り替える。
    //    これで「登録時は旧形式、現在は安定 ID が読める」という再認証の前提状態になる。
    // 5. 再認証リクエスト input（operationId・テナント・ストレージ・旧 physicalKey・ホスト・ボリューム）を組み立てる。
    @BeforeEach
    void setup() throws Exception {
        root = temp.toRealPath();
        var data = new DriverManagerDataSource("jdbc:h2:mem:reattest-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        ManagedSchema.initialize(data);
        jdbc = new ManagedSchemaJdbcTemplate(data);
        var manager = new DataSourceTransactionManager(data);
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        settings.getRuntimeBroker().setWorkspaceMounts(List.of(new WorkspaceMount("tenant", "storage", root.toString())));
        legacy = new Identity(root.toString(), "host", "16777234", "123", "2026-01-01T00:00:00Z");
        observed = new AtomicReference<>(legacy);
        numeric = new AtomicReference<>(legacy);
        StorageIdentityReader reader = new StorageIdentityReader() {
            public Identity read(Path path) { return observed.get(); }
            public Identity readLegacy(Path path) { return numeric.get(); }
        };
        guard = new WorkspaceStorageGuard(jdbc, manager, settings, reader);
        guard.register("tenant", "storage", UUID.randomUUID().toString());
        observed.set(new Identity(root.toString(), "host", VOLUME, "123", legacy.birthTime()));
        worktrees = mock(WorktreeFiles.class);
        store = new WorkspaceIdentityReattestationStore(jdbc, manager, guard, reader, worktrees);
        input = JSON.createObjectNode().put("type", WorkspaceIdentityReattestationStore.TYPE)
                .put("operationId", UUID.randomUUID().toString()).put("tenantId", "tenant").put("storageId", "storage")
                .put("physicalKey", LocalStorageOwners.physicalKey(legacy)).put("hostId", "host").put("volumeUuid", VOLUME);
        binding = new ContextBinding("tenant", "workspace", 1, "storage", ".", "config", 1);
    }

    // 【補足】正常系の一連の流れを検証する。
    // 1. 旧デバイス番号が変わる（再起動を模擬）と、旧形式のままでは guard.verify が失敗することを確認。
    // 2. plan() はマーカーファイルを書き換えない（読み取り専用の棚卸し）。
    // 3. begin() 後はフェンス中なので verify は引き続き失敗し、complete() 後に初めて成功する。
    // 4. 完了後: physical_id が安定 ID ベースの新キーになる／マーカーが version 3 になる／
    //    操作レコードに元マーカーの内容（Base64）が証跡として残る。
    // 5. 同じ plan で begin/complete を再実行しても mount_revision が増えない（冪等性）。
    // 6. 最後にボリューム UUID 自体が変わると verify が失敗する＝安定 ID がきちんと照合に使われている。
    @Test
    void explicitUpgradeRetainsOldEvidenceAndStableKeyAcrossTransientDeviceChange() throws Exception {
        byte[] original = Files.readAllBytes(root.resolve(WorkspaceStorageMarkers.FILE_NAME));
        guard.verify(binding);
        numeric.set(new Identity(root.toString(), legacy.hostId(), "16777229", legacy.inode(), legacy.birthTime()));
        assertThatThrownBy(() -> guard.verify(binding)).isInstanceOf(RuntimeException.class);
        JsonNode plan = store.plan(input);
        assertThat(Files.readAllBytes(root.resolve(WorkspaceStorageMarkers.FILE_NAME))).isEqualTo(original);
        store.begin(plan);
        assertThatThrownBy(() -> guard.verify(binding)).isInstanceOf(RuntimeException.class);
        store.complete(plan);
        guard.verify(binding);
        assertThat(guard.fileRoot(binding).get("device")).isEqualTo(numeric.get().device());
        assertThat(jdbc.queryForObject("SELECT physical_id FROM ma_storage", String.class))
                .isEqualTo(LocalStorageOwners.physicalKey(observed.get())).isNotEqualTo(input.path("physicalKey").asText());
        assertThat(JSON.readTree(Files.readString(root.resolve(WorkspaceStorageMarkers.FILE_NAME))).path("version").asInt()).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT phase FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", String.class))
                .isEqualTo("IDENTITY_REATTESTATION");
        assertThat(jdbc.queryForObject("SELECT request_json FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", String.class))
                .contains(Base64.getEncoder().encodeToString(original));
        long revision = jdbc.queryForObject("SELECT mount_revision FROM ma_storage_owner", Long.class);
        store.begin(plan);
        store.complete(plan);
        assertThat(jdbc.queryForObject("SELECT mount_revision FROM ma_storage_owner", Long.class)).isEqualTo(revision);
        observed.set(new Identity(root.toString(), "host", "a".repeat(32), "123", legacy.birthTime()));
        assertThatThrownBy(() -> guard.verify(binding)).isInstanceOf(RuntimeException.class);
    }

    // 【補足】再認証は「同じディレクトリのまま」であることが前提。ホスト・inode・作成時刻・ボリュームの
    // いずれかが変わっていれば plan() が identity_changed で拒否することを確認する（別物を誤って引き継がないため）。
    // また plan 後に登録情報（registration_revision）が変わると begin() が inventory_changed で拒否し、
    // その場合フェンス（fence_operation_id）が一切残らないこと＝失敗時に中途半端な排他状態を作らないことも検証する。
    @Test
    void refusesChangedInodeBirthHostVolumeAndUnlistedAliasWithoutInstallingFence() throws Exception {
        var stable = observed.get();
        for (Identity changed : List.of(new Identity(root.toString(), "foreign", VOLUME, "123", legacy.birthTime()),
                new Identity(root.toString(), "host", VOLUME, "124", legacy.birthTime()),
                new Identity(root.toString(), "host", VOLUME, "123", "2026-01-02T00:00:00Z"),
                new Identity(root.toString(), "host", "a".repeat(32), "123", legacy.birthTime()))) {
            observed.set(changed);
            assertThatThrownBy(() -> store.plan(input)).hasMessageContaining("identity_changed");
        }
        observed.set(stable);
        JsonNode plan = store.plan(input);
        jdbc.update("UPDATE ma_storage SET registration_revision = registration_revision + 1");
        assertThatThrownBy(() -> store.begin(plan)).hasMessageContaining("inventory_changed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
    }

    // 【補足】complete() 途中の失敗と再試行（retry）を検証する。
    // 1. begin 後にマーカーファイルが外部から書き換えられると complete() は marker_changed で失敗するが、
    //    フェンスは DB に残る（durable）。他の処理がその間にストレージを使わないようにするため。
    // 2. 内容の違う同じ operationId のリクエストは operation_conflict で拒否される。
    // 3. マーカーを元に戻し、前回の書き込み途中を模した一時ファイル（*.tmp、途中までのバイト列）を置いても、
    //    同一リクエストで complete() を再実行すれば最終内容（after）に正しく置き換わる。
    // 4. 完了後に登録情報が変わってから complete を呼ぶと committed_alias_changed で検出される。
    @Test
    void markerConflictLeavesDurableFenceAndExactRequestCanRetry() throws Exception {
        JsonNode plan = store.plan(input);
        store.begin(plan);
        Path marker = root.resolve(WorkspaceStorageMarkers.FILE_NAME);
        byte[] original = Files.readAllBytes(marker);
        Files.writeString(marker, "{}");
        assertThatThrownBy(() -> store.complete(plan)).hasMessageContaining("marker_changed");
        assertThat(jdbc.queryForObject("SELECT fence_operation_id FROM ma_storage", String.class)).isEqualTo(input.path("operationId").asText());
        var conflict = ((ObjectNode) plan).deepCopy().put("hostId", "other");
        assertThatThrownBy(() -> store.begin(conflict)).hasMessageContaining("operation_conflict");
        Files.write(marker, original);
        byte[] after = Base64.getDecoder().decode(plan.path("inventory").path("files").get(0).path("after").asText());
        Files.write(marker.resolveSibling(marker.getFileName() + "." + input.path("operationId").asText() + ".tmp"), java.util.Arrays.copyOf(after, 10),
                StandardOpenOption.CREATE_NEW);
        store.complete(plan);
        assertThat(Files.readAllBytes(marker)).isEqualTo(after);
        jdbc.update("UPDATE ma_storage SET registration_revision = registration_revision + 1");
        assertThatThrownBy(() -> store.complete(plan)).hasMessageContaining("committed_alias_changed");
    }

    // 【補足】ストレージを使用中の実行（member_count > 0）や保持者（holder_id）がいる間は complete() が
    // writers_active で拒否し、それらの値を勝手に消さないことを検証する。オフライン処理の前提が崩れていれば止めるため。
    @Test
    void activeHolderAndExecutionMembershipCannotBeClearedByTheUpgrade() throws Exception {
        JsonNode plan = store.plan(input);
        store.begin(plan);
        jdbc.update("UPDATE ma_storage_owner SET member_count = 1");
        assertThatThrownBy(() -> store.complete(plan)).hasMessageContaining("writers_active");
        assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner", Long.class)).isEqualTo(1);
        jdbc.update("UPDATE ma_storage_owner SET member_count = 0, holder_id = ?", "a".repeat(64));
        assertThatThrownBy(() -> store.complete(plan)).hasMessageContaining("writers_active");
        assertThat(jdbc.queryForObject("SELECT holder_id FROM ma_storage_owner", String.class)).isEqualTo("a".repeat(64));
    }

    // 【補足】同じホスト・同じルートを指す別の所有者行（別 physical_id）がある場合、
    // マーカーをコピーしただけの別所有者を統合してしまわないよう plan() が overlapping_owner で拒否することを確認する。
    @Test
    void copiedMarkerOnOverlappingOwnerDoesNotAuthorizeMerge() throws Exception {
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, mount_host_id, mount_root, storage_kind)"
                + " VALUES (?, 'host', ?, 'LOCAL')", "b".repeat(64), root.toString());
        assertThatThrownBy(() -> store.plan(input)).hasMessageContaining("overlapping_owner");
    }

    // 【補足】登録途中（FENCE_ONLY で revision 未確定）のエイリアス（同じ物理ストレージを指す論理ストレージ）が
    // あると plan() は alias_inventory_conflict で拒否し、操作レコードも作らないことを確認する。
    @Test
    void incompleteAliasRegistrationCannotJoinTheUpgrade() {
        jdbc.update("UPDATE ma_storage SET registration_state = 'FENCE_ONLY', registration_revision = NULL");
        assertThatThrownBy(() -> store.plan(input)).hasMessageContaining("alias_inventory_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'", Long.class)).isZero();
    }

    // 【補足】RUNNING のターン（エージェントへの 1 回の依頼処理）がある場合の扱いを検証する。
    // 原則は turn_active で拒否。例外として「Hosted Harness のリカバリ待ちで停止済み（parked）」、つまり
    // error_code = hosted_harness_recovery_blocked かつ送信試行済み（is_submission_attempted = TRUE）のターンだけは
    // 実行中ではないとみなして完了を許し、そのステータスとエラーコードは変えずに残す。
    // エラーコードが別物、または未送信の場合はまだ拒否されることも順に確認している。
    @Test
    void onlyAParkedHarnessTurnCanRetainItsStatusAcrossTheIdentityUpgrade() throws Exception {
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified,"
                + " workspace_id, workspace_generation, workspace_storage_id, cwd_relative, context_config_ref,"
                + " context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES ('tenant', 'session', 'qwen-code', 'ACTIVE', 1, 1, 'workspace', 1, 'storage', '.', 'config', 1, 'config', 'policy')");
        jdbc.update("INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest,"
                + " status, is_submission_attempted, gmt_create, gmt_modified, version)"
                + " VALUES ('tenant', 'session', 'turn', 'prompt', '[]', 'digest', 'RUNNING', TRUE, 1, 1, 1)");
        JsonNode plan = store.plan(input);
        store.begin(plan);
        assertThatThrownBy(() -> store.complete(plan)).hasMessageContaining("turn_active");
        jdbc.update("UPDATE ma_turn SET error_code = 'runtime_other_failure'");
        assertThatThrownBy(() -> store.complete(plan)).hasMessageContaining("turn_active");
        jdbc.update("UPDATE ma_turn SET error_code = 'hosted_harness_recovery_blocked', is_submission_attempted = FALSE");
        assertThatThrownBy(() -> store.complete(plan)).hasMessageContaining("turn_active");
        jdbc.update("UPDATE ma_turn SET is_submission_attempted = TRUE");
        store.complete(plan);
        assertThat(jdbc.queryForObject("SELECT status FROM ma_turn", String.class)).isEqualTo("RUNNING");
        assertThat(jdbc.queryForObject("SELECT error_code FROM ma_turn", String.class)).isEqualTo("hosted_harness_recovery_blocked");
    }

    // 【補足】セッション用 git ワークツリー（worktree）の識別アンカーが混在する場合の扱いを検証する。
    // アンカー文字列は旧形式 "(dev=…,ino=…):作成時刻" と新形式 "macos-volume/1:<ボリューム UUID>:<inode>:作成時刻" の 2 種類。
    // - session-legacy: ルートも完了情報も旧形式 → WorktreeFiles.reattest で新形式に変換される。
    // - session-stable: すべて新形式 → verify で照合するだけで、plan/identity は一切変更せずに引き継ぐ。
    // - session-mixed: ルートは旧形式・完了情報は新形式 → reattest 対象（モックは既存の新形式 identity を保持して返す）。
    // モック（Mockito の thenAnswer）は「旧形式アンカー以外で reattest が呼ばれたら例外」を投げ、
    // 新形式のワークツリーを誤って再変換していないことを保証する。reattest 2 回・verify 1 回の呼び出し回数も確認。
    // 最後に complete 後、3 セッションすべてが新しい physical_id・READY・revision 2 になっていることを検証する。
    @Test
    void mixedAnchorInventoryUpgradesLegacyWorktreesAndCarriesStableOnesUnchanged() throws Exception {
        String prefix = "macos-volume/1:" + VOLUME + ":";
        String legacyRoot = "(dev=1000003,ino=123):2026-01-01T00:00:00Z";
        String legacyCommon = "(dev=1000003,ino=124):2026-01-01T00:00:00Z";
        String stableRoot = prefix + "123:2026-01-01T00:00:00Z";
        String stableCommon = prefix + "124:2026-01-01T00:00:00Z";
        String legacyCompletion = completion("(dev=1000003,ino=201):2026-01-01T00:00:00Z",
                "(dev=1000003,ino=202):2026-01-01T00:00:00Z", "(dev=1000003,ino=203):2026-01-01T00:00:00Z");
        String stableCompletion = completion(prefix + "201:2026-01-01T00:00:00Z",
                prefix + "202:2026-01-01T00:00:00Z", prefix + "203:2026-01-01T00:00:00Z");
        Plan legacyCheckout = seedCheckout("session-legacy", legacyRoot, legacyCommon, legacyCompletion);
        Plan stableCheckout = seedCheckout("session-stable", stableRoot, stableCommon, stableCompletion);
        Plan mixedCheckout = seedCheckout("session-mixed", legacyRoot, legacyCommon, stableCompletion);
        when(worktrees.reattest(any(), any(), any())).thenAnswer(invocation -> {
            Plan plan = invocation.getArgument(0);
            String saved = invocation.getArgument(1);
            if (!plan.rootIdentity().startsWith("(dev=")) {
                throw new ManagedAgentException(409, "worktree_identity_conflict", "Offline re-attestation requires a legacy anchor.");
            }
            ObjectNode upgraded = (ObjectNode) JSON.valueToTree(plan);
            upgraded.put("rootIdentity", stableRoot).put("commonIdentity", stableCommon);
            String identity = JSON.readTree(saved).path("target").asText().startsWith("macos-volume/1:") ? saved : stableCompletion;
            return Map.of("plan", JSON.writeValueAsString(upgraded), "identity", identity);
        });
        JsonNode plan = store.plan(input);
        verify(worktrees, times(2)).reattest(any(), any(), any());
        verify(worktrees, times(1)).verify(any(), any());
        JsonNode rows = plan.path("inventory").path("worktrees");
        JsonNode stableRow = row(rows, stableCheckout.worktreeId());
        assertThat(stableRow.path("new_plan_json").asText()).isEqualTo(JSON.writeValueAsString(stableCheckout));
        assertThat(stableRow.path("new_identity_json").asText()).isEqualTo(stableCompletion);
        JsonNode mixedRow = row(rows, mixedCheckout.worktreeId());
        assertThat(mixedRow.path("new_identity_json").asText()).isEqualTo(stableCompletion);
        assertThat(JSON.readTree(mixedRow.path("new_plan_json").asText()).path("rootIdentity").asText()).isEqualTo(stableRoot);
        for (JsonNode file : plan.path("inventory").path("files")) {
            if (file.path("path").asText().contains(stableCheckout.worktreeId())) {
                assertThat(file.path("before").asText()).isEqualTo(file.path("after").asText());
            }
        }
        store.begin(plan);
        store.complete(plan);
        String nextKey = plan.path("inventory").path("newPhysicalKey").asText();
        assertThat(jdbc.queryForObject("SELECT plan_json FROM ma_session_worktree WHERE session_id = ?", String.class, "session-stable"))
                .isEqualTo(JSON.writeValueAsString(stableCheckout));
        assertThat(jdbc.queryForObject("SELECT identity_json FROM ma_session_worktree WHERE session_id = ?", String.class, "session-stable"))
                .isEqualTo(stableCompletion);
        assertThat(jdbc.queryForList("SELECT session_id FROM ma_session_worktree WHERE physical_id = ? AND state = 'READY' AND revision = 2",
                String.class, nextKey)).containsExactlyInAnyOrder("session-legacy", "session-stable", "session-mixed");
    }

    // 【補足】新形式アンカーでも (1) 別ボリューム UUID を指すもの、(2) ルートは新形式なのに完了情報が旧形式という
    // 世代の食い違いがあるもの、はどちらも worktree_identity_conflict で拒否し、フェンスを残さないことを確認する。
    @Test
    void stableAnchorsOutsideTheAttestedVolumeOrGenerationAreRefusedWithoutFence() throws Exception {
        String foreign = "macos-volume/1:" + "a".repeat(32) + ":";
        String stableRoot = "macos-volume/1:" + VOLUME + ":123:2026-01-01T00:00:00Z";
        String stableCommon = "macos-volume/1:" + VOLUME + ":124:2026-01-01T00:00:00Z";
        seedCheckout("session-foreign", foreign + "123:2026-01-01T00:00:00Z", foreign + "124:2026-01-01T00:00:00Z",
                completion(foreign + "201:2026-01-01T00:00:00Z", foreign + "202:2026-01-01T00:00:00Z", foreign + "203:2026-01-01T00:00:00Z"));
        assertThatThrownBy(() -> store.plan(input)).hasMessageContaining("worktree_identity_conflict");
        jdbc.update("DELETE FROM ma_session_worktree");
        seedCheckout("session-mixed-generation", stableRoot, stableCommon,
                completion("(dev=1000003,ino=201):2026-01-01T00:00:00Z", "(dev=1000003,ino=202):2026-01-01T00:00:00Z",
                        "(dev=1000003,ino=203):2026-01-01T00:00:00Z"));
        assertThatThrownBy(() -> store.plan(input)).hasMessageContaining("worktree_identity_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage WHERE fence_operation_id IS NOT NULL", Long.class)).isZero();
    }

    // 【補足】テスト用に完了済み（READY）のセッションワークツリーを 1 件作る補助メソッド。
    // DB（ma_session_worktree と対応する操作レコード）と、ディスク上の .qwen-managed-worktrees/<id>.json（計画）・
    // <id>.ready（完了時の識別情報）の両方を揃える。本番ストアは DB とファイルの一致を確認するため両方必要。
    private Plan seedCheckout(String sessionId, String rootIdentity, String commonIdentity, String identityJson) throws Exception {
        String worktreeId = UUID.randomUUID().toString().replace("-", "");
        String directory = ".qwen-managed-worktrees/" + worktreeId;
        Plan plan = new Plan("tenant", "workspace", 1, "storage", "project", "config", 1, root.toString(),
                rootIdentity, "project", ".", root.resolve("project/.git").toString(), commonIdentity,
                null, "a".repeat(40), worktreeId, directory, directory, "worktree-managed-" + worktreeId);
        String planJson = JSON.writeValueAsString(plan);
        String operationId = "worktree-op-" + worktreeId;
        new WorkspaceOperations(jdbc, "tenant").create(WorkspaceOperations.Kind.SESSION_WORKTREE, operationId,
                WorkspaceOperations.values("storage_id", "storage", "session_id", sessionId, "state", "READY"));
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                + " worktree_id, owner_actor_key, state, revision, plan_json, identity_json, operation_id, failure_code,"
                + " gmt_create, gmt_modified) VALUES ('tenant', ?, 'workspace', 'storage', ?, ?, 'actor', 'READY', 1, ?, ?, ?, NULL, 1, 1)",
                sessionId, input.path("physicalKey").asText(), worktreeId, planJson, identityJson, operationId);
        Path container = Files.createDirectories(root.resolve(".qwen-managed-worktrees"));
        Files.writeString(container.resolve(worktreeId + ".json"), planJson);
        Files.writeString(container.resolve(worktreeId + ".ready"), identityJson);
        return plan;
    }

    // 【補足】ワークツリー完了時の識別情報 JSON（作業ツリー本体・.git ファイル・gitdir それぞれのアンカー）を作る。
    private String completion(String target, String gitfile, String gitdirIdentity) {
        return JSON.createObjectNode().put("target", target).put("gitfile", gitfile)
                .put("gitdir", root.resolve(".git/worktrees/checkout").toString())
                .put("gitdirIdentity", gitdirIdentity).toString();
    }

    // 【補足】plan の inventory.worktrees 配列から worktree_id が一致する行を探す。無ければテスト失敗。
    private static JsonNode row(JsonNode rows, String worktreeId) {
        for (JsonNode row : rows) {
            if (worktreeId.equals(row.path("worktree_id").asText())) {
                return row;
            }
        }
        throw new AssertionError("Missing worktree row " + worktreeId);
    }
}
