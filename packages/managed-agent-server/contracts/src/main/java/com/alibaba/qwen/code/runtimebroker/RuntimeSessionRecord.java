package com.alibaba.qwen.code.runtimebroker;

import java.time.Instant;

// 【補足】このファイルの役割: 論理的な Runtime Session 1 件の、DB に永続化される識別情報とライフサイクル状態。
// RuntimeSessionRepository で保存・検索され、runtime-broker の RuntimeBrokerService が状態遷移させる。
// - bindingId / runtimeGeneration: どの Runtime 割り当て（RuntimeBindingRecord）の何世代目に乗っているか
// - version: 楽観的ロック用のバージョン番号（compareAndSet で使う）
// - lastActiveAt: 最終アクティブ時刻（保持期間掃除 RuntimeRetention の判定などに使う）
// 不変オブジェクトなので、状態変更は withState()/withVersion() で新しいインスタンスを作って行う。

/** Durable identity and lifecycle for one logical Runtime Session. （論理的な Runtime Session 1 件の、永続的な識別情報とライフサイクル） */
public final class RuntimeSessionRecord {
    // 【補足】状態遷移: ACQUIRING（Runtime 確保中）→ READY（利用可能）→ RELEASING（解放中）→ RELEASED（解放済み）。
    // 途中で失敗すると FAILED。RELEASED と FAILED は終端状態。
    public enum State {
        ACQUIRING,
        READY,
        RELEASING,
        RELEASED,
        FAILED
    }

    private final RuntimeSession session;
    private final String bindingId;
    private final long runtimeGeneration;
    private final State state;
    private final long version;
    private final Instant lastActiveAt;

    public RuntimeSessionRecord(RuntimeSession session, String bindingId,
            long runtimeGeneration, State state, long version,
            Instant lastActiveAt) {
        if (session == null) {
            throw new IllegalArgumentException("session is required");
        }
        this.bindingId = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (runtimeGeneration <= 0) {
            throw new IllegalArgumentException(
                    "runtimeGeneration must be positive");
        }
        if (state == null) {
            throw new IllegalArgumentException("state is required");
        }
        if (version < 0) {
            throw new IllegalArgumentException("version must be non-negative");
        }
        if (lastActiveAt == null) {
            throw new IllegalArgumentException("lastActiveAt is required");
        }
        this.session = session;
        this.runtimeGeneration = runtimeGeneration;
        this.state = state;
        this.version = version;
        this.lastActiveAt = lastActiveAt;
    }

    public RuntimeSession getSession() {
        return session;
    }

    public String getRuntimeSessionId() {
        return session.getRuntimeSessionId();
    }

    public String getBindingId() {
        return bindingId;
    }

    public long getRuntimeGeneration() {
        return runtimeGeneration;
    }

    public State getState() {
        return state;
    }

    public long getVersion() {
        return version;
    }

    public Instant getLastActiveAt() {
        return lastActiveAt;
    }

    // 【補足】終端状態（RELEASED / FAILED）でなければアクティブ。
    public boolean isActive() {
        return state != State.RELEASED && state != State.FAILED;
    }

    // 【補足】新たにツール実行等で使ってよい状態か（確保中または準備完了）。解放中は不可。
    public boolean isAcquirable() {
        return state == State.ACQUIRING || state == State.READY;
    }

    public RuntimeSessionRecord withState(State nextState,
            Instant activeAt) {
        return new RuntimeSessionRecord(session, bindingId,
                runtimeGeneration, nextState, version, activeAt);
    }

    public RuntimeSessionRecord withVersion(long nextVersion) {
        return new RuntimeSessionRecord(session, bindingId,
                runtimeGeneration, state, nextVersion, lastActiveAt);
    }

    // 【補足】状態・バージョン・時刻を除いた「同じセッションか」の比較。
    // バインディング・世代・Harness Session ID・Runtime Session ID・ターン種別・スコープがすべて一致すれば true。
    public boolean sameIdentity(RuntimeSessionRecord other) {
        if (other == null || !bindingId.equals(other.bindingId)
                || runtimeGeneration != other.runtimeGeneration) {
            return false;
        }
        RuntimeSession candidate = other.session;
        return session.getHarnessSessionId().equals(
                candidate.getHarnessSessionId())
                && session.getRuntimeSessionId().equals(
                        candidate.getRuntimeSessionId())
                && session.getTurnKind().equals(candidate.getTurnKind())
                && session.getScope().equals(candidate.getScope());
    }
}
