package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

// 【補足】このファイルの役割: 「ユーザーメッセージのキュー」（エージェントが作業中に利用者が送った後続メッセージの待ち行列）
// を 1 秒ごとに見回り、アイドルになったセッションのキュー先頭を次のターン（turn）として開始させる定期ジョブ。
// - キュー本体は contracts の repository/ManagedUserMessageStore（実装は persistence 側）。
// - 実際のターン開始は ManagedAgentService.submitTurn()（メソッド参照 sessions::submitTurn をコールバックとして渡す）。
// - Spring の @Scheduled により自動実行される（明示的な呼び出し元はない）。
@Component
public class UserMessageDispatcher {
    private static final Logger LOG = LoggerFactory.getLogger(UserMessageDispatcher.class);
    private final ManagedUserMessageStore messages;
    private final ManagedAgentService sessions;

    public UserMessageDispatcher(ManagedUserMessageStore messages, ManagedAgentService sessions) {
        this.messages = messages;
        this.sessions = sessions;
    }

    // 【補足】処理の流れ（fixedDelay = 前回終了から 1 秒後に次回開始。実行が重なることはない）:
    //   1. retireClosed(): 閉じられたセッションのキューを片付ける
    //   2. readySessions(): 次のターンを開始できるセッション（ACTIVE・キュー停止中でない・待機メッセージあり）を取得
    //   3. 各セッションで startNext() を呼び、アイドルなら先頭メッセージを submitTurn で送信
    //   4. 成否にかかわらず attempted() で試行時刻を記録 → 失敗し続けるセッションが他の順番を奪わない
    // ManagedAgentException（Harness 未接続など一時的な利用不可）は debug ログで「後回し」とし、
    // それ以外の例外は warn ログにする。どちらも握りつぶしてループを続け、1 件の失敗で全体を止めない。
    @Scheduled(scheduler = "managedAgentScheduler", fixedDelay = 1000)
    public void dispatch() {
        messages.retireClosed();
        for (var session : messages.readySessions()) {
            try {
                messages.startNext(session.get("tenant"), session.get("session"), sessions::submitTurn);
            } catch (ManagedAgentException unavailable) {
                LOG.debug("User message dispatch deferred for Session {}", session.get("session"), unavailable);
            } catch (RuntimeException failure) {
                LOG.warn("User message dispatch failed for Session {}", session.get("session"), failure);
            } finally {
                messages.attempted(session.get("tenant"), session.get("session"));
            }
        }
    }
}
