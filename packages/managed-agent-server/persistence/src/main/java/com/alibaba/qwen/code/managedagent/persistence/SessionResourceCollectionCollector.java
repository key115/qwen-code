package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.OperationKind;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Map;
import java.util.UUID;
import java.util.function.LongSupplier;

// 【補足】このファイルの役割: 廃止（retired）された Session の MySQL 内リソース（ma_resource の inline_bytes）を
// ガベージコレクション（GC）する回収ワーカー。台帳として ma_operation に SESSION_RESOURCE_GC 行を 1 Session 1 行で持つ。
// 処理の流れ:
// 1) ensureLedgers(): ma_session を少しずつ走査し、猶予期間（deletion grace）を過ぎた廃止済み Session に台帳行を作る。
// 2) claim(): 実行可能な台帳行を 1 件リース（LEASED）する。blocker() が回収してはいけない理由を返したら保留する。
// 3) page(): 1 トランザクションで最大 100 行・32MB 分のリソース本体を COLLECTED にして削除し、カーソルを進める。
// 4) 全ページ終わったら SUCCEEDED にし、ManagedSessionRetirementStore に回収完了を記録する。
// 生成箇所: server の ToolPublicationConfiguration（通常版）と SessionResourceGcConfiguration（mysqlOnly 版）。
// 台帳追加: ToolPublicationRetentionStore から enqueueCollections() が呼ばれる。

/**
 * Collects unreferenced immutable SQL resources of permanently retired Sessions; every page commits
 * atomically because no object store is involved.
 *
 * 恒久的に廃止された Session の、参照されなくなった不変の SQL リソースを回収する。
 * オブジェクトストアを使わないため、各ページをアトミックにコミットできる。
 */
public final class SessionResourceCollectionCollector {
    private static final Logger LOG = LoggerFactory.getLogger(SessionResourceCollectionCollector.class);
    // 【補足】定数の意味:
    // - CLAIM_MILLIS: リースの有効期間（60 秒）。この間に処理しないと他のワーカーが奪える。
    // - LEDGER_SCAN_NANOS: 台帳作成のための ma_session 走査の間隔（1 分）。
    // - SCAN_ROWS: 1 回の走査で見る ma_session の行数。
    // - PROTECTED_RECHECK_MILLIS: 復旧保護中など長期的な理由で保留したときの再確認間隔（24 時間）。
    // - PAGE_ROWS / PAGE_BYTES: 1 トランザクションで回収する最大行数・最大バイト数。
    // - RESOURCE_PAGE: 回収候補をカーソル（resource_id）順に 1 ページ分取る SQL。collectible 列は
    //   「MySQL インライン保存で、外部ストレージ参照も削除操作も無く、どこからも参照（ma_resource_ref）されていない」なら 1。
    //   `/*! FORCE INDEX ... */` は MySQL だけが解釈する実行可能コメントで、他の DB（テスト用 H2 等）では無視される。
    //   LIMIT を PAGE_ROWS + 1 にしているのは、「次のページがあるか」を 1 行多く取って判定するため。
    private static final long CLAIM_MILLIS = 60_000;
    private static final long LEDGER_SCAN_NANOS = Duration.ofMinutes(1).toNanos();
    private static final int SCAN_ROWS = 32;
    private static final long PROTECTED_RECHECK_MILLIS = Duration.ofHours(24).toMillis();
    private static final int PAGE_ROWS = 100;
    private static final long PAGE_BYTES = 32L * 1024 * 1024;
    private static final String RESOURCE_PAGE =
            "SELECT resource_id, byte_length, CASE WHEN state IN ('PUBLISHED', 'REFERENCED') AND"
                + " storage_kind = 'MYSQL_INLINE' AND publication_id IS NULL AND object_key IS NULL"
                + " AND object_version_id IS NULL AND encryption_key_id IS NULL AND"
                + " deletion_operation_ref IS NULL AND NOT EXISTS (SELECT 1 FROM ma_resource_ref f"
                + " WHERE f.resource_id = ma_resource.resource_id AND f.tenant_id = ma_resource.tenant_id"
                + " AND f.session_id = ma_resource.session_id) THEN 1 ELSE 0 END AS"
                + " collectible FROM ma_resource /*! FORCE INDEX (uk_ma_resource_id) */ WHERE"
                + " tenant_id = ? AND session_id = ? AND resource_id > ? ORDER BY resource_id LIMIT "
                    + (PAGE_ROWS + 1);
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final ManagedProjectionResourceCollector projections;
    private final ManagedAgentSettings properties;
    private final LongSupplier clock;
    private final boolean mysqlOnly;
    // 【補足】owner はこのプロセス（インスタンス）固有の ID。リースの所有者として ma_operation.claim_owner に書く。
    // ledgerScanId / ledgerScanRoundEnd は ensureLedgers() の走査位置（id のカーソル）と 1 巡の終端。
    private final String owner = UUID.randomUUID().toString();
    private long lastLedgerScanNanos;
    private long ledgerScanId;
    private long ledgerScanRoundEnd;

