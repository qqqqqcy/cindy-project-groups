import hashlib
import io
import json
import re
import sys
from pathlib import Path, PurePosixPath
from zipfile import ZipFile


def stage_release(artifact_path, expected_commit, destination):
    with ZipFile(artifact_path) as artifact:
        build = json.loads(artifact.read("build.json"))
        plugin_id, version = build["id"], build["version"]
        if plugin_id != "project-groups" or not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
            raise ValueError("Unexpected plugin ID or version")
        package_name = f"{plugin_id}-{version}.cindy"
        if build["commit"] != expected_commit or build["packageName"] != package_name:
            raise ValueError("Artifact does not match the selected commit")
        if sorted(artifact.namelist()) != sorted(["build.json", package_name]):
            raise ValueError("Unexpected files in the workflow artifact")
        package = artifact.read(package_name)
        if hashlib.sha256(package).hexdigest() != build["sha256"]:
            raise ValueError("Package checksum mismatch")

    with ZipFile(io.BytesIO(package)) as archive:
        manifest = json.loads(archive.read("ghost.json"))
        if manifest["id"] != plugin_id or manifest["version"] != version:
            raise ValueError("Manifest does not match the build metadata")
        notes = manifest.get("releaseNotes")
        names = archive.namelist()
        for name in names:
            path = PurePosixPath(name)
            if not path.parts or path.as_posix() != name or "\\" in name or any(
                part.startswith(".") or part in ("/", "node_modules") or part.endswith(".cindy") for part in path.parts
            ):
                raise ValueError(f"Unexpected package path {name!r}")
        if len(set(names)) != len(names):
            raise ValueError("Package contains duplicate files")

        destination.mkdir()
        for name in names:
            path = destination / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(archive.read(name))

    print(json.dumps({"id": plugin_id, "version": version, "commit": expected_commit, "releaseNotes": notes}, ensure_ascii=False))


if __name__ == "__main__":
    artifact_path, expected_commit, destination = sys.argv[1:]
    stage_release(Path(artifact_path), expected_commit, Path(destination))
