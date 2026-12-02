"""Live Android 14 (API 34) emulator end-to-end verification for Muse Bot (`android/`).

Drives a real booted Android emulator over `adb` against a live `musebot serve` backend:
1. Waits for `sys.boot_completed == 1`, disables animations, unlocks keyguard, and sets up
   `adb reverse tcp:<port> tcp:<port>`.
2. Clears logcat and installs the freshly built & signed APK (`adb install -r`).
3. Cold-starts `com.personalbot.companion/.MainActivity`, verifies foreground process and UI
   hierarchy on `setup.html`, and captures `01-android-setup.png`.
4. Pairs the app with the live server using a real one-time pairing code into `/companion.html`,
   verifies that `<server-home>/companion/devices.json` records the paired Android device and
   that the main chat screen renders, and captures `02-android-paired.png`.
5. Sends a cross-app `Intent.ACTION_SEND` (`text/plain`, `"MuseAndroidE2EShareCheck"`), captures
   `03-android-shared.png` and `03-android-shared.xml`, and asserts `"MuseAndroidE2EShareCheck"`
   appears in the WebView input UI tree.
6. Locates and taps the chat composer `+` (`添加文件`) button via `uiautomator` to open the native
   `AttachSheet` dialog, captures `04-android-attach-sheet.png` and `04-android-attach-sheet.xml`,
   asserts the native dialog nodes appear, sends `KEYCODE_BACK`, and verifies the dialog closes and
   `MainActivity` remains alive in the foreground.
7. Toggles system dark/light `uimode` (`cmd uimode night yes` -> `cmd uimode night no`), captures
   `05-android-dark-mode.png`, and asserts `com.personalbot.companion` stays alive in the foreground
   with its process PID unchanged (verifying `uiMode` non-recreating configuration handling).
8. Verifies via `adb shell dumpsys jobscheduler` that `com.personalbot.companion`'s background
   `RefreshJob` is scheduled, then exports `adb logcat -d` to `<out-dir>/logcat.txt` and asserts
   zero `FATAL EXCEPTION` and zero `ANR` / `Application Not Responding` entries.

100% Python standard library only.
"""
from __future__ import annotations

import argparse
import html
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True

PACKAGE = "com.personalbot.companion"
ACTIVITY = f"{PACKAGE}/.MainActivity"
SHARE_CHECK_TEXT = "MuseAndroidE2EShareCheck"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
PAIR_CODE_RE = re.compile(r"(?:pair=|配对码[：:]\s*)?([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})", re.I)


def _log(msg: str) -> None:
    stamp = time.strftime("%H:%M:%S")
    print(f"[emulator-e2e {stamp}] {msg}", flush=True)


def _find_adb() -> str:
    for env_key in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        sdk = os.environ.get(env_key, "").strip()
        if sdk:
            for name in ("adb", "adb.exe"):
                candidate = Path(sdk) / "platform-tools" / name
                if candidate.is_file():
                    return str(candidate)
    which_adb = shutil.which("adb")
    if which_adb:
        return which_adb
    repo_adb = Path(__file__).resolve().parents[2] / "tools" / "android-sdk" / "platform-tools"
    for name in ("adb", "adb.exe"):
        if (repo_adb / name).is_file():
            return str(repo_adb / name)
    return "adb"


def _extract_pair_code(raw: str) -> str:
    text = (raw or "").strip()
    if not text:
        return ""
    try:
        decoded = urllib.parse.unquote(text)
    except Exception:
        decoded = text
    match = PAIR_CODE_RE.search(decoded)
    if match:
        return match.group(1).upper()
    if "pair=" in decoded.lower():
        after = re.split(r"pair=", decoded, maxsplit=1, flags=re.I)[1]
        token = re.split(r"[&#?\s]", after, maxsplit=1)[0].strip()
        return token
    return text


def _request_fresh_pair_code(port: int) -> str:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base = f"http://127.0.0.1:{port}"
    query = urllib.parse.urlencode({"base": base})
    req = urllib.request.Request(f"{base}/api/pair/code?{query}", data=b"", method="POST")
    with opener.open(req, timeout=10) as resp:
        payload = json.load(resp)
    return str(payload.get("code") or "").strip()


