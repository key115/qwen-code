package com.alibaba.qwen.code.managedagent.channel;

import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchAdmission;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchBindingList;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchBindingView;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchCreateRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchInjectRequest;
import com.alibaba.qwen.code.managedagent.contracts.channel.ChannelAdapterModels.PrWatchRetireRequest;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.PrWatchInjectionRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.PrWatchInjectionRepository.PrWatchInjection;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapabilityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessCapacityFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessSessionRefusedFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ChannelInstanceStore;
import com.alibaba.qwen.code.managedagent.repository.ChannelInstanceStore.ChannelInstance;
import com.alibaba.qwen.code.managedagent.repository.PrWatchBindingStore;
import com.alibaba.qwen.code.managedagent.repository.PrWatchBindingStore.PrWatchBinding;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * The PR-watch bound-session surface (design
 * 2026-11-17-managed-github-pr-watch-bound-session, slice 1, private-only).
 * Binding writes validate the target Session against the channel instance's
 * Workspace on the trusted adapter surface. Injection forces the bound
 * Session as the target — never a caller-chosen one — and submits the
 * PR-event input + wake through the Harness channel operation path: the
 * journal commits first, the SQL ledger follows, and a crash between the
 * two replays to the same derived admission. No channel_delivery is planned
 * from a pr_event input.
 *
 * PR 監視用のバインド済み Session のインターフェース（2026-11-17 の設計、段階1、内部専用）。
 * バインディング書き込み時には、信頼済みアダプター経路で対象 Session がチャネルインスタンスの
 * Workspace に属するか検証する。入力の注入先は呼び出し元に選ばせずバインド済み Session
 * に固定し、PR イベントの入力とウェイクを Harness のチャネル操作経路へ渡す。
 * ジャーナルを先にコミットし SQL 台帳が追従するため、その間で異常終了しても同じ受理結果を再生
 * できる。pr_event 入力から channel_delivery は計画しない。
 */
@Service
public class ManagedPrWatchService {
    private final ChannelInstanceStore instances;
    private final SessionQueryStore sessions;
    private final PrWatchBindingStore bindings;
    private final PrWatchInjectionRepository injections;
    private final HarnessConnector harness;
    private final ObjectMapper mapper;

    public ManagedPrWatchService(ChannelInstanceStore instances,
            SessionQueryStore sessions, PrWatchBindingStore bindings,
            PrWatchInjectionRepository injections, HarnessConnector harness,
            @Qualifier("managedAgentObjectMapper") ObjectMapper mapper) {
        this.instances = instances;
        this.sessions = sessions;
        this.bindings = bindings;
        this.injections = injections;
        this.harness = harness;
        this.mapper = mapper;
    }

