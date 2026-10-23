"""Normalize numeric defaults in five AssetRipper dummy shaders, never raw exports."""
import argparse
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import re


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    args = parser.parse_args()
    project = args.project.resolve(strict=True)
    compile_record = project.parent / (project.name + "-compile") / "result.json"
    record = json.loads(compile_record.read_text(encoding="utf-8-sig"))
    if Path(record["workingProject"]).resolve() != project:
        raise ValueError("Only a prepared working project may be repaired.")
    if project == Path(record["rawProject"]).resolve():
        raise ValueError("Preserve the raw export.")
    expected = {
        "BaseShaders_Characters_sh_amp_ch_HangedmanWings.shader",
        "sh_amp_Grass.shader",
        "sh_amp_ch_Base_Skin.shader",
        "sh_amp_ch_Clothes_Silk.shader",
        "sh_amp_ch_Clothes_CottonWool.shader",
    }
    number = re.compile(r"(?<![\w.])[-+]?\d+(?:\.\d+)?[Ee][-+]?\d+(?![\w.])")
    default = re.compile(r"(?m)^(\s*\[ASEDiffusionProfile\(_DiffusionProfile\)\] _DiffusionProfile_asset \(\"DiffusionProfile\", Vector\) = \()([^\r\n)]+)(\))")
    edits = []
    for path in (project / "Assets").rglob("*.shader"):
        if path.name not in expected:
            continue
        path.resolve().relative_to(project)
        original = path.read_bytes()
        text = original.decode("utf-8-sig")
        if "return _MainTex.Sample(sampler_MainTex, input.uv.xy);" not in text:
            raise ValueError(f"Expected dummy shader template changed: {path.name}")
        count = 0

        def rewrite(match):
            nonlocal count
            values, found = number.subn(lambda n: format(Decimal(n.group()), "f"), match[2])
            count += found
            return match[1] + values + match[3]

        repaired = default.sub(rewrite, text)
        if count:
            updated = repaired.encode("utf-8")
            edits.append((path, updated, {
                "file": path.relative_to(project).as_posix(),
                "numericDefaults": count,
                "beforeSha256": hashlib.sha256(original).hexdigest(),
                "afterSha256": hashlib.sha256(updated).hexdigest(),
            }))
    # Inspect every candidate before writing any changes.
    for path, updated, _ in edits:
        path.write_bytes(updated)
    result = {
        "checkedUtc": datetime.now(timezone.utc).isoformat(),
        "workingProject": str(project),
        "method": "Exact decimal expansion of scientific-notation diffusion-profile vector defaults in known dummy shader templates; shader logic unchanged",
        "changes": [item[2] for item in edits],
        "originalShadersRecovered": False,
    }
    evidence = project.parent / (project.name + "-shader-repair-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ") + ".json")
    evidence.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(f"Normalized {sum(item[2]['numericDefaults'] for item in edits)} defaults in {len(edits)} dummy shaders. Evidence: {evidence}")


if __name__ == "__main__":
    main()
