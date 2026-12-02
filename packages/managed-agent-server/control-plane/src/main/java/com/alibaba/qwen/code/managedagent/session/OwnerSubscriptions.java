package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.event.EventSubscriptions;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.AttachedSession;
import com.alibaba.qwen.code.managedagent.repository.TransportConsumerStore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The owner-side half of the §11 routing decision (design
 * 2026-10-04-managed-agent-event-transport, phase MQ2c): this node's owner
 * consumer subscribes to the LiteTopic of every Session the node holds and
 * unsubscribes from every Session it released, so in the steady state a
 * Session's owner is the sole subscriber and dispatch lands on it.
 *
 * <p>The held set is recomputed on every tick rather than hooked into each
 * attach and detach, so a missed transition converges within one interval.
 * It starts from the Harness connector's attachments and keeps only those SQL
 * shows this node's Harness writing — an ACTIVE journal whose writer is this
 * Harness, under an unexpired lease — because an attachment is a cache entry
 * that outlives a lapsed lease or a takeover. The handoff window is accepted,
 * not hidden: until the old owner's next tick (or its broker-side inactivity)
 * removes a stale subscription, dispatch may still pick it; the old owner
 * then does no wake (the fence says another writer holds the Session) and
 * acknowledges; the new owner never receives that notice, and needs no MQ
 * delivery for it — its Harness runs the wake input from the journal.
 * Subscription is fallible (a quota may refuse it), so a refused call is
 * retried on the next tick.
 *
 * 2026-10-04-managed-agent-event-transport の経路決定（11節、MQ2c）の所有者側。
 * このノードの所有者コンシューマーは、ノードが保持する各 Session の LiteTopic を購読し、
 * 解放した Session は購読解除する。定常状態では所有者だけが購読し、そこにディスパッチされる。
 * すべての接続・切断にフックする代わりに各周期で保持集合を計算し直し、取りこぼした遷移も1周期
 * 以内に反映する。Harness コネクターの接続一覧のうち、SQL でこのノードの Harness
 * が実際に書き込みを行うと確認できるものだけを残す。つまり ACTIVE なジャーナルの書き込み主体が
 * この Harness で、リースがまだ有効なものに限る。接続はキャッシュであり、リースの失効や引き継ぎ
 * 後も残り得るためである。引き継ぎ中には一時的なずれを許す。旧所有者の次の周期またはブローカー側
 * の非アクティブ化で古い購読が外れるまでは旧所有者に通知され得るが、別の書き込み主体が保持して
 * いることを確認し、起動せず確認応答する。新所有者にはその通知は届かないものの、Harness
 * がジャーナルのウェイク入力を実行するため MQ 配送は不要である。購読は割当上限などで失敗し得る
 * ので、拒否された呼び出しは次の周期で再試行する。
 */
public class OwnerSubscriptions {
    private static final Logger LOG = LoggerFactory.getLogger(
            OwnerSubscriptions.class);

    private final HarnessConnector harness;
    private final TransportConsumerStore store;
    private volatile EventSubscriptions consumer;

    public OwnerSubscriptions(HarnessConnector harness,
            TransportConsumerStore store) {
        this.harness = harness;
        this.store = store;
    }

    /** Binds the owner consumer, which is built after its listener. （リスナーより後で作成される所有者コンシューマーを結び付ける。） */
    public void bind(EventSubscriptions consumer) {
        this.consumer = consumer;
    }

    /** Subscribes at once to a Session this node just activated. （このノードが起動したばかりの Session をただちに購読する。） */
    public void subscribe(String sessionId) {
        EventSubscriptions current = consumer;
        if (current == null) {
            return;
        }
        try {
            if (!current.getLiteTopicSet().contains(sessionId)) {
                current.subscribeLite(sessionId);
            }
        } catch (Exception refused) {
            LOG.warn("owner subscription refused session={} cause={}",
                    sessionId, refused.toString());
        }
    }

    /**
     * One reconciliation tick: subscribe to every Session this node holds,
     * unsubscribe from every Session it no longer holds. Never throws, so the
     * scheduled task survives any single failure; a tick that cannot read the
     * held set changes nothing.
     *
     * 1周期の照合で、現在保持している全 Session を購読し、手放した全 Session を購読解除する。
     * 単発の失敗で定期タスクを止めないよう例外を外へ出さない。保持集合を読めない周期は何も変更
     * しない。
     */
    public void reconcile() {
        EventSubscriptions current = consumer;
        if (current == null) {
            return;
        }
        try {
            // Subscribed first: a Session activated in between is then never
            // mistaken for a released one.
            // 先に購読集合を取得する。途中で起動した Session を解放済みと取り違えないようにする。
            Set<String> subscribed = Set.copyOf(current.getLiteTopicSet());
            Set<String> owned = held();
            int refused = 0;
            String firstRefusal = null;
            for (String sessionId : owned) {
                if (subscribed.contains(sessionId)) {
                    continue;
                }
                try {
                    current.subscribeLite(sessionId);
                } catch (Exception failure) {
                    refused++;
                    if (firstRefusal == null) {
                        firstRefusal = "subscribe " + sessionId + ": "
                                + failure;
                    }
                }
            }
            for (String sessionId : subscribed) {
                if (owned.contains(sessionId)) {
                    continue;
                }
                try {
                    current.unsubscribeLite(sessionId);
                } catch (Exception failure) {
                    refused++;
                    if (firstRefusal == null) {
                        firstRefusal = "unsubscribe " + sessionId + ": "
                                + failure;
                    }
                }
            }
            if (refused > 0) {
                // One line per tick, however many Sessions a quota refused.
                // 割当上限で拒否された Session の件数にかかわらず、ログは1周期に1行とする。
                LOG.warn("owner subscription reconcile left {} changes for the"
                        + " next tick; first: {}", refused, firstRefusal);
            }
        } catch (RuntimeException failure) {
            LOG.warn("owner subscription reconcile failed cause={}",
                    failure.toString());
        }
    }

    private Set<String> held() {
        record Owner(String writer, String tenant) {
        }
        Map<Owner, List<String>> groups = new HashMap<>();
        for (AttachedSession session : harness.attachedSessions()) {
            String writer = session.writerIdentity() == null ? harness.writerIdentity() : session.writerIdentity();
            if (writer != null) {
                groups.computeIfAbsent(new Owner(writer, session.tenantId()),
                        ignored -> new ArrayList<>()).add(session.sessionId());
            }
        }
        Set<String> held = new HashSet<>();
        for (var group : groups.entrySet()) {
            held.addAll(store.heldBy(group.getKey().writer(), group.getKey().tenant(), group.getValue()));
        }
        return held;
    }
}
