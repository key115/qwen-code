package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.NavigableMap;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;

@Component
public class SessionEventHub {
    // Events kept per Session; a subscriber further behind reads the store.
    // Session ごとに保持するイベント数。それより遅れている購読者はストアから読む。
    static final int CAPACITY = 512;
    private final Map<SessionKey, SessionBuffer> buffers =
            new ConcurrentHashMap<>();

    public void publish(List<EventRecord> events) {
        if (events.isEmpty()) {
            return;
        }
        EventRecord first = events.get(0);
        SessionBuffer buffer = buffers.get(new SessionKey(first.tenantId(),
                first.sessionId()));
        if (buffer != null) {
            buffer.publish(events);
        }
    }

    /** The Sessions with a subscriber on this instance. （このインスタンスに購読者がいる Session の集合。） */
    public Set<SessionKey> subscribedSessions() {
        return Set.copyOf(buffers.keySet());
    }

    /**
     * Tells this instance's subscribers that the store holds events through
     * {@code lastSequence}, for commits made by another instance. Subscribers
     * re-read the store once; a tail this hub already holds is ignored.
     *
     * 他インスタンスのコミットにより、ストアに lastSequence までのイベントがあると、このインスタンス
     * の購読者へ知らせる。購読者はストアを1回読み直し、ハブがすでに保持している末尾なら通知を無視
     * する。
     */
    public void notifyCommitted(SessionKey key, long lastSequence) {
        SessionBuffer buffer = buffers.get(key);
        if (buffer != null) {
            buffer.notifyCommitted(lastSequence);
        }
    }

    public Subscription subscribe(String tenantId, String sessionId) {
        SessionKey key = new SessionKey(tenantId, sessionId);
        SessionBuffer buffer = buffers.compute(key, (ignored, current) -> {
            SessionBuffer result = current == null
                    ? new SessionBuffer() : current;
            result.retain();
            return result;
        });
        return new Subscription(key, buffer);
    }

    /**
     * Events the buffer can serve after a cursor. {@code overflowed} means
     * the buffer cannot serve it, because events fell out of the buffer or
     * another instance committed events it never received, so the
     * subscriber reads the store instead.
     *
     * カーソルより後でバッファが返せるイベント。overflowed は古いイベントがバッファから押し出され
     * たか、受信していないイベントを他インスタンスがコミットしたため、ここから提供できないことを
     * 示す。この場合は購読者がストアを読む。
     */
    public record Delivery(List<EventRecord> events, boolean overflowed) {
    }

    public final class Subscription implements AutoCloseable {
        private final SessionKey key;
        private final SessionBuffer buffer;
        private boolean closed;
        // Guarded by the buffer's lock.
        // バッファのロックで保護する。
        private long noticesSeen;

        private Subscription(SessionKey key, SessionBuffer buffer) {
            this.key = key;
            this.buffer = buffer;
            this.noticesSeen = buffer.notices();
        }

        public Delivery await(long afterSequence, Duration timeout)
                throws InterruptedException {
            if (closed) {
                return new Delivery(List.of(), false);
            }
            return buffer.await(this, afterSequence, timeout);
        }

        @Override
        public void close() {
            if (closed) {
                return;
            }
            closed = true;
            buffers.computeIfPresent(key, (ignored, current) ->
                    current == buffer && current.release() ? null : current);
        }
    }

    private static final class SessionBuffer {
        // Object.wait pins a virtual-thread carrier on JDK 21 (compensated
        // only up to the scheduler maxPoolSize); a Condition parks instead.
        // JDK 21 の Object.wait は仮想スレッドのキャリアを占有し、補償もスケジューラーの maxPoolSize
        // が上限となる。Condition ならスレッドをパークする。
        private final ReentrantLock lock = new ReentrantLock();
        private final Condition changed = lock.newCondition();
        private final NavigableMap<Long, EventRecord> events =
                new TreeMap<>();
        private int references;
        private long droppedThrough;
        // Counts store notices, so one arriving while a subscriber is not
        // waiting is still seen by its next await.
        // ストア通知を数える。購読者が待機していない間に届いた通知も、次の await で検出できる。
        private long notices;

        void retain() {
            lock.lock();
            try {
                references++;
            } finally {
                lock.unlock();
            }
        }

        boolean release() {
            lock.lock();
            try {
                references--;
                return references == 0;
            } finally {
                lock.unlock();
            }
        }

        long notices() {
            lock.lock();
            try {
                return notices;
            } finally {
                lock.unlock();
            }
        }

        void publish(List<EventRecord> committed) {
            lock.lock();
            try {
                publishLocked(committed);
                changed.signalAll();
            } finally {
                lock.unlock();
            }
        }

        void notifyCommitted(long lastSequence) {
            lock.lock();
            try {
                if (!events.isEmpty() && events.lastKey() >= lastSequence) {
                    return;
                }
                notices++;
                changed.signalAll();
            } finally {
                lock.unlock();
            }
        }

        private void publishLocked(List<EventRecord> committed) {
            for (EventRecord event : committed) {
                events.put(event.sequence(), event);
                if (events.size() > CAPACITY) {
                    droppedThrough = events.pollFirstEntry().getKey();
                }
            }
        }

        Delivery await(Subscription subscription, long afterSequence,
                Duration timeout) throws InterruptedException {
            lock.lock();
            try {
                if (!hasAfter(afterSequence)
                        && subscription.noticesSeen == notices) {
                    changed.awaitNanos(Math.max(1, timeout.toNanos()));
                }
                if (subscription.noticesSeen != notices) {
                    subscription.noticesSeen = notices;
                    return new Delivery(List.of(), true);
                }
                return deliver(afterSequence);
            } finally {
                lock.unlock();
            }
        }

        private Delivery deliver(long afterSequence) {
            boolean overflowed = afterSequence < droppedThrough;
            List<EventRecord> available = new ArrayList<>();
            if (!overflowed) {
                long expected = afterSequence + 1;
                for (EventRecord event : events.tailMap(expected, true)
                        .values()) {
                    if (event.sequence() != expected) {
                        overflowed = true;
                        available.clear();
                        break;
                    }
                    available.add(event);
                    expected++;
                }
            }
            return new Delivery(List.copyOf(available), overflowed);
        }

        private boolean hasAfter(long sequence) {
            return droppedThrough > sequence
                    || !events.isEmpty()
                    && events.lastKey() > sequence;
        }
    }
}
