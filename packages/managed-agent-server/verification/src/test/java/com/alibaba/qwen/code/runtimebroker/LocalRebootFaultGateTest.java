package com.alibaba.qwen.code.runtimebroker;
import com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

import java.nio.file.Files;
import java.util.ArrayList;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: 「障害ゲート（fault gate）」テストの 1 つ。実プロセスの Broker とワーカーを
// FaultGateRig（persistence/FaultGateRig.java）で起動し、ローカル再起動相当の障害を起こして安全性を確かめる。
// シナリオ: ツール実行中のシェルが親から切り離された（detached）子プロセス＝「逃げ出した書き込みプロセス」を作る。
// その後ワーカーだけが死に Broker も強制終了されても、復旧した Broker がそのランタイムを再利用せず
// 「runtime lost（ランタイム喪失）」として扱い、物理的なピン（作業領域の固定）を外さないことを検証する。
// 無いと困ること: 逃げたプロセスがまだファイルを書いている作業領域を別セッションに再割り当てすると、データが壊れる。
// @Tag("fault-gate") により、通常の単体テストとは別枠（重い統合テスト）として選択実行される。
@Tag("fault-gate")
class LocalRebootFaultGateTest {
    // 【補足】@ParameterizedTest + @EnumSource: Placement の各値（LEGACY / MANAGED）ごとに同じテストを 1 回ずつ実行する。
    @ParameterizedTest
    @EnumSource(FaultGateRig.Placement.class)
    void aRealEscapedWriterPreventsReuseAfterWorkerOnlyDeath(FaultGateRig.Placement placement) throws Exception {
        // 【補足】テストで生まれた子孫プロセスを記録し、finally で必ず kill して後片付けするためのリスト。
        var descendants = new ArrayList<ProcessHandle>();
        try (var rig = FaultGateRig.open(placement)) {
            // 【補足】手順 1: 最初の Broker を起動し、セッションのランタイムを取得（acquire）する。
            var first = rig.broker("original", rig.proxy(), FaultGateRig.Provisioner.TRUSTED_LOCAL_PROCESS);
            first.acquire(FaultGateRig.HARNESS, FaultGateRig.SESSION).requireOk();
            // 【補足】手順 2: Node.js のワンライナーで「detached な子プロセスを spawn し、その PID をファイルに書く親」を作る。
            // 子は 50ms ごとに escaped-marker へ追記し続ける＝ワーカーが死んでも生き残る書き込みプロセス。
            // command はシェルの単一引用符を安全にエスケープ（' → '"'"'）して node -e に渡している。
            String child = "const fs=require('node:fs');setInterval(()=>fs.appendFileSync('escaped-marker','x'),50)";
            String parent = "const c=require('node:child_process').spawn(process.execPath,[\"-e\","
                    + com.alibaba.fastjson2.JSON.toJSONString(child) + "],{detached:true,stdio:'ignore'});"
                    + "require('node:fs').writeFileSync('escaped-pid',String(c.pid));c.unref();setInterval(()=>{},1000)";
            String command = "node -e '" + parent.replace("'", "'\"'\"'") + "'";
            String call = first.create(FaultGateRig.HARNESS, FaultGateRig.SESSION, "escape",
                    FaultGateRig.shell("escape", command)).object().getString("executionCallId");
            // 【補足】手順 3: 逃げたプロセスの PID と、実際に書き込みが始まったことを待ってから記録する。
            var directory = rig.directory;
            FaultGateRig.await(() -> Files.exists(directory.resolve("escaped-pid")), Boolean.TRUE::equals, "escaped writer pid");
            var escaped = ProcessHandle.of(Long.parseLong(Files.readString(directory.resolve("escaped-pid")))).orElseThrow();
            descendants.add(escaped);
            var worker = first.workers().getFirst();
            descendants.addAll(worker.descendants().toList());
            FaultGateRig.await(() -> Files.exists(directory.resolve("escaped-marker")), Boolean.TRUE::equals, "escaped writer output");
            // 【補足】手順 4: ワーカーだけを強制終了し、続けて Broker の JVM も SIGKILL する（再起動障害の再現）。
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            rig.killBroker(first);
            // 【補足】手順 5: 新しい Broker を起動し、warm（ランタイムの再準備）を繰り返し呼ぶ。
            // 復旧中のフェンシング（fenced）や再調整タイムアウト中は待ち続け、それ以外の最終応答が出るまで待機する。
            var restored = rig.broker("restored", rig.proxy(), FaultGateRig.Provisioner.TRUSTED_LOCAL_PROCESS);
            var warm = FaultGateRig.await(
                    () -> restored.warm(FaultGateRig.HARNESS),
                    reply -> !"runtime_provision_fenced".equals(reply.code())
                            && !"runtime_broker_reconcile_timeout".equals(reply.code()),
                    "original worker loss after recovery fencing");
            // 【補足】期待結果:
            // - warm は runtime_lost を返す（元ワーカーを失ったランタイムを再利用しない）
            // - 実行中だったツール実行記録は ABANDONED（放棄）になる
            // - バインディングに停止の証拠（stop evidence）は付かない＝逃げたプロセスが止まった保証はない
            // - 復旧 Broker は新しいワーカーを作っていない
            // - 逃げたプロセスは生きており、ファイルが成長し続ける → だから物理ピンは維持されねばならない
            assertEquals("runtime_broker_runtime_lost", warm.code(),
                    () -> warm.message() + rig.logs());
            assertEquals(ToolExecutionRecord.State.ABANDONED, rig.execution(call).getState());
            assertNull(rig.activeBinding().getStopEvidence());
            assertTrue(restored.workers().isEmpty());
            assertTrue(escaped.isAlive());
            long before = Files.size(directory.resolve("escaped-marker"));
            FaultGateRig.await(() -> directory.resolve("escaped-marker").toFile().length(), size -> size > before,
                    "escaped writer continues after loss; the physical pin must remain");
        } finally {
            // 【補足】後片付け: 逃げたプロセスを含む子孫をすべて強制終了し、終了を最大 5 秒待つ（他テストへの影響防止）。
            for (ProcessHandle process : descendants) {
                process.destroyForcibly();
            }
            for (ProcessHandle process : descendants) {
                process.onExit().get(5, TimeUnit.SECONDS);
            }
        }
    }
}
