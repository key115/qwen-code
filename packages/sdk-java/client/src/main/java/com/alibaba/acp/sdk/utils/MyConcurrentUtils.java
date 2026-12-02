package com.alibaba.acp.sdk.utils;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeoutException;
import java.util.function.BiConsumer;
import java.util.function.Supplier;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Utility class for concurrent operations.
 *
 *
 * 日本語
 * 並行処理用のユーティリティ。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class MyConcurrentUtils {
    private static final Logger log = LoggerFactory.getLogger(MyConcurrentUtils.class);

    /**
     * Runs a task and waits for it to complete with a timeout.
     *
     *
     * 日本語
     * タスクを実行し、指定のタイムアウトまで完了を待つ。
     * @param runnable The task to run
     *
     * 実行するタスク
     * @param timeOut The timeout for the operation
     *
     * 操作のタイムアウト
     */
    public static void runAndWait(Runnable runnable, Timeout timeOut) {
        CompletableFuture<Void> future = CompletableFuture.runAsync(runnable, ThreadPoolConfig.getExecutor());
        try {
            future.get(timeOut.getValue(), timeOut.getUnit());
        } catch (InterruptedException e) {
            log.warn("task interrupted", e);
            future.cancel(true);
        } catch (TimeoutException e) {
            log.warn("Operation timed out", e);
            future.cancel(true);
        } catch (Exception e) {
            future.cancel(true);
            log.warn("Operation error", e);
        }
    }

    /**
     * Runs a task that returns a value and waits for it to complete with a timeout.
     *
     *
     * 日本語
     * 値を返すタスクを実行し、指定のタイムアウトまで完了を待つ。
     * @param supplier The task to run
     *
     * 実行するタスク
     * @param timeOut The timeout for the operation
     *
     * 操作のタイムアウト
     * @param <T> The type of the result
     *
     * 結果の型
     * @return The result of the task
     *
     * タスクの結果
     * @throws ExecutionException if an execution error occurs
     *
     * 実行中にエラーが発生した場合
     * @throws InterruptedException if the operation is interrupted
     *
     * 操作が割り込まれた場合
     * @throws TimeoutException if the operation times out
     *
     * 操作がタイムアウトした場合
     */
    public static <T> T runAndWait(Supplier<T> supplier, Timeout timeOut) throws ExecutionException, InterruptedException, TimeoutException {
        CompletableFuture<T> future = CompletableFuture.supplyAsync(supplier, ThreadPoolConfig.getExecutor());
        try {
            return future.get(timeOut.getValue(), timeOut.getUnit());
        } catch (TimeoutException | InterruptedException | ExecutionException e) {
            future.cancel(true);
            throw e;
        }
    }

    /**
     * Runs a task asynchronously and returns a future for the result.
     *
     *
     * 日本語
     * タスクを非同期で実行し、結果を受け取るための Future を返す。
     * @param runnable The task to run
     *
     * 実行するタスク
     * @param errorCallback The callback to invoke if an error occurs
     *
     * エラー発生時に実行するコールバック
     * @return A future for the result
     *
     * 結果を受け取るための Future
     */
    public static Future<Void> asyncRun(Runnable runnable, BiConsumer<Void, Throwable> errorCallback) {
        CompletableFuture<Void> future = CompletableFuture.runAsync(() -> {
            try {
                runnable.run();
            } catch (Exception e) {
                log.warn("async task error", e);
            }
        }, ThreadPoolConfig.getExecutor());
        future.whenComplete(errorCallback);
        return future;
    }
}
