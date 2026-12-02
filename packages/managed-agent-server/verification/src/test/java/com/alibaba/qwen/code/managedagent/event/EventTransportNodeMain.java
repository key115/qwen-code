package com.alibaba.qwen.code.managedagent.event;

import com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication;
import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicEventTransport;
import com.alibaba.qwen.code.managedagent.adapters.event.LiteTopicPublicEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.event.EventTransport;
import com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelope;
import com.alibaba.qwen.code.managedagent.contracts.event.ManagedEventEnvelopes;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcTransportConsumerStore;
import com.alibaba.qwen.code.managedagent.session.OwnerSubscriptions;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.beans.factory.config.ConfigurableListableBeanFactory;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * One control-plane node of the MQ3 multi-node gate
 * (EventTransportMultiNodeGate): the whole application in its own JVM, so a
 * fault can end the process the way a crash does. Test-only hooks stand at
 * the points the §8 rows name — a wake received, a wake claimed, a committed
 * record handed to either wire — and fire only when the gate arms them with a
 * file under the shared directory, at most once across every node; a
 * hold-load fault instead parks every load of its Session, on every node,
 * until the gate releases it. Each wake
 * decision, load and hand-off this node makes is appended to its evidence
 * file, so the gate reads what each node did instead of inferring it.
 *
 * <p>The single argument is a JSON file: {@code node}, {@code root},
 * {@code shared}, {@code ready} and the Spring {@code properties}. A clock
 * skew is applied to the whole JVM from outside (libfaketime), never here:
 * the wake path reads the database clock and no Clock bean.
 *
 * MQ3 の複数ノード検証（EventTransportMultiNodeGate）を構成する制御プレーンの1ノード。
 * 停止時と同様に障害でプロセスを終了できるよう、アプリケーション全体を専用 JVM で実行する。
 * テスト専用フックを §8 に示す起床の受信時、操作権取得時、コミット済み記録をいずれかの通信経路
 * に渡す時点に置く。共有ディレクトリのファイルで有効にしたときだけ、全ノードを通じて最大1回発動
 * する。ただし読み込み待機の障害では、検証側が解除するまで該当セッションの全ノードでの全読み込み
 * を保留する。各ノードは起床判定、読み込み、引き渡しを自身の証跡ファイルに追記するので、
 * 挙動を推測せず直接確認できる。唯一の引数は node、root、shared、ready、Spring の properties
 * を含む JSON ファイル。時計のずれは libfaketime により外部から JVM 全体に適用する。
 * 起床経路はデータベースの時計を使い、Clock Bean は読まない。
 */
public final class EventTransportNodeMain {
    /** The exit status of a fault-injected crash, distinct from a kill.
     * 障害を注入して停止した場合の終了ステータス。外部から強制終了した場合と区別する。
     */
    public static final int HALTED = 86;

    private EventTransportNodeMain() {
    }

