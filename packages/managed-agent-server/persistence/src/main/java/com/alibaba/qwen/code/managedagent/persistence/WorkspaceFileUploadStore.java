package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SshWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SshWorkspaceFiles.FileTarget;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeBackendSelection;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import java.util.concurrent.Semaphore;

// 【補足】このファイルの役割: Web UI からワークスペースへのファイルアップロード（最大 8MiB）を、
// 冪等かつ障害に強く処理するストア。アップロード 1 件を ma_operation（operation_kind = WORKSPACE_UPLOAD）の行として記録する。
// 主な呼び出し元: server の WorkspaceFileController（アップロード API・状態照会 API）。
// 流れ:
// 1) upload(): 入力検証 → 本文を読み込む → admit() で操作行を RUNNING で登録（同じ uploadId なら既存を再利用）。
// 2) exchange(): LOCAL なら LocalWorkspaceFiles（Node.js ワーカー）、SSH_LOCAL なら SshWorkspaceFiles に書き込みを依頼。
// 3) finish(): 結果（completed / failed）を操作行に保存し、ストレージのメンバー数を戻す。
// 書き込み結果が不明（通信断など）の場合は 503 workspace_upload_pending を返し、クライアントは query() で状態を照会する。
// 未完了の操作は reconcile()（5 秒ごと）がバックグラウンドで upload-status を問い合わせて確定させる。
// member_count: アップロード中はストレージ所有者行（ma_storage_owner）の member_count を +1 し、
// 保守作業（マウント変更など）がアップロード中に始まらないようにしている。
@Component
public class WorkspaceFileUploadStore {
    private LocalWorkspaceFiles localFiles;
    @Autowired
    public void configureLocalFiles(LocalWorkspaceFiles value) { localFiles = value; }

    private static final Logger LOG = LoggerFactory.getLogger(WorkspaceFileUploadStore.class);
    private static final String KIND = "WORKSPACE_UPLOAD";
    private static final int LIMIT = LocalWorkspaceFiles.MAX_UPLOAD_BYTES;
    private final WorkspaceFileStore files;
    private final JdbcManagedWorkspaceRegistry registry;
    private final WorkspaceStorageGuard guard;
    private final SshWorkspaceFiles ssh;
    private final ManagedAgentSettings properties;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectMapper mapper;
    private final Executor executor;
    // 【補足】slots: 同時に処理できるアップロード/照会の数（4）。running: このプロセスで処理中の操作キー
    // （reconcile() が同じ操作を二重に実行しないため。ConcurrentHashMap.newKeySet() はスレッドセーフな Set）。
    private final Semaphore slots = new Semaphore(4);
    private final Set<String> running = ConcurrentHashMap.newKeySet();

    public WorkspaceFileUploadStore(WorkspaceFileStore files, JdbcManagedWorkspaceRegistry registry,
            WorkspaceStorageGuard guard, SshWorkspaceFiles ssh, ManagedAgentSettings properties,
            @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, @Qualifier("managedAgentObjectMapper") ObjectMapper mapper,
            @Qualifier("managedAgentExecutor") Executor executor) {
        this.files = files;
        this.registry = registry;
        this.guard = guard;
        this.ssh = ssh;
        this.properties = properties;
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.mapper = mapper;
        this.executor = executor;
    }

    public record UploadResult(String scopeRevision, String uploadId, String path, int sizeBytes, String sha256) {
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record UploadStatus(String scopeRevision, String uploadId, String state, String path,
            int sizeBytes, String sha256, String code) {
    }

    // 【補足】Frozen: 受付時点で確定（凍結）した書き込み先情報。ma_operation.request_json に JSON で保存し、
    // 後で照会・再試行するときも受付時と同じ書き込み先・ワーカー設定で実行できるようにする。
    // Operation: 操作行を読んだ結果（key, 要求ダイジェスト, 書き込み先, 結果, 今回新規に登録したか fresh）。
    private record Frozen(String tenant, String actor, String workspace, String cwd, String revision, String session,
            String uploadId, String path, int sizeBytes, String sha256, String physical,
            String node, String entry, Map<String, Object> request, FileTarget remote) {
    }

    private record Operation(String key, String digest, Frozen target, UploadStatus result, boolean fresh) {
    }

