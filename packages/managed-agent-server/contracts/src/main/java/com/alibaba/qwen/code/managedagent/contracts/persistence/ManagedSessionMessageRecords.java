package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.List;
import java.util.Set;
import java.util.function.BooleanSupplier;

/**
 * The {@code managed-session_message} body (H4d of #12827): one message
 * between a parent Session and one of its child Sessions, committed once in
 * each journal by that journal's own writer — the sender's
 * {@code outbound} outbox entry and the target's {@code inbound} receipt,
 * both keyed by the same {@code messageId}. The shared fixtures in
 * packages/core pin the validator, and managed-session-message-record.ts
 * there replays the same cases. H4d-b's runtime produces it: the managed
 * send_message and the session message relay.
 *
 * 日本語
 * {@code managed-session_message} の本体（#12827 の H4d）。
 * 親 Session とその子 Session の間のメッセージ 1 件を、それぞれのジャーナルの書き手が
 * 一度ずつ確定する。送信側に {@code outbound} の送信キュー項目、
 * 宛先側に {@code inbound} の受領記録を置き、同じ {@code messageId} を
 * 両方のキーに使う。packages/core の共有フィクスチャで検証規則を固定し、同じ場所の
 * managed-session-message-record.ts でも同じケースを検証する。H4d-b の
 * ランタイムではマネージド版の send_message と Session メッセージ中継がこの記録を生成する。
 */
public final class ManagedSessionMessageRecords {
    /**
     * Bytes of stored content, within the durable inline bound. Legacy
     * send_message caps 65536 characters, so multi-byte text it admits may
     * exceed this; a producer bounds bytes before it commits.
     *
     * 日本語
     * 保存する本文のバイト数。永続レコードのインライン上限に収める。従来の send_message は
     * 65536 文字まで許すため、マルチバイト文字列ではこの上限を超えうる。生成側で確定前にバイト数を制限する。
     */
    public static final long MAX_CONTENT_BYTES = 64 * 1024;

    private static final Set<String> KEYS = Set.of("childRunId",
            "contentDigest", "contentRef", "direction", "inputId",
            "messageId", "route", "run", "senderSessionId",
            "targetSessionId");
    /** Every key but the run is fixed across revisions, except
     *
     * 日本語
     * run 以外のキーはリビジョンをまたいで固定する。ただし targetSessionId と inputId は一度だけ設定できる。
     * targetSessionId and inputId, which are set once. */
    private static final List<String> FIXED = List.of("childRunId",
            "contentDigest", "contentRef", "direction", "messageId", "route",
            "senderSessionId");

    private ManagedSessionMessageRecords() {
    }

    /**
     * Checks the body of a managed-session_message domain record. Nothing
     * executes for a message: the send is an act completed by the commit
     * of its content, so the run is settled from its first revision and
     * only its session delivery moves. The outbound run names the sending
     * call; the inbound run, the receipt of an act, names nothing.
     *
     * 日本語
     * managed-session_message ドメインのレコード本体を検査する。送信操作は本文の確定で完了し、
     * メッセージ自体に実行はない。そのため最初のリビジョンから run は確定済みで、Session 配送だけが進む。
     * 送信側の run は送信を行った呼び出しを示し、受信側の run は操作の受領記録として呼び出しを指定しない。
     */
    public static void requireMessage(JsonNode record) {
        ManagedExtensionRecords.closed(record, KEYS, "Session message");
        JsonNode run = record.get("run");
        ManagedExtensionRecords.requireRun(run);
        String direction = record.get("direction").textValue();
        require("outbound".equals(direction) || "inbound".equals(direction),
                "Session message direction must be outbound or inbound");
        String route = record.get("route").textValue();
        require("to_child".equals(route) || "to_parent".equals(route),
                "Session message route must be to_child or to_parent");
        require(run.get("definition").isNull()
                && run.get("effectId").isNull()
                && run.get("dispatchId").isNull()
                && run.get("deliveryId").isNull()
                && run.get("execution").isNull()
                && run.get("runtime").isNull(),
                "Session message run must be purely logical");
        require("settled".equals(run.get("state").textValue()),
                "Session message run must be settled");
        JsonNode delivery = run.get("delivery");
        // The run carries no deliveryId, so the delivery is a session one.
        //
        // 日本語
        // run には deliveryId がないため、配送種別は Session 配送になる。
        require(!delivery.isNull(),
                "Session message delivery must be a session delivery");
        String state = delivery.get("state").textValue();
        ManagedExtensionRecords.id(record.get("messageId"), "messageId");
        ManagedExtensionRecords.id(record.get("childRunId"), "childRunId");
        String sender = ManagedExtensionRecords.id(
                record.get("senderSessionId"), "senderSessionId");
        String target = nullableId(record.get("targetSessionId"),
                "targetSessionId");
        String input = nullableId(record.get("inputId"), "inputId");
        JsonNode contentRef = record.get("contentRef");
        ManagedExtensionRecords.durableRef(contentRef, "contentRef");
        require(contentRef.get("byteLength").longValue() <= MAX_CONTENT_BYTES,
                "Session message content exceeds " + MAX_CONTENT_BYTES
                        + " bytes");
        ManagedExtensionRecords.digest(record.get("contentDigest"),
                "contentDigest");
        require(record.get("contentDigest").textValue().equals(
                contentRef.get("digest").textValue()),
                "Session message contentDigest must name the content's"
                        + " digest");
        require(!sender.equals(target),
                "Session message cannot address its own sender");
        if ("outbound".equals(direction)) {
            require(!run.get("executionCallId").isNull(),
                    "Outbound session message run must name its sending"
                            + " call");
            require(target != null || "planned".equals(state)
                    || "cancelled".equals(state),
                    "Outbound session message must fix its target once its"
                            + " delivery is claimed");
            require((input != null) == ("accepted".equals(state)
                    || "consumed".equals(state)),
                    "Outbound session message names its target's input"
                            + " exactly once accepted");
        } else {
            require(run.get("executionCallId").isNull(),
                    "Inbound session message run must name no call");
            require("accepted".equals(state) || "consumed".equals(state),
                    "Inbound session message delivery must be accepted or"
                            + " consumed");
            require(target != null && input != null,
                    "Inbound session message must name its target and its"
                            + " input");
        }
    }

