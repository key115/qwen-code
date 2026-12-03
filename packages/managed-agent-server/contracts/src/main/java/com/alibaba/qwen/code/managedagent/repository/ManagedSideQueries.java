package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.TransactionPage;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.*;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;

// 【補足】このファイルの役割: サイドクエリ（会話の横で行う btw 質問や recap 要約。ManagedSideQueryModels 参照）の
// 受け付け・状態管理・実行時のデータ受け渡しを担うストアの契約。実装は persistence の ManagedSideQueryStore。
// 2 種類の利用者がいる:
// - 利用者向け（tenant / actor 付き）: control-plane の ManagedSideQueryService が context / admit / get / list / cancel を呼ぶ
// - 実行側（Harness）向け（Claim 付き）: server の ManagedSideQueryStoreController 経由で、Harness が処理権（claim）を取り、
//   凍結済み入力・会話履歴・リソース・モデル設定を読み、結果を snapshot で書き戻す。Claim を毎回照合するので、
//   処理権を失った古い実行者は読み書きできない。
// 【補足】`import ...ManagedSideQueryModels.*;` はワイルドカード import で、Context / Admission / Query などの入れ子 record を短い名前で使えるようにしている。
public interface ManagedSideQueries {
    // 【補足】UI 向け: サイドクエリが使えるかなどの情報。
    Context context(String tenant, String actor, String session);
    // 【補足】作成要求を受け付ける。再利用できる既存の recap があればそれを返し、新たに生成が必要なのに
    // generationAvailable=false（機能無効や Harness 未対応）なら 503 side_query_unavailable。同じ利用者・同じ種類の
    // クエリが実行中なら 409 side_query_active。
    Admission admit(String tenant, String actor, String session, Create request, boolean generationAvailable);
    // 【補足】1 件取得・一覧（カーソル方式）・取り消し。いずれも利用者本人のクエリだけが対象。
    Query get(String tenant, String actor, String session, String queryId);
    Page list(String tenant, String actor, String session, String cursor, int limit);
    Query cancel(String tenant, String actor, String session, String queryId);
    // 【補足】実行側: Harness インスタンス（instanceId / bootId）が実行の処理権を取る。
    Claim claim(String tenant, String session, String queryId, String instanceId, String bootId);
    // 【補足】実行側: 受け付け時に凍結した入力を読む。
    FrozenInput frozen(String tenant, String session, String queryId, Claim claim);
    // 【補足】実行側: 対象範囲のメイン会話のジャーナル（トランザクション）を afterRevision より後から読む。
    TransactionPage transactions(String tenant, String session, String queryId, Claim claim,
            long afterRevision, int limit);
    // 【補足】実行側: ジャーナルが参照するリソースと、使用するモデル設定を読む。
    StoredResource resource(String tenant, String session, String queryId, Claim claim, String resourceId);
    SessionModelConfig modelConfig(String tenant, String session, String queryId, Claim claim);
    // 【補足】実行側: 入力のリソースを一時保存（stage）し、publishInput() で入力として公開・確定する。
    void stage(String tenant, String session, String queryId, Claim claim, CommitResource resource);
    Query publishInput(String tenant, String session, String queryId, Claim claim, InputPublication input);
    // 【補足】実行側: 実行開始を記録する（できなければ false）。active() は処理権がまだ有効でクエリが実行中か。
    boolean start(String tenant, String session, String queryId, Claim claim);
    boolean active(String tenant, String session, String queryId, Claim claim);
    // 【補足】実行側: 途中経過や最終結果（回答テキスト・使用量・エラー）を書き戻す。
    Query snapshot(String tenant, String session, String queryId, Claim claim, ResultUpdate result);
    // 【補足】実行中のクエリを reason 付きで中断させる（サーバー側からの打ち切り）。
    Query interrupt(String tenant, String session, String queryId, String reason);
    // 【補足】締め切りを過ぎた、または入力の準備が期限内に終わらなかった、またはセッションが ACTIVE でなくなった
    // 実行中のクエリを side_query_expired で中断させる（1 回に最大 32 件）。戻り値は処理した件数。
    int reconcileExpired();
}
