"""Locate source-owned contracts or their byte-identical wheel resources."""

from pathlib import Path


def contracts_root() -> Path:
    packaged = Path(__file__).resolve().parents[1] / "_resources" / "contracts"
    source = Path(__file__).resolve().parents[3] / "contracts"
    for candidate in (packaged, source):
        if (candidate / "v1" / "command-catalog.json").is_file():
            return candidate
    raise FileNotFoundError("project-kernel contract resources are missing")
