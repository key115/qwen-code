package com.alibaba.qwen.code.runtimebroker.persistence;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ツール実行の「配送許可の証拠（dispatch authorization evidence）」を検証する。
// ツール実行（ToolExecutionRecord）は PREPARED → DISPATCHING（claimDispatch で配送役が確保）→ EXECUTING と進む。
// DISPATCHING → EXECUTING は RuntimeBindingRepository.authorizeDispatch() が、バインディング（ワーカーとの結び付き）が
// まだ受け付け中であることを確認しつつ「原子的に」行い、そのとき
//   authorized_dispatch_generation（許可した配送世代）と authorized_binding_version（許可時のバインディング版数）
// を証拠として行に記録する。後でバインディングを封印（ドレイン）した際、wasDispatchAuthorizedBefore(封印時の版数) で
// 「封印前に正規に許可された実行か」を判定できる。
// このテストは次を保証する:
// - 証拠を作れるのは authorizeDispatch() だけ（汎用の compareAndSet で追加・削除・改変できない）
// - 一度付いた証拠は、更新・キャンセル・結果不明・放棄などの後続遷移でも保持される
// - 偽装した記録や、封印後の遅い claim には証拠を付けられない
// - DB 上の壊れた証拠は読み込み時に拒否する
// テスト末尾の fixture() は H2 上に、受け付け中のバインディングと READY のセッションを準備する。
class DispatchAuthorizationEvidenceTest {
    // 【補足】基本の流れを確認する:
    // 1. PREPARED と claim 直後（DISPATCHING）の行には証拠が無い
    // 2. 配送役が違う（"foreign"）または配送世代が違う authorizeDispatch は null（許可しない）で、証拠も付かない
    // 3. 正しい authorizeDispatch で証拠（配送世代・バインディング版数）が付く。現在の版数より前に許可されたことにはならない
    // 4. バインディングを DRAINING（封印）にして版数が上がると、wasDispatchAuthorizedBefore(封印版数) が true になる
    // 5. 結果を確定しても証拠は残り、別の Repository インスタンスからの読み込み・棚卸し・admitExecution の再実行でも同じ証拠が見える
    @Test
    void onlyAtomicAdmissionMintsEvidenceAndOriginalResultPreservesIt() {
        var f = fixture("external-workspace");
        var prepared = f.prepare("original");
        assertNull(prepared.getAuthorizedDispatchGeneration());
        assertFalse(prepared.wasDispatchAuthorizedBefore(Long.MAX_VALUE));
        var claim = f.claim(prepared);
        assertNull(claim.getAuthorizedDispatchGeneration());
        assertNull(f.bindings.authorizeDispatch(f.sessions, f.executions, claim, "foreign", claim.getDispatchGeneration()));
        assertNull(f.bindings.authorizeDispatch(f.sessions, f.executions, claim, "owner", claim.getDispatchGeneration() + 1));
        assertNull(f.executions.findByExecutionCallId(claim.getExecutionCallId()).getAuthorizedBindingVersion());
        var authorized = f.authorize(claim);
        assertEvidence(authorized, claim.getDispatchGeneration(), f.binding.getVersion());
        assertFalse(authorized.wasDispatchAuthorizedBefore(f.binding.getVersion()));
        var sealed = f.bindings.compareAndSet(f.binding, f.binding.withState(RuntimeBindingRecord.State.DRAINING,
                f.binding.getLease(), Instant.now()).withDrainRequested(true, Instant.now()));
        assertTrue(authorized.wasDispatchAuthorizedBefore(sealed.getVersion()));
        var settled = f.executions.compareAndSet(authorized,
                authorized.withResult(Map.of("executionStatus", "success"), 1, Instant.now()), "owner", claim.getDispatchGeneration());
        assertEvidence(settled, claim.getDispatchGeneration(), f.binding.getVersion());
        ToolExecutionRepository reader = new JdbcToolExecutionRepository(f.source);
        assertEvidence(reader.findByExecutionCallId(claim.getExecutionCallId()), claim.getDispatchGeneration(), f.binding.getVersion());
        assertEvidence(reader.findByBinding(f.binding.getBindingId(), f.binding.getGeneration(), null, 100).getFirst(),
                claim.getDispatchGeneration(), f.binding.getVersion());
        assertEvidence(f.bindings.admitExecution(f.sessions, f.executions, prepared), claim.getDispatchGeneration(), f.binding.getVersion());
    }

