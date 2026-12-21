import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT))

from utils_admin.version_manager import VersionManager


class TestM0RuntimeAndBrandFacade(unittest.TestCase):
    def test_gitignore_ignores_runtime_and_allows_open_api_guide(self):
        content = (PROJECT_ROOT / ".gitignore").read_text(encoding="utf-8")
        lines = [line.strip() for line in content.splitlines()]
        self.assertIn("runtime/", lines)
        self.assertIn("docs/*", lines)
        self.assertIn("!docs/EchoCore_Open_API_Guide.md", lines)
        self.assertGreater(
            lines.index("!docs/EchoCore_Open_API_Guide.md"),
            lines.index("docs/*"),
            "!docs/EchoCore_Open_API_Guide.md 必须位于 docs/* 之后才会生效",
        )

    def test_manifest_json_valid_and_echocore_v4(self):
        raw = (PROJECT_ROOT / "manifest.json").read_text(encoding="utf-8")
        data = json.loads(raw)
        self.assertEqual(data.get("display_name"), "EchoCore")
        self.assertEqual(data.get("version"), "4.0.0")
        self.assertEqual(data.get("name"), "SillyTavern-GPT-SoVITS")
        self.assertTrue(data.get("description"))

    def test_release_version_consistency(self):
        version = json.loads((PROJECT_ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
        expected = {
            "admin/index.html": f'<p class="version">v{version}</p>',
            "frontend/js/daily_egg.js": f"PLUGIN_VERSION = '{version}'",
            "frontend/js/echocore_sdk.js": f"ECHOCORE_VERSION = '{version}'",
            "README.md": f"badge/version-{version}-",
            "README_EN.md": f"badge/version-{version}-",
            f"RELEASE_NOTES_V{version}.md": version,
        }
        for filename, token in expected.items():
            with self.subTest(path=filename):
                self.assertIn(token, (PROJECT_ROOT / filename).read_text(encoding="utf-8"))
        self.assertEqual(VersionManager.GITHUB_REPO, "haide-D/SillyTavern-EchoCore")

    def test_readmes_use_main_branch_and_echocore_v4_positioning(self):
        for filename in ("README.md", "README_EN.md"):
            text = (PROJECT_ROOT / filename).read_text(encoding="utf-8")
            self.assertNotIn("-b V3.0.0", text, f"{filename} 不应再锁定 -b V3.0.0 分支")
            self.assertIn(
                "git clone https://github.com/haide-D/SillyTavern-EchoCore.git",
                text,
                f"{filename} 应包含默认 main 分支克隆命令",
            )
            self.assertIn("main", text)
            self.assertIn("EchoCore_Open_API_Guide.md", text)
            self.assertNotIn("长期稳定维护阶段", text)
            self.assertNotIn("Maintenance Mode", text)

    def test_start_bat_on_demand_python_and_setup_runtime_auto(self):
        text = (PROJECT_ROOT / "start.bat").read_text(encoding="utf-8")
        self.assertIn("title EchoCore Backend Launcher", text)
        self.assertIn(r"runtime\python\python.exe", text)
        self.assertIn(r".venv\Scripts\python.exe", text)
        self.assertIn(
            'sys.version_info >= (3, 10)',
            text,
            "start.bat 必须通过 Python 自身校验版本 >= 3.10",
        )
        self.assertIn("WindowsApps", text, "start.bat 应跳过 Windows Store 空壳")
        self.assertIn('call "%~dp0setup_runtime.bat" --auto', text)
        self.assertIn("manager.py", text)

        # 验证查找顺序：runtime -> .venv -> system python -> setup_runtime.bat --auto
        pos_runtime = text.index('if exist "%RUNTIME_PYTHON%"')
        pos_venv = text.index('if exist "%VENV_PYTHON%"')
        pos_sys = text.index("sys.version_info >= (3, 10)")
        pos_auto = text.index('call "%~dp0setup_runtime.bat" --auto')
        self.assertTrue(pos_runtime < pos_venv < pos_sys < pos_auto)

    def test_setup_runtime_bat_supports_auto_mode_and_tsinghua_fallback(self):
        text = (PROJECT_ROOT / "setup_runtime.bat").read_text(encoding="utf-8")
        self.assertIn("--auto", text)
        self.assertIn("/auto", text)
        self.assertIn("AUTO_MODE", text)
        self.assertIn("https://pypi.tuna.tsinghua.edu.cn/simple", text)
        self.assertIn("import site", text)
        self.assertIn("3.10.11", text)
        self.assertNotIn("commit the 'runtime' folder", text)

    def test_start_sh_updated_title_and_python310_check(self):
        text = (PROJECT_ROOT / "start.sh").read_text(encoding="utf-8")
        self.assertIn("EchoCore 后端启动器", text)
        self.assertIn("sys.version_info >= (3, 10)", text)
        self.assertNotIn("\r\n", text, "start.sh 应保持 Unix LF 行尾")


class TestVersionManagerRuntimeProtection(unittest.TestCase):
    def test_git_pull_update_safely_untracks_data_and_runtime_cached(self):
        with tempfile.TemporaryDirectory() as tmp:
            git_info_dir = Path(tmp) / ".git" / "info"
            git_info_dir.mkdir(parents=True, exist_ok=True)
            vm = VersionManager(base_dir=tmp)

            recorded_cmds = []

            def fake_run(cmd, *args, **kwargs):
                recorded_cmds.append(cmd)
                res = MagicMock()
                res.returncode = 0
                res.stderr = ""
                if cmd[:2] == ["git", "rev-parse"]:
                    res.stdout = "main\n"
                elif cmd[:2] == ["git", "status"]:
                    res.stdout = ""
                elif cmd[:2] == ["git", "pull"]:
                    res.stdout = "Updating aab5d93..1234567\n 3 files changed\n"
                else:
                    res.stdout = ""
                return res

            with patch("utils_admin.version_manager.subprocess.run", side_effect=fake_run):
                result = vm.git_pull_update()

            self.assertTrue(result["success"])
            self.assertTrue(result.get("updated"))
            self.assertEqual(result.get("branch"), "main")
            self.assertIn(["git", "rm", "-r", "--cached", "data/"], recorded_cmds)
            self.assertIn(["git", "rm", "-r", "--cached", "runtime/"], recorded_cmds)

            # 必须在 git status / git pull 之前执行 runtime/ 清理与提交
            idx_rm_runtime = recorded_cmds.index(["git", "rm", "-r", "--cached", "runtime/"])
            idx_commit = next(
                i for i, cmd in enumerate(recorded_cmds) if cmd[:2] == ["git", "commit"]
            )
            idx_status = recorded_cmds.index(["git", "status", "--porcelain"])
            idx_pull = recorded_cmds.index(["git", "pull"])
            self.assertTrue(idx_rm_runtime < idx_commit < idx_status < idx_pull)

            # 确认本地 .git/info/exclude 已保护 runtime/ 与 data/，避免后续 stash -u 触碰工作区
            exclude_content = (git_info_dir / "exclude").read_text(encoding="utf-8")
            self.assertIn("runtime/", exclude_content)
            self.assertIn("data/", exclude_content)

    def test_untrack_ignored_paths_handles_already_untracked_or_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            vm = VersionManager(base_dir=tmp)
            recorded_cmds = []

            def fake_run(cmd, *args, **kwargs):
                recorded_cmds.append(cmd)
                if cmd == ["git", "rm", "-r", "--cached", "data/"]:
                    res = MagicMock()
                    res.returncode = 128
                    return res
                if cmd == ["git", "rm", "-r", "--cached", "runtime/"]:
                    res = MagicMock()
                    res.returncode = 0
                    return res
                res = MagicMock()
                res.returncode = 0
                return res

            with patch("utils_admin.version_manager.subprocess.run", side_effect=fake_run):
                cleaned = vm._untrack_ignored_paths()

            self.assertEqual(cleaned, ["runtime/"])
            commit_cmds = [cmd for cmd in recorded_cmds if cmd[:2] == ["git", "commit"]]
            self.assertEqual(len(commit_cmds), 1)
            self.assertIn("runtime/", commit_cmds[0][-1])

    def test_untrack_ignored_paths_skips_commit_when_nothing_cleaned(self):
        with tempfile.TemporaryDirectory() as tmp:
            vm = VersionManager(base_dir=tmp)
            recorded_cmds = []

            def fake_run(cmd, *args, **kwargs):
                recorded_cmds.append(cmd)
                if cmd == ["git", "rm", "-r", "--cached", "data/"]:
                    raise subprocess.TimeoutExpired(cmd=cmd, timeout=30)
                res = MagicMock()
                res.returncode = 128
                return res

            with patch("utils_admin.version_manager.subprocess.run", side_effect=fake_run):
                cleaned = vm._untrack_ignored_paths()

            self.assertEqual(cleaned, [])
            self.assertEqual(
                recorded_cmds,
                [
                    ["git", "rm", "-r", "--cached", "data/"],
                    ["git", "rm", "-r", "--cached", "runtime/"],
                ],
            )


if __name__ == "__main__":
    unittest.main()
