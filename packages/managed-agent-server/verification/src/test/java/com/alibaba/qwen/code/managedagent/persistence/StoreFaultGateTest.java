package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 障害注入用のテスト部品 StoreFaultGate 自体のテスト。
// StoreFaultGate は「Hook（ユーザー定義のフック）や MCP の記録の状態遷移のうち、指定した 1 段階（Phase）だけ」を失敗させる仕掛けで、
// - arm(): コミット前（inspect）に例外を投げ、コミット全体をロールバックさせる通常モード
// - armAck(): コミット後（afterApply）に例外を投げ、「保存は成功したが応答が失われた」状況を作る ack 喪失モード
// を持つ。ここでは各フェーズが「狙った記録だけ」に反応し、関係ない記録（__plan__ マーカーや別イベント）は素通りさせることを確認する。
// 狙いを外すと、障害注入テストが意図しない段階で失敗し、検証したい復旧経路を通らなくなるため。
// INSTANCE は全テスト共有のシングルトンなので、@AfterEach で必ず clear() して他のテストへ状態を持ち越さない。
class StoreFaultGateTest {
    // 【補足】hook_execution（フック実行記録 r1）がコミットされたことを表すジャーナルイベント。
    private static final byte[] EVENT = ("{\"managedSession\":{\"kind\":\"domain.committed\","
            + "\"payload\":{\"domain\":\"hook_execution\",\"recordRef\":{\"resourceId\":\"r1\"}}}}")
            .getBytes(StandardCharsets.UTF_8);
    // 【補足】hook_registration（フック登録記録 r2）がコミットされたことを表すジャーナルイベント。
    private static final byte[] REGISTRATION_EVENT = ("{\"managedSession\":{\"kind\":"
            + "\"domain.committed\",\"payload\":{\"domain\":\"hook_registration\","
            + "\"recordRef\":{\"resourceId\":\"r2\"}}}}")
            .getBytes(StandardCharsets.UTF_8);

    @AfterEach
    void clear() {
        StoreFaultGate.INSTANCE.clear();
    }

    // 【補足】HOOK_INTENT フェーズは、フック計画全体を表す特別な記録（hookId "__plan__"）には反応しない（試行回数 0）。
    @Test
    void hookIntentPhaseSkipsThePlanMarker() {
        StoreFaultGate.INSTANCE.arm(StoreFaultGate.Phase.HOOK_INTENT, null);
        StoreFaultGate.INSTANCE.inspect(EVENT, record("__plan__", "intent"));
        assertThat(StoreFaultGate.INSTANCE.attempts()).isZero();
    }

    // 【補足】通常のフック実行記録（"pre"）が intent 段階なら例外を投げ、試行回数が 1 になる。
    @Test
    void hookIntentPhaseRejectsTheHookExecution() {
        StoreFaultGate.INSTANCE.arm(StoreFaultGate.Phase.HOOK_INTENT, null);
        assertThatThrownBy(() -> StoreFaultGate.INSTANCE.inspect(
                EVENT, record("pre", "intent")))
                .isInstanceOf(IllegalStateException.class);
        assertThat(StoreFaultGate.INSTANCE.attempts()).isEqualTo(1);
    }

    // 【補足】HOOK_DISPATCH_STARTED も __plan__ マーカーには反応しない。
    @Test
    void hookDispatchPhaseSkipsThePlanMarker() {
        StoreFaultGate.INSTANCE.arm(
                StoreFaultGate.Phase.HOOK_DISPATCH_STARTED, null);
        StoreFaultGate.INSTANCE.inspect(
                EVENT, record("__plan__", "dispatch_started"));
        assertThat(StoreFaultGate.INSTANCE.attempts()).isZero();
    }

    // 【補足】通常のフック実行記録が dispatch_started 段階なら例外を投げる。
    @Test
    void hookDispatchPhaseRejectsTheHookExecution() {
        StoreFaultGate.INSTANCE.arm(
                StoreFaultGate.Phase.HOOK_DISPATCH_STARTED, null);
        assertThatThrownBy(() -> StoreFaultGate.INSTANCE.inspect(
                EVENT, record("pre", "dispatch_started")))
                .isInstanceOf(IllegalStateException.class);
        assertThat(StoreFaultGate.INSTANCE.attempts()).isEqualTo(1);
    }

    // 【補足】HOOK_PLAN_SETTLED は PreToolUse の計画マーカーだけを狙うので、SessionStart の計画マーカーは素通りさせる。
    @Test
    void hookPlanSettledPhaseSkipsAnotherEventsMarker() {
        StoreFaultGate.INSTANCE.arm(
                StoreFaultGate.Phase.HOOK_PLAN_SETTLED, null);
        StoreFaultGate.INSTANCE.inspect(
                EVENT, record("__plan__", "settled", "SessionStart"));
        assertThat(StoreFaultGate.INSTANCE.attempts()).isZero();
    }

