package com.alibaba.acp.sdk.protocol.jsonrpc;

import java.util.UUID;

import com.alibaba.acp.sdk.protocol.agent.notification.SessionNotification;
import com.alibaba.acp.sdk.protocol.agent.request.AuthenticateRequest;
import com.alibaba.acp.sdk.protocol.agent.request.ReadTextFileRequest;
import com.alibaba.acp.sdk.protocol.agent.request.RequestPermissionRequest;
import com.alibaba.acp.sdk.protocol.agent.request.WriteTextFileRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.CreateTerminalRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.KillTerminalCommandRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.ReleaseTerminalRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.TerminalOutputRequest;
import com.alibaba.acp.sdk.protocol.agent.request.terminal.WaitForTerminalExitRequest;
import com.alibaba.acp.sdk.protocol.client.request.InitializeRequest;
import com.alibaba.acp.sdk.protocol.client.request.LoadSessionRequest;
import com.alibaba.acp.sdk.protocol.client.request.NewSessionRequest;
import com.alibaba.acp.sdk.protocol.client.request.PromptRequest;
import com.alibaba.acp.sdk.protocol.client.request.SetSessionModeRequest;
import com.alibaba.fastjson2.annotation.JSONType;

import org.apache.commons.lang3.Validate;

// 【補足】このファイルの役割: method と params を持つ JSON-RPC メッセージ（リクエスト／通知）の基底クラス。
// @JSONType(typeKey = "method", seeAlso = {...}) は fastjson2 のポリモーフィズム設定で、
// 受信した JSON の "method" 値（例: "session/prompt"）を見て、seeAlso に列挙した具体クラスのうち
// 同じ typeName を持つクラスに変換する。新しいメソッドを受信可能にするにはここへ追加が必要。
// 受信処理は transport（ProcessTransport）から渡された行を session/Session.java などが解析する際に使われる。
@JSONType(typeKey = "method", seeAlso = {
        AuthenticateRequest.class,
        ReadTextFileRequest.class,
        RequestPermissionRequest.class,
        WriteTextFileRequest.class,
        CreateTerminalRequest.class,
        KillTerminalCommandRequest.class,
        ReleaseTerminalRequest.class,
        TerminalOutputRequest.class,
        WaitForTerminalExitRequest.class,
        InitializeRequest.class,
        LoadSessionRequest.class,
        NewSessionRequest.class,
        PromptRequest.class,
        SetSessionModeRequest.class,
        SessionNotification.class,
})
public class MethodMessage<P> extends Message {
    protected String method;
    protected P params;

    public String getMethod() {
        return method;
    }

    public void setMethod(String method) {
        this.method = method;
    }

    public P getParams() {
        return params;
    }

    public void setParams(P params) {
        this.params = params;
    }

    // 【補足】既定コンストラクタで id にランダムな UUID を振る。
    // リクエストはこの id で応答と対応付けられる（通知では id は本来不要だが、共通処理として付く）。
    public MethodMessage() {
        this.id = UUID.randomUUID().toString();
    }

    // 【補足】method が空、params が null のときは Validate が例外（IllegalArgumentException / NullPointerException）を投げ、
    // 不完全なメッセージを送ってしまうのを防ぐ。
    public MethodMessage(String method, P params) {
        this();
        Validate.notEmpty(method, "method can not be empty");
        this.method = method;
        Validate.notNull(params, "params can not be null");
        this.params = params;
    }
}
