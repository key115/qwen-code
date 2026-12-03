package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: 「ユーザーメッセージのキュー」＝ エージェントが作業中でも利用者が次のメッセージを
// 積んでおける機能の保存先の契約。積まれたメッセージは、実行中のターンに差し込まれるか、ターン終了後に次のターンとして送られる。
// - 実装は persistence の JdbcManagedUserMessageStore。
// - 利用元: server の UserMessageController（キューの照会・操作 API）、ManagedSessionStoreController（Harness が
//   実行中のターンへ取り込む claim）、control-plane の UserMessageDispatcher（1 秒ごとに次のターンを開始する）。
// メッセージの状態の例: queued（待機）→ claimed（ターンに取り込まれた）。会話のコンテキストが変わって
// 安全に取り込めない場合は recovery_blocked になり、キューは一時停止（paused）する。
public interface ManagedUserMessageStore {
    // 【補足】キュー上のメッセージ 1 件。sequence は並び順、revision は編集のたびに増える版、turnId は取り込まれたターン。
    public record Message(String id, long sequence, long revision, String state,
            List<Map<String, Object>> input, String turnId) { }

    // 【補足】キュー全体の状態。paused は一時停止中か、queueRevision はキュー全体の版（変更のたびに増える）。
    public record Snapshot(boolean paused, long queueRevision, List<Message> messages) { }

    // 【補足】キュー操作。action は submit（追加）/ edit（編集）/ withdraw（取り下げ）/ resume（再開）など。
    // expectedRevision は楽観的排他制御用で、他の操作と競合したら拒否する。
    public record Command(String action, String messageId, Long expectedRevision, List<InputBlock> input) { }

    // 【補足】利用者向けにキューの現在の状態を返す。
    public Snapshot queryMessages(String tenant, String actor, String session);

    // 【補足】キュー操作を実行する。key は冪等キー（同じキーの再送には前回の結果を返す）。
    public Snapshot command(String tenant, String actor, String session, String key, Command command);

    // 【補足】Harness が実行中のターン（promptId）へ、待機中のメッセージを取り込む。initialOnly=true なら、
    // そのプロンプトで既に取り込み済みのメッセージだけを返す（ターン開始時の初期入力の読み直し用）。
    // キューが停止中・対象のターンが実行中でない場合は空リスト。
    public List<Message> claim(String tenant, String session, String promptId, boolean initialOnly);

    // 【補足】次のターンを開始できるセッションの一覧（最大 32 件）。条件: セッションが ACTIVE、キューが停止していない、
    // queued のメッセージがある、実行中のターンも取り込み済み・ブロック中のメッセージも無い。各要素は "tenant" と "session" キーを持つ。
    public List<Map<String, String>> readySessions();

    // 【補足】このセッションに対して開始を試みた時刻（last_dispatch_at）を記録する（成否にかかわらず）。
    // readySessions() はこの時刻の古い順に返すので、失敗し続けるセッションが他のセッションの順番を奪わない。
    public void attempted(String tenant, String session);

    // 【補足】キューの先頭メッセージを新しいターンとして送信するためのコールバック。
    // UserMessageDispatcher は ManagedAgentService::submitTurn（メソッド参照）を渡す。
    @FunctionalInterface
    public interface QueuedTurnSubmitter {
        public ApiModels.CommandAdmission submit(String tenantId,
                String actorId, String idempotencyKey, String sessionId,
                List<ApiModels.InputBlock> input);
    }

    // 【補足】セッションがアイドルなら、待機中のメッセージを submitter で次のターンとして開始する。
    public void startNext(String tenant, String session, QueuedTurnSubmitter submitter);

    // 【補足】閉じられたセッションのキューを片付ける（UserMessageDispatcher が毎回最初に呼ぶ）。
    public void retireClosed();
}