    public SessionResourceCollectionCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ManagedAgentSettings properties) {
        this(jdbc, manager, properties, System::nanoTime);
    }

    SessionResourceCollectionCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ManagedAgentSettings properties, LongSupplier clock) {
        this(jdbc, manager, properties, clock, false);
    }

    // 【補足】オブジェクトストアを使わない構成向けのファクトリ。mysqlOnly=true だと gc 有効設定や投影リソース回収を見ず、
    // 外部ストレージにデータがある Session は回収対象から外す（blocker の external_storage_present）。
    public static SessionResourceCollectionCollector mysqlOnly(JdbcTemplate jdbc,
            PlatformTransactionManager manager, ManagedAgentSettings properties) {
        return new SessionResourceCollectionCollector(jdbc, manager, properties, System::nanoTime, true);
    }

    private SessionResourceCollectionCollector(JdbcTemplate jdbc, PlatformTransactionManager manager,
            ManagedAgentSettings properties, LongSupplier clock, boolean mysqlOnly) {
        Duration grace = properties.getToolPublication().getDeletionGrace();
        if (grace == null || grace.isNegative()) {
            throw new IllegalStateException("Tool output deletion grace must be nonnegative");
        }
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
        this.projections = new ManagedProjectionResourceCollector(jdbc, manager);
        // The page-time recovery re-check fences a registration through InnoDB gap locks, which
        // exist
        // only under REPEATABLE READ; pin it rather than inherit the server default.
        // ページ処理時の復旧の再確認は、InnoDB のギャップロックで登録と直列化する。このロックが存在する
        // のは REPEATABLE READ のときだけなので、サーバー既定値を継承せず分離レベルを明示する。
        this.transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        this.properties = properties;
        this.clock = clock;
        this.mysqlOnly = mysqlOnly;
    }

    // 【補足】1 秒間隔で runOnce() を呼ぶ定期処理。例外はログに出して次回に再試行する。
    @Scheduled(fixedDelay = 1000, scheduler = "managedToolOutputScheduler")
    public void tick() {
        try {
            runOnce();
        } catch (RuntimeException error) {
            LOG.warn("Stream capture collection will retry owner={}", owner, error);
        }
    }

    // 【補足】1 回分の回収処理。戻り値は「何か変化があったか」（テストや呼び出し側の繰り返し判定に使う）。
    // synchronized で、同一インスタンス内の tick() と wake() が同時に走らないようにしている。
    public synchronized boolean runOnce() {
        if (!mysqlOnly && !properties.getToolPublication().isGcEnabled()) {
            return false;
        }
        boolean projectionChanged = !mysqlOnly && projections.runOnce();
        // Bounded reconciliation pages run at a coarse cadence; claim-time re-evaluation is authoritative.
        // The cadence reads a monotonic clock: a wall-clock step back (NTP, VM resume) would
        // otherwise keep the difference negative and silently stall ledger creation for the step.
        // 件数を制限した照合ページを間隔を空けて処理し、最終的な判定は取得時に改めて行う。
        // この間隔は単調時計で計測する。実時間時計が NTP や仮想マシンの再開で巻き戻ると、差が負のままに
        // なり、その間は台帳の作成が気付かないうちに停止するためである。
        long scanNow = clock.getAsLong();
        if (scanNow - lastLedgerScanNanos >= LEDGER_SCAN_NANOS) {
            lastLedgerScanNanos = scanNow;
            ensureLedgers();
        }
        Claim claim = claim();
        if (claim == null) {
            return projectionChanged;
        }
        return collect(claim) || projectionChanged;
    }

    // 【補足】特定の Session について、定期実行を待たずにすぐ回収を試みる（外部からの通知で呼ばれる）。
    // 未完了の台帳行が既にある場合だけ動く。台帳行を新規作成しないのは、不正・古い通知で余計な行を作らないため。
    public synchronized void wake(String tenant, String session) {
        // An unsolicited or stale message must not create a Session or tenant guard during lock acquisition.
        // 要求されていないメッセージや古いメッセージを受けて、ロック取得時に Session やテナントガードを
        // 作成してはいけない。
        String key = operationKey(tenant, session);
        boolean pending = !jdbc.query("SELECT operation_ref FROM ma_operation"
                        + " WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC'"
                        + " AND tenant_id = ? AND session_id = ? AND state <> 'SUCCEEDED'",
                (row, index) -> row.getString(1), key, tenant, session).isEmpty();
        if (pending) {
            Claim claim = claim(tenant, session);
            if (claim != null) {
                collect(claim);
            }
        }
    }

    // Package-private so a test can interleave a recovery registration in the claim→page gap.
    // テストで取得からページ処理までの間に復旧の登録を挟めるよう、パッケージ内から利用できる。
    // 【補足】page() を 1 トランザクションで実行する。page() が false（リースを失った・保留理由が出た）なら
    // defer() で台帳行を PENDING に戻し、後で再試行させる。例外時も defer() してから例外を再送出する
    // （defer 自体の失敗は addSuppressed で元の例外に添付）。
    boolean collect(Claim claim) {
        try {
            boolean confirmed = Boolean.TRUE.equals(transactions.execute(status -> page(claim)));
            if (!confirmed) {
                defer(claim);
            }
            return confirmed;
        } catch (RuntimeException error) {
            try {
                defer(claim);
            } catch (RuntimeException later) {
                error.addSuppressed(later);
            }
            throw error;
        }
    }

    private static final ObjectMapper JSON = new ObjectMapper();

    private static String operationId(String session) {
        return "session-resources-" + session;
    }

    private static String operationKey(String tenant, String session) {
        return ManagedIdentityRefs.operationRef(OperationKind.SESSION_RESOURCE_GC.name(), tenant,
                "SESSION", session, session, operationId(session));
    }

    private static JsonNode progress(Map<String, Object> row) {
        Object value = row.get("result_json");
        return value == null ? JSON.createObjectNode() : JdbcManagedToolResultStore.parse((String) value);
    }

    // 【補足】ma_session を id 順に SCAN_ROWS 件ずつ走査し、廃止から猶予期間を過ぎていて台帳行がまだ無い Session に
    // SESSION_RESOURCE_GC 行を作る。1 巡の終端（開始時点の MAX(id)）に達するか、ページが短ければカーソルを 0 に戻す。
    private void ensureLedgers() {
        if (ledgerScanId == 0) {
            Long roundEnd = jdbc.queryForObject("SELECT MAX(id) FROM ma_session", Long.class);
            ledgerScanRoundEnd = roundEnd == null ? 0 : roundEnd;
        }
        long current = ToolPublicationRetentionStore.now(jdbc);
        long due = current - properties.getToolPublication().getDeletionGrace().toMillis();
        // Keep every source id in the page so existing ledgers and live Sessions also advance it.
        // Pin the source index in MySQL so the limit bounds the scan as well as the result.
        // 既存の台帳や存続中の Session の分でもページが進むよう、元の ID をすべてページに残す。MySQL
        // では元データのインデックスを明示し、件数制限が結果だけでなく走査範囲にも効くようにする。
        var page = jdbc.query(
                "SELECT s.*, CASE WHEN s.retired_at <= ? AND NOT EXISTS"
                    + " (SELECT 1 FROM ma_operation o WHERE o.operation_kind = 'SESSION_RESOURCE_GC'"
                    + " AND o.tenant_id = s.tenant_id AND o.session_id = s.session_id"
                    + " LIMIT 1) THEN 1 ELSE 0 END AS needs_ledger FROM"
                    + " (SELECT id, tenant_id, session_id, retired_at"
                    + " FROM ma_session /*! FORCE INDEX (uk_ma_session_id) */"
                    + " WHERE id > ? AND id <= ? ORDER BY id LIMIT " + SCAN_ROWS + ") s ORDER BY s.id",
                (row, index) -> ManagedSchemaRows.read(row), due, ledgerScanId, ledgerScanRoundEnd);
        for (var row : page) {
            if (!ToolPublicationRetentionStore.flag(row, "needs_ledger")) {
                continue;
            }
            transactions.executeWithoutResult(status -> {
                String tenant = (String) row.get("tenant_id");
                String session = (String) row.get("session_id");
                ToolPublicationRetentionStore.lockGenericSession(jdbc, tenant, session);
                enqueue(jdbc, tenant, session, current);
            });
        }
        long lastId = page.isEmpty() ? 0 : ToolPublicationRetentionStore.number(page.getLast(), "id");
        ledgerScanId = page.size() < SCAN_ROWS || lastId >= ledgerScanRoundEnd ? 0 : lastId;
    }

    // Caller owns the transaction and Session locks, including on retirement replay.
    // 廃止操作の再生時も含め、トランザクションと Session のロックは呼び出し元が所有する。
    // 【補足】INSERT IGNORE なので、既に台帳行があれば何もしない（冪等）。
    static void enqueue(JdbcTemplate jdbc, String tenant, String session, long current) {
        String request = JSON.createObjectNode().put("version", 1).put("sessionId", session).toString();
        jdbc.update(
                "INSERT IGNORE INTO ma_operation (operation_ref, scope_kind, scope_id, operation_id, operation_kind, tenant_id, session_id, target_kind, target_id, request_digest, request_json, phase, state, gmt_create, gmt_modified) VALUES (?, 'SESSION', ?, ?, 'SESSION_RESOURCE_GC', ?, ?, 'SESSION', ?, ?, ?, 'COLLECTING', 'PENDING', ?, ?)",
                operationKey(tenant, session), session, operationId(session), tenant, session, session,
                ManagedSchemaKeys.key(request), request, current, current);
    }

    // 【補足】Session の台帳行に加え、RETIRING 状態の出力キャプチャごとの回収（ToolPublicationCollector）もまとめて登録する。
    // ToolPublicationRetentionStore（Session 廃止時）から呼ばれる。
    static void enqueueCollections(JdbcTemplate jdbc, String tenant, String session, long time) {
        enqueue(jdbc, tenant, session, time);
        var captures = jdbc.query(
                "SELECT scope_ref, publication_id, tenant_id, workspace_id, session_id"
                    + " FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?"
                    + " AND retention_state = 'RETIRING' ORDER BY publication_id",
                (row, index) -> ManagedSchemaRows.read(row), tenant, session);
        ToolPublicationCollector.enqueue(jdbc, captures, time);
    }

    // 【補足】期限が来ていてリースが空いている（または自分のもの）台帳行を最大 32 件候補として取り、
    // 先頭から順に claim(tenant, session) を試して最初に取れたものを返す。
    Claim claim() {
        long time = ToolPublicationRetentionStore.now(jdbc);
        var candidates = jdbc.query(
                "SELECT tenant_id, session_id FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                        + " AND state <> 'SUCCEEDED' AND available_at >= 0 AND available_at <= ?"
                        + " AND (claim_owner = ? OR claim_until IS NULL OR claim_until <= ?)"
                        + " ORDER BY available_at, operation_ref LIMIT 32",
                (row, index) -> ManagedSchemaRows.read(row), time, owner, time);
        for (var candidate : candidates) {
            Claim claim = claim((String) candidate.get("tenant_id"), (String) candidate.get("session_id"));
            if (claim != null) {
                return claim;
            }
        }
        return null;
    }

    // 【補足】1 Session の台帳行をロックしてリースを取る。手順:
    // 1) テナントロック → Session ヘッドロック → 台帳行（FOR UPDATE）の順でロック（デッドロック回避のため順序固定）。
    //    skipContended はロック競合時に待たずに null を返すためのラッパー。
    // 2) 完了済み・期限前・他者のリースが有効、のいずれかなら null。
    // 3) blocker() で保留理由があれば failure_code と次回確認時刻を書いて null（理由が変わったときだけ INFO ログ）。
    // 4) 世代番号（claim_generation）を +1 して LEASED にし、進捗カーソル付きの Claim を返す。
    Claim claim(String tenant, String session) {
        String key = operationKey(tenant, session);
        return JdbcManagedSessionStore.skipContended(transactions, status -> {
            JdbcManagedSessionStore.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(
                    jdbc, tenant, JdbcManagedSessionStore.GUARD_ACQUIRE_TIMEOUT_SECONDS));
            var head = ToolPublicationRetentionStore.lockSessionHead(jdbc, tenant, session);
            var rows = jdbc.query(
                    "SELECT " + ManagedSchemaProjection.OPERATION.columns() + ", claim_until AS claim_until_epoch"
                            + " FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC'"
                            + " AND tenant_id = ? AND session_id = ? FOR UPDATE",
                    (result, index) -> ManagedSchemaRows.read(result), key, tenant, session);
            if (rows.isEmpty()) {
                return null;
            }
            var row = rows.getFirst();
            long now = ToolPublicationRetentionStore.now(jdbc);
            long available = ToolPublicationRetentionStore.number(row, "available_at");
            if ("SUCCEEDED".equals(row.get("state")) || available < 0 || available > now) {
                return null;
            }
            Number until = (Number) row.get("claim_until_epoch");
            if (row.get("claim_owner") != null && !owner.equals(row.get("claim_owner"))
                    && until != null && until.longValue() > now) {
                return null;
            }
            String blocker = blocker(tenant, session, now, head);
            if (blocker != null) {
                long next = nextCheck(tenant, session, now, blocker);
                if (!blocker.equals(row.get("failure_code"))) {
                    LOG.info("Session resource collection held tenant={} session={} blocker={}", tenant, session, blocker);
                }
                jdbc.update("UPDATE ma_operation SET failure_code = ?, available_at = ?, gmt_modified = ? WHERE operation_ref = ?",
                        blocker, next, now, key);
                return null;
            }
            long generation = ToolPublicationRetentionStore.number(row, "claim_generation") + 1;
            jdbc.update("UPDATE ma_operation SET claim_generation = ?, claim_owner = ?, claim_until = ?,"
                            + " failure_code = NULL, state = 'LEASED', gmt_modified = ? WHERE operation_ref = ?",
                    generation, owner, now + CLAIM_MILLIS, now, key);
            return new Claim(session, tenant, session, generation, progress(row).path("cursor").asText(""));
        });
    }

    // 【補足】保留理由ごとの次回確認時刻。猶予期間なら「廃止時刻 + 猶予」、読み取り中なら最短のリース期限、など。
    // switch 式（Java 14+）の `case A, B -> 値` は複数ラベルをまとめて値を返す構文。
    private long nextCheck(String tenant, String session, long now, String blocker) {
        return switch (blocker) {
            case "recovery_protected", "external_storage_present" -> now + PROTECTED_RECHECK_MILLIS;
            case "grace_period" -> Math.addExact(jdbc.queryForObject(
                    "SELECT retired_at FROM ma_session WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session),
                    properties.getToolPublication().getDeletionGrace().toMillis());
            case "reader_active" -> Math.min(now + CLAIM_MILLIS,
                    ToolPublicationRetentionStore.earliestReadLeaseExpiry(jdbc, tenant, session));
            default -> now + CLAIM_MILLIS;
        };
    }

    // 【補足】回収してはいけない理由をコード文字列で返す（null なら回収可能）。上から順に判定する:
    // session_not_retired（未廃止）/ recovery_protected（復旧のため保護）/ grace_period（猶予期間中）/
    // session_head_live（書き込み側がまだ生きている）/ external_storage_present（mysqlOnly で外部ストレージあり）/
    // reader_active（有効な読み取りリースあり）/ put_unresolved（オブジェクト書き込みが未解決）/
    // child_start_unresolved（子セッション起動が未解決）/ recovery_active（ワークスペース復旧が実行中）。
    // 消したバイト列は他にコピーが無く取り返しがつかないため、少しでも読まれる可能性があれば保留する方針。
    private String blocker(String tenant, String session, long now, Map<String, Object> head) {
        var roots =
                jdbc.query(
                        "SELECT retired_at, is_recovery_protected FROM ma_session WHERE tenant_id = ?"
                                + " AND session_id = ? AND retired_at IS NOT NULL",
                        (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                        tenant,
                        session);
        if (roots.isEmpty()) {
            return "session_not_retired";
        }
        if (ToolPublicationRetentionStore.flag(roots.getFirst(), "is_recovery_protected")) {
            return "recovery_protected";
        }
        if (ToolPublicationRetentionStore.number(roots.getFirst(), "retired_at")
                > now - properties.getToolPublication().getDeletionGrace().toMillis()) {
            return "grace_period";
        }
        // A missing head is a closed writer: publishing requires one, and retirement fences
        // creation.
        // ヘッドがなければ書き込み側は閉じている。公開にはヘッドが必要であり、廃止処理が新たな作成を
        // 防ぐ。
        if (head != null && !"DELETED".equals(head.get("state"))) {
            return "session_head_live";
        }
        if (mysqlOnly && hasExternalStorage(tenant, session)) {
            return "external_storage_present";
        }
        long leases =
                jdbc.queryForObject(
                        "SELECT COUNT(*) FROM ma_read_lease"
                                + " WHERE tenant_id = ? AND session_id = ? AND expires_at > ?",
                        Long.class,
                        tenant,
                        session,
                        now);
        if (leases > 0) {
            return "reader_active";
        }
        if (!jdbc.query(
                        "SELECT operation_ref FROM ma_operation WHERE tenant_id = ? AND session_id = ? AND"
                                + " operation_kind = 'OBJECT_PUT' AND state <> 'RETURNED' LIMIT 1",
                (row, index) -> row.getString(1), tenant, session).isEmpty()) {
            return "put_unresolved";
        }
        // The relay's classifications are all terminal (its discovery page and claim exclude
        // them): an `unknown` walk is never rewritten, so holding for it would hold forever. A
        // close still owed rides its own CHILD_SESSION_CLOSE row and reads no parent resource.
        // リレーが付ける分類はすべて終端状態であり、検出用のページも取得処理もこれらを除外する。
        // 探索結果が unknown なら更新されないため、それを待つと永遠に保留される。残っているクローズ処理
        // は専用の CHILD_SESSION_CLOSE 行が担い、親のリソースは読まない。
        if (!jdbc.query(
                        "SELECT operation_ref FROM ma_operation WHERE tenant_id = ? AND session_id = ? AND"
                            + " operation_kind = 'CHILD_SESSION_START' AND state NOT IN ('done',"
                            + " 'orphaned', 'unknown') LIMIT 1",
                (row, index) -> row.getString(1), tenant, session).isEmpty()) {
            return "child_start_unresolved";
        }
        // A recovery capture or verification reads a retired Session's bytes through
        // WorkspaceRecoveryReader without a read lease, so only a live operation state can
        // observe that reader; the session rows are never deleted and cannot key the check.
        // 復旧用のキャプチャーまたは検証は、読み取りリースを使わず WorkspaceRecoveryReader 経由で廃止
        // 済み Session のバイト列を読む。その読み取りの存在を確認できるのは実行中の操作の状態だけで
        // ある。Session 行は削除されないため判定の手掛かりにはならない。
        return recoveryInFlight(tenant, session, false) ? "recovery_active" : null;
    }

    private boolean hasExternalStorage(String tenant, String session) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM ma_resource WHERE tenant_id = ? AND session_id = ?"
                        + " AND (storage_kind <> 'MYSQL_INLINE' OR object_key IS NOT NULL"
                        + " OR object_version_id IS NOT NULL OR encryption_key_id IS NOT NULL"
                        + " OR capture_object_key IS NOT NULL OR publication_id IS NOT NULL))"
                        + " OR EXISTS (SELECT 1 FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?)"
                        + " OR EXISTS (SELECT 1 FROM ma_journal_pack WHERE tenant_id = ? AND session_id = ?)",
                Boolean.class, tenant, session, tenant, session, tenant, session));
    }

    // 【補足】この Session を対象に実行中（CAPTURING / VERIFYING）のワークスペース復旧操作があるか。
    // locking=true だと FOR UPDATE 付きのロック読み取りにし、REPEATABLE READ のスナップショットに無い新しい行も見えるようにする。
    private boolean recoveryInFlight(String tenant, String session, boolean locking) {
        return !jdbc.query(
                        "SELECT w.operation_ref FROM ma_operation_work w JOIN ma_operation o ON"
                            + " o.operation_ref = w.operation_ref WHERE w.tenant_id = ? AND"
                            + " w.session_id = ? AND w.work_kind = 'SESSION' AND o.operation_kind ="
                            + " 'WORKSPACE_RECOVERY' AND o.state IN ('CAPTURING', 'VERIFYING')"
                            + " LIMIT 1" + (locking ? " FOR UPDATE" : ""),
                (row, index) -> row.getString(1), tenant, session).isEmpty();
    }

    // 【補足】1 ページ分の回収（collect() からトランザクション内で呼ばれる）。戻り値 false はリース喪失/保留で、defer される。
    // 手順:
    // 1) claim() と同じ順でロックし、台帳行がまだ自分のリース（所有者・世代・期限・カーソル一致）か確認。
    // 2) blocker() と recoveryInFlight(ロック付き) で再確認。
    // 3) まず所有者行（deleteOwnerBatch）と成果物行（deleteArtifactBatch）を少しずつ消す。消した分があればそこで終了（次回続行）。
    // 4) RESOURCE_PAGE で候補を読み、行数・バイト数の上限まで collectible な ID を集めて COLLECTED に更新（本体を NULL 化）。
    // 5) 続きがあればカーソルを保存してリース延長、ジャーナルパックが残っていれば WAITING_JOURNAL_PACKS で待機、
    //    すべて終わったら SUCCEEDED にし、期限切れの読み取りリース行も掃除する。
    private Boolean page(Claim claim) {
        // Session locks precede the ledger row lock, matching claim()'s order.
        // claim() と同じ順序で、台帳行をロックする前に Session のロックを取得する。
        JdbcManagedSessionStore.lockBounded(() -> ToolPublicationRetentionStore.lockTenant(
                jdbc, claim.tenant(), JdbcManagedSessionStore.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        var head = ToolPublicationRetentionStore.lockSessionHead(jdbc, claim.tenant(), claim.session());
        var row =
                jdbc.query(
                                "SELECT " + ManagedSchemaProjection.OPERATION.columns() + ", claim_until AS claim_until_epoch FROM ma_operation WHERE operation_ref = ? AND operation_kind = 'SESSION_RESOURCE_GC' FOR UPDATE",
                                (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow),
                                operationKey(claim.tenant(), claim.scope()))
                        .getFirst();
        long now = ToolPublicationRetentionStore.now(jdbc);
        if ("SUCCEEDED".equals(row.get("state"))
                || !owner.equals(row.get("claim_owner"))
                || ToolPublicationRetentionStore.number(row, "claim_generation")
                        != claim.generation()
                || (row.get("claim_until") == null
                        || ((Number) row.get("claim_until_epoch")).longValue() <= now)
                || !claim.cursor().equals(progress(row).path("cursor").asText(""))) {
            return false;
        }
        // blocker() ran in claim()'s already-committed transaction; a recovery registered in the
        // claim→page gap is invisible to a plain re-read under REPEATABLE READ, so re-check with a
        // locking read before dropping bytes that have no other copy.
        // blocker() を実行した claim() のトランザクションは既にコミット済みである。取得からページ処理
        // までの間に登録された復旧は、REPEATABLE READ で通常の再読み取りをしても見えない。
        // 代わりのコピーがないバイト列を削除する前に、ロック読み取りで再確認する。
        if (blocker(claim.tenant(), claim.session(), now, head) != null
                || recoveryInFlight(claim.tenant(), claim.session(), true)) {
            return false;
        }
        if (ManagedSessionRetirementStore.deleteOwnerBatch(jdbc, claim.tenant(), claim.session(), PAGE_ROWS)
                || deleteArtifactBatch(claim.tenant(), claim.session())) {
            jdbc.update(
                    "UPDATE ma_operation SET phase = 'RELEASING_OWNERS', claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    now + CLAIM_MILLIS, now, operationKey(claim.tenant(), claim.scope()), claim.generation());
            return true;
        }
        var rows = jdbc.query(RESOURCE_PAGE, (schemaRow, schemaIndex) -> ManagedSchemaRows.read(schemaRow), claim.tenant(),
                claim.session(), claim.cursor());
        long bytes = 0;
        var ids = new ArrayList<String>(PAGE_ROWS);
        String cursor = claim.cursor();
        boolean more = rows.size() > PAGE_ROWS;
        for (var candidate : rows.subList(0, Math.min(rows.size(), PAGE_ROWS))) {
            boolean collectible = ToolPublicationRetentionStore.flag(candidate, "collectible");
            long length =
                    collectible
                            ? ToolPublicationRetentionStore.number(candidate, "byte_length")
                            : 0;
            if (!ids.isEmpty() && bytes + length > PAGE_BYTES) {
                // The row that did not fit stays eligible, so another page exists.
                // ページに収まらなかった行は引き続き処理の対象なので、次のページが存在する。
                more = true;
                break;
            }
            String resource = (String) candidate.get("resource_id");
            if (collectible) {
                ids.add(resource);
                bytes += length;
            }
            cursor = resource;
        }
        long freed = 0;
        if (!ids.isEmpty()) {
            var args = new ArrayList<Object>(ids.size() + 2);
            args.add(claim.tenant());
            args.add(claim.session());
            args.addAll(ids);
            String in = String.join(", ", Collections.nCopies(ids.size(), "?"));
            // Retirement fences new references; only this operation can collect these SQL bodies.
            // 退役時には新しい参照をフェンスする。これらの SQL 本文を回収できるのはこの操作だけである。
            jdbc.update(
                    "UPDATE ma_resource SET state = 'COLLECTED', inline_bytes = NULL,"
                        + " retention_until = NULL WHERE tenant_id = ? AND session_id = ? AND inline_bytes IS"
                        + " NOT NULL AND resource_id IN ("
                            + in + ")",
                    args.toArray());
            freed = jdbc.queryForObject(
                            "SELECT COALESCE(SUM(byte_length), 0) FROM ma_resource WHERE"
                                + " tenant_id = ? AND session_id = ? AND state = 'COLLECTED' AND resource_id"
                                + " IN ("
                                    + in + ")",
                    Long.class, args.toArray());
        }
        long total = Math.addExact(progress(row).path("collectedBytes").asLong(), freed);
        String result = JSON.createObjectNode().put("version", 1).put("cursor", cursor)
                .put("collectedBytes", total).toString();
        if (more) {
            jdbc.update(
                    "UPDATE ma_operation SET result_json = ?, claim_until = ?, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    result, now + CLAIM_MILLIS, now, operationKey(claim.tenant(), claim.scope()), claim.generation());
        } else if (ManagedSessionRetirementStore.hasJournalPacks(jdbc, claim.tenant(), claim.session())) {
            jdbc.update("UPDATE ma_operation SET result_json = ?, state = 'PENDING', phase = 'WAITING_JOURNAL_PACKS',"
                            + " claim_owner = NULL, claim_until = NULL, available_at = ?, failure_code = NULL, gmt_modified = ?"
                            + " WHERE operation_ref = ? AND claim_generation = ?",
                    result, now + CLAIM_MILLIS, now, operationKey(claim.tenant(), claim.scope()), claim.generation());
        } else {
            jdbc.update(
                    "UPDATE ma_operation SET result_json = ?, state = 'SUCCEEDED', completed_at = ?, claim_owner = NULL, claim_until = NULL, available_at = "
                            + ManagedSchemaTime.NEVER_DUE_MILLIS
                            + ", failure_code = NULL, gmt_modified = ? WHERE operation_ref = ? AND claim_generation = ?",
                    result, now, now, operationKey(claim.tenant(), claim.scope()), claim.generation());
            ManagedSessionRetirementStore.markCollectionCompleted(jdbc, claim.tenant(), claim.session(),
                    operationKey(claim.tenant(), claim.scope()));
            jdbc.update(
                    "DELETE FROM ma_read_lease WHERE tenant_id = ? AND session_id = ? AND"
                            + " expires_at <= ?",
                    claim.tenant(), claim.session(), now);
            LOG.info("Stream capture collection completed scope={} bytes={}", claim.scope(), total);
        }
        return true;
    }

    // 【補足】Session の成果物（ma_artifact）とその参照行（ma_resource_ref）を最大 PAGE_ROWS 件削除する。
    // 参照を先に消すことで、後続の RESOURCE_PAGE で該当リソースが collectible になる。削除があれば true。
    private boolean deleteArtifactBatch(String tenant, String session) {
        String scope = JdbcManagedToolResultStore.scope(tenant, session);
        var artifacts = jdbc.query("SELECT artifact_id FROM ma_artifact WHERE scope_ref = ?"
                        + " ORDER BY creation_sequence, artifact_id LIMIT ? FOR UPDATE",
                (row, index) -> row.getString(1), scope, PAGE_ROWS);
        for (String artifact : artifacts) {
            jdbc.update(
                    "DELETE FROM ma_resource_ref WHERE tenant_id = ? AND session_id = ? AND owner_kind ="
                            + " 'ARTIFACT' AND owner_ref = ?",
                    tenant,
                    session,
                    ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, tenant, session, artifact));
            jdbc.update(
                    "DELETE FROM ma_artifact WHERE scope_ref = ? AND artifact_id = ?",
                    scope,
                    artifact);
        }
        return !artifacts.isEmpty();
    }

    // 【補足】リースを手放し、CLAIM_MILLIS 後に再実行されるよう PENDING に戻す。claim_owner と世代が一致する場合だけ更新する
    // （既に他者にリースが移っていれば何もしない＝フェンシング）。
    private void defer(Claim claim) {
        transactions.executeWithoutResult(
                status -> {
                    ToolPublicationRetentionStore.lockGenericSession(
                            jdbc, claim.tenant(), claim.session());
                    jdbc.update(
                            "UPDATE ma_operation SET gmt_modified = " + ManagedSchemaTime.SQL_NOW + ", claim_owner = NULL, claim_until = NULL,"
                                + " available_at = ?, failure_code = 'collection_retry', state ="
                                + " 'PENDING' WHERE operation_ref = ? AND operation_kind ="
                                + " 'SESSION_RESOURCE_GC' AND claim_owner = ? AND claim_generation"
                                + " = ?",
                            ToolPublicationRetentionStore.now(jdbc) + CLAIM_MILLIS,
                            operationKey(claim.tenant(), claim.scope()),
                            owner,
                            claim.generation());
                });
    }

    // 【補足】リース取得結果。record は Java 16+ の不変データクラス（getter・equals・hashCode が自動生成）。
    // generation はフェンシング用の世代番号、cursor は回収済みの最後の resource_id。
    record Claim(String scope, String tenant, String session, long generation, String cursor) {}
}
