package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Binding;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.QueuedRequest;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Registration;
import com.alibaba.qwen.code.managedagent.contracts.clientfiles.ClientFilesModels.Status;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ClientFilesRelay;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PreDestroy;
import org.apache.commons.codec.digest.DigestUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Ephemeral client filesystem registrations. The browser keeps its directory
 * grant and runs the MCP server; this service relays opaque JSON-RPC between
 * the Runtime and the browser through a bounded TTL queue. Registrations are
 * session state, not journal records. The queue rows carry the size-bounded
 * JSON-RPC bodies — which may include file content — only until they settle or
 * expire, and are then deleted by the retention sweep; no credential or
 * directory path is persisted, and no file content enters the journal or public
 * events beyond the normal durable tool-result policy.
 *
 * 一時的なクライアントファイルシステム登録。ディレクトリへのアクセス許可と MCP サーバーは
 * ブラウザーに置き、このサービスは件数と TTL に上限のあるキューで Runtime とブラウザー間の
 * JSON-RPC を内容に立ち入らず中継する。登録は Session の状態で、ジャーナル記録ではない。
 * キュー行はファイル内容を含み得るサイズ制限付き JSON-RPC 本文を確定または期限切れまで保持し、
 * 保持期間の走査で削除する。資格情報やディレクトリパスを永続化せず、通常のツール結果の永続化
 * ポリシーを超えてファイル内容をジャーナルや公開イベントに含めない。
 */
@Service
public class ClientFilesRelayService {
    public static final String SERVER_ID = "local-files";
    private static final Logger LOG = LoggerFactory.getLogger(ClientFilesRelayService.class);
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final long POLL_INTERVAL_MILLIS = 100;

    private final ClientFilesRelay relay;
    private final ManagedAgentService agentService;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedAgentSettings settings;
    private final HarnessConnector harness;
    private final ObjectMapper json;

    /**
     * Pending MCP waiters, settled by one shared poller instead of one
     * blocking servlet thread per in-flight request. A response POST also
     * completes its waiters directly (fast path).
     *
     * 待機中の MCP 要求は共通のポーラー1つで確定する。処理中の要求ごとにサーブレットスレッドを
     * ブロックしない。応答の POST が待機要求を直接完了させる高速経路もある。
     */
    private final ConcurrentHashMap<WaiterKey, CopyOnWriteArrayList<Waiter>> waiters =
            new ConcurrentHashMap<>();
    private final ScheduledExecutorService waiterPoller =
            Executors.newSingleThreadScheduledExecutor(runnable -> {
                Thread thread = new Thread(runnable, "client-files-waiter-poller");
                thread.setDaemon(true);
                return thread;
            });

    public ClientFilesRelayService(ClientFilesRelay relay, ManagedAgentService agentService,
            ManagedWorkspaceRegistry workspaces, ManagedAgentSettings settings,
            HarnessConnector harness,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.relay = relay;
        this.agentService = agentService;
        this.workspaces = workspaces;
        this.settings = settings;
        this.harness = harness;
        this.json = json;
        waiterPoller.scheduleWithFixedDelay(this::settleWaiters,
                POLL_INTERVAL_MILLIS, POLL_INTERVAL_MILLIS, TimeUnit.MILLISECONDS);
    }

    @PreDestroy
    void shutdown() {
        waiterPoller.shutdownNow();
    }

    private record WaiterKey(String tenant, String session, long generation, String requestId) { }

    private static final class Waiter {
        private final long deadline;
        private final JsonNode id;
        private final CompletableFuture<String> future = new CompletableFuture<>();

        private Waiter(long deadline, JsonNode id) {
            this.deadline = deadline;
            this.id = id;
        }
    }

