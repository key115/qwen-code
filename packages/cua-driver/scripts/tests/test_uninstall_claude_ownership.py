from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess

import pytest


# 【補足】このファイルの役割: scripts/uninstall.sh がリリース版を消す前に、Claude の設定ファイル
# （~/.claude.json）から「これから削除するインストール先（payload）の中の実行ファイルを指す MCP サーバー設定」
# だけを取り除く処理（シェル関数 claude_release_config）を検証する。
# MCP（Model Context Protocol）サーバー設定は AI クライアント（Claude）が起動するコマンドの登録で、
# 削除済みのバイナリを指したまま残ると Claude 起動時にエラーになる。一方、他製品や別インストールの
# 設定を誤って消すのはもっと困るので、「所有（ownership）」の判定を厳密にしている。
# 所有とみなす条件（実装の owned() より）: command が絶対パスで、実在する実行可能な通常ファイルを指し、
# シンボリックリンクを解決した実体が payload ディレクトリ配下にあること。名前や args の文字列一致は根拠にしない。
# 安全のため uninstall.sh 全体は実行せず、必要な関数定義だけ文字列として切り出して bash で動かす。

SCRIPT = Path(__file__).resolve().parents[1] / 'uninstall.sh'
SOURCE = SCRIPT.read_text(encoding='utf-8')


# 【補足】シェル関数 `name() {` の定義を行頭の `}` まで切り出す。
def _function(name: str) -> str:
    start = SOURCE.index(f'{name}() {{\n')
    return SOURCE[start:SOURCE.index('\n}\n', start) + 3]