    /**
     * Whether {@code record} may open a message chain: an outbox entry
     * still planned, or a receipt that opens accepted — never already
     * consumed.
     *
     * 日本語
     * {@code record} がメッセージのリビジョン列を開始できるかを判定する。送信キューの項目は
     * planned、受領記録は accepted で始まり、最初から consumed にはできない。
     */
    public static boolean isMessageStart(JsonNode record) {
        return accepts(() -> {
            requireMessage(record);
            String opening = "outbound".equals(record.get("direction")
                    .textValue()) ? "planned" : "accepted";
            return opening.equals(record.at("/run/delivery/state")
                    .textValue());
        });
    }

    /**
     * Whether {@code next} may follow {@code previous}: the message, its
     * edge, its sender and its content never change, the target and the
     * input are set once, and the delivery takes one shared step at a
     * time. A receipt only moves from accepted to consumed, so a consumed
     * receipt can never be restated.
     *
     * 日本語
     * {@code next} が {@code previous} に続けるかを判定する。メッセージ、
     * Session 間の関係、送信者、内容は変わらず、宛先と入力は一度だけ設定できる。配送は共通規則で 1 段階ずつ進む。
     * 受領記録は accepted から consumed に進むだけで、消費済みの記録を再度記録できない。
     */
    public static boolean isMessageSuccessor(JsonNode previous,
            JsonNode next) {
        return accepts(() -> {
            requireMessage(previous);
            requireMessage(next);
            for (String key : FIXED) {
                if (!ManagedExtensionRecords.same(previous.get(key),
                        next.get(key))) {
                    return false;
                }
            }
            for (String key : List.of("targetSessionId", "inputId")) {
                if (!previous.get(key).isNull()
                        && !ManagedExtensionRecords.same(previous.get(key),
                                next.get(key))) {
                    return false;
                }
            }
            if (!ManagedExtensionRecords.isRunSuccessor(previous.get("run"),
                    next.get("run"))) {
                return false;
            }
            if ("outbound".equals(previous.get("direction").textValue())) {
                return true;
            }
            if (!"accepted".equals(previous.at("/run/delivery/state")
                    .textValue())) {
                return false;
            }
            return "consumed".equals(next.at("/run/delivery/state")
                    .textValue())
                    || ManagedExtensionRecords.same(previous.get("run"),
                            next.get("run"));
        });
    }

    private static String nullableId(JsonNode node, String label) {
        return node.isNull() ? null : ManagedExtensionRecords.id(node, label);
    }

    private static boolean accepts(BooleanSupplier check) {
        try {
            return check.getAsBoolean();
        } catch (InvalidRecordException exception) {
            return false;
        }
    }

    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new InvalidRecordException(message + ".");
        }
    }
}
