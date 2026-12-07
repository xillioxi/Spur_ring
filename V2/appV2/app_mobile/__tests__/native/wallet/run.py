"""Verify Spur's payment-code menu navigation using offline Android fixture apps."""
import argparse
import re
import tempfile
from pathlib import Path

from build import build, common

SCENARIOS = ("all", "wx_plus", "wx_me", "wx_chat", "wx_unread", "wx_unread_me",
             "wx_popup_layer", "wx_menu_role", "wx_ambiguous", "wx_noop", "wx_false_home", "ali_home", "ali_zh", "ali_en",
             "ali_zh_guard", "ali_en_guard", "unavailable", "confirmation", "wx_guard", "wx_exit", "already")


def verify(sdk, serial, target, helpers, scenario):
    if not re.fullmatch(r"emulator-\d+", serial):
        raise SystemExit("Specify the emulator-<port> serial of a disposable Android AVD.")
    adb = common.executable(sdk / "platform-tools", "adb")

    def run(*args):
        return common.invoke(adb, "-s", serial, *args, capture=True)

    def shell(*args):
        return run("shell", *args)

    if "OK" not in run("emu", "avd", "name").splitlines():
        raise SystemExit("The selected serial has no Android emulator console.")
    if ("1" not in (shell("getprop", "ro.kernel.qemu"), shell("getprop", "ro.boot.qemu"))
            or int(shell("getprop", "ro.build.version.sdk")) < 29):
        raise SystemExit("Requires a disposable Android emulator at API 29 or later.")
    for apk in (*([target] if target else []), helpers / "host.apk", helpers / "driver.apk"):
        if not apk.is_file():
            raise SystemExit(f"Missing APK: {apk}")
    services = shell("settings", "get", "secure", "enabled_accessibility_services")
    enabled = shell("settings", "get", "secure", "accessibility_enabled")
    air = shell("settings", "get", "global", "airplane_mode_on")
    wifi = shell("settings", "get", "global", "wifi_on")
    try:
        shell("cmd", "connectivity", "airplane-mode", "enable")
        shell("svc", "wifi", "disable")
        if shell("settings", "get", "global", "airplane_mode_on") != "1":
            raise SystemExit("Airplane mode could not be enabled on the selected emulator.")
        if target:
            print(run("install", "--no-incremental", "-r", target), flush=True)
        for name in ("host.apk", "driver.apk"):
            print(run("install", "--no-incremental", "-r", "-t", helpers / name), flush=True)
        if scenario == "shortcut":
            result = shell("am", "instrument", "-w", "-r", "org.spurtest.walletdriver/.WalletShortcutSmoke")
        else:
            result = shell("am", "instrument", "-w", "-r", "-e", "scenario", scenario,
                           "org.spurtest.walletdriver/.WalletSmoke")
        print(result, flush=True)
        if "INSTRUMENTATION_RESULT: result=PASS" not in result:
            raise SystemExit("Wallet menu fixture failed.")
    finally:
        for name, value in (("enabled_accessibility_services", services), ("accessibility_enabled", enabled)):
            if value and value != "null":
                shell("settings", "put", "secure", name, value)
            else:
                shell("settings", "delete", "secure", name)
        if air == "0":
            shell("cmd", "connectivity", "airplane-mode", "disable")
        if wifi in ("1", "2"):
            shell("svc", "wifi", "enable")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sdk", type=Path)
    parser.add_argument("--serial", required=True, help="Disposable emulator-<port> serial")
    parser.add_argument("--apk", type=Path, help="Install this Spur APK before testing the target app")
    parser.add_argument("--helpers", type=Path, help="Directory with prebuilt host.apk and driver.apk")
    parser.add_argument("--scenario", choices=(*SCENARIOS, "shortcut"), default="all",
                        help="Run all menu flows, a named menu flow, or the shortcut test with Spur set as active voice assistant")
    args = parser.parse_args()
    sdk = common.sdk_path(args.sdk)
    with tempfile.TemporaryDirectory(prefix="spur-wallet-fixtures-") as work:
        helpers = args.helpers or Path(work)
        if not args.helpers:
            build(sdk, helpers)
        verify(sdk, args.serial, args.apk, helpers, args.scenario)
