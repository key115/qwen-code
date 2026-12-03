package com.alibaba.qwen.code.managedagent.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.time.Clock;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// 【補足】このファイルの役割: Managed Agent サーバー全体で共有する「時計」と「スレッド実行器」を
// Spring Bean として定義する。
// - managedAgentClock: 現在時刻を UTC で返す Clock。System.currentTimeMillis() を直接呼ばず
//   Clock を注入することで、テストでは固定時刻の Clock に差し替えられる。
// - managedAgentExecutor: Java 21 の仮想スレッド（virtual thread）でタスクごとに 1 スレッドを
//   作る ExecutorService。I/O 待ちの多い非同期処理を、スレッドプールのサイズを気にせず流せる。
//   スレッド名は managed-agent-0, managed-agent-1, ... となりログで識別しやすい。
// defaultCandidate = false（Spring 6.2 以降）は「型だけでは自動注入の候補にしない」指定。
// 利用側は @Qualifier("managedAgentClock") のように名前で明示して受け取る必要がある。
// これにより、他のライブラリが Clock / ExecutorService を型で探したときに誤ってこれが使われるのを防ぐ。
@Configuration
public class ExecutionConfiguration {
    @Bean(defaultCandidate = false)
    public Clock managedAgentClock() {
        return Clock.systemUTC();
    }

    // 【補足】destroyMethod = "close" で、アプリ終了時に実行中タスクの完了を待ってから閉じる。
    @Bean(defaultCandidate = false, destroyMethod = "close")
    public ExecutorService managedAgentExecutor() {
        return Executors.newThreadPerTaskExecutor(Thread.ofVirtual().name("managed-agent-", 0).factory());
    }
}