    public UploadResult upload(String tenant, String actor, String workspace, String cwd, String path,
            String revision, String uploadId, InputStream input, long contentLength) {
        return upload(tenant, actor, new WorkspaceFileStore.Locator(null, workspace, cwd), path, revision, uploadId, input, contentLength);
    }

    // 【補足】アップロード本体。手順:
    // 1) パス・リビジョン・uploadId を検証し、同時実行枠（slots）を確保。空きが無ければ 409 workspace_busy。
    // 2) 初回なら現在のスコープのリビジョンが一致するか確認、再送なら元の操作の権限を確認。
    // 3) 本文を最大 LIMIT+1 バイト読み、要求内容のダイジェスト（利用者・場所・パス・サイズ・SHA-256 等）を作る。
    // 4) admit() で受付。fresh（今回新規登録）の場合だけ本文をワーカーに送り、再送時は状態照会のみ行う。
    // 5) 失敗時は defer() で再照会時刻を後ろにずらし、503 pending を返す（結果が不明なので成功/失敗を断定しない）。
    // 6) completed なら結果を返し、failed なら 409 で失敗コードを返す。
    public UploadResult upload(String tenant, String actor, WorkspaceFileStore.Locator locator, String path,
            String revision, String uploadId, InputStream input, long contentLength) {
        validate(path, revision, uploadId);
        if (locator.sessionId() == null && !".".equals(locator.cwdRelative())) {
            validate(locator.cwdRelative(), revision, uploadId);
        }
        if (!slots.tryAcquire()) {
            throw busy();
        }
        String key = key(tenant, uploadId);
        try {
            Operation saved = find(tenant, uploadId, false);
            if (saved == null) {
                WorkspaceFileStore.Scope scope = files.readScope(tenant, actor, locator);
                if (!revision.equals(scope.revision())) {
                    throw changed();
                }
            } else {
                authorize(saved, actor);
            }
            byte[] bytes = read(input, contentLength);
            String digest = digest(locator.sessionId() == null
                    ? List.of(actor, locator.workspaceId(), locator.cwdRelative(), path, revision, uploadId, bytes.length, DigestUtils.sha256Hex(bytes))
                    : List.of(actor, List.of("session", locator.sessionId()), path, revision, uploadId, bytes.length, DigestUtils.sha256Hex(bytes)));
            Operation operation = admit(tenant, actor, locator, path, revision, uploadId,
                    bytes.length, DigestUtils.sha256Hex(bytes), digest);
            running.add(key);
            UploadStatus result = operation.result();
            if (result == null) {
                try {
                    result = exchange(operation, operation.fresh() ? bytes : null);
                } catch (RuntimeBrokerException error) {
                    if (operation.fresh() && "workspace_files_unsupported".equals(error.getCode())) {
                        result = finish(operation, status(operation.target(), "failed", "workspace_files_unsupported"));
                    } else {
                        defer(operation.key());
                        throw pending();
                    }
                } catch (RuntimeException error) {
                    defer(operation.key());
                    throw pending();
                }
            }
            authorize(operation, actor);
            if ("pending".equals(result.state())) {
                throw pending();
            }
            if ("failed".equals(result.state())) {
                throw new ManagedAgentException(409, result.code(), "Workspace upload failed.");
            }
            return new UploadResult(result.scopeRevision(), result.uploadId(), result.path(), result.sizeBytes(), result.sha256());
        } finally {
            running.remove(key);
            slots.release();
        }
    }

    // 【補足】アップロード状態の照会。結果が確定済みならそれを返し、未確定ならワーカーに upload-status を問い合わせる。
    // 枠が空いていない・問い合わせに失敗した場合は "pending" を返す（例外にはしない）。
    public UploadStatus query(String tenant, String actor, String uploadId) {
        validateId(uploadId);
        Operation operation = find(tenant, uploadId, false);
        if (operation == null) {
            throw notFound();
        }
        authorize(operation, actor);
        if (operation.result() != null) {
            return operation.result();
        }
        if (!slots.tryAcquire()) {
            return status(operation.target(), "pending", null);
        }
        try {
            UploadStatus result;
            try {
                result = exchange(operation, null);
            } catch (RuntimeException unavailable) {
                defer(operation.key());
                result = status(operation.target(), "pending", null);
            }
            authorize(operation, actor);
            return result;
        } finally {
            slots.release();
        }
    }

