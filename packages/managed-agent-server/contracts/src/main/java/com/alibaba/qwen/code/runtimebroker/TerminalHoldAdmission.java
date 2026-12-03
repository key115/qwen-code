package com.alibaba.qwen.code.runtimebroker;

// 【補足】このファイルの役割: ターミナル（PTY）接続時に「hold（保持レコード）」を確保した結果を表す。
// hold は Runtime が勝手に回収・停止されないよう押さえておくための ToolExecutionRecord。
// runtime-broker の service/TerminalHolds.java や RuntimeBrokerService.java が生成し、
// server の api/TerminalRelayHandler.java（WebSocket ターミナル中継）が受け取る。
// Java 16+ の record 構文なので、フィールド・コンストラクタ・アクセサ（hold(), created()）が自動生成される。

/**
 * The outcome of admitting a terminal hold. {@code created} distinguishes a
 * hold this attach newly admitted from one a reconnect reused: only a newly
 * created hold may be discharged when the worker attach fails, because a
 * reused hold still protects a live PTY that this attempt did not start.
 *
 * 日本語
 * ターミナル hold を受け入れた（admit）結果。{@code created} は、この接続（attach）で新しく
 * 作った hold か、再接続（reconnect）で既存のものを再利用した hold かを区別する。
 * ワーカーへの接続に失敗したとき解放（discharge）してよいのは新規作成した hold だけ。
 * 再利用した hold は、今回の試行が起動したのではない生きた PTY をまだ保護しているからである。
 */
public record TerminalHoldAdmission(ToolExecutionRecord hold, boolean created) {
}