    // 【補足】PreToolUse の計画マーカーが settled になったときに例外を投げる。
    @Test
    void hookPlanSettledPhaseRejectsThePreToolUseMarker() {
        StoreFaultGate.INSTANCE.arm(
                StoreFaultGate.Phase.HOOK_PLAN_SETTLED, null);
        assertThatThrownBy(() -> StoreFaultGate.INSTANCE.inspect(
                EVENT, record("__plan__", "settled", "PreToolUse")))
                .isInstanceOf(IllegalStateException.class);
        assertThat(StoreFaultGate.INSTANCE.attempts()).isEqualTo(1);
    }

    // 【補足】ack 喪失モードでは、コミット前の inspect では何もせず、コミット後の afterApply で "Store ack lost" 例外を投げる。
    @Test
    void ackModeSkipsThePreCommitHookAndThrowsInAfterApply() {
        StoreFaultGate.INSTANCE.armAck(
                StoreFaultGate.Phase.HOOK_SETTLED, null);
        StoreFaultGate.INSTANCE.inspect(EVENT, record("pre", "settled"));
        assertThat(StoreFaultGate.INSTANCE.attempts()).isZero();
        assertThatThrownBy(() -> StoreFaultGate.INSTANCE.afterApply(
                EVENT, record("pre", "settled")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Store ack lost");
        assertThat(StoreFaultGate.INSTANCE.attempts()).isEqualTo(1);
    }

    // 【補足】ack 喪失モードでも __plan__ マーカー（SessionStart）には反応しない。
    @Test
    void ackModeLeavesThePlanMarkerAlone() {
        StoreFaultGate.INSTANCE.armAck(
                StoreFaultGate.Phase.HOOK_PLAN_SETTLED, null);
        StoreFaultGate.INSTANCE.afterApply(
                EVENT, record("__plan__", "settled", "SessionStart"));
        assertThat(StoreFaultGate.INSTANCE.attempts()).isZero();
    }

    // 【補足】HOOK_REGISTRATION_SETTLED の ack 喪失モードは、登録が admitted（受付）段階のコミットには反応しない。
    @Test
    void registrationAckModeSkipsTheAdmissionCommit() {
        StoreFaultGate.INSTANCE.armAck(
                StoreFaultGate.Phase.HOOK_REGISTRATION_SETTLED, null);
        StoreFaultGate.INSTANCE.inspect(
                REGISTRATION_EVENT, registration("admitted"));
        // `inspect` skips matching while ack mode is armed, so the phase
        // predicate is only exercised through `afterApply`.
        // 確認応答モードを設定している間は inspect が照合を省略するため、段階の条件判定を行うのは
        // afterApply 経由だけである。
        StoreFaultGate.INSTANCE.afterApply(
                REGISTRATION_EVENT, registration("admitted"));
        assertThat(StoreFaultGate.INSTANCE.attempts()).isZero();
    }

    // 【補足】登録が settled 段階のコミットでは、コミット後に "Store ack lost" を投げる。
    @Test
    void registrationAckModeThrowsAfterTheSettleLands() {
        StoreFaultGate.INSTANCE.armAck(
                StoreFaultGate.Phase.HOOK_REGISTRATION_SETTLED, null);
        StoreFaultGate.INSTANCE.inspect(
                REGISTRATION_EVENT, registration("settled"));
        assertThat(StoreFaultGate.INSTANCE.attempts()).isZero();
        assertThatThrownBy(() -> StoreFaultGate.INSTANCE.afterApply(
                REGISTRATION_EVENT, registration("settled")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Store ack lost");
        assertThat(StoreFaultGate.INSTANCE.attempts()).isEqualTo(1);
    }

    // 【補足】リソース ID を受け取り、指定状態のフック登録記録（JSON）を返す関数を作る。
    // inspect/afterApply はイベント中の recordRef から記録本体を引くため、その読み出し関数をテスト側で差し替えている。
    private static Function<String, StoredResource> registration(
            String state) {
        byte[] bytes = ("{\"registrationId\":\"occ-2\",\"catalogId\":\"fg13-hooks\","
                + "\"catalogRevision\":1,\"run\":{\"state\":\"" + state
                + "\",\"execution\":null}}")
                .getBytes(StandardCharsets.UTF_8);
        return id -> new StoredResource(id, "managed-hook-registration", 1,
                bytes.length, "sha256:x", bytes);
    }

    // 【補足】イベント名を PreToolUse に固定した版。
    private static Function<String, StoredResource> record(
            String hookId, String execution) {
        return record(hookId, execution, "PreToolUse");
    }

    // 【補足】フック実行記録（hookId・イベント名・実行段階 execution を指定）を返す関数を作る。
    private static Function<String, StoredResource> record(
            String hookId, String execution, String eventName) {
        byte[] bytes = ("{\"hookExecutionId\":\"occ-1\",\"hookId\":\""
                + hookId + "\",\"eventName\":\"" + eventName
                + "\",\"run\":{\"execution\":\"" + execution + "\"}}")
                .getBytes(StandardCharsets.UTF_8);
        return id -> new StoredResource(id, "managed-hook-execution", 1,
                bytes.length, "sha256:x", bytes);
    }
}
