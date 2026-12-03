package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.LinkedHashSet;
import java.util.Set;

// 【補足】このファイルの役割: セッションの「モデル診断情報」を API 応答用の JSON に組み立てる読み取り専用サービス。
// - context(): コンテキストウィンドウ使用量（入力トークン数・キャッシュ済みトークン・ウィンドウサイズ・内訳など）
// - statistics(): セッション全体のトークン/リクエスト統計（モデル別・合計・最近のサンプルなど）
// - 呼び出し元: server の api/ManagedDiagnosticsController（GET /v1/agents/sessions/{id}/context-usage, /stats）。
// - データの元は ManagedExtensionRecordStore.findModelDiagnostics()（Harness が記録した診断スナップショット）。
// - クラス全体が読み取り専用トランザクション（REPEATABLE_READ）なので、権限確認と診断の読み出しが同じ時点の DB を見る。
@Service
@Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
        isolation = Isolation.REPEATABLE_READ)
public class ManagedSessionDiagnosticsService {
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;

    public ManagedSessionDiagnosticsService(ManagedAgentService sessions, ManagedExtensionRecordStore records) {
        this.sessions = sessions;
        this.records = records;
    }

    // 【補足】コンテキスト使用量を返す。requireReadableSession() で閲覧権限を確認（無ければ例外）してから読む。
    // coverageReasons には「部分的な情報」である理由（内訳が不完全 / 詳細が切り詰められた）を入れる。
    // stale=true は、スナップショットの記録後にコンテキストが変わった（最新ではない）ことを示す。
    // 値はすべて推定（estimated=true）。select() で公開してよいフィールドだけを写す。
    public JsonNode context(String tenantId, String actorId, String sessionId) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        var read = records.findModelDiagnostics(tenantId, sessionId);
        JsonNode context = read.context();
        Set<String> reasons = new LinkedHashSet<>();
        if (context != null && !context.path("attributionComplete").asBoolean()) {
            reasons.add("attribution_incomplete");
        }
        if (context != null && context.path("detailsTruncated").asBoolean()) {
            reasons.add("details_truncated");
        }
        ObjectNode result = envelope(session, read.readRevision(), context != null, reasons);
        nullableCounter(result, "sourceSequence", read.contextSequence());
        result.put("estimated", true).put("stale", read.stale());
        ArrayNode staleReasons = result.putArray("staleReasons");
        if (read.stale()) {
            staleReasons.add("context_changed");
        }
        result.set("context", context == null ? JsonNodeFactory.instance.nullNode() : select(context,
                "version", "attemptId", "turnId", "model", "observedAt", "inputTokens", "cachedTokens",
                "contextWindowSize", "breakdown", "thresholds", "details", "attributionComplete", "detailsTruncated"));
        return result;
    }

    // 【補足】統計情報を返す。記録の欠落（coverage gaps）はストア側と統計本体の両方から集めて重複なく並べる
    // （LinkedHashSet は Java と同じく「挿入順を保つ Set」）。
    public JsonNode statistics(String tenantId, String actorId, String sessionId) {
        SessionRecord session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        var read = records.findModelDiagnostics(tenantId, sessionId);
        JsonNode statistics = read.statistics();
        Set<String> reasons = new LinkedHashSet<>(read.coverageGaps());
        if (statistics != null) {
            statistics.path("coverage").path("gaps").forEach(value -> reasons.add(value.asText()));
        }
        ObjectNode result = envelope(session, read.readRevision(), statistics != null, reasons);
        nullableCounter(result, "sourceSequence", read.statisticsSequence());
        result.set("statistics", statistics == null ? JsonNodeFactory.instance.nullNode() : select(statistics,
                "version", "snapshotRevision", "observedAt", "coverage", "totals", "sources", "models",
                "overflow", "recent", "modelBreakdownOmitted", "samplesTruncated"));
        return result;
    }

    // 【補足】両 API 共通の外枠。availability の決め方:
    //   記録あり → 欠落理由が無ければ "available"、あれば "partial"
    //   記録なし → ワークスペースを持たないセッションなら "unsupported"（診断を記録できない）、持つなら "not_recorded"
    private static ObjectNode envelope(SessionRecord session, Long revision, boolean observed, Set<String> reasons) {
        ObjectNode result = JsonNodeFactory.instance.objectNode().put("schemaVersion", 1)
                .put("sessionId", session.sessionId())
                .put("availability", observed ? reasons.isEmpty() ? "available" : "partial"
                        : session.workspace() == null ? "unsupported" : "not_recorded");
        nullableCounter(result, "readRevision", revision);
        ArrayNode coverage = result.putArray("coverageReasons");
        reasons.forEach(coverage::add);
        return result;
    }

    // 【補足】カウンタ値を null 許容で書く。long を文字列にするのは、JavaScript の Number（2^53 まで）で
    // 大きな値の精度が落ちるのを避けるため【推測】。
    private static void nullableCounter(ObjectNode target, String name, Long value) {
        if (value == null) {
            target.putNull(name);
        } else {
            target.put(name, Long.toString(value));
        }
    }

    private static ObjectNode select(JsonNode source, String... fields) {
        ObjectNode result = JsonNodeFactory.instance.objectNode();
        for (String field : fields) {
            result.set(field, source.path(field).deepCopy());
        }
        return result;
    }
}
