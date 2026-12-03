package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventPage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.EventRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayFloorTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionKey;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;

import java.util.Collection;
import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: セッションのイベント（Harness から届く出力・状態変化の時系列記録）と、
// それを利用者向けに整形した「メッセージ」の読み書きを担うストアの契約。
// - 実装は persistence の ManagedAgentStore（AgentStateStore 経由でこのインターフェースを継承）で、DB を読み書きする。
// - 主な利用元: control-plane の MessageMaterializer（実体化）、ReplayFloorAdvancer（再生下限の更新）、
//   EventTailPoller（イベント末尾の監視）、ManagedAgentService（API からの読み取り）。
// 用語:
// - sequence: セッション内のイベント通し番号（単調増加）
// - 実体化（materialization）: 生のイベント列から、会話メッセージの投影（projection）テーブルを作ること
// - 再生下限（replay floor）: これより古いイベントは個別に再生（replay）せず、メッセージの投影から読む境界
// - sourceKey: 同じイベントの二重追記を防ぐための冪等キー

/**
 * Event and message reads, replay-floor advancement, materialization and
 * idempotent event appends.
 *
 * 日本語
 * イベントとメッセージの読み取り、再生可能な下限の更新、実体化、イベントの冪等な追記。
 */
public interface EventProjectionStore {
    /**
     * The latest environment event of each Session's latest Turn, in one
     * round trip.
     *
     * 日本語
     * 各セッションの最新ターンにおける最新の環境イベントを、1 回の DB 往復でまとめて取得する。
     */
    public Map<String, EventRecord> findLatestEnvironmentEvents(String tenantId,
            Map<String, TurnSummary> latestTurns);

    // 【補足】afterSequence より後のイベントを最大 limit 件、古い順に返す（ストリーミング配信の続きを読む用途）。
    public List<EventRecord> findEvents(String tenantId, String sessionId,
            long afterSequence, int limit);

    /**
     * The public event tail of each Session's stream, across tenants; a
     * Session without a stream row is absent from the result.
     *
     * 日本語
     * 各セッションのストリームにおける公開イベントの末尾（最新の sequence）を、テナントをまたいで取得する。
     * ストリームの行を持たないセッションは結果に含まれない。
     */
    Map<SessionKey, Long> findEventTails(Collection<SessionKey> sessions);

    // 【補足】throughSequence までの制御イベント（利用者に見せる会話ではなく、状態遷移などの内部イベント）を返す。
    public List<EventRecord> findControlEvents(String tenantId, String sessionId,
            long throughSequence);

    // 【補足】会話履歴（トランスクリプト）表示用に、beforeSequence より前のイベントを新しい側から 1 ページ分返す
    // （beforeSequence が null なら最新から）。
    public EventPage findTranscriptEvents(String tenantId, String sessionId,
            Long beforeSequence, int limit);

    // 【補足】実体化済みメッセージをカーソル方式のページングで返す。backward=true なら古い方向へ読む。
    // 下のオーバーロードは afterSequence 以降のメッセージに限定する版。
    StoreModels.MessagePage findMessagePage(String tenantId, String sessionId,
            String cursor, int limit, boolean backward);

    StoreModels.MessagePage findMessagePage(String tenantId, String sessionId,
            String cursor, int limit, boolean backward, long afterSequence);

    /** The message projection coverage of each Session, in one read. （各セッションのメッセージ投影がどの sequence まで反映済みかを、1 回の読み取りで取得する。） */
    Map<String, Long> findMessageCoveredSequences(String tenantId,
            List<String> sessionIds);

    // 【補足】セッションの再生可能な範囲（再生下限など）を返す。
    public ReplayWindow findReplayWindow(String tenantId, String sessionId);

    /** The Sessions whose message projection covers more than their replay floor. （メッセージ投影の反映範囲が再生下限を超えているセッション＝下限を引き上げられる対象。） */
    List<ReplayFloorTarget> findReplayFloorTargets(int limit);

    /**
     * Raises the Session's replay floor only through readable message coverage.
     *
     * 日本語
     * セッションの再生下限を引き上げる。ただし、読み取り可能なメッセージ投影がある範囲までに限る
     * （そうしないと、イベントでもメッセージでも読めない「穴」ができてしまう）。
     */
    public ReplayWindow advanceReplayFloor(String tenantId, String sessionId,
            long floorSequence);

    // 【補足】実体化がまだ追いついていないセッションを最大 limit 件返す（MessageMaterializer が定期的に呼ぶ）。
    public List<MaterializationTarget> findMaterializationTargets(int limit);

    // 【補足】指定セッションの未実体化イベントを最大 limit 件だけメッセージへ変換し、進捗（covered_sequence）を進める。
    public MaterializationResult materializeNextBatch(String tenantId,
            String sessionId, int limit);

    /**
     * Rotates a stale materialization target behind the fresher ones by
     * touching only {@code gmt_modified} on its progress row — never
     * {@code covered_sequence}, which the gap guard must freeze on failure.
     *
     * 日本語
     * 実体化の進捗が古い対象を新しいものより後ろに回すため、進捗行の {@code gmt_modified} だけを更新する。
     * 未処理区間を守るため失敗時に固定すべき {@code covered_sequence} には触れない。
     */
    public void deferMaterializationTarget(String tenantId, String sessionId);

    // 【補足】同じ sourceKey のイベントが無ければ、ターンに属する公開イベントを追記する（冪等）。
    // terminal=true はターンの終端イベント（完了・失敗など）であることを示す。
    public void appendPublicEventIfAbsent(String tenantId, String sessionId,
            String turnId, String type, Map<String, Object> data,
            boolean terminal, String sourceKey);

    /**
     * Appends a Session event unless one with the source key exists, when
     * the tenant's Session exists and is neither deleted nor being deleted.
     * The Session is locked before its status is read, so a deletion that
     * commits first is always seen.
     *
     * 日本語
     * テナントの Session が存在し、削除済みでも削除中でもなく、同じ送信元キーのイベントが未登録なら
     * Session イベントを追記する。状態を読む前に Session をロックし、先に確定した削除を必ず検出する。
     */
    public void appendLiveSessionEventIfAbsent(String tenantId, String sessionId,
            String type, Map<String, Object> data, String sourceKey);
}
