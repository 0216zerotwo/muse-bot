#!/usr/bin/env python3
"""Zero-dependency repository secret & forbidden-file scanner for Muse Bot.

Runs with the Python standard library only on Windows, macOS, and Linux.

Default mode scans all tracked files (`git ls-files`) plus staged index changes
(`git diff --cached --name-only --diff-filter=ACMR`) in the repository.
Pass `--paths <file_or_dir ...>` to scan explicit files or directories (used by
pre-commit checks and unit tests).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Iterable, Sequence

sys.dont_write_bytecode = True

DEFAULT_REPO_ROOT = Path(__file__).resolve().parents[1]

SKIP_WALK_DIRS = frozenset({
    ".git",
    "__pycache__",
    ".pytest_cache",
    "node_modules",
    ".venv",
    "venv",
    ".ci-validate-env",
})

BINARY_EXTENSIONS = frozenset({
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".icns",
    ".bmp",
    ".avif",
    ".heic",
    ".pdf",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".eot",
    ".zip",
    ".tar",
    ".gz",
    ".tgz",
    ".bz2",
    ".xz",
    ".7z",
    ".mp3",
    ".mp4",
    ".wav",
    ".ogg",
    ".webm",
    ".wasm",
    ".pyc",
    ".pyd",
    ".so",
    ".dll",
    ".exe",
    ".dylib",
    ".jar",
    ".apk",
    ".ipa",
    ".aab",
    ".class",
})

SAFE_TEMPLATE_SUFFIXES = (".example", ".sample", ".template")

FORBIDDEN_EXACT_BASENAMES = frozenset({
    ".env",
    ".env.lock",
    ".config.lock",
    "auth.json",
    "devices.json",
    "credentials.json",
    "client_secret.json",
    "keystore-password.txt",
    "media.key",
    "vapid_private.pem",
})

FORBIDDEN_KEY_EXTENSIONS = (
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
)

FORBIDDEN_DB_EXTENSIONS = (
    ".db",
    ".sqlite",
    ".sqlite3",
    ".db-journal",
    ".sqlite-journal",
    ".sqlite3-journal",
)

FORBIDDEN_DB_SUFFIXES = ("-wal", "-shm")

SSH_PRIVATE_KEY_NAME_RE = re.compile(
    r"^id_(?:rsa|ed25519|ecdsa|dsa)(?:$|[._-].*)",
    re.IGNORECASE,
)

NAMED_DB_SIDECAR_RE = re.compile(
    r"^(?:muse|state|projects|knowledge|bookmarks)\.db[-.].+$",
    re.IGNORECASE,
)

SECRET_RULES: tuple[tuple[str, str, re.Pattern[str]], ...] = (
    (
        "pem-private-key",
        "PEM private key block header",
        re.compile(r"-----[B]EGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----"),
    ),
    (
        "openai-project-key",
        "OpenAI project/service API key",
        re.compile(r"\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "anthropic-api-key",
        "Anthropic API key",
        re.compile(r"\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "openai-api-key",
        "OpenAI / sk-* API key",
        re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"),
    ),
    (
        "google-api-key",
        "Google API key",
        re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
    ),
    (
        "aws-access-key",
        "AWS access key ID",
        re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    ),
    (
        "github-token",
        "GitHub personal/server token",
        re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b"),
    ),
    (
        "github-fine-grained-pat",
        "GitHub fine-grained personal access token",
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{30,}\b"),
    ),
    (
        "gitlab-pat",
        "GitLab personal access token",
        re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "slack-token",
        "Slack API token",
        re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{20,}\b"),
    ),
    (
        "telegram-bot-token",
        "Telegram Bot API token",
        re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{35}\b"),
    ),
    (
        "basic-auth-url",
        "Hardcoded basic-auth credentials in URL",
        re.compile(
            r"\b(?:https?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|ftp)"
            r"://([^/\s:@\"'`<>]+):([^/\s@\"'`<>]+)@([^\s/\"'`<>]+)",
            re.IGNORECASE,
        ),
    ),
)

TOKEN_PLACEHOLDER_MARKERS: tuple[str, ...] = (
    "test",
    "dummy",
    "fake",
    "mock",
    "example",
    "sample",
    "placeholder",
    "redacted",
    "12345",
    "abcdefghi",
    "xxxx",
    "000000",
    "changeme",
    "replace_me",
    "your_",
    "your-",
)

DOC_OR_TEST_LINE_MARKERS: tuple[str, ...] = (
    "dummy",
    "fake",
    "mock",
    "example",
    "placeholder",
    "12345",
    "xxxx",
    "redacted",
)

SAFE_BASIC_AUTH_PAIRS = frozenset({
    ("user", "pass"),
    ("user", "password"),
    ("username", "password"),
    ("admin", "admin"),
    ("admin", "password"),
    ("postgres", "postgres"),
    ("root", "root"),
    ("demo", "demo"),
})

REPEATED_CHAR_RE = re.compile(r"(.)\1{5,}")


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    rule_id: str
    description: str
    preview: str


def _normalize_rel_path(rel_path: str) -> str:
    normalized = rel_path.replace("\\", "/").strip()
    while normalized.startswith("./"):
        normalized = normalized[2:]
    return normalized


def _redact_secret(raw: str) -> str:
    if len(raw) <= 10:
        return "<redacted>"
    return f"{raw[:6]}...{raw[-3:]}"


def _is_doc_or_test_file(rel_path: str) -> bool:
    norm = _normalize_rel_path(rel_path).lower()
    parts = norm.split("/")
    base = parts[-1]
    if base.endswith((".md", ".mdx", ".rst", ".txt")):
        return True
    if any(seg in ("tests", "test", "__tests__", "fixtures") for seg in parts[:-1]):
        return True
    if base.startswith("test_") or ".test." in base or ".spec." in base:
        return True
    return False


def check_forbidden_path(rel_path: str) -> tuple[str, str] | None:
    """Return `(rule_id, reason)` if `rel_path` is a forbidden secret/runtime file."""
    norm = _normalize_rel_path(rel_path)
    if not norm or norm.endswith("/"):
        return None
    parts = norm.split("/")
    lower_parts = [p.lower() for p in parts]
    base = lower_parts[-1]

    if any(seg in ("muse-home", "hermes-home") for seg in lower_parts[:-1]):
        return ("forbidden-runtime-dir", "Runtime home directory file must never be committed")
    if len(lower_parts) >= 2 and lower_parts[0] in ("data", "vault"):
        return ("forbidden-runtime-dir", f"Top-level '{lower_parts[0]}/' runtime data must never be committed")
    if len(lower_parts) >= 2 and lower_parts[0] == "android" and lower_parts[1] == "signing":
        return ("forbidden-signing-dir", "Android signing directory must never be committed")

    if base.endswith(SAFE_TEMPLATE_SUFFIXES):
        return None

    if (
        base == ".env"
        or base.startswith((".env.", ".env-", ".env_"))
        or base.endswith(".env")
    ):
        return ("forbidden-env-file", "Environment secret file (.env*) must never be committed")

    if base in FORBIDDEN_EXACT_BASENAMES:
        return ("forbidden-credential-file", f"Sensitive file '{parts[-1]}' must never be committed")

    if base.endswith(FORBIDDEN_KEY_EXTENSIONS) or SSH_PRIVATE_KEY_NAME_RE.match(base):
        return ("forbidden-key-file", f"Private key or certificate file '{parts[-1]}' must never be committed")

    if (
        base.endswith(FORBIDDEN_DB_EXTENSIONS)
        or base.endswith(FORBIDDEN_DB_SUFFIXES)
        or NAMED_DB_SIDECAR_RE.match(base)
    ):
        return ("forbidden-db-file", f"Runtime database file '{parts[-1]}' must never be committed")

    return None


def _is_safe_placeholder(
    rule_id: str,
    matched: str,
    line: str,
    rel_path: str,
    match_obj: re.Match[str],
) -> bool:
    if "check-secrets: allow-placeholder" in line:
        return True

    if rule_id == "pem-private-key":
        return False

    lower_match = matched.lower()

    if rule_id == "basic-auth-url":
        user, password, host = match_obj.group(1), match_obj.group(2), match_obj.group(3)
        if any(ch in user or ch in password for ch in ("$", "{", "}", "%", "<", ">", "*")):
            return True
        if (user.lower(), password.lower()) in SAFE_BASIC_AUTH_PAIRS:
            return True
        host_only = host.split(":", 1)[0].lower().strip("[]")
        if (
            host_only in ("localhost", "127.0.0.1", "::1", "0.0.0.0", "host", "hostname")
            or host_only in ("example.com", "example.org", "example.net")
            or host_only.endswith((".example", ".invalid", ".test", ".localhost", ".example.com", ".example.org"))
        ):
            return True
        if any(marker in lower_match for marker in TOKEN_PLACEHOLDER_MARKERS):
            return True
        if _is_doc_or_test_file(rel_path):
            lower_line = line.lower()
            if any(marker in lower_line for marker in ("test", *DOC_OR_TEST_LINE_MARKERS)):
                return True
        return False

    if any(marker in lower_match for marker in TOKEN_PLACEHOLDER_MARKERS):
        return True

    # Strip known prefixes before checking for low-entropy repeated filler characters.
    tail = re.sub(r"^(?:sk-(?:proj-|svcacct-|admin-|ant-(?:api\d{2}-)?)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|\d{8,10}:)", "", matched)
    if REPEATED_CHAR_RE.search(tail):
        return True

    if _is_doc_or_test_file(rel_path):
        lower_line = line.lower()
        if any(marker in lower_line for marker in DOC_OR_TEST_LINE_MARKERS):
            return True

    return False


def _is_binary_file(path: Path, raw_bytes: bytes) -> bool:
    ext = path.suffix.lower()
    if ext in BINARY_EXTENSIONS:
        return True
    if b"\x00" in raw_bytes[:8192]:
        return True
    return False


def scan_bytes(rel_path: str, raw_bytes: bytes) -> list[Finding]:
    """Scan a single file's path and raw content bytes for forbidden names or leaked secrets."""
    findings: list[Finding] = []
    norm_rel = _normalize_rel_path(rel_path)

    path_violation = check_forbidden_path(norm_rel)
    if path_violation is not None:
        rule_id, reason = path_violation
        findings.append(
            Finding(
                path=norm_rel,
                line=0,
                rule_id=rule_id,
                description=reason,
                preview=norm_rel,
            )
        )
        return findings

    if _is_binary_file(Path(norm_rel), raw_bytes):
        return findings

    text = raw_bytes.decode("utf-8", errors="replace")
    for line_no, line in enumerate(text.splitlines(), start=1):
        if not line or len(line) > 16384:
            # Guard against minified multi-hundred-KB single-line bundles stalling regex backtracking;
            # slice long lines into overlapping windows so real tokens are still caught instantly.
            segments = (
                [line[i : i + 4096] for i in range(0, len(line), 3900)]
                if line
                else []
            )
        else:
            segments = [line]

        seen_spans: set[tuple[str, str]] = set()
        for segment in segments:
            for rule_id, desc, pattern in SECRET_RULES:
                for match in pattern.finditer(segment):
                    matched = match.group(0)
                    dedup_key = (rule_id, matched)
                    if dedup_key in seen_spans:
                        continue
                    seen_spans.add(dedup_key)
                    if _is_safe_placeholder(rule_id, matched, segment, norm_rel, match):
                        continue
                    findings.append(
                        Finding(
                            path=norm_rel,
                            line=line_no,
                            rule_id=rule_id,
                            description=desc,
                            preview=_redact_secret(matched),
                        )
                    )
    return findings