    public Registration register(String tenant, String actor, String session, String connectionId) {
        requireEnabled();
        requireSessionId(session);
        requireConnectionId(connectionId);
        requireExecutionAuthority(tenant, actor, session);
        String relayUrl = requireRelayUrl();
        long now = System.currentTimeMillis();
        byte[] secret = new byte[32];
        RANDOM.nextBytes(secret);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(secret);
        long expiresAt = now + settings.getClientFiles().getBindingTtl().toMillis();
        // The compensation target must be the binding this attempt atomically
        // replaced, not one read here outside the store lock: a concurrent
        // registration may already have replaced that earlier snapshot.
        // 補償処理の対象には、この試行がアトミックに置き換えたバインディングを使う。ストアのロック外で読
        // んだ古いスナップショットは、並行する登録ですでに置換されている可能性がある。
        ClientFilesModels.RegisterOutcome outcome = relay.registerCapturingPrevious(tenant, session,
                actor, SERVER_ID, DigestUtils.sha256Hex(token), expiresAt, now, connectionId);
        Binding binding = outcome.binding();
        Binding previous = outcome.previous();
        int toolCount;
        try {
            Map<String, Object> registered = harness.clientFilesOperation(tenant, session, Map.of(
                    "action", "register",
                    "serverId", binding.serverId(),
                    "generation", binding.generation(),
                    "url", relayEndpoint(relayUrl, session),
                    "token", token));
            toolCount = registered.get("toolCount") instanceof Number count
                    ? count.intValue() : 0;
        } catch (RuntimeException cause) {
            LOG.warn("Client files registration dispatch failed for session {}", session, cause);
            long compensationNow = System.currentTimeMillis();
            // The harness keeps its previous client and credential when the
            // dispatch is refused; put the previous credential back so the
            // session keeps serving. Fenced on this attempt still owning the
            // active binding, and monotonic, so a late compensation cannot
            // clobber a newer registration or reopen a revoked binding.
            // ディスパッチが拒否されると Harness は以前のクライアントと資格情報を保持するので、Session
            // が引き続き利用できるよう以前の資格情報へ戻す。この試行が現行バインディングをまだ所有している
            // ことを条件にし、状態を単調に進める。遅れた補償が新しい登録を上書きしたり失効済み
            // バインディングを再開したりするのを防ぐ。
            boolean restored = previous != null && previous.active()
                    && relay.restore(tenant, session, binding.generation(), previous, compensationNow);
            if (!restored) {
                // A refused first registration (or one whose predecessor is
                // already closed) must not leave this attempt's binding active:
                // no browser holds its credential and nothing will drain it.
                // The close is generation-fenced, so it cannot destroy a newer
                // registration that already replaced this attempt.
                // 初回の登録が拒否された場合や前の登録がすでに閉じている場合は、今回のバインディングを有効な
                // まま残さない。資格情報を持つブラウザーが存在せず、キューが処理されないためである。
                // 閉じる対象は世代で制限し、すでに置き換わった新しい登録を破棄しない。
                relay.close(tenant, session, binding.generation(), compensationNow);
                relay.failQueued(tenant, session, binding.generation(),
                        ClientFilesModels.ERROR_OFFLINE, compensationNow);
            }
            throw error(503, "client_files_relay_unavailable");
        }
        // Fail the previous generation's queue only once the harness has
        // installed the new one. Doing it before the dispatch would destroy the
        // in-flight calls of the registration that keeps serving when the
        // dispatch is refused (e.g. hosted_turn_active) and then restored.
        // 旧世代のキューを失敗にするのは Harness が新しい世代を設定した後だけである。
        // それより前に処理すると、hosted_turn_active などでディスパッチが拒否され、従来の登録を復元して
        // サービスを続ける場合に、その処理中の呼び出しまで壊してしまう。
        if (previous != null && previous.active() && previous.generation() != binding.generation()) {
            relay.failQueued(tenant, session, previous.generation(), ClientFilesModels.ERROR_OFFLINE, now);
        }
        return new Registration(binding.serverId(), binding.generation(), token, binding.expiresAt(),
                toolCount, binding.connectionId());
    }

