package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

import static com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport.statement;

/** Original-connection parent fence for the private file-only CSI profile. （非公開のファイル専用 CSI プロファイルのために、元の接続上で親を保護する。） */
// 【補足】このファイルの役割: 「ファイル操作だけを許可する非公開 CSI プロファイル（csi-files-retirement/1）」の
// セッションについて、元のバインディング（ランタイム割り当て）を DB 行ロックで守る「フェンス（fence）」。
// 主な使われ方:
//   - requireProvisionPin(): ランタイム払い出し時に、セッションが正しく固定（pin）されているか検証する。
//   - lockBindingControl() / lockExecutionControl(): ツール実行受付やリース操作の前に、
//     そのバインディングが CSI 固定セッションのものかどうかを判定する。
//   - lockManagedSession(): セッションのルート→スロット→バインディングの順にロックし、
//     CSI プロファイルなら唯一の「元のバインディング（Original）」を返す（通常セッションなら null）。
// JdbcCsiApplicationProgress、JdbcRuntimeBindingRepository などの永続化クラスから呼ばれる。
// 検証に失敗すると 409（csi_original_binding_unavailable / runtime_admission_closed）を投げる。
// 重要な設計方針は「ロックの取得順序（配置ドメイン → セッションルート → スロット → バインディング）を
// 全経路でそろえてデッドロックを防ぐ」ことと、「ギャップロックを他テナントに広げない」こと。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
public final class JdbcCsiFilesRetirementGuard {
    private JdbcCsiFilesRetirementGuard() {
    }

    // 【補足】CSI セッションの「元のバインディング」の内容を表す不変データ（Java 16 以降の record）。
    // requireAdmission(): 新しい実行を受け付けてよい状態（READY かつ排出要求なし）か確認する。
    // requireSession(): 渡されたランタイムセッションがこのバインディングの bootstrap セッションと一致するか確認する。
    // requireContinuation(): READY、または排出（DRAINING）中で継続処理を許す状態か確認する。
    public record Original(RuntimeProvisionRequest request, String bindingId,
            long generation, RuntimeBindingRecord.State state, boolean draining,
            long version, Long firstActivationJournalRevision) {
        public void requireAdmission() {
            if (state != RuntimeBindingRecord.State.READY || draining) {
                throw closed();
            }
        }

        public void requireSession(RuntimeSessionRecord session) {
            if (session == null || !bindingId.equals(session.getBindingId())
                    || generation != session.getRuntimeGeneration()
                    || !request.getScope().equals(session.getSession().getScope())
                    || !request.getIsolationKey().equals(session.getRuntimeSessionId())
                    || !request.getIsolationKey().equals(session.getSession().getHarnessSessionId())
                    || !"bootstrap".equals(session.getSession().getTurnKind())) {
                throw unavailable();
            }
        }
        public void requireContinuation() {
            if (state != RuntimeBindingRecord.State.READY
                    && (state != RuntimeBindingRecord.State.DRAINING || !draining)) {
                throw closed();
            }
        }
    }

