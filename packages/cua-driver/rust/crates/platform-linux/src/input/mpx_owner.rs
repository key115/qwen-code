// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Incarnation-aware ownership encoded atomically in XIAddMaster's name.
//! No separate property-write window can leave an unmarked new master after SIGKILL.
//!
//! プロセスの起動ごとの所有者情報を、XIAddMaster の名前に一度に記録する。別途プロパティを
//! 書き込むまでの隙間がなく、SIGKILL で終了しても新規マスターが所有者不明のまま残らない。

// 【補足】このファイルの役割: MPX（Multi-Pointer X: X11 で複数のマウスカーソルを持てる拡張）の
// マスターポインターを「どの cua-driver プロセスが作ったか」を名前に埋め込み、後で判別する。
// 背景: cua-driver はエージェント専用の仮想カーソル（マスターポインター）を X サーバーに追加する。
// プロセスが SIGKILL などで強制終了すると後片付けできず、不要なカーソルが X サーバーに残り続ける。
// そこで名前を `CUA v1.<domain>.<pid+起動時刻>.<nonce>` 形式にし、次回起動時に
// `input/mod.rs` の `reap_orphaned_master_pointers()` が「所有プロセスが確実に死んでいる」ものだけ削除する。
// 名前の生成は `input/mod.rs` の `master_pointer_name()` から `Owner::master_name()` を呼んで行う。
// 【補足】PID だけだと再利用（別プロセスが同じ PID を得る）で誤判定するため、プロセス起動時刻
// （start_ticks）も組にして「プロセスの生涯（incarnation）」を一意に識別する。
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};
use std::{fs, io};

// 【補足】所有者の識別情報。
// - `domain`: ブート ID・PID 名前空間・実効 UID を SHA-256 でハッシュした先頭 16 バイト。
//   同じマシン・同じ起動・同じ名前空間・同じユーザーのプロセス同士でしか一致しない。
//   リモート/共有 X サーバー上で、別マシンのプロセスの PID をローカルで調べて誤削除するのを防ぐ。
// - `pid` / `start_ticks`: プロセス ID と、その起動時刻（/proc/<pid>/stat の 22 番目、クロックティック単位）。
// `pub(super)` は親モジュール（input）内だけに公開する可視性。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Owner {
    domain: [u8; 16],
    pid: u32,
    start_ticks: u64,
}

// 【補足】/proc/<pid>/stat の文字列から起動時刻を取り出す。パースは `proc_fs.rs` の共通関数に委ねる。
fn start_ticks(stat: &str) -> io::Result<u64> {
    crate::proc_fs::process_start_time_from_stat(stat)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid proc stat"))
}

fn process_start(pid: u32) -> io::Result<u64> {
    start_ticks(&fs::read_to_string(format!("/proc/{pid}/stat"))?)
}

impl Owner {
    // 【補足】現在のプロセス自身の Owner を作る。
    // 1. /proc/self/stat の先頭（PID）が `std::process::id()` と一致するか確認する。一致しないなら
    //    /proc が別の PID 名前空間（コンテナ等）のものなので、PID による識別は信用できずエラーにする。
    // 2. /proc/<pid>/stat の起動時刻とも照合し、その PID で自分自身を引けることを確かめる。
    // 3. boot_id・PID 名前空間・実効 UID をハッシュして domain を作る。
    // エラー時、呼び出し側（`master_pointer_name()`）は従来形式の名前にフォールバックし、自動回収の対象外になる。
    pub(super) fn current() -> io::Result<Self> {
        let pid = std::process::id();
        let own_stat = fs::read_to_string("/proc/self/stat")?;
        if own_stat
            .split_whitespace()
            .next()
            .and_then(|p| p.parse::<u32>().ok())
            != Some(pid)
        {
            return Err(io::Error::other("procfs exposes another PID namespace"));
        }
        let start_ticks = start_ticks(&own_stat)?;
        // A procfs mounted from another PID namespace cannot be used to
        // identify peers through namespace-local PIDs.
        // 別の PID 名前空間からマウントされた procfs を使い、名前空間内で
        // だけ有効な PID から他のプロセスを特定することはできない。
        if process_start(pid)? != start_ticks {
            return Err(io::Error::other(
                "procfs does not identify this PID namespace",
            ));
        }
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
        let namespace = fs::read_link("/proc/self/ns/pid")?;
        let mut hash = Sha256::new();
        hash.update(boot.trim().as_bytes());
        hash.update([0]);
        hash.update(namespace.as_os_str().as_encoded_bytes());
        hash.update([0]);
        hash.update(unsafe { libc::geteuid() }.to_be_bytes());
        let domain = hash.finalize()[..16].try_into().unwrap();
        Ok(Self {
            domain,
            pid,
            start_ticks,
        })
    }

