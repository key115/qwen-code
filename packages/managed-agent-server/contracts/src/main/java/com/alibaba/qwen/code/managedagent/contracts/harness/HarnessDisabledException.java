package com.alibaba.qwen.code.managedagent.contracts.harness;

// Signals a Harness disabled by configuration rather than a transient
// failure, so the coordinator can hold the Turn instead of burning its
// retry budget. A type, not a message literal, so the throw site and the
// recognizer cannot drift apart.
//
// 日本語
// Harness が設定で無効なことを表す。
// 一時障害と区別すれば、コーディネーターは再試行枠を
// 使い果たさず Turn を保留できる。送出側と判定側の
// ずれを防ぐため、メッセージの文字列でなく型で表す。
public class HarnessDisabledException extends IllegalStateException {
    public HarnessDisabledException(String message) {
        super(message);
    }
}
