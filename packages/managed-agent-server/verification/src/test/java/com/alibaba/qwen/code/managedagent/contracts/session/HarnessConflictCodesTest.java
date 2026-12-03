package com.alibaba.qwen.code.managedagent.contracts.session;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: HarnessConflictCodes（contracts/session）のテスト。
// ハーネス（エージェント実行側）が返す競合（conflict）エラーの本文から "code" を取り出す bodyCode() と、
// そのコードが「時間をおけば解消する一時的なもの（transient）」かを判定する isTransient() を検証する。
// 呼び出し側はこの判定で再試行するか、失敗として扱うかを決める。
class HarnessConflictCodesTest {
    // 【補足】{"code": "..."} 形式の本文からコードを取り出せることを検証する。
    @Test
    void readsTheCodeFieldFromAFlatErrorBody() {
        assertThat(HarnessConflictCodes.bodyCode("{\"code\":\"hosted_turn_recovery_required\"}"))
                .isEqualTo("hosted_turn_recovery_required");
    }

    // 【補足】コロン前後に空白があっても読めることを検証する。
    @Test
    void toleratesWhitespaceAroundTheColon() {
        assertThat(HarnessConflictCodes.bodyCode("{\"code\": \"hosted_session_closing\"}"))
                .isEqualTo("hosted_session_closing");
    }

    // 【補足】code より前に別のフィールドがあっても、それを飛ばして code を見つけることを検証する。
    @Test
    void skipsAnEarlierNonCodeField() {
        assertThat(HarnessConflictCodes.bodyCode(
                "{\"error\":\"x\",\"code\":\"hosted_turn_recovery_required\"}"))
                .isEqualTo("hosted_turn_recovery_required");
    }

    // 【補足】保存時に途中で切り詰められた（JSON として不完全な）本文からでも code を取り出せることを検証する。
    // 完全な JSON パースに頼らないので、長いエラー本文を切り詰めて保存していても判定できる。
    @Test
    void matchesAStoredBodyTruncatedMidJson() {
        assertThat(HarnessConflictCodes.bodyCode(
                "{\"code\":\"hosted_session_closing\",\"message\":\"a long"))
                .isEqualTo("hosted_session_closing");
    }

    // 【補足】本文が null、または code フィールドが無い場合は null を返す（例外にしない）ことを検証する。
    @Test
    void returnsNullWhenThereIsNoCodeFieldOrBody() {
        assertThat(HarnessConflictCodes.bodyCode(null)).isNull();
        assertThat(HarnessConflictCodes.bodyCode("{\"message\":\"no code\"}")).isNull();
    }

    // 【補足】セッションの終了処理中（closing）や開始処理が混雑中（open_busy）は待てば解消する一時的な競合だが、
    // 後片付けが詰まった状態（teardown_blocked）は待っても解消しないので一時的ではない、と判定されることを検証する。
    @Test
    void suspensionWaitsAreTransientButAWedgedTeardownIsNot() {
        assertThat(HarnessConflictCodes.isTransient("hosted_session_closing")).isTrue();
        assertThat(HarnessConflictCodes.isTransient("hosted_session_open_busy")).isTrue();
        assertThat(HarnessConflictCodes.isTransient("hosted_session_teardown_blocked")).isFalse();
    }
}