    // 【補足】許可後の各遷移で証拠が保持されることを確認する:
    // 配送リースの延長（renewDispatch）→ キャンセル要求 → 結果不明（UNKNOWN）→ 結果不明の解決（resolveUnknown）。
    // さらに別の実行を許可した後、バインディングをジャーナル喪失（JOURNAL_LOST）として recoverLost() すると、
    // その実行は ABANDONED になるが証拠はそのまま残る。解決済みの実行の結果も上書きされない。
    @Test
    void renewalCancellationUnknownReconciliationAndAbandonmentRetainEvidence() {
        var f = fixture("test-supervisor");
        var authorized = f.authorize(f.claim(f.prepare("original")));
        var renewed = f.executions.renewDispatch(authorized.getExecutionCallId(), "owner",
                authorized.getDispatchGeneration(), Duration.ofMinutes(5));
        assertEvidence(renewed, authorized.getDispatchGeneration(), f.binding.getVersion());
        var cancelled = f.executions.requestCancel(renewed.getExecutionCallId(), renewed.getVersion());
        assertEvidence(cancelled, authorized.getDispatchGeneration(), f.binding.getVersion());
        var unknown = f.executions.compareAndSet(cancelled, cancelled.withUnknown(), "owner", cancelled.getDispatchGeneration());
        assertEvidence(unknown, authorized.getDispatchGeneration(), f.binding.getVersion());
        assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
        var resolved = f.executions.resolveUnknown(unknown, Map.of("executionStatus", "cancelled"), Instant.now());
        assertEvidence(resolved, authorized.getDispatchGeneration(), f.binding.getVersion());
        var abandoned = f.authorize(f.claim(f.prepare("abandoned")));
        var lost = f.bindings.compareAndSet(f.binding, f.binding.withRecoveryEvidence(
                RuntimeRecoveryContract.evidence(f.binding, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null, Instant.now()));
        f.bindings.recoverLost(f.sessions, f.executions, lost);
        var stored = f.executions.findByExecutionCallId(abandoned.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.ABANDONED, stored.getState());
        assertEvidence(stored, abandoned.getDispatchGeneration(), f.binding.getVersion());
        assertEquals(resolved.getResult(), f.executions.findByExecutionCallId(resolved.getExecutionCallId()).getResult());
    }

    // 【補足】汎用の compareAndSet（CAS: 期待値と一致したときだけ更新する楽観的更新）では証拠を扱えないことを確認する:
    // - 証拠を新たに付ける更新 → IllegalArgumentException
    // - 付いている証拠を消す（unmarked）・別の版数に変える（changed）更新 → IllegalArgumentException
    // - 偽の期待値（証拠なし・別版数の記録）を「現在値」として渡した CAS → DB と一致しないので null（更新されない）
    // 最後に DB 上の証拠が元のままであることを確認する。
    @Test
    void genericCasCannotIntroduceEraseOrChangeEvidenceIncludingForgedExpected() {
        var f = fixture("external-workspace");
        var claim = f.claim(f.prepare("original"));
        assertThrows(IllegalArgumentException.class, () -> f.executions.compareAndSet(claim,
                claim.authorizeDispatch(f.binding.getVersion()), "owner", claim.getDispatchGeneration()));
        var marked = f.authorize(claim);
        var unmarked = copy(marked, marked.getState(), null, null);
        assertThrows(IllegalArgumentException.class, () -> f.executions.compareAndSet(marked, unmarked,
                "owner", marked.getDispatchGeneration()));
        assertNull(f.executions.compareAndSet(unmarked, unmarked.withUnknown(), "owner", marked.getDispatchGeneration()));
        var changed = copy(marked, marked.getState(), marked.getAuthorizedDispatchGeneration(), f.binding.getVersion() + 1);
        assertThrows(IllegalArgumentException.class, () -> f.executions.compareAndSet(marked, changed,
                "owner", marked.getDispatchGeneration()));
        assertNull(f.executions.compareAndSet(changed, changed.withUnknown(), "owner", marked.getDispatchGeneration()));
        assertEvidence(f.executions.findByExecutionCallId(marked.getExecutionCallId()), marked.getDispatchGeneration(), f.binding.getVersion());
    }

    // 【補足】証拠なしで EXECUTING になった旧来の行（legacy）に対し、手元で状態を DISPATCHING に偽装した記録を
    // authorizeDispatch に渡しても、DB 上の状態と一致しないので許可されず（null）、後から証拠が付くことはない。
    // キャンセル済みの行でも同様で、DB の版数も変わらない（何も書き込まれない）ことを確認する。
    @Test
    void forgedClaimCannotRetroactivelyAuthorizeAnUnmarkedExecutingOrCancelledRow() {
        var f = fixture("external-workspace");
        var claim = f.claim(f.prepare("legacy"));
        var legacy = f.executions.compareAndSet(claim, claim.withState(ToolExecutionRecord.State.EXECUTING, false),
                "owner", claim.getDispatchGeneration());
        var forged = legacy.withState(ToolExecutionRecord.State.DISPATCHING, false);
        assertNull(f.authorize(forged));
        assertNull(f.executions.findByExecutionCallId(legacy.getExecutionCallId()).getAuthorizedDispatchGeneration());
        var cancelled = f.executions.requestCancel(legacy.getExecutionCallId(), legacy.getVersion());
        assertNull(f.authorize(cancelled.withState(ToolExecutionRecord.State.DISPATCHING, false)));
        assertEquals(cancelled.getVersion(), f.executions.findByExecutionCallId(legacy.getExecutionCallId()).getVersion());
    }

    // 【補足】claim 後にバインディングの封印（DRAINING＋ドレイン要求）が先に成功した場合、
    // 遅れて来た authorizeDispatch は "runtime_admission_closed" で拒否されることを確認する（封印が「勝つ」）。
    // その実行を結果不明→解決と進めても証拠は付かないまま。また、配送前にキャンセルされて確定した実行にも証拠は付かない。
    @Test
    void sealWinnerCannotAuthorizeLateClaimAndUnmarkedOutcomesStayUnmarked() {
        var f = fixture("external-workspace");
        var claim = f.claim(f.prepare("late"));
        assertNotNull(f.bindings.compareAndSet(f.binding, f.binding.withState(RuntimeBindingRecord.State.DRAINING,
                f.binding.getLease(), Instant.now()).withDrainRequested(true, Instant.now())));
        assertEquals("runtime_admission_closed", assertThrows(RuntimeBrokerException.class, () -> f.authorize(claim)).getCode());
        var unknown = f.executions.compareAndSet(claim, claim.withUnknown(), "owner", claim.getDispatchGeneration());
        var resolved = f.executions.resolveUnknown(unknown, Map.of("executionStatus", "error"), Instant.now());
        assertNull(resolved.getAuthorizedDispatchGeneration());
        assertFalse(resolved.wasDispatchAuthorizedBefore(Long.MAX_VALUE));
        var other = fixture("test-supervisor");
        var prepared = other.prepare("not-started");
        var cancelled = other.executions.requestCancel(prepared.getExecutionCallId(), prepared.getVersion());
        assertTrue(cancelled.isSettled());
        assertNull(cancelled.getAuthorizedBindingVersion());
    }

    // 【補足】authorizeDispatch に渡すセッション Repository か実行 Repository を Proxy で包んだもの（JDBC 実装そのものではない）
    // にすると、IllegalArgumentException で拒否されることを確認する。
    // 【推測】許可は 1 つの DB トランザクションで原子的に行う必要があり、包まれた Repository では同じトランザクションを共有できないため。
    // 拒否時に compareAndSet が一度も呼ばれず（calls == 0）、行が DISPATCHING のままであることも確認する。
    @Test
    void wrappedRepositoriesCannotBypassAtomicDispatchAdmission() {
        for (String kind : new String[] {"test-supervisor", "external-workspace"}) {
            for (boolean wrapSessions : new boolean[] {false, true}) {
                var f = fixture(kind);
                var claim = f.claim(f.prepare("custom"));
                var calls = new AtomicInteger();
                var sessions = wrapSessions ? proxy(RuntimeSessionRepository.class, f.sessions, calls) : f.sessions;
                var executions = wrapSessions ? f.executions : proxy(ToolExecutionRepository.class, f.executions, calls);
                assertThrows(IllegalArgumentException.class,
                        () -> f.bindings.authorizeDispatch(sessions, executions, claim, "owner", claim.getDispatchGeneration()));
                assertEquals(ToolExecutionRecord.State.DISPATCHING,
                        f.executions.findByExecutionCallId(claim.getExecutionCallId()).getState());
                assertEquals(0, calls.get());
            }
        }
    }

    // 【補足】RuntimeBindingRepository の default 実装の authorizeDispatch() は、証拠を作らずに
    // "runtime_dispatch_admission_unavailable" で拒否することを確認する（独自実装が原子的な許可を持たない場合の安全側の既定）。
    // Proxy は default メソッドだけ default 実装を使い、それ以外は JDBC 実装に委譲する。
    @Test
    void customRepositoryDefaultCannotMintDispatchEvidence() {
        var f = fixture("external-workspace");
        var claim = f.claim(f.prepare("custom-default"));
        RuntimeBindingRepository custom = (RuntimeBindingRepository) Proxy.newProxyInstance(
                RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class},
                (proxy, method, args) -> {
                    if (method.isDefault()) {
                        return InvocationHandler.invokeDefault(proxy, method, args);
                    }
                    try {
                        return method.invoke(f.bindings, args);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        assertEquals("runtime_dispatch_admission_unavailable", assertThrows(RuntimeBrokerException.class,
                () -> custom.authorizeDispatch(f.sessions, f.executions, claim, "owner", claim.getDispatchGeneration())).getCode());
        assertEquals(ToolExecutionRecord.State.DISPATCHING,
                f.executions.findByExecutionCallId(claim.getExecutionCallId()).getState());
    }

    // 【補足】証拠の列を削除した（古い形の）スキーマでは ManagedSchema.initialize() が起動を拒否し、
    // 列を勝手に追加して既存行に証拠を後付け（backfill）しないこと、既存行が PREPARED のまま残ることを確認する。
    @Test
    void alteredSchemaIsRefusedWithoutBackfillingAuthorizationEvidence() throws Exception {
        var f = fixture("test-supervisor");
        var prepared = f.prepare("legacy");
        try (var connection = f.source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("ALTER TABLE ma_tool_execution DROP COLUMN authorized_dispatch_generation");
            statement.execute("ALTER TABLE ma_tool_execution DROP COLUMN authorized_binding_version");
        }
        assertThrows(IllegalStateException.class,
                () -> com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(f.source));
        try (var connection = f.source.getConnection(); var statement = connection.prepareStatement(
                "SELECT execution_call_id, execution_state FROM ma_tool_execution WHERE execution_call_id = ?")) {
            statement.setString(1, prepared.getExecutionCallId());
            try (var row = statement.executeQuery()) {
                assertTrue(row.next());
                assertEquals(prepared.getExecutionCallId(), row.getString(1));
                assertEquals("PREPARED", row.getString(2));
            }
        }
    }

    // 【補足】DB 上の証拠を不整合な値に書き換えると、読み込み（findByExecutionCallId）で IllegalArgumentException になることを確認する。
    // 書き換え例: 版数だけ NULL、配送世代が 0 や現在と違う値、版数が負、証拠付きなのに状態が DISPATCHING（許可済みならあり得ない）。
    @Test
    void persistedMalformedEvidenceFailsDecode() throws Exception {
        for (String mutation : new String[] {"authorized_binding_version = NULL", "authorized_dispatch_generation = 0",
                "authorized_dispatch_generation = 2", "authorized_binding_version = -1", "execution_state = 'DISPATCHING'"}) {
            var f = fixture("test-supervisor");
            var marked = f.authorize(f.claim(f.prepare("corrupt")));
            try (var connection = f.source.getConnection(); var statement = connection.createStatement()) {
                assertEquals(1, statement.executeUpdate("UPDATE ma_tool_execution SET " + mutation));
            }
            assertThrows(IllegalArgumentException.class, () -> f.executions.findByExecutionCallId(marked.getExecutionCallId()));
        }
    }

    // 【補足】記録 r を、状態と証拠（generation=許可配送世代, version=許可バインディング版数）だけ差し替えて複製する。偽装記録の作成に使う。
    private static ToolExecutionRecord copy(ToolExecutionRecord r, ToolExecutionRecord.State state, Long generation, Long version) {
        return new ToolExecutionRecord(r.getExecutionCallId(), r.getIdempotencyKey(), r.getBindingId(), r.getRuntimeGeneration(),
                r.getHarnessSessionId(), r.getRuntimeSessionId(), r.getTurnId(), r.getToolCallId(), r.getRequestDigest(), r.getReference(),
                state, r.getExecutionStatus(), r.getResult(), r.getLastSequence(), r.isCancelRequested(), r.getDispatchOwner(),
                r.getDispatchLeaseUntil(), r.getDispatchGeneration(), r.getVersion(), r.getSettledAt(), r.getAbandonedAt(),
                r.getLossEvidenceId(), generation, version);
    }

    private static void assertEvidence(ToolExecutionRecord r, long dispatchGeneration, long bindingVersion) {
        assertNotNull(r);
        assertEquals(Long.valueOf(dispatchGeneration), r.getAuthorizedDispatchGeneration());
        assertEquals(Long.valueOf(bindingVersion), r.getAuthorizedBindingVersion());
    }

    // 【補足】delegate に処理を委譲しつつ compareAndSet の呼び出し回数を数える Proxy を作る（ジェネリクス T でどの Repository にも使える）。
    private static <T> T proxy(Class<T> type, T delegate, AtomicInteger calls) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, (proxy, method, args) -> {
            if ("compareAndSet".equals(method.getName())) {
                calls.incrementAndGet();
            }
            try {
                return method.invoke(delegate, args);
            } catch (InvocationTargetException failure) {
                throw failure.getCause();
            }
        }));
    }

