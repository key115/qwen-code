package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection.TaskProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelContext;
import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;

import java.util.List;
import java.util.Map;
import java.util.Optional;

// 【補足】このファイルの役割: セッションの「拡張記録（extension record）」を読み出すストアの契約。
// 拡張記録とは、Harness がセッションのジャーナル（変更履歴）にコミットする構造化データで、ドメイン（domain）ごとに
// 分かれる（例: タスク＝バックグラウンドの子エージェントやシェル、MCP 設定、フック登録、モデル情報、活動統計など）。
// 各記録は最新リビジョンとその投影（一覧表示用に整形したもの）として DB に保持される。
// - 実装は persistence の JdbcManagedExtensionRecordStore（記録のコミットも担う）。
// - 利用元: persistence の AgentExecutionOperations / JournalWriterLifecycle / ManagedExtensionQueries など、
//   および API のタスク一覧・診断情報の読み取り。
// 主な読み取り:
// - findRecord / listRecords: ドメインと記録 ID で記録を読む
// - diagnostic*: 診断画面用の読み取り（読み取りリビジョン、設定参照、MCP 記録の参照など）
// - findModelContexts / findModelDiagnostics: セッションが使っているモデルのコンテキスト情報と統計
// - listTasks / findTask(s) / findTaskTarget*: タスク（子エージェントなど）の一覧と、操作対象の特定
public interface ManagedExtensionRecordStore {
    // 【補足】セッションの現在の MCP サーバー設定。
    public JsonNode currentMcpSettings(String tenant, String session);

    // 【補足】エラーコード定数。子セッションから親へのメッセージ・コマンドが、作成時に記録された親子関係（系譜、lineage）に
    // 従っていない場合の 409 と、記録のリビジョンが共有契約で拒否された場合の 409。
    public static final String ERROR_MESSAGE_LINEAGE =
            "session_message_lineage_refused";

    public static final String ERROR_COMMAND_LINEAGE =
            "session_command_lineage_refused";

    public static final String ERROR_REJECTED =
            "managed_session_extension_record_rejected";

    // 【補足】タスク一覧の 1 行。taskId は公開用のタスク ID（記録 ID のハッシュ）、kind は種類、projection は表示用の投影、
    // resourceId は詳細を保存したリソース、domain / recordId は元の拡張記録の位置。
    public record TaskRow(String taskId, String kind,
            TaskProjection projection, String resourceId,
            String domain, String recordId) {
    }

    // 【補足】タスク一覧の 1 ページ。hasMore で続きの有無を表す。
    public record TaskPage(List<TaskRow> tasks, boolean hasMore) {
    }

    // 【補足】タスクに対する操作（停止など）の対象。state と revision で、操作時点の状態から変わっていないかを確認する。
    public record TaskTarget(String domain, String recordId, String kind,
            String state, long revision, JsonNode body) {
    }

    public Optional<JsonNode> findRecord(String tenantId, String sessionId, String domain, String recordId);

    public List<JsonNode> listRecords(String tenantId, String sessionId,
            String domain);

    public String diagnosticReadRevision(String tenantId, String sessionId);

    public Optional<JsonNode> diagnosticConfigRef(String tenantId, String sessionId);

    public List<JsonNode> diagnosticMcpRecordRefs(String tenantId, String sessionId, int limit);

    public JsonNode readExtensionContributions(String tenantId, String sessionId, JsonNode ref);

    public Map<String, WebShellModelContext> findModelContexts(
            String tenantId, List<String> sessionIds);

    // 【補足】モデル診断情報。context はコンテキストウィンドウの使用状況、statistics はトークン等の統計、*Sequence はそれぞれ
    // どのイベント時点の値か、stale は情報が古い可能性があるか、coverageGaps はデータが欠けている範囲。
    public record ModelDiagnostics(JsonNode context, JsonNode statistics,
            Long contextSequence, Long statisticsSequence, Long observedAt,
            Long readRevision, boolean stale, List<String> coverageGaps) { }

    public ModelDiagnostics findModelDiagnostics(String tenantId, String sessionId);

    // 【補足】活動履歴の 1 ページ。partial は一部を読めなかったこと、lastTime / lastKey は次ページのカーソル。
    public record ActivityPage(List<JsonNode> items, boolean hasMore, boolean partial, Long lastTime, String lastKey) { }

    public JsonNode findActivityStatistics(String tenantId, String sessionId);

    public String diagnosticCommittedSequence(String tenantId, String sessionId);

    public ActivityPage listActivity(String tenantId, String sessionId, String domain, long upperSequence,
            Long beforeCreatedAt, String beforeKey, int limit);

