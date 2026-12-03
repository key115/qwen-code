/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dangerous command detection for shell permission checks.
 *
 * This module provides a set of commands that are considered dangerous because
 * they can cause irreversible data loss, privilege escalation, or system damage.
 * These commands should always require explicit user confirmation, regardless
 * of whether they match an allow rule prefix.
 *
 * Unlike DANGEROUS_BASH_PATTERNS (in dangerousPatterns.ts), which lists commands
 * that are dangerous as *permission rule prefixes* (because they allow arbitrary
 * code execution), this module lists commands that are dangerous to *execute*
 * even with specific arguments.
 *
 * 日本語
 * シェルの権限チェック用の、危険コマンド検出。
 *
 * このモジュールは、取り返しのつかないデータ消失・権限昇格・システム破損を引き起こしうるため「危険」とみなす
 * コマンドの集合を提供する。これらのコマンドは、許可ルールの接頭辞に一致するかどうかに関わらず、
 * 常にユーザーの明示的な確認を必要とすべきものである。
 *
 * DANGEROUS_BASH_PATTERNS（dangerousPatterns.ts）が「*許可ルールの接頭辞* として危険な」コマンド
 * （任意コード実行を許してしまうもの）を列挙しているのに対し、このモジュールは具体的な引数付きであっても
 * *実行すること自体* が危険なコマンドを列挙する。
 *
 * 【補足】主な呼び出し元: shellReadOnlyValidation.ts の読み取り専用判定。
 * コマンドの各セグメント先頭語を matchDangerousCommand() に通し、一致したら
 * 「読み取り専用ではない」（＝自動許可しない）と判定する。
 */

// ============================================================================
// Dangerous Command Set
// （危険コマンドの集合）
// ============================================================================

/**
 * Commands that can cause irreversible system damage or data loss.
 *
 * Categories:
 * - **Destructive file operations**: rm, shred, srm
 * - **Disk/filesystem manipulation**: dd, mkfs, fdisk, parted, mount, umount
 * - **Network/firewall**: iptables, ip6tables, nftables, ufw
 * - **System services**: systemctl, launchctl, service, update-rc.d
 * - **Scheduled tasks**: crontab, at
 * - **Ownership/permissions**: chown, chmod (recursive)
 * - **Process control**: kill, killall, pkill
 * - **Mass execution**: xargs (with rm/del)
 * - **Privilege escalation**: sudo, doas, pkexec, su
 * - **Package management** (system-wide): apt, yum, dnf, pacman, brew (install/remove)
 * - **Git destructive**: git push --force, git reset --hard, git clean -f
 *
 * 日本語
 * システムへの取り返しのつかない損傷やデータ消失を引き起こしうるコマンド。
 *
 * 分類:
 * - **破壊的なファイル操作**: rm, shred, srm
 * - **ディスク/ファイルシステム操作**: dd, mkfs, fdisk, parted, mount, umount
 * - **ネットワーク/ファイアウォール**: iptables, ip6tables, nftables, ufw
 * - **システムサービス**: systemctl, launchctl, service, update-rc.d
 * - **スケジュールタスク**: crontab, at
 * - **所有者/パーミッション**: chown, chmod（再帰的なもの）
 * - **プロセス制御**: kill, killall, pkill
 * - **一括実行**: xargs（rm/del と組み合わせたもの）
 * - **権限昇格**: sudo, doas, pkexec, su
 * - **パッケージ管理**（システム全体）: apt, yum, dnf, pacman, brew（install/remove）
 * - **Git の破壊的操作**: git push --force, git reset --hard, git clean -f
 *
 * 【注意: 実装との差異】上の分類のうち xargs、パッケージ管理（apt/yum/dnf/pacman/brew）、
 * Git の破壊的操作は、実際の Set には含まれていない（Set はコマンド名だけで判定するため、
 * 引数依存の git 操作などは表現できない）。一方 Set には rmdir / unlink / docker / reboot / useradd /
 * modprobe / setenforce など、上の分類に書かれていない項目が含まれる。
 */
