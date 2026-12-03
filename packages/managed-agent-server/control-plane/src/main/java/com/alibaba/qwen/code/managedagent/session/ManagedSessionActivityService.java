package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: セッション内でエージェントが行った「活動（activity）」— ツール呼び出し・ファイル操作・
// スキル読み込み — の集計値と明細一覧を、API 応答用 JSON に組み立てる読み取り専用サービス。
// - statistics(): 集計（GET /v1/agents/sessions/{id}/activity-stats）
// - list(): 種類別（tools / files / skills）の明細をページング付きで返す（GET .../activity）
// - 呼び出し元: server の api/ManagedDiagnosticsController。データの元は ManagedExtensionRecordStore。
// - 集計は非同期に再構築されることがあり、readiness が "ready" になるまでは statistics=null / 明細なしで返す。
@Service
@Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true, isolation = Isolation.REPEATABLE_READ)
public class ManagedSessionActivityService {
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;

    public ManagedSessionActivityService(ManagedAgentService sessions, ManagedExtensionRecordStore records) {
        this.sessions = sessions;
        this.records = records;
    }

    // 【補足】閲覧権限を確認した後、集計が ready のときだけ公開するフィールドを写す。
    // toolBuckets / skillBuckets 内の resource は skillIdentity() で公開用の識別情報だけに置き換える（内部情報を出さない）。
    public JsonNode statistics(String tenant, String actor, String session) {
        sessions.requireReadableSession(tenant, actor, session);
        JsonNode statistics = records.findActivityStatistics(tenant, session);
        ObjectNode result = envelope(tenant, session, statistics);
        if (statistics == null || !"ready".equals(statistics.path("readiness").asText())) {
            result.putNull("statistics");
        } else {
            ObjectNode value = result.putObject("statistics");
            for (String field : List.of("tools", "files", "fileOperations", "skills", "skillLoads", "extensionCommands", "toolBuckets", "skillBuckets", "otherTools", "otherSkills")) {
                value.set(field, statistics.path(field).deepCopy());
            }
            if (statistics.has("measurementStartSequence")) {
                value.set("measurementStartSequence", statistics.get("measurementStartSequence"));
            }
            for (String field : List.of("toolBuckets", "skillBuckets")) {
                for (JsonNode bucket : value.path(field)) {
                    if (bucket.path("resource").isObject()) {
                        ((ObjectNode) bucket).set("resource", ManagedActivityDiagnostics.skillIdentity(bucket.path("resource")));
                    }
                }
            }
        }
        return result;
    }

    // 【補足】活動明細のページを返す。処理の流れ:
    //   1. 権限確認、kind（tools/files/skills）と limit（1〜100）の検証。不正なら HTTP 400
    //   2. 集計が未準備、または確定済み通番（head）が無ければ、空の items で返す
    //   3. subject = (テナント, 利用者, セッション, 種類) の SHA-256 ハッシュ。カーソルに埋め込み、
    //      別の利用者・別セッション・別種類のカーソルを流用できないようにする
    //   4. position() でカーソルを解読し、(上限通番 upper, 時刻, キー) から続きを読む。初回は head を上限に固定し、
    //      ページ送りの途中で新しい活動が増えても結果がずれないようにする（スナップショット的なページング）
    //   5. 明細から内部用フィールド（_measurement...）を除き、関連タスクの状態（taskState 等）を付け足す
    //   6. 続きがあれば nextCursor = Base64URL("subject:upper:lastTime:lastKey") を返す
    public JsonNode list(String tenant, String actor, String session, String kind, String cursor, int limit) {
        sessions.requireReadableSession(tenant, actor, session);
        String domain = switch (kind) {
            case "tools" -> ManagedActivityDiagnostics.TOOLS;
            case "files" -> ManagedActivityDiagnostics.FILES;
            case "skills" -> ManagedActivityDiagnostics.SKILLS;
            default -> throw new ManagedAgentException(400, "invalid_activity_kind", "Unknown activity kind.");
        };
        if (limit < 1 || limit > 100) {
            throw new ManagedAgentException(400, "invalid_limit", "Limit must be between 1 and 100.");
        }
        JsonNode statistics = records.findActivityStatistics(tenant, session);
        ObjectNode result = envelope(tenant, session, statistics).put("kind", kind);
        result.putArray("items");
        result.put("hasMore", false).putNull("nextCursor");
        String head = records.diagnosticCommittedSequence(tenant, session);
        if (statistics == null || !"ready".equals(statistics.path("readiness").asText()) || head == null) {
            return result;
        }
        String subject = DigestUtils.sha256Hex(JsonNodeFactory.instance.arrayNode().add("managed-activity/1")
                .add(tenant).add(actor).add(session).add(kind).toString().getBytes(StandardCharsets.UTF_8));
        Position position = position(subject, cursor, Long.parseLong(head));
        var page = records.listActivity(tenant, session, domain, position.upper(), position.time(), position.key(), limit);
        if (page.partial()) {
            result.put("availability", "partial");
            result.withArray("coverageReasons").add("page_budget_exhausted");
        }
        var items = result.putArray("items");
        List<String> taskIds = page.items().stream()
                .map(saved -> saved.path("taskId"))
                .filter(node -> !node.isNull())
                .map(JsonNode::asText)
                .toList();
        Map<String, TaskRow> tasks = records.findTasks(tenant, session, taskIds);
        for (JsonNode saved : page.items()) {
            ObjectNode item = saved.deepCopy();
            item.remove(List.of("_measurementEvidenceDigest", "_measurementOutcomeKnown"));
            if (!saved.path("taskId").isNull()) {
                TaskRow task = tasks.get(saved.path("taskId").asText());
                if (task != null) {
                    item.put("taskState", task.projection().state());
                    item.put("taskRuntimeState", task.projection().runtimeState());
                }
            }
            items.add(item);
        }
        result.put("hasMore", page.hasMore());
        if (page.hasMore()) {
            result.put("nextCursor", Base64.getUrlEncoder().withoutPadding().encodeToString(
                    (subject + ":" + position.upper() + ":" + page.lastTime() + ":" + page.lastKey()).getBytes(StandardCharsets.UTF_8)));
        }
        return result;
    }