    public Status unregister(String tenant, String actor, String session, String connectionId) {
        requireEnabled();
        requireSessionId(session);
        SessionRecord visible = agentService.requireReadableSession(tenant, actor, session);
        Binding binding = relay.find(tenant, session);
        boolean owner = binding != null && binding.actorId().equals(actor);
        if (!owner && !mayExecute(visible, actor)) {
            throw error(403, "client_files_execution_forbidden");
        }
        if (binding == null) {
            throw error(404, "client_files_not_found");
        }
        // A stale teardown (an old tab whose registration was already replaced)
        // must not close the newer binding or drop its harness catalog — and it
        // must not learn the replacement binding's identity either, which is the
        // fence for the newer tab's downlink and settlement.
        // すでに登録が置き換わった古いタブからの終了通知で、新しいバインディングを閉じたり Harness
        // のカタログを削除したりしない。また、新しいタブの受信経路と応答確定を守る識別子を古いタブへ開示
        // しない。
        if (connectionId != null && !connectionId.equals(binding.connectionId())) {
            return new Status(binding.serverId(), 0L, binding.state(), binding.expiresAt(),
                    null, false);
        }
        long now = System.currentTimeMillis();
        relay.close(tenant, session, binding.generation(), now);
        relay.failQueued(tenant, session, binding.generation(), ClientFilesModels.ERROR_OFFLINE, now);
        // The binding is already closed, so a Harness that cannot be reached
        // must not fail the teardown; its own session cleanup drops the tools.
        // Carry the generation so a stale teardown cannot drop a newer
        // registration's catalog: a replacement may install between the close
        // and this dispatch, and the Harness fences on the identity.
        // バインディングはすでに閉じているため、Harness に到達できなくても終了処理は失敗させない。
        // ツールは Harness 自身の Session 後処理で削除される。閉鎖と通知の間に新登録が入り得るので世代を
        // 渡す。Harness は識別子を照合し、古い終了処理が新しい登録のカタログを削除するのを防ぐ。
        try {
            harness.clientFilesOperation(tenant, session,
                    Map.of("action", "unregister", "generation", binding.generation()));
        } catch (RuntimeException ignored) {
            // best-effort dispatch
            // 可能な範囲でディスパッチする。
        }
        // Reaching here the caller is the owner and any supplied identity matched
        // (a mismatch returned above); echo the identity back only when it was
        // supplied, mirroring the status fence.
        // ここに達した呼び出し元は所有者であり、識別子が提示された場合は一致済みである。
        // 不一致ならここより前に応答している。状態照会と同じ制約に従い、提示されたときだけ識別子を返す。
        boolean owned = connectionId != null;
        return new Status(binding.serverId(), owned ? binding.generation() : 0L,
                ClientFilesModels.STATE_CLOSED, binding.expiresAt(),
                owned ? binding.connectionId() : null, owned);
    }

    public Status status(String tenant, String actor, String session, String connectionId) {
        requireEnabled();
        requireSessionId(session);
        agentService.requireReadableSession(tenant, actor, session);
        Binding binding = relay.find(tenant, session);
        if (binding == null) {
            return null;
        }
        // An expired binding can no longer serve (the credential and ownership
        // checks refuse it by expiry), so report it closed even before the
        // sweep flips the row.
        // 期限切れのバインディングは資格情報と所有権の検査で拒否され、もう使用できない。
        // 走査で行の状態が更新される前でも閉鎖済みとして報告する。
        String state = binding.expiresAt() <= System.currentTimeMillis()
                ? ClientFilesModels.STATE_CLOSED : binding.state();
        // The connection identity is the only fence between two tabs of the same
        // actor on the downlink and settlement paths, so it must not be handed
        // to a caller that merely can read the session. Echo the generation and
        // identity only to a caller that proves it already knows the identity;
        // everyone else learns that a binding exists, not how to attach to it.
        // 接続識別子は同じ操作主体の別々のタブを受信経路と応答確定時に区別する唯一の制約である。Session
        // を読めるだけの呼び出し元には渡さない。すでに識別子を知っていることを示した場合だけ世代と識別子
        // を返し、その他の呼び出し元には接続に必要な情報を含めず、バインディングが存在することだけを
        // 知らせる。
        boolean owned = connectionId != null && connectionId.equals(binding.connectionId());
        return new Status(binding.serverId(), owned ? binding.generation() : 0L, state,
                binding.expiresAt(), owned ? binding.connectionId() : null, owned);
    }

