package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.CsiNativeActivationProof;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.transport.CsiNativeReadbackProtocol;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: CsiNativeActivationProof（contracts/.../CsiNativeActivationProof.java）が、
// 「元の非公開 CSI セッションでの read_file ツール実行とモデル応答の続き」を正しく検証できるかを確かめる単体テスト。
// 仕組みの概要:
// 1. テストリソース /csi-native-read-continuation-fixture.json に、実際のセッションで記録されたトランザクション列
//    （transactions[0..]、各々に recordBytesBase64・resources・メタデータを含む）が入っている。
// 2. genesis()（セッション定義）と activation()（transactions[0]、ワーカー起動）を作り、
//    prefix(n) で transactions[1..n-1] を順に advance() して「n 番目の直前までの状態（Prefix）」を再構築する。
// 3. 各テストは n 番目のトランザクションを改変し、advance() が受理/拒否（RuntimeBrokerException）するかを見る。
// 本番では Broker がワーカーから届くコミット要求をこの証明で検証し、改ざん・順序違反・サイズ超過を拒否する。
// 用語: Prefix = ここまでに検証済みの会話状態、Receipt = ツール実行結果の受領記録、
//       delta ordinal = モデルのストリーミング差分の通し番号、checkpoint = ツール状態のスナップショット。
class CsiNativeReadContinuationProofTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    // 【補足】以下のフィールドはテストインスタンス生成時（JUnit は各 @Test ごとに新しいインスタンスを作る）に初期化される。
    // bodies は resourceId → バイト列の疑似ストレージで、reader はそこからリソース本体を読む関数。
    private final JsonNode fixture = fixture();
    private final RuntimeProvisionRequest original = CsiFilesRetirementProfile.request(new ContextBinding(
            fixture.path("sessionKey").path("tenantId").textValue(),
            fixture.path("sessionKey").path("workspaceId").textValue(), 1, "unit-storage", ".",
            CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1), fixture.path("cwd").textValue(),
            fixture.path("sessionKey").path("sessionId").textValue());
    private final Map<String, byte[]> bodies = bodies();
    private final Function<JsonNode, byte[]> reader = ref -> bodies.get(ref.path("resourceId").textValue());
    private final String writer = fixture.path("writerId").textValue();
    private final CsiNativeActivationProof.Genesis genesis = CsiNativeActivationProof.genesis(
            records(fixture.path("sessionCreate")), original, reader);
    private final CsiNativeActivationProof.Activation activation = CsiNativeActivationProof.activation(
            transaction(0), request(0), original, writer, genesis.definitionDigest(), null, reader);

    // 【補足】ツール呼び出しの「受け付け拒否（non-admission）」結果は、実行（dispatch）前かつ決定的な理由の場合だけ受理されることを検証する:
    // - 不正入力の呼び出し（calls[1]）に "CSI file input is invalid." を返す → 受理。拒否済み ID に記録され、
    //   checkpoint・attempt は変わらず、intent（実行予定）や receipt（実行結果）は作られない。
    // - 同じ拒否の二重登録、実行開始後（intent 作成後）の遅れた拒否 → 拒否。
    // - 有効な呼び出し（calls[0]）への偽の拒否、理由文言の取り違え → 拒否。
    // 拒否理由は CsiNativeToolContent.refusalReason() で再計算して照合されるため、ワーカーが任意に拒否を捏造できない。
    @Test
    void acceptsOnlyDeterministicNonAdmissionResultsBeforeDispatch() throws Exception {
        var before = prefix(9);
        var invalidCall = before.pendingBatch().calls().get(1);
        var refusal = refusal(before, invalidCall, "CSI file input is invalid.");
        var after = advance(refusal.transaction(), refusal.metadata(), before);
        assertEquals(Set.of(invalidCall.id()), after.pendingBatch().refusedFunctionIds());
        assertEquals(before.checkpoint(), after.checkpoint());
        assertEquals(before.attempt(), after.attempt());
        assertEquals(0, after.intents().size());
        assertEquals(0, after.receipts().size());
        assertThrows(RuntimeBrokerException.class, () -> {
            var duplicate = refusal(after, invalidCall, "CSI file input is invalid.");
            advance(duplicate.transaction(), duplicate.metadata(), after);
        });
        var dispatched = advance(9, after);
        assertEquals(1, dispatched.intents().size());
        assertThrows(RuntimeBrokerException.class, () -> {
            var late = refusal(dispatched, invalidCall, "CSI file input is invalid.");
            advance(late.transaction(), late.metadata(), dispatched);
        });
        var validCall = before.pendingBatch().calls().getFirst();
        var fake = refusal(before, validCall, "CSI file input is invalid.");
        assertThrows(RuntimeBrokerException.class, () -> advance(fake.transaction(), fake.metadata(), before));
        var wrongReason = refusal(before, invalidCall, "CSI file input exceeds the durable Session limit.");
        assertThrows(RuntimeBrokerException.class, () -> advance(wrongReason.transaction(), wrongReason.metadata(), before));
    }

    // 【補足】呼び出しバッチの全件が拒否された場合、保留バッチと attempt が解放され（null）、
    // checkpoint は変わらず、次のモデル呼び出し（transactions[18] の開始）だけが続行できることを検証する。
    @Test
    void aCompletelyRefusedBatchReleasesOnlyTheModelContinuation() throws Exception {
        var prior = prefix(9);
        var call = prior.pendingBatch().calls().get(1);
        var batch = new CsiNativeActivationProof.PendingBatch(prior.pendingBatch().messageId(),
                prior.pendingBatch().contentRef(), List.of(call));
        // Derived semantic case: retain the original refused call, without its two valid peers.
        // 元のケースから導出した意味上のテストケース。拒否された元の
        // 呼び出しを残し、同じ組にあった有効な二つの呼び出しを除く。
        var before = new CsiNativeActivationProof.Prefix(prior.input(), prior.checkpoint(), prior.lastMessageId(),
                prior.attempt(), prior.assistantCommitted(), prior.stream(), prior.usedIds(), batch,
                prior.batches(), prior.fileHistory(), prior.intents(), prior.receipts(), prior.nextDeltaOrdinal());
        var refusal = refusal(before, call, "CSI file input is invalid.");
        var after = advance(refusal.transaction(), refusal.metadata(), before);
        assertNull(after.pendingBatch());
        assertNull(after.attempt());
        assertEquals(before.checkpoint(), after.checkpoint());
        assertEquals(0, after.receipts().size());
        var start = transaction(18);
        ((ObjectNode) start.events().getFirst().path("payload")).set("inputCheckpointRef", after.checkpoint().ref());
        assertEquals("started", advance(start, request(18), after).attempt().stage());
    }

    // 【補足】拒否理由の判定（CsiNativeToolContent.refusalReason）が、実行時と同じルート制約と容量上限を使うことを検証する:
    // - file_path が "."・空白混じり・ワークスペース外（../）・絶対パス → "invalid"。
    // - write_file の入力は、ラッパー JSON（harnessSessionId 等を含む正規化 JSON）全体で 64 KiB ちょうどまでは許可、
    //   1 バイト超えると "exceeds the durable Session limit"。overhead を差し引いて境界値を正確に作っている。
    @Test
    void refusalUsesTheSameRootAndFullInputCapacityLimits() {
        var source = prefix(9).pendingBatch().calls().getFirst();
        for (String path : List.of(".", " ./ ", "../outside", "/absolute")) {
            ObjectNode args = JSON.createObjectNode().put("file_path", path);
            var call = new CsiNativeActivationProof.FunctionCall(source.id(), "read_file", args, 0, 0);
            assertEquals("CSI file input is invalid.", com.alibaba.qwen.code.runtimebroker.CsiNativeToolContent.refusalReason(original, call));
        }
        ObjectNode args = JSON.createObjectNode().put("file_path", "owned.txt").put("content", "");
        var call = new CsiNativeActivationProof.FunctionCall(source.id(), "write_file", args, 0, 0);
        ObjectNode payload = JSON.createObjectNode().put("toolName", "write_file");
        payload.set("input", args);
        ObjectNode wrapper = JSON.createObjectNode().put("harnessSessionId", original.getIsolationKey())
                .put("runtimeSessionId", original.getIsolationKey()).put("payloadJson", CsiNativeActivationProof.canonical(payload));
        int overhead = CsiNativeActivationProof.utf8(CsiNativeActivationProof.canonical(wrapper)).length;
        args.put("content", "x".repeat(64 * 1024 - overhead));
        assertNull(com.alibaba.qwen.code.runtimebroker.CsiNativeToolContent.refusalReason(original, call));
        args.put("content", args.path("content").textValue() + "x");
        assertEquals("CSI file input exceeds the durable Session limit.", com.alibaba.qwen.code.runtimebroker.CsiNativeToolContent.refusalReason(original, call));
    }

    // 【補足】指定した呼び出しに対する「拒否結果メッセージ」のコミット要求を合成するヘルパー。
    // transactions[13] のイベントを雛形に、新しいメッセージ ID・次のシーケンス番号を付け、
    // functionResponse.error に理由を入れたメッセージ本体を publish() して contentRef を差し替える。
    private Changed refusal(CsiNativeActivationProof.Prefix before, CsiNativeActivationProof.FunctionCall call,
            String reason) throws Exception {
        ObjectNode event = transaction(13).events().getFirst().deepCopy();
        ObjectNode metadata = request(9).deepCopy();
        String messageId = java.util.UUID.randomUUID().toString();
        event.put("eventId", "message:" + messageId).put("sequence", metadata.path("expectedCommittedSequence").longValue() + 1);
        ObjectNode payload = (ObjectNode) event.path("payload");
        ObjectNode record = (ObjectNode) JSON.readTree(reader.apply(payload.path("contentRef")));
        record.put("uuid", messageId).put("parentUuid", before.lastMessageId());
        var response = ((ObjectNode) record.path("message")).putArray("parts").addObject().putObject("functionResponse");
        response.put("id", call.id()).put("name", call.name()).putObject("response").put("error", reason);
        payload.put("messageId", messageId).put("parentMessageId", before.lastMessageId());
        payload.set("contentRef", publish("managed-message", JSON.writeValueAsBytes(record)));
        metadata.put("operation", "commitMessage").put("commandId", "recorder:" + messageId)
                .put("contentDigest", genesis.definitionDigest());
        return new Changed(new CsiNativeActivationProof.Transaction(List.of(event), messageId), metadata);
    }

    // 【補足】大きなツール結果（マルチバイト文字・絵文字を含む約 10,000 行）をチャンク分割で受け取り、
    // 成功/エラーどちらでも、元のエンベロープと「モデル履歴用に変換した結果（convertedResult）」が
    // 完全一致で保持されることを検証する。文字化けや切り詰めがあると会話の再開時に内容が食い違うため。
    @Test
    void acceptsChunkedFullResultsAndRetainsExactConvertedHistory() throws Exception {
        for (String status : List.of("success", "error")) {
            var before = prefix(12);
            ObjectNode envelope = JSON.createObjectNode().put("executionStatus", status);
            envelope.putArray("responseParts").addObject().put("text", "原文 😀\n".repeat(10_000));
            if (status.equals("error")) {
                envelope.putObject("error").put("message", "failure");
            }
            var changed = receipt(envelope, true);
            var after = advance(changed.transaction(), changed.metadata(), before);
            var body = after.receipts().values().iterator().next().body();
            assertEquals(envelope, body.path("envelope"));
            assertEquals(CsiNativeActivationProof.convertedResult(envelope, before.pendingBatch().calls().getFirst()),
                    body.path("history").path("parts"));
        }
    }

    // 【補足】HTTP で受け取れる実行結果の最大サイズ（CsiNativeReadbackProtocol.EXECUTION_RESULT_LIMIT）ちょうどの
    // エラー結果は受理され、1 バイト超えると receipt の作成段階で拒否されることを検証する（境界値テスト）。
    // エラーメッセージが変換後の履歴に重複して入っても上限内に収まる設計であることの確認でもある。
    @Test
    void acceptsTheMaximumHttpResultIncludingDuplicatedRuntimeError() throws Exception {
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "error");
        envelope.putArray("responseParts");
        var error = envelope.putObject("error").put("message", "");
        int overhead = CsiNativeActivationProof.utf8(CsiNativeActivationProof.canonical(envelope)).length;
        error.put("message", "x".repeat(CsiNativeReadbackProtocol.EXECUTION_RESULT_LIMIT - overhead));
        var changed = receipt(envelope, true);
        assertEquals(envelope, advance(changed.transaction(), changed.metadata(), prefix(12))
                .receipts().values().iterator().next().body().path("envelope"));
        error.put("message", error.path("message").textValue() + "x");
        assertThrows(RuntimeBrokerException.class, () -> receipt(envelope, true));
    }

    // 【補足】チャンク化された receipt の後、続くトランザクションが正しく進むことを検証する:
    // 1. transactions[12]: 40 KiB の結果を receipt として登録。
    // 2. transactions[13]: 結果メッセージの parts を receipt の変換済み履歴に差し替えてコミット。
    // 3. transactions[14]: checkpoint の該当ツール項目の outcomeRef を receipt の参照に差し替えてコミット。
    // 最終的にツール項目が "settled"（決着）になり、outcomeRef が receipt を指すこと。
    @Test
    void advancesTheResultMessageAndCheckpointAfterAChunkedReceipt() throws Exception {
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts").addObject().put("text", "x".repeat(40 * 1024));
        var changed = receipt(envelope, true);
        var after = advance(changed.transaction(), changed.metadata(), prefix(12));
        var outcome = after.receipts().values().iterator().next();
        ObjectNode event = transaction(13).events().getFirst().deepCopy();
        ObjectNode metadata = request(13).deepCopy();
        ObjectNode record = (ObjectNode) JSON.readTree(reader.apply(event.path("payload").path("contentRef")));
        ((ObjectNode) record.path("message")).set("parts", outcome.body().path("history").path("parts"));
        JsonNode messageRef = publish("managed-message", JSON.writeValueAsBytes(record));
        ((ObjectNode) event.path("payload")).set("contentRef", messageRef);
        after = advance(new CsiNativeActivationProof.Transaction(List.of(event), transaction(13).lastRecordUuid()), metadata, after);
        event = transaction(14).events().getFirst().deepCopy();
        metadata = request(14).deepCopy();
        ObjectNode checkpoint = (ObjectNode) JSON.readTree(reader.apply(event.path("payload").path("stateRef")));
        for (JsonNode item : checkpoint.path("tools").path("items")) {
            if (outcome.body().path("executionCallId").equals(item.path("executionCallId"))) {
                ((ObjectNode) item).set("outcomeRef", outcome.ref());
            }
        }
        var checkpointRef = publish("managed-checkpoint", JSON.writeValueAsBytes(checkpoint));
        ((ObjectNode) event.path("payload")).set("stateRef", checkpointRef);
        metadata.put("contentDigest", checkpointRef.path("digest").textValue())
                .put("latestCheckpointResourceId", checkpointRef.path("resourceId").textValue());
        after = advance(new CsiNativeActivationProof.Transaction(List.of(event), transaction(14).lastRecordUuid()), metadata, after);
        assertEquals("settled", after.checkpoint().state().path("tools").path("items").get(0).path("state").textValue());
        assertEquals(outcome.ref(), after.checkpoint().state().path("tools").path("items").get(0).path("outcomeRef"));
    }

    // 【補足】不正な receipt を拒否することを検証する:
    // - 分割せず 1 リソースで送った大きな結果（inline）→ 拒否。
    // - チャンクのマニフェスト改ざん: パート欠落(missing)、本体 1 ビット反転でダイジェスト不一致(digest)、
    //   同じパートの重複(duplicate)、短縮して長さ・ダイジェストを辻褄合わせ(short)、未知キー追加(extra)、
    //   パート数を 70 以上に水増し(count) → いずれも拒否。
    @Test
    void refusesOversizedUnchunkedReceiptsAndMissingChangedOrRepeatedParts() throws Exception {
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts").addObject().put("text", "x".repeat(40 * 1024));
        var inline = receipt(envelope, false);
        assertThrows(RuntimeBrokerException.class, () -> advance(inline.transaction(), inline.metadata(), prefix(12)));
        for (String fault : List.of("missing", "digest", "duplicate", "short", "extra", "count")) {
            var changed = receipt(envelope, true);
            var ref = changed.transaction().events().getFirst().path("payload").path("toolOutcomeRef");
            ObjectNode manifest = (ObjectNode) JSON.readTree(reader.apply(ref));
            var parts = (com.fasterxml.jackson.databind.node.ArrayNode) manifest.path("parts");
            String partId = parts.get(0).path("resourceId").textValue();
            switch (fault) {
                case "missing" -> bodies.remove(partId);
                case "digest" -> bodies.get(partId)[0] ^= 1;
                case "duplicate" -> parts.set(1, parts.get(0));
                case "short" -> {
                    byte[] shortened = java.util.Arrays.copyOf(bodies.get(partId), 10);
                    bodies.put(partId, shortened);
                    ((ObjectNode) parts.get(0)).put("byteLength", shortened.length)
                            .put("digest", CsiNativeActivationProof.sha256(shortened));
                }
                case "extra" -> manifest.put("foreign", true);
                default -> {
                    while (parts.size() <= 69) {
                        parts.add(parts.get(0));
                    }
                }
            }
            var changedRef = publish("managed-tool-outcome-chunks", JSON.writeValueAsBytes(manifest));
            ((ObjectNode) changed.transaction().events().getFirst().path("payload")).set("toolOutcomeRef", changedRef);
            ((ObjectNode) changed.metadata()).put("contentDigest", changedRef.path("digest").textValue());
            assertThrows(RuntimeBrokerException.class, () -> advance(changed.transaction(), changed.metadata(), prefix(12)), fault);
        }
    }

    // 【補足】transactions[12]（ツール結果の受領）を雛形に、任意のエンベロープで結果本体を作り直すヘルパー。
    // chunked=true なら本体を 60 KiB ごとのパートに分けて publish し、パート一覧（マニフェスト）を toolOutcomeRef にする。
    // false なら本体を 1 リソースとして publish する。metadata の contentDigest も新しい参照に合わせる。
    private Changed receipt(ObjectNode envelope, boolean chunked) throws Exception {
        var before = prefix(12);
        var tx = transaction(12);
        ObjectNode event = tx.events().getFirst().deepCopy();
        ObjectNode metadata = request(12).deepCopy();
        var oldRef = event.path("payload").path("toolOutcomeRef");
        ObjectNode body = (ObjectNode) JSON.readTree(reader.apply(oldRef));
        body.set("envelope", envelope);
        ((ObjectNode) body.path("history")).set("parts",
                CsiNativeActivationProof.convertedResult(envelope, before.pendingBatch().calls().getFirst()));
        byte[] bytes = JSON.writeValueAsBytes(body);
        JsonNode ref;
        if (chunked) {
            ObjectNode manifest = JSON.createObjectNode();
            var parts = manifest.putArray("parts");
            for (int offset = 0; offset < bytes.length; offset += 60 * 1024) {
                parts.add(publish("managed-tool-outcome-part",
                        java.util.Arrays.copyOfRange(bytes, offset, Math.min(bytes.length, offset + 60 * 1024))));
            }
            ref = publish("managed-tool-outcome-chunks", JSON.writeValueAsBytes(manifest));
        } else {
            ref = publish("managed-tool-outcome", bytes);
        }
        ((ObjectNode) event.path("payload")).set("toolOutcomeRef", ref);
        metadata.put("contentDigest", ref.path("digest").textValue());
        return new Changed(new CsiNativeActivationProof.Transaction(List.of(event), tx.lastRecordUuid()), metadata);
    }

    // 【補足】バイト列を疑似ストレージ（bodies）に保存し、本番と同形式のリソース参照
    // （resourceId・kind・schemaVersion・byteLength・sha256 ダイジェスト）を返す。
    private JsonNode publish(String kind, byte[] bytes) {
        String resourceId = java.util.UUID.randomUUID().toString();
        bodies.put(resourceId, bytes);
        return JSON.createObjectNode().put("resourceId", resourceId).put("kind", kind).put("schemaVersion", 1)
                .put("byteLength", bytes.length).put("digest", CsiNativeActivationProof.sha256(bytes));
    }

    // 【補足】元セッションの再生: 2 件の read 結果が揃い（receipts=2、continuation phase=results_ready）、
    // 次のモデル差分は ordinal 1 から始まる。transactions[19] を適用すると ordinal 2 に進み、
    // ストリームの最初のシーケンスが 21、テキストが記録どおりになることを確認する。
    @Test
    void replaysOriginalTwoReadResultsAndTheSecondModelDeltaAtOrdinalOne() {
        var before = prefix(19);
        assertNull(before.stream());
        assertEquals(1, before.nextDeltaOrdinal());
        assertEquals(2, before.receipts().size());
        assertEquals("results_ready", before.checkpoint().state().path("continuation").path("phase").textValue());
        var continued = advance(19, before);
        assertEquals(2, continued.nextDeltaOrdinal());
        assertEquals(21, continued.stream().firstSequence());
        assertEquals(transaction(19).events().getFirst().path("payload").path("text").textValue(), continued.stream().text());
    }

    // 【補足】まだ何も表示されていない段階では、モデル呼び出しの静かな再試行（silent retry）により
    // ordinal が 0 に戻ることは許すが、それ以外の飛び（1 → 2 など）は csi_original_activation_unavailable で拒否する。
    @Test
    void acceptsTheSilentRetryResetButRefusesAnyOtherJump() {
        var before = prefix(19);
        var reset = changedOrdinal(transaction(19), request(19), 0);
        var continued = advance(reset.transaction(), reset.metadata(), before);
        assertEquals(1, continued.nextDeltaOrdinal());
        assertEquals(21, continued.stream().firstSequence());
        var jump = changedOrdinal(transaction(19), request(19), 2);
        assertEquals("csi_original_activation_unavailable", assertThrows(RuntimeBrokerException.class,
                () -> advance(jump.transaction(), jump.metadata(), before)).getCode());
    }

    // 【補足】既にユーザーに見えているメッセージ（ストリームが始まった後）の途中では、ordinal を 0 に戻す
    // リセットは許されないことを検証する。続きの ordinal 2 は受理されるが、0 への巻き戻しは拒否。
    // 許してしまうと、表示済みのテキストと再生成テキストが混ざった履歴が確定してしまう。
    @Test
    void doesNotAllowResetInsideAnAlreadyVisibleMessage() {
        var before = advance(19, prefix(19));
        var next = changedOrdinal(transaction(19), request(19), 2);
        ((ObjectNode) next.transaction().events().getFirst()).put("sequence", 22);
        ((ObjectNode) next.metadata()).put("expectedCommittedSequence", 21).put("expectedJournalRevision", 21);
        assertEquals(3, advance(next.transaction(), next.metadata(), before).nextDeltaOrdinal());
        var repeated = changedOrdinal(transaction(19), request(19), 0);
        ObjectNode event = (ObjectNode) repeated.transaction().events().getFirst();
        event.put("sequence", 22);
        ((ObjectNode) repeated.metadata()).put("expectedCommittedSequence", 21).put("expectedJournalRevision", 21);
        assertEquals("csi_original_activation_unavailable", assertThrows(RuntimeBrokerException.class,
                () -> advance(repeated.transaction(), repeated.metadata(), before)).getCode());
    }

    // 【補足】ストリーム中のメッセージを正式に取り消す（assistantRetract → message.retracted イベント）と、
    // ストリームが閉じられ ordinal が 0 に戻ることを検証する。取り消し後の再試行はこの経路でのみ許される。
    @Test
    void resetsTheOrdinalAfterAnOriginalStreamRetraction() {
        var before = advance(19, prefix(19));
        ObjectNode metadata = request(19).deepCopy();
        String messageId = before.stream().messageId();
        String command = "assistant-retract:" + before.input().inputId() + ":" + messageId;
        metadata.put("operation", "assistantRetract").put("commandId", command)
                .put("expectedCommittedSequence", 21).put("expectedJournalRevision", 21)
                .put("contentDigest", CsiNativeActivationProof.sha256(CsiNativeActivationProof.utf8(messageId + ":21")));
        ObjectNode event = transaction(19).events().getFirst().deepCopy();
        event.put("sequence", 22).put("eventId", command).put("kind", "message.retracted");
        event.putObject("payload").put("messageId", messageId).put("turnId", before.input().inputId()).put("fromSequence", 21);
        var retracted = advance(new CsiNativeActivationProof.Transaction(List.of(event), "derived-retraction"), metadata, before);
        assertNull(retracted.stream());
        assertEquals(0, retracted.nextDeltaOrdinal());
    }

    // 【補足】コマンド ID 末尾の ":<ordinal>" を指定値に書き換え、イベント ID も揃えたトランザクションを作るヘルパー。
    private Changed changedOrdinal(CsiNativeActivationProof.Transaction tx, JsonNode metadata, int ordinal) {
        ObjectNode changed = metadata.deepCopy();
        String command = changed.path("commandId").textValue();
        command = command.substring(0, command.lastIndexOf(':') + 1) + ordinal;
        changed.put("commandId", command);
        ObjectNode event = tx.events().getFirst().deepCopy();
        event.put("eventId", command);
        return new Changed(new CsiNativeActivationProof.Transaction(List.of(event), tx.lastRecordUuid()), changed);
    }

    // 【補足】空の Prefix から transactions[1]〜[exclusive-1] を順に advance し、exclusive 番目の直前の状態を作る。
    private CsiNativeActivationProof.Prefix prefix(int exclusive) {
        var prefix = CsiNativeActivationProof.Prefix.empty();
        for (int index = 1; index < exclusive; index++) {
            prefix = advance(index, prefix);
        }
        return prefix;
    }

    private CsiNativeActivationProof.Prefix advance(int index, CsiNativeActivationProof.Prefix prefix) {
        return advance(transaction(index), request(index), prefix);
    }

    // 【補足】本体の CsiNativeActivationProof.advance() を呼ぶ。期待するジャーナル版とコミット済みシーケンスは
    // metadata から取り、楽観的な順序チェック（前提とする版が一致しなければ拒否）に使われる。
    private CsiNativeActivationProof.Prefix advance(CsiNativeActivationProof.Transaction tx, JsonNode metadata,
            CsiNativeActivationProof.Prefix prefix) {
        return CsiNativeActivationProof.advance(tx, metadata, original, writer, genesis, activation,
                metadata.path("expectedJournalRevision").longValue(), metadata.path("expectedCommittedSequence").longValue(),
                prefix, reader);
    }

    // 【補足】フィクスチャの index 番目の記録バイト列からトランザクションを復元する。
    // 直前のトランザクション（index 0 なら sessionCreate）の最後のレコード UUID を親として渡し、記録の連結を検証させる。
    private CsiNativeActivationProof.Transaction transaction(int index) {
        JsonNode prior = index == 0 ? fixture.path("sessionCreate") : request(index - 1);
        return CsiNativeActivationProof.transaction(records(request(index)), request(index), original,
                records(prior).getLast().path("uuid").textValue());
    }

    private static List<JsonNode> records(JsonNode request) {
        return CsiNativeActivationProof.records(Base64.getDecoder().decode(request.path("recordBytesBase64").textValue()));
    }

    private JsonNode request(int index) {
        return fixture.path("transactions").get(index);
    }

    // 【補足】フィクスチャ内の全リソースを疑似ストレージに読み込む。bytesBase64 を持たない項目は既出リソースの再参照。
    // 読み込み時にダイジェストと長さを検証し、フィクスチャ自体の破損を早期に検出する。
    private Map<String, byte[]> bodies() {
        Map<String, byte[]> result = new HashMap<>();
        addBodies(result, fixture.path("sessionCreate"));
        fixture.path("transactions").forEach(request -> addBodies(result, request));
        return result;
    }

    private void addBodies(Map<String, byte[]> bodies, JsonNode request) {
        for (JsonNode resource : request.path("resources")) {
            byte[] bytes = resource.has("bytesBase64")
                    ? Base64.getDecoder().decode(resource.path("bytesBase64").textValue())
                    : bodies.get(resource.path("resourceId").textValue());
            assertNotNull(bytes);
            assertEquals(resource.path("digest").textValue(), CsiNativeActivationProof.sha256(bytes));
            assertEquals(resource.path("byteLength").longValue(), bytes.length);
            bodies.put(resource.path("resourceId").textValue(), bytes);
        }
    }

    private static JsonNode fixture() {
        try (var stream = CsiNativeReadContinuationProofTest.class.getResourceAsStream("/csi-native-read-continuation-fixture.json")) {
            if (stream == null) {
                throw new IllegalStateException("Original native Read fixture is unavailable");
            }
            return JSON.readTree(stream);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】改変したトランザクションと、それに対応するコミット要求メタデータの組。
    private record Changed(CsiNativeActivationProof.Transaction transaction, JsonNode metadata) {
    }
}
