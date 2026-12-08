"""Trusted host adapter for the optional, local Store binding of a portable project."""

import argparse
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from ...application.portable_binding import BindingConflict, bind_project, result
from ...application.project_workbench import CAPABILITY
from ...contracts.dto import ResolvedScope
from ...contracts.errors import KernelError
from ...data.store.store import Store


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("status", "apply"))
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--host-authorized-write", action="store_true",
                        help="The calling host already authorized this project-scoped operator effect.")
    for name in ("project-id", "store-id", "session-id", "principal-id"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        if (config["project_id"], config["store_id"]) != (args.project_id, args.store_id):
            raise BindingConflict("项目配置与当前工作库不匹配。")
        apply = args.action == "apply"
        if apply and config.get("allow_commands", args.host_authorized_write) is not True:
            raise BindingConflict("当前项目配置仅允许读取。")
        if "project.read" not in config.get("capabilities", []):
            raise BindingConflict("当前项目未开放项目资料读取。")
        path = Path(config["store_path"])
        if not path.is_absolute() or not path.is_file():
            raise BindingConflict("当前绑定的工作库不可用。")
        data = json.load(sys.stdin)
        caps = {"project.read", CAPABILITY} if apply else {"project.read"}
        scope = ResolvedScope(args.project_id, args.store_id, args.principal_id, frozenset(caps),
                              config["mode"], session_id=args.session_id)
        with closing(Store.open_project(path, args.project_id, args.store_id,
                                        read_only=not apply, require_identity=True)) as store:
            answer = bind_project(store, scope, data, apply=apply)
    except BindingConflict as error:
        answer = result("conflict", str(error))
    except (ValueError, TypeError, KeyError, KernelError, OSError, sqlite3.Error):
        answer = result("error", "工作库未能核对这次关联。工程文件可独立打开。")
    print(json.dumps(answer, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
