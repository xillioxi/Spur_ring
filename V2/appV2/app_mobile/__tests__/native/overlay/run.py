"""Build and run the Spur cross-app caption regression on an explicitly selected AVD."""
import argparse
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path


HERE = Path(__file__).resolve().parent
ANDROID_PROJECT = HERE.parents[2] / "android"
LEGACY_MODES = ("app", "grantWhileOpen", "access", "none", "lostWindow")
MODES = (*LEGACY_MODES, "walletMenu", "dismissPanel", "dismissApp", "dismissAccess",
         "opacityPanel", "opacityApp", "opacityAccess", "activeApp", "activeAccess")
SERVICE = "SpurAppControlService"
PACKAGE = "com.suprring"


def invoke(*command, capture=False):
    result = subprocess.run(
        list(map(str, command)), check=True, text=True, encoding="utf-8",
        errors="replace", stdout=subprocess.PIPE if capture else None,
    )
    return result.stdout.strip() if capture else ""


def sdk_path(explicit):
    for path in (explicit, os.getenv("ANDROID_HOME"), os.getenv("ANDROID_SDK_ROOT")):
        if path:
            return Path(path).expanduser().resolve()
    properties = ANDROID_PROJECT / "local.properties"
    if properties.exists():
        match = re.search(r"^sdk\.dir\s*=\s*(.+)$", properties.read_text(), re.MULTILINE)
        if match:
            return Path(match[1].strip().replace(r"\:", ":").replace("\\\\", "\\"))
    raise SystemExit("Set ANDROID_HOME or pass --sdk.")


def stable_version(directory):
    return tuple(int(x) for x in directory.name.split("."))


def executable(directory, name):
    for suffix in (("", ".exe", ".bat") if os.name == "nt" else ("",)):
        path = directory / (name + suffix)
        if path.is_file():
            return path
    raise SystemExit(f"Missing {name} in {directory}")


def java_tool(name):
    if os.getenv("JAVA_HOME"):
        return executable(Path(os.environ["JAVA_HOME"]) / "bin", name)
    path = shutil.which(name)
    if not path:
        raise SystemExit(f"Supply a JDK with {name} on PATH, or set JAVA_HOME.")
    return path


def build_helpers(sdk, output, source_dir=HERE):
    build_dirs = [path for path in (sdk / "build-tools").iterdir()
                  if path.is_dir() and re.fullmatch(r"\d+\.\d+\.\d+", path.name)]
    platforms = [(int(path.name[8:]), path / "android.jar")
                 for path in (sdk / "platforms").glob("android-*")
                 if path.name[8:].isdigit() and (path / "android.jar").is_file()]
    if not build_dirs or not platforms or max(platforms)[0] < 29:
        raise SystemExit("Install Android SDK build-tools and an Android platform API 29 or newer.")
    tools = max(build_dirs, key=stable_version)
    platform = max(platforms)[1]
    key = ANDROID_PROJECT / "app" / "debug.keystore"
    apks = []
    for part in ("host", "driver"):
        src = source_dir / part
        work = output / part
        classes = work / "classes"
        classes.mkdir(parents=True)
        dex = work / "dex"
        dex.mkdir()
        invoke(java_tool("javac"), "-encoding", "UTF-8", "--release", "8", "-cp", platform,
               "-d", classes, *src.glob("*.java"))
        archive = work / "fixture.jar"
        invoke(java_tool("jar"), "cf", archive, "-C", classes, ".")
        invoke(executable(tools, "d8"), "--min-api", "29", "--lib", platform, "--output", dex, archive)
        resources = work / "unsigned.apk"
        invoke(executable(tools, "aapt2"), "link", "-I", platform, "--manifest",
               src / "AndroidManifest.xml", "-o", resources)
        with zipfile.ZipFile(resources, "a", compression=zipfile.ZIP_DEFLATED) as apk:
            apk.write(dex / "classes.dex", arcname="classes.dex")
        aligned = work / "aligned.apk"
        invoke(executable(tools, "zipalign"), "-f", "4", resources, aligned)
        signed = work / f"{part}.apk"
        signer = executable(tools, "apksigner")
        invoke(signer, "sign", "--ks", key, "--ks-key-alias", "androiddebugkey",
               "--ks-pass", "pass:android", "--key-pass", "pass:android", "--out", signed, aligned)
        invoke(signer, "verify", signed)
        apks.append(signed)
    return apks


