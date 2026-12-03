package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

/**
 * The hold-row families. A hold row is a ledger row admitted beside a start
 * execution — never dispatched, non-terminal for the physical work's life —
 * and the family names its maintenance protocol kinds: the background Shell
 * rides {@code shell-status}/{@code shell-terminate}, the Monitor watch rides
 * {@code monitor-status}/{@code monitor-stop}, and the user terminal rides
 * {@code terminal-status}/{@code terminal-terminate}. All families hold their
 * Runtime Session identically; only the control kinds differ.
 *
 * 日本語
 * hold 行のファミリー。hold 行とは、開始用の実行（start execution）と並んで台帳（ledger）に受け付けられる行で、
 * 送出（dispatch）されることはなく、物理的な作業が続いている間は終端状態にならない。ファミリーはその保守プロトコルの
 * kind 名を決める。バックグラウンド Shell は {@code shell-status}/{@code shell-terminate}、
 * Monitor の監視は {@code monitor-status}/{@code monitor-stop}、ユーザーターミナルは
 * {@code terminal-status}/{@code terminal-terminate} を使う。どのファミリーも Runtime Session を同じ方法で保持し、
 * 違うのは制御 kind だけである。
 *
 * 【補足】hold 行があることで「バックグラウンドプロセスが生きている間は Runtime Session を解放しない」ことが保証される。
 * dispatchMode はツール実行記録（ToolExecutionRecord）の reference に入っている文字列で、そこから所属ファミリーを逆引きする。
 */
public enum ManagedHoldFamily {
    SHELL("background_v3_process", "shell-status", "shell-terminate"),
    MONITOR("background_v3_monitor", "monitor-status", "monitor-stop"),
    TERMINAL("web_terminal_process", "terminal-status", "terminal-terminate");

    private final String dispatchMode;
    private final String statusKind;
    private final String stopKind;

    ManagedHoldFamily(String dispatchMode, String statusKind,
            String stopKind) {
        this.dispatchMode = dispatchMode;
        this.statusKind = statusKind;
        this.stopKind = stopKind;
    }

    public String dispatchMode() {
        return dispatchMode;
    }

    public String statusKind() {
        return statusKind;
    }

    public String stopKind() {
        return stopKind;
    }

    /** The family a row belongs to, or null for any other dispatch mode. （行が属するファミリー。他の dispatch mode なら null。） */
    public static ManagedHoldFamily of(ToolExecutionRecord row) {
        return ofDispatchMode(row.getReference().get("dispatchMode"));
    }

    public static ManagedHoldFamily ofDispatchMode(Object dispatchMode) {
        for (ManagedHoldFamily family : values()) {
            if (family.dispatchMode.equals(dispatchMode)) {
                return family;
            }
        }
        return null;
    }
}