// 【補足】Set はハッシュ集合（Java の HashSet 相当）。has() で O(1) の存在確認ができる。
export const DANGEROUS_COMMAND_SET = new Set([
  // Destructive file operations
  // 破壊的なファイル操作
  'rm',
  'rmdir',
  'shred',
  'srm',
  'unlink',

  // Disk and filesystem manipulation
  // ディスク・ファイルシステム操作
  'dd',
  'mkfs',
  'fdisk',
  'gdisk',
  'parted',
  'mount',
  'umount',
  'mkswap',
  'swapon',
  'swapoff',
  'losetup',
  'lvm',
  'mdadm',

  // Network/firewall
  // ネットワーク/ファイアウォール
  'iptables',
  'ip6tables',
  'nft',
  'ufw',
  'firewall-cmd',

  // System services
  // システムサービス
  'systemctl',
  'launchctl',
  'service',
  'update-rc.d',
  'chkconfig',
  'initctl',

  // Scheduled tasks
  // スケジュールタスク
  'crontab',
  'at',

  // Ownership and permissions (recursive can be very destructive)
  // 所有者とパーミッション（再帰指定だと非常に破壊的になりうる）
  'chown',
  'chmod',
  'chgrp',
  'setfacl',

  // Process control
  // プロセス制御
  'kill',
  'killall',
  'pkill',

  // Privilege escalation
  // 権限の昇格
  'sudo',
  'doas',
  'pkexec',
  'su',

  // Dangerous exec/eval
  // 危険な exec/eval（任意の文字列をコマンドとして実行できる）
  'eval',
  'exec',

  // System modification
  // システム状態の変更（再起動・停止など）
  'reboot',
  'shutdown',
  'halt',
  'poweroff',
  'init',
  'telinit',

  // User/group management
  // ユーザー/グループ管理
  'useradd',
  'userdel',
  'usermod',
  'groupadd',
  'groupdel',
  'groupmod',
  'passwd',
  'chpasswd',

  // Container/VM management (can affect host)
  // コンテナ/VM 管理（ホストに影響しうる。例: ホストのディレクトリをマウントして起動）
  'docker',
  'podman',

  // Kernel modules
  // カーネルモジュール
  'insmod',
  'rmmod',
  'modprobe',

  // SELinux/AppArmor
  // SELinux/AppArmor（強制アクセス制御の無効化など）
  'setenforce',
  'apparmor_parser',
]);

// ============================================================================
// Command Name Extraction
// （コマンド名の抽出）
// ============================================================================

/**
 * Extracts the base command name from a command string.
 *
 * Handles:
 * - Absolute paths: `/usr/bin/rm` → `rm`
 * - Relative paths: `./scripts/deploy.sh` → `deploy.sh`
 * - Wrapper commands: `sudo rm`, `doas rm` → `rm`
 * - env prefix: `env rm` → `rm`
 * - Dotted variants: `python3.11` → `python3`
 *
 * Does NOT strip:
 * - Environment variable assignments (use stripAllLeadingEnvVars for that)
 * - Safe wrappers like timeout/nice (use stripSafeWrappers for that)
 *
 * 日本語
 * コマンド文字列から基本のコマンド名を取り出す。
 *
 * 対応するもの:
 * - 絶対パス: `/usr/bin/rm` → `rm`
 * - 相対パス: `./scripts/deploy.sh` → `deploy.sh`
 * - ラッパーコマンド: `sudo rm`, `doas rm` → `rm`
 * - env 前置: `env rm` → `rm`
 * - ドット付きの派生名: `python3.11` → `python3`
 *
 * 取り除かないもの:
 * - 環境変数の代入（それには stripAllLeadingEnvVars を使う）
 * - timeout/nice のような安全なラッパー（それには stripSafeWrappers を使う）
 *
 * 【注意: 実装との差異】この関数自体はドット付きの派生名を短縮しない（`python3.11` はそのまま返る）。
 * ドットの扱いは matchDangerousCommand() 側で行っている。
 * 【補足】空白区切りの単純な分割なので、引用符やエスケープは考慮しない（安全側の簡易判定）。
 *
 * @param command The command string (first word or full command line)（コマンド文字列。先頭語だけでもコマンドライン全体でもよい）
 * @returns The base command name, lowercased（小文字化した基本コマンド名）
 */