    // 【補足】未完了（RUNNING）で再確認時刻を過ぎたアップロードを最大 4 件取り出し、executor（別スレッド）で状態照会する。
    // 処理後は必ず defer() で次回の確認時刻を 5 秒後にずらし、running と slots を解放する。
    @Scheduled(scheduler = "managedAgentScheduler", initialDelay = 5000, fixedDelay = 5000)
    public void reconcile() {
        var due = jdbc.queryForList("SELECT tenant_id, operation_id FROM ma_operation WHERE operation_kind = ?"
                + " AND state = 'RUNNING' AND available_at <= " + ManagedSchemaTime.SQL_NOW
                + " ORDER BY available_at, operation_ref LIMIT 4", KIND);
        for (var row : due) {
            String tenant = text(row.get("tenant_id"));
            String uploadId = text(row.get("operation_id"));
            String key = key(tenant, uploadId);
            if (!running.add(key)) {
                continue;
            }
            if (!slots.tryAcquire()) {
                running.remove(key);
                return;
            }
            try {
                executor.execute(() -> {
                    try {
                        Operation operation = find(tenant, uploadId, false);
                        if (operation != null && operation.result() == null) {
                            exchange(operation, null);
                        }
                    } catch (RuntimeException error) {
                        LOG.debug("Workspace upload reconciliation deferred: {}", error.getClass().getSimpleName());
                    } finally {
                        try {
                            defer(key);
                        } finally {
                            running.remove(key);
                            slots.release();
                        }
                    }
                });
            } catch (RuntimeException error) {
                running.remove(key);
                slots.release();
                throw error;
            }
        }
    }

    // Admission takes no tenant guard. It locks the alias, directory and new operation rows in the
    // directory-membership order; a concurrent receipt for the same upload ID loses on the unique
    // operation key and then replays the committed receipt.
    // 受付ではテナントロックを取らない。ディレクトリへの所属を扱う順序に従い、別名、ディレクトリ、
    // 新しい操作の各行をロックする。同じアップロード ID の受領記録が並行して登録されると、一方は操作
    // キーの一意制約で競合し、コミット済みの受領記録を再現して返す。
    private Operation admit(String tenant, String actor, WorkspaceFileStore.Locator locator, String path,
            String revision, String uploadId, int size, String sha256, String digest) {
        try {
            return admitOnce(tenant, actor, locator, path, revision, uploadId, size, sha256, digest);
        } catch (DuplicateKeyException | PessimisticLockingFailureException race) {
            Operation previous = find(tenant, uploadId, false);
            if (previous == null) {
                throw race;
            }
            return replay(previous, actor, digest);
        }
    }

    private Operation replay(Operation previous, String actor, String digest) {
        authorize(previous, actor);
        if (!previous.digest().equals(digest)) {
            throw new ManagedAgentException(409, "workspace_upload_conflict", "Upload ID belongs to another request.");
        }
        return previous;
    }