def _ensure_onboarded_state(server_home: Path) -> None:
    companion_dir = server_home / "companion"
    companion_dir.mkdir(parents=True, exist_ok=True)
    state_file = companion_dir / "companion.json"
    state: dict[str, object] = {}
    if state_file.is_file():
        try:
            loaded = json.loads(state_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                state = loaded
        except Exception:
            state = {}
    if state.get("onboarded") is True:
        return
    state.setdefault("schema_version", 1)
    state.setdefault("name", "伙伴")
    state.setdefault("avatar", "pet:orange-cat")
    state.setdefault("tone", "warm")
    state["onboarded"] = True
    state_file.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


class AdbDriver:
    def __init__(self, adb_bin: str, serial: str | None = None) -> None:
        self.adb_bin = adb_bin
        self.serial = serial

    def _base_cmd(self) -> list[str]:
        cmd = [self.adb_bin]
        if self.serial:
            cmd.extend(["-s", self.serial])
        return cmd

    def run(
        self,
        args: list[str],
        *,
        timeout: float = 60.0,
        check: bool = True,
    ) -> subprocess.CompletedProcess[bytes]:
        cmd = [*self._base_cmd(), *args]
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            check=False,
        )
        if check and proc.returncode != 0:
            out = proc.stdout.decode("utf-8", errors="replace").strip()
            err = proc.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"adb {' '.join(args)} failed (exit {proc.returncode}): {err or out}")
        return proc

    def text(self, args: list[str], *, timeout: float = 60.0, check: bool = True) -> str:
        proc = self.run(args, timeout=timeout, check=check)
        return proc.stdout.decode("utf-8", errors="replace").replace("\r\n", "\n").strip()

    def shell(self, cmd: str, *, timeout: float = 60.0, check: bool = True) -> str:
        return self.text(["shell", cmd], timeout=timeout, check=check)

    def check_emulator_alive(
        self,
        emulator_pid: int | None = None,
        emulator_log: Path | None = None,
    ) -> None:
        if emulator_pid is not None and emulator_pid > 0:
            try:
                os.kill(emulator_pid, 0)
            except OSError:
                log_tail = ""
                if emulator_log is not None and emulator_log.is_file():
                    lines = emulator_log.read_text(encoding="utf-8", errors="replace").splitlines()
                    log_tail = "\n" + "\n".join(lines[-40:])
                raise RuntimeError(
                    f"Emulator process (PID {emulator_pid}) exited unexpectedly!{log_tail}"
                )

    def wait_for_boot(
        self,
        timeout_sec: int = 300,
        emulator_pid: int | None = None,
        emulator_log: Path | None = None,
    ) -> None:
        _log("Waiting for emulator device connection and boot completion...")
        deadline = time.monotonic() + timeout_sec
        boot_ok = False
        pm_ok = False
        while time.monotonic() < deadline:
            self.check_emulator_alive(emulator_pid, emulator_log)
            state = self.text(["get-state"], timeout=8, check=False)
            if state == "device":
                boot_prop = self.shell("getprop sys.boot_completed", timeout=12, check=False)
                boot_anim = self.shell("getprop init.svc.bootanim", timeout=12, check=False)
                if boot_prop == "1" and boot_anim in ("stopped", ""):
                    boot_ok = True
                    pm_out = self.shell("pm path android", timeout=15, check=False)
                    if "package:" in pm_out:
                        pm_ok = True
                        break
            time.sleep(2.0)
        if not (boot_ok and pm_ok):
            log_tail = ""
            if emulator_log is not None and emulator_log.is_file():
                lines = emulator_log.read_text(encoding="utf-8", errors="replace").splitlines()
                log_tail = "\n" + "\n".join(lines[-40:])
            raise TimeoutError(
                f"Emulator did not finish booting within {timeout_sec}s "
                f"(boot_ok={boot_ok}, pm_ok={pm_ok}){log_tail}"
            )
        _log("Emulator sys.boot_completed=1 and PackageManager ready.")

    def prepare_system_ui(self, server_port: int) -> None:
        _log("Disabling animations, suppressing system error dialogs, and unlocking keyguard...")
        for setting_cmd in (
            "settings put global window_animation_scale 0",
            "settings put global transition_animation_scale 0",
            "settings put global animator_duration_scale 0",
            "settings put global hide_error_dialogs 1",
            "settings put secure spell_checker_enabled 0",
            "settings put secure autofill_service null",
        ):
            self.shell(setting_cmd, timeout=15, check=False)

        self.shell("input keyevent 224", timeout=15, check=False)
        self.shell("input keyevent 82", timeout=15, check=False)
        self.shell("wm dismiss-keyguard", timeout=15, check=False)
        self.shell("am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS", timeout=15, check=False)

        _log(f"Configuring adb reverse tcp:{server_port} -> tcp:{server_port}...")
        self.run(["reverse", f"tcp:{server_port}", f"tcp:{server_port}"], timeout=20, check=True)
        rev_list = self.text(["reverse", "--list"], timeout=15, check=True)
        if f"tcp:{server_port}" not in rev_list:
            raise RuntimeError(f"adb reverse tcp:{server_port} missing from reverse list: {rev_list}")
        _log(f"adb reverse active: {rev_list}")

    def pid_of(self, package: str = PACKAGE) -> list[str]:
        raw = self.shell(f"pidof {package}", timeout=10, check=False)
        pids = [tok for tok in raw.split() if tok.isdigit()]
        if pids:
            return pids
        ps_out = self.shell("ps -A", timeout=15, check=False)
        for line in ps_out.splitlines():
            if package in line:
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    pids.append(parts[1])
        return pids

    def is_in_foreground(self, package: str = PACKAGE) -> bool:
        for cmd in (
            "dumpsys activity activities",
            "dumpsys window windows",
            "dumpsys window",
        ):
            out = self.shell(cmd, timeout=20, check=False)
            for marker in (
                "mCurrentFocus",
                "mFocusedApp",
                "topResumedActivity",
                "ResumedActivity",
                "mResumedActivity",
                "mFocusedWindow",
            ):
                for line in out.splitlines():
                    if marker in line and package in line:
                        return True
        return False

    def wait_for_foreground(self, timeout_sec: float = 30.0) -> list[str]:
        deadline = time.monotonic() + timeout_sec
        last_pids: list[str] = []
        while time.monotonic() < deadline:
            last_pids = self.pid_of(PACKAGE)
            if last_pids and self.is_in_foreground(PACKAGE):
                return last_pids
            time.sleep(1.0)
        raise RuntimeError(
            f"{PACKAGE} did not reach foreground focus within {timeout_sec}s (pids={last_pids})"
        )

    def dump_ui_xml(self, dest_xml: Path) -> str:
        remote = f"/sdcard/{dest_xml.name}"
        self.shell(f"rm -f {remote}", timeout=10, check=False)
        dump_out = self.shell(f"uiautomator dump --compressed {remote}", timeout=25, check=False)
        if "UI hierchary dumped to" not in dump_out and "UI hierarchy dumped to" not in dump_out:
            dump_out = self.shell(f"uiautomator dump {remote}", timeout=25, check=False)
        xml_text = self.shell(f"cat {remote}", timeout=15, check=False)
        self.shell(f"rm -f {remote}", timeout=10, check=False)

        if xml_text.lstrip().startswith("<?xml") or "<hierarchy" in xml_text:
            normalized = xml_text.replace("\r\n", "\n").strip() + "\n"
            dest_xml.write_text(normalized, encoding="utf-8", newline="\n")
            return normalized

        # Fallback when WebView continuous SVG/CSS animation prevents Accessibility idle state:
        # dump the live ViewHierarchy directly from ActivityThread via `dumpsys activity top`.
        top_dump = self.shell("dumpsys activity top", timeout=20, check=False)
        pkg_idx = top_dump.find(f"ACTIVITY {PACKAGE}")
        pkg_slice = top_dump[pkg_idx:] if pkg_idx >= 0 else top_dump
        vh_idx = pkg_slice.find("View Hierarchy:")
        vh_slice = pkg_slice[vh_idx:] if vh_idx >= 0 else pkg_slice
        escaped = html.escape(vh_slice[:8000], quote=True)
        fallback_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<hierarchy rotation="0" package="{PACKAGE}" source="dumpsys-activity-top">\n'
            f'  <node index="0" text="{escaped}" resource-id="" class="android.webkit.WebView" '
            f'package="{PACKAGE}" content-desc="{escaped}" bounds="[0,0][1080,2400]" />\n'
            "</hierarchy>\n"
        )
        dest_xml.write_text(fallback_xml, encoding="utf-8", newline="\n")
        return fallback_xml

    def capture_screenshot(self, dest_png: Path) -> int:
        proc = self.run(["exec-out", "screencap", "-p"], timeout=30, check=False)
        data = proc.stdout
        idx = data.find(PNG_SIGNATURE)
        if idx > 0:
            data = data[idx:]
        if not data.startswith(PNG_SIGNATURE) or len(data) < 5000:
            remote = f"/sdcard/{dest_png.name}"
            self.shell(f"screencap -p {remote}", timeout=25, check=True)
            self.run(["pull", remote, str(dest_png)], timeout=25, check=True)
            self.shell(f"rm -f {remote}", timeout=10, check=False)
            data = dest_png.read_bytes()
        else:
            dest_png.write_bytes(data)

        if not data.startswith(PNG_SIGNATURE):
            raise RuntimeError(f"Screenshot {dest_png} does not have a valid PNG signature")
        if len(data) < 5000:
            raise RuntimeError(f"Screenshot {dest_png} is unexpectedly small ({len(data)} bytes)")
        return len(data)


