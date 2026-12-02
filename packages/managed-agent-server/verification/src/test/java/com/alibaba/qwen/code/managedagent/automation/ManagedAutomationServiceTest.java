package com.alibaba.qwen.code.managedagent.automation;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.HttpStatus;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ManagedAutomationServiceTest {
    // A dead writer's lease lapses on its own. A 409 would tell the caller
    // the conflict is final, so the public route crosses it as the
    // retryable 503 the channel routes already answer. The inputs are a
    // fixed list rather than the production set, so dropping a member from
    // that set fails this test.
    // 止まった書き込み元のリースは自然に失効する。409 は競合が確定的だと伝えてしまうので、公開ルート
    // ではチャネルルートと同じく再試行可能な 503 に変換する。本番の集合とは独立した固定リストを入力に
    // 使い、本番の集合から要素を落とした場合にテストが失敗するようにする。
    @ParameterizedTest
    @ValueSource(strings = {"managed_session_writer_conflict",
            "workspace_busy", "workspace_unavailable",
            "hosted_session_closing", "hosted_session_open_busy"})
    void crossesASelfHealingHarnessConflictAsRetryable(String code) {
        ManagedAgentException conflict = ManagedAutomationService
                .translate(refusal(409, code));
        assertThat(conflict.getStatus())
                .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
        assertThat(conflict.getCode()).isEqualTo(code);
    }

    // A refusal a retry cannot change keeps its class.
    // 再試行で結果が変わらない拒否は元の分類を維持する。
    @Test
    void keepsADeterministicHarnessConflictAsConflict() {
        ManagedAgentException conflict = ManagedAutomationService.translate(
                refusal(409, "hosted_automations_unavailable"));
        assertThat(conflict.getStatus()).isEqualTo(409);
        assertThat(conflict.getCode())
                .isEqualTo("hosted_automations_unavailable");
    }

    // A recovery block can lift, but a cleanup block may never: the route
    // does not promise a retry for this code.
    // 復旧によるブロックは解除され得るが、クリーンアップのブロックは永久に続く場合がある。
    // このコードについてルートは再試行可能とは約束しない。
    @Test
    void keepsHostedSessionBlockedAsConflict() {
        ManagedAgentException conflict = ManagedAutomationService.translate(
                refusal(409, "hosted_session_blocked"));
        assertThat(conflict.getStatus()).isEqualTo(409);
        assertThat(conflict.getCode()).isEqualTo("hosted_session_blocked");
    }

    // A wedged teardown only an operator reconciles is a refusal, not a
    // wait: the route keeps it a conflict under its own code.
    // オペレーターの照合が必要な終了処理の停滞は、待機ではなく拒否である。ルートは固有のコードを持つ
    // 競合として返す。
    @Test
    void keepsHostedSessionTeardownBlockedAsConflict() {
        ManagedAgentException conflict = ManagedAutomationService.translate(
                refusal(409, "hosted_session_teardown_blocked"));
        assertThat(conflict.getStatus()).isEqualTo(409);
        assertThat(conflict.getCode())
                .isEqualTo("hosted_session_teardown_blocked");
    }

    // A 409 whose body names no code is not a self-healing conflict.
    // 本文にコードのない 409 は、自然に回復する競合とは扱わない。
    @Test
    void keepsACodeLessHarnessConflictAsConflict() {
        HarnessHttpFailure error = mock(HarnessHttpFailure.class);
        when(error.getStatusCode()).thenReturn(409);
        when(error.getResponseBody()).thenReturn(null);
        ManagedAgentException conflict = ManagedAutomationService.translate(error);
        assertThat(conflict.getStatus()).isEqualTo(409);
        assertThat(conflict.getCode()).isEqualTo("automation_operation_failed");
    }

    private static HarnessHttpFailure refusal(int status, String code) {
        HarnessHttpFailure error = mock(HarnessHttpFailure.class);
        when(error.getStatusCode()).thenReturn(status);
        when(error.getResponseBody()).thenReturn(
                "{\"error\":\"" + code + "\",\"code\":\"" + code + "\"}");
        return error;
    }
}
