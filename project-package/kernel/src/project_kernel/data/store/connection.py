"""SQLite file connections that preserve literal filesystem paths."""

import sqlite3
from pathlib import Path


def open_read_only(path: Path, *, immutable: bool = False) -> sqlite3.Connection:
    """Encode a literal path before appending SQLite's query parameters."""
    uri = Path(path).absolute().as_uri()
    if not uri.startswith("file:///"):
        # Represent a Windows UNC name as an absolute path with empty URI authority.
        uri = "file://" + uri.removeprefix("file:")
    parameters = "mode=ro&immutable=1" if immutable else "mode=ro"
    return sqlite3.connect(f"{uri}?{parameters}", uri=True, isolation_level=None)
