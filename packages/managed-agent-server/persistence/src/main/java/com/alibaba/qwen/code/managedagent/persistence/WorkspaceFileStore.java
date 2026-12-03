package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.LocalWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.SshWorkspaceFiles;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Semaphore;

// 【補足】このファイルの役割: ワークスペース内のファイル検索（query）と、小さなテキストファイルの読み取り（read）を
// 提供するストア。Web UI の「ファイル参照（@ でファイルを選ぶ等）」のための API が使う。
// 主な呼び出し元: server の WorkspaceFileController、WorkspaceFileUploadStore（scope() / readScope() を流用）。
// 実際のファイルアクセスはこのプロセスでは行わず、ストレージ種別に応じて委譲する:
// - LOCAL: LocalWorkspaceFiles 経由で Node.js のワーカー（runtimeBroker.workerEntry）を起動して読む。
// - SSH_LOCAL: SshWorkspaceFiles 経由でリモートノード上で読む。
// 一貫性の仕組み: 「スコープのリビジョン（scopeRevision）」を、利用者・コンテキスト・ストレージ行・所有者行などの
// ハッシュで作り、読み取りの前後で一致するか確認する。違えば 409 workspace_file_scope_changed（選び直してもらう）。
@Component
public class WorkspaceFileStore {
    // 【補足】LocalWorkspaceFiles / WorktreeFiles はコンストラクタではなくセッター注入（@Autowired メソッド）で受け取る。
    // 【推測】Bean 間の循環依存を避けるため、または後から差し替えられるようにするため。
    private LocalWorkspaceFiles localFiles;
    @Autowired
    public void configureLocalFiles(LocalWorkspaceFiles value) { localFiles = value; }

    private WorktreeFiles worktreeFiles;
    @Autowired
    public void configureWorktreeFiles(WorktreeFiles value) { worktreeFiles = value; }

    private final JdbcManagedWorkspaceRegistry registry;
    private final WorkspaceStorageGuard guard;
    private final SshWorkspaceFiles ssh;
    private final ManagedAgentSettings properties;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final TransactionTemplate readTransaction;
    private final ObjectMapper mapper;
    // 【補足】同時に実行できるファイルアクセスを 4 件に制限する（ワーカープロセス起動などの負荷を抑える）。
    // 空きが無いときは待たずに 503 workspace_files_busy を返す（tryAcquire）。
    private final Semaphore reads = new Semaphore(4);

    public WorkspaceFileStore(JdbcManagedWorkspaceRegistry registry, WorkspaceStorageGuard guard,
            SshWorkspaceFiles ssh, ManagedAgentSettings properties, @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager, @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.registry = registry;
        this.guard = guard;
        this.ssh = ssh;
        this.properties = properties;
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.readTransaction = new TransactionTemplate(manager);
        this.readTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.mapper = mapper;
    }

    // 【補足】API のレスポンス型。Entry: 検索結果 1 件（kind は file / directory）。QueryResult: 検索結果一覧。
    // FileResult: 読み取ったテキストファイル。maxUploadBytes は null のとき JSON に出力しない（@JsonInclude NON_NULL）。
    public record Entry(String path, String name, String kind) {
    }

    public record QueryResult(String scopeRevision, String directory, List<Entry> entries, boolean truncated,
            @JsonInclude(JsonInclude.Include.NON_NULL)
            Integer maxUploadBytes) {
    }

    public record FileResult(String scopeRevision, String path, String name, String mimeType,
            String text, int byteLength, String sha256) {
    }

    // 【補足】ファイルの場所の指定方法。「セッション ID だけ」または「ワークスペース ID + 作業ディレクトリ」のどちらか一方。
    // `public Locator { ... }` は record のコンパクトコンストラクタ（引数の検証・正規化を書ける。代入は自動）。
    public record Locator(String sessionId, String workspaceId, String cwdRelative) {
        public Locator {
            if (sessionId != null) {
                if (!sessionId.matches("[A-Za-z0-9._:-]{1,128}") || workspaceId != null || cwdRelative != null) {
                    throw invalidLocator();
                }
            } else {
                if (workspaceId == null || cwdRelative == null) {
                    throw invalidLocator();
                }
                cwdRelative = new WorkspaceSelection(workspaceId, cwdRelative).cwdRelative();
            }
        }
    }

