# 【補足】このファイルの役割: terminal-bench（`tb run`）に Qwen Code をエージェントとして組み込むアダプター。
# terminal-bench.test.ts が `--agent-import-path integration-tests.terminal-bench.qwen_code:QwenCodeAgent`
# で読み込む。AbstractInstalledAgent（「コンテナにインストールして使うエージェント」の基底クラス）を継承し、
#   1. _install_agent_script_path: コンテナ内で実行するセットアップ（qwen-code-setup.sh.j2: nvm + npm で qwen-code を導入）
#   2. _env: コンテナ内の qwen に渡す環境変数（OpenAI 互換 API のキー・モデル・URL）
#   3. _run_agent_commands: タスク文を渡して qwen を非対話（--prompt）＋ -y（YOLO: ツール確認なし）で実行するコマンド
# の 3 点を terminal-bench に提供する。
import os
import shlex

from terminal_bench.agents.installed_agents.abstract_installed_agent import (
    AbstractInstalledAgent,
)
from terminal_bench.terminal.models import TerminalCommand


class QwenCodeAgent(AbstractInstalledAgent):
    @staticmethod
    def name() -> str:
        return "Qwen Code"

    # 【補足】model_name は `tb run --model` で渡される。version などは --agent-kwarg で kwargs に入る。
    def __init__(self, model_name: str | None = None, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._model_name = model_name
        self._version = kwargs.get("version", "latest")
        
        # Configurable API settings through agent_kwargs
        # agent_kwargs で指定できる API 設定。
        self._api_key = kwargs.get("api_key")
        self._base_url = kwargs.get("base_url")

    # 【補足】@property なので self._env と属性のように参照される（基底クラスがコンテナ起動時に読む【推測】）。
    # 優先順位はいずれも「agent_kwargs（またはモデル引数）→ 実行環境の環境変数 → 既定値」。
    @property
    def _env(self) -> dict[str, str]:
        env = {}
        
        # API Key - prefer agent_kwargs over environment variables
        # API キーは環境変数より agent_kwargs の指定を優先する。
        if self._api_key:
            env["OPENAI_API_KEY"] = self._api_key
        elif "OPENAI_API_KEY" in os.environ:
            env["OPENAI_API_KEY"] = os.environ["OPENAI_API_KEY"]
        else:
            raise ValueError(
                "OPENAI_API_KEY must be provided either via environment variable "
                "or --agent-kwarg api_key=your_key"
            )
        
        # Model - use model_name parameter or fallback
        # モデルには model_name パラメーターを使い、未指定なら代替値を使う。
        if self._model_name:
            env["OPENAI_MODEL"] = self._model_name
        elif "OPENAI_MODEL" in os.environ:
            env["OPENAI_MODEL"] = os.environ["OPENAI_MODEL"]
        else:
            env["OPENAI_MODEL"] = "qwen3-coder-plus"
        
        # Base URL - prefer agent_kwargs over environment variables  
        # ベース URL は環境変数より agent_kwargs の指定を優先する。
        if self._base_url:
            env["OPENAI_BASE_URL"] = self._base_url
        elif "OPENAI_BASE_URL" in os.environ:
            env["OPENAI_BASE_URL"] = os.environ["OPENAI_BASE_URL"]
        else:
            env["OPENAI_BASE_URL"] = "https://dashscope.aliyuncs.com/compatible-mode/v1"
        
        return env

    # 【補足】Jinja2 テンプレート（.j2）から、{{ version }} を埋め込んだインストールスクリプトのパスを得る。
    @property
    def _install_agent_script_path(self) -> os.PathLike:
        return self._get_templated_script_path("qwen-code-setup.sh.j2")

    def _run_agent_commands(self, task_description: str) -> list[TerminalCommand]:
        # 【補足】shlex.quote でシェル用にクォートし、タスク文に空白や記号があってもコマンドが壊れないようにする。
        # max_timeout_sec=inf でコマンド自体のタイムアウトは無し（全体のタイムアウトは terminal-bench 側の設定に従う）。
        escaped_description = shlex.quote(task_description)
        return [
            TerminalCommand(
                command=f"qwen -y --prompt {escaped_description}",
                max_timeout_sec=float("inf"),
                block=True,
                append_enter=True
            )
        ]