    // 【補足】最新のフック登録の記録。
    public Optional<JsonNode> latestHookRegistration(String tenantId, String sessionId);

    // 【補足】公開タスク ID から操作対象を特定する（セッション内を走査して ID のハッシュと照合する）。
    public Optional<TaskTarget> findTaskTarget(String tenantId,
            String sessionId, String taskId);

    /**
     * The task target keyed by its raw (domain, record_id) tuple, for callers
     * that already hold the row (a task page item) and must not re-resolve the
     * public task id hash through a Session-wide scan.
     *
     * 日本語
     * 生の (domain, record_id) の組をキーにタスクの操作対象を取得する。すでに行（タスクページの項目）を持っている
     * 呼び出し元向けで、公開タスク ID のハッシュをセッション全体の走査で解決し直さずに済む。
     */
    public Optional<TaskTarget> findTaskTargetByRecord(String tenantId,
            String sessionId, String domain, String recordId);

    // 【補足】記録が参照するリソース（大きな本文を別に保存したもの）を JSON として読む。readCommittedResource() はコミット済み
    // リソースを生のバイト列付き（StoredResource）で読む。
    public JsonNode readRecordResource(String tenantId, String sessionId,
            JsonNode ref);

    public StoredResource readCommittedResource(String tenantId, String sessionId,
            JsonNode ref);

    // 【補足】セッションのタスクを作成時刻の新しい順にページングで返す。listChildTasks() は子セッションに対応するタスクだけ。
    public TaskPage listTasks(String tenantId, String sessionId,
            Long beforeCreatedAt, String beforeTaskId, int limit);

    public TaskPage listChildTasks(String tenantId, String sessionId,
            Long beforeCreatedAt, String beforeTaskId, int limit);

    public Optional<TaskRow> findTask(String tenantId, String sessionId,
            String taskId);

    /**
     * Resolves a page of public task ids in one Session-wide scan, keyed by
     * task id, so a caller looping over page items does not pay a scan per
     * item. Ids absent from the Session are simply not returned.
     *
     * 日本語
     * 1 ページ分の公開タスク ID を、セッション全体の 1 回の走査でまとめて解決し、タスク ID をキーにしたマップで返す。
     * ページの項目ごとに走査するコストを払わずに済む。セッションに存在しない ID は単に結果に含まれない。
     */
    public Map<String, TaskRow> findTasks(String tenantId, String sessionId,
            List<String> taskIds);

    // 【補足】子エージェントのタスクに対応する子セッションの情報（停止要求の有無、承認モード）。
    public record ChildTaskDetails(String sessionId, Boolean stopRequested, String approvalMode) { }

    // 【補足】実行中の子セッション数、タスクに対応する子セッション ID、子セッションの詳細。
    public Long activeChildCount(String tenantId, String sessionId);

    public String childSessionId(String tenantId, String sessionId, TaskRow task);

    public ChildTaskDetails childTaskDetails(String tenantId, String sessionId, TaskRow task);

    // 【補足】記録の JSON 文字列を厳格に読む。オブジェクトでない・数値が NaN や無限大を含む・構文エラーなら
    // 例外ではなく null を返す（壊れた記録を「無いもの」として扱う呼び出し元向け）。
    public static JsonNode parse(String text) {
        try {
            JsonNode node = Codec.JSON.readTree(text);
            return node != null && node.isObject() && finite(node) ? node
                    : null;
        } catch (JsonProcessingException error) {
            return null;
        }
    }

    // 【補足】JSON ツリー内の全ての数値が有限か（NaN / Infinity を含まないか）を再帰的に確認する。
    public static boolean finite(JsonNode node) {
        if (node.isNumber()) {
            return Double.isFinite(node.doubleValue());
        }
        for (JsonNode child : node) {
            if (!finite(child)) {
                return false;
            }
        }
        return true;
    }
    // 【補足】厳格な JSON パーサー。ネストの深さ上限（MAX_JSON_DEPTH）、重複キーの拒否、末尾の余計なトークンの拒否を設定し、
    // 改ざんや壊れたデータを受け付けないようにしている。インターフェースに private static フィールドを置けないので入れ子クラスにしている。
    final class Codec {
        private static final ObjectMapper JSON =
                JsonMapper.builder(
                                JsonFactory.builder()
                                        .streamReadConstraints(
                                                StreamReadConstraints.builder()
                                                        .maxNestingDepth(
                                                                ManagedSessionStoreModels
                                                                        .MAX_JSON_DEPTH)
                                                        .build())
                                        .build())
                        .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                        .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                        .build();

        private Codec() { }
    }
}