    public QueryResult query(String tenant, String actor, String workspace, String cwd,
            String directory, String query, String revision) {
        return query(tenant, actor, new Locator(null, workspace, cwd), directory, query, revision);
    }

    // 【補足】ディレクトリ内のファイル検索。ワーカーの応答を検証し、50 件以内で path/name/kind が妥当な場合だけ返す。
    // maxUploadBytes はワーカーの申告がサーバーの上限定数と一致する場合のみ返す（アップロード可能かの目安）。
    public QueryResult query(String tenant, String actor, Locator locator,
            String directory, String query, String revision) {
        Map<String, Object> request = Map.of("protocolVersion", 1, "operation", "query",
                "directory", directory, "query", query);
        var result = exchange(tenant, actor, locator, revision, request);
        try {
            Entry[] entries = mapper.convertValue(result.files().get("entries"), Entry[].class);
            if (entries == null || entries.length > 50 || Arrays.stream(entries).anyMatch(entry -> entry == null
                    || entry.path() == null || entry.name() == null || entry.kind() == null || !List.of("file", "directory").contains(entry.kind()))) {
                throw unavailable();
            }
            Integer maximum = mapper.convertValue(result.files().get("maxUploadBytes"), Integer.class);
            return new QueryResult(result.revision(), directory, List.of(entries),
                    Boolean.TRUE.equals(result.files().get("truncated")),
                    Integer.valueOf(LocalWorkspaceFiles.MAX_UPLOAD_BYTES).equals(maximum) ? maximum : null);
        } catch (IllegalArgumentException error) {
            throw unavailable();
        }
    }

    public FileResult read(String tenant, String actor, String workspace, String cwd, String path, String revision) {
        return read(tenant, actor, new Locator(null, workspace, cwd), path, revision);
    }

    // 【補足】テキストファイルを読む。空・24KB 超・NUL 文字を含む（バイナリの疑い）・パス不一致・SHA-256 不一致なら利用不可。
    public FileResult read(String tenant, String actor, Locator locator, String path, String revision) {
        var result = exchange(tenant, actor, locator, revision,
                Map.of("protocolVersion", 1, "operation", "read", "path", path));
        var file = result.files();
        try {
            String text = (String) file.get("text");
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            if (bytes.length == 0 || bytes.length > 24576 || text.indexOf('\0') >= 0
                    || !path.equals(file.get("path")) || !DigestUtils.sha256Hex(bytes).equals(file.get("sha256"))) {
                throw unavailable();
            }
            return new FileResult(result.revision(), path, (String) file.get("name"), "text/plain",
                    text, bytes.length, DigestUtils.sha256Hex(bytes));
        } catch (ClassCastException | NullPointerException error) {
            throw unavailable();
        }
    }

    // 【補足】Scope: 解決済みのファイルアクセス範囲（バインディング、ストレージ種別、リビジョン、セッションの worktree 範囲など）。
    // Exchange: ワーカーとのやり取りの結果（リビジョンと files 部分）。
    record Scope(ContextBinding binding, String kind, String revision, Map<String, Object> sessionFileScope, Long mountRevision) {
    }

    private record Exchange(String revision, Map<String, Object> files) {
    }

