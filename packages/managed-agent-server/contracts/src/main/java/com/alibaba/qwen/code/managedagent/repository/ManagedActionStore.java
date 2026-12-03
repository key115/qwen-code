package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedUserQuestions;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationTarget;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: 「アクション」（エージェントが実行前に利用者へ求める承認や質問。例: ツール実行の許可、
// シェルコマンドの許可、ユーザーへの質問）と、それに対する利用者の応答（ACTION_RESPONSE 操作）を保存するストアの契約。
// - 実装は persistence の JdbcManagedActionStore（アクション本体は ma_session_record、応答は ma_operation に保存）。
// - 利用元: control-plane の ManagedActionService（API で応答を受け付ける）、ActionResponseCoordinator（応答を
//   Harness へ配送して確定させる）、adapters の QwenHostedHarnessConnector。
// 応答の流れ:
//   1. admit(): 利用者の応答を冪等キー付きで受け付け、配送待ち（PENDING）の操作として記録
//   2. deliverable(): 配送すべき操作（PENDING で配送可能時刻を過ぎたもの、またはリース切れの LEASED）を取得
//   3. コーディネーターが Harness へ届け、complete() で結果（成功／失敗コード）を確定
//   4. settleEndedResponses(): 応答が届く前にアクション自体が終わった（期限切れ・取り消し・他で決定済み）ものを一括で確定
public interface ManagedActionStore {
    // 【補足】アクション ID の形式。ツール承認は "tool_approval_" + 16 進 32 桁、コマンド承認は "command_approval_" + 16 進 48 桁。
    // 不正な ID を DB 問い合わせ前に弾くために使う。
    String ACTION_ID_PATTERN = "(?:tool_approval_[0-9a-f]{32}|command_approval_[0-9a-f]{48})";
    Pattern ACTION_ID = Pattern.compile(ACTION_ID_PATTERN);

    // 【補足】アクション 1 件。state は requested（応答待ち）／decided／expired／cancelled など、
    // options は利用者に提示した選択肢、decisionReceiptId / decisionDigest は確定した決定の受領 ID と内容のハッシュ。
    public record Action(
            String id,
            String state,
            JsonNode options,
            String decisionReceiptId,
            String decisionDigest) {}

    // 【補足】応答操作の結果。body は利用者が送った応答、errorCode は失敗時のコード（成功なら null）。
    public record Response(
            String actionId, JsonNode body, String errorCode, String decisionReceiptId) {}

    // 【補足】セッションの現在の承認モード（default / auto-edit / yolo など）。
    public String approvalMode(String tenantId, String sessionId);

    public Optional<Action> find(String tenantId, String sessionId, String id);

    // 【補足】どのセッションのアクションかを添えたもの（子セッションを含む一覧用）。
    public record ScopedAction(String sessionId, Action action) { }

    // 【補足】親セッションとその子セッションの、応答待ち（requested）のアクションをまとめて一覧する。
    // before / beforeSession / beforeId はページング用カーソル。下の list() は 1 セッション分の応答待ちアクションの一覧。
    public List<ScopedAction> listWithChildren(String tenant, String parent, Long before,
            String beforeSession, String beforeId, int limit);

    public List<Action> list(
            String tenantId, String sessionId, Long before, String beforeId, int limit);

    // 【補足】利用者の応答を受け付ける。key は冪等キー、requestDigest は要求内容のハッシュ（同じキーで内容が違えば拒否）、
    // actorDigest は操作者の識別ハッシュ、body は応答本文（optionId や answers など）。
    public OperationAdmission admit(
            String tenantId,
            String sessionId,
            String actorId,
            String actorDigest,
            String key,
            String requestDigest,
            String actionId,
            JsonNode body,
            long now);

    // 【補足】Harness 内部のプロンプト ID に対応する、公開 API 上のターン ID。
    public Optional<String> publicTurnId(String tenantId, String sessionId, String promptId);

    // 【補足】操作 ID（op）の応答操作の結果を返す。
    public Response response(String tenantId, String sessionId, String op);

    // 【補足】今配送すべき応答操作（最大 50 件）。
    public List<OperationTarget> deliverable(long now);

    // 【補足】アクションが応答待ちでなくなった後も配送待ちのまま残っている応答を確定させる。決定内容のハッシュが
    // 一致すれば COMPLETED、そうでなければ endedCode() のコードで FAILED にする。
    public void settleEndedResponses(long now);

    // 【補足】配送を終えた応答操作を確定する。owner と op.claimGeneration() が現在のリース保有者と一致する場合だけ更新される。
    // harnessConfirmed=true は Harness が受領を確認したこと、false は Java 側で永続化しただけであることを記録する。
    public void complete(
            OperationRecord op,
            String owner,
            String errorCode,
            String decisionReceiptId,
            boolean harnessConfirmed,
            long now);

    // 【補足】応答が間に合わなかったアクションの終了状態を、API のエラーコードへ変換する。
    // switch 式（Java 14+）は値を返す switch で、case ごとに -> の右辺が結果になる。
    public static String endedCode(String state) {
        return switch (state) {
            case "expired" -> "action_expired";
            case "cancelled" -> "action_cancelled";
            default -> "action_already_resolved";
        };
    }

    // 【補足】応答の「決定内容」のハッシュ。質問への回答（answers）なら ManagedUserQuestions の方式で、承認なら
    // 選んだ選択肢・入力のリビジョン・ポリシーのリビジョンから計算する。応答とアクション側に記録された決定が
    // 同じものかを照合するのに使う（同じ決定なら成功扱い）。
    public static String decisionDigest(JsonNode response) {
        if (response.has("answers")) {
            return ManagedUserQuestions.decisionDigest(response);
        }
        Map<String, Object> decision = new LinkedHashMap<>();
        decision.put("v", 1);
        decision.put("optionId", response.path("optionId").asText());
        decision.put("inputRevision", response.path("inputRevision").asLong());
        decision.put("policyRevision", response.path("policyRevision").asText());
        try {
            return DigestUtils.sha256Hex(Codec.JSON.writeValueAsBytes(decision));
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }
    // 【補足】インターフェースは private static フィールドを持てないため、ObjectMapper を入れる入れ物としての入れ子クラス。
    final class Codec {
        private static final ObjectMapper JSON = new ObjectMapper();

        private Codec() { }
    }
}
