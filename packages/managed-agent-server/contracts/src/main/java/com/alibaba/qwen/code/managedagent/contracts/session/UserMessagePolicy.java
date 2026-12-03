package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: 「ユーザーメッセージのキュー」（エージェントが処理中のターンへ、利用者が追加の
// メッセージを差し込む機能）の受け付け方針を、persistence 層から control-plane 層の判断へ委ねるための契約。
// - 実装は control-plane の ManagedAgentService（中身は ManagedUserMessagePolicy へ委譲）。
// - 利用元は persistence の JdbcManagedUserMessageStore。persistence は control-plane に直接依存できないので、
//   contracts のインターフェースを挟んで依存の向きを逆転（依存性逆転）させている。
public interface UserMessagePolicy {
    // 【補足】接続中の Harness がメッセージキュー機能に対応しているか。
    public boolean supportsUserMessageQueue();
    // 【補足】認証済みの操作者（actor）がいて、そのセッションを参照できることを確認してセッションを返す。actor 無しは 401。
    public SessionRecord authorizeUserMessageActor(String tenantId, String actorId, String sessionId);
    // 【補足】上に加えて、メッセージを送れる立場であり、セッションが ACTIVE であることまで確認する（違えば 409 など）。
    public SessionRecord authorizeUserMessages(String tenantId, String actorId, String sessionId);
    // 【補足】API の入力ブロックを Harness へ渡す形式へ正規化する。画像はアイドル中のターンでしか受け付けない（400）。
    public List<Map<String, Object>> userMessageInput(List<InputBlock> blocks);
}
