package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.QueuedRequest;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.RegisterOutcome;

import java.util.List;

/**
 * Durable relay state for client filesystem registrations. One binding per
 * Session; re-registration advances the generation so stale browser or
 * Runtime connections can be fenced. Request rows are a bounded TTL queue,
 * not journal records.
 *
 * 日本語
 * クライアントファイルシステムの登録に使う永続的な中継状態。Session ごとに紐付けは 1 つ。再登録で世代を進め、
 * 古いブラウザーまたは Runtime の接続を無効化できるようにする。要求行は TTL と件数上限があるキューに置き、ジャーナルには記録しない。
 */
public interface ClientFilesRelay {
    default Binding register(String tenantId, String sessionId, String actorId, String serverId,
            String tokenHash, long expiresAt, long now, String connectionId) {
        return registerCapturingPrevious(tenantId, sessionId, actorId, serverId, tokenHash,
                expiresAt, now, connectionId).binding();
    }

    /**
     * Registers atomically and also returns the binding this attempt replaced
     * (null for a first registration), so a refused dispatch can compensate
     * against the exact snapshot it replaced rather than one read earlier
     * outside the lock, which a concurrent registration may have changed.
     *
     * 日本語
     * アトミックに登録し、この試行で置き換えた紐付けも返す（初回登録は null）。ディスパッチが拒否された場合、
     * ロック外で先に取得した値は並行登録で変わりうるので、実際に置き換えた時点のスナップショットを使って補償できる。
     */
    RegisterOutcome registerCapturingPrevious(String tenantId, String sessionId, String actorId,
            String serverId, String tokenHash, long expiresAt, long now, String connectionId);

    /**
     * Compensates a refused re-registration by re-activating the previous
     * credential, but only while the failed attempt still owns the active
     * binding (a newer registration or an unregister already committed makes
     * this a no-op). It rewinds to the generation the previous client's
     * downlink was opened with so that client keeps draining; settlement is
     * fenced on the connection identity so a reused generation cannot let an
     * old response settle a new connection's request. Returns whether the
     * compensation was applied.
     *
     * 日本語
     * 再登録が拒否されたとき、失敗した試行がまだ有効な紐付けを所有している場合だけ、以前の資格情報を再有効化する。
     * 新しい登録や登録解除がすでに確定していれば何もしない。以前のクライアントが受信用接続を開いた世代に戻して処理を続行できるようにする。
     * 確定時は接続 ID も検査し、世代を再利用しても古い応答で新しい接続の要求を確定できないようにする。実際に補償したかを返す。
     */
    boolean restore(String tenantId, String sessionId, long failedGeneration, Binding previous,
            long now);

    Binding find(String tenantId, String sessionId);

    /** The internal MCP leg knows only the Session; the credential fences it. （内部の MCP 経路で明示的に分かるのは Session だけ。資格情報で有効な接続を区別する。） */
    Binding findBySession(String sessionId);

    boolean close(String tenantId, String sessionId, long expectedGeneration, long now);

    void enqueue(String tenantId, String sessionId, long generation, String requestId,
            String payloadJson, long expiresAt, long now);

    /**
     * Atomically admits a request only while the live queue is below the depth
     * bound. The binding row is locked so concurrent admissions serialize their
     * count-then-insert; without the lock each caller reads the same count and
     * they all insert, over-admitting the bound. Returns false when full.
     *
     * 日本語
     * 有効なキューが深さの上限に達していない場合だけ、要求をアトミックに受理する。紐付け行のロックで並行する件数確認と
     * 挿入を直列化する。ロックがないとすべての呼び出し元が同じ件数を読み、全員が挿入して上限を超える。満杯なら false。
     */
    boolean enqueueBounded(String tenantId, String sessionId, long generation, String requestId,
            String payloadJson, long expiresAt, long now, int queueDepth);

    int queuedCount(String tenantId, String sessionId, long generation, long now);

    List<QueuedRequest> queued(String tenantId, String sessionId, long generation, int limit,
            long now);

    QueuedRequest request(String tenantId, String sessionId, long generation, String requestId);

    boolean answer(String tenantId, String sessionId, long generation, String connectionId,
            String requestId, String responseJson, long now);

    boolean fail(String tenantId, String sessionId, long generation, String connectionId,
            String requestId, String errorCode, long now);

    int failQueued(String tenantId, String sessionId, long generation, String errorCode, long now);

    int expireBefore(long now, int limit);

    /**
     * Closes active bindings whose deadline has passed; returns the bindings it
     * actually closed so the caller can tear down each harness catalog.
     *
     * 日本語
     * 期限を過ぎた有効な紐付けを閉じる。呼び出し元が該当する Harness のカタログを片付けられるように、実際に閉じた紐付けを返す。
     */
    List<Binding> closeExpiredBindings(long now, int limit);

    /** Deletes settled request rows older than the retention cutoff. （保持期限を経過した確定済みの要求行を削除する。） */
    int deleteSettledBefore(long cutoff, int limit);
}