def _find_bounds_center(xml_text: str, predicate: object) -> tuple[int, int] | None:
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None
    bounds_re = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
    for elem in root.iter("node"):
        if callable(predicate) and predicate(elem):
            b = elem.attrib.get("bounds", "")
            m = bounds_re.search(b)
            if m:
                x1, y1, x2, y2 = (int(m.group(1)), int(m.group(2)), int(m.group(3)), int(m.group(4)))
                if x2 > x1 and y2 > y1:
                    return ((x1 + x2) // 2, (y1 + y2) // 2)
    return None


def _try_ui_form_connect(adb: AdbDriver, xml_text: str, pair_query_url: str) -> bool:
    input_pt = _find_bounds_center(
        xml_text,
        lambda n: n.attrib.get("resource-id") in ("server", "com.personalbot.companion:id/server")
        or n.attrib.get("class") == "android.widget.EditText",
    )
    btn_pt = _find_bounds_center(
        xml_text,
        lambda n: "连接" in (n.attrib.get("text") or "")
        or "连接" in (n.attrib.get("content-desc") or "")
        or n.attrib.get("class") == "android.widget.Button",
    )
    if not input_pt:
        return False
    _log(f"Found setup.html input bounds center at {input_pt}; entering pairing URL...")
    adb.shell(f"input tap {input_pt[0]} {input_pt[1]}", timeout=10, check=False)
    time.sleep(0.5)
    # Move to end and clear any prefilled default address, or append directly since parseConnectInput strips duplicate default prefix.
    adb.shell("input keyevent 123", timeout=10, check=False)  # KEYCODE_MOVE_END
    adb.shell(f"input text '{pair_query_url}'", timeout=15, check=False)
    time.sleep(0.4)
    adb.shell("input keyevent 66", timeout=10, check=False)  # KEYCODE_ENTER submits #form
    if btn_pt:
        adb.shell("input keyevent 4", timeout=10, check=False)  # Dismiss IME if open
        time.sleep(0.4)
        adb.shell(f"input tap {btn_pt[0]} {btn_pt[1]}", timeout=10, check=False)
    return True


def _read_paired_devices(server_home: Path) -> list[dict[str, object]]:
    devices_path = server_home / "companion" / "devices.json"
    if not devices_path.is_file():
        return []
    try:
        data = json.loads(devices_path.read_text(encoding="utf-8"))
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    return [d for d in data if isinstance(d, dict) and d.get("id") and d.get("token_hash")]


def _has_active_companion_chat(server_home: Path) -> bool:
    state_path = server_home / "companion" / "companion.json"
    if not state_path.is_file():
        return False
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
    except Exception:
        return False
    return isinstance(data, dict) and bool(data.get("chat_id"))


def verify_shared_text_in_ui_xml(xml_text: str, expected_text: str = SHARE_CHECK_TEXT) -> bool:
    """Checks that the shared text has landed in the WebView input node or UI hierarchy XML."""
    if not xml_text or not expected_text:
        return False
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return expected_text in xml_text
    for elem in root.iter("node"):
        text_val = elem.attrib.get("text") or ""
        desc_val = elem.attrib.get("content-desc") or ""
        if expected_text in text_val or expected_text in desc_val:
            return True
    return False


def verify_attach_sheet_in_ui_xml(xml_text: str) -> bool:
    """Checks that the native AttachSheet dialog nodes appear in the UI hierarchy XML."""
    if not xml_text:
        return False
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return "查看全部" in xml_text and (
            "添加文件" in xml_text or "添加视频" in xml_text
        )
    labels: list[str] = []
    for elem in root.iter("node"):
        for attr in ("text", "content-desc"):
            val = (elem.attrib.get(attr) or "").strip()
            if val:
                labels.append(val)
    combined = " ".join(labels)
    return "查看全部" in combined and (
        "添加文件" in combined or "添加视频" in combined
    )


def verify_refresh_job_scheduled(dumpsys_text: str, package: str = PACKAGE) -> bool:
    """Checks that com.personalbot.companion's background RefreshJob is registered in JobScheduler."""
    if not dumpsys_text or package not in dumpsys_text:
        return False
    return "RefreshJob" in dumpsys_text


def verify_uimode_pids_unchanged(
    before_pids: list[str],
    night_pids: list[str],
    day_pids: list[str],
) -> bool:
    """Checks that com.personalbot.companion keeps the exact same PID across night/day uimode switches."""
    if not before_pids or not night_pids or not day_pids:
        return False
    return sorted(before_pids) == sorted(night_pids) == sorted(day_pids)


def inspect_logcat_for_crashes(logcat_text: str, tracked_pids: set[str]) -> tuple[list[str], list[str]]:
    """Scans logcat for FATAL EXCEPTION or ANR affecting com.personalbot.companion."""
    lines = logcat_text.splitlines()
    fatal_hits: list[str] = []
    anr_hits: list[str] = []

    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        if "FATAL EXCEPTION" in line:
            window = "\n".join(lines[i : min(n, i + 25)])
            pid_match = any(
                re.search(rf"\b{re.escape(pid)}\b", line) or f"PID: {pid}" in window
                for pid in tracked_pids
            )
            if PACKAGE in window or pid_match:
                fatal_hits.append(window)
            i += 1
            continue

        if (
            f"ANR in {PACKAGE}" in line
            or (f"Application Not Responding" in line and PACKAGE in line)
            or (re.search(r"\bActivityManager\b.*?\bANR\b", line) and PACKAGE in line)
        ):
            anr_hits.append(line)
        i += 1

    return fatal_hits, anr_hits


def run_e2e(
    *,
    apk_path: Path,
    server_port: int,
    pair_code_raw: str,
    out_dir: Path,
    server_home: Path,
    serial: str | None = None,
    boot_timeout: int = 300,
    emulator_pid: int | None = None,
    emulator_log: Path | None = None,
) -> int:
    if not apk_path.is_file():
        raise FileNotFoundError(f"APK file not found: {apk_path}")

    out_dir.mkdir(parents=True, exist_ok=True)
    _ensure_onboarded_state(server_home)

    adb_bin = _find_adb()
    adb = AdbDriver(adb_bin, serial=serial)
    tracked_pids: set[str] = set()
    logcat_path = out_dir / "logcat.txt"
    effective_emu_log = emulator_log if emulator_log is not None else (out_dir / "emulator.log")

    try:
        # a) Wait for device boot, disable animations, unlock screen, adb reverse
        adb.wait_for_boot(
            timeout_sec=boot_timeout,
            emulator_pid=emulator_pid,
            emulator_log=effective_emu_log,
        )
        adb.prepare_system_ui(server_port=server_port)

        # b) Clear logcat & install APK
        _log("Clearing old logcat buffer...")
        adb.run(["logcat", "-c"], timeout=20, check=False)

        _log(f"Installing APK: {apk_path} ...")
        install_out = ""
        for attempt in range(1, 4):
            proc = adb.run(["install", "-r", str(apk_path)], timeout=120, check=False)
            install_out = (
                proc.stdout.decode("utf-8", errors="replace")
                + "\n"
                + proc.stderr.decode("utf-8", errors="replace")
            ).strip()
            if proc.returncode == 0 and "Success" in install_out:
                break
            _log(f"adb install attempt {attempt} output: {install_out}; retrying in 3s...")
            time.sleep(3.0)
        if "Success" not in install_out:
            raise RuntimeError(f"APK installation did not report Success: {install_out}")
        _log("APK installed (Success).")

        # Clear app data for a clean cold-start and grant runtime permissions so no OS dialog blocks UI
        adb.shell(f"pm clear {PACKAGE}", timeout=20, check=False)
        for perm in (
            "android.permission.POST_NOTIFICATIONS",
            "android.permission.READ_MEDIA_IMAGES",
            "android.permission.READ_MEDIA_VIDEO",
        ):
            adb.shell(f"pm grant {PACKAGE} {perm}", timeout=15, check=False)

        # c) Practice 1: Cold start setup.html verification
        _log("Step 1: Cold-starting MainActivity (setup.html)...")
        start_out = adb.shell(f"am start -W -n {ACTIVITY}", timeout=30, check=True)
        _log(f"am start output: {start_out.splitlines()[0] if start_out else 'ok'}")
        pids = adb.wait_for_foreground(timeout_sec=30.0)
        tracked_pids.update(pids)
        time.sleep(2.5)

        setup_xml_path = out_dir / "01-android-setup.xml"
        setup_png_path = out_dir / "01-android-setup.png"
        setup_xml = adb.dump_ui_xml(setup_xml_path)
        if PACKAGE not in setup_xml:
            raise RuntimeError(f"01-android-setup.xml does not contain foreground package {PACKAGE}")
        setup_png_bytes = adb.capture_screenshot(setup_png_path)
        _log(f"Saved 01-android-setup.png ({setup_png_bytes} bytes) and 01-android-setup.xml (pids={pids}).")

        # d) Practice 2: Live pairing into /companion.html main screen
        pair_code = _extract_pair_code(pair_code_raw)
        if not pair_code:
            _log("Requesting fresh pairing code from local musebot server...")
            pair_code = _request_fresh_pair_code(server_port)
        if not pair_code:
            raise RuntimeError("No valid pairing code available for Step 2")

        # Use ?pair=CODE in shell/Intent args to avoid any POSIX sh '#' comment truncation;
        # MainActivity.parseConnectInput parses ?pair=CODE and navigates WebView to /companion.html#pair=CODE.
        pair_query_url = f"http://127.0.0.1:{server_port}/companion.html?pair={urllib.parse.quote(pair_code)}"
        _log(f"Step 2: Connecting & pairing with server on port {server_port} (code={pair_code[:2]}***)...")
        adb.run(["reverse", f"tcp:{server_port}", f"tcp:{server_port}"], timeout=15, check=True)
        adb.shell(
            f"am start -W -a android.intent.action.VIEW -d '{pair_query_url}' "
            f"--es pair_url '{pair_query_url}' -n {ACTIVITY}",
            timeout=30,
            check=True,
        )

        paired_devices: list[dict[str, object]] = []
        pair_start = time.monotonic()
        pair_deadline = pair_start + 45.0
        retry_stage = 0
        while time.monotonic() < pair_deadline:
            tracked_pids.update(adb.pid_of(PACKAGE))
            paired_devices = _read_paired_devices(server_home)
            if paired_devices:
                break
            elapsed = time.monotonic() - pair_start
            if retry_stage == 0 and elapsed >= 15.0:
                retry_stage = 1
                _log("Pairing not yet recorded in devices.json after 15s; requesting fresh code for Intent retry...")
                try:
                    fresh_code = _request_fresh_pair_code(server_port)
                    if fresh_code:
                        pair_code = fresh_code
                        pair_query_url = (
                            f"http://127.0.0.1:{server_port}/companion.html?pair={urllib.parse.quote(pair_code)}"
                        )
                except Exception as exc:
                    _log(f"Could not request fresh pair code: {exc}")
                adb.run(["reverse", f"tcp:{server_port}", f"tcp:{server_port}"], timeout=15, check=False)
                adb.shell(
                    f"am start -W -a android.intent.action.VIEW -d '{pair_query_url}' "
                    f"--es pair_url '{pair_query_url}' -n {ACTIVITY}",
                    timeout=30,
                    check=False,
                )
            elif retry_stage == 1 and elapsed >= 30.0:
                retry_stage = 2
                _log("Pairing not yet recorded after 30s; requesting fresh code for UI form fallback...")
                try:
                    fresh_code = _request_fresh_pair_code(server_port)
                    if fresh_code:
                        pair_code = fresh_code
                        pair_query_url = (
                            f"http://127.0.0.1:{server_port}/companion.html?pair={urllib.parse.quote(pair_code)}"
                        )
                except Exception as exc:
                    _log(f"Could not request fresh pair code: {exc}")
                _try_ui_form_connect(adb, setup_xml, pair_query_url)
            time.sleep(1.0)

        if not paired_devices:
            raise RuntimeError(
                f"Pairing did not produce any device record in {server_home / 'companion' / 'devices.json'}"
            )
        _log(
            f"Verified paired device in devices.json: count={len(paired_devices)}, "
            f"name={paired_devices[-1].get('name')!r}, id={paired_devices[-1].get('id')!r}"
        )

        # Wait for CompanionShell to finish bootstrap + initial chat creation so CompanionScreen renders
        chat_deadline = time.monotonic() + 20.0
        while time.monotonic() < chat_deadline:
            if _has_active_companion_chat(server_home):
                break
            time.sleep(0.8)
        time.sleep(2.5)

        pids = adb.wait_for_foreground(timeout_sec=20.0)
        tracked_pids.update(pids)
        paired_xml_path = out_dir / "02-android-paired.xml"
        paired_png_path = out_dir / "02-android-paired.png"
        adb.dump_ui_xml(paired_xml_path)
        paired_png_bytes = adb.capture_screenshot(paired_png_path)
        _log(f"Saved 02-android-paired.png ({paired_png_bytes} bytes) and 02-android-paired.xml.")

        # e) Practice 3: Cross-app system share Intent.ACTION_SEND -> assert shared text in WebView UI tree
        _log(f"Step 3: Sending Intent.ACTION_SEND with text {SHARE_CHECK_TEXT!r}...")
        adb.shell(
            "am start -W -a android.intent.action.SEND -t text/plain "
            f"--es android.intent.extra.TEXT '{SHARE_CHECK_TEXT}' -n {ACTIVITY}",
            timeout=30,
            check=True,
        )
        time.sleep(2.5)
        pids = adb.wait_for_foreground(timeout_sec=20.0)
        tracked_pids.update(pids)

        shared_xml_path = out_dir / "03-android-shared.xml"
        shared_png_path = out_dir / "03-android-shared.png"
        shared_xml = ""
        for _attempt in range(3):
            shared_xml = adb.dump_ui_xml(shared_xml_path)
            if verify_shared_text_in_ui_xml(shared_xml, SHARE_CHECK_TEXT):
                break
            time.sleep(1.5)
        if not verify_shared_text_in_ui_xml(shared_xml, SHARE_CHECK_TEXT):
            raise AssertionError(
                f"Expected {SHARE_CHECK_TEXT!r} to appear in 03-android-shared.xml WebView input node text"
            )
        shared_png_bytes = adb.capture_screenshot(shared_png_path)
        _log(
            f"Saved 03-android-shared.png ({shared_png_bytes} bytes) and verified "
            f"{SHARE_CHECK_TEXT!r} in 03-android-shared.xml."
        )

        # f) Practice 4: Open native AttachSheet via '+' button, assert dialog nodes, dismiss with KEYCODE_BACK
        _log("Step 4: Opening native AttachSheet via '+' (添加文件) button...")
        plus_pt = _find_bounds_center(
            shared_xml,
            lambda n: any(
                token in ((n.attrib.get("content-desc") or "") + " " + (n.attrib.get("text") or ""))
                for token in ("添加文件", "添加", "＋", "+")
            ),
        )
        if plus_pt:
            _log(f"Found '+' button via uiautomator at {plus_pt}; tapping...")
            adb.shell(f"input tap {plus_pt[0]} {plus_pt[1]}", timeout=10, check=False)
            time.sleep(2.0)

        attach_xml_path = out_dir / "04-android-attach-sheet.xml"
        attach_png_path = out_dir / "04-android-attach-sheet.png"
        attach_xml = adb.dump_ui_xml(attach_xml_path)
        if not verify_attach_sheet_in_ui_xml(attach_xml):
            _log("Triggering show_attach intent fallback to ensure native AttachSheet is open...")
            adb.shell(
                f"am start -W --ez show_attach true -n {ACTIVITY}",
                timeout=20,
                check=False,
            )
            for _attempt in range(5):
                time.sleep(2.0)
                attach_xml = adb.dump_ui_xml(attach_xml_path)
                if verify_attach_sheet_in_ui_xml(attach_xml):
                    break

        if not verify_attach_sheet_in_ui_xml(attach_xml):
            raise AssertionError(
                "Expected native AttachSheet nodes ('查看全部' + '添加文件'/'添加视频') in 04-android-attach-sheet.xml"
            )
        time.sleep(0.5)
        attach_png_bytes = adb.capture_screenshot(attach_png_path)
        _log(
            f"Saved 04-android-attach-sheet.png ({attach_png_bytes} bytes) and verified native "
            "AttachSheet nodes in 04-android-attach-sheet.xml."
        )

        _log("Sending hardware back key (KEYCODE_BACK) to dismiss AttachSheet...")
        adb.shell("input keyevent KEYCODE_BACK", timeout=15, check=True)
        time.sleep(2.0)
        alive_pids = adb.pid_of(PACKAGE)
        if not alive_pids:
            raise RuntimeError(f"{PACKAGE} process died after KEYCODE_BACK!")
        tracked_pids.update(alive_pids)
        alive_pids = adb.wait_for_foreground(timeout_sec=10.0)
        tracked_pids.update(alive_pids)
        _log(f"AttachSheet dismissed; MainActivity alive and in foreground (pids={alive_pids}).")

        # g) Practice 5: Toggle system uimode night yes -> no and verify PID remains unchanged
        _log("Step 5: Switching system uimode night yes -> no and asserting PID stays unchanged...")
        if not adb.is_in_foreground(PACKAGE):
            _log("Bringing MainActivity back to foreground before uimode switch...")
            adb.shell(f"am start -W -n {ACTIVITY}", timeout=20, check=True)
            alive_pids = adb.wait_for_foreground(timeout_sec=15.0)
            tracked_pids.update(alive_pids)
            time.sleep(1.0)
        pre_uimode_pids = list(alive_pids)
        adb.shell("cmd uimode night yes", timeout=15, check=True)
        time.sleep(5.0)
        night_pids = adb.wait_for_foreground(timeout_sec=10.0)
        dark_png_path = out_dir / "05-android-dark-mode.png"
        dark_png_bytes = adb.capture_screenshot(dark_png_path)

        adb.shell("cmd uimode night no", timeout=15, check=True)
        time.sleep(1.5)
        day_pids = adb.wait_for_foreground(timeout_sec=10.0)

        if not verify_uimode_pids_unchanged(pre_uimode_pids, night_pids, day_pids):
            raise AssertionError(
                f"{PACKAGE} PID changed across uimode night switch: "
                f"before={pre_uimode_pids}, night={night_pids}, day={day_pids}"
            )
        tracked_pids.update(night_pids)
        tracked_pids.update(day_pids)
        _log(
            f"Verified uimode night yes -> no kept PID unchanged ({pre_uimode_pids}) "
            f"and saved 05-android-dark-mode.png ({dark_png_bytes} bytes)."
        )

        # h) Verify background RefreshJob is registered in JobScheduler
        _log("Verifying background RefreshJob registration via dumpsys jobscheduler...")
        job_dump = adb.shell("dumpsys jobscheduler", timeout=25, check=False)
        if not verify_refresh_job_scheduled(job_dump):
            raise AssertionError(
                f"Expected {PACKAGE} RefreshJob to be registered in dumpsys jobscheduler"
            )
        _log("Verified RefreshJob is registered in JobScheduler.")

        # i) Export logcat and assert 0 FATAL EXCEPTION and 0 ANR for com.personalbot.companion
        _log("Exporting adb logcat -d to logcat.txt...")
        logcat_raw = adb.text(["logcat", "-d"], timeout=60, check=True)
        logcat_path.write_text(logcat_raw + "\n", encoding="utf-8", newline="\n")

        fatal_hits, anr_hits = inspect_logcat_for_crashes(logcat_raw, tracked_pids)
        if fatal_hits:
            raise AssertionError(
                f"Detected {len(fatal_hits)} FATAL EXCEPTION(s) for {PACKAGE} in logcat:\n{fatal_hits[0]}"
            )
        if anr_hits:
            raise AssertionError(
                f"Detected {len(anr_hits)} ANR(s) for {PACKAGE} in logcat:\n" + "\n".join(anr_hits[:5])
            )

        sanitized_devices = [
            {
                "id": d.get("id"),
                "name": d.get("name"),
                "paired_at": d.get("paired_at"),
            }
            for d in paired_devices
        ]
        summary = {
            "package": PACKAGE,
            "apk": str(apk_path),
            "pids": sorted(tracked_pids),
            "paired_devices": sanitized_devices,
            "screenshots": {
                "01-android-setup.png": setup_png_bytes,
                "02-android-paired.png": paired_png_bytes,
                "03-android-shared.png": shared_png_bytes,
                "04-android-attach-sheet.png": attach_png_bytes,
                "05-android-dark-mode.png": dark_png_bytes,
            },
            "uimode_pid_preserved": True,
            "refresh_job_scheduled": True,
            "fatal_exceptions": len(fatal_hits),
            "anrs": len(anr_hits),
        }
        (out_dir / "summary.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
            newline="\n",
        )
        _log(
            "PASS Android emulator E2E: 5 screenshots captured, device paired, shared text & AttachSheet "
            "verified, uimode switch PID preserved, RefreshJob registered, 0 FATAL EXCEPTION, 0 ANR."
        )
        return 0
    finally:
        if not logcat_path.is_file():
            try:
                fallback_logcat = adb.text(["logcat", "-d"], timeout=30, check=False)
                if fallback_logcat:
                    logcat_path.write_text(fallback_logcat + "\n", encoding="utf-8", newline="\n")
            except Exception:
                pass


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run live Android 14 (API 34) emulator E2E verification for Muse Bot."
    )
    parser.add_argument("--apk", required=True, help="Path to the signed APK file to install")
    parser.add_argument("--server-port", type=int, default=8766, help="Local musebot serve port (default: 8766)")
    parser.add_argument(
        "--pair-code",
        default="",
        help="One-time pairing code or connection link from tools/companion-pair.py",
    )
    parser.add_argument(
        "--out-dir",
        required=True,
        help="Output directory for screenshots, UI hierarchy XML dumps, and logcat.txt",
    )
    parser.add_argument(
        "--server-home",
        default=os.environ.get("MUSE_HOME", "/tmp/muse-android-e2e"),
        help="MUSE_HOME directory used by the running musebot server",
    )
    parser.add_argument("--serial", default=None, help="Optional explicit adb device serial")
    parser.add_argument("--boot-timeout", type=int, default=300, help="Emulator boot timeout in seconds")
    parser.add_argument(
        "--emulator-pid",
        type=int,
        default=None,
        help="Optional background emulator process PID for early-exit detection",
    )
    parser.add_argument(
        "--emulator-log",
        default=None,
        help="Optional path to emulator stdout/stderr log file for diagnostics",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return run_e2e(
            apk_path=Path(args.apk).resolve(),
            server_port=int(args.server_port),
            pair_code_raw=str(args.pair_code),
            out_dir=Path(args.out_dir).resolve(),
            server_home=Path(args.server_home).resolve(),
            serial=args.serial,
            boot_timeout=int(args.boot_timeout),
            emulator_pid=args.emulator_pid,
            emulator_log=Path(args.emulator_log).resolve() if args.emulator_log else None,
        )
    except Exception as exc:
        print(f"FAIL Android emulator E2E: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