    // 【補足】読み取り専用・REPEATABLE READ のトランザクションで、過去（排出中）のバインディング行を読み、
    // 渡された RuntimeBindingRecord と完全に一致するかを検証する。退役処理で「当時の状態」を確認するために使う。
    // 世代 1・DRAINING・最初の活性化ジャーナルリビジョン 2 など、CSI 退役時に期待される値に限定している。
    static Original readHistoricalBinding(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        if (connection == null || connection.getAutoCommit() || !connection.isReadOnly()
                || connection.getTransactionIsolation() != Connection.TRANSACTION_REPEATABLE_READ
                || binding == null || !isProfile(binding.getRequest().getScope())) {
            throw unavailable();
        }
        try (var statement = statement(connection, "SELECT * FROM ma_runtime_binding WHERE binding_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, binding.getBindingId());
            try (var row = statement.executeQuery()) {
                if (!row.next()) {
                    throw unavailable();
                }
                var original = new Original(request(row), com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "binding_id"), row.getLong("runtime_generation"),
                        RuntimeBindingRecord.State.valueOf(row.getString("binding_state")), row.getBoolean("is_drain_requested"),
                        row.getLong("record_version"), row.getObject("first_activation_journal_revision", Long.class));
                if (!binding.getBindingId().equals(original.bindingId()) || !binding.getRequest().equals(original.request())
                        || binding.getGeneration() != original.generation() || binding.getState() != original.state()
                        || binding.isDrainRequested() != original.draining() || binding.getVersion() != original.version()
                        || original.generation() != 1 || !original.draining() || original.version() <= 0
                        || original.state() != RuntimeBindingRecord.State.DRAINING
                        || !java.util.Objects.equals(original.firstActivationJournalRevision(), 2L)
                        || !original.request().requestKey().equals(row.getString("request_key"))
                        || !JdbcRepositorySupport.scopeKey(original.request().getScope()).equals(row.getString("scope_key"))
                        || row.next()) {
                    throw unavailable();
                }
                return original;
            }
        }
    }

    public static boolean isProfile(RuntimeScope scope) {
        return CsiFilesRetirementProfile.isProfile(scope);
    }