    public static void main(String[] args) throws Exception {
        ObjectMapper json = new ObjectMapper();
        JsonNode config = json.readTree(Files.readString(Path.of(args[0])));
        String node = config.path("node").asText();
        Path root = Path.of(config.path("root").asText());
        Faults faults = new Faults(node, Path.of(config.path("shared").asText()),
                root.resolve("evidence.jsonl"));
        List<String> arguments = new ArrayList<>();
        config.path("properties").fields().forEachRemaining(entry ->
                arguments.add("--" + entry.getKey() + "=" + entry.getValue().asText()));
        var spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class)
                .initializers(context -> context.getBeanFactory().addBeanPostProcessor(
                        new Hooks(context.getBeanFactory(), faults)))
                .run(arguments.toArray(String[]::new));
        faults.record(Map.of("event", "ready"));
        Path ready = Path.of(config.path("ready").asText());
        Path writing = ready.resolveSibling(ready.getFileName() + ".tmp");
        json.writeValue(writing.toFile(), Map.of("pid", ProcessHandle.current().pid(),
                "port", spring.getWebServer().getPort()));
        Files.move(writing, ready, StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING);
    }

    /**
     * The armed faults and this node's evidence. A fault is armed for a
     * Session by the file {@code shared/faults/<rule>/<sessionId>}; it fires on
     * the first node to create {@code shared/fired/<rule>-<sessionId>}.
     *
     * 有効化されたテスト障害とこのノードの証跡。shared/faults の下に規則名、セッション ID の順にパス
     * を構成して、セッションごとの障害を有効にする。shared/fired の下に規則名とセッション ID
     * をハイフンでつないだファイルを最初に作成したノードだけが発動する。
     */
    public static final class Faults {
        private static final ObjectMapper JSON = new ObjectMapper();
        private final String node;
        private final Path shared;
        private final Path evidence;

        public Faults(String node, Path shared, Path evidence) {
            this.node = node;
            this.shared = shared;
            this.evidence = evidence;
        }

        public boolean armed(String rule, String sessionId) {
            return sessionId != null
                    && Files.exists(shared.resolve("faults").resolve(rule)
                            .resolve(sessionId));
        }

        /** Whether any node has already fired the rule for the Session. （そのセッションについて、いずれかのノードがすでに規則を発動したかどうか。） */
        public boolean fired(String rule, String sessionId) {
            return Files.exists(shared.resolve("fired")
                    .resolve(rule + "-" + sessionId));
        }

        /** Blocks until the gate releases the Session's held loads. （検証側がセッションの保留中の読み込みを解放するまで待つ。） */
        public void awaitRelease(String sessionId) {
            Path release = shared.resolve("release").resolve(sessionId);
            while (!Files.exists(release)) {
                try {
                    Thread.sleep(50);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }

        /** Halts this JVM if the rule is armed and no node has fired it yet. （規則が有効で、まだどのノードでも発動していない場合、この JVM を停止する。） */
        public void haltIfArmed(String rule, String sessionId) {
            haltIfArmed(rule, sessionId, Map.of());
        }

        public void haltIfArmed(String rule, String sessionId, Map<String, Object> detail) {
            if (!armed(rule, sessionId)) {
                return;
            }
            try {
                Files.createFile(shared.resolve("fired")
                        .resolve(rule + "-" + sessionId));
            } catch (FileAlreadyExistsException firedElsewhere) {
                return;
            } catch (IOException unwritable) {
                throw new UncheckedIOException(unwritable);
            }
            Map<String, Object> line = new LinkedHashMap<>(detail);
            line.put("event", "halt");
            line.put("rule", rule);
            line.put("session", sessionId);
            record(line);
            // No shutdown hook, no acknowledgement, no flush: a crash.
            // 停止フックも確認応答もフラッシュも行わず、クラッシュを模す。
            Runtime.getRuntime().halt(HALTED);
        }

        public synchronized void record(Map<String, Object> fields) {
            Map<String, Object> line = new LinkedHashMap<>();
            line.put("node", node);
            line.put("at", System.currentTimeMillis());
            line.putAll(fields);
            try {
                Files.writeString(evidence, JSON.writeValueAsString(line) + "\n",
                        StandardCharsets.UTF_8, StandardOpenOption.CREATE,
                        StandardOpenOption.APPEND, StandardOpenOption.SYNC);
            } catch (IOException unwritable) {
                throw new UncheckedIOException(unwritable);
            }
        }
    }

    /** Wraps the production transports and installs the fault-aware wake activator.
     * 本番のトランスポートをラップし、障害条件を考慮する起床処理を組み込む。
     */
    private static final class Hooks implements BeanPostProcessor {
        private final ConfigurableListableBeanFactory beans;
        private final Faults faults;

        public Hooks(ConfigurableListableBeanFactory beans, Faults faults) {
            this.beans = beans;
            this.faults = faults;
        }

        @Override
        public Object postProcessAfterInitialization(Object bean, String name) {
            if (bean instanceof TransportWakeActivator original
                    && !(bean instanceof HookedWakes)) {
                original.close();
                OwnerSubscriptions owners = beans.getBean(OwnerSubscriptions.class);
                return new HookedWakes(beans.getBean(JdbcTransportConsumerStore.class),
                        beans.getBean(HarnessConnector.class), owners::subscribe, faults);
            }
            if (bean instanceof LiteTopicEventTransport original) {
                return new HookedJournalWire(original, faults);
            }
            if (bean instanceof LiteTopicPublicEventTransport original) {
                // Spring retains the original bean as its destroy-method owner.
                // Bean の破棄メソッドを所有するのは、引き続き Spring が保持する元の Bean である。
                return new HookedPublicWire(original, faults);
            }
            return bean;
        }
    }

    private static final class HookedWakes extends TransportWakeActivator {
        private final Faults faults;
        // Sessions whose load this JVM must not start: its listener is about
        // to halt it after the claim. Local, so another node's load of the
        // same Session — after the fault fired — runs and is recorded.
        // この JVM が読み込みを開始してはならないセッション。操作権取得後に自身のリスナーが JVM
        // を停止する予定である。判定はローカルに限定し、障害発動後に別ノードが同じセッションを読み込め
        // ば、その実行と記録は行う。
        private final java.util.Set<String> halting =
                java.util.concurrent.ConcurrentHashMap.newKeySet();

        public HookedWakes(JdbcTransportConsumerStore store, HarnessConnector harness,
                java.util.function.Consumer<String> activated, Faults faults) {
            super(store, harness, activated);
            this.faults = faults;
        }

        @Override
        public Outcome onWake(ManagedEventEnvelope envelope) {
            String session = envelope.sessionId();
            boolean wake = ManagedEventEnvelopes.STREAM_AUTHORITATIVE_JOURNAL.equals(
                    envelope.stream()) && "wake.requested".equals(envelope.kind());
            if (wake) {
                // §8 consumer crash before processing: nothing read, nothing
                // claimed, nothing acknowledged.
                // §8 の処理前のコンシューマー停止。読み取り、操作権の取得、確認応答はどれも行われていない。
                faults.haltIfArmed("halt-on-receive", session);
            }
            boolean haltAfterClaim = wake && faults.armed("halt-after-claim", session)
                    && !faults.fired("halt-after-claim", session);
            if (haltAfterClaim) {
                halting.add(session);
            }
            Outcome outcome = super.onWake(envelope);
            if (wake) {
                faults.record(Map.of("event", "wake", "session", session,
                        "sequence", envelope.sequence(), "outcome", outcome.name()));
            }
            if (haltAfterClaim && outcome == Outcome.SCHEDULED) {
                // §8 consumer crash after a local effect: the claim committed,
                // the listener has not returned, so nothing is acknowledged.
                // §8 のローカルの効果が出た後のコンシューマー停止。操作権の取得はコミット済みだが、
                // リスナーはまだ戻っていないため、確認応答は行われていない。
                faults.haltIfArmed("halt-after-claim", session);
            }
            halting.remove(session);
            return outcome;
        }

        @Override
        public LoadOutcome load(ManagedEventEnvelope envelope) {
            String session = envelope.sessionId();
            if (halting.contains(session)) {
                // This JVM's listener is halting it; the load must not race
                // it to the Harness.
                // この JVM は自身のリスナーによって停止しようとしているため、読み込みがそれに先んじて
                // Harness へ届いてはならない。
                try {
                    Thread.sleep(Long.MAX_VALUE);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                return LoadOutcome.FAILED;
            }
            if (faults.armed("hold-load", session)) {
                // Every copy the gate sends is decided before the Session
                // activates, so a live writer cannot stand in for the claim.
                // 検証側が送る各コピーの判定をセッションの有効化前に終え、稼働中の書き込み主体の存在で操作権
                // 取得の判定を代用できないようにする。
                faults.awaitRelease(session);
            }
            LoadOutcome outcome = super.load(envelope);
            faults.record(Map.of("event", "load", "session", envelope.sessionId(),
                    "sequence", envelope.sequence(), "outcome", outcome.name()));
            return outcome;
        }
    }

    private static final class HookedJournalWire implements JournalEventTransport {
        private static final ObjectMapper JSON = new ObjectMapper();
        private final JournalEventTransport delegate;
        private final Faults faults;

        public HookedJournalWire(JournalEventTransport delegate, Faults faults) {
            this.delegate = delegate;
            this.faults = faults;
        }

        @Override
        public void publishCommitted(byte[] recordBytes) {
            String session = null;
            List<Long> wakes = new ArrayList<>();
            for (String line : new String(recordBytes, StandardCharsets.UTF_8)
                    .split("\n")) {
                try {
                    JsonNode event = JSON.readTree(line).path("managedSession");
                    if (event.path("sessionKey").path("sessionId").isTextual()) {
                        session = event.path("sessionKey").path("sessionId").asText();
                    }
                    if ("wake.requested".equals(event.path("kind").asText())) {
                        wakes.add(event.path("sequence").asLong());
                    }
                } catch (IOException notJson) {
                    // The wire itself reports a record it cannot read.
                    // 読めない記録は通信経路自身が報告する。
                }
            }
            if (!wakes.isEmpty()) {
                // §8 producer crash between the SQL commit and the publish:
                // the record carrying the wake is committed and never sent.
                // §8 の SQL コミットから公開までの間に生成側が停止するケース。起床を含む記録はコミットされ
                // たが送信されない。
                faults.haltIfArmed("halt-on-journal-wake", session,
                        Map.of("wakes", wakes));
            }
            long started = System.nanoTime();
            delegate.publishCommitted(recordBytes);
            faults.record(Map.of("event", "journal-handoff",
                    "session", String.valueOf(session), "wakes", wakes,
                    "micros", (System.nanoTime() - started) / 1000));
        }
    }

    private static final class HookedPublicWire implements EventTransport {
        private final EventTransport delegate;
        private final Faults faults;

        public HookedPublicWire(EventTransport delegate, Faults faults) {
            this.delegate = delegate;
            this.faults = faults;
        }

        @Override
        public void publish(List<EventRecord> events) {
            String session = events.isEmpty() ? null : events.getFirst().sessionId();
            for (EventRecord event : events) {
                if ("turn.completed".equals(event.type())) {
                    // §8 producer crash between the SQL commit and the
                    // publish: the Turn's last batch is committed and never
                    // handed on, so no later notice of the Session follows.
                    // §8 の SQL コミットから公開までの間に生成側が停止するケース。ターンの最終バッチは
                    // コミット済みだが引き渡されず、そのセッションに後続の通知も届かない。
                    faults.haltIfArmed("halt-on-public-terminal", session,
                            Map.of("eventId", event.eventId(),
                                    "sequence", event.sequence()));
                }
            }
            long started = System.nanoTime();
            delegate.publish(events);
            faults.record(Map.of("event", "public-handoff",
                    "session", String.valueOf(session),
                    "micros", (System.nanoTime() - started) / 1000));
        }
    }
}
