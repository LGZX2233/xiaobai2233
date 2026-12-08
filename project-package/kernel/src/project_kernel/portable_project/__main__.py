"""Single request over UTF-8 stdin/stdout for local host adapters."""

import argparse
import json
import sys

from .service import run


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("inspect", "read", "save", "open"))
    operation = parser.parse_args().operation
    try:
        request = json.loads(sys.stdin.buffer.read(8 * 1024 * 1024 + 1).decode("utf-8-sig"))
    except (UnicodeError, ValueError):
        request = None
    result = run(operation, request)
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8") + b"\n")


if __name__ == "__main__":
    main()