def test_emulator(sdk, serial, apk, helpers, modes, baseline):
    if not re.fullmatch(r"emulator-\d+", serial):
        raise SystemExit("Pass the emulator-<port> serial of a disposable Android AVD.")
    adb = executable(sdk / "platform-tools", "adb")

    def device(*args):
        return invoke(adb, "-s", serial, *args, capture=True)

    # Verify the AVD console before any calls to the target Android OS.
    if "OK" not in device("emu", "avd", "name").splitlines():
        raise SystemExit(f"{serial} does not have an Android Emulator console.")

    def shell(*args):
        return device("shell", *args)

    level = int(shell("getprop", "ro.build.version.sdk"))
    if level < 29 or "1" not in [shell("getprop", x) for x in ("ro.kernel.qemu", "ro.boot.qemu")]:
        raise SystemExit("This fixture requires an Android Emulator running API 29 or newer.")

    def secure(key, value):
        if not value or value == "null":
            shell("settings", "delete", "secure", key)
        else:
            shell("settings", "put", "secure", key, value)

    air = shell("settings", "get", "global", "airplane_mode_on")
    wifi = shell("settings", "get", "global", "wifi_on")
    services = shell("settings", "get", "secure", "enabled_accessibility_services")
    enabled = shell("settings", "get", "secure", "accessibility_enabled")
    keep = ":".join(s for s in services.split(":") if s and s != "null"
                    and not (s.startswith(PACKAGE + "/") and s.endswith(SERVICE)))
    previous_op = None
    failed = []
    try:
        shell("cmd", "connectivity", "airplane-mode", "enable")
        shell("svc", "wifi", "disable")
        if shell("settings", "get", "global", "airplane_mode_on") != "1":
            raise SystemExit("The selected emulator could not enter airplane mode.")
        print(device("install", "--no-incremental", "-r", apk))
        for helper in helpers:
            print(device("install", "--no-incremental", "-r", "-t", helper))
        original = shell("cmd", "appops", "get", PACKAGE, "SYSTEM_ALERT_WINDOW")
        match = re.search(r"SYSTEM_ALERT_WINDOW:\s*(allow|ignore|deny|default|foreground)", original)
        previous_op = match[1] if match else "default"
        for mode in modes:
            shell("am", "force-stop", PACKAGE)
            secure("enabled_accessibility_services", keep)
            op = "allow" if mode in ("app", "lostWindow", "dismissApp", "opacityApp", "activeApp") else "deny"
            shell("cmd", "appops", "set", PACKAGE, "SYSTEM_ALERT_WINDOW", op)
            result = shell("am", "instrument", "-w", "-r", "-e", "mode", mode,
                           "org.spurtest.overlaymatrix/.OverlayMatrix")
            print(result, flush=True)
            is_old = "INSTRUMENTATION_RESULT: version=1.0.36" in result
            passed = "INSTRUMENTATION_RESULT: result=PASS" in result
            known_loss = (mode == "lostWindow" and "lastCheck=reattachedWithoutNewEvent" in result
                          and "Timed out: reattachedWithoutNewEvent" in result)
            if is_old != baseline or not (passed or (baseline and known_loss)):
                failed.append(mode)
    finally:
        if previous_op:
            shell("cmd", "appops", "set", PACKAGE, "SYSTEM_ALERT_WINDOW", previous_op)
        secure("enabled_accessibility_services", services)
        secure("accessibility_enabled", enabled)
        if air == "0":
            shell("cmd", "connectivity", "airplane-mode", "disable")
        if wifi in ("1", "2"):
            shell("svc", "wifi", "enable")
    if failed:
        raise SystemExit("Unexpected overlay test results: " + ", ".join(failed))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sdk", type=Path, help="Android SDK root, defaults to the app's SDK")
    parser.add_argument("--serial", help="Explicit disposable emulator serial")
    parser.add_argument("--apk", type=Path, help="Spur APK signed with this project's debug.keystore")
    parser.add_argument("--baseline", action="store_true", help="Test 1.0.36 and allow its known lost-window failure")
    parser.add_argument("--modes", nargs="+", choices=MODES)
    parser.add_argument("--build-only", action="store_true", help="Compile and verify both helper APKs without adb")
    parser.add_argument("--out", type=Path, help="Keep the signed host.apk and driver.apk in this directory")
    parser.add_argument("--helpers", type=Path, help="Use previously built host.apk and driver.apk from this directory")
    args = parser.parse_args()
    if not args.build_only and (not args.serial or not args.apk or not args.apk.is_file()):
        parser.error("Specify --serial and a local --apk, or use --build-only.")
    sdk = sdk_path(args.sdk)
    with tempfile.TemporaryDirectory(prefix="spur-overlay-qa-") as temp:
        if args.helpers:
            helpers = [args.helpers / "host.apk", args.helpers / "driver.apk"]
            if not all(apk.is_file() for apk in helpers):
                parser.error("The --helpers directory must contain host.apk and driver.apk.")
        else:
            helpers = build_helpers(sdk, Path(temp))
        if args.out:
            args.out.mkdir(parents=True, exist_ok=True)
            for apk in helpers:
                shutil.copyfile(apk, args.out / apk.name)
        if not args.build_only:
            modes = args.modes or (LEGACY_MODES if args.baseline else MODES)
            test_emulator(sdk, args.serial, args.apk.resolve(), helpers, modes, args.baseline)
        else:
            print("Built and signature-verified both test APKs.")


if __name__ == "__main__":
    main()
