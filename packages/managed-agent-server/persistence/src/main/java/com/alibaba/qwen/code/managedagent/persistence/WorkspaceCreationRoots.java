package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

// 【補足】このファイルの役割: API から「新規作成（created-）」「ローカルディレクトリ取り込み（imported-）」された
// ワークスペースのストレージ（ディスク上のルートディレクトリ）を解決・作成するヘルパー。
// - 新規作成: 設定 runtimeBroker.workspaceCreationRoot（base）配下に <base>/<テナントのハッシュ>/<receiptKey> を作る。
// - 取り込み: 受付記録（ma_request_receipt の result_json = Details）に保存された localRoot をそのまま使う。
// ストレージ ID（created-<64桁hex> / imported-<64桁hex>）の hex 部分は、ワークスペース作成要求の受付キー（receipt key）。
// 主な利用元: WorkspaceCreationStore（作成処理）、WorkspaceStorageGuard（実行時のルート解決）、
// ManagedStoreAssembly、JdbcManagedWorkspaceRegistry（details() で Details を検証して読む）。
// セキュリティ上の要点: シンボリックリンクや別ディレクトリへの差し替えを防ぐため、パスが正規（toRealPath と一致）で
// ディレクトリであること、起動時に記録した base の fileKey（inode 相当）が変わっていないことを毎回確認する。
final class WorkspaceCreationRoots {
    static final String IMPORTED_PREFIX = "imported-";
    private final JdbcTemplate jdbc;
    private final Path base;
    private final Object baseKey;
    private final Path stateDirectory;
    private final WorkspaceLocalDirectories localDirectories;
    private static final ObjectMapper JSON = JsonMapper.builder().build();

    // 【補足】設定を読み込み、作成ルート base を確定する。未設定なら機能無効（enabled() が false）。
    // base が他のワークスペースマウント・状態ディレクトリ・作業ディレクトリと入れ子になっていたら起動時にエラーにする
    // （他の領域のファイルを誤って新規ワークスペースとして扱わないため）。
    WorkspaceCreationRoots(JdbcTemplate jdbc, ManagedAgentSettings properties) {
        this.jdbc = jdbc;
        localDirectories = new WorkspaceLocalDirectories(properties);
        var broker = properties.getRuntimeBroker();
        stateDirectory = StringUtils.isBlank(broker.getStateDirectory()) ? null
                : Path.of(broker.getStateDirectory()).toAbsolutePath().normalize();
        String configured = broker.getWorkspaceCreationRoot();
        if (StringUtils.isBlank(configured)) {
            base = null;
            baseKey = null;
            return;
        }
        try {
            base = Path.of(configured);
            baseKey = directoryKey(base);
            for (var mount : broker.getWorkspaceMounts()) {
                rejectOverlap(base, Path.of(mount.root()).toRealPath());
            }
            if (StringUtils.isNotBlank(broker.getStateDirectory())) {
                Path state = Path.of(broker.getStateDirectory()).toAbsolutePath().normalize();
                rejectOverlap(base, Files.exists(state) ? state.toRealPath()
                        : state.getParent().toRealPath().resolve(state.getFileName()));
            }
            if (StringUtils.isNotBlank(broker.getWorkspaceCwd())) {
                rejectOverlap(base, Path.of(broker.getWorkspaceCwd()).toRealPath());
            }
        } catch (IOException error) {
            throw new IllegalStateException("Workspace creation root must be a canonical directory", error);
        }
    }

    boolean enabled() {
        return base != null;
    }

    Path resolve(String tenant, String storage, boolean pending) {
        Root root = registration(tenant, storage, pending);
        return root == null ? null : root.path();
    }

