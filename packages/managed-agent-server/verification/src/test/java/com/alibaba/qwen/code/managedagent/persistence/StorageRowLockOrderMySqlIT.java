package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;
import org.springframework.transaction.support.TransactionTemplate;

// 【補足】このファイルの役割: ma_storage 行のロック順序に起因するデッドロック（#16320）の回帰テスト（実 MySQL 専用）。
// 各テストは PausingJdbc で「一方のトランザクションが特定の SQL を実行した直後」に止め、その間にもう一方を開始して
// ロック待ちに入ったことを performance_schema で確認し、待ちが「別名インデックス（uk_ma_storage_business_key）」で
// 起きている（= 同じ順序で並んでいるのでデッドロックではなく行列になる）ことを検証する。
// また EXPLAIN で、物理復旧のロック付き走査がテーブル全走査にならず適切なインデックスの範囲読み取りになることも確認する
// （全走査だと無関係な行やギャップまでロックしてしまうため）。
import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

/**
 * A storage row has a primary record and an alias record, and a locking read
 * through the alias record locks both, alias first. A transaction that locked
 * the primary record first, through another index, and then asked for the
 * alias record closed a cycle with any transaction that already held the
 * alias record and waited for the primary one: Runtime binding creation,
 * execution membership and journal commits on one side, storage admission and
 * physical recovery on the other (#16320). Physical recovery locks every alias
 * of its storage, so two recoveries also have to take them in one order.
 *
 * 日本語
 * ストレージ行（ma_storage）には主キーのレコードと別名（alias = (tenant_id, storage_id) の一意キー
 * uk_ma_storage_business_key）のレコードがあり、別名経由のロック付き読み取りは「別名 → 主キー」の順に両方をロックする。
 * 別のインデックス経由で先に主キーのレコードをロックし、その後で別名レコードを要求するトランザクションは、
 * 別名レコードを持ったまま主キーを待っているトランザクションとの間でロックの循環（デッドロック）を作っていた。
 * 一方がランタイムバインディング作成・実行メンバーシップ・ジャーナルコミット、もう一方がストレージ受付と
 * 物理復旧である（#16320）。物理復旧はそのストレージのすべての別名をロックするので、2 つの復旧同士も同じ順序で取る必要がある。
 */
@Timeout(60)
class StorageRowLockOrderMySqlIT {
    private static final String TENANT = "lock-order-tenant";
    private static final String STORAGE = "lock-order-storage";
    private static final String PHYSICAL = "p".repeat(64);

    private IsolatedManagedSchemaMySqlTestDatabase database;
    private ManagedSchemaJdbcTemplate jdbc;
    private TransactionTemplate transactions;
    private String schema;
    private ExecutorService threads;