    /**
     * Tears down a registration whose SSE downlink dropped (a closed tab or a
     * lost connection), so the harness stops advertising tools no browser will
     * answer. Generation-fenced and idempotent: a stale stream callback for a
     * binding that already closed or rotated is a no-op, and an idle emitter
     * timeout does not call this — the bridge reopens that stream.
     *
     * SSE の受信経路がタブの終了や切断で失われた登録を解除し、ブラウザーが応答しないツールを
     * Harness が案内し続けるのを防ぐ。世代で制限し冪等に処理する。すでに閉鎖または更新済みの
     * バインディングへの古いコールバックは何もしない。アイドル状態のエミッターのタイムアウトではここ
     * を呼ばず、ブリッジがストリームを再接続する。
     */
    public void streamClosed(String tenant, String actor, String session, long generation) {
        requireEnabled();
        requireSessionId(session);
        Binding binding = relay.find(tenant, session);
        if (binding == null || !binding.active() || binding.generation() != generation
                || !binding.actorId().equals(actor)) {
            return;
        }
        long now = System.currentTimeMillis();
        relay.close(tenant, session, generation, now);
        relay.failQueued(tenant, session, generation, ClientFilesModels.ERROR_OFFLINE, now);
        try {
            harness.clientFilesOperation(tenant, session,
                    Map.of("action", "unregister", "generation", generation));
        } catch (RuntimeException ignored) {
            // best-effort dispatch; the harness session cleanup also drops it
            // 可能な範囲でディスパッチする。Harness の Session 終了処理でも削除される。
        }
    }

    /**
     * Lifecycle-initiated teardown when the harness detaches or the Session
     * closes: the harness-local catalog is gone, so the binding must not keep
     * reporting active (the panel would show connected while the model has no
     * client-file tools). No actor/generation fence — the lifecycle owns the
     * whole Session. Registrations stay ephemeral; no durable recovery.
     *
     * Harness の分離時または Session 終了時に、ライフサイクル側から登録を解除する。Harness
     * ローカルのカタログは消えているため、有効と報告し続けるとモデルにクライアントファイルのツールが
     * ないのにパネルが接続中を示す。Session 全体をライフサイクルが所有するため、操作主体や世代による
     * 制約は設けない。登録は一時的で、永続ストレージからの復旧はない。
     */
    public void closeForSession(String tenant, String session) {
        if (!settings.getClientFiles().isEnabled()) {
            return;
        }
        Binding binding = relay.find(tenant, session);
        if (binding == null || !binding.active()) {
            return;
        }
        long now = System.currentTimeMillis();
        relay.close(tenant, session, binding.generation(), now);
        relay.failQueued(tenant, session, binding.generation(), ClientFilesModels.ERROR_OFFLINE, now);
    }

    public List<QueuedRequest> requests(String tenant, String actor, String session, long generation) {
        requireEnabled();
        requireSessionId(session);
        Binding binding = requireDeliveryAuthority(tenant, actor, session, generation);
        return relay.queued(tenant, session, binding.generation(),
                settings.getClientFiles().getQueueDepth(), System.currentTimeMillis());
    }

    /**
     * Correlates a downlink with the registration that opened it: even when the
     * actor and generation match, a stream carrying a different connection
     * identity belongs to another tab's registration and must not drain this
     * binding's requests.
     *
     * 受信経路と、それを開いた登録を照合する。操作主体と世代が一致していても、接続識別子が違えば別の
     * タブの登録であり、このバインディングの要求を取得してはならない。
     */
    public void requireStreamConnection(String tenant, String actor, String session,
            long generation, String connectionId) {
        requireEnabled();
        requireSessionId(session);
        Binding binding = requireDeliveryAuthority(tenant, actor, session, generation);
        // The identity is mandatory: an omitted connectionId must be refused,
        // not short-circuited, or a second client of the same actor could attach
        // to the queue and settle another registration's requests.
        // 接続識別子は必須で、connectionId を省略した呼び出しも拒否する。同じ操作主体の別クライアント
        // からの接続や応答確定を、その登録のキューに混在させないためである。
        if (connectionId == null || !connectionId.equals(binding.connectionId())) {
            throw error(409, "client_files_generation_conflict");
        }
    }

