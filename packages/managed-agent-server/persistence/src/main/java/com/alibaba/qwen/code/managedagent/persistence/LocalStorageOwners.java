package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.io.IOException;
import java.nio.file.AccessDeniedException;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import java.util.function.Function;

// 【補足】このファイルの役割: ローカルディスク上のワークスペースディレクトリ（LOCAL ストレージ）と、
// その「物理的な所有者（ma_storage_owner）」・「論理的な別名（エイリアス = ma_storage 行）」の対応を扱う static ヘルパー。
// 用語:
//   - 物理 ID（physical_id）: ホスト ID・デバイス・inode・作成時刻から作るディレクトリの実体識別子。パス名ではなく
//     実体で識別するので、シンボリックリンクや同じディレクトリの別パス指定を見抜ける。
//   - エイリアス: テナントごとの storage_id。1 つの物理ディレクトリに複数テナント／複数 ID の別名が付き得る。
// 主な利用元: WorkspaceStorageGuard（登録・復旧時の検証全般）、JdbcWorkspaceExecutionStore / WorkspaceOperations /
// JdbcSessionWorktreeStore（key() で物理 ID を解決）、JdbcSshWorkspaceStore（重複ルート検査）、
// WorkspaceMigrationAdmission（requireOwner）。
// 【補足】下の 4 つの *_AUTHORITY_SQL は「そのエイリアスがまだ何かに使われている（権限を持っている）か」を
// 判定するクエリ。lockCovered() の物理復旧で、復旧元以外のエイリアスが使用中なら復旧を拒否するのに使う。
//   - SESSION: リソース回収が終わっていない Session がそのストレージを使っている
//   - RUNTIME: 解放されていないランタイムバインディングがある（失敗でも初期化済みなら使用中扱い）
//   - OPERATION: 復旧・移行・アップロード・子ワークスペース等の操作が進行中
//   - HEAD: ストレージ ID 未設定の旧 Session が、ワークスペース経由でこのストレージを使っている
final class LocalStorageOwners {
    static final String SESSION_AUTHORITY_SQL = "SELECT 1 FROM ma_session WHERE tenant_id = ? AND workspace_storage_id = ? AND is_resource_gc_completed = FALSE LIMIT 1";
    static final String RUNTIME_AUTHORITY_SQL = "SELECT 1 FROM ma_runtime_binding WHERE tenant_id = ? AND storage_id = ?"
            + " AND (binding_state NOT IN ('FAILED', 'RELEASED')"
            + " OR (binding_state = 'FAILED' AND is_provision_seeded = TRUE)) LIMIT 1";
    static final String OPERATION_AUTHORITY_SQL = "SELECT 1 FROM ma_operation WHERE tenant_id = ? AND storage_id = ?"
            + " AND ((operation_kind IN ('WORKSPACE_RECOVERY', 'WORKSPACE_OPERATOR_RECOVERY', 'STORAGE_MIGRATION')"
            + " AND state IN ('CAPTURING', 'VERIFYING', 'PREPARED', 'ATTESTED', 'RETIRING', 'RETIRED', 'PREPARING', 'INVALIDATED'))"
            + " OR (operation_kind = 'WORKSPACE_UPLOAD' AND state = 'RUNNING')"
            + " OR (operation_kind = 'CHILD_WORKSPACE' AND state IN ('"
            + String.join("', '", JdbcChildWorkspaceStore.PREPARING, JdbcChildWorkspaceStore.READY, JdbcChildWorkspaceStore.MERGING,
                    JdbcChildWorkspaceStore.APPLYING, JdbcChildWorkspaceStore.APPLIED, JdbcChildWorkspaceStore.DISCARDING,
                    JdbcChildWorkspaceStore.CONFLICTED, JdbcChildWorkspaceStore.BLOCKED, JdbcChildWorkspaceStore.FAILED) + "'))) LIMIT 1";
    // 【補足】SQL 文字列中の /*! ... */ は MySQL の「実行されるコメント」（MySQL ではヒントとして解釈され、
    // 他の DB では単なるコメントとして無視される）。STRAIGHT_JOIN / FORCE INDEX で結合順・使用インデックスを固定し、
    // 意図しないテーブル全走査（と広範囲のロック）を防ぐ。
    static final String HEAD_AUTHORITY_SQL = "SELECT /*! STRAIGHT_JOIN */ 1 FROM ma_session s USE INDEX (idx_ma_session_storage_scope)"
            + " JOIN ma_session_head h ON h.tenant_id = s.tenant_id AND h.harness_session_id = s.session_id"
            + " AND s.is_publication_retention_registered = 1"
            + " JOIN ma_workspace w ON w.tenant_id = s.tenant_id AND w.workspace_id = h.workspace_id"
            + " WHERE s.tenant_id = ? AND s.workspace_storage_id IS NULL AND s.is_resource_gc_completed = FALSE"
            + " AND h.head_kind = 'MANAGED_SESSION' AND w.tenant_id = ? AND w.storage_id = ? LIMIT 1";

