"""Read-only Unity build inventory. Never loads or executes supplied game code."""

import argparse
import collections
import datetime
import hashlib
import json
from pathlib import Path
import re
import struct


def pe_header(path):
    """Read architecture and CLR-directory presence directly from PE bytes."""
    with path.open("rb") as stream:
        dos = stream.read(64)
        if len(dos) < 64 or dos[:2] != b"MZ":
            return {"format": "not PE"}
        stream.seek(struct.unpack_from("<I", dos, 60)[0])
        header = stream.read(24)
        if len(header) != 24 or header[:4] != b"PE\0\0":
            return {"format": "invalid PE"}
        machine = struct.unpack_from("<H", header, 4)[0]
        optional = stream.read(struct.unpack_from("<H", header, 20)[0])
    magic = struct.unpack_from("<H", optional)[0] if len(optional) >= 2 else 0
    directory_offset = {0x10B: 96, 0x20B: 112}.get(magic)
    clr = False
    if directory_offset is not None and len(optional) >= directory_offset + 15 * 8:
        clr_rva, clr_size = struct.unpack_from("<II", optional, directory_offset + 14 * 8)
        clr = bool(clr_rva and clr_size)
    return {
        "format": "PE",
        "machine": {0x14C: "x86", 0x8664: "x64", 0xAA64: "ARM64"}.get(machine, hex(machine)),
        "clrDirectoryPresent": clr,
    }


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def inspect(root):
    paths = sorted(path for path in root.rglob("*") if path.is_file())
    files = [{"path": path.relative_to(root).as_posix(), "bytes": path.stat().st_size} for path in paths]
    data_dirs = sorted(path for path in root.glob("*_Data") if path.is_dir())
    builds = []
    for data in data_dirs:
        managed = sorted((data / "Managed").glob("*.dll"))
        gameplay = data / "Managed" / "Assembly-CSharp.dll"
        mono = (root / "MonoBleedingEdge").is_dir()
        il2cpp = (root / "GameAssembly.dll").is_file()
        managers = data / "globalgamemanagers"
        unity_versions = []
        if managers.is_file():
            with managers.open("rb") as stream:
                header = stream.read(4096)
            unity_versions = sorted({item.decode("ascii") for item in re.findall(rb"20\d{2}\.\d+\.\d+[abfp]\d+", header)})
        plugins = []
        for path in sorted((data / "Plugins").rglob("*.dll")):
            plugins.append({"path": path.relative_to(root).as_posix(), "bytes": path.stat().st_size, **pe_header(path)})
        streaming = data / "StreamingAssets"
        addressables_settings = streaming / "aa" / "settings.json"
        addressables = {}
        if addressables_settings.is_file():
            settings = json.loads(addressables_settings.read_text(encoding="utf-8-sig"))
            addressables = {key: settings.get(key) for key in ("m_buildTarget", "m_AddressablesVersion")}
        builds.append({
            "dataDirectory": data.relative_to(root).as_posix(),
            "unityVersionCandidates": unity_versions,
            "runtimeEvidence": {"monoDirectory": mono, "gameplayAssembly": gameplay.is_file(), "gameAssemblyDll": il2cpp},
            "runtimeAssessment": "Mono" if mono and gameplay.is_file() and not il2cpp else "inspect evidence; not determined",
            "managedAssemblies": [{"name": path.name, "bytes": path.stat().st_size, **pe_header(path)} for path in managed],
            "nativePlugins": plugins,
            "addressablesBundles": len(list(streaming.rglob("*.bundle"))),
            "addressablesSettings": addressables,
            "audioBanks": [path.relative_to(root).as_posix() for path in sorted(streaming.rglob("*.bank"))],
            "addressablesCatalogs": [path.relative_to(root).as_posix() for path in sorted(streaming.rglob("catalog*")) if path.is_file()],
        })
    key_names = {"UnityPlayer.dll", "Assembly-CSharp.dll", "Assembly-CSharp-firstpass.dll", "globalgamemanagers"}
    key_files = [path for path in paths if path.name in key_names or (path.parent == root and path.suffix.lower() == ".exe")]
    return {
        "schemaVersion": 1,
        "inspectedUtc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "inputRoot": str(root),
        "method": "filesystem/header/hash reads only; no game code executed",
        "fileCount": len(files),
        "totalBytes": sum(item["bytes"] for item in files),
        "extensionCounts": dict(collections.Counter(path.suffix.lower() or "(none)" for path in paths)),
        "rootExecutables": [{"name": path.name, **pe_header(path)} for path in root.glob("*.exe")],
        "unityBuilds": builds,
        "sourceProjectIndicators": {
            "packagesManifest": [item["path"] for item in files if item["path"].endswith("Packages/manifest.json")],
            "projectVersion": [item["path"] for item in files if item["path"].endswith("ProjectSettings/ProjectVersion.txt")],
            "csharpSourceCount": sum(path.suffix.lower() == ".cs" for path in paths),
        },
        "keyFileHashes": [{"path": path.relative_to(root).as_posix(), "sha256": sha256(path)} for path in key_files],
        "files": files,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path, help="Extracted game root containing the executable and *_Data")
    parser.add_argument("--output", required=True, type=Path, help="External JSON evidence path")
    args = parser.parse_args()
    root = args.input.resolve(strict=True)
    output = args.output.resolve()
    source_root = Path(__file__).resolve().parent.parent
    if not root.is_dir():
        parser.error("Input must be an extracted game directory")
    if output.is_relative_to(root) or output.is_relative_to(source_root):
        parser.error("Output must be outside both the input directory and this source repository")
    result = inspect(root)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: result[key] for key in ("inputRoot", "fileCount", "totalBytes", "sourceProjectIndicators")}, indent=2))
    for build in result["unityBuilds"]:
        print(json.dumps({key: value for key, value in build.items() if key not in ("managedAssemblies", "nativePlugins", "audioBanks")}, indent=2))
    print(f"Saved external inventory: {output}")


if __name__ == "__main__":
    main()