    // 【補足】ファイル操作の共通処理。手順:
    // 1) readScope() で範囲を解決し、呼び出し側が期待するリビジョンと一致するか確認（古い画面からの要求を拒否）。
    // 2) セマフォで同時実行数を制限。
    // 3) ストレージ種別ごとに委譲。LOCAL の場合はルートの識別情報（device/inode）を付けてワーカーに要求し、
    //    実行後にルートが差し替わっていないか再確認する。
    // 4) 再度スコープを解決し、実行中にリビジョンが変わっていないか確認。
    // 5) 応答のプロトコルバージョンを確認して files 部分を Map に変換して返す。
    private Exchange exchange(String tenant, String actor, Locator locator,
            String expectedRevision, Map<String, Object> files) {
        Scope before = readScope(tenant, actor, locator);
        if (expectedRevision != null && !expectedRevision.equals(before.revision())) {
            throw changed();
        }
        if (!reads.tryAcquire()) {
            throw new ManagedAgentException(503, "workspace_files_busy", "Workspace file access is busy; try again.");
        }
        try {
            Map<String, Object> result;
            if ("SSH_LOCAL".equals(before.kind())) {
                result = ssh.files(before.binding(), files);
            } else if ("LOCAL".equals(before.kind())) {
                var root = guard.fileRoot(before.binding());
                Map<String, Object> request = new LinkedHashMap<>();
                request.put("protocolVersion", 1);
                request.put("operation", "probe");
                request.put("nodeId", "local-files");
                request.put("stateDirectory", properties.getRuntimeBroker().getStateDirectory());
                request.put("root", root.get("root"));
                request.put("allowedRoots", List.of(root.get("root")));
                request.put("cwdRelative", before.binding().getCwdRelative());
                request.put("localRootIdentity", Map.of("device", root.get("device"), "inode", root.get("inode")));
                if (before.sessionFileScope() != null) {
                    request.put("sessionFileScope", before.sessionFileScope());
                }
                request.put("files", files);
                result = localFiles.readFiles(properties.getRuntimeBroker().getNodeExecutable(),
                        properties.getRuntimeBroker().getWorkerEntry(), request);
                if (!root.equals(guard.fileRoot(before.binding()))) {
                    throw changed();
                }
            } else {
                throw new ManagedAgentException(409, "workspace_files_unsupported", "This Workspace storage does not support file references.");
            }
            Scope after = readScope(tenant, actor, locator);
            if (!before.revision().equals(after.revision())) {
                throw changed();
            }
            if (!(result.get("files") instanceof Map<?, ?> contents) || !Integer.valueOf(1).equals(
                    mapper.convertValue(contents.get("protocolVersion"), Integer.class))) {
                throw LocalWorkspaceFiles.unsupported();
            }
            return new Exchange(before.revision(), mapper.convertValue(contents,
                    mapper.getTypeFactory().constructMapType(LinkedHashMap.class, String.class, Object.class)));
        } finally {
            reads.release();
        }
    }

    Scope scope(String tenant, String actor, String workspace, String cwd) {
        return scope(tenant, actor, new Locator(null, workspace, cwd));
    }

    // 【補足】scope(): 書き込み用（行ロック付き）。readScope(): 読み取り用（REPEATABLE READ、ロックなし）。
    Scope scope(String tenant, String actor, Locator locator) {
        return Objects.requireNonNull(transaction.execute(status -> resolveScope(tenant, actor, locator, true)));
    }