    // 【補足】受付の本体（1 トランザクション）。
    // 1) 既に同じ uploadId の操作があれば replay（ダイジェストが違えば 409 workspace_upload_conflict）。
    // 2) ロック付きでスコープを解決し、リビジョン・ストレージ種別（LOCAL / SSH_LOCAL のみ）・移行中でないことを確認。
    // 3) ストレージ所有者行をロックし、マウントが READY でリビジョンが一致し、メンバー参加が許可されていることを確認。
    // 4) 書き込み先（Frozen）を確定。LOCAL ならワーカーへの要求テンプレート、SSH なら freezeFiles() の結果を保持。
    // 5) ma_operation に RUNNING で INSERT（available_at = 現在 + 60 秒）し、member_count を +1。
    private Operation admitOnce(String tenant, String actor, WorkspaceFileStore.Locator locator, String path,
            String revision, String uploadId, int size, String sha256, String digest) {
        return transaction.execute(status -> {
            Operation previous = find(tenant, uploadId, false);
            if (previous != null) {
                return replay(previous, actor, digest);
            }
            var scope = files.scope(tenant, actor, locator);
            if (!revision.equals(scope.revision())) {
                throw changed();
            }
            if (!Set.of("LOCAL", "SSH_LOCAL").contains(scope.kind())) {
                throw new ManagedAgentException(409, "workspace_files_unsupported", "This Workspace storage does not support uploads.");
            }
            WorkspaceMigrationAdmission.requireOpen(jdbc, tenant, scope.binding().getStorageId());
            String physical = jdbc.queryForObject("SELECT physical_id FROM ma_storage"
                    + " WHERE tenant_id = ? AND storage_id = ? FOR UPDATE", String.class,
                    tenant, scope.binding().getStorageId());
            var owners = jdbc.queryForList("SELECT mount_state, mount_revision FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE",
                    physical == null ? null : ManagedSchemaKeys.identity(physical));
            if (owners.size() != 1 || !"READY".equals(owners.getFirst().get("mount_state"))
                    || !(owners.getFirst().get("mount_revision") instanceof Number mount)
                    || !Long.valueOf(mount.longValue()).equals(scope.mountRevision())) {
                throw changed();
            }
            if (!StorageOwnerMembership.membersAllowed(jdbc, physical)) {
                throw busy();
            }
            Map<String, Object> request = null;
            FileTarget remote = null;
            String workspace = scope.binding().getWorkspaceId();
            String cwd = scope.binding().getCwdRelative();
            if ("LOCAL".equals(scope.kind())) {
                var root = guard.fileRoot(scope.binding());
                request = new LinkedHashMap<>(Map.of("protocolVersion", 1, "operation", "probe", "nodeId", "local-files",
                        "stateDirectory", properties.getRuntimeBroker().getStateDirectory(), "root", root.get("root"),
                        "allowedRoots", List.of(root.get("root")), "cwdRelative", cwd,
                        "localRootIdentity", Map.of("device", root.get("device"), "inode", root.get("inode"))));
                if (scope.sessionFileScope() != null) {
                    request.put("sessionFileScope", scope.sessionFileScope());
                }
            } else {
                remote = ssh.freezeFiles(scope.binding());
            }
            Frozen target = new Frozen(tenant, actor, workspace, cwd, revision, locator.sessionId(), uploadId, path, size, sha256, physical,
                    properties.getRuntimeBroker().getNodeExecutable(), properties.getRuntimeBroker().getWorkerEntry(), request, remote);
            String key = key(tenant, uploadId);
            jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, tenant_id, workspace_id, session_id,"
                    + " target_kind, target_id, storage_id, physical_id, actor_id, request_digest, request_json, state, phase,"
                    + " available_at, gmt_create, gmt_modified) VALUES (?, 'TENANT', ?, ?, ?, ?, ?, ?, 'STORAGE', ?, ?, ?, ?, ?, ?, 'RUNNING', 'RUNNING', "
                    + ManagedSchemaTime.SQL_NOW + " + 60000, " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                    ManagedSchemaKeys.identity(key), ManagedSchemaKeys.identity(tenant), KIND, uploadId, tenant,
                    workspace, locator.sessionId(),
                    scope.binding().getStorageId().getBytes(StandardCharsets.UTF_8),
                    scope.binding().getStorageId(),
                    ManagedSchemaKeys.identity(physical), actor, digest, encode(target));
            if (jdbc.update("UPDATE ma_storage_owner SET member_count = member_count + 1 WHERE physical_id = ?"
                    + " AND mount_state = 'READY' AND mount_revision = ?",
                    ManagedSchemaKeys.identity(physical), scope.mountRevision()) != 1) {
                throw busy();
            }
            return new Operation(key, digest, target, null, true);
        });
    }

