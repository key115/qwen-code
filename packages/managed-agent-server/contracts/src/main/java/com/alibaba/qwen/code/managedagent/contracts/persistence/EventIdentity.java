package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;

/**
 * The Item and content Part that an event changes, named as the Items
 * projection names them. Projection version 1 derives both from the event and
 * the event right before it, so they are fixed when the event is accepted.
 *
 * <p>Stored events and the V15 backfill use this rule as version 1. A
 * different rule needs a new projection version, not a change to this one.
 *
 * 日本語
 * イベントが変更する Item とコンテンツの Part を、Items の表示用データと同じ規則で命名する。
 * バージョン 1 は当該イベントとその直前のイベントから両方を導くため、イベントの受理時点で値が固定される。
 *
 * <p>保存済みイベントと V15 の既存データ補完ではこの規則をバージョン 1 と
 * して使う。別の規則を導入する場合は、この規則を変更せず投影のバージョンを上げる。
 */
public final class EventIdentity {
    public static final int SCHEMA_VERSION = 1;
    public static final int PROJECTION_VERSION = 1;

    private EventIdentity() {
    }

    /**
     * Returns the identity of an event.
     *
     *
     * 日本語
     * イベントの識別情報を返す。
     * @param previous the identity of the Session's event at
     *     {@code sequence - 1}, or null for the first event
     *
     * 当該 Session の {@code sequence - 1} のイベント識別情報。最初のイベントの場合は null
     */
    public static Identity of(String type, String turnId, long sequence,
            Map<String, Object> data, Identity previous) {
        requireHarnessId(data.get("itemId"), "data.itemId");
        requireHarnessId(data.get("contentPartId"), "data.contentPartId");
        return switch (type) {
            case "turn.accepted", "item.input.added" -> new Identity(type,
                    itemId(data, StoreModels.inputItemId(turnId)), null);
            case "item.output_text.delta", "item.reasoning.delta" ->
                    textIdentity(type, turnId, sequence, data, previous);
            case "item.tool_call.updated", "item.tool_result.updated" -> new Identity(type,
                    toolItemId(turnId, sequence, data), null);
            default -> new Identity(type, null, null);
        };
    }

    /** Whether the identity of an event of this type depends on the last. （この種類のイベントの識別情報が、直前のイベントに依存するかを判定する。） */
    public static boolean continuesPrevious(String type) {
        return "item.output_text.delta".equals(type)
                || "item.reasoning.delta".equals(type);
    }

    public static String assistantItemId(String turnId) {
        return "item_" + turnId + "_assistant";
    }

    public static String partType(String type) {
        return "item.reasoning.delta".equals(type) ? "reasoning"
                : "output_text";
    }

    public static String textPartId(String turnId, String partType, long sequence) {
        return "part_" + turnId + "_" + partType + "_" + sequence;
    }

    public static String toolItemId(String turnId, long sequence,
            Map<String, Object> data) {
        String itemId = string(data.get("itemId"));
        if (itemId != null) {
            return itemId;
        }
        String callId = string(data.get("toolCallId"));
        if (callId == null) {
            callId = string(data.get("callId"));
        }
        return callId == null
                ? "item_tool_" + UUID.nameUUIDFromBytes(
                        (turnId + ":sequence:" + sequence)
                                .getBytes(StandardCharsets.UTF_8))
                : toolCallItemId(turnId, callId);
    }

    /**
     * The Item a tool call with this callId belongs to. The Harness event
     * projector names the stored tool_call event's Item with this same rule,
     * so the published tool result lands on the same Item.
     *
     * 日本語
     * この callId のツール呼び出しが属する Item を返す。Harness のイベント投影でも同じ規則で
     * 保存済み tool_call イベントの Item を決めるため、公開したツール結果が同じ Item に入る。
     */
    public static String toolCallItemId(String turnId, String callId) {
        return "item_tool_" + UUID.nameUUIDFromBytes(
                (turnId + ":" + callId).getBytes(StandardCharsets.UTF_8));
    }

    // A text delta continues the Part of the delta right before it when both
    // belong to the same Item and Part type; the projection skips empty text.
    //
    // 日本語
    // 直前の差分と Item および Part の型が一致する場合、
    // テキスト差分を直前と同じ Part に追加する。投影では空のテキストを読み飛ばす。
    private static Identity textIdentity(String type, String turnId,
            long sequence, Map<String, Object> data, Identity previous) {
        String text = string(data.get("text"));
        if (text == null || text.isEmpty()) {
            return new Identity(type, null, null);
        }
        String itemId = itemId(data, assistantItemId(turnId));
        boolean continues = previous != null
                && type.equals(previous.type())
                && itemId.equals(previous.itemId())
                && previous.contentPartId() != null;
        return new Identity(type, itemId, continues
                ? previous.contentPartId()
                : textPartId(turnId, partType(type), sequence));
    }

    private static String itemId(Map<String, Object> data, String fallback) {
        String itemId = string(data.get("itemId"));
        return itemId == null ? fallback : itemId;
    }

    private static String string(Object value) {
        return value instanceof String ? (String) value : null;
    }

    // A harness-supplied Item/Part identity lands in a VARCHAR(128) column.
    // PAD SPACE collations fold trailing spaces, so two distinct ids would
    // compare equal; the boundary refuses them rather than relying on the
    // column to preserve exactness. Absent (non-string) values name nothing.
    //
    // 日本語
    // Harness が指定する Item と Part の ID は
    // VARCHAR(128) 列に保存する。PAD SPACE 照合順序では末尾の
    // 空白を区別せず、異なる ID が等しいと判定されうるため、入力を受け付ける段階で
    // 末尾に空白がある ID を拒否する。文字列以外の値は未指定として扱う。
    private static void requireHarnessId(Object value, String label) {
        if (!(value instanceof String id)) {
            return;
        }
        if (id.isEmpty() || id.length() > 128 || id.endsWith(" ")
                || id.codePoints().anyMatch(point ->
                        point >= Character.MIN_SURROGATE
                                && point <= Character.MAX_SURROGATE)) {
            throw new IllegalArgumentException(label
                    + " must be 1-128 well-formed characters without trailing spaces");
        }
    }

    public record Identity(String type, String itemId, String contentPartId) {
    }
}
