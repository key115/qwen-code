"""Compatibility lock for the released 0.12.6 Python package surface."""
# （上の docstring の訳）リリース済み 0.12.6 版 Python パッケージの公開 API を固定する互換性ロック。
# 【補足】このファイルの役割: Python SDK（src/cua_driver/）の公開 API が、過去にリリースした版から
# 壊れていないかを検査する。期待値は packages/cua-driver/compat-fixtures/python-package.json に保存されている。
# ソースを import して実行するのではなく、ast（Python の抽象構文木）でソースを解析してシグネチャを文字列化し、
# fixture と比較する。import しないので、ネイティブライブラリが無い環境でも検査できる。
# 利用者のコードが依存している関数名や引数を誤って変更・削除すると、このテストが失敗する。

from __future__ import annotations

import ast
import json
from pathlib import Path


# 【補足】PACKAGE_ROOT は packages/cua-driver/python、FIXTURE はその親にある互換性 fixture（期待値の JSON）。
PACKAGE_ROOT = Path(__file__).parents[1]
FIXTURE = (
    PACKAGE_ROOT.parent / "compat-fixtures" / "python-package.json"
)


# 【補足】ソースファイルを読み込み、構文木（ast.Module）に変換する。
def _module(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"))


# 【補足】関数定義ノードから `async name(a: int, b = 1, *, c, **kw) -> T` 形式のシグネチャ文字列を再構成する。
# 手順:
#   1. 位置専用引数＋通常引数を並べ、デフォルト値を末尾側に揃えて対応付ける（デフォルトは後ろの引数にしか付かないため）
#   2. 型注釈とデフォルト値を ast.unparse でソース文字列に戻して付加する
#   3. 可変長引数 `*args`、または（無ければ）キーワード専用引数の区切り `*` を入れる
#   4. キーワード専用引数、`**kwargs`、戻り値の型注釈を付ける
def _signature(node: ast.FunctionDef | ast.AsyncFunctionDef) -> str:
    arguments = node.args
    positional = [*arguments.posonlyargs, *arguments.args]
    defaults = [None] * (len(positional) - len(arguments.defaults)) + list(
        arguments.defaults
    )
    rendered = []
    for argument, default in zip(positional, defaults):
        value = argument.arg
        if argument.annotation is not None:
            value += f": {ast.unparse(argument.annotation)}"
        if default is not None:
            value += f" = {ast.unparse(default)}"
        rendered.append(value)

    if arguments.vararg is not None:
        rendered.append(f"*{arguments.vararg.arg}")
    elif arguments.kwonlyargs:
        rendered.append("*")
    for argument, default in zip(arguments.kwonlyargs, arguments.kw_defaults):
        value = argument.arg
        if argument.annotation is not None:
            value += f": {ast.unparse(argument.annotation)}"
        if default is not None:
            value += f" = {ast.unparse(default)}"
        rendered.append(value)
    if arguments.kwarg is not None:
        rendered.append(f"**{arguments.kwarg.arg}")

    prefix = "async " if isinstance(node, ast.AsyncFunctionDef) else ""
    result = f"{prefix}{node.name}({', '.join(rendered)})"
    if node.returns is not None:
        result += f" -> {ast.unparse(node.returns)}"
    return result


# 【補足】モジュール直下で定義された関数を {関数名: ノード} の辞書にする（クラス内のメソッドは含まない）。
def _functions(module: ast.Module) -> dict[str, ast.FunctionDef | ast.AsyncFunctionDef]:
    return {
        node.name: node
        for node in module.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
    }


# 【補足】検証内容:
#   - __init__.py の `__all__`（公開名の一覧）が、リリース済みの公開名をすべて含む（追加は可、削除は不可なので `<=`）
#   - SDK 生成関数（_connect_python_sdk / _create_python_sdk）と wrapper.py の関数のシグネチャが完全一致
#   - _native.py の CuaDriver クラスの公開メソッド（`_` で始まらないもの）が、リリース済みのものをすべて含む
def test_released_python_exports_and_signatures_remain_available() -> None:
    expected = json.loads(FIXTURE.read_text(encoding="utf-8"))
    package_module = _module(PACKAGE_ROOT / "src" / "cua_driver" / "__init__.py")
    wrapper_module = _module(PACKAGE_ROOT / "src" / "cua_driver" / "wrapper.py")
    native_module = _module(PACKAGE_ROOT / "src" / "cua_driver" / "_native.py")

    all_assignment = next(
        node
        for node in package_module.body
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Name) and target.id == "__all__"
            for target in node.targets
        )
    )
    actual_exports = {
        element.value
        for element in all_assignment.value.elts
        if isinstance(element, ast.Constant) and isinstance(element.value, str)
    }
    assert set(expected["package_root_exports"]) <= actual_exports

    package_functions = _functions(package_module)
    package_signatures = {
        _signature(package_functions["_connect_python_sdk"]),
        _signature(package_functions["_create_python_sdk"]),
    }
    assert set(expected["package_constructor_signatures"]) == package_signatures

    wrapper_functions = _functions(wrapper_module)
    wrapper_signatures = {
        _signature(wrapper_functions["get_binary_path"]),
        _signature(wrapper_functions["run_cua_driver"]),
    }
    assert set(expected["wrapper_signatures"]) == wrapper_signatures

    driver_class = next(
        node
        for node in native_module.body
        if isinstance(node, ast.ClassDef) and node.name == "CuaDriver"
    )
    actual_methods = {
        _signature(node)
        for node in driver_class.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and not node.name.startswith("_")
    }
    assert set(expected["cua_driver_methods"]) <= actual_methods