    // 【補足】ワーカーに書き込み（bytes あり: upload）または状態照会（bytes なし: upload-status）を依頼する。
    // 本文は Base64 で JSON に埋め込む。応答の uploadId・パス・サイズ・SHA-256 が要求と一致し、状態が既知の値でなければ pending。
    // failed の場合、コードが ssh_runtime_file_* 形式でなければ信用せず pending 扱いにする。
    // completed / failed なら finish() で確定、pending なら defer() して pending を返す。
    // 現在の構成でそのバックエンド（ローカル/SSH）が無効になっている場合も pending（後で再試行）。
    private UploadStatus exchange(Operation operation, byte[] bytes) {
        Frozen target = operation.target();
        String backend = target.remote() == null
                ? RuntimeProviderKinds.LOCAL_PROCESS
                : RuntimeProviderKinds.SSH_PROCESS;
        if (!RuntimeBackendSelection.from(properties).includes(backend)) {
            throw pending();
        }
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("protocolVersion", 1);
        message.put("operation", bytes == null ? "upload-status" : "upload");
        message.put("uploadId", target.uploadId());
        message.put("path", target.path());
        message.put("sizeBytes", target.sizeBytes());
        message.put("sha256", target.sha256());
        if (bytes != null) {
            message.put("data", Base64.getEncoder().encodeToString(bytes));
        }
        Map<String, Object> response;
        if (target.remote() != null) {
            response = ssh.upload(target.remote(), message);
        } else {
            Map<String, Object> request = new LinkedHashMap<>(target.request());
            request.put("files", message);
            response = localFiles.uploadFiles(target.node(), target.entry(), request);
        }
        if (!(response.get("files") instanceof Map<?, ?> result)
                || !Long.valueOf(1).equals(BrokerValues.exactLong(result.get("protocolVersion")))
                || !target.uploadId().equals(result.get("uploadId")) || !target.path().equals(result.get("path"))
                || !Long.valueOf(target.sizeBytes()).equals(BrokerValues.exactLong(result.get("sizeBytes")))
                || !target.sha256().equals(result.get("sha256"))
                || !(result.get("state") instanceof String state) || !Set.of("completed", "failed", "pending").contains(state)) {
            throw pending();
        }
        String code = result.get("code") instanceof String value ? value : null;
        if ("failed".equals(state) && (code == null || !code.matches("ssh_runtime_file_[a-z_]{1,80}"))) {
            throw pending();
        }
        UploadStatus upload = status(target, state, code);
        if ("pending".equals(state)) {
            defer(operation.key());
            return upload;
        }
        return finish(operation, upload);
    }