    public void respond(String tenant, String actor, String session, long generation,
            String connectionId, String requestId, String responseJson, String errorCode) {
        requireEnabled();
        requireSessionId(session);
        Binding binding = requireDeliveryAuthority(tenant, actor, session, generation);
        // The settle path carries the same identity fence as the downlink: a
        // second client of the same actor must not answer this registration's
        // queued requests. Required beside (not instead of) the generation
        // fence, which reconnect and rotation still depend on.
        // 応答確定にも受信経路と同じ接続識別子の制約を適用する。同じ操作主体の別クライアントが、
        // この登録のキューにある要求に応答できないようにする。再接続と更新が依存する世代の制約も引き続き
        // 必要であり、両方を検証する。
        if (connectionId == null || !connectionId.equals(binding.connectionId())) {
            throw error(409, "client_files_generation_conflict");
        }
        if (requestId == null || requestId.isBlank() || requestId.length() > 128) {
            throw error(400, "client_files_invalid");
        }
        if (errorCode != null && errorCode.length() > 128) {
            throw error(400, "client_files_invalid");
        }
        boolean answer = responseJson != null;
        if (answer == (errorCode != null)) {
            throw error(400, "client_files_invalid");
        }
        String payload = answer ? responseJson : errorCode;
        requirePayloadSize(payload);
        long now = System.currentTimeMillis();
        boolean settled = answer
                ? relay.answer(tenant, session, binding.generation(), connectionId, requestId,
                        responseJson, now)
                : relay.fail(tenant, session, binding.generation(), connectionId, requestId,
                        errorCode, now);
        if (!settled) {
            throw error(404, "client_files_request_not_found");
        }
        // Fast path: settle the waiters now instead of at the next poll tick.
        // A null answer means failure; each waiter keeps its original id node
        // so a numeric JSON-RPC id is not coerced to a string.
        // 高速経路では次のポーリング周期を待たず、待機要求をただちに確定する。null の応答は失敗を意味
        // する。数値の JSON-RPC ID を文字列化しないよう、各待機要求は元の ID ノードを保持する。
        completeWaiters(tenant, session, binding.generation(), requestId,
                answer ? responseJson : null);
    }

    /**
     * The internal MCP leg carries no tenant context: the binding is resolved
     * by Session and the relay credential is the only admission.
     *
     * 内部の MCP 経路にはテナントのコンテキストがない。バインディングを Session から解決し、
     * 中継用の資格情報だけで受け入れを判定する。
     */
    public CompletableFuture<String> mcpSession(String session, String token, String body) {
        requireEnabled();
        requireSessionId(session);
        Binding binding = relay.findBySession(session);
        if (binding == null) {
            throw error(403, "client_files_credential_invalid");
        }
        return mcp(binding.tenantId(), session, token, body);
    }

    /**
     * The Runtime-facing MCP leg. The future completes with the browser's
     * JSON-RPC response, a structured offline error once the request expires,
     * or {@code null} for a notification (the controller answers 202).
     * Validation refusals throw synchronously; the wait itself never blocks
     * the calling (servlet) thread.
     *
     * Runtime 側の MCP 経路。Future はブラウザーの JSON-RPC 応答、要求期限切れ時の構造化された
     * オフラインエラー、通知の場合は null で完了する（コントローラーは 202 を返す）。
     * 検証による拒否は同期的に送出する。応答待ちで呼び出し元のサーブレットスレッドをブロックしない。
     */
    public CompletableFuture<String> mcp(String tenant, String session, String token, String body) {
        requireEnabled();
        requireSessionId(session);
        Binding binding = relay.find(tenant, session);
        requireCredential(binding, token);
        requirePayloadSize(body);
        JsonNode request = parse(body);
        JsonNode method = request.get("method");
        if (method == null || !method.isTextual() || method.asText().isBlank()) {
            throw error(400, "client_files_invalid");
        }
        long now = System.currentTimeMillis();
        JsonNode id = request.get("id");
        if (id == null || id.isNull()) {
            enqueue(binding, "n-" + UUID.randomUUID(), body, now);
            return CompletableFuture.completedFuture(null);
        }
        String requestId = id.asText();
        if (requestId.isBlank() || requestId.length() > 128) {
            throw error(400, "client_files_invalid");
        }
        try {
            enqueue(binding, requestId, body, now);
        } catch (DuplicateKeyException retried) {
            // A retried JSON-RPC id attaches to the existing queue row; the
            // waiter shares its answer (or its settled failure).
            // 同じ JSON-RPC ID で再試行した場合は既存のキュー行につなぎ、待機要求はその応答または確定済み
            // の失敗を共有する。
        }
        long deadline = now + settings.getClientFiles().getRequestTtl().toMillis();
        Waiter waiter = new Waiter(deadline, id);
        // Publish atomically: a separate computeIfAbsent + add lets a concurrent
        // settleWaiters removal detach the fresh list between the two calls,
        // stranding the waiter's future until the controller timeout.
        // 公開はアトミックに行う。computeIfAbsent と add を別々に実行すると、その間に並行する
        // settleWaiters が新しいリストを削除し、待機側の Future がコントローラーのタイムアウトまで取り残
        // され得る。
        waiters.compute(new WaiterKey(tenant, session, binding.generation(), requestId),
                (key, list) -> {
                    CopyOnWriteArrayList<Waiter> target =
                            list == null ? new CopyOnWriteArrayList<>() : list;
                    target.add(waiter);
                    return target;
                });
        return waiter.future;
    }