    // 【補足】XIAddMaster に渡すマスター名を作る。`nonce` は同一プロセス内でカーソルごとに増える番号で、
    // 名前の重複を避ける。各要素は URL-safe Base64（パディングなし）で短く符号化する。
    // X サーバーはこの名前に " pointer" / " keyboard" を付けてデバイス名にする。
    // evdev/uinput のデバイス名は長さ制限があるため、テストで 78 バイト以内に収まることを確認している。
    pub(super) fn master_name(&self, nonce: u64) -> String {
        let mut process = [0; 12];
        process[..4].copy_from_slice(&self.pid.to_be_bytes());
        process[4..].copy_from_slice(&self.start_ticks.to_be_bytes());
        format!(
            "CUA v1.{}.{}.{}",
            URL_SAFE_NO_PAD.encode(self.domain),
            URL_SAFE_NO_PAD.encode(process),
            URL_SAFE_NO_PAD.encode(nonce.to_be_bytes())
        )
    }

    // 【補足】`master_name()` の逆変換。X サーバーから列挙したポインター名を解析し、
    // 形式が少しでも違えば（旧形式・他アプリのデバイス・余分な要素など）None を返す。
    // `?` 演算子は Option が None なら即 None を返す早期リターン（Java の null チェック連鎖を短く書ける）。
    // PID 0 や i32 を超える値は kill(2) に渡すと危険（0 は自プロセスグループ宛て等）なので弾く。
    pub(super) fn from_pointer_name(name: &str) -> Option<Self> {
        let mut parts = name
            .strip_prefix("CUA v1.")?
            .strip_suffix(" pointer")?
            .split('.');
        let domain: [u8; 16] = URL_SAFE_NO_PAD
            .decode(parts.next()?)
            .ok()?
            .try_into()
            .ok()?;
        let process: [u8; 12] = URL_SAFE_NO_PAD
            .decode(parts.next()?)
            .ok()?
            .try_into()
            .ok()?;
        let _: [u8; 8] = URL_SAFE_NO_PAD
            .decode(parts.next()?)
            .ok()?
            .try_into()
            .ok()?;
        if parts.next().is_some() {
            return None;
        }
        let pid = u32::from_be_bytes(process[..4].try_into().ok()?);
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        Some(Self {
            domain,
            pid,
            start_ticks: u64::from_be_bytes(process[4..].try_into().ok()?),
        })
    }

    // 【補足】この Owner（名前から復元したもの）が「確実に死んだプロセス」のものなら true。
    // `current` は今動いている自分自身の Owner。判定ロジックは `stale_with` にあり、ここでは
    // 実際の /proc 読み取りと kill(pid, 0)（シグナルを送らず存在だけ確認する）を渡す。
    pub(super) fn stale_in(&self, current: &Self) -> bool {
        self.stale_with(current, process_start, |pid| {
            // hidepid and permission failures can look like absent procfs
            // entries. Require the kernel to independently report ESRCH.
            // hidepid や権限不足のせいで、procfs のエントリが存在しないように見える場合
            // がある。カーネルからも独立して ESRCH が報告されることを必須とする。
            (unsafe { libc::kill(pid as i32, 0) }) == -1
                && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        })
    }

