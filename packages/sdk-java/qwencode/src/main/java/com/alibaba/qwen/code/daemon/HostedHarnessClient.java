package com.alibaba.qwen.code.daemon;

import javax.net.ssl.SSLContext;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/** Java 11 transport dedicated to the private Hosted Harness profile. （Hosted Harness の非公開プロファイル専用の Java 11 通信クライアント。） */
public final class HostedHarnessClient implements AutoCloseable {
    static final String BOOT_ID_HEADER = "X-Qwen-Harness-Boot-Id";
    static final String PROTOCOL_HEADER = "X-Qwen-Harness-Protocol-Version";
    static final String CLIENT_ID_HEADER = "X-Qwen-Client-Id";
    static final String EVENT_EPOCH_HEADER = "X-Qwen-Event-Epoch";
    static final String MANAGED_RUNTIME_RECOVERY_META_KEY =
            "qwen.daemon.managedRuntimeRecovery";

    private static final int PROTOCOL_VERSION = 1;
    private static final Duration UNATTACHED_STATUS_TIMEOUT = Duration.ofSeconds(2);
    private static final Pattern UUID_PATTERN = Pattern.compile(
            "^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-"
                    + "[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern DIGEST_PATTERN = Pattern.compile(
            "^sha256:[0-9a-f]{64}$");
    private static final Pattern CLIENT_ID_PATTERN = Pattern.compile(
            "^[A-Za-z0-9._:-]{1,128}$");
    // The refusal-code vocabulary the Harness writes (snake_case, bounded by
    // Harness が返す拒否コードの形式。snake_case を使い、
    // the consumers' persistence column) — anything else on the wire is not
    // 利用側の永続化先のカラム長に収まること。この形式を
    // a named refusal.
    // 外れた応答は理由の特定された拒否として扱わない。
    private static final Pattern REFUSAL_CODE_PATTERN = Pattern.compile(
            "[a-z0-9_]{1,128}");
    private static final Pattern EVENT_EPOCH_PATTERN = Pattern.compile(
            "^[A-Za-z0-9_-]{1,64}$");
    private static final Set<String> RUNTIME_RECOVERY_OUTCOMES =
            Set.of("known", "unknown");
    private static final Set<String> RUNTIME_RECOVERY_PHASES =
            Set.of("await_runtime", "await_agent", "await_command",
                    "results_ready");
    private static final Set<String> RUNTIME_EXECUTION_STATES =
            Set.of("prepared", "executing", "cancel_requested", "settled",
                    "abandoned");
    private static final AtomicLong CLIENT_SEQUENCE = new AtomicLong();
    // The Harness writes keepalive comments on its events route while no
    // 対応する Harness は、イベントのコミットがない間もイベント経路に keepalive コメントを
    // event is committed; only then can silence bound a stream (#14135).
    // 書き出す。その保証がある場合に限り、無通信時間をストリームの待機上限として使える（#14135）。
    static final String EVENT_KEEPALIVE_FEATURE = "event-keepalive/1";
    // Sessions whose terminal-event record is kept (see terminalPromptIds).
    // 終了イベントの記録を保持するセッションの数（terminalPromptIds を参照）。
    private static final int TERMINAL_RECORD_LIMIT = 4096;

    private final String baseUrl;
    private final String bearerToken;
    private final Duration requestTimeout;
    private final Duration loadTimeout;
    private final Duration heartbeatInterval;
    private final Duration sseIdleTimeout;
    private final int maximumSseFrameBytes;
    private final ExecutorService httpExecutor;
    private final ExecutorService heartbeatExecutor;
    private final ScheduledThreadPoolExecutor scheduler;
    private final HttpClient httpClient;
    private final HostedHarnessCapabilities capabilities;
    private final Map<String, AttachmentState> attachments =
            new ConcurrentHashMap<>();
    private final Map<String, ActivePrompt> activePrompts =
            new ConcurrentHashMap<>();
    // The promptId of each session's last observed terminal event: a
    // 各セッションで最後に観測した終了イベントの promptId。
    // replay 202 answered from the route's journal for such a promptId owes
    // この ID で再送し、ルートがジャーナルから 202 を返しても、
    // no future terminal event, so an owning retry must not keep the marker
    // 新しい終了イベントは来ない。マーカーを新設した再試行では、
    // it just planted for it. No teardown resets the durable journal those
    // そのマーカーを残してはならない。切り離し、DELETE、Harness の
    // replays are answered from — a detach, a DELETE and a Harness restart
    // 再起動のいずれでも、次の読み込みに備えて永続ジャーナルは
    // all leave it for the next load — so none retires the record. The map
    // 保持されるため、この記録も消去しない。代わりにマップを
    // is bounded instead: past TERMINAL_RECORD_LIMIT sessions the least
    // 有界にし、セッション数が TERMINAL_RECORD_LIMIT を
    // recently used record is evicted, and an evicted session's journal
    // 超えたら最も長く未参照の記録を除く。そのセッションで
    // replay plants a marker the busy-turn status probe clears on the next
    // ジャーナルからの再生がマーカーを設置した場合は、次に別の
    // different prompt.
    // プロンプトが来た際の実行中ターンの状態照会で解除する。
    private final Map<String, String> terminalPromptIds =
            Collections.synchronizedMap(new TerminalRecords());
    // Test seam: parks a getStatus snapshot between its two reads,
    // テスト用の差し込み口。getStatus がスナップショットを取る 2 回の
    // modelling an OS preemption at that point.
    // 読み取りの間で停止させ、その時点で OS が実行を中断した状況を再現する。
    volatile Runnable statusSnapshotProbe = () -> {};
    private final Set<HarnessEventStream> streams =
            ConcurrentHashMap.newKeySet();
    private final AtomicBoolean closed = new AtomicBoolean();
    private volatile Consumer<HarnessSessionRef> attachmentRetirementListener;

    private HostedHarnessClient(Builder builder) {
        this.baseUrl = normalizeBaseUri(builder.baseUri);
        this.bearerToken = requireNonBlank(
                builder.bearerToken, "bearerToken");
        String expectedDigest = requireDigest(
                builder.capabilityDigest, "capabilityDigest");
        this.requestTimeout = builder.requestTimeout;
        this.loadTimeout = builder.loadTimeout != null
                ? builder.loadTimeout : builder.requestTimeout;
        this.heartbeatInterval = builder.heartbeatInterval;
        this.sseIdleTimeout = builder.sseIdleTimeout;
        this.maximumSseFrameBytes = builder.maximumSseFrameBytes;
        long number = CLIENT_SEQUENCE.incrementAndGet();
        this.httpExecutor = builder.httpExecutorOverride != null
                ? builder.httpExecutorOverride
                : new ThreadPoolExecutor(4, 4, 0L,
                        TimeUnit.MILLISECONDS,
                        new ArrayBlockingQueue<>(256),
                        daemonThreadFactory(
                                "qwencode-hosted-harness-" + number
                                        + "-http-"));
        this.heartbeatExecutor = new ThreadPoolExecutor(4, 4, 0L,
                TimeUnit.MILLISECONDS, new ArrayBlockingQueue<>(256),
                daemonThreadFactory(
                        "qwencode-hosted-harness-" + number + "-heartbeat-"));
        this.scheduler = new ScheduledThreadPoolExecutor(1,
                daemonThreadFactory(
                        "qwencode-hosted-harness-" + number + "-timer-"));
        this.scheduler.setRemoveOnCancelPolicy(true);
        if (builder.httpClient != null) {
            this.httpClient = builder.httpClient;
        } else {
            HttpClient.Builder transport = HttpClient.newBuilder()
                    .connectTimeout(builder.connectTimeout)
                    .executor(httpExecutor)
                    .followRedirects(HttpClient.Redirect.NEVER)
                    .version(HttpClient.Version.HTTP_1_1);
            if (builder.sslContext != null) {
                transport.sslContext(builder.sslContext);
            }
            this.httpClient = transport.build();
        }
        try {
            this.capabilities = negotiateCapabilities(expectedDigest);
        } catch (RuntimeException e) {
            scheduler.shutdownNow();
            heartbeatExecutor.shutdownNow();
            httpExecutor.shutdownNow();
            throw e;
        }
    }

    public static Builder builder() {
        return new Builder();
    }

    public HostedHarnessCapabilities capabilities() {
        ensureOpen();
        return capabilities;
    }

    /**
     * Registers the consumer notified with the exact reference this client
     * retires — a heartbeat's definitive 404, a proven generation change,
     * or a teardown. A notice can arrive after a newer reference replaced
     * the retired one, so the consumer must match by identity before
     * evicting anything of its own.
     *
     * 日本語
     * このクライアントが失効させた参照そのものを通知する
     * コンシューマーを登録する。失効の契機は、ハートビートの
     * 確定的な 404、世代変更の確認、終了処理である。通知の到着前に
     * 新しい参照に置き換わる場合があるため、コンシューマーは
     * 自身の記録を取り除く前に参照の同一性を照合する必要がある。
     */
    public void onAttachmentRetirement(Consumer<HarnessSessionRef> listener) {
        this.attachmentRetirementListener = listener;
    }

    public Map<String, Object> prepareManagedPackage(Map<String, Object> metadata, InputStream source) {
        Map<String, Object> result = managedPackageRequest("prepare", metadata, source);
        requireUuid(JsonSupport.requiredString(result, "preparationId", "Package preparation"), "preparationId");
        String digest = JsonSupport.requiredString(result, "packageDigest", "Package preparation");
        if (!digest.matches("[a-f0-9]{64}")) {
            throw new DaemonProtocolException("Invalid prepared package digest");
        }
        long length = JsonSupport.requiredNonNegativeLong(result, "byteLength", "Package preparation");
        if (length > 100L * 1024 * 1024) {
            throw new DaemonProtocolException("Prepared package exceeds 100 MiB");
        }
        return result;
    }

    public Map<String, Object> inspectManagedPackage(Map<String, Object> metadata, InputStream source) {
        return managedPackageRequest("inspect", metadata, source);
    }

    public Map<String, Object> previewManagedPackage(Map<String, Object> metadata, InputStream source) {
        return managedPackageRequest("preview", metadata, source);
    }

    private Map<String, Object> managedPackageRequest(String action, Map<String, Object> metadata, InputStream source) {
        ensureOpen();
        if (!capabilities.getFeatures().contains("managed-package-preparation/1")) {
            throw new DaemonProtocolException("Managed package preparation is unavailable");
        }
        String path = "/internal/hosted-harness/v1/managed-packages/" + action
                + "?metadata=" + encodeQuery(JsonSupport.encode(metadata));
        HttpRequest request = sessionRequestBuilder(path, (String) null)
                .header("Content-Type", "application/octet-stream")
                .header("Accept", "application/json")
                .timeout(Duration.ofMinutes(10))
                .POST(HttpRequest.BodyPublishers.ofInputStream(() -> new PackageInputStream(source))).build();
        try {
            var raw = httpClient.send(request, HttpSupport.bodyHandler(8 * 1024 * 1024));
            validateGeneration(raw.headers(), raw.statusCode());
            var response = HttpSupport.consume(raw, "Managed package " + action);
            DaemonClient.requireStatus(response, "prepare".equals(action) ? 201 : 200, "Managed package " + action);
            return JsonSupport.parseObject(response.getBody(), "Managed package " + action);
        } catch (IOException error) {
            throw new DaemonTransportException("Managed package preparation transport failed", error);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new DaemonTransportException("Managed package preparation was interrupted", error);
        }
    }

    public InputStream managedPackageArchive(String preparationId, Map<String, Object> scope) {
        ensureOpen();
        String id = requireUuid(preparationId, "preparationId");
        String path = "/internal/hosted-harness/v1/managed-packages/" + id + "/archive?scope="
                + encodeQuery(JsonSupport.encode(scope));
        try {
            var response = httpClient.send(sessionRequestBuilder(path, (String) null)
                    .header("Accept", "application/octet-stream").header("Accept-Encoding", "identity")
                    .timeout(Duration.ofMinutes(10)).GET().build(),
                    HttpResponse.BodyHandlers.ofInputStream());
            try {
                validateGeneration(response.headers(), response.statusCode());
                if (response.statusCode() != 200) {
                    throw new DaemonHttpException("Prepared package archive", response.statusCode(),
                            HttpSupport.readError(response.body(), "Prepared package archive"));
                }
                List<String> encodings = response.headers().allValues("Content-Encoding");
                if (encodings.size() > 1 || encodings.size() == 1 && !"identity".equalsIgnoreCase(encodings.get(0))) {
                    throw new DaemonProtocolException("Prepared package archive used an unsupported encoding");
                }
                long length = response.headers().firstValueAsLong("Content-Length").orElse(-1);
                if (length < 0 || length > 100L * 1024 * 1024) {
                    throw new DaemonProtocolException("Invalid prepared package archive length");
                }
                PackageInputStream input = new PackageInputStream(response.body());
                input.deadline = scheduler.schedule(() -> closeQuietly(input), 10, TimeUnit.MINUTES);
                return input;
            } catch (RuntimeException error) {
                closeQuietly(response.body());
                throw error;
            }
        } catch (IOException error) {
            throw new DaemonTransportException("Prepared package archive transport failed", error);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new DaemonTransportException("Prepared package archive was interrupted", error);
        }
    }

    private static final class PackageInputStream extends java.io.FilterInputStream {
        private long remaining = 100L * 1024 * 1024;
        private ScheduledFuture<?> deadline;
        PackageInputStream(InputStream input) { super(java.util.Objects.requireNonNull(input)); }
        @Override public int read() throws IOException {
            int value = super.read();
            if (value >= 0 && --remaining < 0) {
                throw new IOException("Managed package exceeds 100 MiB");
            }
            return value;
        }
        @Override public int read(byte[] bytes, int offset, int length) throws IOException {
            int count = in.read(bytes, offset, length);
            if (count > 0 && (remaining -= count) < 0) {
                throw new IOException("Managed package exceeds 100 MiB");
            }
            return count;
        }
        @Override public void close() throws IOException {
            if (deadline != null) {
                deadline.cancel(false);
            }
            super.close();
        }
    }

    /** Observes process-global admission without attaching or acquiring a Session. （Session への接続や取得を行わず、プロセス全体の新規受付状態を確認する。） */
    public Map<String, Object> readInstance() {
        ensurePoolLifecycle();
        String operation = "GET /internal/hosted-harness/v1/instance";
        try {
            var raw = send("/internal/hosted-harness/v1/instance", "GET", null, null);
            validateGeneration(raw.headers(), raw.statusCode());
            var response = HttpSupport.consume(raw, operation);
            DaemonClient.requireStatus(response, 200, operation);
            return instanceResponse(response.getBody());
        } catch (IOException error) {
            throw new DaemonTransportException(operation + " transport failed", error);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new DaemonTransportException(operation + " was interrupted", error);
        }
    }

    /** Installs a process-wide no-start cutoff; this does not close business Sessions. （プロセス全体で新規開始を打ち切る。業務用の Session は閉じない。） */
    public Map<String, Object> drainInstance(String operationId) {
        ensurePoolLifecycle();
        String operation = "POST /internal/hosted-harness/v1/instance:drain";
        var response = sendMutation("/internal/hosted-harness/v1/instance:drain",
                Map.of("operationId", requireUuid(operationId, "operationId"),
                        "expectedBootId", capabilities.getBootId()), capabilities.getBootId(), null, operation);
        requireMutationStatus(response, 202, operation);
        try {
            return instanceResponse(response.getBody());
        } catch (DaemonProtocolException error) {
            throw new MutationOutcomeUnknownException(operation, error);
        }
    }