    Scope readScope(String tenant, String actor, Locator locator) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        return Objects.requireNonNull(readTransaction.execute(status -> resolveScope(tenant, actor, locator, false)));
    }

    // 【補足】Locator からバインディング（ワークスペース・ストレージ・作業ディレクトリ）を解決し、Scope を作る。
    // セッション指定の場合は、セッション専用の worktree（.qwen-managed-worktrees/<id>）の範囲内に作業ディレクトリが
    // あることと、その worktree ディレクトリの device/inode を sessionFileScope として渡し、ワーカー側でも範囲外アクセスを防ぐ。
    // ストレージがフェンス中（fence_operation_id あり: 保守操作中）なら利用不可。
    // revision は関係する DB 行をまとめて SHA-256 したもので、どれかが変われば値が変わる。
    private Scope resolveScope(String tenant, String actor, Locator locator, boolean lock) {
        ContextBinding binding = locator.sessionId() == null
                ? workspaceBinding(tenant, actor, locator, lock)
                : sessionBinding(tenant, actor, locator.sessionId(), lock);
        if (!properties.getHarness().isWorkspaceFilesEnabled()) {
            throw new ManagedAgentException(409, "workspace_files_disabled", "Workspace file access is disabled.");
        }
        Map<String, Object> sessionFileScope = null;
        long worktreeRevision = 0;
        if (locator.sessionId() != null) {
            JdbcSessionWorktreeStore.requireReady(worktreeFiles, jdbc, tenant, locator.sessionId());
            var worktree = JdbcSessionWorktreeStore.descriptor(worktreeFiles, jdbc, tenant, locator.sessionId());
            if (worktree != null) {
                String prefix = ".qwen-managed-worktrees/" + worktree.worktreeId();
                if (!binding.getCwdRelative().equals(prefix) && !binding.getCwdRelative().startsWith(prefix + "/")) {
                    throw unavailable();
                }
                worktreeRevision = worktree.revision();
                var root = lock ? guard.fileRoot(binding) : guard.fileRootForRead(binding);
                try {
                    var identity = Files.readAttributes(Path.of((String) root.get("root"))
                            .resolve(".qwen-managed-worktrees").resolve(worktree.worktreeId()), "unix:dev,ino", LinkOption.NOFOLLOW_LINKS);
                    JdbcSessionWorktreeStore.requireReady(worktreeFiles, jdbc, tenant, locator.sessionId());
                    sessionFileScope = Map.of("sessionId", locator.sessionId(), "contextDigest", binding.getContextDigest(),
                            "worktreeId", worktree.worktreeId(), "worktreeRevision", worktreeRevision, "cwdRelative", binding.getCwdRelative(),
                            "worktreeRootIdentity", Map.of("device", Long.toUnsignedString(((Number) identity.get("dev")).longValue()),
                                    "inode", Long.toUnsignedString(((Number) identity.get("ino")).longValue())));
                } catch (IOException error) {
                    throw unavailable();
                }
            }
        }
        var rows = jdbc.queryForList("SELECT storage_kind, registration_json, registration_revision, mount_revision, fence_operation_id FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?" + (lock ? " FOR UPDATE" : ""),
                tenant, binding.getStorageId());
        if (rows.size() != 1 || rows.getFirst().get("fence_operation_id") != null) {
            throw unavailable();
        }
        var owner = jdbc.queryForList("SELECT mount_revision, mount_registration_id, mount_state, mount_operation_id FROM ma_storage_owner"
                + " WHERE physical_id = (SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?)",
                tenant, binding.getStorageId());
        try {
            var identity = locator.sessionId() == null ? List.of(actor, binding.getContextDigest(), rows, owner)
                    : List.of(actor, binding.getContextDigest(), rows, owner, locator.sessionId(), worktreeRevision);
            String revision = DigestUtils.sha256Hex(mapper.writeValueAsBytes(identity));
            Long mountRevision = owner.size() == 1 && owner.getFirst().get("mount_revision") instanceof Number value ? value.longValue() : null;
            return new Scope(binding, (String) rows.getFirst().get("storage_kind"), revision, sessionFileScope, mountRevision);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(error);
        }
    }

    private ContextBinding workspaceBinding(String tenant, String actor, Locator locator, boolean lock) {
        var selection = new WorkspaceSelection(locator.workspaceId(), locator.cwdRelative());
        return (lock ? registry.resolveForCreation(tenant, actor, selection)
                : registry.resolveForRead(tenant, actor, selection)).binding();
    }

    // 【補足】セッションからバインディングを解決する。削除済みでないこと、owner_only セッションなら所有者本人であること、
    // ワークスペースへの作成権限、ワークスペースが ACTIVE で世代・ストレージが一致すること、SSH ノードへのアクセス権を確認。
    private ContextBinding sessionBinding(String tenant, String actor, String sessionId, boolean lock) {
        var bindings = jdbc.query("SELECT * FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                        + " AND status <> 'DELETED' AND (owner_only = 0 OR COALESCE(owner_actor_key, creator_actor_key) = ?)"
                        + (lock ? " FOR UPDATE" : ""),
                (result, row) -> ManagedAgentStore.readBinding(result), tenant, sessionId, actor);
        if (bindings.size() != 1 || bindings.getFirst() == null
                || !registry.accessOf(tenant, actor, bindings.getFirst().getWorkspaceId()).canCreate()) {
            throw sessionNotFound();
        }
        var binding = bindings.getFirst();
        if (jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND workspace_id = ? AND state = 'ACTIVE'"
                + " AND workspace_generation = ? AND storage_id = ?", Integer.class, tenant, binding.getWorkspaceId(),
                binding.getWorkspaceGeneration(), binding.getStorageId()).isEmpty()) {
            throw unavailable();
        }
        registry.requireSshNodeAccess(tenant, actor, binding.getStorageId());
        return binding;
    }

    private static ManagedAgentException invalidLocator() {
        return new ManagedAgentException(400, "invalid_request", "Select either a Session or a Workspace directory.");
    }

    private static ManagedAgentException sessionNotFound() {
        return new ManagedAgentException(404, "session_not_found", "Session not found.");
    }

    private static ManagedAgentException changed() {
        return new ManagedAgentException(409, "workspace_file_scope_changed", "Workspace changed; select the file again.");
    }

    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(409, "workspace_file_unavailable", "Workspace file is unavailable.");
    }
}
