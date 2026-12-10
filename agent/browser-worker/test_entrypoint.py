import ast
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import unittest


ROOT = Path(__file__).resolve().parent


class EntrypointTests(unittest.TestCase):
    def test_bash_syntax_without_sourcing_or_running_services(self):
        candidates = [Path(os.environ.get("ProgramFiles", "C:/Program Files")) /
                      "Git/bin/bash.exe", shutil.which("bash")]
        failures = []
        for candidate in candidates:
            if candidate and Path(candidate).is_file():
                result = subprocess.run([str(candidate), "-n", str(ROOT / "entrypoint.sh")],
                                        capture_output=True, timeout=10)
                if result.returncode == 0:
                    return
                failures.append(result.stderr.decode(errors="replace"))
        if failures:
            self.fail("Bash syntax check failed: " + "; ".join(failures))
        self.skipTest("No Bash available; entrypoint was not executed")

    def test_pinned_drivers_and_child_supervision(self):
        source = (ROOT / "entrypoint.sh").read_text(encoding="utf-8")
        for expected in [
            "chromium|chrome) driver=(/usr/bin/chromedriver --port=4444 --allowed-ips= --allowed-origins=http://localhost:4444)",
            "edge) driver=(/usr/bin/msedgedriver --port=4444 --allowed-ips=)",
            "firefox) driver=(/usr/local/bin/geckodriver --host 0.0.0.0 --port 4444",
            "--allow-hosts localhost 127.0.0.1 '[::1]'", "trap cleanup EXIT",
            "trap 'exit 143' TERM", "set -m", 'if ! kill -0 "$pid" 2>/dev/null; then',
            'kill -TERM -- "-$pid"', 'kill -KILL -- "-$pid"',
            'wait "$pid"', 'Xvfb :99 -screen 0 "${desktop_size}x24" -nolisten tcp',
            "timeout 2s xdpyinfo -display :99", "openbox --sm-disable",
            "python3 /opt/browser-worker/desktop.py", "export DISPLAY=:99",
        ]:
            self.assertIn(expected, source)
        self.assertNotIn("eval ", source)
        self.assertNotIn("--no-sandbox", source)
        self.assertNotIn("mktemp", source)

    def test_chromedriver_uses_one_explicit_origin_without_wildcards(self):
        source = (ROOT / "entrypoint.sh").read_text(encoding="utf-8")
        arguments = shlex.split(re.search(r"chromium\|chrome\) driver=\(([^)]*)\)", source).group(1))
        self.assertEqual(arguments, ["/usr/bin/chromedriver", "--port=4444", "--allowed-ips=",
                                     "--allowed-origins=http://localhost:4444"])
        self.assertEqual(source.count("--allowed-origins="), 1)

    def test_chromium_image_is_non_root_and_contains_desktop_dependencies(self):
        source = (ROOT / "Dockerfile").read_text(encoding="utf-8")
        for expected in ["chromium chromium-driver", "xvfb x11-utils openbox ffmpeg xdotool python3",
                         "USER 1200:1201", "EXPOSE 4444 9000", "DISPLAY=:99",
                         "RDF_BROWSER_NAME=chromium"]:
            self.assertIn(expected, source)
        self.assertNotIn("--no-sandbox", source)
        self.assertNotIn("setcap", source)

    def test_both_images_share_runnable_startup_contract(self):
        entrypoint = (ROOT / "entrypoint.sh").read_text(encoding="utf-8")
        service_path = re.search(r"^python3 (\S+) &$", entrypoint, re.MULTILINE).group(1)
        modules = {"desktop.py", "input.py", "video.py"}
        for name in list(modules):
            tree = ast.parse((ROOT / name).read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and (ROOT / f"{node.module}.py").is_file():
                    modules.add(f"{node.module}.py")
        for filename, engine in [("Dockerfile", "chromium"), ("Dockerfile.firefox", "firefox")]:
            with self.subTest(image=filename):
                source = (ROOT / filename).read_text(encoding="utf-8")
                lines = source.replace("\\\n", " ").splitlines()
                install = next(line for line in lines if "apt-get install" in line)
                for dependency in ["bash", "xvfb", "x11-utils", "openbox", "ffmpeg", "xdotool", "python3"]:
                    self.assertIn(dependency, shlex.split(install))
                copies = {}
                for line in lines:
                    if line.startswith("COPY "):
                        _, mode, *patterns, destination = shlex.split(line)
                        self.assertTrue(mode.startswith("--chmod="))
                        for pattern in patterns:
                            for path in ROOT.glob(pattern):
                                target = destination + path.name if destination.endswith("/") else destination
                                copies[target] = (path.name, int(mode.split("=")[1], 8))
                arguments = json.loads(next(line.removeprefix("ENTRYPOINT ") for line in lines
                                            if line.startswith("ENTRYPOINT ")))
                self.assertEqual(arguments, ["/bin/bash", "/opt/browser-worker/entrypoint.sh"])
                self.assertEqual(copies[arguments[1]], ("entrypoint.sh", 0o555))
                self.assertEqual(copies[service_path], ("desktop.py", 0o444))
                for module in modules:
                    self.assertEqual(copies[f"/opt/browser-worker/{module}"], (module, 0o444))
                self.assertIn("RUN chmod 0555 /opt/browser-worker", lines)
                self.assertIn("USER 1200:1201", lines)
                self.assertIn("EXPOSE 4444 9000", lines)
                self.assertIn("--uid 1200 --gid 1201", source)
                self.assertIn("--gid 1201 browser", source)
                self.assertIn(f"RDF_BROWSER_NAME={engine}", source)
                self.assertIn("DISPLAY=:99", source)
                self.assertNotIn("--no-sandbox", source)
                self.assertNotIn("setcap", source)


if __name__ == "__main__":
    unittest.main()