    /**
     * One shared poller settles every pending waiter: answered rows complete
     * with the response, settled/missing rows and expired deadlines complete
     * with the structured offline error.
     *
     * 共通のポーラー1つですべての待機要求を確定する。応答済みの行はその応答で完了し、確定済みまたは
     * 消失した行、期限切れの要求は構造化されたオフラインエラーで完了する。
     */
    void settleWaiters() {
        long now = System.currentTimeMillis();
        waiters.forEach((key, list) -> {
            for (Waiter waiter : list) {
                String answer;
                if (now >= waiter.deadline) {
                    answer = offlineError(waiter.id);
                } else {
                    QueuedRequest row;
                    try {
                        row = relay.request(key.tenant(), key.session(), key.generation(),
                                key.requestId());
                    } catch (RuntimeException unavailable) {
                        // Transient store failure: retry next tick; the
                        // deadline still bounds the wait.
                        // ストアの一時障害は次の周期で再試行する。待機時間には引き続き期限が適用される。
                        continue;
                    }
                    if (row != null && ClientFilesModels.REQUEST_QUEUED.equals(row.state())) {
                        continue;
                    }
                    answer = row != null && ClientFilesModels.REQUEST_ANSWERED.equals(row.state())
                            ? row.responseJson() : offlineError(waiter.id);
                }
                list.remove(waiter);
                waiter.future.complete(answer);
            }
            // Remove only if still empty, atomically against a concurrent mcp()
            // compute that may have added a waiter to this same list.
            // 空のままの場合だけ削除する。同じリストに待機要求を追加し得る mcp() の compute と競合する
            // ので、この判定と削除はアトミックに行う。
            waiters.computeIfPresent(key, (k, l) -> l.isEmpty() ? null : l);
        });
    }

    private void completeWaiters(String tenant, String session, long generation,
            String requestId, String responseJson) {
        List<Waiter> list = waiters.remove(new WaiterKey(tenant, session, generation, requestId));
        if (list != null) {
            for (Waiter waiter : list) {
                waiter.future.complete(responseJson != null
                        ? responseJson : offlineError(waiter.id));
            }
        }
    }