def _git_candidate_paths(repo_root: Path) -> list[str]:
    tracked = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=str(repo_root),
        capture_output=True,
        check=True,
    ).stdout.decode("utf-8", errors="replace")

    staged = subprocess.run(
        ["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
        cwd=str(repo_root),
        capture_output=True,
        check=True,
    ).stdout.decode("utf-8", errors="replace")

    seen: set[str] = set()
    ordered: list[str] = []
    for raw in tracked.split("\0") + staged.split("\0"):
        rel = _normalize_rel_path(raw)
        if rel and rel not in seen:
            seen.add(rel)
            ordered.append(rel)
    return ordered


def _read_git_staged_bytes(repo_root: Path, rel_path: str) -> bytes | None:
    proc = subprocess.run(
        ["git", "show", f":{rel_path}"],
        cwd=str(repo_root),
        capture_output=True,
        check=False,
    )
    if proc.returncode == 0:
        return proc.stdout
    return None


def scan_repository(repo_root: Path = DEFAULT_REPO_ROOT) -> tuple[int, list[Finding]]:
    """Scan all tracked and staged files in `repo_root`. Returns `(scanned_count, findings)`."""
    candidates = _git_candidate_paths(repo_root)
    findings: list[Finding] = []
    scanned = 0

    for rel in candidates:
        full = repo_root / rel
        if full.is_file():
            raw = full.read_bytes()
        else:
            staged_bytes = _read_git_staged_bytes(repo_root, rel)
            if staged_bytes is None:
                # File was deleted in working tree and is not staged as ACMR.
                continue
            raw = staged_bytes
        scanned += 1
        findings.extend(scan_bytes(rel, raw))
    return scanned, findings


def _iter_explicit_targets(targets: Iterable[Path], repo_root: Path | None) -> Iterable[tuple[str, Path]]:
    resolved_repo = repo_root.resolve() if repo_root is not None else None
    for raw_target in targets:
        target = raw_target.resolve()
        if target.is_file():
            rel: str | None = None
            if resolved_repo is not None:
                try:
                    rel = target.relative_to(resolved_repo).as_posix()
                except ValueError:
                    rel = None
            yield (rel or target.name), target
        elif target.is_dir():
            for root, dirs, files in os.walk(target):
                dirs[:] = sorted(d for d in dirs if d not in SKIP_WALK_DIRS)
                root_path = Path(root)
                for fname in sorted(files):
                    fpath = root_path / fname
                    rel_dir = fpath.relative_to(target).as_posix()
                    yield rel_dir, fpath
        else:
            # Non-existent explicit path: check filename rules by relative path string anyway.
            yield _normalize_rel_path(str(raw_target)), target


def scan_paths(paths: Sequence[str | Path], repo_root: Path | None = None) -> tuple[int, list[Finding]]:
    """Scan explicit file or directory paths. Returns `(scanned_count, findings)`."""
    findings: list[Finding] = []
    scanned = 0
    for rel_label, full_path in _iter_explicit_targets([Path(p) for p in paths], repo_root):
        scanned += 1
        raw = full_path.read_bytes() if full_path.is_file() else b""
        findings.extend(scan_bytes(rel_label, raw))
    return scanned, findings


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Scan Muse Bot repository or explicit paths for leaked secrets and forbidden files."
    )
    parser.add_argument(
        "--repo",
        default=str(DEFAULT_REPO_ROOT),
        help="Git repository root to scan when --paths is not specified.",
    )
    parser.add_argument(
        "--paths",
        nargs="+",
        help="Explicit files or directories to scan instead of running git ls-files.",
    )
    parser.add_argument(
        "--quiet",
        "-q",
        action="store_true",
        help="Suppress success summary output.",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    repo_root = Path(args.repo).resolve()
    if args.paths:
        scanned, findings = scan_paths(args.paths, repo_root=repo_root)
    else:
        scanned, findings = scan_repository(repo_root)

    if findings:
        print(
            f"[FAIL] Secret / forbidden-file scan detected {len(findings)} issue(s) across {scanned} scanned file(s):",
            file=sys.stderr,
        )
        for item in findings:
            loc = f"{item.path}:{item.line}" if item.line > 0 else item.path
            print(
                f"  - {loc} [{item.rule_id}] {item.description} ({item.preview})",
                file=sys.stderr,
            )
        return 1

    if not args.quiet:
        print(f"OK: scanned {scanned} files, 0 leaked secrets or forbidden files found.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
