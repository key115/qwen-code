package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceRecoveryProtocol;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageMarkers.Marker;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.AccessDeniedException;
import java.nio.file.AccessMode;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.function.Supplier;
import java.util.stream.Collectors;

// 【補足】このファイルの役割: ローカルディスク上のワークスペース用ストレージ（マウントされたディレクトリ）が、
// DB（ma_storage / ma_storage_owner テーブル）に登録された「本物」と同一であることを保証する番人（guard）。
// 「検証付きワークスペース回復（verified workspace recovery）」機能が有効なときだけ実質的に動く。
// 主な責務:
//   1. register / registerCreated: ディレクトリの物理的な識別情報（ホスト ID・デバイス・inode・作成時刻）を
//      DB に登録し、同じ内容のマーカーファイル（WorkspaceStorageMarkers）をディレクトリ内に書く
//   2. verify / verifyLocked / verifyProbe: ツール実行やファイル操作の前に、DB・実ディレクトリ・マーカーの
//      三者が一致しているか、cwd がルート配下の実ディレクトリかを確認する
//   3. fence / restoreOriginal / migration*: 保守作業（回復・移行）の間ストレージを「隔離（FENCED）」し、
//      終わったら READY に戻す状態遷移を管理する
// マウント状態（mount_state）の遷移: UNVERIFIED →(登録完了) READY →(fence) FENCED →(restoreOriginal) READY。
// 遷移のたびに mount_revision を増やし、古い操作 ID での二重実行を楽観的ロックで弾く。
// 主な呼び出し元: JdbcWorkspaceExecutionStore（verifyProbe ほか）、WorkspaceFileStore、WorkspaceRecoveryStore、
// WorkspaceMigrationStore、および server モジュールの保守用 CLI（maintenance/WorkspaceStorageRegistrationMain など）。
// 失敗はほぼすべて WorkspaceExecutionStore.unavailable() に集約され、「安全側に倒して利用不可にする」設計。
@Component
public class WorkspaceStorageGuard {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final Map<Storage, Path> roots;
    private final WorkspaceCreationRoots createdRoots;
    private final boolean enabled;
    private final StorageIdentityReader identities;
    private JdbcSshWorkspaceStore ssh;
    private final ObjectMapper json = new ObjectMapper();
    private final WorkspaceStorageMarkers markers = new WorkspaceStorageMarkers(json);

    // 【補足】ssh は SSH ノード上のワークスペース用ストア。SSH ノードが設定されていなければ null のまま
    // （configureSsh で設定）。ssh.verify() が true を返したバインディングはローカル検証を省略する。
    //
    // 【補足】コンストラクタ: 検証付き回復は Linux / macOS 専用（inode やデバイス番号の取得に依存するため）。
    // 設定のワークスペースマウント一覧を (テナント, ストレージ) → ルートパス の Map にし、重複があれば起動失敗にする。
    @Autowired
    public WorkspaceStorageGuard(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
            ManagedAgentSettings properties, StorageIdentityReader identities) {
        if (properties.getRuntimeBroker().isVerifiedWorkspaceRecoveryEnabled()
                && !List.of("Linux", "Mac OS X").contains(System.getProperty("os.name"))) {
            throw new IllegalStateException("Verified Workspace recovery requires Linux or macOS");
        }
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.enabled = properties.getRuntimeBroker().isVerifiedWorkspaceRecoveryEnabled();
        this.identities = identities;
        this.createdRoots = new WorkspaceCreationRoots(jdbc, properties);
        this.roots = enabled ? properties.getRuntimeBroker().getWorkspaceMounts().stream()
                .collect(Collectors.toMap(mount -> new Storage(mount.tenantId(), mount.storageId()),
                        mount -> Path.of(mount.root()), (left, right) -> {
                            throw new IllegalStateException("Workspace storage mount is duplicated");
                        })) : Map.of();
    }

    public boolean enabled() {
        return enabled;
    }

    @Autowired
    void configureSsh(JdbcSshWorkspaceStore store, ManagedAgentSettings properties) {
        this.ssh = properties.getRuntimeBroker().getSsh().getNodes().isEmpty() ? null : store;
    }