    @Scheduled(fixedDelay = 30_000)
    public void expireRequests() {
        // Maintenance only: the sweeps create no state, so they must keep
        // running even when the feature flag is turned back off — otherwise
        // already-persisted queue rows (whose bodies may hold file content)
        // and their bindings would strand past their TTL for the life of the
        // Session, contradicting the retention guarantee.
        // 保守用の走査は状態を新規作成しない。機能フラグが再び無効になっても継続する。停止すると、
        // ファイル内容を含み得る保存済みキュー行とバインディングが TTL を過ぎても Session の存続中ずっと
        // 残り、保持期間の保証に反する。
        long now = System.currentTimeMillis();
        // Drain the expiry backlog within a bounded total so a mass disconnect
        // does not leave expired rows occupying queue slots for many ticks.
        // 一斉切断で期限切れ行が何周期もキューの枠を占有しないよう、総件数に上限を設けつつ期限切れの滞留
        // 分を処理する。
        for (int batch = 0; batch < 16; batch++) {
            if (relay.expireBefore(now, 64) < 64) {
                break;
            }
        }
        // Close bindings whose deadline passed so status stops reporting active
        // for a credential the relay already refuses, and tear down each closed
        // binding's harness catalog: a browser that vanished without an
        // unregister (crash, killed tab) would otherwise leave the harness
        // advertising tools every call then refuses as credential-invalid.
        // 期限切れのバインディングを閉じ、中継がすでに拒否する資格情報を状態照会で有効と表示しないように
        // する。閉じた各バインディングの Harness カタログも削除する。異常終了やタブの強制終了で
        // ブラウザーが解除通知なしに消えた場合、呼ぶたび資格情報不正で拒否するツールを Harness
        // が案内し続けるためである。
        for (Binding binding : relay.closeExpiredBindings(now, 64)) {
            relay.failQueued(binding.tenantId(), binding.sessionId(), binding.generation(),
                    ClientFilesModels.ERROR_OFFLINE, now);
            try {
                harness.clientFilesOperation(binding.tenantId(), binding.sessionId(),
                        Map.of("action", "unregister", "generation", binding.generation()));
            } catch (RuntimeException ignored) {
                // best-effort dispatch; the harness session cleanup also drops it
                // 可能な範囲でディスパッチする。Harness の Session 終了処理でも削除される。
            }
        }
        // Drop settled rows past a retention cutoff that exceeds request-ttl, so
        // answered rows stay readable until waiters settle but the bounded queue
        // does not grow for the life of a long-lived Session. Drain the backlog
        // like the expiry sweep: a single bounded delete per tick would let a
        // fast browser's answered rows (each up to max-payload-bytes) accumulate
        // without bound, and the delete is not session-scoped.
        // 要求 TTL より長い保持期間を過ぎた確定済み行を削除する。待機要求の完了まで応答を読める状態を保
        // ちつつ、長寿命の Session でキューが増え続けるのを防ぐ。期限切れの走査と同様に滞留分を順に処理
        // する。削除は Session 単位ではなく、周期ごとに件数制限付きの削除を1回だけ行うと、高速に応答する
        // ブラウザーの行（各行最大 max-payload-bytes）が際限なく蓄積する。
        long retention = settings.getClientFiles().getRequestTtl().toMillis() + 60_000;
        for (int batch = 0; batch < 16; batch++) {
            if (relay.deleteSettledBefore(now - retention, 256) < 256) {
                break;
            }
        }
    }

    private void enqueue(Binding binding, String requestId, String body, long now) {
        // The depth check and the insert must be one atomic step: a bare
        // count-then-insert lets concurrent admissions all read the same count
        // and over-admit the bound. The store locks the binding row for it.
        // 深さの確認と挿入をアトミックに行う。別々に行えば、並行する複数の受け入れが同じ件数を読み、
        // 上限を超えてしまう。このためストアがバインディングの行をロックする。
        boolean admitted = relay.enqueueBounded(binding.tenantId(), binding.sessionId(),
                binding.generation(), requestId, body,
                now + settings.getClientFiles().getRequestTtl().toMillis(), now,
                settings.getClientFiles().getQueueDepth());
        if (!admitted) {
            throw error(409, "client_files_queue_full");
        }
    }

    private SessionRecord requireExecutionAuthority(String tenant, String actor, String session) {
        SessionRecord visible = agentService.requireReadableSession(tenant, actor, session);
        if (!mayExecute(visible, actor)) {
            throw error(403, "client_files_execution_forbidden");
        }
        return visible;
    }

    /**
     * Delivery and settlement re-apply the execution authority registration
     * demanded: an actor demoted after registering must not keep reading and
     * writing the user's directory for the rest of the binding TTL. On refusal
     * the binding is closed and its queued rows failed so the stream ends and
     * the Runtime receives the structured offline error.
     *
     * 配送時と応答確定時に、登録時に要求した実行権限を再検証する。登録後に権限を失った操作主体が残り
     * の TTL の間ユーザーのディレクトリを読み書きし続けないようにする。拒否時はバインディングを閉じ
     * て待機行を失敗にし、ストリームを終了して Runtime に構造化されたオフラインエラーを返す。
     */
    private Binding requireDeliveryAuthority(String tenant, String actor, String session,
            long generation) {
        SessionRecord visible = agentService.requireReadableSession(tenant, actor, session);
        Binding binding = requireOwnedBinding(tenant, actor, session, generation);
        if (!mayExecute(visible, actor)) {
            long now = System.currentTimeMillis();
            relay.close(tenant, session, binding.generation(), now);
            relay.failQueued(tenant, session, binding.generation(),
                    ClientFilesModels.ERROR_OFFLINE, now);
            throw error(403, "client_files_execution_forbidden");
        }
        return binding;
    }

