"""Unit tests for the zero-dependency repository secret scanner (`tools/check_secrets.py`).

All synthetic high-entropy test tokens are assembled dynamically at runtime via
string concatenation inside temporary directories so this test file itself never
contains literal secret-shaped strings.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCANNER_PATH = REPO_ROOT / "tools" / "check_secrets.py"


def _load_scanner_module():
    spec = importlib.util.spec_from_file_location("musebot_check_secrets", SCANNER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


SCANNER = _load_scanner_module()


def _run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-B", str(SCANNER_PATH), *args],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


class SecretScannerTests(unittest.TestCase):
    def test_full_repository_passes_zero_false_positives(self) -> None:
        proc = _run_cli("--repo", str(REPO_ROOT))
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"Expected clean repository scan, got stderr:\n{proc.stderr}",
        )
        self.assertIn("0 leaked secrets or forbidden files found", proc.stdout)

    def test_blocks_forbidden_filenames_and_allows_safe_templates(self) -> None:
        forbidden_rel_paths = (
            ".env",
            ".env.local",
            "companion/.env.production",
            "muse/.env-staging",
            "certs/vapid_private.pem",
            "companion/media.key",
            "signing/client.p12",
            "signing/client.pfx",
            "signing/release.jks",
            "signing/debug.keystore",
            "keys/id_rsa",
            "keys/id_ed25519_deploy",
            "muse.db",
            "knowledge.db",
            "knowledge.db-wal",
            "bookmarks.db-shm",
            "cache/local.sqlite",
            "cache/local.sqlite3",
            "muse-home/config.yaml",
            "data/state.json",
            "devices.json",
            "auth.json",
        )
        with tempfile.TemporaryDirectory(prefix="sec-scan-files-") as tmp:
            root = Path(tmp)
            for rel in forbidden_rel_paths:
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("SAFE_CONTENT=1\n", encoding="utf-8")

            proc = _run_cli("--paths", str(root))
            self.assertEqual(proc.returncode, 1, "Expected non-zero exit code for forbidden files")
            for rel in forbidden_rel_paths:
                self.assertIn(rel, proc.stderr, f"Expected {rel} to be flagged in stderr")

        allowed_rel_paths = (
            ".env.example",
            "muse/.env.example",
            "config/app.env.sample",
            "muse/.envrc",
            "muse/db.py",
            "ios/CompanionTests/Fixtures/settings-devices.json",
            "web/src/vite-env.d.ts",
        )
        with tempfile.TemporaryDirectory(prefix="sec-scan-safe-names-") as tmp:
            root = Path(tmp)
            for rel in allowed_rel_paths:
                target = root / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("# clean template\nOPENAI_API_KEY=\n", encoding="utf-8")

            proc = _run_cli("--paths", str(root))
            self.assertEqual(proc.returncode, 0, f"Unexpected failure on safe paths:\n{proc.stderr}")

    def test_blocks_dynamically_constructed_high_entropy_secrets_with_redaction(self) -> None:
        # Assemble every secret token dynamically so this source file remains 100% clean.
        openai_legacy = "sk-" + "9mK4pQr7vXz2nB8wY3tJ6dF1sG5cH0qL"
        openai_proj = "sk-" + "proj-" + "7vXz2nB8wY3tJ6dF1sG5cH0qL9mK4pQr"
        anthropic_key = "sk-ant-" + "api03-" + "8wY3tJ6dF1sG5cH0qL9mK4pQr7vXz2nB"
        google_key = "AIza" + "SyD9mK4pQr7vXz2nB8wY3tJ6dF1sG5cH0qL"
        aws_key = "AKIA" + "9MK4PQR7VXZ2NB8W"
        github_pat = "ghp_" + "9mK4pQr7vXz2nB8wY3tJ6dF1sG5cH0qL8xZ2"
        github_fg = "github_pat_" + "9mK4pQr7vXz2nB8wY3tJ6dF1sG5cH0qL_8xZ2nB"
        gitlab_pat = "glpat-" + "9mK4pQr7vXz2nB8wY3tJ6dF1"
        slack_bot = "xoxb-" + "847291635028-938471625039-9mK4pQr7vXz2nB8wY3tJ6dF1"
        tg_bot = "847291635:" + "AAH9mK4pQr7vXz2nB8wY3tJ6dF1sG5cK0qL"
        pem_header = "-----" + "BEGIN RSA PRIVATE KEY" + "-----"
        auth_url = "https://" + "svc_prod:K9mP4vX2qR7zL5nB@db.internal-prod.net:5432/app"

        payload_lines = [
            f"OPENAI_KEY = '{openai_legacy}'",
            f"OPENAI_PROJ = '{openai_proj}'",
            f"ANTHROPIC_KEY = '{anthropic_key}'",
            f"GOOGLE_KEY = '{google_key}'",
            f"AWS_ACCESS_KEY_ID = '{aws_key}'",
            f"GH_CLASSIC = '{github_pat}'",
            f"GH_FG = '{github_fg}'",
            f"GL_TOKEN = '{gitlab_pat}'",
            f"SLACK_TOKEN = '{slack_bot}'",
            f"TG_TOKEN = '{tg_bot}'",
            pem_header,
            f"DATABASE_URL = '{auth_url}'",
        ]

        expected_rules = {
            "openai-api-key",
            "openai-project-key",
            "anthropic-api-key",
            "google-api-key",
            "aws-access-key",
            "github-token",
            "github-fine-grained-pat",
            "gitlab-pat",
            "slack-token",
            "telegram-bot-token",
            "pem-private-key",
            "basic-auth-url",
        }

        with tempfile.TemporaryDirectory(prefix="sec-scan-leaks-") as tmp:
            leaky_file = Path(tmp) / "leaked_config.py"
            leaky_file.write_text("\n".join(payload_lines) + "\n", encoding="utf-8")

            proc = _run_cli("--paths", str(leaky_file))
            self.assertEqual(proc.returncode, 1, "Scanner CLI must exit 1 when secrets are detected")

            for rule_id in expected_rules:
                self.assertIn(f"[{rule_id}]", proc.stderr, f"Missing detection for rule {rule_id}")

            # Ensure raw secret tails are never echoed verbatim in error output.
            self.assertNotIn("9mK4pQr7vXz2nB8wY3tJ6dF1sG5cH0qL", proc.stderr)
            self.assertNotIn("K9mP4vX2qR7zL5nB", proc.stderr)

    def test_allows_safe_placeholders_and_skips_binary_files(self) -> None:
        safe_content = "\n".join([
            "OPENAI_API_KEY = 'sk-proj-test-placeholder-value-for-ci'",
            "ANTHROPIC_API_KEY = 'sk-ant-api03-dummy-key-for-unit-testing-only'",
            "AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'",
            "GITHUB_TOKEN = 'ghp_placeholderTokenForDocumentation12345'",
            "WEBHOOK = 'https://user:pass@example.com/hooks/demo'",
            "LOCAL_URL = 'http://alice:secret@127.0.0.1:8766/api'",
            "TEMPLATE_URL = 'postgresql://${DB_USER}:${DB_PASS}@db.prod.net:5432/app'",
        ]) + "\n"

        fake_binary_secret = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (
            "AIza" + "SyD9mK4pQr7vXz2nB8wY3tJ6dF1sG5cH0qL"
        ).encode("ascii")

        with tempfile.TemporaryDirectory(prefix="sec-scan-placeholders-") as tmp:
            root = Path(tmp)
            (root / "docs_sample.py").write_text(safe_content, encoding="utf-8")
            (root / "icon.png").write_bytes(fake_binary_secret)
            (root / "blob.bin").write_bytes(b"\x00\x01\x02" + fake_binary_secret)

            scanned, findings = SCANNER.scan_paths([root])
            self.assertEqual(scanned, 3)
            self.assertEqual(findings, [])

    def test_blocks_staged_secrets_and_forbidden_files_in_git_index(self) -> None:
        with tempfile.TemporaryDirectory(prefix="sec-scan-git-") as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=str(repo), check=True)
            (repo / "clean.py").write_text("VALUE = 'sk-test-placeholder'\n", encoding="utf-8")
            subprocess.run(["git", "add", "clean.py"], cwd=str(repo), check=True)

            ok_proc = _run_cli("--repo", str(repo))
            self.assertEqual(ok_proc.returncode, 0, ok_proc.stderr)

            (repo / ".env").write_text("FLAG=1\n", encoding="utf-8")
            leaked_token = "glpat-" + "7vXz2nB8wY3tJ6dF1sG5cH0q"
            (repo / "staged_leak.py").write_text(f"TOKEN = '{leaked_token}'\n", encoding="utf-8")
            subprocess.run(["git", "add", "-f", ".env", "staged_leak.py"], cwd=str(repo), check=True)

            bad_proc = _run_cli("--repo", str(repo))
            self.assertEqual(bad_proc.returncode, 1)
            self.assertIn("[forbidden-env-file]", bad_proc.stderr)
            self.assertIn("[gitlab-pat]", bad_proc.stderr)


if __name__ == "__main__":
    unittest.main()
