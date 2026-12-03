package com.alibaba.acp.sdk.protocol.client.response;

import com.alibaba.acp.sdk.protocol.domain.permission.RequestPermissionOutcome;
import com.alibaba.acp.sdk.protocol.jsonrpc.Error;
import com.alibaba.acp.sdk.protocol.jsonrpc.Response;

import static com.alibaba.acp.sdk.protocol.client.response.RequestPermissionResponse.RequestPermissionResponseResult;

// 【補足】このファイルの役割: エージェントからの「session/request_permission」リクエストに対する、
// クライアント（この SDK）側の応答。エージェントがツール実行（ファイル書き込み、シェル実行など）の前に
// 「実行してよいか」を尋ねてくるので、ユーザー／アプリが選んだ結果（outcome）を返す。
// 結果は session/event/consumer/PermissionEventConsumer.java の onRequestPermissionRequest() が作り、
// Session 側でこの Response に包んで、リクエストと同じ id で送り返す。
// 2 つ目・3 つ目のコンストラクタは「成功（result あり）」と「失敗（error あり）」の作り分け。
public class RequestPermissionResponse extends Response<RequestPermissionResponseResult> {
    public RequestPermissionResponse() {
    }

    public RequestPermissionResponse(Object id, RequestPermissionResponseResult result) {
        super(id, result);
    }

    public RequestPermissionResponse(Object id, Error error) {
        super(id, error);
    }

    // 【補足】result 部分。outcome は「選択されたオプション（selected）」か「キャンセル（cancelled）」を表す
    // （domain/permission/PermissionOutcomeKind.java 参照）。
    public static class RequestPermissionResponseResult {
        private RequestPermissionOutcome outcome;

        public RequestPermissionResponseResult() {
        }

        public RequestPermissionResponseResult(RequestPermissionOutcome outcome) {
            this.outcome = outcome;
        }

        // Getters and setters
        // ゲッターとセッター
        public RequestPermissionOutcome getOutcome() {
            return outcome;
        }

        public void setOutcome(RequestPermissionOutcome outcome) {
            this.outcome = outcome;
        }
    }
}
