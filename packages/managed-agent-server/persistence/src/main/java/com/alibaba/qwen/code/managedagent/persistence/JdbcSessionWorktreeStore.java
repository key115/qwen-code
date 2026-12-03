package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ResolvedBinding;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

// 【補足】このファイルの役割: Session 専用の Git worktree（ワークスペースのリポジトリから切り出した作業ツリー）の
// 状態を DB（ma_session_worktree + ma_operation の SESSION_WORKTREE 操作）で管理する SessionWorktreeStore の JDBC 実装。
// 状態遷移の概略: PREPARING（作成待ち）→ READY（使用可）→ REMOVING（削除待ち）→ REMOVED
//                 途中で FAILED / BLOCKED（保守停止が未確認・識別情報の不一致など）になり得る。
// 主な利用元:
//   - control-plane の SessionWorktreeService: バックグラウンドワーカーとして due() → claim() → 実ファイル操作 →
//     complete() / defer() / retry() を回す（ma_operation のリース = claim_owner / claim_until で排他）。
//   - AgentSessionAdmissions: Session 作成時に admit() で worktree 作成を予約する。
//   - server の SessionWorktreeController: 一覧（list）・取得（get）・削除依頼（cleanup）の API。
// 実ファイル操作（git worktree add / 検証）は WorktreeFiles（setter 注入）が担い、このクラスは DB 側の整合を担う。
@Repository
public class JdbcSessionWorktreeStore
        implements SessionWorktreeStore {
    private WorktreeFiles worktreeFiles;
    @Autowired
    public void configureWorktreeFiles(WorktreeFiles value) { worktreeFiles = value; }

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String SELECT = "SELECT w.*, o.claim_owner, o.claim_generation, o.claim_until, o.phase, o.attempt_count"
            + " FROM ma_session_worktree w JOIN ma_operation o ON o.operation_kind = 'SESSION_WORKTREE'"
            + " AND o.tenant_id = w.tenant_id AND o.operation_id = w.operation_id";
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final TransactionTemplate readTransaction;
    private final JdbcManagedWorkspaceRegistry registry;
    private final WorkspaceStorageGuard guard;
    // 【補足】resumeStopped() が前回どこまで走査したか（worktree_id のカーソル）。20 件ずつ巡回するために保持する。
    private String resumeAfter = "";

    @Autowired
    public JdbcSessionWorktreeStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            JdbcManagedWorkspaceRegistry registry, WorkspaceStorageGuard guard) {
        this(jdbc, new DataSourceTransactionManager(jdbc.getDataSource()), registry, guard);
    }

    public JdbcSessionWorktreeStore(JdbcTemplate jdbc, PlatformTransactionManager manager,
            JdbcManagedWorkspaceRegistry registry, WorkspaceStorageGuard guard) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.readTransaction = new TransactionTemplate(manager);
        this.readTransaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.registry = registry;
        this.guard = guard;
    }

    // 【補足】worktree の元になるワークスペース（バインディング・実ディレクトリ・ストレージ識別ダイジェスト）を解決する。
    // 新しいトランザクションから呼ぶことを強制し、REPEATABLE READ で 2 回読んで結果が一致することを確認する
    // （読み取り中に登録や配置が変わっていたら worktree_source_changed で拒否）。
    public SourceLocation source(String tenant, String actor, WorkspaceSelection selection) {
        WorkspaceStorageKindGuard.requireFreshTransaction();
        SourceLocation before = readSource(tenant, actor, selection);
        if (!before.equals(readSource(tenant, actor, selection))) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        return before;
    }

    private SourceLocation readSource(String tenant, String actor, WorkspaceSelection selection) {
        return readTransaction.execute(status -> {
            ResolvedBinding source = registry.resolveForRead(tenant, actor, selection);
            Path root = guard.verifiedRootForRead(source.binding());
            return new SourceLocation(source, root, storageIdentity(source.binding(), false));
        });
    }

    // 【補足】読めないワークスペースは存在自体を隠して 404、読めるが作成権限が無ければ 403。
    public void authorizeOptions(String tenant, String actor, String workspace) {
        var access = registry.accessOf(tenant, actor, workspace);
        if (!access.canRead()) {
            throw new ManagedAgentException(404, "workspace_not_found", "Workspace not found.");
        }
        if (!access.canCreate()) {
            throw new ManagedAgentException(403, "workspace_forbidden", "Workspace cannot be used.");
        }
    }

    public boolean active(Row row) {
        return jdbc.queryForList("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, row.tenantId(), row.sessionId()).equals(List.of("ACTIVE"));
    }

    public Descriptor describe(String tenant, String session) {
        return descriptor(worktreeFiles, jdbc, tenant, session);
    }

    // 【補足】Session 作成トランザクション内で worktree 作成を予約する。計画（Plan）作成時から元ワークスペースの
    // ルートやストレージ識別情報が変わっていないことを（今度はロック付きで）再確認し、
    // ma_session_worktree 行（PREPARING）と、ワーカーが拾う SESSION_WORKTREE 操作を作る。
    // 実ディレクトリはここでは作らない（後で SessionWorktreeService のワーカーが作る）。
    public void admit(String tenant, String actor, String session, Plan plan, ResolvedBinding source) {
        plan.target(source);
        if (!tenant.equals(plan.tenantId()) || !guard.verifiedRoot(source.binding()).toString().equals(plan.root())) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        worktreeFiles.requireRoot(plan);
        if (plan.storageIdentity() != null && !plan.storageIdentity().equals(storageIdentity(source.binding(), true))) {
            throw SessionWorktreeStore.error("worktree_source_changed");
        }
        long now = System.currentTimeMillis();
        String physical = JdbcWorkspaceExecutionStore.storageKey(jdbc, plan.source());
        jdbc.update("INSERT INTO ma_session_worktree (tenant_id, session_id, workspace_id, storage_id, physical_id,"
                        + " worktree_id, owner_actor_key, state, revision, plan_json, operation_id, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, 'PREPARING', 1, ?, ?, ?, ?)",
                tenant, session, plan.workspaceId(), plan.storageId(), ManagedSchemaKeys.identity(physical), plan.worktreeId(),
                actor, json(plan), plan.worktreeId(), now, now);
        createOperation(tenant, session, plan, plan.worktreeId(), "PREPARING", null);
    }

    private void createOperation(String tenant, String session, Plan plan, String id, String state, String request) {
        new WorkspaceOperations(jdbc, tenant).create(WorkspaceOperations.Kind.SESSION_WORKTREE, id,
                WorkspaceOperations.values("session_id", session, "storage_id", plan.storageId(), "state", state,
                        "phase", state, "delivery_state", "PENDING", "request_json", request == null ? json(plan) : request));
    }

    public static Descriptor descriptor(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, String session) {
        Row row = find(jdbc, tenant, session);
        return verifiedDescriptor(worktreeFiles, jdbc, row);
    }

    // 【補足】API に返す worktree の説明（Descriptor）を作る。READY の場合は実ディレクトリを検証し、
    // 現在のブランチ名を添える。検証に失敗したら（外部から消された・差し替えられた等）行を BLOCKED にして
    // blocked の説明を返す。
    private static Descriptor verifiedDescriptor(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, Row row) {
        if (row != null && "READY".equals(row.state())) {
            try {
                return row.descriptor(worktreeFiles.currentBranch(worktreeFiles.verify(row.plan(), row.identityJson())));
            } catch (ManagedAgentException exception) {
                long revision = blockIdentity(jdbc, row, exception.getCode());
                return new Descriptor(row.worktreeId(), row.sessionId(), row.workspaceId(), "blocked", row.plan().branch(),
                        row.plan().baseCommit(), row.plan().cwdRelative(), row.operationId(), revision, exception.getCode());
            }
        }
        return row == null ? null : row.descriptor();
    }

    // 【補足】isReady / requireReady: worktree を持たない Session は常に「準備完了」扱い。持つ場合は ready のときだけ真。
    // requireCwd: ツール実行の作業ディレクトリ（cwd）が worktree の外に出ていないかを検査する。
    public static boolean isReady(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, String session) {
        Descriptor descriptor = descriptor(worktreeFiles, jdbc, tenant, session);
        return descriptor == null || "ready".equals(descriptor.state());
    }

    public static Map<String, Descriptor> descriptors(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, List<String> sessions) {
        if (sessions.isEmpty()) {
            return Map.of();
        }
        var args = new ArrayList<Object>();
        args.add(tenant);
        args.addAll(sessions);
        return descriptors(worktreeFiles, jdbc, jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.session_id IN ("
                        + String.join(",", Collections.nCopies(sessions.size(), "?")) + ")",
                (record, index) -> row(record, index), args.toArray()));
    }

    static Map<String, Descriptor> descriptors(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, List<Row> rows) {
        var result = new LinkedHashMap<String, Descriptor>();
        rows.forEach(row -> result.put(row.sessionId(), verifiedDescriptor(worktreeFiles, jdbc, row)));
        return result;
    }

    public static void requireReady(WorktreeFiles worktreeFiles, JdbcTemplate jdbc, String tenant, String session) {
        Descriptor descriptor = descriptor(worktreeFiles, jdbc, tenant, session);
        if (descriptor != null && !"ready".equals(descriptor.state())) {
            throw SessionWorktreeStore.error(descriptor.errorCode() == null ? "worktree_" + descriptor.state() : descriptor.errorCode());
        }
    }

    public static void requireCwd(JdbcTemplate jdbc, String tenant, String session, String cwd) {
        Row row = find(jdbc, tenant, session);
        if (row != null && !Path.of(cwd).normalize().startsWith(Path.of(row.plan().worktreeRoot()))) {
            throw SessionWorktreeStore.error("worktree_cwd_outside");
        }
    }

    public static Row find(JdbcTemplate jdbc, String tenant, String session) {
        List<Row> rows = jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.session_id = ?",
                JdbcSessionWorktreeStore::row, tenant, session);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    // 【補足】API からの worktree 取得。可視性のルール:
    //   - ワークスペースを読めること（write = true なら作成権限も必要）
    //   - 紐づく Session が共有 Session か、本人専用（owner_only）なら本人のものであること
    //   - write = true（削除など）の場合は、worktree の作成者本人であること
    // どれかを満たさなければ存在を隠して 404 にする。
    public Row get(String tenant, String actor, String workspace, String id, boolean write) {
        var access = registry.accessOf(tenant, actor, workspace);
        if (!access.canRead() || write && !access.canCreate()) {
            throw notFound();
        }
        List<Row> rows = jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.worktree_id = ?"
                        + " AND EXISTS (SELECT 1 FROM ma_session s WHERE s.tenant_id = w.tenant_id"
                        + " AND s.session_id = w.session_id AND (s.owner_only = 0 OR COALESCE(s.owner_actor_key, s.creator_actor_key) = ?))",
                JdbcSessionWorktreeStore::row, tenant, workspace, id, actor);
        if (rows.size() != 1) {
            throw notFound();
        }
        if (write && jdbc.queryForList("SELECT 1 FROM ma_session_worktree WHERE tenant_id = ? AND worktree_id = ?"
                        + " AND owner_actor_key = ?", Integer.class, tenant, id, actor).isEmpty()) {
            throw notFound();
        }
        return rows.getFirst();
    }

    public List<Descriptor> list(String tenant, String actor, String workspace) {
        if (!registry.accessOf(tenant, actor, workspace).canRead()) {
            throw notFound();
        }
        List<Row> rows = jdbc.query(SELECT + " WHERE w.tenant_id = ? AND w.workspace_id = ? AND w.state <> 'REMOVED'"
                        + " AND EXISTS (SELECT 1 FROM ma_session s WHERE s.tenant_id = w.tenant_id"
                        + " AND s.session_id = w.session_id AND (s.owner_only = 0 OR COALESCE(s.owner_actor_key, s.creator_actor_key) = ?))"
                        + " ORDER BY w.gmt_create DESC",
                JdbcSessionWorktreeStore::row, tenant, workspace, actor);
        var descriptions = descriptors(worktreeFiles, jdbc, rows);
        return rows.stream().map(row -> descriptions.get(row.sessionId())).toList();
    }

    // 【補足】ワーカー向け: 実行可能時刻を過ぎ、誰もリースを持っていない（または期限切れの）作成・削除待ちを最大 20 件。
    public List<Row> due() {
        long now = System.currentTimeMillis();
        return jdbc.query(SELECT + " WHERE w.state IN ('PREPARING', 'REMOVING') AND o.delivery_state = 'PENDING'"
                + " AND o.available_at <= ? AND (o.claim_until IS NULL OR o.claim_until <= ?) ORDER BY o.available_at LIMIT 20",
                JdbcSessionWorktreeStore::row, now, now);
    }

    // 【補足】worktree の準備に失敗（FAILED/BLOCKED）したのに、最初のターンが受理済みのまま未送信で残っている
    // Session を探す。SessionWorktreeService がこれらのターンを失敗として片付けるのに使う【推測】。
    public List<String[]> failedInitialSessions() {
        return jdbc.query("SELECT DISTINCT w.tenant_id, w.session_id, w.failure_code FROM ma_session_worktree w"
                + " JOIN ma_turn t ON t.tenant_id = w.tenant_id AND t.session_id = w.session_id"
                + " WHERE w.state IN ('FAILED','BLOCKED') AND t.status = 'ACCEPTED' AND t.is_submission_attempted = FALSE LIMIT 20",
                (result, index) -> new String[] {result.getString("tenant_id"), result.getString("session_id"), result.getString("failure_code")});
    }

    // 【補足】ワーカーが作業を引き受ける（リース取得）。手順:
    //   1. テナント単位のドメインロックを取り、操作行がまだ PENDING かつリース切れであることを FOR UPDATE で確認。
    //   2. 対象ストレージがこの操作で保守（maintenance）中なのに保持者が残っていれば、停止が確認できないので
    //      BLOCKED（maintenance_stop_unverified）にして引き受けない（resumeStopped() が後で再開させる）。
    //   3. リース所有者・期限を設定し、世代（claim_generation）を 1 進める。成功したら最新行を返す。
    // 引き受けられなかった場合は null を返す（別ワーカーが先に取った等）。
    public Row claim(Row row, String owner, long leaseMillis) {
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, row.tenantId());
            long now = System.currentTimeMillis();
            if (jdbc.queryForList("SELECT 1 FROM ma_operation WHERE operation_ref = ? AND delivery_state = 'PENDING'"
                            + " AND (claim_until IS NULL OR claim_until <= ?) FOR UPDATE", Integer.class,
                    ManagedSchemaKeys.identity(key(row)), now).isEmpty()) {
                return null;
            }
            String physical = JdbcWorkspaceExecutionStore.storageKey(jdbc, SessionWorktreeStore.storageBinding(row.plan()));
            if (!jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ? AND maintenance_id = ?"
                    + " AND holder_id IS NOT NULL FOR UPDATE", Integer.class,
                    ManagedSchemaKeys.identity(physical), row.operationId()).isEmpty()) {
                jdbc.update("UPDATE ma_session_worktree SET state = 'BLOCKED', failure_code = 'maintenance_stop_unverified',"
                        + " revision = revision + 1 WHERE tenant_id = ? AND worktree_id = ?", row.tenantId(), row.worktreeId());
                return null;
            }
            if (jdbc.update("UPDATE ma_operation SET claim_owner = ?, claim_until = ?, claim_generation = claim_generation + 1"
                            + " WHERE operation_ref = ? AND delivery_state = 'PENDING' AND (claim_until IS NULL OR claim_until <= ?)",
                    owner, now + leaseMillis, ManagedSchemaKeys.identity(key(row)), now) != 1) {
                return null;
            }
            return find(jdbc, row.tenantId(), row.sessionId());
        });
    }

    // 【補足】renew: 長い作業中にリース期限を延長する（所有者・世代が一致し、まだ期限内のときだけ）。
    // complete: リースを確認したうえで worktree 行と操作行を最終状態にし、リースを解放する。
    public boolean renew(Row row, String owner, long leaseMillis) {
        return jdbc.update("UPDATE ma_operation SET claim_until = ? WHERE operation_ref = ? AND claim_owner = ?"
                        + " AND claim_generation = ? AND claim_until > ?", System.currentTimeMillis() + leaseMillis,
                ManagedSchemaKeys.identity(key(row)), owner, row.generation(), System.currentTimeMillis()) == 1;
    }

    public boolean complete(Row row, String owner, String state, String identity, String error) {
        return transaction.execute(status -> {
            if (!lockClaim(row, owner)) {
                return false;
            }
            jdbc.update("UPDATE ma_session_worktree SET state = ?, identity_json = COALESCE(?, identity_json),"
                            + " failure_code = ?, revision = revision + 1, gmt_modified = ? WHERE tenant_id = ? AND session_id = ?",
                    state, identity, error, System.currentTimeMillis(), row.tenantId(), row.sessionId());
            jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, delivery_state = 'DONE', failure_code = ?,"
                            + " completed_at = ?, claim_owner = NULL, claim_until = NULL WHERE operation_ref = ?",
                    state, state, error, System.currentTimeMillis(), ManagedSchemaKeys.identity(key(row)));
            return true;
        });
    }

    public void defer(Row row, String owner, String error) {
        defer(row, owner, error, false);
    }

    public void retry(Row row, String owner, String error) {
        defer(row, owner, error, true);
    }

    // 【補足】作業を後回しにしてリースを手放す。defer（一時的な待ち）は 1 秒後に再実行、
    // retry（失敗）は試行回数を増やし指数バックオフ（1 秒 × 2^試行回数、上限 60 秒）で再実行する。
    private void defer(Row row, String owner, String error, boolean failure) {
        transaction.executeWithoutResult(status -> {
            if (lockClaim(row, owner)) {
                long delay = failure ? Math.min(60000, 1000L << Math.min(row.attempts(), 6)) : 1000;
                jdbc.update("UPDATE ma_operation SET available_at = ?, attempt_count = attempt_count + ?,"
                                + " claim_owner = NULL, claim_until = NULL WHERE operation_ref = ?",
                        System.currentTimeMillis() + delay, failure ? 1 : 0, ManagedSchemaKeys.identity(key(row)));
                jdbc.update("UPDATE ma_session_worktree SET failure_code = ? WHERE tenant_id = ? AND session_id = ?",
                        error, row.tenantId(), row.sessionId());
            }
        });
    }

    // 【補足】保守停止が未確認で BLOCKED になった worktree を、停止が確認できたものから再開させる。
    // worktree_id 順に 20 件ずつ巡回し（resumeAfter カーソル）、各行について別トランザクションで
    // 最新状態を読み直し、状態・操作・世代が変わっていなければ元の段階（PREPARING / REMOVING）へ戻す。
    // operationId = worktreeId なら作成操作、異なれば削除操作（cleanup() で別 ID を発行するため）。
    public void resumeStopped() {
        List<Row> candidates = jdbc.query(SELECT + " WHERE w.state = 'BLOCKED' AND w.failure_code = 'maintenance_stop_unverified'"
                + " AND w.worktree_id > ? ORDER BY w.worktree_id LIMIT 20", JdbcSessionWorktreeStore::row, resumeAfter);
        resumeAfter = candidates.isEmpty() ? "" : candidates.getLast().worktreeId();
        for (Row row : candidates) {
            transaction.executeWithoutResult(status -> {
                WorkspaceStorageKindGuard.lockDomain(jdbc, row.tenantId());
                Row current = find(jdbc, row.tenantId(), row.sessionId());
                if (current == null || !"BLOCKED".equals(current.state()) || !current.operationId().equals(row.operationId())
                        || current.generation() != row.generation()) {
                    return;
                }
                var binding = SessionWorktreeStore.storageBinding(row.plan());
                if (maintenanceHeld(row) || !WorkspaceMaintenanceRecovery.stopped(jdbc, binding, row.operationId(), row.generation())) {
                    return;
                }
                String state = row.operationId().equals(row.worktreeId()) ? "PREPARING" : "REMOVING";
                jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, delivery_state = 'PENDING', available_at = 0,"
                        + " claim_owner = NULL, claim_until = NULL, failure_code = NULL WHERE operation_ref = ?",
                        state, state, ManagedSchemaKeys.identity(key(row)));
                jdbc.update("UPDATE ma_session_worktree SET state = ?, failure_code = NULL, revision = revision + 1"
                        + " WHERE tenant_id = ? AND session_id = ? AND state = 'BLOCKED'", state, row.tenantId(), row.sessionId());
            });
        }
    }

    public boolean maintenanceHeld(Row row) {
        return !jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ? AND maintenance_id = ?"
                        + " AND holder_id IS NOT NULL", Integer.class,
                ManagedSchemaKeys.identity(JdbcWorkspaceExecutionStore.storageKey(jdbc, SessionWorktreeStore.storageBinding(row.plan()))),
                row.operationId()).isEmpty();
    }

    // 【補足】worktree の削除依頼（API）。冪等キー（idempotencyKey）から決定的な操作 ID を作る
    // （UUID.nameUUIDFromBytes = 名前ベースの UUID v3）ので、同じ依頼の再送は同じ操作として扱われ二重登録されない。
    // READY / FAILED で、削除を妨げる要因（cleanupBlocker）が無い場合だけ REMOVING に遷移させる。
    public Row cleanup(String tenant, String actor, String workspace, String id, String idempotencyKey) {
        if (idempotencyKey == null || idempotencyKey.isBlank() || idempotencyKey.length() > 512) {
            throw SessionWorktreeStore.error("invalid_idempotency_key");
        }
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant);
            Row row = get(tenant, actor, workspace, id, true);
            String operation = UUID.nameUUIDFromBytes((tenant + "\0" + actor + "\0" + id + "\0" + idempotencyKey)
                    .getBytes(StandardCharsets.UTF_8)).toString().replace("-", "");
            if (row.operationId().equals(operation) || "REMOVED".equals(row.state())) {
                return row;
            }
            if (!jdbc.queryForList("SELECT 1 FROM ma_operation WHERE operation_kind = 'SESSION_WORKTREE'"
                    + " AND tenant_id = ? AND operation_id = ?", Integer.class, tenant, operation).isEmpty()) {
                return row;
            }
            String blocker = cleanupBlocker(row);
            if (!List.of("READY", "FAILED").contains(row.state()) || blocker != null) {
                throw SessionWorktreeStore.error(blocker == null ? "worktree_not_ready" : blocker);
            }
            createOperation(tenant, row.sessionId(), row.plan(), operation, "REMOVING",
                    json(Map.of("worktreeId", id, "actor", actor, "idempotencyKey", idempotencyKey)));
            jdbc.update("UPDATE ma_session_worktree SET state = 'REMOVING', operation_id = ?, revision = revision + 1,"
                    + " failure_code = NULL WHERE tenant_id = ? AND worktree_id = ?", operation, tenant, id);
            return find(jdbc, tenant, row.sessionId());
        });
    }

    // 【補足】削除してはいけない理由をエラーコードで返す（無ければ null）:
    // 作成権限なし / Session がまだ終了していない / ランタイムが使用中 / 子ワークスペースが進行中 /
    // アップロードや子 Session の開始・終了操作が未完了。
    public String cleanupBlocker(Row row) {
        if (!registry.accessOf(row.tenantId(), row.actor(), row.workspaceId()).canCreate()) {
            return "worktree_forbidden";
        }
        var states = jdbc.queryForList("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                String.class, row.tenantId(), row.sessionId());
        if (states.size() != 1 || !List.of("CLOSED", "ARCHIVED", "DELETED").contains(states.getFirst())) {
            return "worktree_session_active";
        }
        if (!jdbc.queryForList("SELECT 1 FROM ma_runtime_session WHERE tenant_id = ? AND harness_session_id = ?"
                        + " AND (session_state <> 'RELEASED' OR execution_storage_id IS NOT NULL)", Integer.class,
                row.tenantId(), row.sessionId()).isEmpty()) {
            return "worktree_runtime_busy";
        }
        if (!jdbc.queryForList("SELECT 1 FROM ma_workspace WHERE tenant_id = ? AND parent_session_id = ?"
                        + " AND workspace_kind = 'CHILD_GIT' AND child_state IN ('preparing','ready','merging','applying','applied','discarding','blocked')",
                Integer.class, row.tenantId(), row.sessionId()).isEmpty()) {
            return "worktree_children_busy";
        }
        if (!jdbc.queryForList("SELECT 1 FROM ma_operation WHERE tenant_id = ? AND session_id = ?"
                        + " AND operation_kind IN ('WORKSPACE_UPLOAD','CHILD_SESSION_START','CHILD_SESSION_CLOSE')"
                        + " AND completed_at IS NULL AND state NOT IN ('SUCCEEDED','FAILED','CANCELLED')",
                Integer.class, row.tenantId(), row.sessionId()).isEmpty()) {
            return "worktree_operations_busy";
        }
        return null;
    }

    // 【補足】自分（owner + 世代）がまだ有効なリースを持っているかを FOR UPDATE で確認する。
    // リースを失った古いワーカーが結果を書き込むのを防ぐ（フェンシング）。
    private boolean lockClaim(Row row, String owner) {
        return !jdbc.queryForList("SELECT 1 FROM ma_operation WHERE operation_ref = ? AND claim_owner = ?"
                        + " AND claim_generation = ? AND claim_until > ? FOR UPDATE", Integer.class,
                ManagedSchemaKeys.identity(key(row)), owner, row.generation(), System.currentTimeMillis()).isEmpty();
    }

    private static long blockIdentity(JdbcTemplate jdbc, Row row, String code) {
        // The refused caller may roll back its own admission transaction.
        // 拒否された呼び出し元は、自身の受け入れトランザクションをロールバックする場合がある。
        // 【補足】そのため PROPAGATION_REQUIRES_NEW（独立した新しいトランザクション）で BLOCKED への更新を
        // 確定させ、呼び出し元がロールバックしても BLOCKED 状態が残るようにしている。
        var update = new TransactionTemplate(new DataSourceTransactionManager(
                Objects.requireNonNull(jdbc.getDataSource())));
        update.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        return Objects.requireNonNull(update.execute(status -> {
            jdbc.update("UPDATE ma_session_worktree SET state = 'BLOCKED', failure_code = ?, revision = revision + 1"
                            + " WHERE tenant_id = ? AND session_id = ? AND state = 'READY'", code, row.tenantId(), row.sessionId());
            return jdbc.queryForObject("SELECT revision FROM ma_session_worktree WHERE tenant_id = ? AND session_id = ?",
                    Long.class, row.tenantId(), row.sessionId());
        }));
    }

    // 【補足】ストレージのエイリアス行と物理所有者行の主要な版数（登録・マウント・フェンス操作）を JSON 化し
    // SHA-256 を取った「ストレージ識別ダイジェスト」。計画時と受け入れ時で比較し、間にストレージの
    // 再登録や再マウントがあったことを検出する。
    private String storageIdentity(ContextBinding binding, boolean lock) {
        var alias = jdbc.queryForList("SELECT physical_id, registration_revision, mount_revision, fence_operation_id"
                        + " FROM ma_storage WHERE tenant_id = ? AND storage_id = ?" + (lock ? " FOR UPDATE" : ""),
                binding.getTenantId(), binding.getStorageId());
        var owner = jdbc.queryForList("SELECT mount_revision, mount_registration_id, mount_state, mount_operation_id"
                        + " FROM ma_storage_owner WHERE physical_id = ?" + (lock ? " FOR UPDATE" : ""),
                ManagedSchemaKeys.identity(lock ? JdbcWorkspaceExecutionStore.storageKey(jdbc, binding)
                        : LocalStorageOwners.key(jdbc, binding.getTenantId(), binding.getStorageId(), false)));
        return DigestUtils.sha256Hex(json(List.of(alias, owner)));
    }

    private static String key(Row row) {
        return WorkspaceOperations.key(WorkspaceOperations.Kind.SESSION_WORKTREE, row.tenantId(), row.operationId());
    }

    private static Row row(ResultSet result, int index) throws SQLException {
        return readRow(result, "");
    }

    static Row readRow(ResultSet result, String prefix) throws SQLException {
        try {
            return new Row(result.getString(prefix + "tenant_id"), result.getString(prefix + "session_id"), result.getString(prefix + "workspace_id"),
                    result.getString(prefix + "worktree_id"), result.getString(prefix + "state"), JSON.readValue(result.getString(prefix + "plan_json"), Plan.class),
                    result.getString(prefix + "identity_json"), result.getString(prefix + "operation_id"), result.getString(prefix + "claim_owner"),
                    result.getLong(prefix + "claim_generation"), result.getObject(prefix + "claim_until") instanceof Number claim ? claim.longValue() : null, result.getString(prefix + "phase"),
                    result.getInt(prefix + "attempt_count"), result.getLong(prefix + "revision"), result.getString(prefix + "failure_code"), result.getString(prefix + "owner_actor_key"));
        } catch (IOException exception) {
            throw new IllegalStateException("Invalid Session worktree record", exception);
        }
    }

    private static String json(Object value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (IOException exception) {
            throw new IllegalStateException("Invalid Session worktree identity", exception);
        }
    }

    private static ManagedAgentException notFound() {
        return new ManagedAgentException(404, "worktree_not_found", "Session worktree not found.");
    }
}
