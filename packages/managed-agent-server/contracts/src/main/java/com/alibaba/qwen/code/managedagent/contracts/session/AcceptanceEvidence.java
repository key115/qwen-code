package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;

import java.util.List;
import java.util.Optional;

/**
 * D7-2: what one acceptance-unknown kind's own keyed evidence proves about a
 * parked operation's command. An implementation reads only durable evidence
 * of that operation (its task record, its Turn and the Session journal, the
 * registration marker on its node), never a wire answer or a state bit
 * observed now, and never sends the command again.
 *
 * 日本語
 * D7-2。受理結果が不明な各操作の種類について、その操作のキーで得られる根拠から待機中のコマンドを判定する。
 * 実装が読むのはその操作の永続記録（タスクレコード、Turn と Session のジャーナル、
 * 対象ノードの登録マーカー）だけ。通信応答や現在観測した状態ビットに頼らず、コマンドも再送しない。
 */
public interface AcceptanceEvidence {
    /** The {@code ma_operation.operation_kind} this source decides. （この情報源が判定を担当する {@code ma_operation.operation_kind}。） */
    public String kind();

    /**
     * The verdict for a parked operation, or empty when the row is no longer
     * parked.
     *
     * 日本語
     * 待機中の操作についての判定。行がすでに待機を抜けている場合は空。
     */
    public Optional<AcceptanceVerdict> read(ParkedOperation parked);

    /**
     * Records the verdict, only while the row is still parked. A kind whose
     * settlement has effects of its own (completing a registration,
     * releasing what it reserved) overrides this.
     *
     *
     * 日本語
     * 行がまだ待機中の場合だけ判定を記録する。登録の完了や予約の解放など確定に付随する処理がある種類は、このメソッドを上書きする。
     * @return false when the row is no longer parked
     *
     * 行がすでに待機を抜けている場合は false
     */
    public default boolean settle(SessionLifecycleStore store, ParkedOperation parked,
            AcceptanceVerdict verdict, long retryAt) {
        return store.settleParkedOperation(parked, verdict, retryAt);
    }

    /**
     * The parked rows of a kind that belongs to no Session, which the
     * Session-scoped scan never reads.
     *
     * 日本語
     * どの Session にも属さない操作種別の待機行。Session 単位の走査では読み取れない。
     */
    public default List<ParkedOperation> parked(int limit) {
        return List.of();
    }
}
