"""Build test-only, offline navigation fixtures. Does not access an emulator."""
import argparse
import importlib.util
import re
import shutil
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
COMMON = HERE.parent / "overlay/run.py"
spec = importlib.util.spec_from_file_location("spur_android_fixture", COMMON)
common = importlib.util.module_from_spec(spec)
spec.loader.exec_module(common)


def build(sdk, output, sources=HERE):
    platform = max(
        (int(p.name[8:]), p / "android.jar") for p in (sdk / "platforms").iterdir()
        if p.name.startswith("android-") and p.name[8:].isdigit() and (p / "android.jar").is_file()
    )[1]
    tools = max((p for p in (sdk / "build-tools").iterdir() if re.fullmatch(r"\d+\.\d+\.\d+", p.name)),
                key=common.stable_version)
    aapt = common.executable(tools, "aapt2")
    signer = common.executable(tools, "apksigner")
    key = common.ANDROID_PROJECT / "app/debug.keystore"
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="wallet-build-", dir=output) as temporary:
        for part in ("host", "driver"):
            src = sources / part
            work = Path(temporary) / part
            classes, dex, generated = work / "classes", work / "dex", work / "generated"
            for directory in (classes, dex, generated):
                directory.mkdir(parents=True)
            unsigned = work / "unsigned.apk"
            link = [aapt, "link", "-I", platform, "--manifest", src / "AndroidManifest.xml",
                    "--java", generated, "-o", unsigned]
            if (src / "res").is_dir():
                compiled = work / "compiled.zip"
                common.invoke(aapt, "compile", "--dir", src / "res", "-o", compiled)
                link.append(compiled)
            common.invoke(*link)
            common.invoke(common.java_tool("javac"), "-encoding", "UTF-8", "--release", "8", "-cp", platform,
                          "-d", classes, *sorted(src.rglob("*.java")), *sorted(generated.rglob("*.java")))
            jar = work / "fixture.jar"
            common.invoke(common.java_tool("jar"), "cf", jar, "-C", classes, ".")
            common.invoke(common.executable(tools, "d8"), "--min-api", "29", "--lib", platform, "--output", dex, jar)
            with zipfile.ZipFile(unsigned, "a", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.write(dex / "classes.dex", "classes.dex")
            aligned = work / "aligned.apk"
            common.invoke(common.executable(tools, "zipalign"), "-f", "4", unsigned, aligned)
            signed = work / (part + ".apk")
            common.invoke(signer, "sign", "--ks", key, "--ks-key-alias", "androiddebugkey", "--ks-pass",
                          "pass:android", "--key-pass", "pass:android", "--out", signed, aligned)
            common.invoke(signer, "verify", signed)
            shutil.copyfile(signed, output / signed.name)
            print(f"Signature verified: {output / signed.name}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sdk", type=Path)
    parser.add_argument("--out", required=True, type=Path, help="Directory for the two signed fixture APKs")
    parser.add_argument("--source", type=Path, default=HERE, help="Override the host and driver source directory")
    args = parser.parse_args()
    build(common.sdk_path(args.sdk), args.out.resolve(), args.source.resolve())