    // 【補足】結果の確定。所有者行 → 操作行の順にロックし、まだ RUNNING なら member_count を -1 して結果を保存する。
    // 既に確定済みならその結果を返す（二重確定しない）。
    private UploadStatus finish(Operation operation, UploadStatus result) {
        return transaction.execute(status -> {
            // No tenant guard: lock the directory row before the operation row, as admission does.
            // テナントのロックは取らず、受付と同様に操作行よりも先にディレクトリ行をロックする。
            Frozen target = operation.target();
            jdbc.queryForList("SELECT member_count FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE",
                    ManagedSchemaKeys.identity(target.physical()));
            Operation current = find(target.tenant(), target.uploadId(), true);
            if (current == null || !current.digest().equals(operation.digest())) {
                throw pending();
            }
            if (current.result() != null) {
                return current.result();
            }
            if (!StorageOwnerMembership.membersAllowed(jdbc, target.physical())
                    || jdbc.update("UPDATE ma_storage_owner SET member_count = member_count - 1 WHERE physical_id = ?"
                    + " AND member_count > 0", ManagedSchemaKeys.identity(target.physical())) != 1) {
                throw pending();
            }
            if (jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, result_json = ?, completed_at = "
                    + ManagedSchemaTime.SQL_NOW + ", gmt_modified = " + ManagedSchemaTime.SQL_NOW + " WHERE operation_ref = ? AND state = 'RUNNING'",
                    result.state(), result.state(), encode(result), ManagedSchemaKeys.identity(operation.key())) != 1) {
                throw pending();
            }
            return result;
        });
    }

    // 【補足】操作行を読み、保存された Frozen / UploadStatus を復元する。テナント・uploadId が食い違う、JSON が壊れている場合は pending。
    private Operation find(String tenant, String uploadId, boolean lock) {
        var rows = jdbc.queryForList("SELECT request_digest, request_json, result_json FROM ma_operation"
                + " WHERE operation_ref = ? AND operation_kind = ?" + (lock ? " FOR UPDATE" : ""),
                ManagedSchemaKeys.identity(key(tenant, uploadId)), KIND);
        if (rows.isEmpty()) {
            return null;
        }
        var row = rows.getFirst();
        try {
            Frozen target = mapper.readValue((String) row.get("request_json"), Frozen.class);
            if (!tenant.equals(target.tenant()) || !uploadId.equals(target.uploadId())) {
                throw pending();
            }
            UploadStatus result = row.get("result_json") == null ? null
                    : mapper.readValue((String) row.get("result_json"), UploadStatus.class);
            return new Operation(key(tenant, uploadId), (String) row.get("request_digest"), target, result, false);
        } catch (IOException error) {
            throw pending();
        }
    }

    // 【補足】アップロードした本人で、ワークスペースへの作成権限があり、（セッション指定なら）セッションが削除されていないこと。
    // 満たさなければ存在を隠すために 404 を返す。
    private void authorize(Operation operation, String actor) {
        if (!operation.target().actor().equals(actor)
                || !registry.accessOf(operation.target().tenant(), actor, operation.target().workspace()).canCreate()
                || operation.target().session() != null
                        && jdbc.queryForList("SELECT 1 FROM ma_session WHERE tenant_id = ? AND session_id = ? AND status <> 'DELETED'",
                                Integer.class, operation.target().tenant(), operation.target().session()).isEmpty()) {
            throw notFound();
        }
    }

    private void defer(String key) {
        jdbc.update("UPDATE ma_operation SET available_at = " + ManagedSchemaTime.SQL_NOW
                + " + 5000 WHERE operation_ref = ? AND operation_kind = ? AND state = 'RUNNING'",
                ManagedSchemaKeys.identity(key), KIND);
    }

    private String encode(Object value) {
        try {
            return mapper.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }

    private String digest(Object value) {
        return DigestUtils.sha256Hex(encode(value));
    }

    private static UploadStatus status(Frozen target, String state, String code) {
        return new UploadStatus(target.revision(), target.uploadId(), state, target.path(), target.sizeBytes(), target.sha256(), code);
    }

    // 【補足】本文を LIMIT + 1 バイトまで読む（1 バイト多く読むことで上限超過を検出）。Content-Length と実サイズの不一致は 400。
    private static byte[] read(InputStream input, long declared) {
        if (declared > LIMIT) {
            throw tooLarge();
        }
        try {
            byte[] bytes = input.readNBytes(LIMIT + 1);
            if (bytes.length > LIMIT) {
                throw tooLarge();
            }
            if (declared >= 0 && declared != bytes.length) {
                throw invalid();
            }
            return bytes;
        } catch (IOException error) {
            throw invalid();
        }
    }

    // 【補足】書き込み先パスの検証。相対パスで、空要素・"."・".."（ディレクトリトラバーサル）・バックスラッシュ・制御文字・
    // 単独サロゲートを含まず、.git / .qwen-child-workspaces / .qwen-managed-* といった内部用ディレクトリに触れないこと。
    private static void validate(String path, String revision, String uploadId) {
        validateId(uploadId);
        if (revision == null || !revision.matches("[a-f0-9]{64}") || path == null || path.length() > 1024
                || path.codePoints().anyMatch(value -> Character.isISOControl(value) || value >= 0xd800 && value <= 0xdfff)
                || path.contains("\\") || Arrays.stream(path.split("/", -1)).anyMatch(part -> part.isEmpty()
                        || part.equals(".") || part.equals("..") || part.equals(".git") || part.equals(".qwen-child-workspaces")
                        || part.startsWith(".qwen-managed-"))) {
            throw invalid();
        }
    }

    private static void validateId(String uploadId) {
        try {
            if (uploadId == null || !UUID.fromString(uploadId).toString().equals(uploadId)) {
                throw invalid();
            }
        } catch (IllegalArgumentException error) {
            throw invalid();
        }
    }

    private static String key(String tenant, String uploadId) {
        return ManagedIdentityRefs.tenantOperationRef(KIND, tenant, uploadId);
    }

    private static String text(Object value) {
        return value instanceof byte[] bytes ? new String(bytes, StandardCharsets.UTF_8) : (String) value;
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_request", "Workspace upload request is invalid.");
    }

    private static ManagedAgentException changed() {
        return new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace changed; select the upload destination again.");
    }

    private static ManagedAgentException pending() {
        return new ManagedAgentException(503, "workspace_upload_pending", "Workspace upload outcome is pending; query the original upload ID.");
    }

    private static ManagedAgentException busy() {
        return new ManagedAgentException(409, "workspace_busy", "Workspace file access is busy; try again.");
    }

    private static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "workspace_upload_not_found", "Workspace upload not found.");
    }

    private static ManagedAgentException tooLarge() {
        return new ManagedAgentException(413, "workspace_upload_too_large", "Workspace upload exceeds 8 MiB.");
    }
}