    // 【補足】statistics()/list() 共通の外枠。availability は 記録なし→"not_recorded"、未準備または欠落理由あり→"partial"、
    // それ以外→"available"。coveredThroughSequence は「どの通番までの活動を反映済みか」で、準備完了なら確定済み通番、
    // 再構築中なら再構築が進んだ通番を返す。
    private ObjectNode envelope(String tenant, String session, JsonNode statistics) {
        boolean ready = statistics != null && "ready".equals(statistics.path("readiness").asText());
        ObjectNode result = JsonNodeFactory.instance.objectNode().put("schemaVersion", 1).put("sessionId", session)
                .put("scope", "self").put("availability", statistics == null ? "not_recorded"
                        : !ready || !statistics.path("coverageReasons").isEmpty() ? "partial" : "available");
        result.put("readRevision", records.diagnosticReadRevision(tenant, session));
        if (statistics == null) {
            result.putNull("coverageStartSequence").putNull("coveredThroughSequence").putNull("startedAt");
            result.putArray("coverageReasons").add("not_recorded");
        } else {
            result.set("coverageStartSequence", statistics.path("coverageStartSequence"));
            result.set("startedAt", statistics.path("startedAt"));
            if (ready) {
                result.put("coveredThroughSequence", records.diagnosticCommittedSequence(tenant, session));
            } else {
                result.set("coveredThroughSequence", statistics.path("rebuiltThroughSequence"));
            }
            result.set("coverageReasons", statistics.path("coverageReasons"));
        }
        return result;
    }

    // 【補足】カーソル文字列を検証・解読する。長さ・形式（4 要素、数字桁数、64 桁の 16 進キー）・subject の一致・
    // upper が head 以下・time が JavaScript の安全な整数上限（2^53-1 = 9007199254740991）以下、をすべて確認する。
    // 1 つでも外れたら（Base64 デコード失敗も IllegalArgumentException）HTTP 400 invalid_cursor にまとめる。
    private static Position position(String subject, String cursor, long head) {
        if (cursor == null || cursor.isEmpty()) {
            return new Position(head, null, null);
        }
        try {
            if (cursor.length() > 512) {
                throw new IllegalArgumentException();
            }
            String[] parts = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8).split(":", -1);
            if (parts.length != 4 || !subject.equals(parts[0]) || !parts[1].matches("[0-9]{1,19}")
                    || !parts[2].matches("[0-9]{1,16}") || !parts[3].matches("[0-9a-f]{64}")) {
                throw new IllegalArgumentException();
            }
            long upper = Long.parseLong(parts[1]);
            long time = Long.parseLong(parts[2]);
            if (upper < 0 || upper > head || time > 9_007_199_254_740_991L) {
                throw new IllegalArgumentException();
            }
            return new Position(upper, time, parts[3]);
        } catch (IllegalArgumentException error) {
            throw new ManagedAgentException(400, "invalid_cursor", "Activity cursor is invalid.");
        }
    }

    // 【補足】ページング位置。upper=読み取り上限の通番、time/key=前ページ最後の明細（初回は null）。
    private record Position(long upper, Long time, String key) { }
}