    private boolean mayExecute(SessionRecord session, String actor) {
        return "ACTIVE".equals(session.status()) && session.deletedAt() == null
                && session.workspace() != null
                && workspaces.accessOf(session.tenantId(), actor,
                        session.workspace().getWorkspaceId()).canCreate();
    }

    private Binding requireBinding(String tenant, String session) {
        Binding binding = relay.find(tenant, session);
        if (binding == null) {
            throw error(404, "client_files_not_found");
        }
        return binding;
    }

    private Binding requireOwnedBinding(String tenant, String actor, String session, long generation) {
        Binding binding = requireBinding(tenant, session);
        if (!binding.actorId().equals(actor) || !binding.active()
                || binding.expiresAt() <= System.currentTimeMillis()) {
            throw error(404, "client_files_not_found");
        }
        if (binding.generation() != generation) {
            throw error(409, "client_files_generation_conflict");
        }
        return binding;
    }

    private void requireCredential(Binding binding, String token) {
        boolean valid = binding != null && binding.active()
                && binding.expiresAt() > System.currentTimeMillis()
                && token != null
                && MessageDigest.isEqual(
                        DigestUtils.sha256Hex(token).getBytes(StandardCharsets.US_ASCII),
                        binding.tokenHash().getBytes(StandardCharsets.US_ASCII));
        if (!valid) {
            throw error(403, "client_files_credential_invalid");
        }
    }

    private void requirePayloadSize(String payload) {
        if (payload == null
                || payload.getBytes(StandardCharsets.UTF_8).length > settings.getClientFiles().getMaxPayloadBytes()) {
            throw error(400, "client_files_payload_too_large");
        }
    }

    private JsonNode parse(String body) {
        try {
            JsonNode node = json.readTree(body);
            if (node == null || !node.isObject()) {
                throw error(400, "client_files_invalid");
            }
            return node;
        } catch (ManagedAgentException refused) {
            throw refused;
        } catch (Exception malformed) {
            throw error(400, "client_files_invalid");
        }
    }

    private String offlineError(JsonNode id) {
        ObjectNode response = json.createObjectNode();
        response.put("jsonrpc", "2.0");
        response.set("id", id);
        ObjectNode error = response.putObject("error");
        error.put("code", -32000);
        error.put("message", ClientFilesModels.ERROR_OFFLINE);
        return response.toString();
    }

    private void requireEnabled() {
        if (!settings.getClientFiles().isEnabled()) {
            throw error(503, "client_files_disabled");
        }
    }

    /**
     * The async MCP wait must outlive the request TTL that settles the future:
     * the operator can raise request-ttl past any fixed safety-net timeout, so
     * derive the ceiling from the configured TTL instead of hard-coding it.
     *
     * 非同期 MCP の待機は、Future を確定させる要求 TTL より長くする。運用者は request-ttl
     * を固定の予備タイムアウトより長く設定し得るため、上限はハードコードせず設定済みの TTL
     * から導出する。
     */
    public long mcpAsyncTimeoutMillis() {
        return settings.getClientFiles().getRequestTtl().toMillis() + 60_000;
    }

    private String requireRelayUrl() {
        String configured = settings.getClientFiles().getRelayUrl();
        if (configured == null || configured.isBlank()) {
            throw error(503, "client_files_relay_unconfigured");
        }
        URI uri;
        try {
            uri = URI.create(configured);
        } catch (IllegalArgumentException invalid) {
            throw error(503, "client_files_relay_unconfigured");
        }
        if ((!"http".equals(uri.getScheme()) && !"https".equals(uri.getScheme()))
                || uri.getHost() == null || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null) {
            throw error(503, "client_files_relay_unconfigured");
        }
        return configured.replaceAll("/+$", "");
    }

    private static String relayEndpoint(String relayUrl, String session) {
        return relayUrl + "/internal/managed-client-files/v1/sessions/" + session + "/mcp";
    }

    private static void requireSessionId(String session) {
        if (session == null || session.isBlank() || session.length() > 128) {
            throw error(400, "client_files_invalid");
        }
    }

    private static void requireConnectionId(String connectionId) {
        if (connectionId == null || connectionId.isBlank() || connectionId.length() > 64) {
            throw error(400, "client_files_invalid");
        }
    }

    private static ManagedAgentException error(int status, String code) {
        return new ManagedAgentException(status, code, "Client files relay refused the request.");
    }
}