    // 【補足】ストレージ ID から、そのワークスペースのルートディレクトリを解決する。
    // 手順:
    // 1) ID の形式チェック。形式外なら null（このクラスの管轄外）。
    // 2) 受付記録（WORKSPACE_CREATE）を引き、テナント・スコープ・状態・受付キーの再計算値が一致するか検証。
    //    pending=true なら作成途中（PENDING）も許す（作成処理の途中で使うため）。
    // 3) result_json の Details を検証し、storageId / workspaceId が一致するか確認。
    // 4) localRoot があればそのパス（取り込み）、無ければ base/<テナント>/<key>（新規作成）を返す。
    // 不整合はすべて WorkspaceExecutionStore.unavailable()（利用不可エラー）にする。
    Root registration(String tenant, String storage, boolean pending) {
        if (storage == null || !storage.matches("(?:created|imported)-[a-f0-9]{64}")) {
            return null;
        }
        String key = storage.substring(storage.indexOf('-') + 1);
        List<Map<String, Object>> rows = jdbc.query(
                "SELECT receipt_key, tenant_id, scope_kind, scope_id, idempotency_key, state,"
                        + " result_json FROM ma_request_receipt WHERE receipt_key = ? AND namespace = ?"
                        + " AND tenant_id = ?",
                (row, index) -> ManagedSchemaRows.read(row), key,
                ReceiptNamespace.WORKSPACE_CREATE.name(), tenant);
        if (rows.size() != 1) {
            return null;
        }
        Map<String, Object> row = rows.getFirst();
        if (!pending && "PENDING".equals(row.get("state"))) {
            return null;
        }
        if (!tenant.equals(row.get("tenant_id")) || !"ACTOR".equals(row.get("scope_kind"))
                || !("COMPLETED".equals(row.get("state"))
                        || pending && "PENDING".equals(row.get("state")))
                || !(row.get("scope_id") instanceof String scope)
                || !(row.get("idempotency_key") instanceof String idempotency)
                || !key.equals(ManagedSchemaKeys.receiptKey(ReceiptNamespace.WORKSPACE_CREATE,
                        tenant, ReceiptScope.ACTOR, scope, idempotency))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Details details = details((String) row.get("result_json"), key);
        if (!storage.equals(details.storageId())
                || !("workspace-" + key).equals(details.workspaceId())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try {
            if (details.localRoot() != null) {
                Path root = Path.of(details.localRoot().root());
                localDirectories.requireStorageRoot(root);
                directoryKey(root);
                return new Root(root, details.localRoot());
            }
            if (!enabled()) {
                return null;
            }
            if (!Objects.equals(baseKey, directoryKey(base))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Path tenantRoot = base.resolve(ManagedSchemaKeys.key(tenant));
            Path root = tenantRoot.resolve(key);
            directoryKey(tenantRoot);
            directoryKey(root);
            return new Root(root, null);
        } catch (IOException | ManagedAgentException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    // 【補足】新規作成ワークスペースのディレクトリを（無ければ）作る。パーミッションは rwx------（所有者のみ）。
    // 既に存在する場合も正規のディレクトリかを確認して再利用するので、作成処理を再試行しても安全（冪等）。
    Path prepare(String tenant, String receiptKey) {
        if (!enabled() || !receiptKey.matches("[a-f0-9]{64}")) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try {
            if (!Objects.equals(baseKey, directoryKey(base))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Path tenantRoot = base.resolve(ManagedSchemaKeys.key(tenant));
            createDirectory(tenantRoot);
            Path root = tenantRoot.resolve(receiptKey);
            createDirectory(root);
            if (!"Mac OS X".equals(System.getProperty("os.name"))) {
                // OpenJDK's native guard refuses birth time equal to mtime; this is our new owned root.
                // OpenJDK のネイティブ側の検査は作成時刻が更新時刻と等しい場合に拒否する。
                // ここは自分たちが新たに作成して所有するルートである。
                Files.setLastModifiedTime(root, FileTime.fromMillis(1));
            }
            return root;
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    // 【補足】imported-（ローカルディレクトリ取り込み）のストレージは、ユーザーの既存ディレクトリを共有して使う。
    static boolean sharedStorage(String storage) {
        return storage != null && storage.matches("imported-[a-f0-9]{64}");
    }

    // 【補足】取り込みワークスペースは実ディレクトリにサーバーのメタデータを置けないため、状態ディレクトリ配下の
    // imported-projects/<storage> を代わりのメタデータ置き場として返す（create=true なら作成）。
    Path importedMetadataDirectory(String storage, boolean create) {
        if (!sharedStorage(storage) || stateDirectory == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        try {
            directoryKey(stateDirectory);
            Path imports = stateDirectory.resolve("imported-projects");
            Path metadata = imports.resolve(storage);
            if (create) {
                createDirectory(imports);
                createDirectory(metadata);
            } else {
                directoryKey(imports);
                directoryKey(metadata);
            }
            return metadata;
        } catch (IOException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    // 【補足】受付記録の result_json を Details に変換し、組み合わせの妥当性を厳密に検証する。
    // 許される組み合わせは 3 通り:
    // - 新規作成: sourceWorkspaceId なし、storageId = created-<key>、localRoot なし、cwdRelative なし。
    // - 取り込み: sourceWorkspaceId なし、storageId = imported-<key>、localRoot あり、cwdRelative は正規化済み。
    // - 既存ワークスペースのサブディレクトリから作成: sourceWorkspaceId と sourceGeneration(>=1) と cwdRelative あり、localRoot なし。
    // 表示名は 1〜128 文字で制御文字なし。localRoot は絶対・正規化済みパスで、hostId/device/inode/birthTime がそろっていること。
    static Details details(String resultJson, String receiptKey) {
        try {
            Details value = JSON.readValue(resultJson, Details.class);
            UUID.fromString(value.registrationId());
            if (StringUtils.isBlank(value.displayName())
                    || value.displayName().length() > 128
                    || value.displayName().codePoints().anyMatch(Character::isISOControl)
                    || !("workspace-" + receiptKey).equals(value.workspaceId())
                    || value.sourceWorkspaceId() == null && (!(("created-" + receiptKey).equals(value.storageId())
                            || (IMPORTED_PREFIX + receiptKey).equals(value.storageId()) && value.localRoot() != null)
                        || value.sourceGeneration() != null
                        || value.localRoot() == null && value.cwdRelative() != null
                        || value.localRoot() != null && (value.cwdRelative() == null
                            || !value.cwdRelative().equals(WorkspaceRelativePath.normalize(value.cwdRelative()))))
                    || value.sourceWorkspaceId() != null && (StringUtils.isBlank(value.sourceWorkspaceId())
                        || value.sourceGeneration() == null || value.sourceGeneration() < 1
                        || value.localRoot() != null || StringUtils.isBlank(value.storageId()) || value.cwdRelative() == null
                        || !value.cwdRelative().equals(WorkspaceRelativePath.normalize(value.cwdRelative())))) {
                throw new IllegalArgumentException();
            }
            if (value.localRoot() != null) {
                var identity = value.localRoot();
                Path root = Path.of(identity.root());
                if (!root.isAbsolute() || root.getParent() == null || !root.equals(root.normalize())
                        || StringUtils.isAnyBlank(identity.hostId(), identity.device(), identity.inode(), identity.birthTime())) {
                    throw new IllegalArgumentException();
                }
            }
            return value;
        } catch (IOException | RuntimeException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    private static void createDirectory(Path path) throws IOException {
        try {
            Files.createDirectory(path, PosixFilePermissions.asFileAttribute(
                    PosixFilePermissions.fromString("rwx------")));
        } catch (FileAlreadyExistsException existing) {
            directoryKey(path);
        }
        directoryKey(path);
    }

    // 【補足】パスが絶対・正規（シンボリックリンクを含まない）・ディレクトリであることを確認し、
    // ファイルシステム上の一意キー（fileKey: Unix ではデバイス + inode）を返す。差し替え検出に使う。
    private static Object directoryKey(Path root) throws IOException {
        var attributes = Files.readAttributes(root, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        if (!root.isAbsolute() || !root.equals(root.toRealPath())
                || !attributes.isDirectory() || attributes.fileKey() == null) {
            throw new IOException("Non-canonical Workspace creation directory");
        }
        return attributes.fileKey();
    }

    // 【補足】どちらかがもう一方の配下（同一を含む）なら設定エラー。
    private static void rejectOverlap(Path left, Path right) {
        if (left.startsWith(right) || right.startsWith(left)) {
            throw new IllegalStateException("Workspace creation root must not overlap other roots or private state");
        }
    }

    // 【補足】Root: 解決したルートパスと、取り込みの場合に期待するディスク上の識別情報（新規作成なら null）。
    // Details: ma_request_receipt.result_json に JSON として保存されるワークスペース作成の詳細。
    // 引数の少ない追加コンストラクタは、未使用項目を null で埋める便利コンストラクタ（Java の record でも定義可能）。
    record Root(Path path, StorageIdentityReader.Identity expectedIdentity) {}

    record Details(String workspaceId, String storageId, String displayName, String registrationId,
            String sourceWorkspaceId, Long sourceGeneration, String cwdRelative,
            @JsonInclude(JsonInclude.Include.NON_NULL) StorageIdentityReader.Identity localRoot) {
        Details(String workspaceId, String storageId, String displayName, String registrationId) {
            this(workspaceId, storageId, displayName, registrationId, null, null, null, null);
        }

        Details(String workspaceId, String storageId, String displayName, String registrationId,
                String sourceWorkspaceId, Long sourceGeneration, String cwdRelative) {
            this(workspaceId, storageId, displayName, registrationId, sourceWorkspaceId, sourceGeneration, cwdRelative, null);
        }
    }
}
