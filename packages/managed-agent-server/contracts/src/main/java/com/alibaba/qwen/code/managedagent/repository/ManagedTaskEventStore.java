package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;

// 【補足】このファイルの役割: タスク（バックグラウンドのシェルや子エージェントなど）ごとのイベント履歴
// （状態変化・出力の断片・成果物の追加）を、件数上限付きで保存するイベントジャーナルの契約（#12827 H3）。
// - 実装は persistence の JdbcManagedTaskEventStore。利用元は control-plane の ManagedTaskService
//   （listSessionTaskEvents / queryWebShellTaskEvents API）と、イベントを生む側の各ストア。
// - タスクごとに sequence（1, 2, 3...）をコミット順に採番し、利用者はカーソル（encodeCursor）で続きを読む。
// - 古いイベントは期限切れ（expire）で消えるが、全文がまだアーカイブされていない出力イベントより先へは消さない
//   （情報を失わない）。保留が上限に達したら、黙って捨てずに新しいイベントの受け付けを拒否する。
public interface ManagedTaskEventStore {
    // 【補足】イベントのスキーマ版と投影（表示形式）の版。
    public static final int SCHEMA_VERSION = 1;

    public static final int PROJECTION_VERSION = 1;

    // 【補足】出力イベント 1 件の最大文字数。
    public static final int MAX_OUTPUT_CHARS = 16384;

    // 【補足】1 タスクが参照できる成果物の最大数。
    public static final int ARTIFACT_REF_BOUND = 100;

    // 【補足】通常保持しておく直近のイベント数（これより古いものは期限切れにする）。
    public static final int RETAIN_TARGET = 256;

    // 【補足】保持中（未期限切れ）のイベント数の上限。超えると CODE_BACKLOG_FULL で追記を拒否する。
    public static final int BACKLOG_BOUND = 512;

    // 【補足】エラーコード: 受け付け拒否（出力を扱わないセッション・成果物参照の上限など）／未アーカイブの出力が保持下限を
    // 固定している／保留が満杯／出力の範囲（segment）が重複または欠落。
    public static final String CODE_ADMISSION_REFUSED =
            "managed_task_output_admission_refused";

    public static final String CODE_FLOOR_PINNED =
            "managed_task_event_floor_pinned";

    public static final String CODE_BACKLOG_FULL =
            "managed_task_event_backlog_full";

    public static final String CODE_SEGMENT_CONFLICT =
            "managed_task_event_segment_conflict";

    // 【補足】タスクイベント 1 件。type は状態変化・出力・成果物などの種類。出力なら text / truncated（切り詰め有無）/
    // captureId・streamId（どの出力ストリームか）/ firstOrdinal〜endOrdinal（ストリーム内の範囲、半開区間）を持ち、
    // archived は全文がアーカイブ済みかを表す。
    public record TaskEvent(long sequence, String type, long occurredAt,
            int schemaVersion, int projectionVersion, String state,
            String runtimeState, String text, Boolean truncated,
            String artifactId, String captureId, String streamId,
            Long firstOrdinal, Long endOrdinal, boolean archived) {
    }

    public record EventPage(List<TaskEvent> events, boolean hasMore) {
    }

    // 【補足】タスクのカーソル位置。lastSequence は最後に採番した番号、expiredThrough はどこまで期限切れにしたか、
    // artifactRefs は参照中の成果物 ID。EMPTY はまだイベントが無いタスクの初期値。
    public record CursorPositions(long lastSequence, long expiredThrough,
            List<String> artifactRefs) {
        public static final CursorPositions EMPTY = new CursorPositions(0, 0,
                List.of());
    }

    public CursorPositions positions(String tenantId, String sessionId, String taskId);

    // 【補足】after より後のイベントを最大 limit 件読む。
    public EventPage read(String tenantId, String sessionId, String taskId, long after, int limit);

    // 【補足】追記系。状態変化・出力断片・成果物の追加をそれぞれ記録し、採番した sequence を返す（appendStateChange 以外）。
    // 呼び出し側は、イベントを生んだ操作をコミットするのと同じトランザクションで呼ぶ。
    public void appendStateChange(String tenantId, String sessionId, String taskId, String state,
            String runtimeState, long occurredAt);

    public long appendOutput(String tenantId, String sessionId, String taskId, String text, boolean truncated,
            String captureId, String streamId, Long firstOrdinal, Long endOrdinal, long occurredAt);

    public long appendArtifact(String tenantId, String sessionId, String taskId, String artifactId, long occurredAt);

    // 【補足】throughSequence までの出力イベントを「全文アーカイブ済み」にする（これで期限切れにできるようになる）。
    public int markOutputArchived(String tenantId, String sessionId, String taskId, long throughSequence);

    // 【補足】throughSequence までのイベントを期限切れにする（保持下限を進める）。
    public long expireThrough(String tenantId, String sessionId, String taskId, long throughSequence);

    // 【補足】API で返すカーソル文字列を作る。"tev2:<テナント・セッション・タスクのキー>:<sequence>" を URL セーフな Base64 にしたもの。
    // キーを含めるので、別のタスクのカーソルを流用すると decodeCursor() で拒否される。
    public static String encodeCursor(String tenantId, String sessionId, String taskId, long sequence) {
        if (sequence < 0) {
            throw new IllegalArgumentException("A task cursor requires a nonnegative sequence");
        }
        return Base64.getUrlEncoder().withoutPadding().encodeToString(
                ("tev2:" + ManagedSchemaKeys.key(tenantId, sessionId, taskId) + ":" + sequence)
                        .getBytes(StandardCharsets.US_ASCII));
    }

    // 【補足】カーソルを検証して sequence に戻す。長すぎる・Base64 でない・形式やキーが違う・負数なら 400 invalid_event_cursor。
    public static long decodeCursor(String tenantId, String sessionId, String taskId, String cursor) {
        if (cursor == null || cursor.length() > 128) {
            throw invalidCursor();
        }
        String decoded;
        try {
            decoded = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.US_ASCII);
        } catch (IllegalArgumentException error) {
            throw invalidCursor();
        }
        String[] parts = decoded.split(":", -1);
        if (parts.length != 3 || !"tev2".equals(parts[0])
                || !ManagedSchemaKeys.key(tenantId, sessionId, taskId).equals(parts[1])) {
            throw invalidCursor();
        }
        try {
            long position = Long.parseLong(parts[2]);
            if (position < 0) {
                throw new NumberFormatException();
            }
            return position;
        } catch (NumberFormatException error) {
            throw invalidCursor();
        }
    }

    public static ManagedAgentException invalidCursor() {
        return new ManagedAgentException(400, "invalid_event_cursor", "The task event cursor is invalid.");
    }
}