    // 【補足】専用 DB を作り、スキーマ初期化。2 本のスレッドプール（並行トランザクション用）と、検証対象のストレージ行 1 件を用意する。
    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
        jdbc = new ManagedSchemaJdbcTemplate(database.source());
        transactions = new TransactionTemplate(new DataSourceTransactionManager(database.source()));
        schema = jdbc.queryForObject("SELECT DATABASE()", String.class);
        threads = Executors.newFixedThreadPool(2);
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id)"
                + " VALUES (?, ?)", TENANT, STORAGE);
    }

    @AfterEach
    void close() throws InterruptedException {
        if (threads != null) {
            threads.shutdownNow();
            // A transaction still open would hold the schema's metadata lock.
            // 開いたままのトランザクションがあれば、スキーマのメタデータロックを保持したままになる。
            threads.awaitTermination(30, TimeUnit.SECONDS);
        }
        if (database != null) {
            database.close();
        }
    }

    // 【補足】ストレージ受付（shared=true は共有受付 requireOpenForAdmission、false は通常 requireOpen）と、
    // 別名経由でロックする処理（physicalKey）が衝突しても、後者が別名レコードで待つだけでデッドロックしないことを確認する。
    @ParameterizedTest(name = "shared admission = {0}")
    @ValueSource(booleans = {false, true})
    void storageAdmissionAndAnAliasLockerQueueInsteadOfDeadlocking(boolean shared) throws Exception {
        // The alias locker starts once admission has read the row for its
        // fence, and admission goes on only after the locker is waiting.
        // 受付がフェンス確認のためにストレージ行を読んだ時点で、別名経由でロックする側を開始する。
        // 受付は、そのロック取得側が待機状態に入ってから処理を続ける。
        var admissionJdbc = new PausingJdbc(database.source(), " FROM ma_storage ",
                () -> transactions.executeWithoutResult(status -> JdbcSshWorkspaceStore.physicalKey(jdbc, TENANT, STORAGE)));
        Future<?> admission = threads.submit(() -> transactions.executeWithoutResult(status -> admit(admissionJdbc, shared)));

        admission.get(30, TimeUnit.SECONDS);
        assertThat(admissionJdbc.paused).as("admission read the storage row").isNotNull();
        admissionJdbc.paused.get(30, TimeUnit.SECONDS);
        // Admission held the alias record first, so the locker queued on it.
        // 受付が先に別名レコードを保持したため、ロック取得側はそのレコードで待機した。
        assertThat(admissionJdbc.queuedOn).containsExactly("uk_ma_storage_business_key");
    }

    // 【補足】物理復旧（LocalStorageOwners.lockCovered）と受付が衝突した場合も、受付が別名レコードで待つことを確認する。
    // "LIMIT 129 FOR UPDATE" は復旧が物理ストレージを走査するロック付き SQL の目印。
    @ParameterizedTest(name = "shared admission = {0}")
    @ValueSource(booleans = {false, true})
    void physicalRecoveryAndStorageAdmissionQueueInsteadOfDeadlocking(boolean shared) throws Exception {
        registerLocal();
        // Admission starts once recovery has locked the aliases of the
        // physical storage and scanned it, and recovery goes on only after
        // admission waits.
        // 復旧が物理ストレージの別名をロックして走査し終えた時点で受付を開始する。
        // 復旧は、受付が待機に入ってから処理を続ける。
        var recoveryJdbc = new PausingJdbc(database.source(), "LIMIT 129 FOR UPDATE",
                () -> transactions.executeWithoutResult(status -> admit(jdbc, shared)));
        Future<?> recovery = threads.submit(() -> transactions.executeWithoutResult(status ->
                assertThat(LocalStorageOwners.lockCovered(recoveryJdbc, TENANT, STORAGE)).isEqualTo(PHYSICAL)));

        recovery.get(30, TimeUnit.SECONDS);
        assertThat(recoveryJdbc.paused).as("recovery scanned the physical storage").isNotNull();
        recoveryJdbc.paused.get(30, TimeUnit.SECONDS);
        // Admission asks for the alias record first, which recovery holds.
        // 受付は復旧側が保持する別名レコードを最初に要求する。
        assertThat(recoveryJdbc.queuedOn).containsExactly("uk_ma_storage_business_key");
    }

    // 【補足】同じ物理ストレージを共有する 2 テナントの復旧同士が、別名レコードで行列になることを確認する。
    @Test
    void recoveriesOfTwoAliasesOfOneStorageQueueInsteadOfDeadlocking() throws Exception {
        String other = "lock-order-other-tenant";
        registerLocal();
        insertLocal(other, PHYSICAL);
        // Two tenants recover their own alias of one shared storage; neither
        // tenant's guard orders them. The second starts once the first holds
        // the aliases it locks before its scan. Recoveries that locked only
        // their own alias would close a cycle: their scans cross, one holding
        // a physical_id record the other needs while it waits for a primary
        // record the other holds.
        // 2 つのテナントが、共有された 1 つのストレージに対する自分の別名をそれぞれ復旧する。どちらのテナントガードも
        // 両者の順序を決めない。2 つ目は、1 つ目が走査前にロックする別名群を保持した時点で開始する。
        // もし各復旧が自分の別名だけをロックしていたら、走査が交差して循環ができる: 一方は相手が必要とする
        // physical_id のレコードを持ったまま、相手が持つ主キーのレコードを待つことになる。
        String first = other;
        String second = TENANT;
        var recoveryJdbc = new PausingJdbc(database.source(), "(tenant_id, storage_id) IN (",
                () -> transactions.executeWithoutResult(status ->
                        assertThat(LocalStorageOwners.lockCovered(jdbc, second, STORAGE)).isEqualTo(PHYSICAL)));
        Future<?> recovery = threads.submit(() -> transactions.executeWithoutResult(status ->
                assertThat(LocalStorageOwners.lockCovered(recoveryJdbc, first, STORAGE)).isEqualTo(PHYSICAL)));

        recovery.get(30, TimeUnit.SECONDS);
        assertThat(recoveryJdbc.paused).as("recovery locked the storage").isNotNull();
        recoveryJdbc.paused.get(30, TimeUnit.SECONDS);
        assertThat(recoveryJdbc.queuedOn).containsExactly("uk_ma_storage_business_key");
    }

    // 【補足】同じ物理ストレージの別名が表の大半（20 件中 20 件 + 他 2 件）を占めていても、ANALYZE TABLE で統計を更新した上で
    // 走査 SQL がテーブル全走査にならず idx_ma_storage_physical を使い、別名ロック SQL が uk_ma_storage_business_key の範囲読み取りに
    // なることを ExecutedQueryPlan（EXPLAIN の結果解析ヘルパー）で確認する。オプティマイザが全走査を選ぶと他ストレージの行までロックしてしまう。
    @Test
    void physicalRecoveryScansOnlyItsOwnStorageWhenItHoldsMostRows() {
        registerLocal();
        for (int index = 1; index < 20; index++) {
            insertLocal("lock-order-tenant-" + index, PHYSICAL);
        }
        insertLocal("lock-order-elsewhere-1", "q".repeat(64));
        insertLocal("lock-order-elsewhere-2", "r".repeat(64));
        jdbc.execute("ANALYZE TABLE ma_storage");
        var scan = new CapturingJdbc(database.source(), "LIMIT 129 FOR UPDATE");
        transactions.executeWithoutResult(status ->
                assertThat(LocalStorageOwners.lockCovered(scan, TENANT, STORAGE)).isEqualTo(PHYSICAL));
        var aliases = new CapturingJdbc(database.source(), "(tenant_id, storage_id) IN (");
        transactions.executeWithoutResult(status ->
                assertThat(LocalStorageOwners.lockCovered(aliases, TENANT, STORAGE)).isEqualTo(PHYSICAL));

        // A table scan would lock the other storages' rows, in id order; the
        // alias locks must come from the alias index, in (tenant_id, storage_id) order.
        // テーブル走査ではほかのストレージ行まで ID 順にロックしてしまう。別名のロックは別名索引から
        // (tenant_id, storage_id) 順で取得する必要がある。
        assertThat(scan.sql).as("recovery scanned the physical storage").isNotNull();
        var plan = ExecutedQueryPlan.explain(jdbc, scan.sql, scan.arguments);
        assertThat(plan.tableScan()).as(plan.text()).isFalse();
        assertThat(plan.usesIndex("idx_ma_storage_physical")).as(plan.text()).isTrue();
        assertThat(aliases.sql).as("recovery locked the aliases").isNotNull();
        var aliasPlan = ExecutedQueryPlan.explain(jdbc, aliases.sql, aliases.arguments);
        assertThat(aliasPlan.tableScan()).as(aliasPlan.text()).isFalse();
        assertThat(aliasPlan.usesIndex("uk_ma_storage_business_key")).as(aliasPlan.text()).isTrue();
        // A range read, not a scan of the whole alias index.
        // 別名索引全体の走査ではなく範囲読み取りを行う。
        assertThat(aliasPlan.text()).containsAnyOf("range scan", "\"range\"");
    }

    // 【補足】別名が表の全行という極端なケースでも、別名ロックがインデックス全体の走査ではなく範囲読み取りになることを確認する。
    @Test
    void physicalRecoveryLocksItsAliasesByRangeWhenTheyAreTheWholeTable() {
        registerLocal();
        for (int index = 1; index < 4; index++) {
            insertLocal("lock-order-tenant-" + index, PHYSICAL);
        }
        jdbc.execute("ANALYZE TABLE ma_storage");
        var aliases = new CapturingJdbc(database.source(), "(tenant_id, storage_id) IN (");
        transactions.executeWithoutResult(status ->
                assertThat(LocalStorageOwners.lockCovered(aliases, TENANT, STORAGE)).isEqualTo(PHYSICAL));

        // A covering read of a list as long as the table scans the whole alias
        // index instead, locking every gap of it.
        // テーブルと同じ件数のリストをカバリング索引で読むと、別名索引全体が走査対象となり、
        // すべてのギャップがロックされる。
        assertThat(aliases.sql).as("recovery locked the aliases").isNotNull();
        var plan = ExecutedQueryPlan.explain(jdbc, aliases.sql, aliases.arguments);
        assertThat(plan.usesIndex("uk_ma_storage_business_key")).as(plan.text()).isTrue();
        assertThat(plan.text()).containsAnyOf("range scan", "\"range\"");
    }

    // 【補足】復旧トランザクションのスナップショット取得後に別接続でコミットされた新しい別名も、復旧がロックできていること
    // （performance_schema.data_locks に GRANTED のロックがある）を確認する。ロック付き読み取りはスナップショットではなく最新行を読むため。
    @Test
    void physicalRecoveryLocksAnAliasRegisteredAfterItsSnapshot() {
        registerLocal();
        String later = "lock-order-later-tenant";
        var committed = new ManagedSchemaJdbcTemplate(new DriverManagerDataSource(database.url(),
                System.getProperty("mysql.user"), System.getProperty("mysql.password", "")));
        transactions.executeWithoutResult(status -> {
            // The recovery's REPEATABLE READ snapshot starts here; the alias
            // is committed after it, from another connection.
            // 復旧の REPEATABLE READ スナップショットをここで開始する。別名はその後、別の接続からコミット
            // される。
            jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Integer.class);
            insertLocal(committed, later, PHYSICAL);
            assertThat(LocalStorageOwners.lockCovered(jdbc, TENANT, STORAGE)).isEqualTo(PHYSICAL);
            assertThat(committed.queryForObject("SELECT COUNT(*) FROM performance_schema.data_locks"
                    + " WHERE OBJECT_SCHEMA = ? AND INDEX_NAME = 'uk_ma_storage_business_key' AND LOCK_STATUS = 'GRANTED'"
                    + " AND LOCK_DATA LIKE ?", Integer.class, schema,
                    "%" + later + "%"))
                    .as("recovery holds the later alias's record").isPositive();
        });
    }

    // 【補足】1 本の接続しかない環境（SingleConnectionDataSource、オフライン復旧の入口と同じ）で復旧を呼んでも、
    // 呼び出し元のトランザクションを勝手にコミットしたり別トランザクションに分けたりしないこと。最後にロールバックすると
    // 呼び出し元の書き込み（gmt_modified = 42）も消えていることで確認する。
    @Test
    void physicalRecoveryOnASingleConnectionKeepsItsCallersTransaction() {
        registerLocal();
        // The offline recovery entry runs on one connection, as here.
        // オフライン復旧の入口は、ここと同じように1本の接続で動く。
        var single = new SingleConnectionDataSource(database.url(), System.getProperty("mysql.user"),
                System.getProperty("mysql.password", ""), true);
        try {
            var singleJdbc = new ManagedSchemaJdbcTemplate(single);
            new TransactionTemplate(new DataSourceTransactionManager(single)).executeWithoutResult(status -> {
                assertThat(singleJdbc.update("UPDATE ma_storage SET gmt_modified = 42 WHERE tenant_id = ? AND storage_id = ?", TENANT, STORAGE))
                        .as("the caller's write").isEqualTo(1);
                assertThat(LocalStorageOwners.lockCovered(singleJdbc, TENANT, STORAGE)).isEqualTo(PHYSICAL);
                status.setRollbackOnly();
            });
        } finally {
            single.destroy();
        }
        assertThat(jdbc.queryForObject("SELECT gmt_modified FROM ma_storage WHERE tenant_id = ? AND storage_id = ?", Long.class, TENANT, STORAGE))
                .as("the rollback discarded the caller's write").isNotEqualTo(42L);
    }

    // 【補足】ワークスペース移行（WorkspaceMigrationStore）を中止（abort）したとき、フェンスを外す UPDATE が別名インデックス
    // uk_ma_storage_business_key 経由で実行されることを EXPLAIN FORMAT=JSON で確認する。準備として一時ディレクトリに移行元・履歴・
    // 状態ディレクトリ（rwx------）を作り、移行要求 JSON を組み立てて retire → fence → abort の順に実行する。
    @Test
    void migrationAbortClearsTheFenceThroughTheAliasIndex(@TempDir Path temp) throws Exception {
        // owner() locked the row through uk_ma_storage_business_key; clearing
        // the fence through any other index would lock the row through a
        // second index inside the same transaction.
        // owner() は uk_ma_storage_business_key 経由で行をロック済みである。別の索引を通してフェンスを
        // 消すと、同一トランザクション内で2つ目の索引経由でも同じ行をロックすることになる。
        String tenant = "lock-order-migration-tenant";
        String storage = "lock-order-migration-storage";
        temp = temp.toRealPath();
        Path source = Files.createDirectory(temp.resolve("source")).toRealPath();
        Files.createDirectory(temp.resolve("history"));
        Files.createDirectory(temp.resolve("runtime"), PosixFilePermissions.asFileAttribute(
                PosixFilePermissions.fromString("rwx------")));
        var properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(new WorkspaceMount(tenant, storage, source.toString())));
        var manager = new DataSourceTransactionManager(database.source());
        var guard = new WorkspaceStorageGuard(jdbc, manager, properties, path -> new StorageIdentityReader.Identity(
                path.toRealPath().toString(), "test-host", "device", path.getFileName().toString(), "2026-10-02T00:00:00Z"));
        guard.register(tenant, storage, UUID.randomUUID().toString());
        String fence = UUID.randomUUID().toString();
        var request = new ObjectMapper().createObjectNode().put("version", 1)
                .put("migrationOperationId", UUID.randomUUID().toString()).put("tenantId", tenant).put("storageId", storage)
                .put("fenceOperationId", fence).put("captureOperationId", UUID.randomUUID().toString())
                .put("mountRevision", 1).put("sourceRoot", source.toString())
                .put("targetRoot", temp.resolve("target").toString()).put("bundleRoot", temp.resolve("bundle").toString())
                .put("fileHistoryRoot", temp.resolve("history").toString())
                .put("stateDirectory", temp.resolve("runtime").toString()).put("nodeExecutable", "/test/node")
                .put("cliEntry", "/test/cli.js");
        var cleared = new CapturingJdbc(database.source(), "fence_operation_id = NULL WHERE");
        var operation = new WorkspaceMigrationStore(cleared, manager, guard, new JdbcRuntimeBindingRepository(database.source(),
                new AesGcmSecretProtector("test", new byte[32])),
                request.toString().getBytes(StandardCharsets.UTF_8), true,
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalRecoveryWorker());
        operation.retire(mock(RuntimeBrokerService.class));
        guard.fence(tenant, storage, 1, fence);
        operation.abort();

        assertThat(operation.inspect().path("state").asText()).isEqualTo("ABORTED");
        assertThat(cleared.sql).as("abort cleared the fence").isNotNull();
        String plan = jdbc.queryForObject("EXPLAIN FORMAT=JSON " + cleared.sql, String.class, cleared.arguments);
        assertThat(plan).as(plan).containsPattern("\"key\":\\s*\"uk_ma_storage_business_key\"");
    }

    // 【補足】指定テナントに、同じ STORAGE 名・指定 physical_id の登録済み LOCAL ストレージ（別名）を追加する。
    private void insertLocal(String tenant, String physical) {
        insertLocal(jdbc, tenant, physical);
    }

    private static void insertLocal(ManagedSchemaJdbcTemplate jdbc, String tenant, String physical) {
        jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                + " registration_state, storage_kind, registration_revision, registration_json)"
                + " VALUES (?, ?, ?, 'REGISTERED', 'LOCAL', 1, '{}')",
                tenant, STORAGE, physical);
    }

    // 【補足】既定のストレージ行を PHYSICAL に紐付けて登録済みにし、その物理ストレージの所有者行（READY）を作る。
    private void registerLocal() {
        jdbc.update("UPDATE ma_storage SET physical_id = ?, registration_state = 'REGISTERED', storage_kind = 'LOCAL',"
                + " registration_revision = 1, registration_json = '{}' WHERE tenant_id = ? AND storage_id = ?", PHYSICAL,
                TENANT, STORAGE);
        jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, mount_state)"
                + " VALUES (?, 'LOCAL', 'READY')", PHYSICAL);
    }

    // 【補足】ストレージ受付の 2 経路（共有受付 / 通常受付）を切り替えて呼ぶ。
    private static void admit(ManagedSchemaJdbcTemplate jdbc, boolean shared) {
        if (shared) {
            WorkspaceMigrationAdmission.requireOpenForAdmission(jdbc, TENANT, STORAGE);
        } else {
            WorkspaceMigrationAdmission.requireOpen(jdbc, TENANT, STORAGE);
        }
    }

    /** Records the first query or update containing {@code marker}. （marker を含む最初のクエリまたは更新を記録する。） */
    private static final class CapturingJdbc extends ManagedSchemaJdbcTemplate {
        private final String marker;
        private volatile String sql;
        private volatile Object[] arguments;

        private CapturingJdbc(DataSource source, String marker) {
            super(source);
            this.marker = marker;
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
            capture(sql, args);
            return super.query(sql, mapper, args);
        }

        @Override
        public <T> List<T> queryForList(String sql, Class<T> type, Object... args) {
            capture(sql, args);
            return super.queryForList(sql, type, args);
        }

        @Override
        public List<java.util.Map<String, Object>> queryForList(String sql, Object... args) {
            capture(sql, args);
            return super.queryForList(sql, args);
        }

        @Override
        public int update(String sql, Object... args) {
            capture(sql, args);
            return super.update(sql, args);
        }

        private void capture(String sql, Object[] args) {
            if (this.sql == null && sql.contains(marker)) {
                this.sql = sql;
                this.arguments = args.clone();
            }
        }
    }

    /**
     * Right after the first query containing {@code marker}, through any of
     * the overridden entry points, starts {@code other} on another thread and
     * waits until it queues on a lock.
     *
     * オーバーライドしたどの入口でも、marker を含む初回のクエリ直後に別スレッドで other を起動し、
     * ロック待ちに入るまで待つ。
     */
    // 【補足】内部クラス（static なし）なので外側の threads / jdbc / schema を参照できる。paused は相手側処理の Future、
    // queuedOn は相手が待っているインデックス名の一覧（performance_schema.data_lock_waits と data_locks を結合して取得）。
    private final class PausingJdbc extends ManagedSchemaJdbcTemplate {
        private final String marker;
        private final Runnable other;
        private volatile Future<?> paused;
        private volatile List<String> queuedOn;

        private PausingJdbc(DataSource source, String marker, Runnable other) {
            super(source);
            this.marker = marker;
            this.other = other;
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
            return after(sql, super.query(sql, mapper, args));
        }

        @Override
        public <T> List<T> queryForList(String sql, Class<T> type, Object... args) {
            return after(sql, super.queryForList(sql, type, args));
        }

        @Override
        public List<java.util.Map<String, Object>> queryForList(String sql, Object... args) {
            return after(sql, super.queryForList(sql, args));
        }

        private <T> List<T> after(String sql, List<T> rows) {
            if (paused == null && sql.contains(marker)) {
                paused = threads.submit(other);
                awaitQueued(paused::isDone);
            }
            return rows;
        }

        private void awaitQueued(BooleanSupplier finished) {
            try {
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, "the second transaction");
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(error);
            }
            queuedOn = jdbc.queryForList("SELECT requested.INDEX_NAME FROM performance_schema.data_lock_waits waits"
                    + " JOIN performance_schema.data_locks requested ON requested.ENGINE = waits.ENGINE"
                    + " AND requested.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID"
                    + " WHERE requested.OBJECT_SCHEMA = ?", String.class, schema);
            assertThat(finished.getAsBoolean()).as("the second transaction waits").isFalse();
        }
    }
}