    /** Releases an idle attachment without cancelling its durable backlog. （永続化された未処理の作業をキャンセルせず、アイドル状態の接続を解放する。） */
    public Map<String, Object> releaseOwnership(HarnessSessionRef session,
            String operationId, long placementEpoch) {
        ensurePoolLifecycle();
        HarnessSessionRef ref = requireSessionRef(session);
        if (placementEpoch < 1 || placementEpoch > 9_007_199_254_740_991L) {
            throw new IllegalArgumentException("Invalid placement epoch");
        }
        String id = requireUuid(operationId, "operationId");
        String operation = "POST /session/:id/ownership:release";
        var response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/ownership:release",
                Map.of("operationId", id, "placementEpoch", placementEpoch),
                ref.getHarnessSessionId(), ref.getHarnessClientId(), operation, loadTimeout);
        requireMutationStatus(response, 200, operation);
        try {
            var body = JsonSupport.parseObject(response.getBody(), operation);
            if (!"qwen-hosted-harness-release/1".equals(body.get("format"))
                    || !id.equals(body.get("operationId"))
                    || !capabilities.getInstanceId().equals(body.get("instanceId"))
                    || !capabilities.getBootId().equals(body.get("bootId"))
                    || !"RELEASED".equals(body.get("state"))
                    || JsonSupport.requiredNonNegativeLong(body, "placementEpoch", operation) != placementEpoch
                    || body.containsKey("sessionId") && !ref.getHarnessSessionId().equals(body.get("sessionId"))) {
                throw new DaemonProtocolException("Harness release receipt identity differs");
            }
            long generation = JsonSupport.requiredNonNegativeLong(body, "writerGeneration", operation);
            long revision = JsonSupport.requiredNonNegativeLong(body, "journalRevision", operation);
            long committed = JsonSupport.requiredNonNegativeLong(body, "committedSequence", operation);
            var proof = JsonSupport.requiredObject(body, "commitProof", operation);
            if (generation < 1 || generation > 9_007_199_254_740_991L
                    || revision < 1 || revision > 9_007_199_254_740_991L
                    || committed > 9_007_199_254_740_991L
                    || JsonSupport.requiredNonNegativeLong(proof, "lastCommitSequence", operation) != committed
                    || !JsonSupport.requiredString(proof, "committedPrefixHash", operation).matches("[0-9a-f]{64}")) {
                throw new DaemonProtocolException("Harness release committed prefix differs");
            }
            removeAttachment(ref);
            retireStaleLedger(ref.getHarnessSessionId());
            return body;
        } catch (DaemonProtocolException error) {
            throw new MutationOutcomeUnknownException(operation, error);
        }
    }

    private void ensurePoolLifecycle() {
        ensureOpen();
        if (capabilities.getInstanceId() == null
                || !capabilities.getFeatures().contains("harness-pool-owner/1")
                || !capabilities.getFeatures().contains("harness-instance-lifecycle/1")) {
            throw new DaemonProtocolException("Harness pool lifecycle is unavailable");
        }
    }

    private Map<String, Object> instanceResponse(String json) {
        var body = JsonSupport.parseObject(json, "Harness instance response");
        Object state = body.get("state");
        if (!"qwen-hosted-harness-instance/1".equals(body.get("format"))
                || !capabilities.getInstanceId().equals(body.get("instanceId"))
                || !capabilities.getBootId().equals(body.get("bootId"))
                || !capabilities.getCapabilityDigest().equals(body.get("capabilityDigest"))
                || !(state instanceof String)
                || !Set.of("ACCEPTING", "QUIESCING", "DRAINED").contains(state)) {
            throw new DaemonProtocolException("Harness instance identity differs");
        }
        var counters = JsonSupport.requiredObject(body, "counters", "Harness instance response");
        for (String name : List.of("attachedSessions", "activeTurns", "openingSessions", "pendingInputs",
                "heldResources", "pendingPublications", "inFlightMutations")) {
            JsonSupport.requiredNonNegativeLong(counters, name, "Harness instance counters");
        }
        return body;
    }

    public HarnessSessionRef createSession(CreateHarnessSession request) {
        if (request == null) {
            throw new IllegalArgumentException("request must not be null");
        }
        ensureOpen();
        requireSessionConfigurationCapabilities(request.toJson());
        HttpResponse<HttpSupport.Body> raw;
        try {
            raw = send("/session", "POST", request.toJson(), null);
        } catch (IOException | InterruptedException e) {
            restoreInterrupt(e);
            throw new SessionCreationOutcomeUnknownException(e);
        }
        try {
            validateGeneration(raw.headers(), raw.statusCode());
        } catch (DaemonProtocolException e) {
            // Same rule as the other mutation paths: ambiguous is
            // ほかの状態変更経路と同じく、曖昧な応答は
            // outcome-unknown, and so is an unfenced 2xx or 3xx — an
            // 結果不明とする。世代を検証できない 2xx と 3xx も
            // intermediary that stripped the boot header proves nothing
            // 同じで、起動ヘッダーを取り除いた中継サーバーの
            // about whether the mutation ran. A genuine unfenced 4xx
            // 応答からは処理が実行されたかを判断できない。
            // refused the request before it reached the route, but it is
            // 世代情報のない確定的な 4xx はルート到達前の
            // not the Harness's own answer: surface the protocol failure,
            // 拒否だが、Harness 自身の応答ではない。
            // never a DaemonHttpException consumers key terminal verdicts
            // プロトコル障害として通知し、利用側が終了判定の
            // on.
            // 根拠にする DaemonHttpException にはしない。
            if (DaemonClient.isAmbiguousMutationStatus(raw.statusCode())
                    || raw.statusCode() < 400) {
                throw new SessionCreationOutcomeUnknownException(e);
            }
            throw e;
        }
        HttpSupport.Response response;
        try {
            response = HttpSupport.consume(raw, "POST /session");
        } catch (DaemonProtocolException e) {
            throw new SessionCreationOutcomeUnknownException(e);
        }
        if (DaemonClient.isAmbiguousMutationStatus(
                response.getStatusCode())) {
            throw new SessionCreationOutcomeUnknownException(
                    new DaemonHttpException("POST /session",
                            response.getStatusCode(), response.getBody()));
        }
        try {
            DaemonClient.requireStatus(response, 200, "POST /session");
            HarnessSessionRef session = parseSession(response.getBody(),
                    request.getHarnessSessionId(), "POST /session response");
            registerAttachment(session);
            return session;
        } catch (DaemonProtocolException e) {
            throw new SessionCreationOutcomeUnknownException(e);
        }
    }

    private void requireSessionConfigurationCapabilities(Map<String, Object> request) {
        if (request.containsKey("memoryStoreId")
                && !capabilities.getFeatures().contains("session-memory/1")) {
            throw new DaemonProtocolException("Hosted personal memory capability is required");
        }
        if (request.containsKey("modelConfigDigest")
                && !capabilities.getFeatures().contains("session-model-config/1")) {
            throw new DaemonProtocolException("Hosted Session model configuration capability is required");
        }
    }

    public HarnessSessionRef loadSession(LoadHarnessSession request) {
        return loadSession(request, false);
    }

    public HarnessSessionRef loadMcpManagementSession(LoadHarnessSession request) {
        return loadSession(request, true);
    }

    /**
     * The body {@link #loadSession} would post, checked against this client's
     * negotiated capabilities, for a caller that delivers it another way.
     *
     * 日本語
     * {@link #loadSession} が POST する本文を、このクライアントが合意済みの
     * 対応機能と照合して返す。呼び出し元が別の手段で送る場合に使う。
     */
    public Map<String, Object> loadSessionBody(LoadHarnessSession request) {
        if (request == null) {
            throw new IllegalArgumentException("request must not be null");
        }
        ensureOpen();
        Map<String, Object> body = request.toJson();
        requireSessionConfigurationCapabilities(body);
        if (request.getRecoveryCleanupPromptId() != null
                && !capabilities.getFeatures().contains("recovery-cleanup/1")) {
            throw new DaemonProtocolException("Hosted cleanup-only load capability is required");
        }
        if (request.getCancellationPromptId() != null
                && !capabilities.getFeatures().contains("targeted-cancel/1")) {
            throw new DaemonProtocolException("Hosted targeted cancellation capability is required");
        }
        return body;
    }

    private HarnessSessionRef loadSession(LoadHarnessSession request, boolean mcpManagementOnly) {
        Map<String, Object> body = loadSessionBody(request);
        String path = sessionPath(request.getHarnessSessionId()) + "/load";
        if (mcpManagementOnly) {
            if (request.isRuntimeRecoveryLoad() || body.containsKey("cancellationTakeover")
                    || body.containsKey("lifecycleAuthority") || body.containsKey("stopMessages")) {
                throw new IllegalArgumentException("MCP management attachment cannot recover Runtime work");
            }
            body = new LinkedHashMap<>(body);
            body.put("mcpManagementOnly", true);
        }
        // Only a takeover load may settle parked executions and need the
        // 引き継ぎのための読み込みだけが、待機中の Runtime 実行の確定に時間を
        // longer ceiling; a plain attach stays on the steady-state one
        // 要する場合がある。通常の接続には定常時の上限を使う（コネクター内
        // (it also runs under ConcurrentHashMap bin locks in the connector).
        // で ConcurrentHashMap のビンロックを保持して実行する経路でもある）。
        Duration timeout = request.isRuntimeRecoveryLoad()
                ? loadTimeout : requestTimeout;
        HttpSupport.Response response;
        try {
            response = sendMutation(path, body,
                    request.getHarnessSessionId(), null,
                    "POST /session/:id/load", timeout);
        } catch (MutationOutcomeUnknownException error) {
            throw namedLoadRefusal(error);
        }
        try {
            DaemonClient.requireStatus(response, 200,
                    "POST /session/:id/load");
            HarnessSessionRef session = parseSession(response.getBody(),
                    request.getHarnessSessionId(),
                    "POST /session/:id/load response");
            registerAttachment(session);
            return session;
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(
                    "POST /session/:id/load", e);
        }
    }

    public void resolveAction(
            HarnessSessionRef session,
            String actionId,
            String optionId,
            long inputRevision,
            String policyRevision) {
        resolveActionResponse(session, actionId, Map.of("optionId", optionId,
                "inputRevision", inputRevision, "policyRevision", policyRevision));
    }

    public void resolveQuestion(
            HarnessSessionRef session,
            String actionId,
            List<Map<String, Object>> answers,
            long inputRevision,
            String policyRevision) {
        if (answers == null || answers.isEmpty() || answers.size() > 4
                || inputRevision < 1 || inputRevision > 9007199254740991L
                || !"hosted-user-question/1".equals(policyRevision)) {
            throw new IllegalArgumentException("Invalid question response");
        }
        resolveActionResponse(session, actionId, Map.of("answers", answers,
                "inputRevision", inputRevision, "policyRevision", policyRevision));
    }

    private void resolveActionResponse(HarnessSessionRef session, String actionId, Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        if (actionId == null
                || !actionId.matches("(?:tool_approval_[0-9a-f]{32}|command_approval_[0-9a-f]{48})")) {
            throw new IllegalArgumentException("Invalid actionId");
        }
        HttpSupport.Response response =
                sendMutation(
                        sessionPath(ref.getHarnessSessionId())
                                + "/actions/"
                                + actionId
                                + "/resolve",
                        body,
                        ref.getHarnessSessionId(),
                        ref.getHarnessClientId(),
                        "POST /session/:id/actions/:id/resolve");
        DaemonClient.requireStatus(response, 200, "POST /session/:id/actions/:id/resolve");
    }

    public PromptReceipt submitTurn(SubmitHarnessTurn request) {
        if (request == null) {
            throw new IllegalArgumentException("request must not be null");
        }
        ensureOpen();
        HarnessSessionRef session = requireSessionRef(request.getSession());
        if (request.getModelSelection() != null
                && !capabilities().getFeatures().contains("model-selection/1")) {
            throw new DaemonException("Hosted model selection is unavailable");
        }
        if (request.getApprovalSelection() != null
                && !capabilities().getFeatures().contains("approval-selection/1")) {
            throw new DaemonException("Hosted approval selection is unavailable");
        }
        if (request.getApprovalSelection() != null && Boolean.TRUE.equals(request.getApprovalSelection().get("planMode"))
                && !capabilities().getFeatures().contains("plan-mode/1")) {
            throw new DaemonException("Hosted Plan mode is unavailable");
        }
        if (request.getApprovalSelection() != null && "auto".equals(request.getApprovalSelection().get("mode"))
                && !capabilities().getFeatures().contains("auto-approval/1")) {
            throw new DaemonException("Hosted classifier approval is unavailable");
        }
        if (request.getApprovalSelection() != null && request.getApprovalSelection().containsKey("permissionRules")
                && !capabilities().getFeatures().contains("permission-rules/1")) {
            throw new DaemonException("Hosted permission rules are unavailable");
        }
        if (request.getPromptContent().stream().anyMatch(block -> List.of("image", "resource").contains(block.get("type")))
                && !capabilities().getFeatures().contains("input-attachments/1")) {
            throw new DaemonException("Hosted input attachments are unavailable");
        }
        ActivePrompt candidate = new ActivePrompt(request.getPromptId(),
                request.getPayloadDigest(), session.getHarnessClientId(),
                request.getModelSelection(), request.getApprovalSelection());
        // Publish (or join) the admission marker and open this call's send
        // 同じビンロック内で受付マーカーを登録するか既存の
        // attempt under the same bin lock: a status read may clear the
        // 登録に参加し、この呼び出しの送信区間を開始する。
        // marker only while no send attempt is in flight, so the attempt
        // 状態照会によるマーカーの解除は進行中の送信がない場合に
        // window must open atomically with the registration it belongs to.
        // 限るため、登録と区間の開始は不可分でなければならない。
        // A same-identity retry joins the earlier registration; the server
        // 同じ識別情報での再試行は先行する登録に参加し、
        // deduplicates its replay against it.
        // サーバーがそれと照合して再送の重複を排除する。
        ActivePrompt admitted = registerAdmission(
                session.getHarnessSessionId(), candidate);
        if (!admitted.matches(candidate)) {
            // A prompt whose admission outcome was never learned (an
            // 受付結果が不明のままになったプロンプト（曖昧な応答の
            // ambiguous answer, then a terminal coordinator failure) must
            // 後にコーディネーターが最終的に失敗した場合）が、以降の
            // not pin the Session for every later Turn: ask the Harness,
            // すべての Turn を妨げて Session を使えなくしてはならない。
            // which drops the entry when nothing is running there. The
            // Harness に状態を照会し、実行中の作業がなければ記録を
            // probe is fail-closed — only a successful idle read clears the
            // 除く。安全のため、アイドルであることを正常に確認し、
            // entry, and only while no send attempt is open on it — and its
            // その記録に未完了の送信試行がないときだけ解除する。
            // own failure must not leak the probe's exception types: the
            // 照会自体の失敗では、その例外型を呼び出し元に
            // dispatcher maps DaemonHttpException and
            // 漏らさない。ディスパッチャーは DaemonHttpException と
            // DaemonProtocolException to a terminal Turn failure, while the
            // DaemonProtocolException を Turn の最終的な失敗と判断するが、
            // plain busy-turn refusal below retries. A generation change
            // 後続の単純な実行中ターン拒否なら再試行するためである。
            // still propagates, so the dispatcher adopts the new
            // 世代変更だけはそのまま伝える。これを単なる使用中の再試行に
            // generation instead of flattening it into a busy retry.
            // 変換せず、ディスパッチャーが新しい世代を採用できるようにする。
            try {
                getStatus(session);
            } catch (HostedHarnessGenerationException generationChange) {
                throw generationChange;
            } catch (DaemonException probeFailure) {
                throw new DaemonException(
                        "Hosted Harness session already has a running turn");
            }
            admitted = registerAdmission(session.getHarnessSessionId(),
                    candidate);
            if (!admitted.matches(candidate)) {
                throw new DaemonException(
                        "Hosted Harness session already has a running turn");
            }
        }
        ActivePrompt registered = admitted;
        boolean ownsActivePrompt = registered == candidate;
        AtomicBoolean dispatched = new AtomicBoolean();
        // Set by a non-owning attempt whose conclusion was a definitive
        // マーカーの所有者ではない送信試行で、拒否が
        // refusal: an owed release is discharged on it once this attempt's
        // 確定したときに設定する。この試行自身の送信区間が
        // own send window closes in the finally below.
        // 下の finally で閉じた後、保留中の解放を実行する。
        boolean definitiveRefusal = false;
        // Set when this attempt's 202 was answered from the journal
        // この promptId の終了イベントをすでに観測した
        // after the promptId's terminal event was already observed:
        // 後に、ジャーナルからこの試行に 202 が返ったとき
        // the replay owes no future terminal event, so an owed release
        // に設定する。再生に対する次の終了イベントは
        // on the joined entry is discharged once this attempt's send
        // 来ないので、下の finally で送信区間を閉じた後、
        // window closes in the finally below.
        // 参加先の記録に残っている解放を実行する。
        AtomicBoolean terminalReplay = new AtomicBoolean();
        try {
            HttpResponse<HttpSupport.Body> raw;
            try {
                raw = send(sessionPath(session.getHarnessSessionId()) + "/prompt",
                        "POST", request.toJson(), session.getHarnessClientId(),
                        requestTimeout, dispatched);
            } catch (DaemonTransportException e) {
                // A locally rejected send proves this submission never reached
                // ローカルで送信を拒否されれば、この送信がサーバーに届かなかったと
                // the server, so a marker owned by it cannot be a running turn;
                // 確定する。したがってこの試行が新設したマーカーは実行中のターンを
                // a same-identity retry keeps the original entry instead.
                // 表しえない。同じ識別情報で再試行しただけなら、元の記録を残す。
                if (ownsActivePrompt) {
                    registered.endSend();
                    releaseOwnedMarker(session.getHarnessSessionId(),
                            registered);
                } else {
                    definitiveRefusal = true;
                }
                throw e;
            } catch (IOException | InterruptedException e) {
                // A dropped send may still land server-side, but its admission
                // 送信が途切れてもサーバーに届いている可能性はあるが、受付の
                // window closes with the attempt — the same rule as the owning
                // 対象期間はこの試行の終了時に閉じる。所有者の送信が終了した
                // call's concluded send. A non-owning retry's dropped send must
                // 場合と同じである。所有者ではない再試行の送信が途切れた
                // not un-settle the owner's entry past every later status read:
                // ことで、以後どの状態照会でも所有者の記録が未確定のままに
                // no path would ever re-settle it.
                // なってはならない。再び確定させる経路が存在しないためである。
                if (!ownsActivePrompt) {
                    registered.blockRelease();
                } else {
                    registered.endSend();
                }
                restoreInterrupt(e);
                throw new PromptAdmissionUnknownException(e);
            } catch (RuntimeException | Error e) {
                // An unchecked escape before dispatch (a header value the
                // 送出前に未検査例外が発生した場合（要求ビルダーがヘッダー値を
                // request builder rejects, a failing executor state probe)
                // 拒否した場合やexecutor の状態照会に失敗した場合）は、
                // proves this submission never reached the server, so a marker
                // この送信がサーバーに届いていないと分かる。この呼び出し
                // this call owns is released like a locally rejected send; a
                // がマーカーの所有者ならローカルで送信を拒否された場合と
                // same-identity retry keeps the original entry.
                // 同様に解放し、同じ識別情報での再試行なら元の記録を残す。
                if (ownsActivePrompt) {
                    registered.endSend();
                    if (!dispatched.get()) {
                        releaseOwnedMarker(session.getHarnessSessionId(),
                                registered);
                    }
                } else if (dispatched.get()) {
                    registered.blockRelease();
                } else {
                    definitiveRefusal = true;
                }
                throw e;
            }
            // An owning call's send attempt concluded here, so a status answer
            // 所有者の呼び出しによる送信試行はここで終了する。
            // received from here on no longer predates this submission's
            // 以後に受信する状態応答は、この送信の受付区間より前の
            // admission window. A non-owning retry's window stays open until
            // ものではない。所有者ではない再試行の区間は、台帳上の
            // its ledger decision lands — the 202 republish below or a
            // 判断（下の 202 による再登録、または finally で
            // concluded refusal in the finally — so an owning release can
            // 扱う確定した拒否）が反映されるまで開いたままとする。
            // never strand the republish.
            // これにより所有者の解放処理で再登録先が失われることを防ぐ。
            if (ownsActivePrompt) {
                registered.endSend();
            }
            try {
                validateGeneration(raw.headers(), raw.statusCode());
            } catch (DaemonTransportException e) {
                // A boot-headerless 404 is answered by the serve delegating
                // 起動ヘッダーのない 404 は、ランタイムがまだ起動中の
                // app while the runtime is still starting, so this submission
                // ときに serve 側で処理を委譲するアプリが返す。この
                // provably never reached the Harness: release a marker this
                // 送信は Harness に到達していないと確定するため、ローカルでの
                // call owns, the same rule as a locally rejected send.
                // 送信拒否と同様、この呼び出しが所有するマーカーを解放する。
                if (ownsActivePrompt) {
                    releaseOwnedMarker(session.getHarnessSessionId(),
                            registered);
                } else {
                    definitiveRefusal = true;
                }
                throw e;
            } catch (DaemonProtocolException | HostedHarnessGenerationException e) {
                // A proven generation change means every local record for that
                // 世代変更が確定した場合、その接続先に関するローカル記録は
                // peer is dead, the admission ledger included: retire it
                // 受付台帳も含めてすべて無効である。どの稼働中の
                // instead of leaving a veto no live turn can ever clear.
                // ターンにも解除できない拒否を残さず、記録を失効させる。
                if (e instanceof HostedHarnessGenerationException) {
                    activePrompts.remove(session.getHarnessSessionId());
                    throw e;
                }
                // An unfenced 408/5xx (for example a gateway error page) cannot
                // 世代を検証できない 408/5xx（例：ゲートウェイの
                // prove the prompt was not admitted, and neither can an
                // エラーページ）からは受付がなかったと断定できない。
                // unfenced 2xx or 3xx — the header-stripping intermediary may
                // 2xx や 3xx でも、起動ヘッダーを除いた中継サーバーが
                // have forwarded a real admission — so both are
                // 実際の受付応答を転送した可能性がある。どちらも
                // outcome-unknown. A definitive unfenced 4xx was produced
                // 結果不明である。世代情報のない確定的な 4xx は
                // before the route's promptId lookup: it refuses this
                // ルートが promptId を検索する前の拒否で、この呼び出し
                // submission, so a marker this call owns is released, while an
                // が所有するマーカーだけを解放する。同じ識別情報で先に
                // earlier same-identity entry stays — the refusal says nothing
                // 送信した記録についてはこの拒否から何も分からないため、
                // about it. The exception carries the peer's buffered body, so
                // 保持する。例外は接続先から受け取ってバッファーした
                // a refusal code in it stays readable. submitTurn is the one
                // 本文を保持するので、拒否コードがあれば引き続き読める。
                // path whose unfenced 4xx still surfaces as DaemonHttpException:
                // 世代未検証の 4xx でも DaemonHttpException を返すの
                // the marker release keys on the refusal's definitiveness, and
                // は submitTurn だけである。マーカーの解放は拒否の
                // the turn consumer's terminal classification of a refused
                // 確実性で決まり、ターンの利用側で拒否された送信の
                // submission is bounded (hosted_harness_rejected). A 409 is the
                // 最終判定は hosted_harness_rejected に限定される。
                // exception: the consumer waits coded ones out as
                // 例外は 409 である。利用側はコード付きの 409 を
                // duplicate-admission signals, so a code-less one is
                // 重複受付の合図として待つため、コードのないものは
                // outcome-unknown below, never this surface.
                // ここで確定的な拒否とせず、後段で結果不明にする。
                if (DaemonClient.isAmbiguousMutationStatus(raw.statusCode())
                        || raw.statusCode() < 400) {
                    if (!ownsActivePrompt) {
                        registered.blockRelease();
                    }
                    throw new PromptAdmissionUnknownException(e);
                }
                // The body may be consumed only once, so the refusal-code
                // 本文を読み取れるのは 1 度だけなので、下の
                // check below reuses this same consumed body.
                // 拒否コードの検査でも、ここで読み取った本文を使う。
                String refusalBody = HttpSupport.consume(raw,
                        "POST /session/:id/prompt").getBody();
                if (raw.statusCode() == 409) {
                    // An unfenced 409 carries the same refusal vocabulary as
                    // 世代未検証の 409 にも下の世代検証済みの
                    // the fenced arm below, so it is narrowed by code exactly
                    // 分岐と同じ拒否コードを適用できるため、
                    // the same way: a boot-header-stripped
                    // コードによる絞り込みも同じように行う。起動ヘッダーが
                    // hosted_prompt_recovery_required retains the marker and
                    // 取り除かれた hosted_prompt_recovery_required は
                    // surfaces with its code intact instead of reading as a
                    // 単なる確定的拒否とせず、マーカーを
                    // plain definitive refusal.
                    // 保持したまま元のコードを伝える。
                    String code = refusalCode(refusalBody);
                    if ("hosted_prompt_recovery_required".equals(code)) {
                        registered.blockRelease();
                        throw new PromptAlreadyActiveException(
                                "POST /session/:id/prompt", raw.statusCode(),
                                refusalBody, code);
                    }
                    if (code == null) {
                        // A boot-headerless 409 whose body carries no
                        // 起動ヘッダーのない 409 の本文に規定の
                        // refusal-vocabulary code is not the route's answer
                        // 拒否コードがなければ、ルート自身の回答として
                        // (an intermediary's error page, a body truncated
                        // は扱えない。中継サーバーのエラーページや、
                        // past the buffered bound): like the unfenced
                        // バッファー上限で切れた本文の可能性が
                        // 408/5xx arm above it cannot prove this submission
                        // ある。上の世代未検証の 408/5xx と同様、
                        // was refused, so it is outcome-unknown and the
                        // この送信の拒否を証明できないので
                        // marker stays.
                        // 結果不明とし、マーカーを保持する。
                        if (!ownsActivePrompt) {
                            registered.blockRelease();
                        }
                        throw new PromptAdmissionUnknownException(e);
                    }
                }
                if (ownsActivePrompt) {
                    releaseOwnedMarker(session.getHarnessSessionId(),
                            candidate);
                } else {
                    definitiveRefusal = true;
                }
                throw new DaemonHttpException("POST /session/:id/prompt",
                        raw.statusCode(), refusalBody);
            }
            HttpSupport.Response response;
            try {
                response = HttpSupport.consume(raw,
                        "POST /session/:id/prompt");
            } catch (DaemonProtocolException e) {
                if (!ownsActivePrompt) {
                    registered.blockRelease();
                }
                throw new PromptAdmissionUnknownException(e);
            }
            if (response.getStatusCode() != 202) {
                if (DaemonClient.isAmbiguousMutationStatus(
                        response.getStatusCode())) {
                    if (!ownsActivePrompt) {
                        registered.blockRelease();
                    }
                    throw new PromptAdmissionUnknownException(
                            new DaemonHttpException(
                                    "POST /session/:id/prompt",
                                    response.getStatusCode(), response.getBody()));
                }
                if (response.isSuccess()) {
                    if (!ownsActivePrompt) {
                        registered.blockRelease();
                    }
                    throw new PromptAdmissionUnknownException(
                            "Expected 202 admission watermark but received HTTP "
                                    + response.getStatusCode());
                }
                if (response.getStatusCode() == 409) {
                    // Narrow the release by refusal code, not by status class.
                    // 解放の範囲はステータスの分類だけでなく拒否コードで
                    // hosted_prompt_recovery_required is answered from the
                    // 判断する。hosted_prompt_recovery_required は
                    // route's hasAcceptedInput gate, so this promptId already
                    // ルートの hasAcceptedInput 判定から返るため、
                    // sits in the durable input log and the expected recovery
                    // この promptId はすでに永続入力ログにあり、
                    // is its same-identity replay. The retention is a hint,
                    // 同じ識別情報での再生が想定されている。マーカーを
                    // not a lock: the gate cannot distinguish an owed terminal
                    // 残すのは手がかりであってロックではない。この判定では
                    // event from an already-settled replay, and a status read
                    // 今後終了イベントが来る場合とすでに確定した再生を
                    // answering hasActivePrompt:false still clears the marker.
                    // 区別できず、状態照会が hasActivePrompt:false を
                    // Every other 409 code is
                    // 返せばマーカーを解除する。ほかの 409 は
                    // produced without admitting this submission
                    // いずれも今回の送信を受け付けずに返る。
                    // (hosted_turn_active only after the same-identity replay
                    // hosted_turn_active に至る前に同じ識別情報の
                    // branch already returned 202, the busy and closing codes
                    // 再生はすでに 202 で返り、使用中または終了処理中を
                    // above the route's promptId lookup), so a marker this
                    // 表すコードはルートでの promptId 検索より前に
                    // call owns is released. On a same-identity retry the
                    // 返る。従って所有するマーカーを解放する。
                    // earlier entry stays either way: several 409 reasons say
                    // 同じ識別情報での再試行なら、どの 409 でも先行する
                    // nothing about whether the original admission reached
                    // 記録は残す。複数の拒否理由からは元の送信が
                    // the server at all.
                    // サーバーに到達したかさえ分からないためである。
                    String code = refusalCode(response.getBody());
                    if ("hosted_prompt_recovery_required".equals(code)) {
                        if (!ownsActivePrompt) {
                            registered.blockRelease();
                        }
                    } else if (ownsActivePrompt) {
                        releaseOwnedMarker(session.getHarnessSessionId(),
                                candidate);
                    } else {
                        definitiveRefusal = true;
                    }
                    throw new PromptAlreadyActiveException(
                            "POST /session/:id/prompt", response.getStatusCode(),
                            response.getBody(), code);
                }
                // A definitive non-409 refusal releases only the marker this
                // 409 以外で拒否が確定しても、この呼び出しが所有する
                // call owns: refusals produced before the route's promptId
                // マーカーだけを解放する。認証・レート制限・本文の
                // lookup (auth, rate limiting, body parsing) say nothing about
                // 解析など、ルートでの promptId 検索より前の拒否からは、
                // an earlier same-identity submission, whose entry stays.
                // 同じ識別情報で先に送信した結果は分からず、その記録は残す。
                if (ownsActivePrompt) {
                    releaseOwnedMarker(session.getHarnessSessionId(),
                            candidate);
                } else {
                    definitiveRefusal = true;
                }
                throw new DaemonHttpException("POST /session/:id/prompt",
                        response.getStatusCode(), response.getBody());
            }
            try {
                Map<String, Object> json = JsonSupport.parseObject(
                        response.getBody(), "prompt admission response");
                String responsePromptId = parseWireUuid(
                        JsonSupport.requiredString(json, "promptId",
                                "prompt admission"), "prompt admission.promptId");
                if (!candidate.promptId.equals(responsePromptId)) {
                    throw new PromptAdmissionUnknownException(
                            "Hosted Harness returned a different promptId");
                }
                // One bin-locked decision for both arms: the
                // 両分岐の判断を 1 つのビンロック内で行う。
                // terminal-record check gates the republish too, and the
                // 再登録時も終了記録を確認し、observeEvent の
                // record is read under the same bin lock observeEvent
                // 書き込みと同じロック内で読むので、その確認と
                // writes it, so the check and the ledger update cannot
                // 台帳更新の間に終了イベントによる解除は入らない。
                // interleave with the terminal clear. A replay answered
                // この promptId の終了イベントをすでに観測した
                // from the journal after this promptId's terminal event
                // 後でジャーナルから再生への回答が返っても、次の
                // was already observed owes no future terminal event, so
                // 終了イベントは来ない。どちらの分岐でもマーカーを
                // no marker may survive it on either arm — retire through
                // 残さず、送信がすべて終了したことを確認する
                // the settled-checked path (a third same-identity attempt
                // 経路で失効させる（同じ識別情報の 3 番目の試行が
                // may hold the entry open) and never republish: a fresh
                // 使用中かもしれない）。再登録してはならない。
                // instance would drop an owed release and could never be
                // 新しいインスタンスでは保留中の解放が失われ、
                // cleared, vetoing every later identity for this client's
                // 以後解除できず、このクライアントが存続する間、別の
                // lifetime. A fresh admission keeps the marker its turn
                // 識別情報をすべて拒否してしまう。新規受付なら今後の
                // still owes; a non-owning retry's 202 re-admitted the
                // 終了イベントに対応するマーカーを保持する。所有者で
                // submission, so it publishes a fresh, settled entry — a
                // ない再試行に 202 が返れば送信が改めて受け付けられた
                // status read that snapshotted the earlier instance
                // ので、送信中でない新しい記録を公開する。以前の
                // cannot clear the marker that is live now, its two-arg
                // インスタンスを読み取った状態照会は、観測した
                // remove keyed on the observed instance. When the earlier
                // インスタンスを第 2 引数にして remove するので、
                // entry is already gone, its turn's terminal event was
                // 現在有効なマーカーを解除できない。元の記録がすでに
                // consumed or a lifecycle teardown retired it, and no
                // なければ、そのターンの終了イベントは処理済みか、
                // marker is replanted for it. The candidate carries no
                // ライフサイクルの終了処理で失効したので設置し直さない。
                // in-flight send: this call's attempt opened against the
                // 候補には進行中の送信を引き継がない。この呼び出しの試行は
                // earlier registration and closes in the finally below.
                // 先行する登録に対して開かれ、下の finally で閉じる。
                activePrompts.compute(session.getHarnessSessionId(),
                        (sessionId, active) -> {
                            if (active != registered) {
                                return active;
                            }
                            if (candidate.promptId.equals(
                                    terminalPromptIds.get(sessionId))) {
                                terminalReplay.set(true);
                                if (active.isSettled()) {
                                    return active.releaseBlocked
                                            ? active : null;
                                }
                                active.releaseOwed = true;
                                return active;
                            }
                            return ownsActivePrompt ? active : candidate;
                        });
                return new PromptReceipt(responsePromptId,
                        JsonSupport.requiredNonNegativeLong(json, "lastEventId",
                                "prompt admission"),
                        requireEventEpoch(
                                JsonSupport.requiredString(json, "eventEpoch",
                                        "prompt admission"), false));
            } catch (PromptAdmissionUnknownException e) {
                if (!ownsActivePrompt) {
                    registered.blockRelease();
                }
                throw e;
            } catch (DaemonProtocolException e) {
                if (!ownsActivePrompt) {
                    registered.blockRelease();
                }
                throw new PromptAdmissionUnknownException(e);
            }
        } finally {
            if (!ownsActivePrompt) {
                // The non-owning attempt's window closes only once its ledger
                // 所有者でない試行の区間を閉じるのは、台帳の
                // decision has landed — the 202 republish above or a concluded
                // 判断（上の 202 による再登録、または確定した
                // refusal — so an owning release can never drop the joined
                // 拒否）を反映した後だけである。所有者が解放して、
                // entry out from under the republish. A definitive refusal
                // 参加先の記録が再登録の直前に失われることはない。
                // then discharges the release an owning arm owed: every
                // 拒否が確定したら、所有者側に保留されていた解放を
                // concluded attempt proved the prompt was never admitted, so
                // 実行する。完了した全試行で受付がなかったと証明された
                // the settled marker must not veto later identities; a
                // ので、そのマーカーが以後の別の識別情報を拒否して
                // journal replay answered after the terminal event
                // はならない。終了イベント後にジャーナルから応答した
                // discharges it the same way — the turn is over, so
                // 再生でも同様に解放する。ターンは終わっていて、
                // nothing later clears the marker.
                // 今後マーカーを解除する契機がないためである。
                registered.endSend();
                if (definitiveRefusal || terminalReplay.get()) {
                    dischargeOwedRelease(session.getHarnessSessionId(),
                            registered);
                }
            }
        }
    }

    public PromptReceipt continueManagedRuntime(HarnessSessionRef session,
            String promptId, String checkpointId, String activationId) {
        HarnessSessionRef ref = requireSessionRef(session);
        String stablePromptId = requireUuid(promptId, "promptId");
        String checkpoint = requireBoundedRecoveryText(checkpointId,
                "checkpointId");
        String activation = requireBoundedRecoveryText(activationId,
                "activationId");
        String operation = "POST /session/:id/managed-runtime/continue";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId())
                        + "/managed-runtime/continue",
                Map.of("promptId", stablePromptId,
                        "checkpointId", checkpoint,
                        "activationId", activation),
                ref.getHarnessSessionId(), ref.getHarnessClientId(),
                operation);
        return parseManagedRuntimeAdmission(response, stablePromptId,
                operation, "continuation");
    }

    public Map<String, Object> mcpManagement(HarnessSessionRef session) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "GET /session/:id/mcp/management";
        HttpSupport.Response response = sendRead(sessionPath(ref.getHarnessSessionId()) + "/mcp/management", ref, operation);
        DaemonClient.requireStatus(response, 200, operation);
        Map<String, Object> result = JsonSupport.parseObject(response.getBody(), operation);
        if (!ref.getHarnessSessionId().equals(result.get("sessionId"))) {
            throw new DaemonProtocolException("Hosted MCP management names a different Session");
        }
        return result;
    }

    public Map<String, Object> manageMcp(HarnessSessionRef session, Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "POST /session/:id/mcp/management";
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/mcp/management",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(), operation);
        try {
            DaemonClient.requireStatus(response, 202, operation);
            Map<String, Object> result = JsonSupport.parseObject(response.getBody(), operation);
            if (!ref.getHarnessSessionId().equals(result.get("sessionId"))
                    || !body.get("operationId").equals(JsonSupport.requiredObject(result, "operation", operation).get("operationId"))) {
                throw new DaemonProtocolException("Hosted MCP management names a different operation");
            }
            return result;
        } catch (DaemonProtocolException error) {
            throw new MutationOutcomeUnknownException(operation, error);
        }
    }

    /** Registers or unregisters the Session's client filesystem relay. （Session のクライアントファイルシステムリレーを登録または登録解除する。） */
    public Map<String, Object> clientFilesOperation(HarnessSessionRef session, Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "POST /session/:id/client-files";
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/client-files",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(), operation);
        DaemonClient.requireStatus(response, 200, operation);
        return JsonSupport.parseObject(response.getBody(), operation);
    }

    public Map<String, Object> mcpManagementOperation(HarnessSessionRef session, String operationId) {
        HarnessSessionRef ref = requireSessionRef(session);
        String id = requireUuid(operationId, "operationId");
        String operation = "GET /session/:id/mcp/management/operations/:operationId";
        HttpSupport.Response response = sendRead(sessionPath(ref.getHarnessSessionId())
                + "/mcp/management/operations/" + id, ref, operation);
        DaemonClient.requireStatus(response, 200, operation);
        Map<String, Object> result = JsonSupport.parseObject(response.getBody(), operation);
        if (!ref.getHarnessSessionId().equals(result.get("sessionId"))
                || !id.equals(JsonSupport.requiredObject(result, "operation", operation).get("operationId"))) {
            throw new DaemonProtocolException("Hosted MCP management names a different operation");
        }
        return result;
    }

    /** Applies a full package selection to an idle, already bound Session. （すでにバインドされ、アイドル状態の Session にパッケージの選択内容一式を適用する。） */
    public Map<String, Object> applyExtensions(HarnessSessionRef session, Map<String, Object> body) {
        return extensionMutation(session, "/extensions/management", body);
    }

    public Map<String, Object> continueExtensionOperation(HarnessSessionRef session, String operationId, boolean recoverPrevious) {
        String id = requireUuid(operationId, "operationId");
        return extensionMutation(session, "/extensions/management/operations/" + id
                + (recoverPrevious ? "/recover-previous" : "/continue"), Map.of("operationId", id));
    }

    public Map<String, Object> extensionManagement(HarnessSessionRef session) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "GET /session/:id/extensions/management";
        HttpSupport.Response response = sendRead(sessionPath(ref.getHarnessSessionId()) + "/extensions/management", ref, operation);
        DaemonClient.requireStatus(response, 200, operation);
        Map<String, Object> result = JsonSupport.parseObject(response.getBody(), operation);
        if (!ref.getHarnessSessionId().equals(result.get("sessionId"))) {
            throw new DaemonProtocolException("Extension snapshot names another Session");
        }
        return result;
    }

    public Map<String, Object> runtimeSkillCandidates(HarnessSessionRef session) {
        return runtimeSkillRead(session, "/extensions/skills/candidates");
    }

    public Map<String, Object> runtimeSkillSnapshot(HarnessSessionRef session, Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "POST /session/:id/extensions/skills/snapshot";
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/extensions/skills/snapshot",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(), operation, Duration.ofMinutes(10));
        DaemonClient.requireStatus(response, 200, operation);
        return runtimeSkillResponse(response, ref, operation);
    }

    public Map<String, Object> runtimeSkillArchive(HarnessSessionRef session, String operationId, String preparationId,
            String bindingId, String generation, long offset) {
        String id = requireUuid(preparationId, "preparationId");
        String op = requireUuid(operationId, "operationId");
        if (bindingId == null || !CLIENT_ID_PATTERN.matcher(bindingId).matches() || generation == null
                || !generation.matches("[1-9][0-9]{0,15}") || offset < 0 || offset > 100L * 1024 * 1024) {
            throw new IllegalArgumentException("Invalid Runtime Skill archive request");
        }
        return runtimeSkillRead(session, "/extensions/skills/archives/" + id + "?operationId=" + op
                + "&bindingId=" + encodeQuery(bindingId) + "&generation=" + generation + "&offset=" + offset);
    }

    private Map<String, Object> runtimeSkillRead(HarnessSessionRef session, String suffix) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "GET /session/:id/extensions/skills";
        HttpSupport.Response response = sendRead(sessionPath(ref.getHarnessSessionId()) + suffix, ref, operation);
        DaemonClient.requireStatus(response, 200, operation);
        return runtimeSkillResponse(response, ref, operation);
    }

    private Map<String, Object> runtimeSkillResponse(HttpSupport.Response response, HarnessSessionRef session, String operation) {
        Map<String, Object> result = JsonSupport.parseObject(response.getBody(), operation);
        if (!session.getHarnessSessionId().equals(result.get("sessionId"))) {
            throw new DaemonProtocolException("Runtime Skill response names another Session");
        }
        Map<String, Object> owner = JsonSupport.requiredObject(result, "owner", operation);
        String binding = JsonSupport.requiredString(owner, "bindingId", operation);
        String generation = JsonSupport.requiredString(owner, "generation", operation);
        if (!CLIENT_ID_PATTERN.matcher(binding).matches() || !generation.matches("[1-9][0-9]{0,15}")) {
            throw new DaemonProtocolException("Invalid Runtime Skill owner");
        }
        return result;
    }

    private Map<String, Object> extensionMutation(HarnessSessionRef session, String suffix, Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String id = requireUuid(JsonSupport.requiredString(body, "operationId", "Extension apply"), "operationId");
        String operation = "POST /session/:id" + suffix;
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + suffix,
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(), operation);
        try {
            DaemonClient.requireStatus(response, 202, operation);
            Map<String, Object> result = JsonSupport.parseObject(response.getBody(), operation);
            if (!ref.getHarnessSessionId().equals(result.get("sessionId"))
                    || !id.equals(JsonSupport.requiredObject(result, "operation", operation).get("operationId"))) {
                throw new DaemonProtocolException("Extension snapshot names another operation");
            }
            return result;
        } catch (DaemonProtocolException error) {
            throw new MutationOutcomeUnknownException(operation, error);
        }
    }

    /** Instance-scoped work: these calls never create or load a Session attachment. （インスタンス単位の操作。これらの呼び出しで Session への接続が作成・読み込みされることはない。） */
    public Map<String, Object> submitSideQuery(Map<String, Object> body) {
        return sideQueryCall("/side-queries", body, 202, requireBoundedRecoveryText((String) body.get("queryId"), "queryId"));
    }

    public Map<String, Object> readSideQuery(String queryId, Map<String, Object> claim) {
        return sideQueryCall("/side-queries/" + java.net.URLEncoder.encode(
                requireBoundedRecoveryText(queryId, "queryId"), StandardCharsets.UTF_8) + "/status",
                Map.of("claim", claim), 200, queryId);
    }

    public Map<String, Object> cancelSideQuery(String queryId, Map<String, Object> claim) {
        return sideQueryCall("/side-queries/" + java.net.URLEncoder.encode(
                requireBoundedRecoveryText(queryId, "queryId"), StandardCharsets.UTF_8) + "/cancel",
                Map.of("claim", claim), 202, queryId);
    }

    private Map<String, Object> sideQueryCall(String path, Map<String, Object> body, int expectedStatus, String queryId) {
        if (!capabilities().getFeatures().contains("side-query/1")) {
            throw new DaemonProtocolException("Hosted side-query capability is required");
        }
        String operation = "POST " + path;
        var response = sendMutation(path, body, capabilities.getBootId(), null, operation);
        requireMutationStatus(response, expectedStatus, operation);
        var result = JsonSupport.parseObject(response.getBody(), operation);
        if (!queryId.equals(result.get("queryId")) || !(result.get("active") instanceof Boolean)
                || !List.of("accepted", "running", "settled").contains(result.get("state"))) {
            throw new DaemonProtocolException("Invalid side-query response");
        }
        return result;
    }

    public Map<String, Object> compressContext(HarnessSessionRef session, Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        if (!capabilities().getFeatures().contains("context-compression/1")) {
            throw new DaemonProtocolException("Hosted context compression capability is required");
        }
        String operation = "POST /session/:id/context/compress";
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/context/compress",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(), operation);
        DaemonClient.requireStatus(response, 202, operation);
        try {
            return contextCompressionResponse(response, body.get("operationId"));
        } catch (DaemonProtocolException error) {
            throw new MutationOutcomeUnknownException(operation, error);
        }
    }

    public Map<String, Object> readContextCompression(HarnessSessionRef session, String operationId) {
        HarnessSessionRef ref = requireSessionRef(session);
        String id = requireBoundedRecoveryText(operationId, "operationId");
        String operation = "GET /session/:id/context/compressions/:operationId";
        HttpSupport.Response response = sendRead(sessionPath(ref.getHarnessSessionId())
                + "/context/compressions/" + java.net.URLEncoder.encode(id, StandardCharsets.UTF_8), ref, operation);
        DaemonClient.requireStatus(response, 200, operation);
        return contextCompressionResponse(response, id);
    }

    private static Map<String, Object> contextCompressionResponse(HttpSupport.Response response, Object operationId) {
        Map<String, Object> json = JsonSupport.parseObject(response.getBody(), "context compression response");
        if (!JsonSupport.requiredString(json, "operationId", "context compression").equals(operationId)) {
            throw new DaemonProtocolException("Hosted Harness returned a different compression operation");
        }
        String status = JsonSupport.requiredString(json, "status", "context compression");
        if (!List.of("pending", "running", "recovery_blocked", "completed", "failed").contains(status)) {
            throw new DaemonProtocolException("Hosted Harness returned an invalid compression status");
        }
        return json;
    }

    /**
     * H6b/H6c: one automation operation onto the Session's journal (the
     * control plane's verbs). The Hosted side commits through its funnel and
     * answers 202 with the settled result; a non-2xx answer surfaces as a
     * {@link DaemonHttpException} the caller translates, and anything
     * ambiguous is an unknown outcome to retry, never to guess at.
     *
     * 日本語
     * H6b/H6c：制御プレーンの操作のうち、自動化操作 1 件を Session の
     * ジャーナルに記録する。Hosted 側は共通の書き込み経路で
     * コミットし、結果が確定したら 202 と結果を返す。2xx 以外は
     * 呼び出し元が変換する {@link DaemonHttpException} となり、
     * 曖昧な場合は結果を推測せず、不明として再試行する。
     */
    public Map<String, Object> runAutomationOperation(HarnessSessionRef session,
            Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "POST /session/:id/automations/operations";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId())
                        + "/automations/operations",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(),
                operation);
        DaemonClient.requireStatus(response, 202, operation);
        try {
            Map<String, Object> json = JsonSupport.parseObject(
                    response.getBody(), "automation operation response");
            String state = JsonSupport.requiredString(json, "state",
                    "automation operation");
            if (!"settled".equals(state)) {
                throw new DaemonProtocolException(
                        "Hosted Harness did not settle the automation operation");
            }
            String operationId = JsonSupport.requiredString(json,
                    "operationId", "automation operation");
            if (!operationId.equals(body.get("operationId"))) {
                throw new DaemonProtocolException(
                        "Hosted Harness settled a different automation operation");
            }
            return json;
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
    }

    /**
     * H4b: one child operation onto the Session's journal (the control
     * plane's verbs). The Hosted side commits through its funnel and
     * answers 202 once settled; anything ambiguous is an unknown outcome
     * for the caller to retry, never to guess at.
     *
     * 日本語
     * H4b：制御プレーンの子に関する操作 1 件を Session の
     * ジャーナルに記録する。Hosted 側は共通の書き込み経路で
     * コミットし、結果が確定したら 202 を返す。曖昧な場合
     * は呼び出し元が結果を推測せず、不明として再試行する。
     */
    public void runChildOperation(HarnessSessionRef session,
            Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "POST /session/:id/children/operations";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId())
                        + "/children/operations",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(),
                operation);
        try {
            DaemonClient.requireStatus(response, 202, operation);
            Map<String, Object> json = JsonSupport.parseObject(
                    response.getBody(), "child operation response");
            String state = JsonSupport.requiredString(json, "state",
                    "child operation");
            if (!"settled".equals(state)) {
                throw new DaemonProtocolException(
                        "Hosted Harness did not settle the child operation");
            }
            String operationId = JsonSupport.requiredString(json,
                    "operationId", "child operation");
            if (!operationId.equals(body.get("operationId"))) {
                throw new DaemonProtocolException(
                        "Hosted Harness settled a different child operation");
            }
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
    }

    /**
     * H4d-b: one session message operation onto the Session's journal (the
     * message relay's verbs). The Hosted side commits through its funnel
     * and answers 202 once settled, carrying the settled body — H4e-b3's
     * command verbs answer it with the lead's reply document, which the
     * relay copies back to the member. A non-2xx answer surfaces as a
     * {@link DaemonHttpException}, and anything ambiguous is an unknown
     * outcome for the caller to retry, never to guess at.
     *
     * 日本語
     * H4d-b：メッセージリレーのセッションメッセージ操作 1
     * 件を Session のジャーナルに記録する。Hosted 側は共通の
     * 書き込み経路でコミットし、確定後に 202 と確定した
     * 本文を返す。H4e-b3 のコマンド操作ではリードの返信文書を
     * 返し、リレーがその文書をメンバーにコピーして返す。
     * 2xx 以外は {@link DaemonHttpException} となり、曖昧な場合
     * は呼び出し元が結果を推測せず、不明として再試行する。
     */
    public Map<String, Object> runMessageOperation(HarnessSessionRef session,
            Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "POST /session/:id/messages/operations";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId())
                        + "/messages/operations",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(),
                operation);
        try {
            DaemonClient.requireStatus(response, 202, operation);
            Map<String, Object> json = JsonSupport.parseObject(
                    response.getBody(), "message operation response");
            String state = JsonSupport.requiredString(json, "state",
                    "message operation");
            if (!"settled".equals(state)) {
                throw new DaemonProtocolException(
                        "Hosted Harness did not settle the message operation");
            }
            String operationId = JsonSupport.requiredString(json,
                    "operationId", "message operation");
            if (!operationId.equals(body.get("operationId"))) {
                throw new DaemonProtocolException(
                        "Hosted Harness settled a different message operation");
            }
            return json;
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
    }

    /**
     * H5b/H5c: one channel operation onto the Session's journal (the control
     * plane's verbs). The Hosted side commits through its funnel and answers
     * 202 with the settled result; a non-2xx answer surfaces as a
     * {@link DaemonHttpException} the caller translates, and anything
     * ambiguous is an unknown outcome to retry, never to guess at.
     *
     * 日本語
     * H5b/H5c：制御プレーンのチャネル操作 1 件を Session の
     * ジャーナルに記録する。Hosted 側は共通の書き込み経路で
     * コミットし、結果が確定したら 202 と結果を返す。2xx 以外は
     * 呼び出し元が変換する {@link DaemonHttpException} となり、
     * 曖昧な場合は結果を推測せず、不明として再試行する。
     */
    public Map<String, Object> runChannelOperation(HarnessSessionRef session,
            Map<String, Object> body) {
        HarnessSessionRef ref = requireSessionRef(session);
        String operation = "POST /session/:id/channels/operations";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId())
                        + "/channels/operations",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(),
                operation);
        DaemonClient.requireStatus(response, 202, operation);
        try {
            Map<String, Object> json = JsonSupport.parseObject(
                    response.getBody(), "channel operation response");
            String state = JsonSupport.requiredString(json, "state",
                    "channel operation");
            if (!"settled".equals(state)) {
                throw new DaemonProtocolException(
                        "Hosted Harness did not settle the channel operation");
            }
            String operationId = JsonSupport.requiredString(json,
                    "operationId", "channel operation");
            if (!operationId.equals(body.get("operationId"))) {
                throw new DaemonProtocolException(
                        "Hosted Harness settled a different channel operation");
            }
            return json;
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
    }

    public PromptReceipt cancelManagedRuntime(CancelManagedRuntime request) {
        if (request == null) {
            throw new IllegalArgumentException("request must not be null");
        }
        HarnessSessionRef ref = requireSessionRef(request.getSession());
        String operation = "POST /session/:id/managed-runtime/cancel";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId())
                        + "/managed-runtime/cancel",
                request.toJson(), ref.getHarnessSessionId(),
                ref.getHarnessClientId(), operation);
        return parseManagedRuntimeAdmission(response, request.getPromptId(),
                operation, "cancellation");
    }

    private PromptReceipt parseManagedRuntimeAdmission(
            HttpSupport.Response response, String promptId, String operation,
            String action) {
        String context = "managed Runtime " + action;
        try {
            DaemonClient.requireStatus(response, 200, operation);
            Map<String, Object> json = JsonSupport.parseObject(
                    response.getBody(), context + " response");
            if (!JsonSupport.requiredBoolean(json, "accepted", context)) {
                throw new DaemonProtocolException(
                        "Hosted Harness did not admit the Runtime " + action);
            }
            String responsePromptId = parseWireUuid(
                    JsonSupport.requiredString(json, "promptId", context),
                    context + ".promptId");
            if (!promptId.equals(responsePromptId)) {
                throw new DaemonProtocolException(
                        "Hosted Harness returned a different " + action
                                + " promptId");
            }
            return new PromptReceipt(responsePromptId,
                    JsonSupport.requiredNonNegativeLong(json, "lastEventId",
                            context),
                    requireEventEpoch(JsonSupport.requiredString(json,
                            "eventEpoch", context), false));
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
    }

    public HarnessEventStream streamEvents(StreamHarnessEvents request) {
        if (request == null) {
            throw new IllegalArgumentException("request must not be null");
        }
        ensureOpen();
        HarnessSessionRef session = requireSessionRef(request.getSession());
        // The ref carries the watermark parseSession already validated, so
        // この参照は parseSession が検証済みのウォーターマークを
        // a caller that omits the resume pair still gets the epoch fence
        // 保持する。呼び出し元が再開位置と epoch の組を省略しても、
        // from it rather than silently disabling the check.
        // epoch の照合を暗黙に無効にせず、参照の値で境界を検査する。
        String fenceEpoch = request.getEventEpoch() != null
                ? request.getEventEpoch()
                : session.getHarnessEventEpoch();
        // An explicit cursor always wins, including a deliberate 0 (replay
        // カーソルを明示した場合は常に優先する。
        // from the beginning); only an omitted cursor falls back to the
        // 先頭から再生するための 0 も有効で、参照の
        // ref's watermark.
        // ウォーターマークを使うのはカーソル省略時だけである。
        Long requestedCursor = request.getLastEventId();
        long cursor = requestedCursor != null
                ? requestedCursor
                : (session.getHarnessLastEventId() == null
                        ? 0
                        : session.getHarnessLastEventId());
        String path = sessionPath(session.getHarnessSessionId()) + "/events"
                + (request.isSnapshot() ? "?snapshot=1" : "");
        HttpRequest.Builder builder = sessionRequestBuilder(path, session)
                .header("Accept", "text/event-stream")
                .header("Accept-Encoding", "identity")
                .header("Cache-Control", "no-cache")
                .header("Last-Event-ID", Long.toString(cursor))
                .timeout(requestTimeout)
                .GET();
        if (fenceEpoch != null) {
            builder.header(EVENT_EPOCH_HEADER, fenceEpoch);
        }
        HttpResponse<InputStream> response;
        try {
            response = httpClient.send(builder.build(),
                    HttpResponse.BodyHandlers.ofInputStream());
        } catch (IOException e) {
            throw new DaemonTransportException(
                    "GET /session/:id/events transport failed", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DaemonTransportException(
                    "GET /session/:id/events was interrupted", e);
        } catch (RejectedExecutionException e) {
            throw new DaemonTransportException(
                    "Hosted Harness HTTP executor is saturated", e);
        }
        try {
            validateGeneration(response.headers(), response.statusCode());
        } catch (HostedHarnessGenerationException e) {
            // A proven generation change means every local record for that
            // 世代変更が確定すれば、当該接続先の
            // peer is dead, the admission ledger included — the same rule
            // ローカル記録は受付台帳も含めてすべて無効となる。
            // the shared mutation channel follows.
            // 共通の状態変更用通信経路と同じ規則である。
            closeQuietly(response.body());
            discardLocalSessionState(session.getHarnessSessionId());
            throw e;
        } catch (RuntimeException e) {
            closeQuietly(response.body());
            throw e;
        }
        if (response.statusCode() != 200) {
            String body = HttpSupport.readError(response.body(),
                    "GET /session/:id/events");
            closeQuietly(response.body());
            throw new DaemonHttpException("GET /session/:id/events",
                    response.statusCode(), body);
        }
        try {
            DaemonSessionClient.validateSseHeaders(response.headers());
            String eventEpoch = requireEventEpoch(
                    response.headers().firstValue(EVENT_EPOCH_HEADER)
                            .orElse(null), false);
            if (fenceEpoch != null && !fenceEpoch.equals(eventEpoch)) {
                throw new DaemonProtocolException(
                        "Hosted Harness SSE event epoch changed");
            }
            HarnessEventStream stream = new HarnessEventStream(this, session,
                    response.body(), maximumSseFrameBytes, cursor,
                    eventEpoch);
            registerStream(stream);
            stream.startIdleWatchdog();
            // A client.close() that flipped closed before this
            // この登録より前に client.close() が終了済みフラグを設定すると、
            // registration could not see the stream in its snapshot and
            // そのスナップショットにはこのストリームが入らない。
            // already drained the scheduler, so its watchdog would never
            // スケジューラーもすでに停止して監視は動かないので、待機中の
            // tick: close it here instead of stranding a parked reader.
            // リーダーを取り残さないよう、ここでストリームを閉じる。
            if (closed.get()) {
                stream.closeQuietly();
            }
            return stream;
        } catch (RuntimeException e) {
            closeQuietly(response.body());
            throw e;
        }
    }

    public void cancelTurn(HarnessSessionRef session) {
        HarnessSessionRef ref = requireSessionRef(session);
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId()) + "/cancel",
                Collections.emptyMap(), ref.getHarnessSessionId(),
                ref.getHarnessClientId(),
                "POST /session/:id/cancel");
        requireMutationStatus(response, 204,
                "POST /session/:id/cancel");
    }

    public void cancelTurn(HarnessSessionRef session, String promptId) {
        HarnessSessionRef ref = requireSessionRef(session);
        String targetPromptId = requireUuid(promptId, "promptId");
        if (!capabilities().getFeatures().contains("targeted-cancel/1")) {
            throw new DaemonException("Hosted targeted cancellation is unavailable");
        }
        String operation = "POST /session/:id/cancel";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId()) + "/cancel",
                Map.of("promptId", targetPromptId), ref.getHarnessSessionId(),
                ref.getHarnessClientId(), operation);
        requireMutationStatus(response, 204, operation);
    }

    public HarnessHeartbeat heartbeat(HarnessSessionRef session) {
        HarnessSessionRef ref = requireSessionRef(session);
        AttachmentState state = attachments.get(ref.getHarnessSessionId());
        if (state != null && state.matches(ref)
                && !state.heartbeatInFlight.compareAndSet(false, true)) {
            throw new DaemonException(
                    "Hosted Harness heartbeat is already in flight");
        }
        try {
            return sendHeartbeat(ref);
        } catch (HostedHarnessGenerationException e) {
            // The scheduled heartbeat retires every local record on this
            // 定期ハートビートはこの証拠が得られればすべてのローカル記録を
            // proof; a client built with heartbeatInterval(Duration.ZERO)
            // 失効させる。heartbeatInterval(Duration.ZERO) で作成した
            // has only this entrance, so it must retire them here or the
            // クライアントにはこの経路しかないので、ここで失効させないと、
            // ledger's veto wedges the session for this client's life.
            // クライアントが存続する間、台帳の拒否でセッションが進まなくなる。
            discardLocalSessionState(ref.getHarnessSessionId());
            throw e;
        } finally {
            if (state != null && state.matches(ref)) {
                state.heartbeatInFlight.set(false);
            }
        }
    }

    public HarnessSessionStatus getStatus(HarnessSessionRef session) {
        return getStatus(session, null);
    }

    /** Inspects one original input without submitting, loading or cancelling work. （元の入力 1 件を調べる。作業の送信・読み込み・キャンセルは行わない。） */
    public HarnessSessionStatus getStatus(HarnessSessionRef session, String promptId) {
        HarnessSessionRef ref = requireSessionRef(session);
        String targetPromptId = promptId == null ? null : requireUuid(promptId, "promptId");
        // Snapshot before the remote read: the response describes the point
        // リモートへの照会前にスナップショットを取る。
        // in time when the server evaluated it, so it may only clear the
        // 応答が示すのはサーバーが評価した時点の状態であり、
        // registration that was present when the request was sent. A marker
        // 要求を送った時点で存在した登録だけを解除できる。
        // whose submission is still in flight has not settled: the server
        // 送信中のマーカーは確定していない。サーバーが状態を
        // may admit it after evaluating the status answer, so the snapshot
        // 評価した後でその送信を受け付けることもあるため、
        // says nothing about it.
        // スナップショットからはその結果を判断できない。
        ActivePrompt observed = activePrompts.get(
                ref.getHarnessSessionId());
        // The clock is read before settledness: a beginSend landing between
        // 送信がすべて終了したかを調べる前に時計を読む。スナップショットの 2 回の
        // the two snapshot reads then flips the settled read false, and the
        // 読み取りの間に beginSend が入ると、後の確定状態の読み取りは false に
        // clear below re-checks settledness inside the bin-locked compute,
        // なる。以下の解除時にもビンロック内の compute で確定状態を
        // where the retry's beginSend cannot interleave.
        // 再確認するので、その検査と再試行の beginSend が交錯しない。
        statusSnapshotProbe.run();
        long observedClock = observed != null ? observed.sendClock() : 0;
        boolean observedSettled = observed != null && observed.isSettled();
        String operation = "GET /session/:id/status";
        HttpSupport.Response response = sendRead(statusPath(ref.getHarnessSessionId(), targetPromptId),
                ref.getHarnessSessionId(), ref.getHarnessClientId(), operation);
        HarnessSessionStatus status = parseStatus(response, ref.getHarnessSessionId(), targetPromptId,
                operation);
        if (targetPromptId == null && !status.hasActivePrompt() && observedSettled) {
            // Clear only the exact record the snapshot read, and only while
            // スナップショットで読み取った記録そのものだけを、
            // no send attempt has opened or closed since: the answer
            // 以後に送信試行が一度も開始・終了していなければ
            // describes the evaluation instant, so an attempt that
            // 解除する。応答は評価時点の状態を示すので、
            // concluded during the round trip may postdate it.
            // 往復中に終了した試行の方が後かもしれない。
            activePrompts.compute(ref.getHarnessSessionId(),
                    (sessionId, current) -> current == observed
                            && current.isSettled()
                            && current.sendClock() == observedClock
                            ? null : current);
        }
        return status;
    }

    /**
     * Reads the committed recovery evidence of a Session that this client did
     * not attach, without loading it. Returns null when the Session is not
     * resident in this Harness, or the Harness only answers its attachment.
     * The status exchange is bounded to two seconds or the configured
     * request timeout, whichever is shorter.
     *
     * 日本語
     * このクライアントが接続していない Session のコミット済みの
     * 復旧証跡を、Session を読み込まずに取得する。Session が
     * この Harness に常駐していない場合、または Harness が
     * 接続元にしか回答しない場合は null を返す。状態照会の
     * 上限は 2 秒と設定済み要求タイムアウトの短い方である。
     */
    public HarnessSessionStatus getUnattachedStatus(String harnessSessionId, String promptId) {
        ensureOpen();
        String sessionId = requireUuid(harnessSessionId, "harnessSessionId");
        String targetPromptId = promptId == null ? null : requireUuid(promptId, "promptId");
        String operation = "GET /session/:id/status";
        HttpSupport.Response response = sendRead(statusPath(sessionId, targetPromptId), sessionId, null,
                operation);
        return response.getStatusCode() == 404 ? null
                : parseStatus(response, sessionId, targetPromptId, operation);
    }

    private static String statusPath(String sessionId, String targetPromptId) {
        return sessionPath(sessionId) + "/status"
                + (targetPromptId == null ? "" : "?promptId=" + encodeQuery(targetPromptId));
    }

    private static HarnessSessionStatus parseStatus(HttpSupport.Response response, String sessionId,
            String targetPromptId, String operation) {
        DaemonClient.requireStatus(response, 200, operation);
        Map<String, Object> json = JsonSupport.parseObject(response.getBody(),
                "Hosted Harness status response");
        String responseSessionId = parseWireUuid(
                JsonSupport.requiredString(json, "sessionId", "status"),
                "status.sessionId");
        if (!sessionId.equals(responseSessionId)) {
            throw new DaemonProtocolException(
                    "Hosted Harness status sessionId does not match");
        }
        boolean active = JsonSupport.requiredBoolean(json,
                "hasActivePrompt", "status");
        HarnessSessionStatus status = new HarnessSessionStatus(responseSessionId, active, json);
        if (targetPromptId != null && status.getRecovery() != null
                && !targetPromptId.equals(status.getRecovery().getPromptId())) {
            throw new DaemonProtocolException("Hosted recovery promptId does not match");
        }
        return status;
    }

    /** Retries only the original input's already-terminal cleanup. （元の入力がすでに終了している場合の後片付けだけを再試行する。） */
    public void recheckRecoveryCleanup(HarnessSessionRef session, String promptId) {
        HarnessSessionRef ref = requireSessionRef(session);
        String targetPromptId = requireUuid(promptId, "promptId");
        String operation = "POST /session/:id/recovery/recheck";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId()) + "/recovery/recheck",
                Map.of("promptId", targetPromptId), ref.getHarnessSessionId(),
                ref.getHarnessClientId(), operation);
        requireMutationStatus(response, 202, operation);
        Map<String, Object> body = JsonSupport.parseObject(response.getBody(), "recovery recheck");
        if (!JsonSupport.requiredBoolean(body, "accepted", "recovery recheck")
                || !targetPromptId.equals(JsonSupport.requiredString(body, "promptId", "recovery recheck"))) {
            throw new DaemonProtocolException("Hosted cleanup recheck identity does not match");
        }
    }

    /**
     * Asks the Harness to push a Turn's committed events after {@code afterSequence} to the Session Store,
     * in place of an event stream; the caller has already handed the Turn's dispatch lease to it.
     *
     * 日本語
     * イベントストリームの代わりに、Turn のコミット済みイベントのうち {@code afterSequence} より後のものを Session Store に
     * プッシュするよう Harness に依頼する。呼び出し元は Turn のディスパッチリースをすでに Harness に引き渡している。
     */
    public void pushEvents(HarnessSessionRef session, String turnId, String promptId, String eventEpoch,
            long afterSequence) {
        HarnessSessionRef ref = requireSessionRef(session);
        if (turnId == null || turnId.isEmpty() || turnId.length() > 64 || afterSequence < 0) {
            throw new IllegalArgumentException("Invalid Hosted event push");
        }
        Map<String, Object> body = Map.of("turnId", turnId, "promptId", requireUuid(promptId, "promptId"),
                "eventEpoch", requireNonBlank(eventEpoch, "eventEpoch"), "afterSequence", afterSequence);
        if (!capabilities().getFeatures().contains("holder-channel/1")) {
            throw new DaemonException("Hosted event push is unavailable");
        }
        String operation = "POST /session/:id/events/push";
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/events/push",
                body, ref.getHarnessSessionId(), ref.getHarnessClientId(), operation);
        requireMutationStatus(response, 202, operation);
    }

    public HarnessTranscriptPage getTranscript(GetHarnessTranscript request) {
        if (request == null) {
            throw new IllegalArgumentException("request must not be null");
        }
        HarnessSessionRef ref = requireSessionRef(request.getSession());
        List<String> query = new ArrayList<>();
        if (request.getLimit() != null) {
            query.add("limit=" + request.getLimit());
        }
        if (request.getCursor() != null) {
            query.add("cursor=" + encodeQuery(request.getCursor()));
        }
        if (request.getDirection() != null) {
            query.add("direction=" + request.getDirection());
        }
        String path = sessionPath(ref.getHarnessSessionId()) + "/transcript"
                + (query.isEmpty() ? "" : "?" + String.join("&", query));
        String operation = "GET /session/:id/transcript";
        HttpSupport.Response response = sendRead(path, ref, operation);
        DaemonClient.requireStatus(response, 200, operation);
        Map<String, Object> json = JsonSupport.parseObject(response.getBody(),
                "Hosted Harness transcript response");
        if (JsonSupport.requiredInt(json, "v", "transcript") != 1) {
            throw new DaemonProtocolException(
                    "Unsupported Hosted Harness transcript version");
        }
        String responseSessionId = parseWireUuid(
                JsonSupport.requiredString(json, "sessionId", "transcript"),
                "transcript.sessionId");
        if (!ref.getHarnessSessionId().equals(responseSessionId)) {
            throw new DaemonProtocolException(
                    "Hosted Harness transcript sessionId does not match");
        }
        List<Object> events = JsonSupport.optionalList(json, "events");
        if (events == null) {
            throw new DaemonProtocolException(
                    "transcript.events must be an array");
        }
        return new HarnessTranscriptPage(responseSessionId, events,
                JsonSupport.optionalString(json, "nextCursor"),
                JsonSupport.requiredBoolean(json, "hasMore", "transcript"),
                json);
    }

    public Map<String, Object> settleLifecycle(HarnessSessionRef session, Map<String, Object> request) {
        HarnessSessionRef ref = requireSessionRef(session);
        int version = request.containsKey("protocolVersion") ? JsonSupport.requiredInt(request, "protocolVersion", "lifecycle") : 1;
        if (version != 1 && version != 2) {
            throw new DaemonProtocolException("Unknown Hosted lifecycle protocol");
        }
        boolean v2 = version == 2;
        if (v2 && !("hosted-workspace-shell/1".equals(request.get("toolProfile"))
                || "hosted-workspace-shell/3".equals(request.get("toolProfile"))
                || "hosted-workspace-shell/4".equals(request.get("toolProfile"))
                || "hosted-workspace-mcp/1".equals(request.get("toolProfile"))
                || "hosted-workspace-files/1".equals(request.get("toolProfile")))) {
            throw new DaemonProtocolException("Unsupported Hosted lifecycle profile");
        }
        if (v2 ? !capabilities.getLifecycleV2Profiles().contains(request.get("toolProfile"))
                : capabilities.getLifecycleProtocolVersion() != 1) {
            throw new DaemonProtocolException("Hosted lifecycle capability is required");
        }
        String operation = "POST /session/:id/lifecycle";
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/lifecycle",
                request, ref.getHarnessSessionId(), ref.getHarnessClientId(),
                operation);
        requireMutationStatus(response, 200, operation);
        // Past this point the Harness has answered 200: a failure to decode
        // ここまで進めば Harness はすでに 200 で回答している。受領情報を
        // or match the receipt is a post-answer failure, which the
        // デコードできない、または識別情報が一致しない失敗は応答後の障害であり、
        // coordinator must not read as "the settle never happened".
        // コーディネーターは「確定処理が行われなかった」と解釈してはならない。
        Map<String, Object> receipt;
        try {
            receipt = JsonSupport.parseObject(response.getBody(), operation);
        } catch (DaemonProtocolException error) {
            throw new HostedHarnessSettleAnsweredException(error.getMessage(), error);
        }
        if (!java.util.Objects.equals(request.get("sessionKey"), receipt.get("sessionKey"))
                || !java.util.Objects.equals(request.get("kind"), receipt.get("kind"))
                || v2 && (!java.util.Objects.equals(request.get("phase"), receipt.get("phase"))
                        || JsonSupport.requiredInt(receipt, "protocolVersion", operation) != 2
                        || !java.util.Objects.equals(request.get("toolProfile"), receipt.get("toolProfile"))
                        || !java.util.Objects.equals(JsonSupport.requiredObject(request, "authority", operation).get("operationId"),
                                receipt.get("operationId")))) {
            throw new HostedHarnessSettleAnsweredException(
                    "Hosted lifecycle receipt identity differs", null);
        }
        return receipt;
    }

    public void detachLifecycle(HarnessSessionRef session, Map<String, Object> authority) {
        HarnessSessionRef ref = requireSessionRef(session);
        AttachmentState state = attachments.get(ref.getHarnessSessionId());
        HttpSupport.Response response = sendMutation(sessionPath(ref.getHarnessSessionId()) + "/detach",
                Map.of("authority", authority), ref.getHarnessSessionId(),
                ref.getHarnessClientId(), "POST /session/:id/detach");
        boolean deleted = response.getStatusCode() != 404;
        if (deleted) {
            requireMutationStatus(response, 204, "POST /session/:id/detach");
        }
        if (state != null && state.matches(ref) && attachments.remove(ref.getHarnessSessionId(), state)) {
            state.cancel();
        }
        // The ledger retirement stays out of the attachment gate: a close
        // 台帳の失効は接続が残っていることを条件にしない。
        // refused hosted_turn_active already dropped the attachment while
        // close が hosted_turn_active で拒否された時点で
        // keeping the marker, and a detach whose 204 deleted the session
        // 接続だけが消え、マーカーが残っていることがある。
        // is the last retirement chance for that orphan. A tolerated 404
        // その後で detach の 204 がセッションを削除したなら、
        // collapses an absent session and a client-id mismatch into the
        // ここが孤立したマーカーを失効させる最後の機会である。
        // same answer, so it stays identity-matched — a stale ref's 404
        // 許容される 404 はセッション不在とクライアント ID の
        // must not wipe the marker the session's current owner planted,
        // 不一致を区別できないので、識別情報の一致を条件とする。
        // and retireLedger's re-read also retires a marker this same
        // 古い参照の 404 で現所有者が設置したマーカーを消し
        // identity replanted while the detach was in flight. A 204
        // てはならない。retireLedger は再度読み取るので、
        // instead proves the incarnation this ref addressed is gone —
        // 同じ識別情報で detach の送信中に設置し直したマーカーも
        // the same proof detachSession's 204 rides — so a marker an
        // 失効させる。一方、204 はこの参照が指したセッション実体が
        // abandoned identity planted retires with it, while one the
        // 消えた証拠であり、detachSession の 204 と同じである。
        // current attachment's identity planted stays (see
        // 放棄された識別情報で設置したマーカーは失効させ、現在の接続の
        // retireStaleLedger).
        // 識別情報で設置したものは残す（retireStaleLedger を参照）。
        if (deleted) {
            retireStaleLedger(ref.getHarnessSessionId());
        } else {
            retireLedger(ref.getHarnessSessionId(),
                    ref.getHarnessClientId());
        }
    }

    public void detachLifecycle(String harnessSessionId, Map<String, Object> authority) {
        ensureOpen();
        String sessionId = requireUuid(harnessSessionId, "harnessSessionId");
        AttachmentState state = attachments.get(sessionId);
        HttpSupport.Response response = sendMutation(sessionPath(sessionId) + "/detach",
                Map.of("authority", authority), sessionId, null,
                "POST /session/:id/detach");
        if (response.getStatusCode() != 404) {
            requireMutationStatus(response, 204, "POST /session/:id/detach");
        }
        // Both definitive answers of this headerless detach prove the
        // クライアント ID ヘッダーを伴わないこの detach の
        // incarnation gone — the 204 ran the route's close, and its
        // 確定応答は、どちらもそのセッション実体が消えた証拠となる。
        // tolerated 404 carried no client id, so it can only mean absent.
        // 204 ならルートが close を実行済みで、許容される 404 は
        // Only the attachment observed before the request retires: a
        // クライアント ID を送っていないため不在しか意味しない。
        // re-load that raced the round trip registered a newer one. The
        // 要求前に観測した接続だけを失効させる。往復中に再読み込みが
        // ledger retirement follows the ref overload's 204 rule and does
        // 競合すれば、より新しい接続が登録されている。台帳の失効は参照を
        // not depend on an attachment being present; this overload holds
        // 受け取るオーバーロードの 204 と同じ規則に従い、接続の有無に
        // no client id, so a marker retires exactly when no current
        // 依存しない。このオーバーロードにはクライアント ID がないため、
        // attachment's identity planted it.
        // 現在の接続の識別情報で設置されていないマーカーだけを失効させる。
        discardObservedAttachment(sessionId, state);
        retireStaleLedger(sessionId);
    }

    public void detachSession(HarnessSessionRef session) {
        HarnessSessionRef ref = requireSessionRef(session);
        // sendMutation sits inside the try so the definitive arm below
        // sendMutation を try の中で呼び、世代未検証だが
        // also intercepts the DaemonHttpException sendMutation itself
        // 確定的な応答について sendMutation 自身が
        // raises for an unfenced definitive answer, matching the private
        // 投げる DaemonHttpException も後段の確定結果の分岐で扱う。
        // closeSession. Everything sendMutation lets through is
        // 非公開の closeSession と同じである。sendMutation を
        // definitive; on an outcome-unknown surface the attachment stays:
        // 通過するのは確定した結果だけである。結果不明なら接続は
        // it is the client's only liveness probe for this ref and its
        // 残す。サーバーがまだ状態変更の可否を決定中かもしれず、
        // record that the ref is still attached, while the server may
        // この接続はクライアントにとって、この参照の唯一の
        // still be deciding the mutation.
        // 生存確認手段であり、接続中であることの記録でもある。
        try {
            HttpSupport.Response response = sendMutation(
                    sessionPath(ref.getHarnessSessionId()) + "/detach",
                    Collections.emptyMap(), ref.getHarnessSessionId(),
                    ref.getHarnessClientId(),
                    "POST /session/:id/detach");
            boolean deleted = response.getStatusCode() != 404;
            if (deleted) {
                requireMutationStatus(response, 204,
                        "POST /session/:id/detach");
            }
            removeAttachment(ref);
            // A 204 proves the incarnation this ref addressed is gone, so
            // 204 はこの参照が指したセッション実体が消えたことを
            // a marker planted for it can never be cleared and would veto
            // 示す。そのためのマーカーは今後解除されず、
            // every later identity after the supported load recovery
            // 対応している読み込み復旧経路でこの ID を
            // re-opens this id: it retires regardless of the planting
            // 再び開くと別の識別情報をすべて拒否してしまう。
            // identity, except one the current attachment's identity
            // 従って設置した識別情報に関係なく失効させる。
            // planted (see retireStaleLedger). A tolerated 404 instead
            // ただし、現在の接続の識別情報で設置したものは
            // collapses an absent session and a client-id mismatch into
            // 除く（retireStaleLedger を参照）。許容される 404 は
            // the same answer, so it stays identity-matched: a stale ref's
            // セッション不在とクライアント ID の不一致で
            // tolerated 404 must not wipe the marker the session's current
            // 同じ応答なので、識別情報を照合する。古い参照の 404 で
            // owner planted.
            // 現所有者が設置したマーカーを消してはならない。
            if (deleted) {
                retireStaleLedger(ref.getHarnessSessionId());
            } else {
                retireLedger(ref.getHarnessSessionId(),
                        ref.getHarnessClientId());
            }
        } catch (DaemonHttpException | HostedHarnessGenerationException e) {
            // A definitive refusal retires the attachment but says nothing
            // 拒否が確定すれば接続を失効させる。ただし、
            // about a turn detach leaves running server-side, so the
            // detach 後もサーバーでターンが動いているかは
            // admission ledger stays. A proven generation change means
            // 分からないので、受付台帳は残す。世代変更が
            // every local record for that peer is dead, ledger included.
            // 確認できた場合は、該当接続先のローカル記録は台帳も
            // An outcome-unknown surface keeps both.
            // 含めてすべて無効である。結果不明なら両方残す。
            removeAttachment(ref);
            if (e instanceof HostedHarnessGenerationException) {
                activePrompts.remove(ref.getHarnessSessionId());
            }
            throw e;
        }
    }

    public void updateSessionTitle(HarnessSessionRef session, String title) {
        updateSessionTitle(session, title, null);
    }

    public void updateSessionTitle(HarnessSessionRef session, String title, long revision) {
        if (revision < 1) {
            throw new IllegalArgumentException("title revision must be positive");
        }
        if (capabilities().getTitleProtocolVersion() != 1) {
            throw new DaemonProtocolException("Hosted Harness title protocol version 1 is required");
        }
        updateSessionTitle(session, title, Long.valueOf(revision));
    }

    private void updateSessionTitle(HarnessSessionRef session, String title, Long revision) {
        HarnessSessionRef ref = requireSessionRef(session);
        String value = requireNonBlank(title, "title");
        if (value.length() > 256) {
            throw new IllegalArgumentException(
                    "title must not exceed 256 characters");
        }
        String operation = "POST /session/:id/title";
        HttpSupport.Response response = sendMutation(
                sessionPath(ref.getHarnessSessionId()) + "/title",
                revision == null ? Map.of("title", value)
                        : Map.of("title", value, "managedRenameRevision", revision.toString()),
                ref.getHarnessSessionId(),
                ref.getHarnessClientId(), operation);
        DaemonClient.requireStatus(response, 200, operation);
        Map<String, Object> json = JsonSupport.parseObject(
                response.getBody(), "Hosted Harness title response");
        String responseSessionId = parseWireUuid(
                JsonSupport.requiredString(json, "sessionId", "title"),
                "title.sessionId");
        if (!ref.getHarnessSessionId().equals(responseSessionId)) {
            throw new DaemonProtocolException(
                    "Hosted Harness title response sessionId does not match");
        }
        if (revision != null && !revision.toString().equals(
                JsonSupport.requiredString(json, "managedRenameRevision", "title"))) {
            throw new DaemonProtocolException("Hosted Harness title revision does not match");
        }
        if (!JsonSupport.requiredBoolean(json, "persisted", "title")) {
            throw new DaemonProtocolException(
                    "Hosted Harness did not persist the Session title");
        }
    }

    public void closeSession(HarnessSessionRef session) {
        HarnessSessionRef ref = requireSessionRef(session);
        try {
            boolean deleted = closeSession(ref.getHarnessSessionId(),
                    ref.getHarnessClientId());
            removeAttachment(ref);
            if (deleted) {
                // The 204 deleted the incarnation this ref addressed —
                // 204 はこの参照が指したセッション実体を削除した
                // identity() answers the route only when the client id
                // ことを示す。このルートが削除を受け付けるのは、
                // matches — so a marker planted for it is stale whichever
                // identity() でクライアント ID が一致した場合だけ
                // identity planted it, including one a concurrent
                // である。その実体のためのマーカーは誰が設置した
                // submission planted while the DELETE was in flight; only
                // ものでも古く、DELETE の送信中に並行する送信が
                // a marker the current attachment's identity planted, for
                // 設置したものも同様である。DELETE と競合した
                // a re-load that raced the DELETE, stays (see
                // 再読み込みのために、現在の接続の識別情報が設置した
                // retireStaleLedger).
                // マーカーだけを残す（retireStaleLedger を参照）。
                retireStaleLedger(ref.getHarnessSessionId());
            } else {
                // Identity-matched retirement: a tolerated 404 answers an
                // 識別情報を照合して失効させる。許容される 404 は
                // absent session and a stale ref's client-id mismatch
                // セッション不在と古い参照のクライアント ID の
                // alike, so only a marker this identity planted is
                // 不一致で同じ応答のため、確実に古いのは
                // provably stale.
                // この識別情報が設置したマーカーだけである。
                retireLedger(ref.getHarnessSessionId(),
                        ref.getHarnessClientId());
            }
        } catch (DaemonHttpException | HostedHarnessGenerationException e) {
            // A definitive refusal proves the DELETE did not run — the
            // 確定的な拒否は DELETE が実行されなかったことを
            // session and any turn on it are still alive — so it retires
            // 示す。セッションとそのターンは生きているため、
            // the attachment but keeps the admission ledger: a refusal
            // 接続を失効させても受付台帳は残す。拒否が示すの
            // speaks only to the DELETE, never to a submission still in
            // は DELETE の結果だけで、送信中の要求については
            // flight, and the kept marker is the one record whose veto
            // 何も分からない。マーカーによる拒否を残すことで
            // fails closed. Same rule as detachSession above. A proven
            // 安全側に倒す。上の detachSession と同じ規則である。
            // generation change instead means every local record for that
            // 一方、世代変更が確定すれば当該接続先の
            // peer is dead, including a marker published while the DELETE
            // ローカル記録はすべて無効となり、DELETE の
            // was in flight.
            // 送信中に公開されたマーカーも含まれる。
            removeAttachment(ref);
            if (e instanceof HostedHarnessGenerationException) {
                activePrompts.remove(ref.getHarnessSessionId());
            }
            throw e;
        }
    }

    public void closeSession(String harnessSessionId) {
        ensureOpen();
        String sessionId = requireUuid(harnessSessionId,
                "harnessSessionId");
        // Snapshot the attachment before the DELETE: an arm that lands
        // DELETE の前に接続の状態を記録する。並行する loadSession より後に
        // after a concurrent loadSession may retire only what it observed,
        // 応答を処理する場合、先に観測した接続だけを失効させる。
        // or it wipes the newer caller's attachment — AttachmentState.matches
        // そうしなければ、後の呼び出し元の接続まで消してしまう。
        // cannot key this path because it compares client ids and this
        // AttachmentState.matches はクライアント ID を比較するが、
        // overload holds none. The 204 answers a DELETE dispatched before
        // このオーバーロードには ID がないため使えない。204 は再登録の
        // any such re-registration, so a survivor may belong to a re-opened
        // 前に送信した DELETE への応答なので、残った接続は、相手が今も
        // incarnation whose heartbeats the peer still accepts; when it does
        // ハートビートを受理する再開後のセッション実体に属する可能性がある。
        // not, its heartbeat's definitive hosted_session_not_found 404
        // 受理されない場合は、次のハートビートが hosted_session_not_found の
        // retires it (see scheduleHeartbeat), capping a stale task at one
        // 確定した 404 を受けて接続を失効させる（scheduleHeartbeat を参照）。
        // heartbeat interval. The headerless DELETE is answered with
        // 古いタスクが残るのは最大でもハートビート 1 回分の間隔である。
        // allowMissingClientId, so its success deleted the incarnation
        // ヘッダーのない DELETE には allowMissingClientId で応答するため、
        // outright: the ledger retires with it regardless of the planting
        // 成功時には対象のセッション実体そのものが削除されたと分かる。
        // identity, except a marker the current attachment's identity
        // 台帳のマーカーは設置時の識別情報にかかわらず失効する。
        // planted for a re-load that raced the DELETE (see
        // ただし、DELETE と競合した再読み込みで現在の接続の識別情報が
        // retireStaleLedger).
        // 設置したマーカーは残す（retireStaleLedger を参照）。
        AttachmentState observedAttachment = attachments.get(sessionId);
        try {
            closeSession(sessionId, null);
            discardObservedAttachment(sessionId, observedAttachment);
            retireStaleLedger(sessionId);
        } catch (DaemonHttpException | HostedHarnessGenerationException e) {
            if (e instanceof HostedHarnessGenerationException) {
                // Same proven-restart rule as the ref overload: retire
                // 参照を受け取るオーバーロードと同じく、
                // unconditionally, including a marker or attachment
                // 再起動を確認できたら無条件に失効させる。
                // registered while the DELETE was in flight.
                // DELETE の送信中に登録したマーカーや接続も含む。
                discardLocalSessionState(sessionId);
            } else {
                // Same refusal rule as the ref overload: the refusal proves
                // 参照を受け取るオーバーロードと同じく、
                // the DELETE did not run, so only the observed attachment
                // 拒否は DELETE が実行されなかった証拠なので、
                // retires; the ledger stays as the record of a turn that
                // 先に観測した接続だけを失効させる。ターンは
                // may still be live.
                // まだ動いている可能性があり、その記録として台帳を残す。
                discardObservedAttachment(sessionId, observedAttachment);
            }
            throw e;
        }
    }

    private void discardLocalSessionState(String sessionId) {
        discardObservedAttachment(sessionId, attachments.get(sessionId));
        removeObservedLedger(sessionId, activePrompts.get(sessionId));
    }

    private void discardObservedAttachment(String sessionId,
            AttachmentState observedAttachment) {
        if (observedAttachment != null
                && attachments.remove(sessionId, observedAttachment)) {
            observedAttachment.cancel();
            notifyAttachmentRetirement(observedAttachment.session);
        }
    }

    private void notifyAttachmentRetirement(HarnessSessionRef ref) {
        Consumer<HarnessSessionRef> listener = attachmentRetirementListener;
        if (listener != null) {
            listener.accept(ref);
        }
    }

    // Retire the admission ledger entry a tolerated-404 teardown proved
    // 終了処理で許容される 404 を受け、古くなったと確認できた受付台帳の
    // stale. Only a marker the asking identity planted, and no other
    // 記録を失効させる。要求元の識別情報が設置し、別の識別情報による再試行が
    // identity's retry joined, retires: the Harness answers an absent
    // 一度も参加していないマーカーだけが該当する。Harness は
    // session and a client-id mismatch with the same 404, so a stale ref's
    // セッション不在とクライアント ID の不一致のどちらにも同じ 404 を
    // tolerated 404 must not wipe a marker the session's current owner
    // 返すため、古い参照の 404 で現在の所有者が設置または参加した
    // planted or joined. The decision runs under the marker's bin lock, so
    // マーカーを消してはならない。判断はマーカーのビンロックを
    // a join cannot land between it and the removal.
    // 保持して行うので、判断と削除の間に新たな参加が割り込まない。
    private void retireLedger(String sessionId, String clientId) {
        activePrompts.compute(sessionId, (id, marker) ->
                marker != null && clientId.equals(marker.clientId)
                        && marker.joinedClientId == null
                        ? null : marker);
    }

    // Retire the admission marker a deleting teardown — a detach's or a
    // 対象が消えたことを示す終了処理の応答、すなわち detach
    // DELETE's 204, or a headerless tolerated 404 — made stale. The
    // または DELETE の 204、あるいはヘッダーなしの要求で
    // answer proves the incarnation it addressed is gone, and every
    // 許容される 404 によって古くなった受付マーカーを失効させる。
    // caller has already retired that incarnation's attachment, so a
    // この応答は対象のセッション実体が消えたことを示し、すべての
    // marker no current attachment's identity planted or joined can never
    // 呼び出し元はこの実体への接続をすでに失効させている。現在の
    // be cleared and retires. A marker the current attachment's identity
    // 接続の識別情報が設置も参加もしていないマーカーは今後解除する
    // planted, or joined with a same-identity retry, stays: a re-load may
    // 契機がないため、失効させる。現在の接続の識別情報が設置した
    // have raced the teardown to register that attachment and admit a
    // マーカーと、同じプロンプトの識別情報での再試行により参加した
    // live turn, and vetoing it fails closed. The decision runs under the
    // マーカーは残す。終了処理と競合した再読み込みで接続が登録され、
    // marker's bin lock and reads the attachment there: a re-load
    // 実行中のターンがすでに受け付けられた可能性があり、別の受付を
    // registers its attachment before it can plant or join, so a plant or
    // 拒む方が安全である。マーカーのビンロックを保持して判断し、
    // join the decision observes is always paired with an attachment read
    // その中で接続を読む。再読み込み時には必ず接続登録がマーカーの
    // that observes the registration, and neither can land between the
    // 設置・参加に先行するので、設置・参加を観測した時点では
    // decision and the removal. The terminal-event record stays (see
    // 接続登録も読み取れる。判断と削除の間に設置も参加も割り込まない。
    // terminalPromptIds).
    // 終了イベントの記録は残す（terminalPromptIds を参照）。
    private void retireStaleLedger(String sessionId) {
        activePrompts.compute(sessionId, (id, marker) -> {
            if (marker == null) {
                return null;
            }
            AttachmentState current = attachments.get(id);
            String owner = current != null
                    ? current.session.getHarnessClientId() : null;
            return owner != null && (owner.equals(marker.clientId)
                    || owner.equals(marker.joinedClientId))
                    ? marker : null;
        });
    }

    private void removeObservedLedger(String sessionId,
            ActivePrompt observedLedger) {
        if (observedLedger != null) {
            activePrompts.remove(sessionId, observedLedger);
        }
    }

    // Publish (or join) the admission marker and open the caller's send
    // 1 つのビンロックの下で、受付マーカーの公開または
    // attempt on it under one bin lock. A different prompt holding the slot
    // 既存マーカーへの参加と、呼び出し元による送信試行の開始を
    // is returned untouched, with no attempt opened on it, so the caller
    // 行う。別のプロンプトがスロットを占有していれば、その記録に
    // tells a veto (the returned entry does not match its candidate) from
    // 手を加えず、送信試行も開始せずに返す。返った記録が候補と
    // a registration.
    // 一致するかを見れば、呼び出し元は拒否と登録を区別できる。
    private ActivePrompt registerAdmission(String sessionId,
            ActivePrompt candidate) {
        return activePrompts.compute(sessionId, (id, existing) -> {
            if (existing != null && !existing.matches(candidate)) {
                return existing;
            }
            if (existing != null
                    && !existing.clientId.equals(candidate.clientId)) {
                existing.joinedClientId = candidate.clientId;
            }
            ActivePrompt entry = existing != null ? existing : candidate;
            entry.beginSend();
            return entry;
        });
    }

    // Owning release of an admission marker: drop the shared entry only
    // 受付マーカーを設置した所有者が解放する場合、共有の記録を
    // once no send attempt is open on it. A same-identity retry joins the
    // 削除するのは、その記録を使う送信試行がすべて終了してから
    // owner's entry and only bumps its in-flight counter, so an owning
    // である。同じ識別情報での再試行は所有者の記録に参加し、
    // arm that removed the entry while a retry's send is still open would
    // 処理中の試行数を増やすだけである。再試行の送信中に所有者が
    // strand the retry's 202: the republish keys on the joined instance
    // 記録を消すと、その再試行で 202 を受けても処理できなくなる。
    // and cannot replant a mapping that is already gone, leaving a live
    // 再登録には参加先のインスタンスが必要なので、削除済みの対応を
    // admitted turn with no ledger entry. Every owning-release arm runs
    // 復元できず、受け付けた実行中のターンが台帳から消えてしまう。
    // after this call's own endSend(), so isSettled() is false exactly
    // 所有者の解放処理は必ずこの呼び出しの endSend() の後なので、
    // while another attempt is open.
    // isSettled() が false である間だけ、別の試行が開いている。
    private void releaseOwnedMarker(String sessionId, ActivePrompt marker) {
        activePrompts.compute(sessionId, (id, active) -> {
            if (active != marker) {
                return active;
            }
            if (active.isSettled()) {
                // Honour the same flag dischargeOwedRelease does: a
                // dischargeOwedRelease と同じフラグを確認する。結果不明の
                // conclusion that was outcome-unknown or durably admitted
                // 試行か、永続的な受付が確定した試行があれば解放できない。
                // blocks the release — this promptId may be admitted
                // この promptId はサーバーで受け付けられている可能性が
                // server-side, so the marker keeps vetoing until a status
                // あるため、すべての送信が終了し、かつ時計の値が一致した
                // read (settled and clock-matched) clears it.
                // 状態照会で解除されるまで、マーカーは別の受付を拒み続ける。
                return active.releaseBlocked ? active : null;
            }
            // A sibling attempt still holds the entry open: record the owed
            // 別の試行が記録を使用している間は削除せず、最後の
            // release for the last concluded attempt to discharge instead of
            // 試行が終了した時点で解放できるよう保留を記録する。
            // dropping it — a marker every concluded attempt proved was
            // 終了した試行がすべて未受付と判明した場合、その
            // never admitted must not veto later identities.
            // マーカーが後続の別の識別情報を拒んではならない。
            active.releaseOwed = true;
            return active;
        });
    }

    // Discharge the release an owning arm owed, at the conclusion of a
    // 所有者ではない試行への拒否が確定した時点で、
    // non-owning attempt that was itself definitively refused: retire the
    // 所有者が保留した解放を実行する。開いている送信試行が
    // entry once no send is open on it and no conclusion was
    // なく、結果不明または永続的な受付に
    // outcome-unknown or a durable admission. Runs after this call's own
    // 終わった試行もない場合に限り記録を失効させる。
    // endSend(), so isSettled() is false exactly while another attempt is
    // この呼び出しの endSend() の後に実行するので、
    // still open.
    // isSettled() が false である間だけ別の試行が開いている。
    private void dischargeOwedRelease(String sessionId,
            ActivePrompt marker) {
        activePrompts.compute(sessionId,
                (id, active) -> active == marker && active.isSettled()
                        && active.releaseOwed && !active.releaseBlocked
                        ? null : active);
    }

    private boolean closeSession(String sessionId, String clientId) {
        String operation = "DELETE /session/:id";
        HttpResponse<HttpSupport.Body> raw;
        try {
            raw = send(sessionPath(sessionId), "DELETE", null, clientId);
        } catch (IOException | InterruptedException e) {
            restoreInterrupt(e);
            throw new MutationOutcomeUnknownException(operation, e);
        }
        try {
            validateGeneration(raw.headers(), raw.statusCode());
        } catch (DaemonProtocolException e) {
            // Same classification as the shared mutation channel below:
            // 下の状態変更用の共通経路と同じ分類を使う。
            // an unfenced 2xx or 3xx proves nothing about whether the
            // 世代未検証の 2xx・3xx では状態変更の実行有無を
            // mutation ran, so it is outcome-unknown. A genuine unfenced
            // 証明できないので、結果は不明となる。
            // 4xx refused the request before it reached the route, but it
            // 世代未検証でも実際の 4xx ならルートに届く前に
            // is not the Harness's own answer: it surfaces as the protocol
            // 拒否されたが、Harness 自身からの応答ではない。
            // failure it is, never as a DaemonHttpException consumers key
            // プロトコル障害として通知し、利用側がステータスから
            // terminal verdicts on.
            // 最終判定を下す DaemonHttpException にはしない。
            if (DaemonClient.isAmbiguousMutationStatus(raw.statusCode())
                    || raw.statusCode() < 400) {
                throw new MutationOutcomeUnknownException(operation, e);
            }
            throw e;
        }
        HttpSupport.Response response;
        try {
            response = HttpSupport.consume(raw, operation);
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
        if (response.getStatusCode() == 404) {
            // The headerless DELETE is answered with
            // ヘッダーなしの DELETE には allowMissingClientId で
            // allowMissingClientId, so its tolerated 404 also means the
            // 応答するため、許容される 404 でも対象セッションが
            // session is gone outright. An identity-scoped tolerated 404
            // 消えたと分かる。識別情報を指定した場合は、
            // collapses an absent session and a client-id mismatch into
            // セッション不在とクライアント ID の不一致のどちらに
            // the same answer, so it proves no deletion.
            // も同じ 404 を返すので、削除の証拠にはならない。
            return clientId == null;
        }
        requireMutationStatus(response, 204, operation);
        return true;
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        for (HarnessEventStream stream : new ArrayList<>(streams)) {
            stream.closeQuietly();
        }
        for (AttachmentState state : attachments.values()) {
            state.cancel();
        }
        attachments.clear();
        activePrompts.clear();
        scheduler.shutdownNow();
        heartbeatExecutor.shutdownNow();
        httpExecutor.shutdownNow();
        awaitTermination(scheduler);
        awaitTermination(heartbeatExecutor);
        awaitTermination(httpExecutor);
    }

    void observeEvent(HarnessSessionRef session, DaemonEvent event) {
        if (!"turn_complete".equals(event.getType())
                && !"turn_error".equals(event.getType())) {
            return;
        }
        // Key the terminal clear on the promptId inside the bin lock, not
        // 終了イベントによる解除では、ビンロックの中で promptId を
        // on a snapshotted instance: a same-identity retry's 202 may have
        // 照合する。先に読み取ったインスタンスは使わない。読み取り後、
        // republished a fresh entry since any read, and the turn that just
        // 同じ識別情報での再試行が 202 を受け、記録を新しいインスタンスで
        // ended is the one the ledger tracks regardless of which object
        // 再登録した可能性がある。現在どのオブジェクトが表していても、
        // currently represents it.
        // 台帳が追跡するターンは今終わったものと同じである。
        activePrompts.compute(session.getHarnessSessionId(),
                (sessionId, active) -> {
                    // Written under the same bin lock as the clear: an
                    // 解除と同じビンロックの下で記録する。この終了イベントより後に、
                    // owning same-identity replay answered from the journal
                    // 同じ識別情報での再生にジャーナルが応答しても、
                    // after this terminal event owes no future terminal
                    // 終了イベントはもう来ない。マーカーを設置した再生なら、
                    // event, and its 202 arm retires the marker it planted.
                    // 202 を処理する分岐で自分のマーカーを失効させる。
                    String terminalPromptId = event.terminalPromptId();
                    if (terminalPromptId != null) {
                        terminalPromptIds.put(sessionId, terminalPromptId);
                    }
                    return active != null && event.belongsTo(active.promptId)
                            ? null : active;
                });
    }

    void registerStream(HarnessEventStream stream) {
        streams.add(stream);
    }

    void unregisterStream(HarnessEventStream stream) {
        streams.remove(stream);
    }

    int registeredStreamCount() {
        return streams.size();
    }

    Duration sseIdleTimeout() {
        return sseIdleTimeout;
    }

    boolean advertisesEventKeepalive() {
        return capabilities.getFeatures().contains(EVENT_KEEPALIVE_FEATURE);
    }

    ScheduledThreadPoolExecutor scheduler() {
        return scheduler;
    }

    static String requireUuid(String value, String name) {
        String nonBlank = requireNonBlank(value, name);
        if (!UUID_PATTERN.matcher(nonBlank).matches()) {
            throw new IllegalArgumentException(
                    name + " must be an RFC UUID v1-v5");
        }
        return nonBlank.toLowerCase(Locale.ROOT);
    }

    static String requireDigest(String value, String name) {
        String nonBlank = requireNonBlank(value, name);
        if (!DIGEST_PATTERN.matcher(nonBlank).matches()) {
            throw new IllegalArgumentException(
                    name + " must be sha256:<64 lowercase hex characters>");
        }
        return nonBlank;
    }

    static String requireEventEpoch(String value, boolean optional) {
        if (value == null && optional) {
            return null;
        }
        if (value == null || value.isEmpty()) {
            throw new DaemonProtocolException(
                    "eventEpoch must contain 1-64 URL-safe characters");
        }
        String nonBlank = value;
        if (!EVENT_EPOCH_PATTERN.matcher(nonBlank).matches()) {
            throw new DaemonProtocolException(
                    "eventEpoch must contain 1-64 URL-safe characters");
        }
        return nonBlank;
    }

    private HostedHarnessCapabilities negotiateCapabilities(
            String expectedDigest) {
        HttpSupport.Response response;
        try {
            HttpRequest request = baseRequestBuilder("/capabilities")
                    .header("Accept", "application/json")
                    .header("Accept-Encoding", "identity")
                    .timeout(requestTimeout)
                    .GET()
                    .build();
            HttpResponse<HttpSupport.Body> raw = httpClient.send(request,
                    HttpSupport.bodyHandler());
            response = HttpSupport.consume(raw, "GET /capabilities");
        } catch (IOException e) {
            throw new DaemonTransportException(
                    "GET /capabilities transport failed", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DaemonTransportException(
                    "GET /capabilities was interrupted", e);
        } catch (RejectedExecutionException e) {
            throw new DaemonTransportException(
                    "Hosted Harness HTTP executor is saturated", e);
        }
        DaemonClient.requireStatus(response, 200, "GET /capabilities");
        Map<String, Object> json = JsonSupport.parseObject(response.getBody(),
                "GET /capabilities response");
        if (JsonSupport.requiredInt(json, "v", "capabilities") != 1) {
            throw new DaemonProtocolException(
                    "Unsupported capabilities version");
        }
        List<String> features = JsonSupport.stringList(json, "features");
        if (!JsonSupport.stringList(json, "transports").contains("rest")) {
            throw new DaemonProtocolException(
                    "Hosted Harness does not advertise the REST transport");
        }
        if (!features.contains("hosted_harness_private_v1")) {
            throw new DaemonProtocolException(
                    "Endpoint does not advertise hosted_harness_private_v1");
        }
        // A build that predates message.delta records cannot open the
        // message.delta レコードに対応する前のビルドでは、
        // journals one now writes; refuse it once here instead of failing
        // 現在のビルドが書くジャーナルを開けない。Session を
        // every Session open.
        // 開くたびに失敗するのを避け、ここで一度だけ拒否する。
        if (!features.contains("managed_session_journal_delta_v1")) {
            throw new DaemonProtocolException(
                    "Endpoint does not advertise"
                            + " managed_session_journal_delta_v1");
        }
        Map<String, Object> hosted = JsonSupport.requiredObject(json,
                "hostedHarness", "capabilities");
        Map<String, Object> versions = JsonSupport.requiredObject(hosted,
                "protocolVersions", "capabilities.hostedHarness");
        int current = JsonSupport.requiredInt(versions, "current",
                "capabilities.hostedHarness.protocolVersions");
        List<Object> supportedValues = JsonSupport.optionalList(versions,
                "supported");
        if (supportedValues == null) {
            throw new DaemonProtocolException(
                    "capabilities.hostedHarness.protocolVersions.supported "
                            + "must be an array");
        }
        List<Integer> supported = new ArrayList<>();
        for (Object value : supportedValues) {
            if (!(value instanceof Number)
                    || ((Number) value).intValue()
                            != ((Number) value).longValue()) {
                throw new DaemonProtocolException(
                        "Hosted Harness supported protocol versions must be integers");
            }
            supported.add(((Number) value).intValue());
        }
        if (current != PROTOCOL_VERSION
                || !supported.contains(PROTOCOL_VERSION)) {
            throw new DaemonProtocolException(
                    "Hosted Harness protocol version 1 is not supported");
        }
        String bootId = parseWireUuid(JsonSupport.requiredString(hosted,
                "bootId", "capabilities.hostedHarness"),
                "capabilities.hostedHarness.bootId");
        String digest = parseWireDigest(JsonSupport.requiredString(hosted,
                "capabilityDigest", "capabilities.hostedHarness"),
                "capabilities.hostedHarness.capabilityDigest");
        if (!expectedDigest.equals(digest)) {
            throw new HostedHarnessCapabilityMismatchException(
                    expectedDigest, digest);
        }
        List<String> hostedFeatures = new ArrayList<>();
        if (hosted.containsKey("features")) {
            if (!(hosted.get("features") instanceof List<?>)) {
                throw new DaemonProtocolException("Hosted Harness features must be an array");
            }
            for (Object value : (List<?>) hosted.get("features")) {
                if (!(value instanceof String) || ((String) value).isBlank() || hostedFeatures.contains(value)) {
                    throw new DaemonProtocolException("Invalid Hosted Harness feature");
                }
                hostedFeatures.add((String) value);
            }
        }
        return new HostedHarnessCapabilities(current, supported, bootId,
                digest, hosted.containsKey("lifecycleProtocolVersion")
                        ? JsonSupport.requiredInt(hosted, "lifecycleProtocolVersion", "capabilities.hostedHarness") : 0,
                hosted.containsKey("titleProtocolVersion")
                        ? JsonSupport.requiredInt(hosted, "titleProtocolVersion", "capabilities.hostedHarness") : 0,
                hostedFeatures, parseLifecycleV2Profiles(hosted),
                JsonSupport.optionalString(hosted, "instanceId"));
    }

    private static List<String> parseLifecycleV2Profiles(Map<String, Object> hosted) {
        if (!hosted.containsKey("lifecycleV2Profiles")) {
            return List.of();
        }
        List<Object> values = JsonSupport.optionalList(hosted, "lifecycleV2Profiles");
        if (values == null || values.stream().anyMatch(value -> !(value instanceof String))) {
            throw new DaemonProtocolException("lifecycleV2Profiles must be a string array");
        }
        return values.stream().map(String.class::cast).distinct().collect(java.util.stream.Collectors.toList());
    }

    private HarnessSessionRef parseSession(String body,
            String expectedSessionId, String context) {
        Map<String, Object> json = JsonSupport.parseObject(body, context);
        String sessionId = parseWireUuid(JsonSupport.requiredString(json,
                "sessionId", context), context + ".sessionId");
        if (!expectedSessionId.equals(sessionId)) {
            throw new DaemonProtocolException(
                    context + " returned a different sessionId");
        }
        String clientId = JsonSupport.requiredString(json, "clientId",
                context);
        if (!CLIENT_ID_PATTERN.matcher(clientId).matches()) {
            throw new DaemonProtocolException(
                    context + ".clientId is invalid");
        }
        HarnessRuntimeRecovery runtimeRecovery = parseRuntimeRecovery(json,
                context);
        Long lastEventId = json.containsKey("lastEventId")
                ? JsonSupport.requiredNonNegativeLong(json, "lastEventId",
                        context)
                : null;
        String eventEpoch = requireEventEpoch(
                JsonSupport.optionalString(json, "eventEpoch"), true);
        if ((lastEventId == null) != (eventEpoch == null)) {
            throw new DaemonProtocolException(context
                    + " must carry lastEventId and eventEpoch together");
        }
        if (runtimeRecovery != null && eventEpoch == null) {
            throw new DaemonProtocolException(context
                    + " must carry an event watermark for Runtime recovery");
        }
        return new HarnessSessionRef(
                sessionId,
                clientId,
                capabilities.getBootId(),
                JsonSupport.requiredString(json, "workspaceCwd", context),
                runtimeRecovery,
                lastEventId,
                eventEpoch,
                JsonSupport.optionalString(json, "approvalMode"),
                json.containsKey("recoveryCleanupOnly")
                        && JsonSupport.requiredBoolean(json, "recoveryCleanupOnly", context));
    }

    private HarnessRuntimeRecovery parseRuntimeRecovery(
            Map<String, Object> session, String context) {
        Map<String, Object> metadata = JsonSupport.optionalObject(session,
                "_meta");
        if (metadata == null) {
            return null;
        }
        Map<String, Object> recovery = JsonSupport.optionalObject(metadata,
                MANAGED_RUNTIME_RECOVERY_META_KEY);
        if (recovery == null) {
            return null;
        }
        String phase = boundedRecoveryText(recovery, "phase", context);
        if (!RUNTIME_RECOVERY_PHASES.contains(phase)) {
            throw new DaemonProtocolException(context
                    + "._meta managed Runtime recovery phase is invalid");
        }
        String checkpointId = boundedRecoveryText(recovery,
                "checkpointId", context);
        String activationId = boundedRecoveryText(recovery,
                "activationId", context);
        List<Object> rawExecutions = JsonSupport.optionalList(recovery,
                "executions");
        if (rawExecutions == null || rawExecutions.isEmpty()
                || rawExecutions.size() > 1024) {
            throw new DaemonProtocolException(context
                    + "._meta managed Runtime recovery executions"
                    + " must contain 1-1024 items");
        }
        List<HarnessRuntimeExecutionRecovery> executions = new ArrayList<>();
        for (Object raw : rawExecutions) {
            Map<String, Object> execution = JsonSupport.extensionObject(raw);
            if (execution == null) {
                throw new DaemonProtocolException(context
                        + "._meta managed Runtime recovery execution"
                        + " must be an object");
            }
            String outcome = boundedRecoveryText(execution, "outcome",
                    context);
            if (!RUNTIME_RECOVERY_OUTCOMES.contains(outcome)) {
                throw new DaemonProtocolException(context
                        + "._meta managed Runtime recovery outcome is invalid");
            }
            Map<String, Object> status = JsonSupport.optionalObject(execution,
                    "status");
            if ("known".equals(outcome)) {
                if (status == null
                        || !RUNTIME_EXECUTION_STATES.contains(
                                JsonSupport.requiredString(status, "state",
                                        context))) {
                    throw new DaemonProtocolException(context
                            + "._meta managed Runtime recovery status is invalid");
                }
            } else if (status != null) {
                throw new DaemonProtocolException(context
                        + "._meta unknown Runtime recovery cannot carry status");
            }
            String progressCursor = JsonSupport.optionalString(execution,
                    "progressCursor");
            if (progressCursor != null
                    && !isBoundedRecoveryText(progressCursor)) {
                throw new DaemonProtocolException(context
                        + "._meta managed Runtime progress cursor is invalid");
            }
            executions.add(new HarnessRuntimeExecutionRecovery(
                    boundedRecoveryText(execution, "functionCallId", context),
                    boundedRecoveryText(execution, "toolName", context),
                    boundedRecoveryText(execution, "executionCallId", context),
                    boundedRecoveryText(execution, "runtimeSessionId", context),
                    progressCursor, outcome, status));
        }
        return new HarnessRuntimeRecovery(phase, checkpointId, activationId,
                executions);
    }

    private static String boundedRecoveryText(Map<String, Object> value,
            String field, String context) {
        String result = JsonSupport.requiredString(value, field, context);
        if (!isBoundedRecoveryText(result)) {
            throw new DaemonProtocolException(context + "._meta managed Runtime "
                    + field + " is invalid");
        }
        return result;
    }

    static String requireBoundedRecoveryText(String value,
            String field) {
        String result = requireNonBlank(value, field);
        if (!isBoundedRecoveryText(result)) {
            throw new IllegalArgumentException(
                    field + " must not exceed 512 UTF-8 bytes");
        }
        return result;
    }

    private static boolean isBoundedRecoveryText(String value) {
        return value.indexOf('\0') < 0
                && value.getBytes(StandardCharsets.UTF_8).length <= 512;
    }

    private HttpSupport.Response sendRead(String path,
            HarnessSessionRef session, String operation) {
        return sendRead(path, session.getHarnessSessionId(),
                session.getHarnessClientId(), operation);
    }

    private HttpSupport.Response sendRead(String path, String sessionId,
            String clientId, String operation) {
        try {
            boolean unattached = clientId == null;
            Duration timeout = unattached && requestTimeout.compareTo(UNATTACHED_STATUS_TIMEOUT) > 0
                    ? UNATTACHED_STATUS_TIMEOUT : requestTimeout;
            HttpResponse<HttpSupport.Body> raw = send(path, "GET", null, clientId,
                    timeout, new AtomicBoolean(), unattached);
            validateGeneration(raw.headers(), raw.statusCode());
            return HttpSupport.consume(raw, operation);
        } catch (HostedHarnessGenerationException e) {
            // Only attachment-backed reads can retire local replay identity.
            // ローカルの再生用識別情報を失効させられるのは、接続に基づく読み取りだけである。
            if (clientId != null) {
                discardLocalSessionState(sessionId);
            }
            throw e;
        } catch (IOException e) {
            throw new DaemonTransportException(
                    operation + " transport failed", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DaemonTransportException(
                    operation + " was interrupted", e);
        }
    }

    private HttpSupport.Response sendMutation(String path,
            Map<String, Object> body, String sessionId, String clientId,
            String operation) {
        return sendMutation(path, body, sessionId, clientId, operation,
                requestTimeout);
    }

    private HttpSupport.Response sendMutation(String path,
            Map<String, Object> body, String sessionId, String clientId,
            String operation, Duration timeout) {
        HttpResponse<HttpSupport.Body> raw;
        try {
            raw = send(path, "POST", body, clientId, timeout);
        } catch (IOException | InterruptedException e) {
            restoreInterrupt(e);
            throw new MutationOutcomeUnknownException(operation, e);
        }
        try {
            validateGeneration(raw.headers(), raw.statusCode());
        } catch (HostedHarnessGenerationException e) {
            // A proven generation change means every local record for that
            // 世代変更が確認できたら、その接続先の
            // peer is dead, the admission ledger included: retire it at
            // ローカル記録は受付台帳も含めてすべて無効となる。
            // the channel every mutation shares, or the ledger's veto
            // 全状態変更が通るこの経路で失効させなければ、
            // wedges the session for this client's life. Stays narrower
            // 台帳による拒否でクライアントが存続する間セッションが
            // than DaemonException — outcome-unknown surfaces keep both
            // 進まなくなる。この扱いは DaemonException 全体に
            // records.
            // は広げない。結果不明の場合は両方の記録を残す。
            discardLocalSessionState(sessionId);
            throw e;
        } catch (DaemonProtocolException e) {
            // A response that never passed the fencing middleware cannot
            // 世代を検証するミドルウェアを通過していない、
            // prove the mutation did not reach the Harness when its status
            // ステータスが曖昧な応答では、状態変更要求が Harness に
            // is ambiguous — and an unfenced 2xx or 3xx proves nothing
            // 届かなかったとは断言できない。世代未検証の 2xx・3xx も
            // either, since the intermediary that stripped the boot header
            // 証拠にならない。起動世代のヘッダーを
            // may have forwarded a real success. A genuine unfenced 4xx
            // 取り除いた中継サーバーが実際の成功応答を転送した
            // refused the request before it reached the route, but it is
            // 可能性がある。世代未検証でも実際の 4xx ならルートに
            // not the Harness's own answer: it surfaces as the protocol
            // 届く前の拒否だが、Harness 自身の応答ではない。
            // failure it is, never as a DaemonHttpException — consumers
            // プロトコル障害として通知する。アクション応答の
            // key terminal verdicts (an invalid action response, a
            // 無効やターンの拒否といった最終判定を利用側が
            // rejected turn) on that type's status.
            // ステータスから下す DaemonHttpException にはしない。
            if (DaemonClient.isAmbiguousMutationStatus(raw.statusCode())
                    || raw.statusCode() < 400) {
                throw new MutationOutcomeUnknownException(operation, e);
            }
            throw e;
        }
        HttpSupport.Response response;
        try {
            response = HttpSupport.consume(raw, operation);
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
        if (DaemonClient.isAmbiguousMutationStatus(
                response.getStatusCode())) {
            throw new MutationOutcomeUnknownException(operation,
                    new DaemonHttpException(operation,
                            response.getStatusCode(), response.getBody()));
        }
        return response;
    }

    // The machine-readable code of a definitive prompt refusal, when the
    // プロンプトの確定的な拒否について、通信上の応答に
    // wire answer carries one from the refusal vocabulary.
    // 既知の拒否コードが含まれる場合の機械可読コード。
    private static String refusalCode(String body) {
        String code;
        try {
            code = JsonSupport.optionalString(JsonSupport.parseObject(body,
                    "prompt refusal response"), "code");
        } catch (DaemonProtocolException parseFailure) {
            return null;
        }
        return code != null && REFUSAL_CODE_PATTERN.matcher(code).matches()
                ? code
                : null;
    }

    // A load that fails with a refusal code on the wire is fail-closed, not
    // 読み込みに失敗し、通信上の応答に拒否コードがあれば、
    // ambiguous: the Harness answers with a code only after the failed open
    // 開始を拒否したことが確定する。Harness は失敗した
    // was cleaned up. Transport failures and code-less error bodies keep the
    // 開始処理を片付けてからコードを返す。通信障害やコードの
    // outcome-unknown classification.
    // ないエラー本文では、引き続き結果は不明とする。
    private static RuntimeException namedLoadRefusal(
            MutationOutcomeUnknownException error) {
        if (!(error.getCause() instanceof DaemonHttpException)) {
            return error;
        }
        DaemonHttpException http = (DaemonHttpException) error.getCause();
        String code;
        try {
            code = JsonSupport.optionalString(JsonSupport.parseObject(
                    http.getResponseBody(), "load refusal response"),
                    "code");
        } catch (DaemonProtocolException parseFailure) {
            return error;
        }
        if (code == null || !REFUSAL_CODE_PATTERN.matcher(code).matches()) {
            return error;
        }
        return new HarnessSessionRefusedException(error.getOperation(),
                http.getStatusCode(), code, error);
    }

    private HttpResponse<HttpSupport.Body> send(String path, String method,
            Map<String, Object> body, String clientId)
            throws IOException, InterruptedException {
        return send(path, method, body, clientId, requestTimeout,
                new AtomicBoolean());
    }

    private HttpResponse<HttpSupport.Body> send(String path, String method,
            Map<String, Object> body, String clientId, Duration timeout)
            throws IOException, InterruptedException {
        return send(path, method, body, clientId, timeout,
                new AtomicBoolean());
    }

    private HttpResponse<HttpSupport.Body> send(String path, String method,
            Map<String, Object> body, String clientId, Duration timeout,
            AtomicBoolean dispatched)
            throws IOException, InterruptedException {
        return send(path, method, body, clientId, timeout, dispatched, false);
    }

    private HttpResponse<HttpSupport.Body> send(String path, String method,
            Map<String, Object> body, String clientId, Duration timeout,
            AtomicBoolean dispatched, boolean boundResponseBody)
            throws IOException, InterruptedException {
        HttpRequest.Builder builder = sessionRequestBuilder(path, clientId)
                .header("Accept", "application/json")
                .header("Accept-Encoding", "identity")
                .timeout(timeout);
        if (body == null) {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            builder.header("Content-Type", "application/json; charset=utf-8")
                    .method(method, HttpRequest.BodyPublishers.ofString(
                            JsonSupport.encode(body),
                            StandardCharsets.UTF_8));
        }
        HttpRequest request = builder.build();
        CompletableFuture<HttpResponse<HttpSupport.Body>> pending;
        try {
            pending = httpClient.sendAsync(request, HttpSupport.bodyHandler(path.contains("/extensions/skills/")
                    ? 8 * 1024 * 1024 : HttpSupport.MAXIMUM_JSON_BYTES));
        } catch (RejectedExecutionException e) {
            // sendAsync surfaces a submit-time rejection synchronously —
            // sendAsync は、実行中だが飽和したプールでも
            // for a saturated-but-running pool and a terminated one alike —
            // 終了済みのプールでも、投入時の拒否を同期的に
            // so the request provably never left the JVM and its outcome is
            // 通知する。要求が JVM から送出されていないことを
            // known, not unknown. The caller-supplied executor also runs
            // 証明できるため、結果は確定している。呼び出し元が
            // response delivery, so a rejection reported through the future
            // 指定した executor は応答の引き渡しにも使う。
            // below proves nothing about dispatch and keeps its
            // 下の future を通じて拒否が通知されても送出の
            // outcome-unknown classification.
            // 有無は分からず、結果は引き続き不明である。
            throw new DaemonTransportException(
                    "Hosted Harness HTTP executor is saturated", e);
        }
        // The future exists: the request was accepted for dispatch, so any
        // future が生成された時点で送出のための受付は済んで
        // failure from here on is mid-flight.
        // いる。以降の障害はすべて送信開始後のものとして扱う。
        dispatched.set(true);
        try {
            return boundResponseBody ? pending.get(timeout.toNanos(), TimeUnit.NANOSECONDS) : pending.get();
        } catch (TimeoutException e) {
            pending.cancel(true);
            throw new HttpTimeoutException("Hosted Harness response timed out");
        } catch (InterruptedException e) {
            pending.cancel(true);
            throw e;
        } catch (ExecutionException e) {
            // Mirror HttpClient.send(): an IOException cause surfaces as
            // HttpClient.send() と同じく、原因が IOException なら
            // itself; anything else — including a rejection that lands
            // そのまま通知する。それ以外は、送出後に
            // after dispatch — is an outcome-unknown IOException, never a
            // 起きた拒否も含めて結果不明の IOException と
            // dispatch refusal.
            // し、送出前の拒否としては扱わない。
            Throwable cause = e.getCause();
            if (cause instanceof IOException) {
                throw (IOException) cause;
            }
            throw new IOException(cause);
        }
    }

    private HttpRequest.Builder sessionRequestBuilder(String path,
            HarnessSessionRef session) {
        return sessionRequestBuilder(path, session.getHarnessClientId());
    }

    private HttpRequest.Builder sessionRequestBuilder(String path,
            String clientId) {
        HttpRequest.Builder builder = baseRequestBuilder(path)
                .header(PROTOCOL_HEADER, Integer.toString(PROTOCOL_VERSION))
                .header(BOOT_ID_HEADER, capabilities.getBootId());
        if (clientId != null) {
            builder.header(CLIENT_ID_HEADER, clientId);
        }
        return builder;
    }

    private HttpRequest.Builder baseRequestBuilder(String path) {
        HttpRequest.Builder builder = HttpRequest.newBuilder(
                URI.create(baseUrl + path));
        builder.header("Authorization", "Bearer " + bearerToken);
        return builder;
    }

    private HarnessSessionRef requireSessionRef(HarnessSessionRef session) {
        ensureOpen();
        if (session == null) {
            throw new IllegalArgumentException("session must not be null");
        }
        requireUuid(session.getHarnessSessionId(), "harnessSessionId");
        if (!CLIENT_ID_PATTERN.matcher(
                session.getHarnessClientId()).matches()) {
            throw new IllegalArgumentException("harnessClientId is invalid");
        }
        if (!capabilities.getBootId().equals(
                session.getHarnessBootId())) {
            throw new HostedHarnessGenerationException(
                    session.getHarnessBootId(), capabilities.getBootId());
        }
        return session;
    }

    private HarnessHeartbeat sendHeartbeat(HarnessSessionRef session) {
        String operation = "POST /session/:id/heartbeat";
        HttpSupport.Response response = sendMutation(
                sessionPath(session.getHarnessSessionId()) + "/heartbeat",
                Collections.emptyMap(), session.getHarnessSessionId(),
                session.getHarnessClientId(), operation);
        try {
            DaemonClient.requireStatus(response, 200, operation);
            Map<String, Object> json = JsonSupport.parseObject(
                    response.getBody(), "Hosted Harness heartbeat response");
            String sessionId = parseWireUuid(JsonSupport.requiredString(json,
                    "sessionId", "heartbeat"), "heartbeat.sessionId");
            String clientId = JsonSupport.requiredString(json, "clientId",
                    "heartbeat");
            if (!session.getHarnessSessionId().equals(sessionId)
                    || !session.getHarnessClientId().equals(clientId)) {
                throw new DaemonProtocolException(
                        "Hosted Harness heartbeat identity does not match");
            }
            return new HarnessHeartbeat(sessionId, clientId,
                    JsonSupport.requiredNonNegativeLong(json, "lastSeenAt",
                            "heartbeat"));
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
    }

    private void registerAttachment(HarnessSessionRef session) {
        AttachmentState replacement = new AttachmentState(session);
        AttachmentState previous = attachments.put(
                session.getHarnessSessionId(), replacement);
        if (previous != null) {
            previous.cancel();
        }
        if (!heartbeatInterval.isZero()) {
            long delay = saturatedMillis(heartbeatInterval);
            ScheduledFuture<?> task = scheduler.scheduleWithFixedDelay(
                    () -> scheduleHeartbeat(replacement), delay, delay,
                    TimeUnit.MILLISECONDS);
            replacement.task = task;
            // Removal may have cancelled the attachment before its future
            // future を取得できる前に、登録の削除によって接続がキャンセルされた
            // was available. Complete that cancellation after publication.
            // 可能性がある。future を公開した後で、そのキャンセルを完了させる。
            if (replacement.cancelled.get()) {
                task.cancel(false);
            }
        }
    }

    private void scheduleHeartbeat(AttachmentState state) {
        if (closed.get() || state.cancelled.get()
                || !state.heartbeatInFlight.compareAndSet(false, true)) {
            return;
        }
        try {
            heartbeatExecutor.execute(() -> {
                try {
                    if (!closed.get() && !state.cancelled.get()) {
                        sendHeartbeat(state.session);
                    }
                } catch (HostedHarnessGenerationException e) {
                    // A proven generation change means every local record
                    // 世代変更が確認できたら、その接続先の
                    // for that peer is dead: retire the attachment and the
                    // ローカル記録はすべて無効となる。接続と受付台帳を
                    // admission ledger, or the ledger's veto wedges the
                    // 失効させなければ、クライアントが存続する間、
                    // session for the rest of this client's life.
                    // 台帳による拒否でセッションが進まなくなる。
                    discardLocalSessionState(
                            state.session.getHarnessSessionId());
                } catch (DaemonException e) {
                    // A definitive hosted_session_not_found 404 proves the
                    // hosted_session_not_found の確定した 404 は、
                    // session record is gone server-side — the same proof a
                    // サーバーにセッションの記録が残っていないことを示す。
                    // deleting close or detach rides — so the attachment
                    // 対象を削除する close や detach と同じ証拠なので、
                    // retires itself instead of beating against the dead
                    // この接続を失効させる。消えたセッションにクライアントの
                    // session for the client's lifetime. Any other refusal
                    // 存続中ずっとハートビートを送り続けずに済む。
                    // is transient to the keepalive: the next scheduled
                    // それ以外の拒否は生存確認にとっては一時的で、
                    // heartbeat is a new attempt.
                    // 次に予定されているハートビートで新しく試みる。
                    if (e instanceof DaemonHttpException
                            && ((DaemonHttpException) e).getStatusCode()
                                    == 404
                            && "hosted_session_not_found".equals(
                                    ((DaemonHttpException) e)
                                            .getErrorCode())) {
                        discardObservedAttachment(
                                state.session.getHarnessSessionId(), state);
                    }
                } finally {
                    state.heartbeatInFlight.set(false);
                }
            });
        } catch (RejectedExecutionException e) {
            state.heartbeatInFlight.set(false);
        }
    }

    private void removeAttachment(HarnessSessionRef session) {
        AttachmentState state = attachments.get(session.getHarnessSessionId());
        if (state != null && state.matches(session)
                && attachments.remove(session.getHarnessSessionId(), state)) {
            state.cancel();
            notifyAttachmentRetirement(session);
        }
    }

    private void validateGeneration(HttpHeaders headers, int statusCode) {
        String actual = headers.firstValue(BOOT_ID_HEADER).orElse(null);
        if (actual == null) {
            if (statusCode == 401 || statusCode == 403) {
                return;
            }
            // The serve delegating app answers requests with a bare
            // Runtime の起動中、処理を委譲する serve アプリは、
            // pre-contract 404 while the runtime is still booting — the
            // 世代に関する契約が適用される前の素の 404 を返す。
            // generation contract lives only in the runtime app, so this
            // この契約は Runtime アプリだけが実装するので、ここで
            // is "not ready yet", never a generation change.
            // の 404 は「まだ準備中」を意味し、世代変更を示さない。
            if (statusCode == 404) {
                throw new DaemonTransportException(
                        "Hosted Harness answered a pre-contract 404"
                                + " (still starting)",
                        null);
            }
            throw new DaemonProtocolException(
                    "Hosted Harness response omitted " + BOOT_ID_HEADER
                            + " (HTTP " + statusCode + ")");
        }
        String normalized;
        try {
            normalized = requireUuid(actual, BOOT_ID_HEADER);
        } catch (IllegalArgumentException e) {
            throw new DaemonProtocolException(
                    "Hosted Harness response returned an invalid boot ID", e);
        }
        if (!capabilities.getBootId().equals(normalized)) {
            throw new HostedHarnessGenerationException(
                    capabilities.getBootId(), normalized);
        }
    }

    private static void requireMutationStatus(HttpSupport.Response response,
            int expected, String operation) {
        if (DaemonClient.isAmbiguousMutationStatus(
                response.getStatusCode())) {
            throw new MutationOutcomeUnknownException(operation,
                    new DaemonHttpException(operation,
                            response.getStatusCode(), response.getBody()));
        }
        try {
            DaemonClient.requireStatus(response, expected, operation);
        } catch (DaemonProtocolException e) {
            throw new MutationOutcomeUnknownException(operation, e);
        }
    }

    private static String sessionPath(String sessionId) {
        return "/session/" + encodeQuery(sessionId);
    }

    private static String encodeQuery(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8)
                .replace("+", "%20");
    }

    private static String requireNonBlank(String value, String name) {
        if (value == null || value.trim().isEmpty()) {
            throw new IllegalArgumentException(name + " must not be blank");
        }
        return value;
    }

    private static String parseWireUuid(String value, String name) {
        try {
            return requireUuid(value, name);
        } catch (IllegalArgumentException e) {
            throw new DaemonProtocolException(name + " is invalid", e);
        }
    }

    private static String parseWireDigest(String value, String name) {
        try {
            return requireDigest(value, name);
        } catch (IllegalArgumentException e) {
            throw new DaemonProtocolException(name + " is invalid", e);
        }
    }

    private static String normalizeBaseUri(URI baseUri) {
        if (baseUri == null) {
            throw new IllegalArgumentException("baseUri must not be null");
        }
        String scheme = baseUri.getScheme();
        if (!("http".equalsIgnoreCase(scheme)
                || "https".equalsIgnoreCase(scheme))
                || baseUri.getHost() == null
                || baseUri.getUserInfo() != null
                || baseUri.getQuery() != null
                || baseUri.getFragment() != null) {
            throw new IllegalArgumentException(
                    "baseUri must be an absolute HTTP origin or path without credentials");
        }
        String value = baseUri.toString();
        while (value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        return value;
    }

    private static void restoreInterrupt(Exception exception) {
        if (exception instanceof InterruptedException) {
            Thread.currentThread().interrupt();
        }
    }

    private static void closeQuietly(InputStream input) {
        try {
            input.close();
        } catch (IOException ignored) {
            // The response is already being discarded.
            // 応答の破棄はすでに進行中である。
        }
    }

    static long saturatedMillis(Duration duration) {
        try {
            return Math.max(1L, duration.toMillis());
        } catch (ArithmeticException e) {
            return Long.MAX_VALUE;
        }
    }

    private static ThreadFactory daemonThreadFactory(String prefix) {
        AtomicLong sequence = new AtomicLong();
        return runnable -> {
            Thread thread = new Thread(runnable,
                    prefix + sequence.incrementAndGet());
            thread.setDaemon(true);
            return thread;
        };
    }

    private static void awaitTermination(ExecutorService service) {
        try {
            service.awaitTermination(5, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void ensureOpen() {
        if (closed.get()) {
            throw new IllegalStateException(
                    "HostedHarnessClient is closed");
        }
    }

    private static final class ActivePrompt {
        private final String promptId;
        private final String payloadDigest;
        // The identity that planted this marker: lifecycle teardowns retire
        // このマーカーを設置したクライアントの識別情報。
        // a marker only for the identity that asked, because the Harness
        // Harness はセッション不在とクライアント ID の不一致に
        // answers an absent session and a client-id mismatch with the same
        // 同じ 404 を返すため、ライフサイクルの終了処理でマーカーを
        // 404.
        private final String clientId;
        private final Map<String, Object> modelSelection;
        private final Map<String, Object> approvalSelection;
        // The identity of the latest same-identity retry that joined this
        // 同じプロンプトの識別情報で、異なるクライアント ID から
        // entry from a different client id (a re-load's dispatcher retrying
        // この記録に参加した直近の再試行の識別情報（再読み込み後の
        // the prompt): the entry then speaks for that identity's attempt
        // ディスパッチャーによる再試行）。記録はその識別情報による試行も
        // too, so a teardown of the planting identity must not retire it.
        // 表すため、設置元が終了処理を行っても失効させては
        // Written under the activePrompts bin lock.
        // ならない。activePrompts のビンロックを保持して書き込む。
        private volatile String joinedClientId;
        // Per-attempt admission windows: every send attempt opens one and
        // 受付の可能性がある区間を送信試行ごとに追跡する。試行の
        // its conclusion closes it, so a marker with no send in flight is
        // 開始で区間を開き、終了で閉じる。送信中の試行がないマーカーは
        // settled — a status answer received from then on postdates every
        // 確定状態にあり、それ以降に受け取った状態照会の応答は、
        // admission window this marker tracked. A single shared boolean
        // このマーカーが追跡したすべての区間より後のものとなる。
        // cannot express two overlapping attempts (an owner's in-flight
        // 所有者の送信と、同じ識別情報での再試行の送信が重なり得るため、
        // send and a same-identity retry's), which is why this is a
        // 共有の真偽値では足りず、カウンターを使う。区間を開閉する
        // counter. The clock ticks on every open and close, so a status
        // たびに時計を進めることで、状態照会のスナップショットを
        // read can prove its snapshot is untouched by any attempt since.
        // 取った後にどの試行も開始・終了していないことを確認できる。
        private final AtomicInteger inFlightSends = new AtomicInteger();
        private final AtomicLong sendClock = new AtomicLong();
        // Owed-release bookkeeping for overlapping same-identity attempts:
        // 同じ識別情報の試行が重なったときの解放保留を記録する。
        // an owning release refused while a sibling send is open is owed,
        // 所有者が解放しようとしても別の送信が続いていれば保留し、
        // and the last attempt to conclude discharges it — unless a
        // 最後の試行が終了したときに実行する。ただし、
        // conclusion was outcome-unknown or a durable admission (a 202, or
        // 結果不明か、永続的な受付を示す結果（202 または
        // a hosted_prompt_recovery_required refusal), which blocks it.
        // hosted_prompt_recovery_required の拒否）が 1 件でも
        // Written under the activePrompts bin lock or ahead of the
        // あれば解放できない。読み書きは activePrompts のビンロックを
        // attempt's own endSend, and read the same way.
        // 保持して行うか、その試行自身の endSend の前に行う。
        private volatile boolean releaseOwed;
        private volatile boolean releaseBlocked;

        ActivePrompt(String promptId, String payloadDigest,
                String clientId, Map<String, Object> modelSelection,
                Map<String, Object> approvalSelection) {
            this.promptId = promptId;
            this.payloadDigest = payloadDigest;
            this.clientId = clientId;
            this.modelSelection = modelSelection;
            this.approvalSelection = approvalSelection;
        }

        void beginSend() {
            inFlightSends.incrementAndGet();
            sendClock.incrementAndGet();
        }

        // Mark an outcome-unknown or durably admitted conclusion: it
        // 結果不明または永続的な受付を示す終了結果を記録する。
        // blocks the owed release this entry may carry. Called ahead of the
        // この記録に解放保留があれば、その実行を阻止する。保留を
        // attempt's own endSend so the discharge observes it.
        // 処理するときに見えるよう、この試行の endSend より先に呼ぶ。
        void blockRelease() {
            releaseBlocked = true;
        }

        void endSend() {
            inFlightSends.decrementAndGet();
            sendClock.incrementAndGet();
        }

        boolean isSettled() {
            return inFlightSends.get() == 0;
        }

        long sendClock() {
            return sendClock.get();
        }

        boolean matches(ActivePrompt other) {
            return promptId.equals(other.promptId)
                    && payloadDigest.equals(other.payloadDigest)
                    && java.util.Objects.equals(modelSelection, other.modelSelection)
                    && java.util.Objects.equals(approvalSelection, other.approvalSelection);
        }
    }

    // The terminal-event records, least recently used first; callers wrap
    // 終了イベントの記録を、最も長く参照されていないものから順に
    // it in Collections.synchronizedMap.
    // 保持する。呼び出し元は Collections.synchronizedMap で包んで使う。
    private static final class TerminalRecords
            extends LinkedHashMap<String, String> {
        private static final long serialVersionUID = 1L;

        TerminalRecords() {
            super(16, 0.75f, true);
        }

        @Override
        protected boolean removeEldestEntry(Map.Entry<String, String> eldest) {
            return size() > TERMINAL_RECORD_LIMIT;
        }
    }

    private static final class AttachmentState {
        private final HarnessSessionRef session;
        private final AtomicBoolean heartbeatInFlight = new AtomicBoolean();
        private final AtomicBoolean cancelled = new AtomicBoolean();
        private volatile ScheduledFuture<?> task;

        AttachmentState(HarnessSessionRef session) {
            this.session = session;
        }

        boolean matches(HarnessSessionRef other) {
            return session.getHarnessClientId().equals(
                    other.getHarnessClientId());
        }

        void cancel() {
            cancelled.set(true);
            ScheduledFuture<?> scheduled = task;
            if (scheduled != null) {
                scheduled.cancel(false);
            }
        }
    }

    public static final class Builder {
        private URI baseUri = URI.create("http://127.0.0.1:4170");
        private String bearerToken;
        private String capabilityDigest;
        private Duration connectTimeout = Duration.ofSeconds(10);
        private Duration requestTimeout = Duration.ofSeconds(30);
        private Duration loadTimeout;
        private Duration heartbeatInterval = Duration.ofMinutes(1);
        private Duration sseIdleTimeout = Duration.ofSeconds(45);
        private int maximumSseFrameBytes = 16 * 1024 * 1024;
        private ExecutorService httpExecutorOverride;
        private SSLContext sslContext;
        private HttpClient httpClient;

        private Builder() {
        }

        // Test seam: lets the suite park the HTTP executor deterministically
        // テストでは HTTP executor を確実に待機させ、
        // to stage dispatch- versus delivery-phase rejections.
        // 送出段階と応答引き渡し段階の拒否を個別に再現できる。
        Builder httpExecutorOverride(ExecutorService executor) {
            this.httpExecutorOverride = executor;
            return this;
        }

        /** Uses explicit client identity and trust while retaining HTTPS hostname verification. （クライアントの識別情報と信頼設定を明示し、HTTPS のホスト名検証も有効に保つ。） */
        public Builder sslContext(SSLContext value) {
            this.sslContext = value;
            return this;
        }

        /**
         * Sends every exchange, capability negotiation included, through
         * this client instead of one the builder creates, so {@link
         * #connectTimeout} and {@link #sslContext} do not apply. The caller
         * keeps ownership of it: closing this client leaves it open.
         *
         * 日本語
         * 機能のネゴシエーションを含むすべての通信に、ビルダーが
         * 生成する HTTP クライアントの代わりに指定のものを使う。{@link
         * #connectTimeout} と {@link #sslContext} は適用しない。所有権は呼び出し元にあり、
         * Hosted Harness クライアントを閉じても指定した HTTP クライアントは開いたままである。
         */
        public Builder httpClient(HttpClient value) {
            if (value == null) {
                throw new IllegalArgumentException("httpClient must not be null");
            }
            this.httpClient = value;
            return this;
        }

        public Builder baseUri(URI baseUri) {
            this.baseUri = baseUri;
            return this;
        }

        public Builder bearerToken(String bearerToken) {
            this.bearerToken = bearerToken;
            return this;
        }

        public Builder capabilityDigest(String capabilityDigest) {
            this.capabilityDigest = capabilityDigest;
            return this;
        }

        public Builder connectTimeout(Duration connectTimeout) {
            this.connectTimeout = positive(connectTimeout, "connectTimeout");
            return this;
        }

        public Builder requestTimeout(Duration requestTimeout) {
            this.requestTimeout = positive(requestTimeout, "requestTimeout");
            return this;
        }

        /** A takeover load can take far longer than a steady-state call
         * (it may settle parked Runtime executions), so it gets its own
         *
         * 日本語
         * 引き継ぎのための読み込みは、待機中の Runtime 実行を
         * 確定させることがあり、通常の呼び出しより大幅に長引くため、
         * 専用の上限を設ける。未設定なら {@link #requestTimeout} を使う。
         * ceiling; unset falls back to {@link #requestTimeout}. */
        public Builder loadTimeout(Duration loadTimeout) {
            this.loadTimeout = positive(loadTimeout, "loadTimeout");
            return this;
        }

        public Builder heartbeatInterval(Duration heartbeatInterval) {
            if (heartbeatInterval == null || heartbeatInterval.isNegative()) {
                throw new IllegalArgumentException(
                        "heartbeatInterval must be non-negative");
            }
            this.heartbeatInterval = heartbeatInterval;
            return this;
        }

        /**
         * Bounds how long a consumer parked in {@code next()} waits without
         * any bytes from the peer before the client force-closes the stream
         * and {@code next()} fails with a
         * {@link HostedHarnessStreamIdleException}.
         * Time between {@code next()} calls is not charged: this watchdog
         * never aborts a caller that pauses consumption (an approval wait
         * handled outside the stream, a slow event handler). The peer does
         * not share that patience — the hosted events route ends the SSE
         * response once its write buffer stays full, which this client can
         * only observe as a clean end of stream, so a consumer that stops
         * reading must bound the pause itself and re-open from {@code
         * getLastEventId()}/{@code getEventEpoch()} if the stream ends
         * early. The bound relies on the peer proving liveness during long
         * silent phases, the way the hosted events route's keepalive
         * comments do every 15 seconds, so a custom bound should stay
         * comfortably above that interval. The client arms the watchdog
         * only against a Harness that advertises those keepalives as the
         * {@code event-keepalive/1} feature: against any other, a read stays
         * unbounded whatever this value says. {@link Duration#ZERO}
         * disables the watchdog for callers that own the deadline
         * themselves.
         *
         * 日本語
         * コンシューマーが {@code next()} で待機中、
         * 相手から 1 バイトも届かずに待てる時間の上限。上限を
         * 超えるとクライアントはストリームを強制的に閉じ、
         * {@code next()} は {@link HostedHarnessStreamIdleException} で
         * 失敗する。{@code next()} の呼び出し間隔は含めない。
         * ストリーム外で処理する承認待ちや遅いイベントハンドラーなど、
         * 呼び出し元の読み取り休止を監視処理が中断する
         * ことはない。ただし、Hosted 側のイベント経路は
         * 書き込みバッファーが満杯のままだと SSE 応答を
         * 終了する。クライアントからは通常のストリーム終端に
         * しか見えないので、読み取りを止めるコンシューマーは
         * 自ら休止時間を制限し、早期に終了した場合は {@code
         * getLastEventId()}/{@code getEventEpoch()} から再開する
         * 必要がある。この上限は長い無通信期間も相手が生存を通知する
         * ことを前提とする。Hosted 側のイベント経路は 15 秒ごと
         * に keepalive コメントを送るため、上限を指定する場合はこの
         * 間隔に十分な余裕を持たせる。クライアントが監視するのは、
         * この keepalive への対応を {@code event-keepalive/1} 機能で
         * 通知する Harness に接続した場合だけである。それ以外ではこの
         * 値にかかわらず読み取りは無期限となる。呼び出し元が期限を
         * 管理する場合は {@link Duration#ZERO} で監視を無効にできる。
         */
        public Builder sseIdleTimeout(Duration sseIdleTimeout) {
            if (sseIdleTimeout == null || sseIdleTimeout.isNegative()) {
                throw new IllegalArgumentException(
                        "sseIdleTimeout must be non-negative");
            }
            this.sseIdleTimeout = sseIdleTimeout;
            return this;
        }

        public Builder maximumSseFrameBytes(int maximumSseFrameBytes) {
            if (maximumSseFrameBytes < 1024) {
                throw new IllegalArgumentException(
                        "maximumSseFrameBytes must be at least 1024");
            }
            this.maximumSseFrameBytes = maximumSseFrameBytes;
            return this;
        }

        public HostedHarnessClient build() {
            return new HostedHarnessClient(this);
        }

        private static Duration positive(Duration duration, String name) {
            if (duration == null || duration.isZero()
                    || duration.isNegative()) {
                throw new IllegalArgumentException(name + " must be positive");
            }
            return duration;
        }
    }
}
