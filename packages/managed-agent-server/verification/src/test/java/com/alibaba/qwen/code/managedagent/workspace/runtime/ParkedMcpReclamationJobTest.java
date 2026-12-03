package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.ParkedMcpOwners;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Proxy;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.function.BooleanSupplier;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ParkedMcpReclamationJob（休止＝封印 seal されたセッションが保持し続けている
// MCP サーバー接続を、アイドル期間（既定ではここで 30 分）経過後に回収する定期ジョブ）の単体テスト。
// - ParkedMcpOwners は匿名クラスで手書きのフェイク（fake）にし、rows（候補の行）と sealedFor（封印されてからの時間）を
//   テストから直接操作できるようにしている。sealedFor に無い所有者は「封印されていない＝稼働中」。
// - RuntimeBrokerOperations は java.lang.reflect.Proxy で作った動的プロキシ。reclaimParkedMcp 以外が呼ばれたら
//   失敗させ、回収対象の runtimeSessionId（引数 2）とガード関数（引数 3）を記録する。
// - Sweep(scanned, parked, reclaimed) は 1 回の実行で「調べた数・封印中だった数・回収した数」。
class ParkedMcpReclamationJobTest {
    private static final Duration IDLE = Duration.ofMinutes(30);

    private final List<ParkedMcpOwners.Owner> rows = new ArrayList<>();
    private final Map<String, Duration> sealedFor = new HashMap<>();
    private final List<String> reclaimed = new ArrayList<>();
    private final List<BooleanSupplier> guards = new ArrayList<>();
    private CompletableFuture<Boolean> outcome = CompletableFuture.completedFuture(true);

    private final ParkedMcpOwners owners = new ParkedMcpOwners() {
        @Override
        public List<Owner> candidates(long afterId, int limit) {
            return rows.stream().filter(row -> row.id() > afterId).limit(limit).toList();
        }

        @Override
        public List<Owner> onStorage(String storageKey, int limit) {
            return rows.stream().filter(row -> row.storageKey().equals(storageKey)).limit(limit).toList();
        }

        @Override
        public Optional<Duration> sealedFor(Owner owner) {
            return Optional.ofNullable(sealedFor.get(owner.runtimeSessionId()));
        }
    };

    private final RuntimeBrokerOperations broker = (RuntimeBrokerOperations) Proxy.newProxyInstance(
            RuntimeBrokerOperations.class.getClassLoader(), new Class<?>[] {RuntimeBrokerOperations.class},
            (proxy, method, arguments) -> {
                assertEquals("reclaimParkedMcp", method.getName());
                reclaimed.add((String) arguments[2]);
                guards.add((BooleanSupplier) arguments[3]);
                return outcome;
            });

    // 【補足】アイドル期間 IDLE と 1 回の走査件数 batchSize を指定してジョブを作る。
    private ParkedMcpReclamationJob job(int batchSize) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().getMcpParking().setIdleDuration(IDLE);
        properties.getRuntimeBroker().getMcpParking().setBatchSize(batchSize);
        return new ParkedMcpReclamationJob(owners, broker, properties);
    }

    // 【補足】候補行を 1 件追加する。runtimeSessionId とストレージキーは name から作る（storage-<name>）。
    // sealed が null なら封印されていない（MCP をまだ使っている）所有者になる。
    private void owner(long id, String name, Duration sealed) {
        rows.add(new ParkedMcpOwners.Owner(id, "tenant", "session-" + name, "binding", 1, name, "storage-" + name));
        if (sealed != null) {
            sealedFor.put(name, sealed);
        }
    }

    // 【補足】封印からアイドル期間以上経った所有者だけを回収する。封印されて 1 分の "recent" と
    // 封印されていない "resident" は回収しない。Sweep は (調べた 3, 封印中 2, 回収 1)。
    @Test
    void reclaimsOnlyOwnersSealedForTheIdlePeriod() {
        owner(1, "idle", IDLE);
        owner(2, "recent", Duration.ofMinutes(1));
        owner(3, "resident", null);
        assertEquals(new ParkedMcpReclamationJob.Sweep(3, 2, 1), job(10).runOnce());
        assertEquals(List.of("idle"), reclaimed);
    }

    // 【補足】broker に渡すガード関数が「その時点で封印中か」を毎回再確認することを検証する。
    // 走査から実際の回収までの間にセッションが再開（封印解除）されたら、ガードが false を返して回収を止められる。
    @Test
    void rechecksTheSealThroughTheBrokerGuard() {
        owner(1, "idle", IDLE);
        job(10).runOnce();
        assertTrue(guards.getFirst().getAsBoolean());
        sealedFor.remove("idle");
        assertFalse(guards.getFirst().getAsBoolean());
    }

    // 【補足】expedite(storageKey) は、保守作業がそのストレージの解放を待っているときに使う「優先回収」。
    // アイドル期間未満でも次の 1 回だけ回収し、2 回目以降は通常ルールに戻る（優先指定は 1 回で消費される）。
    @Test
    void expeditesOneTickForStorageThatMaintenanceIsWaitingOn() {
        owner(1, "waited-on", Duration.ofMinutes(1));
        owner(2, "other", Duration.ofMinutes(1));
        ParkedMcpReclamationJob job = job(10);
        job.expedite("storage-waited-on");
        assertEquals(1, job.runOnce().reclaimed());
        assertEquals(List.of("waited-on"), reclaimed);
        reclaimed.clear();
        assertEquals(0, job.runOnce().reclaimed());
        assertEquals(List.of(), reclaimed);
    }

    // 【補足】batchSize=1 で通常走査のページに入らない所有者でも、優先回収は onStorage() で直接探すので回収される。
    @Test
    void expeditesAnOwnerOutsideTheScannedPage() {
        owner(1, "first", Duration.ofMinutes(1));
        owner(2, "waited-on", Duration.ofMinutes(1));
        ParkedMcpReclamationJob job = job(1);
        job.expedite("storage-waited-on");
        assertEquals(1, job.runOnce().reclaimed());
        assertEquals(List.of("waited-on"), reclaimed);
    }

    // 【補足】broker が回収を拒否（失敗した Future）しても走査は止まらず、次の所有者も試すことを検証する。
    @Test
    void aRefusedOwnerDoesNotStopTheScan() {
        owner(1, "refused", IDLE);
        owner(2, "next", IDLE);
        outcome = CompletableFuture.failedFuture(new IllegalStateException("pending work"));
        assertEquals(0, job(10).runOnce().reclaimed());
        assertEquals(List.of("refused", "next"), reclaimed);
    }

    // 【補足】ページング: batchSize=2 で 1 回目は first/second、2 回目は続きの third。
    // ページが満杯でなかったので cursor が 0 に戻り、3 回目は先頭から（wrap around）。
    @Test
    void walksPastABatchAndWrapsAround() {
        owner(1, "first", IDLE);
        owner(2, "second", IDLE);
        owner(3, "third", IDLE);
        ParkedMcpReclamationJob job = job(2);
        job.runOnce();
        assertEquals(List.of("first", "second"), reclaimed);
        reclaimed.clear();
        job.runOnce();
        assertEquals(List.of("third"), reclaimed);
        reclaimed.clear();
        job.runOnce();
        assertEquals(List.of("first", "second"), reclaimed);
    }
}