    // 【補足】テストしやすいよう、/proc の読み取り（read）とプロセス不在確認（absent）を
    // クロージャ（Java のラムダに相当）として注入できる判定本体。安全側（消さない）に倒すのが原則:
    // - domain が違う → 別マシン/別名前空間なので判断できず false（消さない）。
    // - 起動時刻が読めて、記録値と異なる → PID が再利用された＝元の所有者は死んでいる → true。
    // - NotFound → さらにカーネルに ESRCH（該当プロセスなし）を確認できたときだけ true。
    // - 権限不足など他のエラー → 判断できないので false。
    fn stale_with(
        &self,
        current: &Self,
        read: impl FnOnce(u32) -> io::Result<u64>,
        absent: impl FnOnce(u32) -> bool,
    ) -> bool {
        if self.domain != current.domain {
            return false;
        }
        match read(self.pid) {
            Ok(start) => start != self.start_ticks,
            Err(error) if error.kind() == io::ErrorKind::NotFound => absent(self.pid),
            Err(_) => false,
        }
    }
}

// 【補足】所有者名の往復変換と、古い（stale）判定が「疑わしきは消さない」方針どおりかを検証するテスト。
// 誤って生きているプロセスのカーソルを消すと、別の cua-driver の操作が壊れるため重要。
#[cfg(test)]
mod tests {
    use super::*;
    fn owner() -> Owner {
        Owner {
            domain: [7; 16],
            pid: 123,
            start_ticks: 456,
        }
    }

    // 【補足】整数の最大値でも名前が長さ制限内に収まり、元の Owner に復元できること、
    // nonce が違えば名前が変わること、似て非なる名前（keyboard 等）や旧形式は受け付けないことを確認。
    #[test]
    fn ownership_roundtrip_is_bounded_even_at_integer_limits() {
        let owner = Owner {
            pid: i32::MAX as u32,
            start_ticks: u64::MAX,
            ..owner()
        };
        let name = owner.master_name(u64::MAX);
        assert!(format!("{name} uinput pointer").len() <= 78);
        assert_eq!(
            Owner::from_pointer_name(&format!("{name} pointer")),
            Some(owner.clone())
        );
        assert_ne!(owner.master_name(1), owner.master_name(2));
        for suffix in [" keyboard", " XTEST pointer", " pointer extra"] {
            assert!(Owner::from_pointer_name(&format!("{name}{suffix}")).is_none());
        }
        for name in [
            "CUA legacy mp-123-1 pointer",
            "CUA v1.bad.bad.bad pointer",
            "ordinary pointer",
        ] {
            assert!(Owner::from_pointer_name(name).is_none());
        }
    }

    // 【補足】生存中の所有者・判定不能なエラー・カーネルが不在を認めない場合・別 domain は
    // いずれも stale ではない（削除しない）こと。`panic!("must not probe")` のクロージャは
    // 「この経路では呼ばれてはいけない」ことを検証するためのモック。
    #[test]
    fn live_peer_and_unverifiable_metadata_are_preserved() {
        let owner = owner();
        assert!(!owner.stale_with(&owner, |_| Ok(456), |_| panic!("must not probe")));
        for kind in [
            io::ErrorKind::PermissionDenied,
            io::ErrorKind::InvalidData,
            io::ErrorKind::Interrupted,
        ] {
            assert!(!owner.stale_with(&owner, |_| Err(kind.into()), |_| panic!("must not probe")));
        }
        assert!(!owner.stale_with(&owner, |_| Err(io::ErrorKind::NotFound.into()), |_| false));
        let foreign = Owner {
            domain: [8; 16],
            ..owner.clone()
        };
        assert!(!foreign.stale_with(
            &owner,
            |_| panic!("foreign domain"),
            |_| panic!("foreign domain")
        ));
    }

    // 【補足】プロセスが消えた場合と、PID が別プロセスに再利用された（起動時刻不一致）場合は stale と判定されること。
    #[test]
    fn dead_owner_and_reused_pid_are_stale() {
        let owner = owner();
        assert!(owner.stale_with(&owner, |_| Err(io::ErrorKind::NotFound.into()), |_| true));
        assert!(owner.stale_with(&owner, |_| Ok(999), |_| panic!("must not probe")));
    }

    // 【補足】実際の /proc を使い、自分自身が stale と誤判定されないことを確認する結合的なテスト。
    #[test]
    fn actual_current_process_is_not_stale() {
        let owner = Owner::current().unwrap();
        assert!(!owner.stale_in(&owner));
    }
}
