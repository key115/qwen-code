package com.alibaba.qwen.code.daemon;

import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.ReentrantLock;

/** One generation- and epoch-fenced Hosted Harness SSE stream. （プロセスの世代とイベントの epoch の両方を検査する Hosted Harness の SSE ストリーム 1 本。） */
public final class HarnessEventStream implements AutoCloseable {
    private final HostedHarnessClient client;
    private final HarnessSessionRef session;
    private final InputStream input;
    private final SseReader reader;
    private final String eventEpoch;
    private final AtomicBoolean closed = new AtomicBoolean();
    private final AtomicBoolean idleTimedOut = new AtomicBoolean();
    // The park stamp IS the waiting flag: 0 while no consumer is parked,
    // 待機開始時刻そのものを待機フラグとして使う。コンシューマーが待機し
    // otherwise the nanoTime of the park, refreshed by every frame the
    // ていなければ 0、待機中はその開始時の nanoTime を記録し、その間にリーダーが
    // reader pulls while parked. One volatile write publishes both facts,
    // フレームを読むたびに更新する。1 回の volatile 書き込みで両方を公開する
    // so a watchdog tick can never pair a fresh flag with a stale stamp.
    // ため、監視処理が新しい待機フラグと古い時刻を組み合わせて読むことはない。
    private final AtomicLong waitingSince = new AtomicLong();
    // Serializes concurrent next() callers so frames cannot interleave;
    // 同時に呼ばれた next() を直列化してフレームの混在を防ぐ。close() は
    // close() never takes this lock, so a blocked read stays abortable. A
    // このロックを取らないため、ブロック中の読み取りも中断できる。
    // monitor held across the blocking SSE read would pin a virtual thread
    // JDK 21 では SSE のブロッキング読み取りをモニター内で行うと仮想スレッドが
    // to its carrier on JDK 21; a ReentrantLock lets the reader unmount.
    // キャリアを占有するが、ReentrantLock なら待機中に仮想スレッドを外せる。
    private final ReentrantLock cursorLock = new ReentrantLock();
    private volatile ScheduledFuture<?> idleWatchdog;
    private volatile long lastEventId;

    HarnessEventStream(HostedHarnessClient client, HarnessSessionRef session,
            InputStream input, int maximumFrameBytes, long lastEventId,
            String eventEpoch) {
        this.client = client;
        this.session = session;
        this.input = input;
        this.reader = new SseReader(input, maximumFrameBytes,
                () -> waitingSince.updateAndGet(
                        v -> v == 0 ? 0 : System.nanoTime()));
        this.lastEventId = lastEventId;
        this.eventEpoch = eventEpoch;
    }

    public String getEventEpoch() {
        return eventEpoch;
    }

    public long getLastEventId() {
        return lastEventId;
    }

    public DaemonEvent next() {
        if (closed.get()) {
            throw closedFailure();
        }
        cursorLock.lock();
        try {
            // A queued caller re-checks inside the lock: the stream may
            // ロックを待った呼び出し元は、取得後に状態を再確認する。待機中に
            // have been closed (or idle-aborted) while it waited.
            // ストリームが閉じられたか、アイドルタイムアウトで中断された可能性がある。
            if (closed.get()) {
                throw closedFailure();
            }
            // The idle budget measures peer silence while a consumer is
            // アイドル時間に算入するのは、コンシューマーがここで
            // parked here; time between next() calls is not charged. The
            // 待機している間に相手からデータが届かない時間だけ。
            // single waitingSince write publishes the park and its stamp
            // next() の呼び出しの間隔は含めない。waitingSince への 1 回の
            // together, so a watchdog tick either skips (0) or sees this
            // 書き込みで待機状態と時刻を同時に公開するので、
            // fresh stamp — never one stale by the whole pause since the
            // 監視側が読むのは 0（検査を省略）か新しい時刻であり、
            // previous next().
            // 前の next() からの休止時間だけ古い時刻を使うことはない。
            waitingSince.set(System.nanoTime());
            try {
                SseReader.Frame frame = reader.next();
                // A close() that raced this read (a buffered frame, or the
                // close() がこの読み取りと競合した場合は、
                // end of the body) reports the same signal the interrupted
                // バッファー済みフレームや本文末尾を読んだ場合も、
                // read would have raised — one cause, one exception type
                // 中断された読み取りと同じ例外を返す。同一の原因に
                // however it raced — never as an event or the server
                // は競合の順序を問わず同一の例外を使い、イベントの
                // ending the stream. The closed guard's programming-error
                // 受信やサーバー側でのストリーム終了としては扱わない。
                // type stays reserved for a caller that arrives after the
                // 終了済みを検出するガードのプログラミングエラーは、close 後に
                // close (the pre-park guards above).
                // 呼び出した場合だけに使う（上の待機前の検査を参照）。
                if (closed.get()) {
                    if (idleTimedOut.get()) {
                        throw new HostedHarnessStreamIdleException(
                                client.sseIdleTimeout());
                    }
                    throw new DaemonTransportException(
                            "HarnessEventStream is closed");
                }
                if (frame == null) {
                    close();
                    return null;
                }
                DaemonEvent event = DaemonSessionClient.parseEvent(frame);
                Long eventId = event.getId();
                if (eventId != null) {
                    if (eventId <= lastEventId) {
                        throw new DaemonProtocolException(
                                "Hosted Harness SSE event ID moved backward or repeated");
                    }
                    if (eventId != lastEventId + 1) {
                        throw new DaemonProtocolException(
                                "Hosted Harness SSE event ID gap: expected "
                                        + (lastEventId + 1) + " but received "
                                        + eventId);
                    }
                    lastEventId = eventId;
                }
                client.observeEvent(session, event);
                return event;
            } catch (IOException e) {
                if (idleTimedOut.get()) {
                    // The watchdog aborted the stream: the parked consumer
                    // 監視処理がストリームの中断を決めた。監視側の close() が
                    // gets the idle-timeout signal whether or not the
                    // すでに反映されたかどうかを問わず、待機し
                    // watchdog's close() has landed yet.
                    // ていたコンシューマーにはアイドルタイムアウトを通知する。
                    throw new HostedHarnessStreamIdleException(
                            client.sseIdleTimeout(), e);
                }
                if (closed.get()) {
                    // A caller-initiated close() ended the blocked read.
                    // 呼び出し元の close() がブロック中の読み取りを
                    // The parked consumer gets a transport failure; a
                    // 終了させた。待機中のコンシューマーには
                    // caller arriving after the close gets the closed
                    // 通信障害を、close 後に到着した呼び出し元に
                    // guard's signal instead.
                    // は終了済みガードのエラーを返す。
                    throw new DaemonTransportException(
                            "HarnessEventStream is closed", e);
                }
                closeQuietly();
                throw new DaemonTransportException(
                        "Hosted Harness SSE stream failed", e);
            } catch (RuntimeException e) {
                closeQuietly();
                throw e;
            } finally {
                waitingSince.set(0);
            }
        } finally {
            cursorLock.unlock();
        }
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        ScheduledFuture<?> watchdog = idleWatchdog;
        if (watchdog != null) {
            watchdog.cancel(false);
        }
        try {
            input.close();
        } catch (IOException e) {
            throw new DaemonTransportException(
                    "Hosted Harness SSE stream could not be closed", e);
        } finally {
            client.unregisterStream(this);
        }
    }