export function extractBaseCommandName(command: string): string {
  let cmd = command.trim();

  // Split to get first token
  // 空白で分割して先頭トークンを得る
  const tokens = cmd.split(/\s+/);
  if (tokens.length === 0) return '';
  // 【補足】`!` は非 null アサーション。配列の添字アクセスが undefined を含む型になる設定
  // （noUncheckedIndexedAccess）のため、長さ確認済みであることをコンパイラに伝えている。
  cmd = tokens[0]!;

  // Strip path: /usr/bin/rm → rm, ./scripts/deploy.sh → deploy.sh
  // パス部分を取り除く: /usr/bin/rm → rm、./scripts/deploy.sh → deploy.sh
  const lastSlash = cmd.lastIndexOf('/');
  if (lastSlash !== -1) {
    cmd = cmd.slice(lastSlash + 1);
  }
  // Also handle Windows backslash paths
  // Windows のバックスラッシュ区切りのパスにも対応する
  const lastBackslash = cmd.lastIndexOf('\\');
  if (lastBackslash !== -1) {
    cmd = cmd.slice(lastBackslash + 1);
  }

  // Handle wrapper commands that execute their arguments:
  // sudo, doas, pkexec, env — recurse into the next token
  // 引数を実行するラッパーコマンドを処理する:
  // sudo, doas, pkexec, env — その次のトークンへ再帰的に進む
  const EXEC_WRAPPERS = new Set(['sudo', 'doas', 'pkexec', 'env']);
  if (EXEC_WRAPPERS.has(cmd.toLowerCase()) && tokens.length > 1) {
    // Skip flags for sudo/env (e.g., sudo -u root, env -i)
    // sudo/env のフラグを読み飛ばす（例: sudo -u root、env -i）
    let nextIdx = 1;
    while (nextIdx < tokens.length) {
      const next = tokens[nextIdx];
      if (next === '--') {
        nextIdx++;
        break;
      }
      if (next.startsWith('-')) {
        nextIdx++;
        // Some flags take a value: sudo -u root, env -S
        // 値を取るフラグもある: sudo -u root、env -S（その値も読み飛ばす）
        if (
          /^-[uUgCpHS]$/.test(next) ||
          next === '--user' ||
          next === '--set-home'
        ) {
          nextIdx++; // Skip the value too （値も読み飛ばす）
        }
        continue;
      }
      // Skip env var assignments for `env`
      // `env` の場合、FOO=bar のような環境変数の代入を読み飛ばす
      if (cmd.toLowerCase() === 'env' && /^[A-Za-z_]\w*=/.test(next)) {
        nextIdx++;
        continue;
      }
      break;
    }
    if (nextIdx < tokens.length) {
      // Recurse to handle chained wrappers: sudo env rm
      // 連鎖したラッパー（例: sudo env rm）に対応するため再帰呼び出しする
      return extractBaseCommandName(tokens.slice(nextIdx).join(' '));
    }
  }

  return cmd.toLowerCase();
}

// ============================================================================
// Dangerous Command Matching
// （危険コマンドとの照合）
// ============================================================================

/**
 * Checks if a command matches a dangerous command, including dotted variants.
 *
 * Dotted variants handle versioned commands like:
 * - `python3.11` matches `python3` (not in DANGEROUS_COMMAND_SET, but example)
 * - `mkfs.ext4` matches `mkfs`
 * - `ip6tables.old` matches `ip6tables`
 *
 * 日本語
 * コマンドが危険コマンドに一致するかを、ドット付きの派生名も含めて判定する。
 *
 * ドット付き派生名は、次のようなバージョン付き・種類付きのコマンドに対応するためのもの:
 * - `python3.11` は `python3` に一致（DANGEROUS_COMMAND_SET には無いが、例として）
 * - `mkfs.ext4` は `mkfs` に一致
 * - `ip6tables.old` は `ip6tables` に一致
 *
 * @param command The full command string (may include arguments)（コマンド文字列全体。引数を含んでもよい）
 * @returns true if the base command is in the dangerous set（基本コマンドが危険集合に含まれれば true）
 */
export function matchDangerousCommand(command: string): boolean {
  const baseName = extractBaseCommandName(command);
  if (!baseName) return false;

  // Direct match
  // 完全に一致するか
  if (DANGEROUS_COMMAND_SET.has(baseName)) {
    return true;
  }

  // Dotted variant: try progressively shorter prefixes
  // e.g., mkfs.ext4 → try "mkfs.ext4", then "mkfs"
  // ドット付き派生名: 段階的に短い接頭辞を試す
  // 例: mkfs.ext4 → まず "mkfs.ext4"、次に "mkfs"
  // 【注意: 実装との差異】実際に試すのは「最初のドットより前」の 1 通りだけ（例: a.b.c なら "a" のみ）。
  const dotIndex = baseName.indexOf('.');
  if (dotIndex > 0) {
    const prefix = baseName.slice(0, dotIndex);
    if (DANGEROUS_COMMAND_SET.has(prefix)) {
      return true;
    }
  }

  return false;
}