    // 【補足】ランタイム払い出し（provision）時の検証。CSI プロファイル以外なら何もせず false を返す。
    // 手順: 1. 配置ドメインをロック 2. テナントの保持用ルート（ma_tenant_guard）をロック、なければ作成
    //       3. セッションのルートの固定情報を読み、スロット/バインディングをロック付きで読む
    //       4. 固定情報がリクエストと一致し、スロット/バインディングが高々 1 つで内容が一致することを確認
    // 保持用ルートが新規作成された場合は、既存のスロット/バインディングがあってはならない。
    static boolean requireProvisionPin(Connection connection, RuntimeProvisionRequest request)
            throws SQLException {
        if (!isProfile(request.getScope())) {
            return false;
        }
        requireTransaction(connection);
        String tenant = request.getScope().getTenantId();
        String session = request.getIsolationKey();
        JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenant, 10);
        boolean retained = lockRetentionRoot(connection, tenant);
        if (!retained) {
            initializeRetentionRoot(connection, tenant);
        }
        // The Session root precedes its slot and binding rows, the order
        // lifecycle, hosted cleanup and guard-free execution control use.
        // セッションのルートを、対応するスロット行やバインディング行より先にロックする。
        // ライフサイクル処理、Hosted の後片付け、ガードを取らない実行制御が使う順序である。
        Pin pin = readPin(connection, tenant, session);
        List<Slot> slots = new ArrayList<>();
        List<Binding> bindings = new ArrayList<>();
        readRuntimeRows(connection, tenant, session, true, slots, bindings);
        requirePin(pin, request);
        if (!retained && (!slots.isEmpty() || !bindings.isEmpty())) {
            throw unavailable();
        }
        if (slots.size() > 1 || bindings.size() > 1
                || !slots.isEmpty() && (!request.equals(slots.getFirst().request())
                        || !request.requestKey().equals(slots.getFirst().key()))
                || !bindings.isEmpty() && !matches(request, bindings.getFirst())) {
            throw unavailable();
        }
        if (!bindings.isEmpty()) {
            requireOriginal(slots, bindings);
        }
        return true;
    }

    public static Original lockBindingControl(Connection connection, String bindingId) throws SQLException {
        return lockBindingControl(connection, bindingId, false);
    }

    /**
     * Control for tool execution admission and dispatch, and for operation
     * lease changes (claim, renew, release), which move no binding out of its
     * state. A binding outside the CSI files profile only needs proof that its
     * Session is not CSI-pinned. The pin lives on the Session root, and profile
     * slots and bindings require a committed pin, so the root alone decides it:
     * no tenant guard and no slot or binding lock (designs
     * 2026-11-05-managed-dispatch-tenant-guards and
     * 2026-11-06-managed-binding-control-tenant-guards). A caller that takes
     * placement afterwards, as compareAndSet does, must use
     * {@link #lockBindingControl} instead: placement precedes the root.
     *
     * ツール実行の受け入れとディスパッチ、操作リースの取得・更新・解放を制御する。
     * これらの操作ではバインディングの状態は変わらない。CSI ファイルプロファイルに
     * 属さないバインディングでは、そのセッションが CSI に固定されていないことを確認すればよい。
     * 固定情報はセッションのルートにあり、プロファイルのスロットやバインディングに
     * はコミット済みの固定情報が必要なため、ルートだけで判定できる。テナントガードも
     * スロットやバインディングのロックも不要である（設計 2026-11-05-managed-dispatch-tenant-guards、
     * 2026-11-06-managed-binding-control-tenant-guards）。compareAndSet のように後で配置ロックを
     * 取る呼び出し元は、配置がルートに先行するため、代わりに lockBindingControl を使わなければならない。
     */
    public static Original lockExecutionControl(Connection connection, String bindingId) throws SQLException {
        return lockBindingControl(connection, bindingId, true);
    }

    private static Original lockBindingControl(Connection connection, String bindingId, boolean execution)
            throws SQLException {
        requireTransaction(connection);
        String tenant;
        String session;
        boolean profile;
        try (PreparedStatement statement = statement(connection,
                "SELECT tenant_id, isolation_key, isolation_class, capability_digest"
                        + " FROM ma_runtime_binding WHERE binding_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, bindingId);
            try (ResultSet row = statement.executeQuery()) {
                if (!row.next()) {
                    return null;
                }
                profile = CsiFilesRetirementProfile.isCapabilityDigest(
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(row, "capability_digest"));
                if (!profile && !"session".equals(com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "isolation_class"))) {
                    return null;
                }
                tenant =
                        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                .identity(row, "tenant_id");
                session =
                        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                .identity(row, "isolation_key");
                if (tenant == null || session == null || row.next()) {
                    throw unavailable();
                }
            }
        }
        if (execution && !profile && sessionRootExists(connection, tenant, session, false)) {
            // The root must exist to order this path: a locking read of a missing
            // root takes only a gap lock, which does not exclude binding control.
            // Same refusals as lockManagedSession for an ordinary binding: a pinned
            // Session, a pinned request key, or a leftover profile slot or binding.
            // The one locking read of the root decides the first two because
            // is_csi_guard is generated as (tool_profile = 'csi-files-retirement/1'
            // OR runtime_request_key IS NOT NULL): the flag already subsumes the
            // request-key pin, so no separate cross-check is needed.
            // ManagedSchemaCatalog.validateGeneratedColumns enforces that exact
            // expression at startup; do not copy this trust where it does not hold.
            // null means the root vanished after the non-locking probe and must
            // refuse: treating it as "unpinned" would let binding control pass.
            // この経路の処理順を保証するには既存のルートが必要である。存在しないルートをロック付きで
            // 読み取ってもギャップロックしか取れず、バインディングの制御を排他できない。通常の
            // バインディングに対する拒否条件は lockManagedSession と同じで、セッションまたはリクエストキーが
            // 固定されているか、プロファイルのスロットやバインディングが残っている場合に拒否する。
            // is_csi_guard は (tool_profile = 'csi-files-retirement/1' OR runtime_request_key
            // IS NOT NULL) から生成されるため、ルートに対する一度のロック付き読み取りで前二つを
            // 判定できる。フラグにリクエストキーの固定も含まれ、別途照合する必要はない。
            // 起動時に ManagedSchemaCatalog.validateGeneratedColumns が式の完全一致を検証する。この前提が
            // 成り立たない場所では同じ判定は使えない。null はロックなしの確認後にルートが消えたことを
            // 表すため、拒否しなければならない。未固定として扱えばバインディングの制御を通してしまう。
            Boolean rootPin = lockRootPin(connection, tenant, session);
            if (rootPin == null || rootPin || hasCsiRuntimeMarker(connection, tenant, session)) {
                throw unavailable();
            }
            return null;
        }
        JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenant, 10);
        // Only a profile binding can be the pinned original that needs the
        // retention root; any other binding is refused or answered null below
        // whatever it holds (design 2026-11-06-managed-binding-control-tenant-guards).
        // 保持用ルートを必要とする固定済みの元のバインディングになり得るのは、プロファイルに
        // 属するバインディングだけである。他のバインディングは、何を保持していても後続の処理で
        // 拒否されるか null が返る（設計 2026-11-06-managed-binding-control-tenant-guards）。
        boolean retained = profile && lockRetentionRoot(connection, tenant);
        Original original = lockManagedSession(connection, tenant, session);
        if (original == null ? profile : !retained || !bindingId.equals(original.bindingId())) {
            throw unavailable();
        }
        return original;
    }

    // 【補足】ma_session にセッションのルート行が存在するかを返す（locking=true なら FOR UPDATE でロックする）。
    static boolean sessionRootExists(Connection connection, String tenantId, String sessionId,
            boolean locking) throws SQLException {
        try (PreparedStatement statement = statement(connection,
                "SELECT session_id FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                        + (locking ? " FOR UPDATE" : ""))) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
            JdbcRepositorySupport.setIdentity(statement, 2, sessionId);
            try (ResultSet rows = statement.executeQuery()) {
                return rows.next();
            }
        }
    }

    // 【補足】テナントの「出力公開（output_publication）」ガード行（ma_tenant_guard）を FOR UPDATE でロックする。
    // 行があれば true、なければ false。テナント単位の直列化ポイントとして使われる。
    private static boolean lockRetentionRoot(Connection connection, String tenantId) throws SQLException {
        try (PreparedStatement statement = statement(connection,
                        "SELECT tenant_id FROM ma_tenant_guard WHERE guard_domain ="
                                + " 'output_publication' AND tenant_key = ? FOR UPDATE")) {
            JdbcRepositorySupport.setStringParameter(
                    statement,
                    1,
                    com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(
                            tenantId));
            try (ResultSet row = statement.executeQuery()) {
                if (!row.next()) {
                    return false;
                }
                if (!tenantId.equals(
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(row, "tenant_id")) || row.next()) {
                    throw unavailable();
                }
                return true;
            }
        }
    }

    // 【補足】ガード行がなければ作成し（既にあれば何もしない ON DUPLICATE KEY UPDATE）、その後ロックする。
    private static void initializeRetentionRoot(Connection connection, String tenantId) throws SQLException {
        try (PreparedStatement statement = statement(connection,
                        "INSERT INTO ma_tenant_guard (tenant_key, tenant_id, guard_domain) VALUES"
                            + " (?, ?, 'output_publication') ON DUPLICATE KEY UPDATE tenant_key ="
                            + " tenant_key")) {
            JdbcRepositorySupport.setStringParameter(
                    statement,
                    1,
                    com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(
                            tenantId));
            JdbcRepositorySupport.setIdentity(statement, 2, tenantId);
            statement.executeUpdate();
        }
        if (!lockRetentionRoot(connection, tenantId)) {
            throw unavailable();
        }
    }

    // 【補足】セッションを配置ドメイン→ルート→スロット/バインディングの順でロックする。
    // 固定情報が CSI プロファイルでない場合: 固定リクエストキーや CSI プロファイルのスロット/バインディングが
    // 残っていれば不整合として拒否し、そうでなければ通常セッションとして null を返す。
    // CSI プロファイルの場合: スロットとバインディングがちょうど 1 つずつ整合していることを確認して Original を返す。
    public static Original lockManagedSession(Connection connection, String tenantId, String sessionId)
            throws SQLException {
        requireTransaction(connection);
        JdbcRuntimeBindingRepository.lockPlacementDomain(connection, tenantId, 10);
        // Root before slot and binding rows: guard-free execution control locks
        // only this root and then its own binding, so a placement owner that
        // locked the binding first would close a cycle with it.
        // ルートをスロット行とバインディング行より先にロックする。ガードを
        // 取らない実行制御はこのルートをロックしてから自身のバインディングをロックする
        // ため、配置ロックの保持者が先にバインディングをロックすると循環待ちになる。
        Pin pin = readPin(connection, tenantId, sessionId);
        List<Slot> slots = new ArrayList<>();
        List<Binding> bindings = new ArrayList<>();
        readRuntimeRows(connection, tenantId, sessionId, true, slots, bindings);
        if (pin == null || !CsiFilesRetirementProfile.isProfile(pin.profile())) {
            if (pin != null && pin.requestKey() != null
                    || slots.stream().anyMatch(slot -> isProfile(slot.request().getScope()))
                    || bindings.stream().anyMatch(binding -> isProfile(binding.original().request().getScope()))) {
                throw unavailable();
            }
            return null;
        }
        Original original = requireOriginal(slots, bindings);
        requirePin(pin, original.request());
        return original;
    }

    // 【補足】スロットとバインディングが 1 つずつで、世代 1・アクティブなバインディング ID・リクエスト・キーが
    // 互いに一致していることを確認する（CSI セッションは作り直しを許さないため世代は常に 1）。
    private static Original requireOriginal(List<Slot> slots, List<Binding> bindings) {
        if (slots.size() != 1 || bindings.size() != 1) {
            throw unavailable();
        }
        Slot slot = slots.getFirst();
        Binding binding = bindings.getFirst();
        Original original = binding.original();
        if (slot.lastGeneration() != 1 || original.generation() != 1
                || !original.bindingId().equals(slot.activeBinding())
                || !original.request().equals(slot.request())
                || !original.request().requestKey().equals(slot.key())
                || !matches(original.request(), binding)) {
            throw unavailable();
        }
        return original;
    }

    private static boolean matches(RuntimeProvisionRequest request, Binding binding) {
        return request.equals(binding.original().request())
                && request.requestKey().equals(binding.key())
                && JdbcRepositorySupport.scopeKey(request.getScope()).equals(binding.scopeKey());
    }

    /**
     * Lock-free read for {@link #lockManagedSession}'s legacy branch: true when
     * the Session's runtime slots, or the bindings they reference, carry the
     * CSI profile. The caller then takes the locked path, which re-reads them
     * under its locks and fails closed on a marker without a pinned Session.
     * The reads use the caller's snapshot, so false only stands next to a pin
     * read under a lock: {@code findOrCreate} creates a CSI slot or binding
     * only after {@link #requireProvisionPin} has found the Session pinned.
     *
     * lockManagedSession の従来経路で使うロックなしの読み取り。セッションのランタイムスロットか、
     * そこから参照するバインディングが CSI プロファイルを持つ場合に true を返す。呼び出し元は
     * その後ロック付き経路で読み直し、セッションが固定されていないのにマーカーがあれば拒否する。
     * ここでの読み取りは呼び出し元のスナップショットに従うため、false だけで判断せず、
     * ロック下で読み取った固定情報と併せて使う。findOrCreate が CSI のスロットやバインディングを
     * 作るのは、requireProvisionPin がセッションの固定を確認した後に限られる。
     */
    public static boolean hasCsiRuntimeMarker(Connection connection, String tenantId, String sessionId)
            throws SQLException {
        return readRuntimeRows(connection, tenantId, sessionId, false,
                new ArrayList<>(), new ArrayList<>());
    }

    private static boolean readRuntimeRows(Connection connection, String tenantId, String sessionId,
            boolean locking, List<Slot> slots, List<Binding> bindings) throws SQLException {
        List<String> references = new ArrayList<>();
        StringBuilder sql = new StringBuilder(
                "SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns()
                        + " FROM ma_runtime_binding WHERE (tenant_id = ? AND isolation_key = ?)");
        String slotSql = "SELECT " + ManagedSchemaProjection.RUNTIME_SLOT.columns()
                + " FROM ma_runtime_slot WHERE tenant_id = ? AND isolation_key = ?";
        if (locking) {
            slotSql += " ORDER BY request_key FOR UPDATE";
        }
        try (PreparedStatement statement = statement(connection, slotSql)) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
            JdbcRepositorySupport.setIdentity(statement, 2, sessionId);
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    RuntimeProvisionRequest slotRequest = request(rows);
                    boolean profile = isProfile(slotRequest.getScope());
                    if (!locking && profile) {
                        return true;
                    }
                    String key = rows.getString("request_key");
                    String activeBinding = com.alibaba.qwen.code.runtimebroker.managedschema
                            .ManagedSchemaRows.identity(rows, "active_binding_id");
                    if (locking) {
                        slots.add(new Slot(slotRequest, key, activeBinding,
                                rows.getLong("last_generation")));
                    }
                    sql.append(" OR request_key = ?");
                    references.add(key);
                    if (activeBinding != null) {
                        sql.append(" OR binding_id = ?");
                        references.add(activeBinding);
                    }
                }
            }
        }
        if (locking) {
            sql.append(" ORDER BY request_key, binding_id FOR UPDATE");
        }
        try (PreparedStatement statement = statement(connection, sql.toString())) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
            JdbcRepositorySupport.setIdentity(statement, 2, sessionId);
            for (int index = 0; index < references.size(); index++) {
                JdbcRepositorySupport.setStringParameter(statement, index + 3, references.get(index));
            }
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    RuntimeProvisionRequest bindingRequest = request(rows);
                    boolean profile = isProfile(bindingRequest.getScope());
                    if (!locking && profile) {
                        return true;
                    }
                    if (locking) {
                        Original original = new Original(bindingRequest,
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "binding_id"),
                                rows.getLong("runtime_generation"),
                                RuntimeBindingRecord.State.valueOf(rows.getString("binding_state")),
                                rows.getBoolean("is_drain_requested"), rows.getLong("record_version"),
                                rows.getObject("first_activation_journal_revision", Long.class));
                        if (bindings.size() < 2 || isProfile(original.request().getScope())
                                && bindings.stream().noneMatch(binding ->
                                        isProfile(binding.original().request().getScope()))) {
                            bindings.add(new Binding(original, rows.getString("request_key"),
                                    rows.getString("scope_key")));
                        }
                    }
                }
            }
        }
        return false;
    }

    // 【補足】lockRuntimeSession / lockBinding は、ランタイムセッションまたはバインディングを起点に
    // lockManagedSession() を呼び、CSI プロファイルなら Original と照合する薄いラッパー（通常は null を返す）。
    static Original lockRuntimeSession(Connection connection, RuntimeSessionRecord session)
            throws SQLException {
        if (!isProfile(session.getSession().getScope())) {
            return null;
        }
        Original original = lockManagedSession(connection, session.getSession().getScope().getTenantId(),
                session.getSession().getHarnessSessionId());
        if (original == null) {
            throw unavailable();
        }
        original.requireSession(session);
        return original;
    }

    static Original lockBinding(Connection connection, RuntimeBindingRecord binding) throws SQLException {
        if (!isProfile(binding.getRequest().getScope())) {
            return null;
        }
        Original original = lockManagedSession(connection, binding.getRequest().getScope().getTenantId(),
                binding.getRequest().getIsolationKey());
        if (original == null || !original.request().equals(binding.getRequest())
                || !original.bindingId().equals(binding.getBindingId())
                || original.generation() != binding.getGeneration()) {
            throw unavailable();
        }
        return original;
    }

    // 【補足】このバインディングに属するランタイムセッションが高々 1 つで、それが bootstrap セッションであり
    // 内容が Original と一致することを確認する（LIMIT 2 で 2 件目の有無を検出し、あれば拒否）。
    public static void requireSingleSession(Connection connection, Original original) throws SQLException {
        requireTransaction(connection);
        try (PreparedStatement statement = statement(connection,
                        "SELECT " + ManagedSchemaProjection.RUNTIME_SESSION.columns() + " FROM ma_runtime_session WHERE binding_id = ? OR (tenant_id = ? AND harness_session_id = ?) ORDER BY scope_key, runtime_session_id LIMIT 2 FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, original.bindingId());
            JdbcRepositorySupport.setIdentity(
                    statement, 2, original.request().getScope().getTenantId());
            JdbcRepositorySupport.setIdentity(statement, 3, original.request().getIsolationKey());
            try (ResultSet rows = statement.executeQuery()) {
                if (rows.next()) {
                    if (!original.bindingId().equals(
                                            com.alibaba.qwen.code.runtimebroker.managedschema
                                                    .ManagedSchemaRows.identity(rows, "binding_id"))
                            || original.generation() != rows.getLong("runtime_generation")
                            || !original.request().getIsolationKey().equals(
                                            com.alibaba.qwen.code.runtimebroker.managedschema
                                                    .ManagedSchemaRows.identity(
                                                    rows, "runtime_session_id"))
                            || !original.request().getIsolationKey().equals(
                                            com.alibaba.qwen.code.runtimebroker.managedschema
                                                    .ManagedSchemaRows.identity(
                                                    rows, "harness_session_id"))
                            || !"bootstrap".equals(rows.getString("turn_kind"))
                            || !original.request().getScope().equals(scope(rows))
                            || !JdbcRepositorySupport.scopeKey(original.request().getScope())
                                    .equals(rows.getString("scope_key")) || rows.next()) {
                        throw unavailable();
                    }
                }
            }
        }
    }

    static RuntimeBrokerException releaseUnavailable() {
        return new RuntimeBrokerException(409, "csi_finalize_required",
                "The original CSI Session requires retirement finalization.", false);
    }

    /** Locks an existing root and answers whether it is pinned or profiled; null without a root. （既存のルートをロックし、固定済みか、またはプロファイルを持つかを返す。ルートがなければ null。） */
    private static Boolean lockRootPin(Connection connection, String tenantId, String sessionId) throws SQLException {
        // By unique business key: on an existing root this locks that record alone.
        // Through idx_ma_session_csi_guard, an unpinned root left a gap lock
        // that spans other tenants' keys, so their first writers could not
        // insert their own roots (#13996).
        //
        // 日本語
        // 一意な業務キー（tenant_id, session_id）で検索するため、ルートが存在すればその 1 行だけがロックされる。
        // 以前のように idx_ma_session_csi_guard インデックス経由で検索すると、固定されていないルートでは
        // 他テナントのキーにまたがるギャップロック（gap lock）が残り、他テナントの最初の書き込みが
        // 自分のルートを挿入できなくなっていた（#13996）。
        try (PreparedStatement statement = statement(connection,
                        "SELECT is_csi_guard, tool_profile FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR"
                                + " UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
            JdbcRepositorySupport.setIdentity(statement, 2, sessionId);
            try (ResultSet rows = statement.executeQuery()) {
                return rows.next() ? rows.getBoolean("is_csi_guard")
                        || CsiFilesRetirementProfile.isProfile(rows.getString("tool_profile")) : null;
            }
        }
    }

    private static Pin readPin(Connection connection, String tenantId, String sessionId) throws SQLException {
        // One full locking read of the root: it is the authoritative existence
        // check and carries both pin columns, so a pinned root is not re-locked
        // by a separate narrow probe first.
        // ルートを一度のロック付き読み取りで取得する。この読み取りで存在の
        // 有無を確定でき、固定を表す両方の列も得られる。固定済みのルートに対し、
        // 先に一部だけを調べる別の処理でロックを重ねることはない。
        try (PreparedStatement statement = statement(connection,
                        "SELECT tenant_id, session_id, agent_id, tool_profile, runtime_request_key, is_csi_guard,"
                            + " workspace_id, workspace_generation, workspace_storage_id,"
                            + " cwd_relative, context_config_ref, context_revision,"
                            + " workspace_config_ref, workspace_policy_ref FROM ma_session WHERE"
                            + " tenant_id = ? AND session_id = ? FOR UPDATE")) {
            JdbcRepositorySupport.setIdentity(statement, 1, tenantId);
            JdbcRepositorySupport.setIdentity(statement, 2, sessionId);
            try (ResultSet rows = statement.executeQuery()) {
                if (!rows.next()) {
                    return null;
                }
                if (!tenantId.equals(
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "tenant_id")) || !sessionId.equals(
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "session_id"))) {
                    throw unavailable();
                }
                String profile = rows.getString("tool_profile");
                if (!rows.getBoolean("is_csi_guard") && !CsiFilesRetirementProfile.isProfile(profile)) {
                    return null;
                }
                if (!CsiFilesRetirementProfile.isProfile(profile)) {
                    return new Pin(profile, rows.getString("runtime_request_key"), null, sessionId);
                }
                if (!"qwen-code".equals(
                                        com.alibaba.qwen.code.runtimebroker.managedschema
                                                .ManagedSchemaRows.identity(rows, "agent_id"))
                        || !CsiFilesRetirementProfile.CONFIG_REF.equals(
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "workspace_config_ref"))
                        || !CsiFilesRetirementProfile.POLICY_REF.equals(
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "workspace_policy_ref"))) {
                    throw unavailable();
                }
                ContextBinding context = new ContextBinding(tenantId,
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "workspace_id"),
                        rows.getLong("workspace_generation"),
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "workspace_storage_id"),
                        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(rows, "cwd_relative"),
                                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows
                                        .identity(rows, "context_config_ref"),
                        rows.getLong("context_revision"));
                return new Pin(profile, rows.getString("runtime_request_key"), context, sessionId);
            }
        }
    }

    private static void requirePin(Pin pin, RuntimeProvisionRequest request) {
        if (pin == null || !CsiFilesRetirementProfile.isProfile(pin.profile())
                || !request.equals(CsiFilesRetirementProfile.request(pin.context(),
                        request.getScope().getCanonicalCwd(), pin.sessionId(), pin.profile()))
                || !request.requestKey().equals(pin.requestKey())) {
            throw unavailable();
        }
    }

    private static RuntimeProvisionRequest request(ResultSet row) throws SQLException {
        return new RuntimeProvisionRequest(scope(row),
                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(
                        row, "isolation_key"),
                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "provisioner_kind"),
                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(
                        row, "storage_id"));
    }

    private static RuntimeScope scope(ResultSet row) throws SQLException {
        return new RuntimeScope(
                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(
                        row, "tenant_id"),
                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(
                        row, "workspace_id"),
                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(
                        row, "workspace_generation"), com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "canonical_cwd"),
                com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(
                        row, "capability_digest"), com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows.identity(row, "isolation_class"));
    }

    // 【補足】以下はエラー生成などの補助。unavailable() は元のバインディングが使えない場合、
    // closed() はセッションが排出中または未開始で受付不可の場合の 409 エラーを作る。
    private static void requireTransaction(Connection connection) throws SQLException {
        if (connection == null || connection.getAutoCommit()) {
            throw new IllegalArgumentException("An active original transaction is required");
        }
    }

    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "csi_original_binding_unavailable",
                "The original CSI Session binding is unavailable.", false);
    }

    private static RuntimeBrokerException closed() {
        return new RuntimeBrokerException(409, "runtime_admission_closed", "Session is draining or unstarted.", false);
    }

    // 【補足】DB 行を読み取った中間表現。Slot はランタイムスロット（セッションに割り当てられる枠）、
    // Binding はバインディング行、Pin はセッションのルートに記録された固定情報（プロファイル・リクエストキー等）。
    private record Slot(RuntimeProvisionRequest request, String key, String activeBinding, long lastGeneration) {
    }

    private record Binding(Original original, String key, String scopeKey) {
    }

    private record Pin(String profile, String requestKey, ContextBinding context, String sessionId) {
    }
}