    public PrWatchBindingView create(String tenantId, String channelId,
            PrWatchCreateRequest request) {
        ChannelInstance instance = requireInstance(tenantId, channelId);
        requireRepositoryIdentity(request.owner(), request.repo());
        List<String> events = request.events().stream().distinct().sorted()
                .toList();
        for (String event : events) {
            if (!PrWatchOperations.isPrWatchTransition(event)) {
                throw new ManagedAgentException(400, "invalid_request",
                        "Unknown PR-watch transition.");
            }
        }
        SessionRecord session = requireTargetSession(tenantId, instance,
                request.sessionId());
        String bindingId;
        String eventsJson;
        try {
            bindingId = PrWatchOperations.prWatchBindingId(tenantId,
                    channelId, request.owner(), request.repo(),
                    request.prNumber());
            eventsJson = mapper.writeValueAsString(events);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_request",
                    error.getMessage());
        } catch (JsonProcessingException error) {
            throw new ManagedAgentException(400, "invalid_request",
                    "The PR-watch event set is not serializable.");
        }
        PrWatchBinding stored = bindings.bind(new PrWatchBinding(tenantId,
                channelId, bindingId, request.owner(), request.repo(),
                request.prNumber(), session.sessionId(), eventsJson, 0));
        if (!stored.sessionId().equals(request.sessionId())
                || !stored.eventsJson().equals(eventsJson)) {
            throw new ManagedAgentException(409, "pr_watch_binding_conflict",
                    "The PR is already bound to another Session or event"
                            + " set.");
        }
        return view(stored);
    }

    public PrWatchBindingList list(String tenantId, String channelId) {
        requireInstance(tenantId, channelId);
        return new PrWatchBindingList(bindings.listByChannel(tenantId,
                channelId).stream().map(this::view).toList());
    }

    public PrWatchBindingView retire(String tenantId, String channelId,
            PrWatchRetireRequest request) {
        requireInstance(tenantId, channelId);
        requireRepositoryIdentity(request.owner(), request.repo());
        PrWatchBinding binding = requireBinding(tenantId, channelId,
                request.owner(), request.repo(), request.prNumber());
        bindings.retire(tenantId, channelId, request.owner(), request.repo(),
                request.prNumber());
        return view(binding);
    }

    public PrWatchAdmission inject(String tenantId, String channelId,
            PrWatchInjectRequest request) {
        ChannelInstance instance = requireInstance(tenantId, channelId);
        requireRepositoryIdentity(request.owner(), request.repo());
        if (!"connected".equals(instance.state())) {
            throw new ManagedAgentException(409, "channel_disconnected",
                    "The channel is not connected.");
        }
        if (!PrWatchOperations.isPrWatchTransition(request.transition())) {
            throw new ManagedAgentException(400, "invalid_request",
                    "Unknown PR-watch transition.");
        }
        // The internal route's target is always the bound Session, never a
        // caller-chosen one.
        // 内部経路の対象は常にバインド済み Session で、呼び出し元には選ばせない。
        PrWatchBinding binding = requireBinding(tenantId, channelId,
                request.owner(), request.repo(), request.prNumber());
        if (!events(binding).contains(request.transition())) {
            throw new ManagedAgentException(409,
                    "pr_watch_transition_not_enabled",
                    "The binding does not enable this transition.");
        }
        // Defence in depth: re-validate the bound Session against the
        // instance's Workspace on every inject, so a binding that escaped the
        // ownership-move guard (or whose Session was deleted or moved) fails
        // closed instead of starting a turn outside the current owner's grant.
        // 多層防御として、注入のたびにバインド済み Session とインスタンスの Workspace を照合する。
        // 所有権移動の検査を経ていないバインディングや、Session が削除・移動されたバインディングは拒否
        // し、現在の所有者の権限外で Turn を開始しない。
        try {
            requireTargetSession(tenantId, instance, binding.sessionId());
        } catch (ManagedAgentException error) {
            if (error.getStatus() == 404
                    || "session_not_active".equals(error.getCode())) {
                // The bound Session is gone, left the Workspace, or closed
                // (CLOSED/ARCHIVED are terminal — it can never accept an input
                // again): retire the dead binding so the PR can be bound to
                // another Session instead of being blocked by it forever.
                // retire keys on the business key and is a tolerated no-op when
                // the row is already gone.
                // バインド済み Session は消失したか、Workspace の外に移動したか、終了した。CLOSED と
                // ARCHIVED は終端状態であり、再び入力を受理できない。無効なバインディングを廃止して、PR
                // を別の Session に結び付けられるようにする。廃止対象は業務キーで特定し、すでに行がなければ
                // 何もしない。
                bindings.retire(tenantId, channelId, request.owner(),
                        request.repo(), request.prNumber());
            }
            throw error;
        }
        // Refuse before staging any payload the Harness must reject: the
        // Harness bounds the WRAPPED prompt, so a wire-max request would
        // otherwise stage permanently and replay un-admittable forever.
        // Harness が確実に拒否するペイロードは、仮登録する前に拒否する。Harness が制限するのは外側の形式
        // を含めたプロンプトなので、転送時の上限いっぱいの要求をそのまま仮登録すると、再生しても永久に
        // 受理されない。
        validateEnvelopeBounds(request);
        String inputId;
        try {
            inputId = PrWatchOperations.prWatchInputId(tenantId, channelId,
                    request.owner(), request.repo(), request.prNumber(),
                    request.transition(), request.headSha(),
                    request.episode());
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_request",
                    error.getMessage());
        }
        PrWatchInjection candidate = new PrWatchInjection(
                tenantId, inputId, channelId, binding.bindingId(),
                binding.sessionId(), request.owner(), request.repo(),
                request.prNumber(), request.transition(), request.headSha(),
                request.episode(), request.evidence(), request.text(),
                "staged", 0, 0);
        PrWatchInjection row = injections.findOrCreate(candidate);
        if (!row.sessionId().equals(binding.sessionId())) {
            // Only an admitted row reserves the identity for its Session. A
            // staged row owned by another Session may be a receipt whose
            // Harness call never committed — or one that committed and lost
            // the answer before admit(). Prove which by replaying the pinned
            // envelope against the pinned Session (idempotent by inputId).
            // 識別子をその Session に確保するのは受理済みの行だけである。別の Session が所有する仮登録行
            // は、Harness への呼び出しが未コミットの場合も、コミットしたが admit() 前に応答を失った場合も
            // ある。固定済みの Session に固定済みのエンベロープを再送し、inputId による冪等性でどちらかを
            // 確かめる。
            if ("admitted".equals(row.state())) {
                throw new ManagedAgentException(409,
                        "pr_watch_injection_conflict",
                        "The PR event was already admitted to another Session.");
            }
            // The pinned Session gets the same Workspace/ACTIVE revalidation
            // as the bound Session: a row staged before an ownership move must
            // not replay into a Session outside the current owner's grant. A
            // pinned Session that is gone, closed, or left the Workspace is the
            // dead-binding case below — release and re-stage, never deliver.
            // 固定済み Session にも、バインド済み Session と同じ Workspace と ACTIVE の再検証を適用する。
            // 所有権移動前に仮登録した行を現在の所有者の権限外の Session に再送しない。
            // 固定先が消失・終了・Workspace 外へ移動していれば、後続の無効なバインディングとして解放して仮
            // 登録し直し、そこには配送しない。
            boolean pinnedAccepts;
            try {
                requireTargetSession(tenantId, instance, row.sessionId());
                pinnedAccepts = true;
            } catch (ManagedAgentException error) {
                if (error.getStatus() != 404
                        && !"session_not_active".equals(error.getCode())) {
                    throw error;
                }
                pinnedAccepts = false;
            }
            if (pinnedAccepts) {
                try {
                    Map<String, Object> replay = harness.runChannelOperation(
                            tenantId, row.sessionId(), submitBody(row));
                    // The pinned Session has the input: admit its row and
                    // return the original admission. Releasing here would
                    // re-deliver an occurrence that Session already acted on.
                    // 固定先の Session は入力を保持している。行を受理済みにして元の受理結果を返す。
                    // ここで解放すると、この Session がすでに処理したイベントを二重配信してしまう。
                    return admission(replay,
                            admitOrConflict(tenantId, inputId, row));
                } catch (HarnessFailure error) {
                    if (!provesNonCommit(error)) {
                        // Outcome unknown: the replay may have committed. Keep
                        // the row pinned to its Session and retry; releasing
                        // here could re-deliver an occurrence that Session
                        // already acted on.
                        // 結果は不明で、再生がコミットされた可能性がある。行を同じ Session に固定して再試行
                        // する。ここで解放すると、すでにその Session が処理したイベントを再配信しかねない。
                        throw ManagedChannelService.translate(error);
                    }
                    // A refusal verdict proves the receipt never committed:
                    // fall through to release and re-stage.
                    // 確定的な拒否なら受領記録はコミットされなかったと分かる。そのまま後続処理で解放し、
                    // 仮登録し直す。
                }
            }
            // The pinned Session cannot accept the input (dead, closed, or
            // moved out of the Workspace): release the staged receipt and
            // re-stage under the current binding so a dead binding does not
            // block the PR forever — the lazy-retire rule.
            // 固定先の Session は消失・終了・Workspace 外への移動により入力を受け取れない。
            // 無効なバインディングが PR を永久に妨げないよう、仮登録済みの受領記録を解放し、
            // 現在のバインディングに仮登録し直す。これが必要になった時点で廃止する規則である。
            if (!injections.releaseStaged(tenantId, inputId)) {
                throw new ManagedAgentException(409,
                        "pr_watch_injection_conflict",
                        "The PR event was already admitted to another"
                                + " Session.");
            }
            row = injections.findOrCreate(candidate);
            if (!row.sessionId().equals(binding.sessionId())) {
                throw new ManagedAgentException(409,
                        "pr_watch_injection_conflict",
                        "The PR event was already admitted to another"
                                + " Session.");
            }
        }
        if ("admitted".equals(row.state())) {
            // Redelivery of an admitted transition: the original admission,
            // nothing new in the journal. The Harness answers the committed
            // input when it can; the row alone answers when it cannot.
            // 受理済み遷移の再配信では元の受理結果を返し、ジャーナルに追記しない。可能なら Harness
            // がコミット済み入力を返し、そうでなければ行だけで応答する。
            try {
                Map<String, Object> replay = harness.runChannelOperation(
                        tenantId, row.sessionId(), submitBody(row));
                return admission(replay, row);
            } catch (RuntimeException error) {
                return new PrWatchAdmission(row.inputId(), row.inputId(),
                        row.sessionId(), row.bindingId(), true);
            }
        }
        Map<String, Object> result;
        try {
            result = harness.runChannelOperation(tenantId, row.sessionId(),
                    submitBody(row));
        } catch (HarnessFailure error) {
            // A refusal verdict proves the input never committed: release the
            // staged receipt so a deterministic refusal does not orphan it. An
            // outcome-unknown failure keeps the row staged for the retry.
            // 確定的な拒否は入力が未コミットである証明なので、仮登録済みの受領記録を解放し、孤立したまま残
            // さない。失敗して結果が不明なら再試行のため行を仮登録のまま保持する。
            if (provesNonCommit(error)) {
                injections.releaseStaged(tenantId, inputId);
            }
            throw ManagedChannelService.translate(error);
        }
        return admission(result, admitOrConflict(tenantId, inputId, row));
    }

    /**
     * Admits the staged row under the caller's identity. A null from admit()
     * means no staged row matched: either a concurrent rebind re-staged it for
     * another Session (a genuine conflict) or a concurrent inject of the same
     * occurrence already admitted it to this Session — return that admission
     * rather than a false conflict.
     *
     * 呼び出し元の識別情報で仮登録行を受理する。admit() が null を返した場合は該当する仮登録行が
     * ない。並行する再バインドが別の Session に仮登録し直したなら実際の競合である。
     * 同じイベントの並行した注入によりこの Session がすでに受理済みなら、その結果を返して誤った競合
     * としない。
     */
    private PrWatchInjection admitOrConflict(String tenantId, String inputId,
            PrWatchInjection row) {
        PrWatchInjection admitted = injections.admit(tenantId, inputId,
                row.sessionId());
        if (admitted != null) {
            return admitted;
        }
        PrWatchInjection current = injections.find(tenantId, inputId)
                .orElse(null);
        if (current != null && "admitted".equals(current.state())
                && current.sessionId().equals(row.sessionId())) {
            return current;
        }
        throw new ManagedAgentException(409, "pr_watch_injection_conflict",
                "The injection row was admitted with another identity.");
    }

    /**
     * Whether a Harness failure proves the input was NOT committed, so the
     * staged receipt is releasable. Only a refusal verdict does: an
     * outcome-unknown failure (a dropped connection, a mutation whose outcome
     * the Harness could not determine, a 5xx after the journal may have
     * committed) proves nothing — releasing on it could re-deliver an
     * occurrence the pinned Session already acted on.
     *
     * Harness の失敗が入力の未コミットを証明し、仮登録済みの受領記録を解放できるかを判定する。
     * 証明になるのは拒否が確定した場合だけである。接続断、Harness が結果を決められなかった変更、
     * ジャーナルのコミット後かもしれない 5xx は、結果不明である。解放してしまうと固定先 Session
     * が処理済みのイベントを再配信し得る。
     */
    private static boolean provesNonCommit(HarnessFailure error) {
        if (error instanceof HarnessHttpFailure http) {
            return http.getStatusCode() < 500;
        }
        return error instanceof HarnessSessionRefusedFailure
                || error instanceof HarnessAttachmentLostFailure
                || error instanceof HarnessCapabilityFailure
                || error instanceof HarnessGenerationFailure
                || error instanceof HarnessProtocolFailure
                || error instanceof HarnessCapacityFailure;
    }

    /**
     * The ingress relationship the wire limits alone do not enforce: the
     * Harness bounds the wrapped prompt (prWatchInputText) against the char
     * and byte caps, so a request at the raw wire maximum can be accepted here
     * yet always refused downstream. Bound the wrapped envelope before staging
     * so an accepted request is an admittable one; the wire limits stay as they
     * are (text ≤ 32000, evidence ≤ 4000).
     *
     * 転送時の上限だけでは保証されない受信側の制約。Harness は prWatchInputText で包んだプロンプト
     * について文字数とバイト数を制限するため、生の本文が転送上限に達する要求は、ここで通っても後段で
     * すべて拒否され得る。仮登録の前に包んだ状態で制限し、受理した要求が後段でも受け付けられるように
     * する。転送上限は本文 32000 以下、証拠 4000 以下のままとする。
     */
    private void validateEnvelopeBounds(PrWatchInjectRequest request) {
        if (request.evidence().length()
                > PrWatchOperations.MAX_EVIDENCE_CHARS) {
            throw new ManagedAgentException(400, "invalid_request",
                    "The PR-watch evidence exceeds the character bound.");
        }
        String wrapped = PrWatchOperations.prWatchInputText(request.owner(),
                request.repo(), request.prNumber(), request.transition(),
                request.headSha(), request.evidence(), request.text());
        if (wrapped.length() > PrWatchOperations.MAX_TEXT_CHARS) {
            throw new ManagedAgentException(400, "invalid_request",
                    "The PR-watch prompt exceeds the character bound.");
        }
        try {
            ObjectNode envelope =
                    mapper.createObjectNode();
            envelope.put("owner", request.owner());
            envelope.put("repo", request.repo());
            envelope.put("prNumber", request.prNumber());
            envelope.put("transition", request.transition());
            envelope.put("headSha", request.headSha());
            envelope.put("evidence", request.evidence());
            envelope.put("text", wrapped);
            if (mapper.writeValueAsBytes(envelope).length
                    > PrWatchOperations.MAX_ENVELOPE_BYTES) {
                throw new ManagedAgentException(400, "invalid_request",
                        "The PR-watch envelope exceeds the byte bound.");
            }
        } catch (JsonProcessingException error) {
            throw new ManagedAgentException(400, "invalid_request",
                    "The PR-watch envelope is not serializable.");
        }
    }

    /** The durable envelope pinned before the commit; a replay sends it byte-identical.
     * コミット前に確保して永続化したエンベロープ。再生時にもバイト単位で同じものを送る。
     */
    private static Map<String, Object> submitBody(PrWatchInjection row) {
        Map<String, Object> body = new LinkedHashMap<>();
        // The Harness channel-operation gate admits only a UUID operationId
        // (HOSTED_UUID); the derived prw-… input id is not one. Name-based UUID
        // v3 keeps the transport token deterministic so a replay stays
        // byte-identical, while idempotency itself rides the inputId/commandId.
        // Harness のチャネル操作ゲートは operationId に UUID（HOSTED_UUID）だけを許す。導出した prw-…
        // の入力 ID は UUID ではない。名前ベースの UUID v3 を使えば転送トークンが決定的になり、
        // 再生時もバイト単位で一致する。冪等性そのものを担うのは inputId／commandId である。
        body.put("operationId", UUID.nameUUIDFromBytes(
                row.inputId().getBytes(StandardCharsets.UTF_8)).toString());
        body.put("kind", "submit_pr_event_input");
        body.put("inputId", row.inputId());
        body.put("turnId", row.inputId());
        body.put("owner", row.owner());
        body.put("repo", row.repo());
        body.put("prNumber", row.prNumber());
        body.put("transition", row.transition());
        body.put("headSha", row.headSha());
        body.put("episode", row.episode());
        body.put("evidence", row.evidence());
        body.put("text", row.text());
        body.put("bindingId", row.bindingId());
        return body;
    }

    private static PrWatchAdmission admission(Map<String, Object> result,
            PrWatchInjection row) {
        return new PrWatchAdmission(row.inputId(),
                String.valueOf(result.getOrDefault("turnId", row.inputId())),
                row.sessionId(), row.bindingId(),
                Boolean.TRUE.equals(result.get("replayed")));
    }

    /** Exists, ACTIVE, and of the channel instance's Workspace; invisibility first.
     * まず可視性を確認し、Session が存在し、ACTIVE で、チャネルインスタンスの Workspace
     * に属することを確かめる。
     */
    private SessionRecord requireTargetSession(String tenantId,
            ChannelInstance instance, String sessionId) {
        SessionRecord session = sessions.findSession(tenantId, sessionId)
                .orElse(null);
        if (session == null || "DELETED".equals(session.status())
                || session.workspace() == null
                || !instance.workspaceId().equals(
                        session.workspace().getWorkspaceId())) {
            throw new ManagedAgentException(404, "session_not_found",
                    "The Session was not found.");
        }
        if (!"ACTIVE".equals(session.status())) {
            throw new ManagedAgentException(409, "session_not_active",
                    "The Session is not active.");
        }
        return session;
    }

    private PrWatchBinding requireBinding(String tenantId, String channelId,
            String owner, String repo, long prNumber) {
        return bindings.findBinding(tenantId, channelId, owner, repo, prNumber)
                .orElseThrow(() -> new ManagedAgentException(404,
                        "pr_watch_binding_not_found",
                        "The PR-watch binding was not found."));
    }

    /** owner/repo land in VARCHAR(64)/VARCHAR(128) under PAD SPACE.
     * owner と repo は PAD SPACE 照合順序の VARCHAR(64) と VARCHAR(128) にそれぞれ格納する。
     */
    private static void requireRepositoryIdentity(String owner, String repo) {
        ManagedChannelService.requireNoTrailingSpace(owner, "The PR owner");
        ManagedChannelService.requireNoTrailingSpace(repo, "The PR repository");
    }

    private ChannelInstance requireInstance(String tenantId,
            String channelId) {
        if (channelId == null
                || !channelId.matches("[A-Za-z0-9._:@+-]{1,128}")) {
            throw new ManagedAgentException(400, "invalid_request",
                    "The channel id is invalid.");
        }
        return instances.findInstance(tenantId, channelId).orElseThrow(() ->
                new ManagedAgentException(404, "channel_not_found",
                        "The channel was not found."));
    }

    private List<String> events(PrWatchBinding binding) {
        JsonNode node;
        try {
            node = mapper.readTree(binding.eventsJson());
        } catch (JsonProcessingException error) {
            throw new IllegalStateException(
                    "PR-watch binding events are not JSON", error);
        }
        List<String> events = new ArrayList<>();
        node.forEach(event -> events.add(event.asText()));
        return events;
    }

    private PrWatchBindingView view(PrWatchBinding binding) {
        return new PrWatchBindingView(binding.bindingId(), binding.owner(),
                binding.repo(), binding.prNumber(), binding.sessionId(),
                events(binding), binding.createdAt());
    }
}
