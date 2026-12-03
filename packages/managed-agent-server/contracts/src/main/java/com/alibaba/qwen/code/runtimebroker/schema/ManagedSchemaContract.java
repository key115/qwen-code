package com.alibaba.qwen.code.runtimebroker.schema;

import java.util.Set;

/** Closed persistence domains of the fresh Managed Agent schema. （新しい Managed Agent スキーマの、閉じた（列挙済みで追加を許さない）永続化ドメイン定義。） */
// 【補足】このファイルの役割: DB スキーマに関する「許される値の一覧」を 1 か所で定義する。
// - TABLES: Managed Agent が使うテーブル名の全集合（スキーマ検証やテナント削除などで網羅性を確認する用途【推測】）。
// - 各 enum: DB の種別列（operation の種類、受領記録の名前空間など）に入る値。name() の文字列がそのまま
//   キー計算（ManagedSchemaKeys.operationKey / receiptKey）や DB の値に使われるため、定数名を変更すると
//   既存データとの互換性が壊れる点に注意。
// 新しいテーブルや種別を追加する場合は、対応するマイグレーションと合わせてここも更新する。
public final class ManagedSchemaContract {
    public static final Set<String> TABLES =
            Set.of(
                    "ma_session",
                    "ma_session_worktree",
                    "ma_session_head",
                    "ma_turn",
                    "ma_user_message_queue",
                    "ma_user_message",
                    "ma_user_message_command",
                    "ma_session_journal_tx",
                    "ma_event_stream",
                    "ma_public_event",
                    "ma_message",
                    "ma_session_record",
                    "ma_agent_definition",
                    "ma_extension_package",
                    "ma_extension_source_import",
                    "ma_extension_settings",
                    "ma_extension_operation",
                    "ma_journal_pack",
                    "ma_resource",
                    "ma_resource_ref",
                    "ma_output_capture",
                    "ma_artifact",
                    "ma_request_receipt",
                    "ma_memory_store",
                    "ma_memory_entry",
                    "ma_side_query",
                    "ma_operation",
                    "ma_operation_work",
                    "ma_workspace",
                    "ma_workspace_access",
                    "ma_storage",
                    "ma_runtime_slot",
                    "ma_runtime_binding",
                    "ma_runtime_session",
                    "ma_tool_execution",
                    "ma_runtime_stage",
                    "ma_tenant_guard",
                    "ma_storage_owner",
                    "ma_read_lease",
                    "ma_channel_instance",
                    "ma_channel_binding",
                    "ma_pr_watch_binding",
                    "ma_delivery",
                    "ma_channel_segment",
                    "ma_schedule",
                    "ma_schedule_occurrence",
                    "ma_client_files_binding",
                    "ma_client_files_request",
                    "ma_terminal_ticket",
                    "ma_harness_request");

    private ManagedSchemaContract() {}

    // 【補足】永続的な非同期操作（ma_operation）の種類。Session のクローズ・アーカイブ・削除、
    // 子 Session の開始/終了、出力のアップロード、Workspace の復旧・移行・廃止などが含まれる。
    public enum OperationKind {
        CLOSE,
        ARCHIVE,
        DELETE,
        UNARCHIVE,
        RENAME,
        CWD_CHANGE,
        CONTEXT_COMPRESSION,
        ACTION_RESPONSE,
        TASK_CANCEL,
        CHILD_SESSION_START,
        CHILD_SESSION_CLOSE,
        CHILD_WORKSPACE,
        SESSION_WORKTREE,
        OUTPUT_UPLOAD,
        OUTPUT_VERIFY,
        OUTPUT_FINISH,
        OBJECT_PUT,
        TOOL_RESULT_PROJECTION,
        SESSION_RESOURCE_GC,
        CAPTURE_GC,
        WORKSPACE_OPERATOR_RECOVERY,
        WORKSPACE_RECOVERY,
        STORAGE_MIGRATION,
        WORKSPACE_RETIREMENT,
        WORKSPACE_UPLOAD,
        CHANNEL_INGRESS,
        PR_WATCH_INJECT,
        SUBMIT_INPUT,
        CANCEL
    }

    // 【補足】リクエスト受領記録（ma_request_receipt）の名前空間。冪等性キー（idempotency key）は
    // 名前空間＋スコープ（ReceiptScope）ごとに独立して扱われ、同じキーの再送を同一リクエストと判定する。
    public enum ReceiptNamespace {
        SESSION_COMMAND,
        SESSION_CREATE_MODE,
        SESSION_CREATE_ACTOR,
        AGENT_DEFINITION,
        AUTOMATION,
        CHANNEL_INGRESS,
        PR_WATCH_INJECT,
        ACTION_DECISION,
        WORKSPACE_CREATE,
        EXTERNAL_STORAGE,
        EXTERNAL_WORKSPACE,
        MEMORY,
        SIDE_QUERY,
        RESOURCE_ALLOCATE
    }

    public enum ReceiptScope {
        TENANT,
        ACTOR,
        SESSION,
        CHANNEL
    }

    // 【補足】操作に付随する作業単位（ma_operation_work）の種類。
    public enum WorkKind {
        SESSION,
        RESOURCE,
        EXECUTION_ACK,
        RUNTIME_BINDING,
        RECOVERY_EVIDENCE
    }

    // 【補足】リソース参照（ma_resource_ref）の所有者の種類。所有者が消えたリソースを GC（回収）する判定に使う【推測】。
    public enum ResourceOwnerKind {
        JOURNAL,
        NATIVE_SNAPSHOT,
        CAPTURE,
        ARTIFACT,
        MESSAGE,
        SESSION_RECORD,
        EVENT_STREAM,
        OPERATION,
        OPERATION_WORK,
        RECOVERY,
        HOSTED_CLEANUP,
        SIDE_QUERY,
        RUNTIME_STAGE
    }

    public enum DeliveryKind {
        CHANNEL,
        SESSION_MESSAGE,
        CHILD_RESULT
    }

    public enum HeadKind {
        MANAGED_SESSION,
        HARNESS
    }

    // 【補足】テナント単位のガード（ma_tenant_guard）の対象領域。他の enum と違い、DB に入る値は
    // name() ではなく小文字の value で固定している。
    public enum GuardDomain {
        RUNTIME_PLACEMENT("runtime_placement"),
        OUTPUT_PUBLICATION("output_publication");

        private final String value;

        GuardDomain(String value) {
            this.value = value;
        }

        public String value() {
            return value;
        }
    }
}
