package com.alibaba.qwen.code.managedagent;

import org.junit.platform.launcher.LauncherSession;
import org.junit.platform.launcher.LauncherSessionListener;

// 【補足】このファイルの役割: MySQL 結合テスト（*MySqlIT）を複数の JVM プロセス（fork）で並列実行するとき、
// fork ごとに別の MySQL サーバー／DB を使わせるための JUnit Platform リスナー。
// - 登録場所: src/test/resources/META-INF/services/org.junit.platform.launcher.LauncherSessionListener
//   （Java の ServiceLoader 仕組み。JUnit 起動時に自動でインスタンス化される）。
// - 入力: verification/pom.xml の mysql-integration プロファイルが渡すシステムプロパティ
//   qwen.mysql.forkCount（fork 数）と qwen.mysql.forkNumber（"0" + Surefire の fork 番号、例 "01"）。
// - 出力: mysql.url.<番号> の値を mysql.url にコピーする。以後 IsolatedManagedSchemaMySqlTestDatabase などは
//   fork を意識せず mysql.url だけを読めばよい。
// - これが無いと、全 fork が同じ MySQL に接続し、ロック待ちや CREATE DATABASE の負荷が集中する。
// テストは MySqlForkRoutingListenerTest。
public final class MySqlForkRoutingListener implements LauncherSessionListener {
    // 【補足】JUnit のランチャーセッション開始時（テスト探索・実行の前）に 1 回呼ばれる。
    // 手順:
    //   1. fork 数が 1 以下なら何もしない（並列なし。-Dmysql.url をそのまま使う）。
    //   2. fork 番号が 1..forks の範囲かを検査（Integer.parseInt なので "01" も 1 と解釈される）。
    //   3. mysql.url.<番号> を読み、jdbc:mysql:// で始まらなければ例外で即失敗させる
    //      （誤って本番 DB や未設定のまま走らせないための安全策）。
    //   4. 見つかった URL を mysql.url に設定する（JVM 全体のシステムプロパティを書き換える）。
    @Override
    public void launcherSessionOpened(LauncherSession session) {
        int forks = Integer.parseInt(System.getProperty("qwen.mysql.forkCount", "1"));
        if (forks <= 1) {
            return;
        }
        int fork = Integer.parseInt(System.getProperty("qwen.mysql.forkNumber", "0"));
        if (fork < 1 || fork > forks) {
            throw new IllegalArgumentException("qwen.mysql.forkNumber must be between 1 and " + forks);
        }
        String property = "mysql.url." + fork;
        String url = System.getProperty(property);
        if (url == null || !url.startsWith("jdbc:mysql://")) {
            throw new IllegalArgumentException(property + " must identify a disposable MySQL database");
        }
        System.setProperty("mysql.url", url);
    }
}
