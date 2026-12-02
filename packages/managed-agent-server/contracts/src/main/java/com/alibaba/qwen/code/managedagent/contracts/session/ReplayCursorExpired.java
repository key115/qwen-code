package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;

import java.util.Map;

/**
 * A replay cursor below the durable floor requires reloading the live message
 * projection. JSON reads answer with {@code 409 cursor_expired}; streams send
 * one resync frame. A rebuilding projection can temporarily require a retry.
 *
 * 日本語
 * 再生カーソルが永続化された下限より前なら、稼働中のメッセージ投影を読み直す必要がある。JSON 読み取りは
 * {@code 409 cursor_expired} を返し、ストリームは再同期フレームを 1 件送る。投影の再構築中は一時的に再試行が必要なことがある。
 */
public final class ReplayCursorExpired extends ManagedAgentException {
    private final transient ReplayWindow window;

    public ReplayCursorExpired(ReplayWindow window) {
        super(409, "cursor_expired",
                "The replay cursor is older than the replay floor.",
                Map.of("replay_floor_sequence", window.floorSequence(),
                        "snapshot_through_sequence",
                        window.snapshotThroughSequence()));
        this.window = window;
    }

    public ReplayWindow window() {
        return window;
    }
}
