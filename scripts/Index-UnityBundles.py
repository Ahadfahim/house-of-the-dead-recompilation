"""Index UnityFS directory metadata without decompressing asset payloads.

Requires lz4 (already present on the current workstation). Format reference:
AssetRipper 2.0.0 Source/AssetRipper.IO.Files/BundleFiles/FileStream/.
"""
import argparse
import io
import json
from pathlib import Path
import re
import struct

import lz4.block


def read_exact(stream, size):
    value = stream.read(size)
    if len(value) != size:
        raise ValueError("Truncated UnityFS metadata")
    return value


def cstring(stream):
    value = bytearray()
    while len(value) < 4096:
        char = read_exact(stream, 1)
        if char == b"\0":
            return value.decode("utf-8")
        value.extend(char)
    raise ValueError("Oversized UnityFS string")


def directory(path):
    with path.open("rb") as stream:
        if cstring(stream) != "UnityFS":
            raise ValueError("Only UnityFS bundles are supported")
        version = struct.unpack(">I", read_exact(stream, 4))[0]
        cstring(stream)
        unity_version = cstring(stream)
        total_size, compressed_size, expanded_size, flags = struct.unpack(">QIII", read_exact(stream, 20))
        if not 0 < compressed_size <= 32 * 1024 * 1024 or not 0 < expanded_size <= 32 * 1024 * 1024:
            raise ValueError("Bundle directory metadata exceeds supported size")
        if total_size != path.stat().st_size:
            raise ValueError("Unexpected bundle file size")
        if version >= 7:
            stream.seek((stream.tell() + 15) & ~15)
        if flags & 0x80:
            stream.seek(total_size - compressed_size)
        packed = read_exact(stream, compressed_size)
    compression = flags & 0x3F
    if compression == 0:
        metadata = packed
    elif compression in (2, 3):
        metadata = lz4.block.decompress(packed, uncompressed_size=expanded_size)
    else:
        raise ValueError(f"Unsupported metadata compression: {compression}")
    if len(metadata) != expanded_size or not flags & 0x40:
        raise ValueError("Unsupported or invalid combined directory metadata")
    data = io.BytesIO(metadata)
    read_exact(data, 16)
    block_count = struct.unpack(">I", read_exact(data, 4))[0]
    read_exact(data, block_count * 10)
    node_count = struct.unpack(">I", read_exact(data, 4))[0]
    names = []
    for _ in range(node_count):
        read_exact(data, 20)
        names.append(cstring(data))
    return {"file": str(path), "bytes": total_size, "unityVersion": unity_version, "directoryNames": names}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--missing-log", type=Path)
    args = parser.parse_args()
    root = args.folder.resolve(strict=True)
    output = args.output.resolve()
    if output.is_relative_to(root) or output.is_relative_to(Path(__file__).resolve().parent.parent):
        parser.error("Evidence output must be outside bundle input and source repository")
    bundles = [directory(path) for path in sorted(root.rglob("*.bundle"))]
    cab_map = {}
    for bundle in bundles:
        for name in bundle["directoryNames"]:
            if re.fullmatch(r"CAB-[0-9a-fA-F]+", name):
                key = name.lower()
                if key in cab_map and cab_map[key] != bundle["file"]:
                    raise ValueError(f"Ambiguous CAB identifier: {name}")
                cab_map[key] = bundle["file"]
    missing = set()
    if args.missing_log:
        log = args.missing_log.read_text(encoding="utf-8-sig")
        missing = {name.lower() for name in re.findall(r"Dependency 'archive:/(CAB-[0-9a-fA-F]+)/", log)}
    selected = sorted({cab_map[name] for name in missing if name in cab_map})
    result = {"bundleCount": len(bundles), "cabCount": len(cab_map), "bundles": bundles,
              "missingCabCount": len(missing), "resolvedBundlePaths": selected,
              "resolvedBundleBytes": sum(Path(path).stat().st_size for path in selected),
              "unresolvedCabIds": sorted(missing - cab_map.keys()),
              "method": "UnityFS directory metadata only; asset payload blocks not read/decompressed"}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key not in ("bundles", "resolvedBundlePaths")}, indent=2))


if __name__ == "__main__":
    main()
