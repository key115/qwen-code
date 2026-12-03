package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.SourceEvent;
import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: Harness（エージェント実行ランタイム）から届く生のイベント（SourceEvent）を、
// 公開 API の利用者向けイベント（ProjectedEvent）へ「射影（projection）」＝変換・選別する。
// - 呼び出し元: HarnessEventRecorder / HarnessEventIngest（受信イベントの保存時）、HarnessCoordinator。
// - 変換規則（戻り値 null は「利用者に公開しないイベント」の意味）:
//     turn_complete                     → turn.completed / turn.cancelled（ターン終了。terminal=true）
//     turn_error                        → turn.failed（安全なエラーコードと固定の説明文のみ）
//     user_message_consumed             → item.input.added（キューのメッセージがターンに取り込まれた）
//     session_update: agent_message_chunk → item.output_text.delta（モデル応答テキストの差分）
//     session_update: agent_thought_chunk → item.reasoning.delta（推論/思考テキストの差分）
//     session_update / journal の tool_call(_update) → item.tool_call.updated（ツール呼び出しの状態）
// - 生イベントにはツール引数・出力など機微な内容が含まれうるため、許可したスカラー値だけを写す「ホワイトリスト方式」。
@Component
public class HarnessEventProjector {
    // 【補足】Harness が報告したエラーコードを利用者へそのまま見せてよいかの判定用。英数字と ._:- のみ・128 文字以内。
    // 外れた場合は汎用の hosted_harness_error に置き換え、任意文字列（内部情報など）の漏えいを防ぐ。
    private static final Pattern SAFE_ERROR_CODE = Pattern.compile(
            "^[A-Za-z0-9._:-]{1,128}$");

    // 【補足】生イベント 1 件を公開イベントへ変換する。turnId は現在のターン ID（itemId などの組み立てに使う）。
    // ProjectedEvent の引数は (type, data, terminal=ターン終了か, terminalStatus, errorCode, errorMessage)。

    public ProjectedEvent project(SourceEvent event, String turnId) {
        if ("turn_complete".equals(event.type())) {
            Map<String, Object> data = object(event.data());
            String stopReason = string(data.get("stopReason"));
            // 【補足】停止理由に "cancel" を含む（例: cancelled）ならキャンセル扱い、それ以外は正常完了。
            boolean cancelled = stopReason != null
                    && stopReason.toLowerCase(Locale.ROOT).contains("cancel");
            String type = cancelled ? "turn.cancelled" : "turn.completed";
            String status = cancelled ? "CANCELLED" : "COMPLETED";
            return new ProjectedEvent(type,
                    stopReason == null ? Map.of()
                            : Map.of("stopReason", stopReason),
                    true, status, null, null);
        }
        if ("turn_error".equals(event.type())) {
            Map<String, Object> data = object(event.data());
            String sourceCode = string(data.get("code"));
            String code = sourceCode != null
                    && SAFE_ERROR_CODE.matcher(sourceCode).matches()
                            ? sourceCode : "hosted_harness_error";
            // 【補足】利用者向けメッセージは Harness の文言を使わず、コードごとにサーバー側で決めた固定文を使う
            // （モデル API の生のエラー本文に資格情報や内部 URL が含まれうるため）。未知のコードは汎用文。
            // switch 式（Java 14+）の -> は値を返す形で、break 不要。
            String message = switch (code) {
                case "hosted_turn_limit_exceeded" ->
                        "The Hosted Harness Turn reached its configured model round limit.";
                case "hosted_turn_deadline_exceeded" ->
                        "The Hosted Harness Turn exceeded its deadline.";
                case "model_payment_required" ->
                        "Model API payment required (HTTP 402). Check the provider account balance and billing before retrying.";
                case "model_authentication_failed" ->
                        "Model API authentication failed (HTTP 401). Check the configured provider credentials.";
                case "model_access_denied" ->
                        "Model API access denied (HTTP 403). Check the provider account and model permissions.";
                case "model_request_timeout" ->
                        "The model API request timed out. Try again later.";
                case "model_rate_limited" ->
                        "Model API rate limit exceeded (HTTP 429). Wait and try again later.";
                case "model_request_rejected" ->
                        "The model API rejected the request. Check the model configuration and input.";
                case "model_service_unavailable" ->
                        "The model API service is unavailable. Try again later.";
                case "model_request_failed" ->
                        "Model API request failed. Check the server logs for this session before retrying.";
                default -> "The Hosted Harness Turn failed.";
            };
            return new ProjectedEvent("turn.failed", Map.of(
                    "code", code, "message", message),
                    true, "FAILED", code, message);
        }
        Map<String, Object> data = object(event.data());
        // 【補足】キュー済みユーザーメッセージ（ID が umsg_ で始まる）がターンに取り込まれたことを、
        // テキスト部分だけ抜き出した入力アイテムとして公開する。ID が想定外なら公開しない。
        if ("user_message_consumed".equals(event.type())) {
            String id = string(data.get("messageId"));
            if (id == null || !id.startsWith("umsg_")) {
                return null;
            }
            List<Map<String, Object>> input = new ArrayList<>();
            if (data.get("parts") instanceof List<?> parts) {
                for (Object part : parts) {
                    String text = string(object(part).get("text"));
                    if (text != null) {
                        input.add(Map.of("type", "text", "text", text));
                    }
                }
            }
            return new ProjectedEvent("item.input.added", Map.of("itemId", id, "input", input), false, null, null, null);
        }
        // 【補足】ここから先は ACP の session/update 通知（update.sessionUpdate が種類）を扱う。
        // 対象は session_update イベントと、ジャーナルに確定記録された tool_call_update（managed_journal_event）だけ。
        Map<String, Object> update = object(data.get("update"));
        String kind = string(update.get("sessionUpdate"));
        if (!"session_update".equals(event.type())
                && !("managed_journal_event".equals(event.type())
                        && "tool_call_update".equals(kind))) {
            return null;
        }
        if ("agent_message_chunk".equals(kind)) {
            return textEvent("item.output_text.delta", "output_text",
                    update, turnId);
        }
        if ("agent_thought_chunk".equals(kind)) {
            return textEvent("item.reasoning.delta", "reasoning",
                    update, turnId);
        }
        if ("tool_call".equals(kind)
                || "tool_call_update".equals(kind)) {
            return new ProjectedEvent("item.tool_call.updated",
                    safeToolData(update, turnId, event.id(),
                            "managed_journal_event".equals(event.type())), false, null,
                    null, null);
        }
        return null;
    }

