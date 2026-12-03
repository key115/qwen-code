#!/usr/bin/env node
// PTY wrapper handshake helper. Run this script INSIDE a real PTY (for
// example via expect, tmux, or `script`); it verifies that its own stdout is
// a TTY, emits the run's tty-handshake marker, and then execs the wrapped
// command with inherited stdio. The parity harness sets TUI_PARITY_PTY_NONCE
// and verifies the marker in the captured stream; without both the TTY and
// the nonce it refuses instead of claiming PTY capture.
//
// 日本語
// PTY ラッパー用のハンドシェイク補助スクリプト。このスクリプトは必ず本物の PTY（疑似端末）の中で
// 実行する（例: expect、tmux、`script` 経由）。自分の stdout が TTY であることを確認し、
// この実行用の tty-handshake マーカーを出力してから、ラップ対象のコマンドを stdio を引き継いで起動する。
// パリティハーネスは TUI_PARITY_PTY_NONCE を設定し、キャプチャしたストリーム中のマーカーを検証する。
// TTY と nonce の両方が揃わない場合は、PTY キャプチャだと偽らずに拒否する。
// 【補足】使い方: scenario の "pty": "wrapped" モードで、例えば
// `script -q /dev/null node scripts/tui-parity/lib/tty-handshake.mjs <CLI コマンド...>` のように使う。
// 検証側は scripts/tui-parity/lib/capture.mjs（nonce 生成とマーカー確認）。
// nonce は実行ごとのランダム値で、過去のキャプチャの使い回しや偽装を防ぐ。
import { spawn } from 'node:child_process';
import process from 'node:process';

const argv = process.argv.slice(2);
const nonce = process.env.TUI_PARITY_PTY_NONCE ?? '';

if (argv.length === 0) {
  console.error('tty-handshake: missing the wrapped command');
  process.exit(2);
}
if (!process.stdout.isTTY) {
  console.error(
    'tty-handshake: stdout is not a TTY; refusing to claim PTY capture',
  );
  process.exit(2);
}
if (nonce === '') {
  console.error(
    'tty-handshake: TUI_PARITY_PTY_NONCE is not set; the parity harness ' +
      'must start this capture in "wrapped" mode',
  );
  process.exit(2);
}

// 【補足】マーカーは OSC 697 形式（ESC ] 697 ; tty-handshake ; <nonce> BEL）。端末上では表示されない。
// 子プロセスの終了コードをそのまま返し、シグナル終了なら 1 を返す。
process.stdout.write(`\x1b]697;tty-handshake;${nonce}\x07`);
const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit' });
child.on('close', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
