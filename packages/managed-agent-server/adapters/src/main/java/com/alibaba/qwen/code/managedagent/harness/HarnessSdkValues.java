package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonClientCapacityException;
import com.alibaba.qwen.code.daemon.DaemonException;
import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.DaemonProtocolException;
import com.alibaba.qwen.code.daemon.DaemonTransportException;
import com.alibaba.qwen.code.daemon.HarnessSessionRefusedException;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilityMismatchException;
import com.alibaba.qwen.code.daemon.HostedHarnessGenerationException;
import com.alibaba.qwen.code.daemon.HostedHarnessSettleAnsweredException;
import com.alibaba.qwen.code.daemon.HostedHarnessStreamIdleException;
import com.alibaba.qwen.code.daemon.MutationOutcomeUnknownException;
import com.alibaba.qwen.code.managedagent.harness.contracts.*;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;

// 【補足】このファイルの役割: Harness SDK（com.alibaba.qwen.code.daemon パッケージ）の値・例外を、
// contracts 側の型（harness.contracts.*）に変換するパッケージ内専用ユーティリティ。
// 上位層（control-plane）を SDK に直接依存させないための境界（腐敗防止層、anti-corruption layer）。
// 呼び出し元: 同じパッケージの SdkHarnessBoundary、QwenHostedHarnessConnector、HarnessNegotiation。
final class HarnessSdkValues {
    private static final ObjectMapper JSON = new ObjectMapper();
    private HarnessSdkValues() { }

    // 【補足】ランタイム復旧状態（どの段階か、どのツール実行が結果不明か、継続・キャンセル可能か）を変換する。
    static HarnessRuntimeRecovery recovery(com.alibaba.qwen.code.daemon.HarnessRuntimeRecovery value) {
        return value == null ? null : new HarnessRuntimeRecovery(value.getPhase(), value.getCheckpointId(),
                value.getActivationId(), value.getExecutions().stream().map(execution ->
                    new HarnessRuntimeRecovery.Execution(execution.getFunctionCallId(), execution.getToolName(),
                        execution.getExecutionCallId(), execution.getRuntimeSessionId(), execution.getProgressCursor(),
                        execution.getOutcome(), execution.getStatus())).toList(),
                value.hasUnknownOutcome(), value.isContinuationReady(), value.isCancellationReady());
    }

    // 【補足】例外を再帰的に変換する。手順:
    //   1. 原因（cause）と抑制例外（suppressed）を先に変換する
    //   2. 自分自身を mapFailure() で contracts 側の型へ変換する
    //   3. 自分は変換対象でないが、原因・抑制例外が変わった場合は、同じ種類の例外を作り直して
    //      新しい原因をつなぐ（CompletionException / ExecutionException はその型を保つ。
    //      非同期処理のラッパー例外を呼び出し側がそのまま扱えるようにするため）
    //   4. 作り直した例外には元のスタックトレースと変換済みの抑制例外を引き継ぐ
    // こうすることで、例外チェーンのどこにも SDK の例外型が残らない。
    static Throwable failure(Throwable error) {
        if (error == null) {
            return null;
        }
        Throwable cause = failure(error.getCause());
        Throwable[] suppressed = Arrays.stream(error.getSuppressed())
                .map(HarnessSdkValues::failure).toArray(Throwable[]::new);
        boolean changed = cause != error.getCause()
                || !Arrays.equals(suppressed, error.getSuppressed());
        Throwable mapped = mapFailure(error, cause);
        if (mapped == error && changed) {
            mapped = error instanceof CompletionException
                    ? new CompletionException(error.getMessage(), cause)
                    : error instanceof ExecutionException
                            ? new ExecutionException(error.getMessage(), cause)
                            : new HarnessFailure(error.getMessage(), cause);
        }
        if (mapped != error) {
            mapped.setStackTrace(error.getStackTrace());
            for (Throwable failure : suppressed) {
                mapped.addSuppressed(failure);
            }
        }
        return mapped;
    }

    // 【補足】SDK の例外 1 つを対応する contracts 側の例外へ変換する（対応がなければそのまま返す）。
    // サブクラスを先に判定する必要があるので順番に意味がある（最後の DaemonException が汎用の受け皿）。
    // `instanceof X value` は Java 16 以降のパターンマッチング。
    private static Throwable mapFailure(Throwable error, Throwable cause) {
        if (error instanceof DaemonHttpException value) {
            return new HarnessHttpFailure(value.getMessage(), cause, value.getStatusCode(), value.getResponseBody(), bodyFields(value));
        }
        if (error instanceof DaemonProtocolException value) {
            return new HarnessProtocolFailure(value.getMessage(), cause);
        }
        if (error instanceof HostedHarnessStreamIdleException value) {
            return new HarnessStreamIdleFailure(value.getMessage(), cause, value.getIdleTimeout());
        }
        if (error instanceof DaemonTransportException value) {
            return new HarnessTransportFailure(value.getMessage(), cause);
        }
        if (error instanceof HostedHarnessGenerationException value) {
            return new HarnessGenerationFailure(value.getMessage(), cause, value.getExpectedBootId(), value.getActualBootId(), value.getCode());
        }
        if (error instanceof HarnessSessionRefusedException value) {
            return new HarnessSessionRefusedFailure(value.getMessage(), cause, value.getStatusCode(), value.getCode());
        }
        if (error instanceof HostedHarnessCapabilityMismatchException value) {
            return new HarnessCapabilityFailure(value.getMessage(), cause, value.getExpectedDigest(), value.getActualDigest(), value.getCode());
        }
        if (error instanceof DaemonClientCapacityException value) {
            return new HarnessCapacityFailure(value.getMessage(), cause);
        }
        if (error instanceof MutationOutcomeUnknownException value) {
            return new HarnessMutationUnknownFailure(value.getMessage(), cause, value.getOperation());
        }
        if (error instanceof HostedHarnessSettleAnsweredException value) {
            return new HarnessSettleAnsweredFailure(value.getMessage(), cause);
        }
        if (error instanceof DaemonException value) {
            return new HarnessFailure(value.getMessage(), cause);
        }
        return error;
    }

    // 【補足】RuntimeException 用の便利メソッド。変換後も RuntimeException であることを前提にキャストする。
    static RuntimeException runtime(RuntimeException error) {
        return (RuntimeException) failure(error);
    }

    // 【補足】HTTP エラー応答のボディが JSON オブジェクトなら、各フィールドを文字列のマップにして返す
    // （エラーコードなどを上位層で参照できるようにする）。JSON として壊れていれば空マップ。
    private static Map<String, String> bodyFields(DaemonHttpException error) {
        Map<String, String> fields = new LinkedHashMap<>();
        try {
            var body = JSON.readTree(error.getResponseBody());
            if (body != null && body.isObject()) {
                body.fieldNames()
                        .forEachRemaining(
                                name -> {
                                    String value = error.getBodyField(name);
                                    if (value != null) {
                                        fields.put(name, value);
                                    }
                                });
            }
        } catch (IOException | RuntimeException malformed) {
            return Map.of();
        }
        return fields;
    }
}