    // 【補足】テスト用の環境を準備する。kind はプロビジョナーの種類（"test-supervisor" / "external-workspace"）。
    // 1. 新しい H2 DB に正本スキーマを作り、JDBC 版の 3 つの Repository（バインディング・セッション・ツール実行）を用意
    //    （バインディングの秘密情報はゼロ鍵の AesGcmSecretProtector で暗号化）
    // 2. バインディングを作成 → 操作権を確保（claimOperation）→ ワーカーの実体検証（attestation）済みにする
    // 3. そのバインディングにセッションを受け入れ（admitSession）、ACQUIRING → READY にする
    private static Fixture fixture(String kind) {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:authorization-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        RuntimeBindingRepository bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        RuntimeSessionRepository sessions = new JdbcRuntimeSessionRepository(source);
        ToolExecutionRepository executions = new JdbcToolExecutionRepository(source);
        String id = UUID.randomUUID().toString();
        var scope = new RuntimeScope(id, "workspace", "7", "/workspace", "sha256:" + "a".repeat(64), "workspace");
        var created = bindings.findOrCreate(new RuntimeProvisionRequest(scope, null, kind, "storage"));
        var claimed = bindings.claimOperation(created.getBindingId(), "coordinator", Duration.ofMinutes(5));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var binding = bindings.compareAndSet(claimed, claimed.withAttestation(lease,
                new RuntimeResourceHandle(kind, 3, Map.of("worker", "original")), Instant.now(), Instant.now()));
        var acquiring = bindings.admitSession(sessions, new RuntimeSessionRecord(new RuntimeSession(id, "session", "bootstrap", scope),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        var session = sessions.compareAndSet(acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        return new Fixture(source, bindings, sessions, executions, binding, session);
    }

    // 【補足】準備した環境をまとめた record（Java 16 以降の不変データクラス）。
    // prepare(): ツール実行を受け入れて PREPARED にする / claim(): 配送役 "owner" として DISPATCHING にする /
    // authorize(): 配送許可を行い証拠を付ける（許可されなければ null）
    private record Fixture(JdbcDataSource source, RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            ToolExecutionRepository executions, RuntimeBindingRecord binding, RuntimeSessionRecord session) {
        ToolExecutionRecord prepare(String call) {
            return bindings.admitExecution(sessions, executions, ToolExecutionRecord.prepared(UUID.randomUUID().toString(),
                    UUID.randomUUID().toString(), binding.getBindingId(), binding.getGeneration(), session.getSession().getHarnessSessionId(),
                    session.getRuntimeSessionId(), "turn", call, "digest", Map.of("sessionId", session.getRuntimeSessionId(),
                            "promptId", "turn", "callId", call, "argsDigest", "digest")));
        }

        ToolExecutionRecord claim(ToolExecutionRecord prepared) {
            return executions.claimDispatch(prepared.getExecutionCallId(), "owner", Duration.ofMinutes(5));
        }

        ToolExecutionRecord authorize(ToolExecutionRecord claim) {
            return bindings.authorizeDispatch(sessions, executions, claim, "owner", claim.getDispatchGeneration());
        }
    }
}