    private LocalStorageOwners() {
    }

    // 【補足】ディレクトリ実体の識別情報から物理 ID 文字列を作る。デバイス値が 32 桁の 16 進なら新形式
    // （local-storage/2）、そうでなければ旧形式の数値デバイス（local-storage/1）として区別する。
    static String physicalKey(StorageIdentityReader.Identity identity) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.PHYSICAL_REF_BYTES,
                identity.device().matches("[0-9a-f]{32}") ? "local-storage/2" : "local-storage/1",
                identity.hostId(), identity.device(), identity.inode(), identity.birthTime());
    }

    // 【補足】ディレクトリ root の現在の識別情報を読む。新形式で読めても、同じディレクトリが旧形式の識別情報で
    // 既に所有者登録されていれば旧形式を返す（形式移行後も既存登録と同一視するための互換処理）。
    // 読み取り失敗は「ワークスペース利用不可」例外に変換する。
    static Identity identity(JdbcTemplate jdbc, StorageIdentityReader identities, Path root) {
        try {
            Identity current = identities.read(root);
            if (current.device().matches("[0-9a-f]{32}")) {
                Identity legacy = identities.readLegacy(root);
                if (current.hostId().equals(legacy.hostId()) && current.inode().equals(legacy.inode())
                        && current.birthTime().equals(legacy.birthTime())
                        && !jdbc.queryForList("SELECT 1 FROM ma_storage_owner WHERE physical_id = ?"
                                + " AND mount_root = ? AND mount_host_id = ? AND mount_device = ?"
                                + " AND mount_inode = ? AND mount_birth_time = ?", Integer.class,
                                physicalKey(legacy), legacy.root(), legacy.hostId(), legacy.device(),
                                legacy.inode(), legacy.birthTime()).isEmpty()) {
                    return legacy;
                }
            }
            return current;
        } catch (IOException | RuntimeException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    // 【補足】期待値 expected と同じ形式（数値デバイスなら旧形式）で読み直す版。比較用。
    static Identity identity(StorageIdentityReader identities, Path root, Identity expected) {
        try {
            return expected.device().matches("[0-9]{1,20}") ? identities.readLegacy(root) : identities.read(root);
        } catch (IOException | RuntimeException error) {
            throw WorkspaceExecutionStore.unavailable(error);
        }
    }

    // 【補足】ストレージ移行（STORAGE_MIGRATION）が完了済みなら、その際に記録したファイル履歴ディレクトリ
    // （$QWEN_HOME/file-history）の識別情報が今も同じ実体かを確認する。手順:
    //   1. 最新の完了済み移行操作から history_identity_json を読む（無ければ何もしない）。
    //   2. 環境変数 QWEN_HOME が絶対パスで、その file-history が記録されたパスと一致すること。
    //   3. QWEN_HOME がシンボリックリンクを含まない実パスであり、ディレクトリ実体の識別情報が記録と一致すること。
    // probe = true（存在確認の試行）では一時的な I/O エラーを「一時的に利用不可」として区別する。
    static void verifyHistory(JdbcTemplate jdbc, ObjectMapper json, StorageIdentityReader identities,
            String tenantId, String storageId, boolean probe) {
        var migrations = jdbc.query("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_kind = 'STORAGE_MIGRATION'"
                + " AND tenant_id = ? AND storage_id = ? AND state = 'COMPLETED'"
                + " AND (phase IS NULL OR phase <> 'IDENTITY_REATTESTATION') ORDER BY gmt_modified DESC LIMIT 1",
                (row, index) -> WorkspaceOperations.operation(row), tenantId, storageId);
        if (!migrations.isEmpty()) {
            Identity expected;
            try {
                expected = json.readValue((String) migrations.getFirst().get("history_identity_json"), Identity.class);
            } catch (IOException error) {
                throw WorkspaceExecutionStore.unavailable();
            }
            String home = System.getenv("QWEN_HOME");
            if (home == null || !Path.of(home).isAbsolute()
                    || !Path.of(home).resolve("file-history").toString().equals(expected.root())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            try {
                if (!Path.of(home).toRealPath().equals(Path.of(home))
                        || !expected.equals(expected.device().matches("[0-9]{1,20}")
                                ? identities.readLegacy(Path.of(expected.root())) : identities.read(Path.of(expected.root())))) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            } catch (NoSuchFileException | AccessDeniedException error) {
                throw WorkspaceExecutionStore.unavailable();
            } catch (IOException error) {
                if (probe) {
                    throw WorkspaceExecutionStore.unavailableTransient(error);
                }
                throw WorkspaceExecutionStore.unavailable();
            } catch (RuntimeException error) {
                throw WorkspaceExecutionStore.unavailable();
            }
        }
    }

    // 【補足】新しく登録するディレクトリが、同じホスト上の既存の別物理所有者のディレクトリと入れ子
    // （親子関係）になっていないかを確認する。例: /data/ws が登録済みのとき /data/ws/a や /data は 409。
    // ホスト単位のドメインロックと FOR UPDATE で、同時登録による検査のすり抜けを防ぐ。
    static void requireNonOverlapping(JdbcTemplate jdbc, StorageIdentityReader.Identity identity) {
        WorkspaceStorageKindGuard.lockDomain(jdbc, "local-storage-host/" + identity.hostId());
        String key = physicalKey(identity);
        var owners = jdbc.queryForList("SELECT physical_id, mount_root FROM ma_storage_owner"
                + " WHERE mount_host_id = ? AND storage_kind IN ('LOCAL', 'SSH_LOCAL') FOR UPDATE", identity.hostId());
        for (var owner : owners) {
            String root = (String) owner.get("mount_root");
            if (!samePhysicalRef(owner.get("physical_id"), key)
                    && root != null
                    && (contains(root, identity.root()) || contains(identity.root(), root))) {
                throw new RuntimeBrokerException(409, "storage_overlapping_roots",
                        "Workspace directory overlaps an existing physical owner.", false);
            }
        }
    }

    /** The column is VARBINARY; row-reading callers decode it to text, others keep the bytes.
     * 列の型は VARBINARY。行を読み取る呼び出し元はテキストにデコードし、それ以外はバイト列のまま
     * 使う。
     */
    private static boolean samePhysicalRef(Object stored, String key) {
        return stored instanceof byte[] bytes
                ? java.util.Arrays.equals(bytes, key.getBytes(java.nio.charset.StandardCharsets.UTF_8))
                : key.equals(stored);
    }

    // 【補足】candidate が root と同じか root 配下か。末尾に "/" を補って比較するので /data/ws と /data/ws2 は別扱い。
    private static boolean contains(String root, String candidate) {
        return root.equals(candidate) || candidate.startsWith(root.endsWith("/") ? root : root + "/");
    }

    // 【補足】エイリアス（ma_storage 行）を読む。無ければ null。テナント・ID が一致しないか、
    // 種類が LOCAL / UNREGISTERED 以外なら利用不可例外。lock = true なら FOR UPDATE で行ロックする。
    static Map<String, Object> alias(JdbcTemplate jdbc, String tenant, String storage, boolean lock) {
        return alias(jdbc, tenant, storage, lock ? " FOR UPDATE" : "");
    }

    private static Map<String, Object> alias(JdbcTemplate jdbc, String tenant, String storage, String lock) {
        var rows = WorkspaceOperations.rows(jdbc, "SELECT " + ManagedSchemaProjection.STORAGE.columns() + " FROM ma_storage WHERE tenant_id = ? AND storage_id = ?" + lock,
                tenant, storage);
        if (rows.isEmpty()) {
            return null;
        }
        var row = rows.getFirst();
        if (!tenant.equals(row.get("tenant_id")) || !storage.equals(row.get("storage_id"))
                || !Set.of("LOCAL", "UNREGISTERED").contains(row.get("storage_kind"))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return row;
    }

    // 【補足】エイリアスから物理 ID を解決する。トランザクション中なら自動でロック付きにする。
    // 登録済み（REGISTERED / RETIRING）の LOCAL エイリアスで、対応する物理所有者行がちょうど 1 つある場合だけ成功。
    static String key(JdbcTemplate jdbc, String tenant, String storage) {
        return key(jdbc, tenant, storage, TransactionSynchronizationManager.isActualTransactionActive());
    }

    static String key(JdbcTemplate jdbc, String tenant, String storage, boolean lock) {
        String clause = lock ? " FOR UPDATE" : "";
        var alias = alias(jdbc, tenant, storage, clause);
        requireOwner(jdbc, alias, clause);
        return (String) alias.get("physical_id");
    }

    static Map<String, Object> requireOwner(JdbcTemplate jdbc, Map<String, Object> alias, String lock) {
        if (alias == null || !"LOCAL".equals(alias.get("storage_kind"))
                || !Set.of("REGISTERED", "RETIRING").contains(alias.get("registration_state"))
                || !(alias.get("physical_id") instanceof String physical)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        var owners = WorkspaceOperations.rows(jdbc, "SELECT physical_id, storage_kind, mount_state FROM ma_storage_owner WHERE physical_id = ?"
                + lock, physical);
        if (owners.size() != 1 || !physical.equals(owners.getFirst().get("physical_id"))
                || !"LOCAL".equals(owners.getFirst().get("storage_kind"))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return owners.getFirst();
    }
    // 【補足】物理復旧（ディレクトリ実体の作り直し等）の前に、同じ物理ディレクトリを共有する全エイリアスを
    // ロックし、「復旧元以外のエイリアスが使用中でない（= 復旧の影響範囲に収まっている）」ことを確認する。
    // 手順:
    //   1. トランザクション必須。復旧元エイリアスから物理 ID を得る。
    //   2. コミット済み読み取りで同じ物理 ID のエイリアス一覧を取り、(tenant_id, storage_id) 順にロックする。
    //   3. 物理 ID 用インデックス経由で改めて全エイリアスをロック付きで読み、128 件以下で復旧元を含むことを確認。
    //   4. 全エイリアスが LOCAL で、復旧元の物理 ID が変わっていないことを確認。
    //   5. 復旧元以外のエイリアスに SESSION / RUNTIME / OPERATION / HEAD の使用中権限が残っていれば 409。
    // 戻り値は物理 ID。主な呼び出し元は WorkspaceStorageGuard。
    static String lockCovered(JdbcTemplate jdbc, String tenant, String storage) {
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Physical recovery requires a transaction");
        }
        var source = alias(jdbc, tenant, storage, false);
        if (source == null || !(source.get("physical_id") instanceof String physical)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        String[] sourceAlias = {tenant, storage};
        // Lock the aliases through (tenant_id, storage_id), in (tenant_id,
        // storage_id) order, before the scan below reaches their primary
        // records: storage admission locks an alias record before its primary
        // record (WorkspaceMigrationAdmission.owner), and two recoveries of
        // aliases sharing this storage take them in one order. On a pooled
        // DataSource the list comes from a committed read (committedRead)
        // rather than this transaction's snapshot; on the single-connection
        // offline entry it is that transaction's first snapshot instead. An
        // alias registered after that read is locked by the scan alone, which
        // never locks its alias record; a recovery of another alias that
        // already saw it can then deadlock with this one.
        // 後続の走査が主キー側のレコードに達する前に、(tenant_id, storage_id) を使ってエイリアスを同じ
        // キー順でロックする。ストレージの受け入れ判定は主キー側より先にエイリアスのレコードをロックし
        // （WorkspaceMigrationAdmission.owner）、同じストレージの別々のエイリアスを二つの復旧処理が扱う
        // 際にも取得順がそろう。接続プールを使う DataSource では committedRead によるコミット済み
        // 読み取りで一覧を取得し、現在のトランザクションのスナップショットは使わない。
        // 単一接続のオフライン経路では、そのトランザクションの最初のスナップショットになる。
        // 一覧の読み取り後に登録されたエイリアスは後続の走査でしかロックされず、この走査はエイリアス側の
        // レコードをロックしない。その登録をすでに認識した別エイリアスの復旧処理とはデッドロックし得る。
        List<String[]> listed = committedRead(jdbc, current -> current.query(
                "SELECT tenant_id, storage_id FROM ma_storage WHERE physical_id = ? ORDER BY tenant_id, storage_id LIMIT 129",
                (row, index) -> new String[] {row.getString("tenant_id"), row.getString("storage_id")}, physical),
                "Physical recovery alias list is unavailable");
        // 【補足】String[] は equals/compareTo を持たないので、Comparator を渡した TreeSet で
        // (tenant_id, storage_id) の辞書順に並べつつ重複を除く。復旧元自身も必ず含める。
        var known = new TreeSet<String[]>(
                Comparator.comparing((String[] alias) -> alias[0]).thenComparing(alias -> alias[1]));
        known.addAll(listed);
        known.add(sourceAlias);
        // A range read of the alias unique index, which yields (tenant_id,
        // storage_id) order. The index is forced so this is never a table scan,
        // and physical_id is read so it is never a scan of the whole alias
        // index either, which a covering read becomes once the list is as long
        // as the estimated row count, locking every gap of the index.
        // エイリアスの一意インデックスを範囲読み取りし、(tenant_id, storage_id) 順で行を得る。
        // インデックスを明示してテーブル全体の走査を防ぎ、physical_id も読むことでエイリアスインデックス
        // 全体の走査を防ぐ。インデックスだけで値を得られる読み取りでは、一覧の長さが推定行数に達すると
        // インデックス全体を走査し、すべてのギャップをロックするためである。
        List<Object> locks = new ArrayList<>();
        for (String[] alias : known) {
            locks.add(alias[0]);
            locks.add(alias[1]);
        }
        jdbc.queryForList("SELECT tenant_id, storage_id, physical_id FROM ma_storage /*! FORCE INDEX (uk_ma_storage_business_key) */"
                + " WHERE (tenant_id, storage_id) IN (" + String.join(", ", Collections.nCopies(known.size(), "(?, ?)"))
                + ") ORDER BY tenant_id, storage_id FOR UPDATE", locks.toArray());
        // Through the physical index: a table scan, which the optimizer picks
        // when one storage holds most rows, would lock other storages' primary
        // records in id order and cross another recovery's alias locks.
        // 物理ストレージ用のインデックスを使う。行の大部分が一つのストレージに属するとオプティマイザーは
        // テーブル走査を選ぶが、それでは他のストレージの主キー側レコードも ID 順にロックし、別の復旧処理
        // が取ったエイリアスロックと競合する。
        var aliases = jdbc.query("SELECT tenant_id, storage_id, storage_kind FROM ma_storage"
                + " /*! FORCE INDEX (idx_ma_storage_physical) */ WHERE physical_id = ? ORDER BY tenant_id, storage_id LIMIT 129 FOR UPDATE",
                (row, index) -> new String[] {row.getString("tenant_id"), row.getString("storage_id"), row.getString("storage_kind")}, physical);
        if (aliases.size() > 128 || aliases.stream().noneMatch(candidate ->
                sourceAlias[0].equals(candidate[0]) && sourceAlias[1].equals(candidate[1]))) {
            throw new RuntimeBrokerException(409, "storage_alias_inventory_limit",
                    "Physical recovery alias inventory is incomplete or exceeds 128 aliases.", false);
        }
        for (var candidate : aliases) {
            if (!"LOCAL".equals(candidate[2])) {
                throw WorkspaceExecutionStore.unavailable();
            }
        }
        if (!physical.equals(key(jdbc, tenant, storage))) {
            throw WorkspaceExecutionStore.unavailable();
        }
        // The caller may already hold a RR snapshot. Admissions wait on the locked aliases;
        // a committed, nonlocking read (committedRead) sees authorities without reversing binding locks.
        // 呼び出し元がすでに REPEATABLE READ のスナップショットを保持している場合がある。
        // 受け入れ処理はロックされたエイリアスを待つ。committedRead でコミット済みの権限情報をロックせず
        // に読み、バインディングのロック順を逆転させない。
        committedRead(jdbc, current -> {
            for (var candidate : aliases) {
                if (sourceAlias[0].equals(candidate[0]) && sourceAlias[1].equals(candidate[1])) {
                    continue;
                }
                if (exists(current, SESSION_AUTHORITY_SQL, candidate[0], candidate[1])
                        || exists(current, RUNTIME_AUTHORITY_SQL, candidate[0], candidate[1])
                        || exists(current, OPERATION_AUTHORITY_SQL, candidate[0], candidate[1])) {
                    throw uncovered();
                }
                if (exists(current, HEAD_AUTHORITY_SQL, candidate[0], candidate[0], candidate[1])) {
                    throw uncovered();
                }
            }
            return null;
        }, "Physical recovery inventory is unavailable");
        return physical;
    }

    /**
     * Runs a nonlocking read on a connection of its own, so it sees what is committed rather than
     * the caller's REPEATABLE READ snapshot. The offline recovery entry (WorkspaceRecoveryMain)
     * runs on one SingleConnectionDataSource, whose every connection is the transaction's own:
     * setting it to autocommit would commit the caller's work, and the read-only flag would then
     * refuse the locking reads that follow. There the read runs on the caller's connection and
     * sees the transaction's first consistent snapshot instead. With the server stopped, only
     * another maintenance entry on a sibling alias can commit beside it, and the later
     * transactions of the recovery recheck its boundary on fresh snapshots.
     *
     * 独立した接続でロックなしの読み取りを実行するため、呼び出し元の REPEATABLE READ
     * スナップショットに限らず、コミット済みの状態を確認できる。オフライン復旧の入口
     * WorkspaceRecoveryMain は単一の SingleConnectionDataSource で動作し、そこで取得できる接続は
     * すべてそのトランザクション自身の接続である。自動コミットを有効にすると呼び出し元の作業まで
     * コミットされ、読み取り専用フラグを設定すると後続のロック読み取りが拒否される。
     * この場合は呼び出し元の接続を使い、トランザクションの最初の一貫したスナップショットを読む。
     * サーバー停止中に並行してコミットできるのは、同じストレージの別エイリアスに対する保守処理だけで
     * ある。後続の復旧トランザクションが、新しいスナップショットで復旧境界を確認し直す。
     */
    // 【補足】<T> はジェネリックメソッドの型引数（Java と同じ）。read に渡した処理の戻り値型がそのまま返る。
    // 通常は DataSource から別接続を借り、autocommit + 読み取り専用にして read を実行し、終わったら閉じる。
    private static <T> T committedRead(JdbcTemplate jdbc, Function<JdbcTemplate, T> read, String failure) {
        var source = Objects.requireNonNull(jdbc.getDataSource());
        if (source instanceof SingleConnectionDataSource) {
            return read.apply(jdbc);
        }
        try (var connection = source.getConnection()) {
            connection.setAutoCommit(true);
            connection.setReadOnly(true);
            return read.apply(new ManagedSchemaJdbcTemplate(new SingleConnectionDataSource(connection, true)));
        } catch (SQLException error) {
            throw new IllegalStateException(failure, error);
        }
    }

    private static boolean exists(JdbcTemplate jdbc, String sql, Object... arguments) {
        return !jdbc.queryForList(sql, Integer.class, arguments).isEmpty();
    }

    // 【補足】復旧元以外のエイリアスがまだ使用中で、復旧の範囲（source cut）に収まらないことを示す 409。
    private static RuntimeBrokerException uncovered() {
        return new RuntimeBrokerException(409, "storage_alias_authority_uncovered",
                "Another storage alias retains authority outside this recovery source cut.", false);
    }
}