    // 【補足】テキスト差分イベントを作る。itemId は「ターンごとのアシスタント応答 1 件」、contentPartId は
    // その中の部品（output_text か reasoning）を表し、クライアントは同じ ID の差分を連結して表示する。空テキストは捨てる。
    private static ProjectedEvent textEvent(String type, String partType,
            Map<String, Object> update, String turnId) {
        Map<String, Object> content = object(update.get("content"));
        String text = string(content.get("text"));
        if (text == null || text.isEmpty()) {
            return null;
        }
        return new ProjectedEvent(type, Map.of(
                "itemId", "item_" + turnId + "_assistant",
                "contentPartId", "part_" + turnId + "_" + partType,
                "text", text), false, null, null, null);
    }

    // 【補足】ツール呼び出しの更新から、公開してよい項目だけを取り出す（引数や出力本文は含めない）。
    // committed=true（ジャーナル確定済み）で、完了した todo_write の場合に限り、16 KiB 以下の TODO 一覧スナップショットも含める。
    // sourceSequence は元イベントの通番（クライアントが順序付けに使う）。
    private static Map<String, Object> safeToolData(
            Map<String, Object> update, String turnId, Long sourceId, boolean committed) {
        Map<String, Object> safe = new LinkedHashMap<>();
        safe.put("kind", string(update.get("sessionUpdate")));
        copyScalar(update, safe, "toolCallId");
        copyScalar(update, safe, "callId");
        copyScalar(update, safe, "title");
        copyScalar(update, safe, "status");
        copyScalar(update, safe, "name");
        if (committed && "todo_write".equals(update.get("name"))
                && "completed".equals(update.get("status"))
                && update.get("todoSnapshot") instanceof String snapshot
                && snapshot.getBytes(StandardCharsets.UTF_8).length <= 16 * 1024) {
            safe.put("todoSnapshot", snapshot);
        }
        if (sourceId != null && sourceId > 0) {
            safe.put("sourceSequence", sourceId);
        }
        String callId = string(update.get("toolCallId"));
        if (callId == null) {
            callId = string(update.get("callId"));
        }
        // EventIdentity.toolCallItemId is the version-1 rule the stored
        // event and the published tool result share; only the no-id fallback
        // diverges, to a separator that no "turnId:callId" can spell.
        // EventIdentity.toolCallItemId は、保存するイベントと公開するツール結果で共通のバージョン1の規則
        // である。ID がない場合の代替値だけは、「turnId:callId」の組では表せない区切りを使って区別する。
        safe.put("itemId", callId == null
                ? "item_tool_" + UUID.nameUUIDFromBytes(
                        (turnId + "#source:" + sourceId)
                                .getBytes(StandardCharsets.UTF_8))
                : EventIdentity.toolCallItemId(turnId, callId));
        return Map.copyOf(safe);
    }

    // 【補足】文字列・数値・真偽値のときだけコピーする（ネストしたオブジェクトや配列は持ち出さない）。
    private static void copyScalar(Map<String, Object> source,
            Map<String, Object> target, String key) {
        Object value = source.get(key);
        if (value instanceof String || value instanceof Number
                || value instanceof Boolean) {
            target.put(key, value);
        }
    }

    // 【補足】object()/string() は、JSON 由来の Object を安全に型変換するヘルパー。型が違えば空 Map / null を返し、
    // ClassCastException を起こさない（Harness からの入力を信用しないため）。
    @SuppressWarnings("unchecked")
    private static Map<String, Object> object(Object value) {
        return value instanceof Map ? (Map<String, Object>) value : Map.of();
    }

    private static String string(Object value) {
        return value instanceof String ? (String) value : null;
    }
}