def _executable(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('#!/bin/sh\nexit 0\n', encoding='utf-8')
    path.chmod(0o755)
    return path


# 【補足】claude_release_config を、設定ファイル config と削除予定の payload 群を引数にして実行する。
# `path` を渡すと PATH を差し替えられる（python3 が見つからない状況の再現に使う）。
def _clean(config: Path, *payloads: Path, path: str | None = None):
    env = os.environ.copy()
    env['CLAUDE_JSON'] = str(config)
    if path is not None:
        env['PATH'] = path
    # Only extract the production helper. Never source or execute uninstall.sh.
    # 本番の補助関数だけを取り出して使う。uninstall.sh 自体を source したり実行したりは決してしない。
    return subprocess.run(
        ['/bin/bash', '-c', 'set -euo pipefail\n' +
         _function('claude_release_config') + '\nclaude_release_config "$@"',
         'ownership-fixture', *(str(p) for p in payloads)],
        env=env, text=True, capture_output=True, check=False,
    )


# 【補足】さまざまな「紛らわしい」設定を並べ、削除されるのは payload 内の実体を指す 2 件
# （実行ファイルへの直接パス owned-any-name と、それを指すシンボリックリンク canonical-launcher）だけで、
# 次のようなものは残ることを確認する:
#   - 名前が旧製品名でも別の場所を指すもの（qwen-cua-driver-rs）、args に payload のパスを含むだけのもの
#   - パスの前方一致だけ同じ別ディレクトリ（packages-other）、相対パス、リンク切れ、存在しない親を含むパス
#   - payload 内から外へ逃げるシンボリックリンク（escape）、実行権限のないファイル、ディレクトリ、URL 型のサーバー
# あわせて、プロジェクト単位の mcpServers も同じ規則で掃除されること、無関係なキーや非 ASCII 文字列が
# そのまま保たれること、元ファイルと同一内容のバックアップが 1 つ作られること、実ファイルは消さないことも見る。
def test_removes_only_live_absolute_owned_commands(tmp_path: Path) -> None:
    payload = tmp_path / 'release/packages'
    owned = _executable(payload / 'releases/v1/qwen-cua-driver')
    launcher = tmp_path / 'bin/qwen-cua-driver'
    launcher.parent.mkdir()
    launcher.symlink_to(owned)
    foreign = _executable(tmp_path / 'foreign/server')
    prefix = _executable(tmp_path / 'release/packages-other/server')
    local = _executable(tmp_path / 'local/packages/qwen-cua-driver-local')
    custom = _executable(tmp_path / 'release/custom-server')
    dangling = tmp_path / 'dangling-qwen-cua-driver-rs'
    dangling.symlink_to(payload / 'missing')
    nonexec = payload / 'readme'
    nonexec.write_text('not executable', encoding='utf-8')
    escape = payload / 'escape'
    escape.symlink_to(foreign)
    servers = {
        'owned-any-name': {'command': str(owned)},
        'canonical-launcher': {'command': str(launcher)},
        'qwen-cua-driver-rs': {'command': str(foreign)},
        'arg-substring': {'command': str(foreign), 'args': [str(owned)]},
        'legacy-arg': {'command': str(foreign), 'args': ['qwen-cua-driver-rs']},
        'prefix': {'command': str(prefix)},
        'relative': {'command': 'qwen-cua-driver-rs'},
        'relative-owned': {'command': os.path.relpath(owned)},
        'dangling': {'command': str(dangling)},
        'nonexistent-parent': {'command': str(payload / 'missing/../releases/v1/qwen-cua-driver')},
        'local': {'command': str(local)},
        'custom-home': {'command': str(custom)},
        'escape': {'command': str(escape)},
        'non-executable': {'command': str(nonexec)},
        'directory': {'command': str(payload)},
        'url': {'url': 'http://localhost:1234'},
    }
    config = tmp_path / 'claude.json'
    data = {'mcpServers': servers, 'projects': {'fixture': {
        'mcpServers': {'owned-project': {'command': str(owned)},
                       'foreign-project': {'command': str(foreign)}}}}, 'keep': '原样'}
    original = json.dumps(data, ensure_ascii=False).encode('utf-8') + b'\n\n'
    config.write_bytes(original)
    result = _clean(config, payload)
    assert result.returncode == 0, result.stderr
    actual = json.loads(config.read_bytes())
    assert set(actual['mcpServers']) == set(servers) - {'owned-any-name', 'canonical-launcher'}
    assert actual['projects']['fixture']['mcpServers'] == {'foreign-project': {'command': str(foreign)}}
    assert actual['keep'] == data['keep']
    backups = list(tmp_path.glob('claude.json.bak-cua-driver-rs-uninstall-*'))
    assert len(backups) == 1 and backups[0].read_bytes() == original
    assert owned.exists() and foreign.exists() and launcher.is_symlink()


# 【補足】payload 自体が「シンボリックリンク（rm はリンクだけ消し、リンク先は消さない）」「存在しない」
# 「ファイル」の場合、リンク先などの中身は削除されないので、そこを指す設定も所有扱いにしてはいけない。
# 設定ファイルが一切変更されず、バックアップも作られないことを確認する。
@pytest.mark.parametrize('kind', ['final-symlink', 'missing', 'file'])
def test_unremoved_payload_targets_never_grant_ownership(tmp_path: Path, kind: str) -> None:
    target = tmp_path / 'other-install'
    command = _executable(target / 'server')
    payload = tmp_path / 'payload'
    if kind == 'final-symlink':
        payload.symlink_to(target, target_is_directory=True)
    elif kind == 'file':
        payload.write_text('file', encoding='utf-8')
    config = tmp_path / 'claude.json'
    original = json.dumps({'mcpServers': {'qwen-cua-driver-rs': {'command': str(command)}}}).encode()
    config.write_bytes(original)
    result = _clean(config, payload)
    assert result.returncode == 0, result.stderr
    assert config.read_bytes() == original
    assert not list(tmp_path.glob('*.bak-*'))


# 【補足】payload の親ディレクトリにあるシンボリックリンク（alias）は辿って実体で比較する一方、
# command 内の `..` は文字列上で畳み込まず OS の解決順（先にリンク jump を辿ってから ..）に従うことを確認する。
# 文字列上で畳み込むと packages/server（所有物）と誤判定し、外部のサーバー設定を消してしまう。
def test_parent_symlink_is_traversed_but_dotdot_uses_original_path(tmp_path: Path) -> None:
    release = tmp_path / 'real/release'
    command = _executable(release / 'packages/server')
    alias = tmp_path / 'alias'
    alias.symlink_to(release, target_is_directory=True)
    outside = tmp_path / 'outside/nested'
    outside.mkdir(parents=True)
    (release / 'packages/jump').symlink_to(outside, target_is_directory=True)
    # Lexical collapse would wrongly resolve to the owned server. Native path
    # resolution follows jump before .., so it refers to the external server.
    # 字面上で畳み込む（lexical collapse）と、誤って所有しているサーバーに解決されてしまう。
    # OS のネイティブなパス解決は .. より先に jump を辿るので、外部のサーバーを指すことになる。
    foreign = _executable(tmp_path / 'outside/server')
    tricky = str(release / 'packages/jump/../server')
    config = tmp_path / 'claude.json'
    config.write_text(json.dumps({'mcpServers': {
        'owned': {'command': str(command)}, 'external-dotdot': {'command': tricky},
    }}))
    result = _clean(config, alias / 'packages')
    assert result.returncode == 0, result.stderr
    assert set(json.loads(config.read_text())['mcpServers']) == {'external-dotdot'}
    assert foreign.exists()


# 【補足】設定ファイルが壊れた JSON やオブジェクト以外（配列・null）の場合は、非 0 で失敗し、
# ファイルを書き換えずバックアップも作らないこと（後続の削除処理も止まる）。
@pytest.mark.parametrize('content', ['{', '[]', 'null'])
def test_invalid_config_fails_without_modification(tmp_path: Path, content: str) -> None:
    config = tmp_path / 'claude.json'
    config.write_text(content)
    result = _clean(config, tmp_path / 'payload')
    assert result.returncode != 0
    assert config.read_text() == content
    assert not list(tmp_path.glob('*.bak-*'))


# 【補足】判定には python3 が必要。PATH を空ディレクトリにして python3 が無い状況を作り、
# 設定ファイルが無ければ何もせず成功、あれば「python3 is required」で失敗し変更しないことを確認する。
def test_missing_python_refuses_existing_config_and_missing_config_is_noop(tmp_path: Path) -> None:
    config = tmp_path / 'claude.json'
    assert _clean(config, path=str(tmp_path)).returncode == 0
    config.write_text('{}')
    result = _clean(config, path=str(tmp_path))
    assert result.returncode != 0 and 'python3 is required' in result.stderr
    assert config.read_text() == '{}'


# 【補足】uninstall.sh の「どのディレクトリを削除対象（payload）にするか」を決める部分を切り出して実行し、
# OS・Rust 版インストールの有無（RUST_INSTALL_PRESENT）・データ消去指定（PURGE_DATA）の組み合わせごとに
# APP / LEGACY_APP / HOME / LEGACY_HOME の 4 枠に何が入るかを確認する。空文字はその木を削除しない意味。
# HOME_DIR はシンボリックリンク alias にしてあり、
#   - packages 指定時は親の alias を辿った実体パス（real/packages）に固定（freezing）される
#   - HOME 全体指定時は最後の要素がリンクなので alias のまま（rm はリンクだけを消し、実体は残す）
# となることも同時に見ている。切り出した計画部分に `rm ` が無いこと（実際には何も消さないこと）も確認する。
def test_exact_payload_selection_and_physical_parent_freezing(tmp_path: Path) -> None:
    # Execute only the production plan + its two helpers against explicit paths.
    # 本番の削除計画部分と、その 2 つの補助関数だけを、明示したパスに対して実行する。
    start = SOURCE.index('    # Select executable-bearing removals once;')
    plan = SOURCE[start:SOURCE.index('    # --- CLI symlink ---', start)]
    assert 'CLAUDE_JSON="$HOME/.claude.json"' in plan
    assert 'rm ' not in plan
    real = tmp_path / 'release'
    (real / 'packages').mkdir(parents=True)
    alias = tmp_path / 'alias'
    alias.symlink_to(real, target_is_directory=True)
    legacy = tmp_path / 'legacy'
    (legacy / 'packages').mkdir(parents=True)
    app = tmp_path / 'app'
    app.mkdir()
    legacy_app = tmp_path / 'legacy-app'
    legacy_app.mkdir()
    for os_name, marker, purge, expected in [
        ('Linux', '1', '0', ['', '', str(real / 'packages'), str(legacy / 'packages')]),
        ('Darwin', '0', '0', ['', str(legacy_app), '', str(legacy / 'packages')]),
        ('Darwin', '1', '1', [str(app), str(legacy_app), str(alias), str(legacy)]),
    ]:
        env = os.environ.copy()
        env.update(OS=os_name, RUST_INSTALL_PRESENT=marker, PURGE_DATA=purge,
                   HOME_DIR=str(alias), PACKAGES_DIR=str(alias / 'packages'),
                   LEGACY_HOME_DIR=str(legacy), APP_BUNDLE=str(app),
                   LEGACY_APP_BUNDLE=str(legacy_app))
        # The plan's fixed config path is replaced only in this extracted fixture.
        # 計画部分に固定で書かれた設定ファイルのパスは、この切り出したフィクスチャ内でだけ置き換える。
        fixture_plan = plan.replace('CLAUDE_JSON="$HOME/.claude.json"',
                                    'CLAUDE_JSON="$FIXTURE_CONFIG"')
        env['FIXTURE_CONFIG'] = str(tmp_path / 'absent-config')
        result = subprocess.run(['/bin/bash', '-c', 'set -euo pipefail\n' +
            _function('claude_release_config') + _function('prepare_payload_operand') +
            fixture_plan + '\nprintf "%s\\n" "$APP_PAYLOAD" "$LEGACY_APP_PAYLOAD" "$HOME_PAYLOAD" "$LEGACY_HOME_PAYLOAD"'],
            env=env, text=True, capture_output=True, check=False)
        assert result.returncode == 0, result.stderr
        assert result.stdout.splitlines() == expected
    assert real.exists() and app.exists()


# 【補足】スクリプト本文の静的検査。所有判定（claude_release_config）が CLI シンボリックリンク削除より前に
# 実行されること（判定に失敗したら何も消さずに止められるように）、`claude mcp remove` に頼らないこと、
# 削除が判定と同じオペランド変数で行われることを確認し、最後に `bash -n` で構文エラーが無いことを確かめる。
def test_runtime_order_and_bash_parseability() -> None:
    rust = SOURCE[:SOURCE.index('\nUSER_BIN_LINK=', SOURCE.index('    # --- Closing message ---'))]
    proof = rust.index('    claude_release_config "$APP_PAYLOAD"')
    assert proof < rust.index('    # --- CLI symlink ---')
    assert 'claude mcp remove' not in rust
    for operand in ('"$PAYLOAD"', '"$HOME_PAYLOAD"', '"$LEGACY_HOME_PAYLOAD"'):
        assert f'rm -rf -- {operand}' in rust
    result = subprocess.run(['/bin/bash', '-n', str(SCRIPT)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
