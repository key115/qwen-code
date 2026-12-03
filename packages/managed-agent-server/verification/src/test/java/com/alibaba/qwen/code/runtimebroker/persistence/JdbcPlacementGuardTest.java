package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: JdbcRuntimeBindingRepository.findOrCreate() の「配置ガード（placement guard）」を検証する。
// 新しいランタイム（ワーカー）を割り当てる前に、同じテナントで後始末の済んでいない過去のバインディング
// （LOST / DRAINING / OPERATOR_RECOVERY / 一部の RECOVERY_BLOCKED / seed 付き FAILED）が
// 同じ Workspace・ストレージ・作業ディレクトリを使っていれば、二重書き込みを防ぐため新規割り当てを
// "runtime_placement_recovery_required" で拒否する。
// 判定ロジックの正解は Java のメモリ上の RuntimeBindingRecord.blocksPlacement(candidate) で、
// このテストは「JDBC（SQL）による判定が、全状態・全候補でメモリ上の判定と一致する」ことを確認する。
// あわせて、判定のために過去行の暗号化された秘密情報を一切復号しない（decrypts が 0 のまま）ことも確認する。
// verifyOnDatabase() は JdbcRuntimeRetentionMySqlIT から本物の MySQL 上でも実行される。
class JdbcPlacementGuardTest {
    // 【補足】全状態 × 5 種類の候補（同じ Workspace で場所が違う、別 Workspace で同じ場所、同じストレージ、まったく別、別テナント）
    // について、SQL の判定がメモリ上の判定と一致することを確認する。
    // 後半は storage を持たない要求（legacy / local-process）について、seed の有無も変えて同様に確認する。
    // 【推測】READY かつ legacy 以外の種類を飛ばすのは、history() がその組み合わせでリースを作るのに seed を必要とし、
    // seeded=false では作れない（seed が null になる）ため。
    @Test
    void jdbcMatchesInMemoryStateAndPlacementScopeDecisions() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", "storage", "local-process");
        List<RuntimeProvisionRequest> candidates = List.of(
                request("tenant", "workspace", "/elsewhere", "other-storage", "static"),
                request("tenant", "other-workspace", "/workspace", "other-storage", "static"),
                request("tenant", "other-workspace", "/elsewhere", "storage", "local-process"),
                request("tenant", "other-workspace", "/elsewhere", "other-storage", "local-process"),
                request("other-tenant", "workspace", "/workspace", "storage", "local-process"));
        for (RuntimeBindingRecord.State state : RuntimeBindingRecord.State.values()) {
            for (RuntimeProvisionRequest candidate : candidates) {
                Fixture fixture = new Fixture(false);
                RuntimeBindingRecord history = fixture.history(existing, state, true, false, 0);
                assertAdmissionMatches(fixture, history, candidate);
            }
        }
        for (RuntimeBindingRecord.State state : RuntimeBindingRecord.State.values()) {
            for (String kind : List.of("legacy", "local-process")) {
                for (boolean seeded : List.of(false, true)) {
                    if (state == RuntimeBindingRecord.State.READY && !"legacy".equals(kind)) {
                        continue;
                    }
                    Fixture fixture = new Fixture(false);
                    RuntimeProvisionRequest request = request("tenant", "workspace", "/workspace", null, kind);
                    RuntimeBindingRecord history = fixture.history(request, state, seeded, false, 0);
                    assertAdmissionMatches(fixture, history,
                            request("tenant", "different-workspace", "/different", null, "static"));
                }
            }
        }
    }

    // 【補足】ローカルプロセスの RECOVERY_BLOCKED は、リースも実体検証（attestation）も無ければ一度も Session を受け付けていないので
    // 配置を妨げない、という例外規則がある。リース有無 × 検証世代 0/1 の 4 通りで、SQL 判定がメモリ判定と一致することを確認する。
    @Test
    void localStartupExceptionEndsAfterLeaseOrAttestation() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", null, "local-process");
        RuntimeProvisionRequest candidate = request("tenant", "other-workspace", "/elsewhere", null, "static");
        for (boolean leased : List.of(false, true)) {
            for (long attestation : List.of(0L, 1L)) {
                Fixture fixture = new Fixture(false);
                RuntimeBindingRecord history = fixture.history(existing,
                        RuntimeBindingRecord.State.RECOVERY_BLOCKED, true, leased, attestation);
                assertAdmissionMatches(fixture, history, candidate);
            }
        }
    }

    // 【補足】作業ディレクトリ列 canonical_cwd を大文字小文字を無視する型（VARCHAR_IGNORECASE）に変えた DB でも、
    // テナント・Workspace・ストレージ・パスの比較が大文字小文字を区別した厳密一致のまま（メモリ判定と一致）であることを確認する。
    // DB の照合順序に比較を任せると、"/Workspace" と "/workspace" を同じ場所とみなすなど判定がずれるため。
    @Test
    void managedIdentityComparisonsStayExactWithPermissivePathColumn() throws Exception {
        RuntimeProvisionRequest existing = request("Tenant", "Workspace", "/Workspace", "Storage", "local-process");
        for (RuntimeProvisionRequest candidate : List.of(
                request("tenant", "Workspace", "/Workspace", "Storage", "local-process"),
                request("Tenant", "workspace", "/elsewhere", "different", "local-process"),
                request("Tenant", "different", "/workspace", "different", "local-process"),
                request("Tenant", "different", "/elsewhere", "storage", "local-process"))) {
            Fixture fixture = new Fixture(true);
            RuntimeBindingRecord history = fixture.history(existing, RuntimeBindingRecord.State.LOST, true, false, 0);
            assertAdmissionMatches(fixture, history, candidate);
        }
    }

    // 【補足】seed やリースの列が「一部だけ埋まっている」不完全な過去行は、安全側に倒して配置を拒否することを確認する。
    // 1. seed なし FAILED（本来は妨げない）の行に、seed 関連の 3 列のどれか 1 つだけ値を入れる → 拒否
    // 2. リースなし RECOVERY_BLOCKED（本来は妨げない）の行に、リース関連の列のどれか 1 つだけ値を入れる → 拒否
    // いずれも過去行を RuntimeBindingRecord に復元（＝秘密情報を復号）せずに判定していること（decrypts == 0）も確認する。
    @Test
    void incompleteSeedAndLeaseColumnsConservativelyBlockWithoutMappingHistoricalRows() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", null, "local-process");
        RuntimeProvisionRequest candidate = request("tenant", "other", "/elsewhere", null, "static");
        for (String column : List.of("provision_request_id", "provision_seed_ciphertext", "credential_key_id")) {
            Fixture fixture = new Fixture(false);
            fixture.history(existing, RuntimeBindingRecord.State.FAILED, false, false, 0);
            fixture.execute("UPDATE ma_runtime_binding SET " + column + " = ? WHERE binding_id = ?", "present", "history");
            fixture.assertBlocked(candidate);
            assertEquals(0, fixture.decrypts.get());
        }
        for (String column : List.of("runtime_instance_id", "runtime_endpoint", "runtime_lease_id", "runtime_epoch",
                "runtime_credential_ciphertext", "runtime_credential_key_id")) {
            Fixture fixture = new Fixture(false);
            fixture.history(existing, RuntimeBindingRecord.State.RECOVERY_BLOCKED, true, false, 0);
            fixture.execute("UPDATE ma_runtime_binding SET " + column + " = ? WHERE binding_id = ?",
                    "runtime_epoch".equals(column) ? 1 : "present", "history");
            fixture.decrypts.set(0);
            fixture.assertBlocked(candidate);
            assertEquals(0, fixture.decrypts.get());
        }
    }

    // 【補足】資格情報（リース・seed）を持つ DRAINING の過去行に対し、拒否される場合（同じストレージ）も
    // 許可される場合（別ストレージ・別パス・別 Workspace）も、復号が一度も行われないことを確認する。
    @Test
    void historicalCredentialRowsAreNeverDecryptedForEitherPlacementOutcome() throws Exception {
        RuntimeProvisionRequest existing = request("tenant", "workspace", "/workspace", "storage", "local-process");
        Fixture blocked = new Fixture(false);
        blocked.history(existing, RuntimeBindingRecord.State.DRAINING, true, true, 1);
        blocked.decrypts.set(0);
        blocked.assertBlocked(request("tenant", "other", "/elsewhere", "storage", "local-process"));
        assertEquals(0, blocked.decrypts.get());

        Fixture allowed = new Fixture(false);
        allowed.history(existing, RuntimeBindingRecord.State.DRAINING, true, true, 1);
        allowed.decrypts.set(0);
        assertNotNull(allowed.bindings.findOrCreate(request("tenant", "other", "/elsewhere", "other", "local-process")));
        assertEquals(0, allowed.decrypts.get());
    }

    // 【補足】メモリ上の判定 history.blocksPlacement(candidate) を正解として、JDBC の findOrCreate(candidate) が
    // 拒否すべきなら "runtime_placement_recovery_required" で拒否し、許可すべきならバインディングを返すことを確認する。
    // 判定の間に復号が 0 回であることも検査する。
    private static void assertAdmissionMatches(Fixture fixture, RuntimeBindingRecord history,
            RuntimeProvisionRequest candidate) {
        boolean expected = history.blocksPlacement(candidate);
        fixture.decrypts.set(0);
        if (expected) {
            fixture.assertBlocked(candidate);
        } else {
            assertNotNull(fixture.bindings.findOrCreate(candidate), history.getState().name());
        }
        assertEquals(0, fixture.decrypts.get(), "Placement decrypted history for " + history.getState());
    }

    // 【補足】任意の DataSource（JdbcRuntimeRetentionMySqlIT からは本物の MySQL）で、大文字小文字の違いを含む候補 7 件について
    // SQL 判定とメモリ判定の一致を確認する。MySQL の既定照合順序は大文字小文字を区別しないため、H2 では見えない差を検出できる。
    // 候補ごとに nextId を変えるのは、許可された候補で作られるバインディング ID が重複しないようにするため。
    static void verifyOnDatabase(DataSource source) throws Exception {
        Fixture fixture = new Fixture(source);
        RuntimeBindingRecord history = fixture.history(
                request("Tenant", "Workspace", "/Workspace", "Storage", "local-process"),
                RuntimeBindingRecord.State.LOST, true, true, 1);
        List<RuntimeProvisionRequest> candidates = List.of(
                request("tenant", "Workspace", "/Workspace", "Storage", "local-process"),
                request("Tenant", "workspace", "/elsewhere", "different", "local-process"),
                request("Tenant", "different", "/workspace", "different", "local-process"),
                request("Tenant", "different", "/elsewhere", "storage", "local-process"),
                request("Tenant", "different", "/elsewhere", "Storage", "local-process"),
                request("Tenant", "different", "/Workspace", "different", "local-process"),
                request("Tenant", "Workspace", "/elsewhere", "different", "local-process"));
        for (int index = 0; index < candidates.size(); index++) {
            fixture.nextId = "candidate-" + index;
            assertAdmissionMatches(fixture, history, candidates.get(index));
        }
    }

    // 【補足】プロビジョニング要求を作る補助メソッド。kind はプロビジョナーの種類で、"static" の場合はストレージ ID を持たない。
    private static RuntimeProvisionRequest request(String tenant, String workspace, String cwd,
            String storage, String kind) {
        RuntimeScope scope = new RuntimeScope(tenant, workspace, "1", cwd,
                "sha256:" + "a".repeat(64), "session");
        return new RuntimeProvisionRequest(scope, "candidate-harness", kind,
                "static".equals(kind) ? null : storage);
    }

    // 【補足】テスト用の DB と Repository 一式。
    // - decrypts: SecretProtector.unprotect()（復号）の呼び出し回数。復号しないことの検査に使う
    // - nextId: 次に作られるバインディングの ID（コンストラクタの ID 生成関数 () -> nextId が返す値）。
    //   最初の履歴行は "history"、その後の候補は "candidate"
    private static final class Fixture {
        private final DataSource source;
        private final JdbcRuntimeBindingRepository bindings;
        private final AtomicInteger decrypts = new AtomicInteger();
        private String nextId = "history";

        Fixture(boolean caseInsensitive) throws SQLException {
            this(h2());
            if (caseInsensitive) {
                execute("ALTER TABLE ma_runtime_binding ALTER COLUMN canonical_cwd VARCHAR_IGNORECASE(512)");
            }
        }

        private static DataSource h2() {
            JdbcDataSource dataSource = new JdbcDataSource();
            dataSource.setURL("jdbc:h2:mem:placement-" + UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            return dataSource;
        }

        Fixture(DataSource dataSource) {
            source = dataSource;
            ManagedSchema.initialize(source);
            SecretProtector delegate = new AesGcmSecretProtector("key", new byte[32]);
            bindings = new JdbcRuntimeBindingRepository(source, new SecretProtector() {
                @Override
                public ProtectedSecret protect(String context, byte[] plaintext) {
                    return delegate.protect(context, plaintext);
                }

                @Override
                public byte[] unprotect(String context, ProtectedSecret protectedSecret) {
                    decrypts.incrementAndGet();
                    return delegate.unprotect(context, protectedSecret);
                }
            }, () -> nextId);
        }

        // 【補足】指定した状態の「過去のバインディング」を DB に直接作り、同じ内容のメモリ上の記録（判定の正解用）を返す。
        // 1. findOrCreate で通常どおり作成
        // 2. seeded に応じて seed 列を設定（無ければ暗号化して書き込む）または NULL にする
        // 3. leased（または READY で永続識別が必要な場合）ならリース列を書き込む
        // 4. READY で永続識別が必要ならリソースハンドルも書き込み、検証世代を 1 以上にする
        // 5. 状態と検証世代を書き込み、スロットの active_binding_id を外して新規候補が同じスロットを使えるようにする
        // Repository の正規の遷移を通さず SQL で直接作るのは、あらゆる状態の組み合わせを短時間で作るため。
        RuntimeBindingRecord history(RuntimeProvisionRequest request, RuntimeBindingRecord.State state,
                boolean seeded, boolean leased, long attestation) throws SQLException {
            RuntimeBindingRecord created = bindings.findOrCreate(request);
            RuntimeProvisionSeed seed = seeded ? created.getProvisionSeed() : null;
            if (seeded && seed == null) {
                seed = RuntimeProvisionSeed.create(created.getBindingId(), created.getGeneration());
                ProtectedSecret protectedSeed = new AesGcmSecretProtector("key", new byte[32])
                        .protect("runtime-provision-seed:" + JdbcRepositorySupport.valueKey(created.getBindingId()), seed.encode());
                execute("UPDATE ma_runtime_binding SET provision_request_id = ?, provision_seed_ciphertext = ?, "
                                + "credential_key_id = ? WHERE binding_id = ?",
                        seed.getProvisionRequestId(), protectedSeed.getCiphertext(), protectedSeed.getKeyId(),
                        created.getBindingId());
            } else if (!seeded) {
                execute("UPDATE ma_runtime_binding SET provision_request_id = NULL, provision_seed_ciphertext = NULL, "
                        + "credential_key_id = NULL WHERE binding_id = ?", created.getBindingId());
            }
            boolean durableReady = state == RuntimeBindingRecord.State.READY && request.requiresDurableIdentity();
            RuntimeLease lease = leased || durableReady
                    ? new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:1234"),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch()) : null;
            if (lease != null) {
                execute("UPDATE ma_runtime_binding SET runtime_instance_id = ?, runtime_endpoint = ?, runtime_lease_id = ?, "
                                + "runtime_epoch = ? WHERE binding_id = ?", lease.getRuntimeInstanceId(),
                        lease.getEndpoint().toString(), lease.getLeaseId(), lease.getEpoch(), created.getBindingId());
            }
            RuntimeResourceHandle handle = durableReady
                    ? new RuntimeResourceHandle(request.getProvisionerKind(), 1, Map.of("worker", "history")) : null;
            long attested = durableReady ? Math.max(1, attestation) : attestation;
            if (handle != null) {
                execute("UPDATE ma_runtime_binding SET resource_handle_version = ?, resource_handle_json = ?, "
                                + "last_reconciled_at = " + ManagedSchemaTime.SQL_NOW + " WHERE binding_id = ?",
                        handle.getVersion(), handle.toJson(), created.getBindingId());
            }
            execute("UPDATE ma_runtime_binding SET binding_state = ?, attestation_generation = ? WHERE binding_id = ?",
                    state.name(), attested, created.getBindingId());
            execute("UPDATE ma_runtime_slot SET active_binding_id = NULL WHERE request_id = ?",
                    JdbcRepositorySupport.requestKey(request));
            nextId = "candidate";
            return new RuntimeBindingRecord(created.getBindingId(), request, seed, created.getGeneration(), state,
                    lease, handle, attested, false, null, null, 0, 0, null,
                    durableReady ? Instant.now() : null, Instant.now());
        }

        void assertBlocked(RuntimeProvisionRequest candidate) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> bindings.findOrCreate(candidate));
            assertEquals("runtime_placement_recovery_required", failure.getCode());
        }

        // 【補足】プレースホルダー付きの更新 SQL を、可変長引数 values をバインドして実行する補助メソッド。
        void execute(String sql, Object... values) throws SQLException {
            try (Connection connection = source.getConnection();
                    PreparedStatement statement = connection.prepareStatement(sql)) {
                for (int index = 0; index < values.length; index++) {
                    statement.setObject(index + 1, values[index]);
                }
                statement.executeUpdate();
            }
        }
    }
}