    void closeQuietly() {
        try {
            close();
        } catch (DaemonException ignored) {
            // Local transport shutdown is best-effort during client close.
            // クライアントを閉じる際、ローカルの通信路の終了は可能な範囲で行う。
        }
    }

    private RuntimeException closedFailure() {
        if (idleTimedOut.get()) {
            return new HostedHarnessStreamIdleException(
                    client.sseIdleTimeout());
        }
        return new IllegalStateException(
                "HarnessEventStream is closed");
    }

    // A tenth of the budget keeps the abort within 10% of the bound, so a
    // 待機上限の 10 分の 1 ごとに検査すると、超過時間を上限の 10% 以内に
    // supervisor can sit just above it; the floor bounds the single
    // 抑えられ、監督側のタイムアウトをその少し上に設定できる。下限も設け、上限が
    // scheduler thread's wake rate when the budget is short.
    // 短いときに単一のスケジューラースレッドを頻繁に起こしすぎないようにする。
    static long idleWatchdogIntervalMillis(long idleMillis) {
        return Math.max(100L, idleMillis / 10L);
    }

    void startIdleWatchdog() {
        if (client.sseIdleTimeout().isZero()) {
            // Builder.sseIdleTimeout(Duration.ZERO): the caller owns the
            // Builder.sseIdleTimeout(Duration.ZERO) では呼び出し元が
            // deadline, so no watchdog is scheduled.
            // 期限を管理するため、監視処理をスケジュールしない。
            return;
        }
        if (!client.advertisesEventKeepalive()) {
            // A Harness without keepalive comments stays silent through
            // keepalive コメントを送らない Harness は、正常な Turn でも
            // every quiet phase of a healthy Turn, so a bound would abort
            // イベントのない間は無通信になる。待機上限を設けると
            // those streams: the read stays unbounded, and only a close
            // 正常なストリームを中断してしまうので、keepalive 導入前と
            // ends it, as before the keepalive.
            // 同じく読み取りは無期限とし、明示的な close でだけ終了する。
            return;
        }
        long idleMillis = HostedHarnessClient.saturatedMillis(
                client.sseIdleTimeout());
        long intervalMillis = idleWatchdogIntervalMillis(idleMillis);
        long idleNanos = TimeUnit.MILLISECONDS.toNanos(idleMillis);
        try {
            idleWatchdog = client.scheduler().scheduleAtFixedRate(() -> {
                if (closed.get()) {
                    ScheduledFuture<?> watchdog = idleWatchdog;
                    if (watchdog != null) {
                        watchdog.cancel(false);
                    }
                    return;
                }
                // Only a consumer parked in next() is waiting on the peer;
                // 相手からの入力を待っているのは next() で待機中のコンシューマーだけ。
                // a stream nobody is pulling stays open until close().
                // 誰も読み取りを要求していないストリームは close() まで開いたままにする。
                long since = waitingSince.get();
                if (since == 0) {
                    return;
                }
                if (System.nanoTime() - since >= idleNanos
                        && idleTimedOut.compareAndSet(false, true)) {
                    // Closes the raw input without any stream monitor, so
                    // ストリームのモニターを取らずに入力元を
                    // the single-thread scheduler never blocks behind the
                    // 直接閉じる。これにより単一スレッドの
                    // reader.
                    // スケジューラーがリーダーの後ろでブロックしない。
                    closeQuietly();
                }
            }, intervalMillis, intervalMillis, TimeUnit.MILLISECONDS);
        } catch (RejectedExecutionException e) {
            // A racing client.close() already shut the scheduler down: map
            // 競合した client.close() がスケジューラーをすでに
            // the local rejection the way send() does, and drop the
            // 停止した。ローカルの拒否を send() と同じ例外に変換し、
            // registration streamEvents just added so the unarmed stream
            // streamEvents が追加した登録を取り除く。監視を開始できなか
            // is not stranded in the client's set.
            // ったストリームをクライアントの集合に残さないためである。
            client.unregisterStream(this);
            throw new DaemonTransportException(
                    "Hosted Harness SSE idle watchdog could not be scheduled",
                    e);
        }
    }
}