    // 【補足】保守用 CLI（server の WorkspaceStorageRegistrationMain の inspect サブコマンド）向けの診断出力。
    // 例外を投げずに "state=ready revision=1 ... identity=match marker=match registration=valid" のような
    // 1 行の文字列を返す。identity / marker はそれぞれ match / mismatch / unavailable の 3 値で、
    // 「読めなかった」と「読めたが違った」を区別して運用者が原因を切り分けられるようにしている。
    // valid の条件は状態ごとに異なる（READY: revision>0 かつ実行中操作なし、FENCED: 操作 ID あり、
    // UNVERIFIED: revision=0）。Java では && が || より優先されるので、3 つの AND 条件の OR として読む。
    public String inspect(String tenantId, String storageId) {
        if (!enabled) {
            return "disabled";
        }
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, tenantId, storageId);
        Path root = configuredRoot(tenantId, storageId);
        if (root == null) {
            return "unconfigured";
        }
        var alias = LocalStorageOwners.alias(jdbc, tenantId, storageId, false);
        if (alias == null || !(alias.get("physical_id") instanceof String physical)) {
            return "unverified";
        }
        Registration row = row(physical, false);
        if (row == null) {
            return "unverified";
        }
        String identityStatus = "unavailable";
        try {
            Identity current = identity(root);
            identityStatus = "mismatch";
            requireMatching(row, current, tenantId, storageId);
            identityStatus = "match";
        } catch (RuntimeException error) {
            // Keep unreadable identity distinct from a verified mismatch.
            // 識別情報を読み取れない場合と、読み取って不一致を確認した場合を区別する。
        }
        String markerStatus = "match";
        try {
            if (!marker(row).equals(markers.read(markerRoot(marker(row), root, false)))) {
                markerStatus = "mismatch";
            }
        } catch (RuntimeException error) {
            markerStatus = "unavailable";
        }
        boolean held = row.holderKey() != null || row.bindingId() != null
                || row.runtimeGeneration() != null || row.runtimeSessionId() != null
                || occupied(physical, false);
        boolean valid = "READY".equals(row.state()) && row.revision() > 0
                && row.operationId() == null && validId(row.completedOperationId())
                || "FENCED".equals(row.state()) && row.revision() > 0
                && validId(row.operationId()) && row.completedOperationId() == null
                || "UNVERIFIED".equals(row.state()) && row.revision() == 0;
        return "state=" + row.state().toLowerCase(Locale.ROOT) + " revision=" + row.revision()
                + " operation=" + row.operationId() + " completed=" + row.completedOperationId()
                + " holder=" + held + " identity=" + identityStatus + " marker=" + markerStatus
                + " registration=" + (valid ? "valid" : "invalid");
    }

    // 【補足】回復・移行の作業中に取り出しておく「登録内容のスナップショット」。後で
    // verifyCapturedRegistration() に渡し、作業中に登録が書き換わっていないことを確認するのに使う。
    public record RecoveryRegistration(String tenantId, String storageId, String registrationId,
            long mountRevision, String fenceOperationId, String root, String hostId,
            String device, String inode, String birthTime) {
    }

    // 【補足】FENCED（隔離中）のストレージについて、DB の登録と実ディレクトリ・マーカーが一致することを
    // ロック付きで確認し、登録内容を返す。回復処理（WorkspaceRecoveryStore など）が作業前の基準として使う。
    public RecoveryRegistration recoveryRegistration(String tenantId, String storageId,
            long revision, String operationId) {
        requireOwnedRoot(tenantId, storageId);
        if (!enabled || !validId(operationId)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return authorityRead(() -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenantId);
            String physical = LocalStorageOwners.lockCovered(jdbc, tenantId, storageId);
            Registration saved = row(physical, true);
            requireFenced(saved, physical, revision, operationId);
            Path original = root(tenantId, storageId);
            requireMatching(saved, identity(original), tenantId, storageId);
            if (!marker(saved).equals(markers.read(original))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return new RecoveryRegistration(tenantId, storageId, saved.registrationId(), revision,
                    operationId, saved.root(), saved.hostId(), saved.device(), saved.inode(), saved.birthTime());
        });
    }

    void verifyCapturedRegistration(RecoveryRegistration expected) {
        requireOwnedRoot(expected.tenantId(), expected.storageId());
        authorityRead(() -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, expected.tenantId());
            String physical = LocalStorageOwners.lockCovered(jdbc, expected.tenantId(), expected.storageId());
            Registration saved = row(physical, true);
            requireFenced(saved, physical, expected.mountRevision(), expected.fenceOperationId());
            var metadata = new RecoveryRegistration(expected.tenantId(), expected.storageId(), saved.registrationId(),
                    saved.revision(), saved.operationId(), saved.root(), saved.hostId(), saved.device(), saved.inode(), saved.birthTime());
            if (!metadata.equals(expected) || !physical.equals(LocalStorageOwners.physicalKey(new Identity(
                    saved.root(), saved.hostId(), saved.device(), saved.inode(), saved.birthTime())))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return null;
        });
    }

    // 【補足】既にトランザクション内ならそのまま実行し、そうでなければ新しいトランザクションで実行する。
    // FOR UPDATE のロックはトランザクション内でしか意味を持たないため、必ずどちらかの中で読む。
    private <T> T authorityRead(Supplier<T> action) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            return action.get();
        }
        return transaction.execute(status -> action.get());
    }

    // 【補足】FENCED 状態で、期待した revision・操作 ID と一致し、保持者（holder）・バインディング・Runtime の
    // いずれにも使われておらず、実行メンバーもいないことを要求する。1 つでも外れれば利用不可。
    private void requireFenced(Registration saved, String physical, long revision, String operationId) {
        if (saved == null || !"FENCED".equals(saved.state()) || saved.revision() != revision
                || !operationId.equals(saved.operationId()) || saved.holderKey() != null
                || saved.bindingId() != null || saved.runtimeGeneration() != null
                || saved.runtimeSessionId() != null || !validId(saved.registrationId())
                || saved.completedOperationId() != null || occupied(physical, true)) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】ツール実行などでワークスペースを使う前の標準検証。順序:
    //   1. SSH ノード上のバインディングなら SSH 側の検証で完了
    //   2. ストレージ ID が別種別（SSH_LOCAL 等）の別名でないことを確認
    //   3. 機能が無効なら何もしない（従来どおり検証なしで通す）
    //   4. 移行作業中でないこと（WorkspaceMigrationAdmission）を確認し、ロックなしで詳細検証
    public void verify(ContextBinding binding) {
        if (ssh != null && ssh.verify(binding)) {
            return;
        }
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        if (!enabled) {
            return;
        }
        WorkspaceMigrationAdmission.requireOpen(jdbc, binding.getTenantId(), binding.getStorageId());
        verify(binding.getTenantId(), binding.getStorageId(), binding.getCwdRelative(), false);
    }

    // 【補足】verify() のロック付き版。行を FOR UPDATE で読み、呼び出し元のトランザクションが終わるまで
    // 登録状態が変わらないようにする。
    void verifyLocked(ContextBinding binding) {
        if (ssh != null && ssh.verify(binding)) {
            return;
        }
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        if (enabled) {
            WorkspaceMigrationAdmission.requireOpen(jdbc, binding.getTenantId(), binding.getStorageId());
            verify(binding.getTenantId(), binding.getStorageId(), binding.getCwdRelative(), true);
        }
    }

    // 【補足】保守回復（WorkspaceMaintenanceRecovery）用。機能が無効なら検証できないので拒否する
    // （通常の verify() とは逆に、無効時は通さない）。移行中チェックも行わない。
    void verifyMaintenanceRecovery(ContextBinding binding) {
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        if (!enabled) {
            throw WorkspaceExecutionStore.unavailable();
        }
        verify(binding.getTenantId(), binding.getStorageId(), binding.getCwdRelative(), true);
    }

    public Path createdStorageRoot(String tenantId, String storageId) {
        return createdRoots.resolve(tenantId, storageId, false);
    }

    Path verifiedRoot(ContextBinding binding) {
        if (!enabled) {
            throw WorkspaceExecutionStore.unavailable();
        }
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        verify(binding);
        return root(binding.getTenantId(), binding.getStorageId());
    }

    // 【補足】読み取り専用操作用。移行中でも読み取りは許す requireOpenForRead を使い、行ロックも取らない。
    Path verifiedRootForRead(ContextBinding binding) {
        if (!enabled) {
            throw WorkspaceExecutionStore.unavailable();
        }
        String tenant = binding.getTenantId();
        String storage = binding.getStorageId();
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, tenant, storage);
        WorkspaceMigrationAdmission.requireOpenForRead(jdbc, tenant, storage);
        return verify(tenant, storage, binding.getCwdRelative(), row(LocalStorageOwners.key(jdbc, tenant, storage, false), false));
    }

    Map<String, String> fileRoot(ContextBinding binding) {
        return fileRoot(verifiedRoot(binding));
    }

    Map<String, String> fileRootForRead(ContextBinding binding) {
        return fileRoot(verifiedRootForRead(binding));
    }

    // 【補足】ファイル操作側（WorkspaceFileStore など）に渡す、ルートパスとデバイス・inode の組。
    // 操作の直前に同じディレクトリかを再確認できるようにするため【推測】。
    private Map<String, String> fileRoot(Path path) {
        try {
            Identity actual = identities.readLegacy(path);
            return Map.of("root", path.toString(), "device", actual.device(), "inode", actual.inode());
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    // 【補足】サーバーが自分で作成したストレージルート（WorkspaceCreationRoots）を登録する。作成時に
    // 記録した期待識別情報（expectedIdentity）と実物が一致することも確認する。
    void registerCreated(String tenantId, String storageId, String operationId) {
        var root = createdRoots.registration(tenantId, storageId, true);
        if (root == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        register(tenantId, storageId, operationId, root.path(), root.expectedIdentity());
    }

    // 【補足】設定ファイルでマウントされた既存ディレクトリを登録する（保守用 CLI の register サブコマンド）。
    public void register(String tenantId, String storageId, String operationId) {
        register(tenantId, storageId, operationId, root(tenantId, storageId), null);
    }

    // 【補足】登録の本体。ディスク書き込み（マーカー作成）を DB トランザクションの外で行うため、
    // 2 つのトランザクションに分けた 2 段階処理になっている:
    //   1. 第 1 トランザクション: 配置ドメインをロックし、他ストレージと物理的に重ならないことを確認。
    //      ma_storage（別名）と ma_storage_owner（物理行）を用意し、UNVERIFIED 行に識別情報と新しい
    //      registrationId を記録する。既に READY なら再登録（冪等）として扱う
    //   2. トランザクション外: マーカーファイルを書き出す（READY なら既存マーカーと一致するかだけ確認）
    //   3. 第 2 トランザクション: もう一度ロックして、DB・実ディレクトリ・マーカーが一致することを再確認し、
    //      UNVERIFIED → READY（revision 0 → 1）に遷移させ、別名を REGISTERED にする
    // operationId は同じ登録操作の再実行を識別するための UUID で、途中で落ちても同じ ID でやり直せる。
    // 2 段階に分けるのは、ファイル I/O 中に DB ロックを保持し続けないため【推測】。
    private void register(String tenantId, String storageId, String operationId, Path root, Identity expectedIdentity) {
        if (!enabled || !validId(operationId)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        WorkspaceStorageKindGuard.requireFreshTransaction();
        Identity identity = expectedIdentity == null ? identity(root) : identity(root, expectedIdentity);
        if (expectedIdentity != null && !expectedIdentity.equals(identity)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        String key = LocalStorageOwners.physicalKey(identity);
        Registration prepared = transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenantId);
            requireNonOverlapping(identity);
            if (expectedIdentity != null) {
                Registration existing = row(key, true);
                if (existing != null && (!tenantId.equals(existing.tenantId()) || !storageId.equals(existing.storageId()))) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
            WorkspaceStorageKindGuard.requireLocalAlias(jdbc, tenantId, storageId);
            prepareAlias(tenantId, storageId, key, operationId);
            jdbc.update("INSERT INTO ma_storage_owner"
                    + " (physical_id, tenant_id, storage_id) VALUES (?, ?, ?)"
                    + " ON DUPLICATE KEY UPDATE physical_id = physical_id",
                    key, tenantId, storageId);
            Registration row = row(key, true);
            requireNoExecutionMembers(key);
            if (row == null || row.holderKey() != null || row.bindingId() != null
                    || row.runtimeGeneration() != null || row.runtimeSessionId() != null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if ("READY".equals(row.state()) && row.operationId() == null && row.revision() > 0) {
                requireMatching(row, identity, tenantId, storageId);
                return row;
            }
            if (!"UNVERIFIED".equals(row.state())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (row.operationId() == null && row.registrationId() == null) {
                String registrationId = UUID.randomUUID().toString();
                jdbc.update("UPDATE ma_storage_owner SET tenant_id = ?, storage_id = ?,"
                        + " mount_operation_id = ?, mount_root = ?, mount_host_id = ?,"
                        + " mount_device = ?, mount_inode = ?, mount_birth_time = ?, mount_registration_id = ?"
                        + " WHERE physical_id = ? AND storage_kind = 'LOCAL' AND mount_state = 'UNVERIFIED'",
                        tenantId, storageId, operationId, identity.root(), identity.hostId(),
                        identity.device(), identity.inode(), identity.birthTime(), registrationId, key);
                return row(key, true);
            }
            if (!operationId.equals(row.operationId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireMatching(row, identity, tenantId, storageId);
            return row;
        });
        if (prepared == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Marker marker = marker(prepared);
        Path metadataRoot = markerRoot(marker, root, !"READY".equals(prepared.state()));
        if ("READY".equals(prepared.state())) {
            requireMatching(prepared, identity(root), tenantId, storageId);
            if (!marker.equals(markers.read(metadataRoot))) {
                throw WorkspaceExecutionStore.unavailable();
            }
        } else {
            markers.publish(metadataRoot, marker);
        }
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenantId);
            WorkspaceStorageKindGuard.requireLocalAlias(jdbc, tenantId, storageId);
            prepareAlias(tenantId, storageId, key, operationId);
            Registration row = row(key, true);
            requireNoExecutionMembers(key);
            if (row == null || row.holderKey() != null || row.bindingId() != null
                    || row.runtimeGeneration() != null || row.runtimeSessionId() != null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireMatching(row, identity(root), tenantId, storageId);
            if (!marker.equals(marker(row)) || !marker.equals(markers.read(metadataRoot))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if ("READY".equals(row.state()) && row.operationId() == null && row.revision() > 0) {
                completeAlias(tenantId, storageId, key);
                return;
            }
            if (!"UNVERIFIED".equals(row.state()) || !operationId.equals(row.operationId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            int changed = jdbc.update("UPDATE ma_storage_owner"
                    + " SET mount_state = 'READY', mount_revision = mount_revision + 1,"
                    + " mount_operation_id = NULL, mount_completed_operation_id = ? WHERE physical_id = ? AND storage_kind = 'LOCAL' "
                    + " AND mount_state = 'UNVERIFIED' AND mount_operation_id = ?"
                    + " AND mount_revision = 0", operationId, key, operationId);
            if (changed != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
            completeAlias(tenantId, storageId, key);
        });
    }

    // 【補足】論理ストレージ（ma_storage: テナント + ストレージ ID）を物理ストレージ（physical_id）に結び付ける
    // 「別名（alias）」行を用意する。INSERT ... ON DUPLICATE KEY UPDATE（MySQL の upsert）で、
    // 既存行があれば未設定の列だけを埋める（COALESCE）。最後に読み直して、物理 ID・種別・登録状態・
    // 登録要求の operationId がすべて期待どおりかを確認する。
    private void prepareAlias(String tenant, String storage, String physical, String operation) {
        String request = "{\"schemaVersion\":1,\"operationId\":\"" + operation + "\"}";
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                + " storage_kind, registration_json, gmt_create, gmt_modified) VALUES (?, ?, ?, 'LOCAL', ?, " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")"
                + " ON DUPLICATE KEY UPDATE gmt_modified = CASE WHEN physical_id IS NULL OR registration_json IS NULL OR storage_kind = 'UNREGISTERED' THEN VALUES(gmt_modified) ELSE gmt_modified END, physical_id = COALESCE(physical_id, VALUES(physical_id)),"
                + " storage_kind = CASE WHEN storage_kind = 'UNREGISTERED' THEN 'LOCAL' ELSE storage_kind END,"
                + " registration_json = COALESCE(registration_json, VALUES(registration_json))",
                tenant, storage, physical, request);
        var alias = LocalStorageOwners.alias(jdbc, tenant, storage, true);
        if (alias == null || !physical.equals(alias.get("physical_id")) || !"LOCAL".equals(alias.get("storage_kind"))
                || !List.of("FENCE_ONLY", "REGISTERED").contains(alias.get("registration_state"))
                || alias.get("fence_operation_id") != null
                || !operation.equals(WorkspaceRecoveryProtocol.parse((String) alias.get("registration_json")).path("operationId").asText())) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】別名行を REGISTERED にして登録完了とする。更新件数が 1 でなければ前提が崩れているので拒否。
    private void completeAlias(String tenant, String storage, String physical) {
        if (jdbc.update("UPDATE ma_storage SET gmt_modified = CASE WHEN registration_state <> 'REGISTERED' OR registration_revision IS NULL THEN " + ManagedSchemaTime.SQL_NOW + " ELSE gmt_modified END, registration_state = 'REGISTERED', registration_revision = COALESCE(registration_revision, 1) WHERE tenant_id = ? AND storage_id = ? AND physical_id = ? AND storage_kind = 'LOCAL'",
                tenant, storage, physical) != 1) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】保守作業の前にストレージを隔離（READY → FENCED）する。保守用 CLI の fence サブコマンドなどから呼ばれる。
    // 移行（STORAGE_MIGRATION）操作が進行中なら、その操作が指定した fenceOperationId と一致する場合だけ許可する。
    // 既に同じ revision・操作 ID で FENCED なら何もしない（冪等）。条件付き UPDATE が 1 件でなければ、
    // 誰かが使用中（holder / binding / runtime が非 NULL）か revision がずれているので拒否する。
    public void fence(String tenantId, String storageId, long revision, String operationId) {
        requireOwnedRoot(tenantId, storageId);
        if (!enabled || !validId(operationId)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenantId);
            WorkspaceStorageKindGuard.requireLocalAlias(jdbc, tenantId, storageId);
            String migration = WorkspaceMigrationAdmission.owner(jdbc, tenantId, storageId);
            if (migration != null) {
                var saved = new WorkspaceOperations(jdbc, tenantId).find(
                        WorkspaceOperations.Kind.STORAGE_MIGRATION, migration, false);
                if (saved == null || !operationId.equals(WorkspaceRecoveryProtocol.parse((String) saved.get("request_json"))
                        .path("fenceOperationId").asText())) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
            String physical = LocalStorageOwners.lockCovered(jdbc, tenantId, storageId);
            Registration current = row(physical, true);
            requireNoExecutionMembers(physical);
            if (current != null && "FENCED".equals(current.state())
                    && current.revision() == revision && operationId.equals(current.operationId())) {
                return;
            }
            verify(tenantId, storageId, ".", true);
            int changed = jdbc.update("UPDATE ma_storage_owner"
                    + " SET mount_state = 'FENCED', mount_operation_id = ?,"
                    + " mount_completed_operation_id = NULL"
                    + " WHERE physical_id = ? AND storage_kind = 'LOCAL'"
                    + " AND mount_state = 'READY' AND mount_revision = ?"
                    + " AND holder_id IS NULL AND binding_id IS NULL"
                    + " AND runtime_generation IS NULL AND runtime_session_id IS NULL",
                    operationId, physical, revision);
            if (changed != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
        });
    }

    // 【補足】隔離を解除して元のディレクトリで READY に戻す（FENCED → READY、revision + 1）。
    // 既に戻し済み（revision が +1 済みで completedOperationId が同じ）なら、実物の一致だけ確認して終わる（冪等）。
    // 移行操作が進行中なら、元に戻すと移行と競合するので拒否する。
    public void restoreOriginal(String tenantId, String storageId, long revision,
            String operationId) {
        requireOwnedRoot(tenantId, storageId);
        if (!enabled || !validId(operationId)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Path root = root(tenantId, storageId);
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenantId);
            WorkspaceStorageKindGuard.requireLocalAlias(jdbc, tenantId, storageId);
            if (WorkspaceMigrationAdmission.owner(jdbc, tenantId, storageId) != null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            String physical = LocalStorageOwners.lockCovered(jdbc, tenantId, storageId);
            Registration row = row(physical, true);
            if (row != null && "READY".equals(row.state())
                    && row.revision() == revision + 1 && row.operationId() == null
                    && operationId.equals(row.completedOperationId())) {
                requireMatching(row, identity(root), tenantId, storageId);
                if (!marker(row).equals(markers.read(root))) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                return;
            }
            requireNoExecutionMembers(physical);
            if (row == null || !"FENCED".equals(row.state())
                    || row.revision() != revision || !operationId.equals(row.operationId())
                    || row.holderKey() != null || row.bindingId() != null
                    || row.runtimeGeneration() != null || row.runtimeSessionId() != null) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireMatching(row, identity(root), tenantId, storageId);
            if (!marker(row).equals(markers.read(root))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            int changed = jdbc.update("UPDATE ma_storage_owner"
                    + " SET mount_state = 'READY', mount_revision = mount_revision + 1,"
                    + " mount_operation_id = NULL, mount_completed_operation_id = ?"
                    + " WHERE physical_id = ? AND storage_kind = 'LOCAL' AND mount_state = 'FENCED'"
                    + " AND mount_revision = ? AND mount_operation_id = ?",
                    operationId, physical, revision, operationId);
            if (changed != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
        });
    }

    // 【補足】詳細検証の本体。READY かつ実行中の操作がないこと、DB と実ディレクトリの識別情報が一致すること、
    // 識別情報の履歴（verifyHistory）、マーカーの一致を確認し、さらに cwd がルート配下の実ディレクトリ
    // （シンボリックリンクではなく、toRealPath() が自分自身）であることを確かめる。
    // cwd に "../" を含めてルート外へ出る、リンク経由で別の場所を指す、といったパス脱出を防ぐ目的。
    private void verify(String tenantId, String storageId, String cwd, boolean lock) {
        verify(tenantId, storageId, cwd, row(key(tenantId, storageId), lock));
    }

    private Path verify(String tenantId, String storageId, String cwd, Registration row) {
        Path root = root(tenantId, storageId);
        Identity actual = identity(root);
        if (row == null || !"READY".equals(row.state()) || row.operationId() != null
                || row.revision() <= 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
        requireMatching(row, actual, tenantId, storageId);
        verifyHistory(tenantId, storageId, false);
        if (!marker(row).equals(markers.read(markerRoot(marker(row), root, false)))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Path directory = root.resolve(cwd).normalize();
        try {
            if (!directory.startsWith(root)
                    || !Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)
                    || !directory.toRealPath().equals(directory)) {
                throw WorkspaceExecutionStore.unavailable();
            }
        } catch (IOException | IllegalArgumentException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return root;
    }

    private void requireNoExecutionMembers(String physical) {
        if (occupied(physical, true)) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】物理ストレージを使っている実行メンバー数（member_count）が 1 以上なら「使用中」とみなす。
    private boolean occupied(String physical, boolean lock) {
        List<Number> counts = jdbc.query("SELECT member_count FROM ma_storage_owner WHERE physical_id = ?"
                + (lock ? " FOR UPDATE" : ""),
                (row, index) -> (Number) row.getObject("member_count"), physical);
        return !counts.isEmpty() && counts.getFirst().longValue() > 0;
    }

    private void verifyHistory(String tenantId, String storageId, boolean probe) {
        LocalStorageOwners.verifyHistory(jdbc, json, identities, tenantId, storageId, probe);
    }

    // Probe-only verification: identical structural checks to verify(), but
    // the cwd settlement probe classifies by the verdict — a momentary I/O
    // failure on an identity or marker read, or on the directory liveness
    // calls, is retryable-with-cause so the delivery machine re-arms the
    // operation and the refusal log keeps the cause. Everything structural
    // keeps the terminal unavailable(), and the shared acquire path above
    // is deliberately untouched: re-classifying inside verify() would flip
    // tool-turn verdicts.
    // 状態照会専用の検証。構造の検査自体は verify() と同じだが、cwd の確定を調べる照会では判定結果
    // によって分類する。識別情報やマーカーの読み取り、またはディレクトリの生存確認での一時的な I/O
    // 障害は、原因付きの再試行可能な結果とする。配信の状態機械は操作を再び実行可能にし、拒否ログには
    // 原因が残る。構造上の問題はすべて終端の unavailable() のままとする。上の共通の取得経路は意図的に
    // 変えない。verify() 自体で分類し直すとツールターンの判定まで変わるためである。
    public void verifyProbe(ContextBinding binding) {
        if (ssh != null && ssh.verify(binding)) {
            return;
        }
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, binding.getTenantId(), binding.getStorageId());
        if (!enabled) {
            return;
        }
        WorkspaceMigrationAdmission.requireOpen(jdbc, binding.getTenantId(), binding.getStorageId());
        verifyProbe(binding.getTenantId(), binding.getStorageId(),
                binding.getCwdRelative());
    }

    // 【補足】verify() と同じ検査を行うが、例外の種類で分類を変える:
    //   - IOException（一時的な読み取り失敗など）→ unavailableTransient(error)（再試行可能、原因つき）
    //   - 存在しない / 権限なし / 不正なパス / 構造の不一致 → unavailable()（終端、再試行しない）
    // 最後に checkAccess で READ と EXECUTE（ディレクトリに入る権限）があるかも確認する。
    private void verifyProbe(String tenantId, String storageId, String cwd) {
        Path root = root(tenantId, storageId);
        Identity actual;
        try {
            actual = identities.read(root);
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailableTransient(error);
        } catch (RuntimeException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Registration row = row(key(tenantId, storageId), false);
        if (row == null || !"READY".equals(row.state()) || row.operationId() != null
                || row.revision() <= 0) {
            throw WorkspaceExecutionStore.unavailable();
        }
        requireMatching(row, actual, tenantId, storageId);
        verifyHistory(tenantId, storageId, true);
        if (!marker(row).equals(markers.readProbe(markerRoot(marker(row), root, false)))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Path directory = root.resolve(cwd).normalize();
        try {
            if (!directory.startsWith(root)
                    || !Files.readAttributes(directory,
                            BasicFileAttributes.class,
                            LinkOption.NOFOLLOW_LINKS).isDirectory()
                    || !directory.toRealPath().equals(directory)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            directory.getFileSystem().provider().checkAccess(directory,
                    AccessMode.READ, AccessMode.EXECUTE);
        } catch (NoSuchFileException | AccessDeniedException
                | SecurityException | IllegalArgumentException error) {
            throw WorkspaceExecutionStore.unavailable();
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailableTransient(error);
        }
    }

    // 【補足】ma_storage_owner から LOCAL 種別の物理ストレージ行を 1 件読む。lock=true なら FOR UPDATE。
    // 返ってきた physical_id がキーと一致しない（照合順序などの違いで別行が当たる）場合は異常として拒否する。
    private Registration row(String key, boolean lock) {
        List<Registration> rows = jdbc.query("SELECT physical_id, tenant_id, storage_id, holder_id,"
                + " binding_id, runtime_generation, runtime_session_id,"
                + " mount_revision, mount_state, mount_operation_id, mount_root,"
                + " mount_host_id, mount_device, mount_inode, mount_birth_time, mount_registration_id,"
                + " mount_completed_operation_id"
                + " FROM ma_storage_owner WHERE physical_id = ? AND storage_kind = 'LOCAL'"
                + (lock ? " FOR UPDATE" : ""), (result, index) -> {
                    if (!key.equals(ManagedSchemaRows.identity(result, "physical_id"))) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                    return new Registration(
                        result.getString("tenant_id"), result.getString("storage_id"),
                        ManagedSchemaRows.identity(result, "holder_id"), result.getString("binding_id"),
                        result.getObject("runtime_generation", Long.class),
                        result.getString("runtime_session_id"), result.getLong("mount_revision"),
                        result.getString("mount_state"), result.getString("mount_operation_id"),
                        result.getString("mount_root"), result.getString("mount_host_id"),
                        result.getString("mount_device"), result.getString("mount_inode"),
                        result.getString("mount_birth_time"),
                        result.getString("mount_registration_id"),
                        result.getString("mount_completed_operation_id"));
                }, key);
        return rows.size() == 1 ? rows.getFirst() : null;
    }

    // 【補足】ここから下の migration* はストレージ移行（WorkspaceMigrationStore）用。移行元（READY か、
    // 指定 fence で FENCED）の登録を検証してスナップショットとして返す。
    RecoveryRegistration migrationSource(String tenant, String storage, long revision, String fence) {
        requireOwnedRoot(tenant, storage);
        WorkspaceStorageKindGuard.requireLocalAlias(jdbc, tenant, storage);
        return authorityRead(() -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
            String physical = LocalStorageOwners.lockCovered(jdbc, tenant, storage);
            Registration saved = row(physical, true);
            if (saved == null || saved.revision() != revision || !List.of("READY", "FENCED").contains(saved.state())
                    || "FENCED".equals(saved.state()) && !fence.equals(saved.operationId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireMatching(saved, identity(root(tenant, storage)), tenant, storage);
            if (!marker(saved).equals(markers.read(root(tenant, storage)))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return new RecoveryRegistration(tenant, storage, saved.registrationId(), revision, fence,
                    saved.root(), saved.hostId(), saved.device(), saved.inode(), saved.birthTime());
        });
    }

    Identity migrationIdentity(Path path) {
        return identity(path);
    }

    // 【補足】移行先ディレクトリ用のマーカー JSON を生成する。デバイス値が 32 桁の 16 進なら新形式（version 3）、
    // そうでなければ従来の数値形式（version 2）。
    byte[] migrationMarker(String tenant, String storage, Identity target, String registration) {
        requireOwnedRoot(tenant, storage);
        try {
            return json.writeValueAsBytes(new Marker(target.device().matches("[0-9a-f]{32}") ? 3 : 2,
                    tenant, storage, target.root(), target.hostId(),
                    target.device(), target.inode(), target.birthTime(), registration));
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    static Path migrationTemporary(Path root, String operation) {
        return root.resolve(WorkspaceStorageMarkers.FILE_NAME + "." + operation + ".tmp");
    }

    // 【補足】前回の移行が途中で止まって残った一時マーカーファイルを片付ける。安全のため、通常ファイルで
    // ハードリンク数が 1（他から参照されていない）、かつ中身が期待バイト列の先頭部分と一致する場合のみ削除する。
    // 想定外のファイルを消さないための慎重な確認である。
    void discardMigrationTemporary(Path root, byte[] expected, String operation) {
        Path temporary = migrationTemporary(root, operation);
        if (!Files.exists(temporary, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        try {
            if (!Files.isRegularFile(temporary, LinkOption.NOFOLLOW_LINKS)
                    || ((Number) Files.getAttribute(temporary, "unix:nlink", LinkOption.NOFOLLOW_LINKS)).longValue() != 1
                    || Files.size(temporary) > expected.length) {
                throw WorkspaceExecutionStore.unavailable();
            }
            byte[] partial = Files.readAllBytes(temporary);
            if (!Arrays.equals(partial, Arrays.copyOf(expected, partial.length))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Files.delete(temporary);
            try (FileChannel directory = FileChannel.open(root, StandardOpenOption.READ)) {
                directory.force(true);
            }
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】移行先のマーカーを古い内容から新しい内容へ原子的に差し替える。手順:
    //   1. 既に新しい内容なら何もしない（冪等）。古い内容でもなければ想定外として拒否
    //   2. 一時ファイルを作って書き込み、fsync する（既にあれば中身が完全一致するか確認）
    //   3. 権限を既存マーカーと揃え、ATOMIC_MOVE で正式な名前に置き換える
    //   4. ディレクトリと親ディレクトリを fsync し、最後に読み直して確認する
    void publishMigrationMarker(Path root, byte[] expectedBytes, RecoveryRegistration original, String operation) {
        requireOwnedRoot(original.tenantId(), original.storageId());
        Marker expected;
        try {
            expected = json.readValue(expectedBytes, Marker.class);
            Registration provenance = row(key(original.tenantId(), original.storageId()), false);
            if (provenance == null || !original.registrationId().equals(provenance.registrationId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Marker old = marker(provenance);
            Marker current = markers.read(root);
            if (expected.equals(current)) {
                return;
            }
            if (!old.equals(current)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Path temporary = migrationTemporary(root, operation);
            if (Files.exists(temporary, LinkOption.NOFOLLOW_LINKS)) {
                if (!Files.isRegularFile(temporary, LinkOption.NOFOLLOW_LINKS)
                        || ((Number) Files.getAttribute(temporary, "unix:nlink", LinkOption.NOFOLLOW_LINKS)).longValue() != 1
                        || Files.size(temporary) != expectedBytes.length
                        || !Arrays.equals(Files.readAllBytes(temporary), expectedBytes)) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            } else {
                try (FileChannel channel = FileChannel.open(temporary, StandardOpenOption.CREATE_NEW,
                        StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
                    ByteBuffer buffer = ByteBuffer.wrap(expectedBytes);
                    while (buffer.hasRemaining()) {
                        channel.write(buffer);
                    }
                    channel.force(true);
                }
                Files.setPosixFilePermissions(temporary, Files.getPosixFilePermissions(root.resolve(WorkspaceStorageMarkers.FILE_NAME),
                        LinkOption.NOFOLLOW_LINKS));
            }
            try (FileChannel channel = FileChannel.open(temporary, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
                channel.force(true);
            }
            Files.move(temporary, root.resolve(WorkspaceStorageMarkers.FILE_NAME), StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING);
            try (FileChannel directory = FileChannel.open(root, StandardOpenOption.READ)) {
                directory.force(true);
            }
            try (FileChannel directory = FileChannel.open(root.getParent(), StandardOpenOption.READ)) {
                directory.force(true);
            }
            if (!expected.equals(markers.read(root))) {
                throw WorkspaceExecutionStore.unavailable();
            }
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】移行の確定。移行先ディレクトリの識別情報で新しい物理行（READY、revision + 1）を作り、
    // 論理ストレージの別名（ma_storage.physical_id）を移行元から移行先に付け替える。
    // 移行元と同じホストであること、移行先のマーカーが期待どおりであることを事前に確認する。
    void promoteMigration(RecoveryRegistration source, Identity target, String registration, String operation) {
        requireOwnedRoot(source.tenantId(), source.storageId());
        transaction.executeWithoutResult(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, source.tenantId());
            requireNonOverlapping(target);
            recoveryRegistration(source.tenantId(), source.storageId(), source.mountRevision(), source.fenceOperationId());
            if (!source.hostId().equals(target.hostId()) || !target.equals(identity(Path.of(target.root())))
                    || !new String(migrationMarker(source.tenantId(), source.storageId(), target, registration), StandardCharsets.UTF_8)
                        .equals(markerJson(Path.of(target.root())))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            String previous = LocalStorageOwners.lockCovered(jdbc, source.tenantId(), source.storageId());
            String physical = LocalStorageOwners.physicalKey(target);
            if (physical.equals(previous)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            int created = jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, tenant_id, storage_id,"
                    + " mount_root, mount_host_id, mount_device, mount_inode, mount_birth_time, mount_registration_id,"
                    + " mount_revision, mount_state, mount_completed_operation_id) VALUES (?, 'LOCAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY', ?)",
                    physical, source.tenantId(), source.storageId(), target.root(), target.hostId(), target.device(), target.inode(),
                    target.birthTime(), registration, source.mountRevision() + 1, operation);
            if (created != 1 || jdbc.update("UPDATE ma_storage SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", physical_id = ?, registration_revision = registration_revision + 1 WHERE tenant_id = ? AND storage_id = ? AND physical_id = ? AND storage_kind = 'LOCAL'",
                    physical, source.tenantId(), source.storageId(), previous) != 1) {
                throw WorkspaceExecutionStore.unavailable();
            }
        });
    }

    private String markerJson(Path root) {
        try {
            return json.writeValueAsString(markers.read(root));
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private void requireNonOverlapping(Identity identity) {
        try {
            LocalStorageOwners.requireNonOverlapping(jdbc, identity);
        } catch (RuntimeBrokerException conflict) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】設定ファイルのマウント定義を優先し、なければサーバーが作成したルートを返す（どちらもなければ null）。
    Path configuredRoot(String tenantId, String storageId) {
        Path root = roots.get(new Storage(tenantId, storageId));
        return root == null ? createdStorageRoot(tenantId, storageId) : root;
    }

    private Path root(String tenantId, String storageId) {
        Path root = configuredRoot(tenantId, storageId);
        if (root == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return root;
    }

    Identity identity(Path root) {
        return LocalStorageOwners.identity(jdbc, identities, root);
    }

    Identity identity(Path root, Identity expected) {
        return LocalStorageOwners.identity(identities, root, expected);
    }

    // 【補足】DB の登録内容と実ディレクトリの識別情報が完全一致することを要求する。
    // 旧形式（device が 10 進数）で登録された行に対し、現在の読み取りが新形式（32 桁 16 進）を返した場合は、
    // 旧形式（readLegacy）で読み直して比較する。この互換処理がないと、形式変更だけで既存ストレージがすべて
    // 不一致扱いになってしまう。
    private void requireMatching(Registration row, Identity identity,
            String tenantId, String storageId) {
        if (row.device() != null && row.device().matches("[0-9]{1,20}")
                && identity.device().matches("[0-9a-f]{32}")) {
            try {
                Identity legacy = identities.readLegacy(Path.of(identity.root()));
                if (!identity.hostId().equals(legacy.hostId()) || !identity.inode().equals(legacy.inode())
                        || !identity.birthTime().equals(legacy.birthTime())) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                identity = legacy;
            } catch (IOException error) {
                throw WorkspaceExecutionStore.unavailable(error);
            }
        }
        var alias = LocalStorageOwners.alias(jdbc, tenantId, storageId, false);
        if (alias == null || !LocalStorageOwners.physicalKey(identity).equals(alias.get("physical_id"))
                || row.tenantId() == null || row.storageId() == null
                || !identity.root().equals(row.root()) || !identity.hostId().equals(row.hostId())
                || !identity.device().equals(row.device()) || !identity.inode().equals(row.inode())
                || !identity.birthTime().equals(row.birthTime()) || row.registrationId() == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    private Marker marker(Registration row) {
        return new Marker(row.device() != null && row.device().matches("[0-9a-f]{32}") ? 3 : 2,
                row.tenantId(), row.storageId(), row.root(), row.hostId(),
                row.device(), row.inode(), row.birthTime(), row.registrationId());
    }

    Path reattestationMarkerRoot(String physical) {
        Registration saved = row(physical, false);
        if (!enabled || saved == null || saved.root() == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return markerRoot(marker(saved), Path.of(saved.root()), false);
    }

    // 【補足】共有インポートされたディレクトリ（設定にないが共有ストレージとして取り込まれたもの）は、
    // 他と共有されているため隔離・回復・移行のような排他的な保守操作を許可しない（409 エラー）。
    void requireOwnedRoot(String tenant, String storage) {
        if (sharedImport(tenant, storage)) {
            throw new RuntimeBrokerException(409, "workspace_shared_directory",
                    "Shared imported directories do not support exclusive storage maintenance.", false);
        }
    }

    private boolean sharedImport(String tenant, String storage) {
        return WorkspaceCreationRoots.sharedStorage(storage) && !roots.containsKey(new Storage(tenant, storage));
    }

    // 【補足】マーカーの置き場所。共有インポートされたディレクトリにはマーカーを書き込めない（他者の
    // ディレクトリを汚さない）ため、サーバー側のメタデータ用ディレクトリに置く。それ以外はルート直下。
    private Path markerRoot(Marker marker, Path root, boolean create) {
        return sharedImport(marker.tenantId(), marker.storageId())
                ? createdRoots.importedMetadataDirectory(marker.storageId(), create) : root;
    }

    // 【補足】正規形の UUID 文字列か（大文字や省略形は不可）を判定する。操作 ID の形式チェックに使う。
    private static boolean validId(String value) {
        try {
            return value != null && UUID.fromString(value).toString().equals(value);
        } catch (IllegalArgumentException error) {
            return false;
        }
    }

    private String key(String tenantId, String storageId) {
        return LocalStorageOwners.key(jdbc, tenantId, storageId);
    }

    private record Storage(String tenantId, String storageId) {
    }

    // 【補足】ma_storage_owner の 1 行（物理ストレージの登録とマウント状態）を表す不変レコード。
    // holderKey / bindingId / runtimeGeneration / runtimeSessionId が非 null なら現在使用中。
    private record Registration(String tenantId, String storageId, String holderKey,
            String bindingId, Long runtimeGeneration, String runtimeSessionId,
            long revision, String state, String operationId, String root, String hostId,
            String device, String inode, String birthTime, String registrationId, String completedOperationId) {
    }
}
