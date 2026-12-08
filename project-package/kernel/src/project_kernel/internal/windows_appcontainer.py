"""Explicit Windows AppContainer host backend; optional pywin32 dependency.

This backend enforces Windows token/ACL boundaries and Job process ownership.
AppContainer also has OS-managed storage and ambient platform grants, so its
advertised level is partial, never a universal filesystem/network sandbox.
The trusted host supplies an already-prepared runtime and immutable command.
"""

from __future__ import annotations

import ctypes as C
import math
import os
import secrets
import stat
import subprocess
import threading
import time
import uuid
from ctypes import wintypes as W
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ..contracts.dto import ExecutionHandle, ExecutionOutcome, ProviderCapabilities
from ..mode_policy import ModePolicy


class _Startup(C.Structure):
    _fields_ = [
        ("cb", W.DWORD),
        ("reserved", W.LPWSTR),
        ("desktop", W.LPWSTR),
        ("title", W.LPWSTR),
        ("x", W.DWORD),
        ("y", W.DWORD),
        ("xsize", W.DWORD),
        ("ysize", W.DWORD),
        ("xchars", W.DWORD),
        ("ychars", W.DWORD),
        ("fill", W.DWORD),
        ("flags", W.DWORD),
        ("show", W.WORD),
        ("reserved2", W.WORD),
        ("reserved_pointer", W.LPVOID),
        ("stdin", W.HANDLE),
        ("stdout", W.HANDLE),
        ("stderr", W.HANDLE),
    ]


class _StartupEx(C.Structure):
    _fields_ = [("startup", _Startup), ("attributes", W.LPVOID)]


class _Process(C.Structure):
    _fields_ = [("process", W.HANDLE), ("thread", W.HANDLE), ("pid", W.DWORD), ("tid", W.DWORD)]


class _Capabilities(C.Structure):
    _fields_ = [
        ("sid", W.LPVOID),
        ("capabilities", W.LPVOID),
        ("count", W.DWORD),
        ("reserved", W.DWORD),
    ]


def _plain_directory(path):
    raw = Path(os.path.abspath(path))
    for item in (raw, *raw.parents):
        if item.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("sandbox host directories cannot contain reparse points")
    if not raw.is_dir():
        raise ValueError("sandbox host directory is missing")
    return raw


class _Windows:
    def __init__(self):
        if os.name != "nt":
            raise OSError("AppContainer requires Windows")
        import ntsecuritycon
        import win32api
        import win32con
        import win32event
        import win32job
        import win32process
        import win32security

        self.access = ntsecuritycon
        self.api, self.con, self.event = win32api, win32con, win32event
        self.job, self.process, self.security = win32job, win32process, win32security
        self.kernel = C.WinDLL("kernel32", use_last_error=True)
        self.userenv = C.WinDLL("userenv", use_last_error=True)
        self.advapi = C.WinDLL("advapi32", use_last_error=True)
        self.kernel.CloseHandle.argtypes = [W.HANDLE]
        self.kernel.WaitForSingleObject.argtypes = [W.HANDLE, W.DWORD]
        self.kernel.GetExitCodeProcess.argtypes = [W.HANDLE, C.POINTER(W.DWORD)]
        self.kernel.ResumeThread.argtypes = [W.HANDLE]
        self.kernel.TerminateProcess.argtypes = [W.HANDLE, W.UINT]
        self.kernel.LocalFree.argtypes = [W.LPVOID]
        self.kernel.LocalFree.restype = W.LPVOID
        self.kernel.InitializeProcThreadAttributeList.argtypes = [
            W.LPVOID,
            W.DWORD,
            W.DWORD,
            C.POINTER(C.c_size_t),
        ]
        self.kernel.UpdateProcThreadAttribute.argtypes = [
            W.LPVOID,
            W.DWORD,
            C.c_size_t,
            W.LPVOID,
            C.c_size_t,
            W.LPVOID,
            W.LPVOID,
        ]
        self.kernel.DeleteProcThreadAttributeList.argtypes = [W.LPVOID]
        self.kernel.CreateProcessW.argtypes = [
            W.LPCWSTR,
            W.LPWSTR,
            W.LPVOID,
            W.LPVOID,
            W.BOOL,
            W.DWORD,
            W.LPVOID,
            W.LPCWSTR,
            C.POINTER(_StartupEx),
            C.POINTER(_Process),
        ]
        self.userenv.CreateAppContainerProfile.argtypes = [
            W.LPCWSTR,
            W.LPCWSTR,
            W.LPCWSTR,
            W.LPVOID,
            W.DWORD,
            C.POINTER(W.LPVOID),
        ]
        self.userenv.DeleteAppContainerProfile.argtypes = [W.LPCWSTR]
        self.advapi.ConvertSidToStringSidW.argtypes = [W.LPVOID, C.POINTER(W.LPWSTR)]
        self.advapi.GetTokenInformation.argtypes = [
            W.HANDLE,
            W.DWORD,
            W.LPVOID,
            W.DWORD,
            C.POINTER(W.DWORD),
        ]
        self.advapi.FreeSid.argtypes = [W.LPVOID]
        self.advapi.FreeSid.restype = W.LPVOID

    def grant(self, path, sid, access, *, writable=False):
        security = self.security
        descriptor = security.GetNamedSecurityInfo(
            str(path), security.SE_FILE_OBJECT, security.DACL_SECURITY_INFORMATION
        )
        acl = descriptor.GetSecurityDescriptorDacl()
        owner = descriptor.GetSecurityDescriptorOwner()
        if owner is None:
            owner = security.GetFileSecurity(
                str(path), security.OWNER_SECURITY_INFORMATION
            ).GetSecurityDescriptorOwner()
        acl.AddAccessAllowedAceEx(security.ACL_REVISION_DS, 3, self.access.FILE_ALL_ACCESS, owner)
        acl.AddAccessAllowedAceEx(security.ACL_REVISION_DS, 3, access, sid)
        security.SetNamedSecurityInfo(
            str(path),
            security.SE_FILE_OBJECT,
            security.DACL_SECURITY_INFORMATION,
            None,
            None,
            acl,
            None,
        )
        if writable:
            label = security.ConvertStringSecurityDescriptorToSecurityDescriptor(
                "S:(ML;OICI;NW;;;LW)", security.SDDL_REVISION_1
            )
            security.SetNamedSecurityInfo(
                str(path),
                security.SE_FILE_OBJECT,
                security.LABEL_SECURITY_INFORMATION,
                None,
                None,
                None,
                label.GetSecurityDescriptorSacl(),
            )

    def launch(self, executable, argv, cwd, sid_pointer):
        kernel = self.kernel
        size = C.c_size_t()
        kernel.InitializeProcThreadAttributeList(None, 1, 0, C.byref(size))
        attributes = C.create_string_buffer(size.value)
        if not kernel.InitializeProcThreadAttributeList(attributes, 1, 0, C.byref(size)):
            raise C.WinError(C.get_last_error())
        capabilities = _Capabilities(sid_pointer, None, 0, 0)
        startup = _StartupEx()
        startup.startup.cb = C.sizeof(startup)
        startup.attributes = C.addressof(attributes)
        info = _Process()
        env = {
            "SystemRoot": os.environ["SystemRoot"],
            "TEMP": str(cwd),
            "TMP": str(cwd),
            "LOCALAPPDATA": str(cwd),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        environment = C.create_unicode_buffer(
            chr(0).join(k + "=" + v for k, v in sorted(env.items())) + chr(0) * 2
        )
        try:
            if not kernel.UpdateProcThreadAttribute(
                attributes, 0, 0x00020009, C.byref(capabilities), C.sizeof(capabilities), None, None
            ):
                raise C.WinError(C.get_last_error())
            command = C.create_unicode_buffer(subprocess.list2cmdline([str(executable), *argv]))
            if not kernel.CreateProcessW(
                str(executable),
                command,
                None,
                None,
                False,
                0x00080000 | 0x00000400 | 0x08000000 | 0x00000004,
                environment,
                str(cwd),
                C.byref(startup),
                C.byref(info),
            ):
                raise C.WinError(C.get_last_error())
            return info
        finally:
            kernel.DeleteProcThreadAttributeList(attributes)


@dataclass
class _Run:
    handle: ExecutionHandle
    scope_key: tuple
    profile: str
    job: object
    process: int
    pid: int
    appcontainer: bool
    started: float
    timed_out: bool = False
    lock: object = field(default_factory=threading.Lock)
    deadline_event: object = field(default_factory=threading.Event)
    termination_code: int | None = None
    termination_api_succeeded: bool = False
    termination_process_handles: list[object] = field(default_factory=list)
    termination_observation_complete: bool = True
    termination_total_processes_before: int | None = None
    cleaned: bool = False
    outcome: ExecutionOutcome | None = None
    cleanup_hresult: int | None = None


class WindowsAppContainerExecutor:
    """Trusted explicit host configuration; no default CLI/provider registration.

    Runtime and execution_base must be dedicated host-owned trees. command is a
    trusted callable(operation, output_path) returning argv excluding executable.
    Runtime access is read/execute, output access is per-attempt Modify, no
    network capabilities are requested. Existing AppContainer/platform storage
    grants remain possible; this is a partial backend, not production approval.
    """

    provider_id = "windows-appcontainer"

    def __init__(
        self,
        *,
        runtime_root,
        executable,
        execution_base,
        command,
        root_resolver,
        cancel_timeout=5,
        max_runtime_seconds=1800,
    ):
        self._windows = _Windows()
        self.runtime_root = _plain_directory(runtime_root)
        self.execution_base = _plain_directory(execution_base)
        self.executable = Path(executable).resolve(strict=True)
        if not self.executable.is_relative_to(self.runtime_root) or not self.executable.is_file():
            raise ValueError("executable must be in the dedicated runtime tree")
        if self.runtime_root.is_relative_to(
            self.execution_base
        ) or self.execution_base.is_relative_to(self.runtime_root):
            raise ValueError("runtime and execution trees must be disjoint")
        if (
            not callable(command)
            or not callable(root_resolver)
            or isinstance(cancel_timeout, bool)
            or not isinstance(cancel_timeout, (int, float))
            or not 0 < cancel_timeout <= 60
            or isinstance(max_runtime_seconds, bool)
            or not isinstance(max_runtime_seconds, (int, float))
            or not math.isfinite(max_runtime_seconds)
            or not 1 <= max_runtime_seconds <= 86400
        ):
            raise ValueError("explicit callbacks and bounded runtime/cancellation limits required")
        self.command, self.root_resolver = command, root_resolver
        self.cancel_timeout = cancel_timeout
        self.max_runtime_seconds = float(max_runtime_seconds)
        self._capability_expires_at = (
            datetime.now(timezone.utc) + timedelta(minutes=5)
        ).isoformat().replace("+00:00", "Z")
        self._runs = {}
        self._closed = False
        self.start_calls = 0
        self.observations = []

    def capabilities(self):
        return ProviderCapabilities(
            self.provider_id,
            ("attempt.start", "attempt.cancel"),
            "partial",
            can_cancel=True,
            can_query_effect=True,
            provenance="windows-appcontainer:explicit-test-profile",
            expires_at=self._capability_expires_at,
        )

    @staticmethod
    def _scope(scope):
        return (
            scope.project_id,
            scope.store_id,
            scope.principal_id,
            scope.mode,
            scope.workspace_id,
            scope.session_id,
            scope.task_id,
            scope.attempt_id,
        )

    def _run(self, scope, handle):
        run = self._runs.get(handle.execution_handle_id)
        if run is None:
            return None
        if run.handle != handle or run.scope_key != self._scope(scope):
            raise ValueError("foreign execution handle or scope")
        return run

    def start(self, packet_ref, operation, root_ref, scope, epoch):
        """Start the explicitly configured partial provider in test mode."""
        return self._start_impl(packet_ref, operation, root_ref, scope, epoch)

    def start_scoped(self, packet_ref, operation, root_ref, scope, epoch, *, boundary):
        """Start only after the trusted execution boundary has been rechecked.

        This is a distinct entry point used by bound execution flows.  It does
        not upgrade AppContainer's advertised `partial` level and it rejects a
        boundary that was not persisted into the dispatch identity.
        """
        from ..domain.attempt.scope_boundary import ScopeBoundary

        if not isinstance(boundary, ScopeBoundary):
            raise ValueError("scoped start requires a ScopeBoundary")
        boundary._check_root()
        if (
            operation.get("dispatch_effective_scope") != boundary.description
            or operation.get("dispatch_effective_scope_digest") != boundary.digest
        ):
            raise ValueError("operation effective scope differs from the supplied boundary")
        return self._start_impl(
            packet_ref, operation, root_ref, scope, epoch, boundary=boundary
        )

    def _start_impl(self, packet_ref, operation, root_ref, scope, epoch, *, boundary=None):
        if self._closed:
            raise RuntimeError("provider is closed")
        if not ModePolicy.allows_appcontainer(scope.mode):
            raise ValueError("this backend is currently accepted only for explicit test mode")
        if packet_ref.project_id != scope.project_id or root_ref.project_id != scope.project_id:
            raise ValueError("foreign packet or root")
        root = _plain_directory(self.root_resolver(root_ref))
        if boundary is not None and Path(boundary.description["root"]).resolve() != root:
            raise ValueError("scoped boundary root differs from the execution root")
        output = _plain_directory(operation["output_root_path"])
        if root == self.execution_base or not root.is_relative_to(self.execution_base):
            raise ValueError("execution root is outside the configured base")
        if output == root or not output.is_relative_to(root):
            raise ValueError("output must be a dedicated descendant of the execution root")
        if any(output.iterdir()):
            raise ValueError("output directory must be fresh")
        if (
            operation["packet_ref"] != packet_ref.to_dict()
            or operation["execution_root_ref"] != root_ref.to_dict()
        ):
            raise ValueError("operation references differ")
        aid = operation["attempt_id"]
        if any(run.handle.attempt_id == aid for run in self._runs.values()):
            raise ValueError("attempt already started; observe the existing handle")
        configured = self.command(dict(operation), output)
        if isinstance(configured, (str, bytes)):
            raise ValueError("trusted command must provide an argv sequence")
        argv = tuple(configured)
        if not argv or any(not isinstance(value, str) or chr(0) in value for value in argv):
            raise ValueError("trusted command must provide a nonempty string argv")
        windows = self._windows
        profile = "kernel-attempt-" + uuid.uuid4().hex
        pointer = W.LPVOID()
        hr = windows.userenv.CreateAppContainerProfile(
            profile, profile, "Kernel isolated test attempt", None, 0, C.byref(pointer)
        )
        if hr < 0:
            raise OSError(f"CreateAppContainerProfile: 0x{hr & 0xFFFFFFFF:08X}")
        job = info = None
        transferred = False
        try:
            sid_text = W.LPWSTR()
            if not windows.advapi.ConvertSidToStringSidW(pointer, C.byref(sid_text)):
                raise C.WinError(C.get_last_error())
            try:
                sid = windows.security.ConvertStringSidToSid(sid_text.value)
                sid_string = sid_text.value
            finally:
                windows.kernel.LocalFree(C.cast(sid_text, W.LPVOID))
            windows.grant(
                self.runtime_root,
                sid,
                windows.access.FILE_GENERIC_READ | windows.access.FILE_GENERIC_EXECUTE,
            )
            windows.grant(
                output,
                sid,
                windows.access.FILE_GENERIC_READ
                | windows.access.FILE_GENERIC_WRITE
                | windows.access.FILE_GENERIC_EXECUTE
                | windows.access.DELETE
                | 0x40,
                writable=True,
            )
            job = windows.job.CreateJobObject(None, profile)
            limits = windows.job.QueryInformationJobObject(
                job, windows.job.JobObjectExtendedLimitInformation
            )
            limits["BasicLimitInformation"]["LimitFlags"] = (
                windows.job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            )
            windows.job.SetInformationJobObject(
                job, windows.job.JobObjectExtendedLimitInformation, limits
            )
            info = windows.launch(self.executable, argv, output, pointer)
            windows.job.AssignProcessToJobObject(job, info.process)
            token = windows.security.OpenProcessToken(info.process, windows.con.TOKEN_QUERY)
            try:
                actual = W.DWORD()
                length = W.DWORD()
                if (
                    not windows.advapi.GetTokenInformation(
                        int(token), 29, C.byref(actual), 4, C.byref(length)
                    )
                    or actual.value != 1
                ):
                    raise RuntimeError("launched process is not an AppContainer")
            finally:
                token.Close()
            handle = ExecutionHandle(
                "ac-handle-" + uuid.uuid4().hex,
                self.provider_id,
                str(info.pid),
                aid,
                aid,
                epoch,
                datetime.now(timezone.utc).isoformat(),
            )
            run = _Run(
                handle,
                self._scope(scope),
                profile,
                job,
                info.process,
                info.pid,
                True,
                time.monotonic(),
            )
            if windows.kernel.ResumeThread(info.thread) == 0xFFFFFFFF:
                raise C.WinError(C.get_last_error())
            self._runs[handle.execution_handle_id] = run
            self.start_calls += 1
            self.observations.append(
                {
                    "attempt_id": aid,
                    "profile": profile,
                    "sid": sid_string,
                    "pid": info.pid,
                    "token_is_appcontainer": True,
                }
            )
            threading.Thread(
                target=self._watchdog,
                args=(scope, run),
                name="kernel-appcontainer-deadline",
                daemon=True,
            ).start()
            transferred = True
            return handle
        finally:
            windows.advapi.FreeSid(pointer)
            if info is not None:
                windows.kernel.CloseHandle(info.thread)
            if not transferred:
                if info is not None:
                    windows.kernel.TerminateProcess(info.process, 125)
                    windows.kernel.WaitForSingleObject(info.process, 2000)
                    windows.kernel.CloseHandle(info.process)
                if job is not None:
                    job.Close()
                windows.userenv.DeleteAppContainerProfile(profile)

    def _unknown(self, scope, handle, reason):
        return ExecutionOutcome(
            handle, "unknown", scope.mode, usage_unknown_reason=reason, completeness="unknown"
        )

    def poll(self, scope, handle):
        run = self._run(scope, handle)
        if run is None:
            return self._unknown(
                scope, handle, "provider restart or unknown handle; execution is never replayed"
            )
        with run.lock:
            if run.outcome is not None:
                return run.outcome
            if not run.timed_out and time.monotonic() - run.started >= self.max_runtime_seconds:
                return self._expire_run(scope, run)
            return self._poll_process(scope, run)

    def _watchdog(self, scope, run):
        remaining = max(0.0, run.started + self.max_runtime_seconds - time.monotonic())
        if run.deadline_event.wait(remaining):
            return
        with run.lock:
            if run.outcome is None and not run.cleaned:
                self._expire_run(scope, run)

    def _expire_run(self, scope, run):
        run.timed_out = True
        if not self._terminate(run):
            observed = self._poll_process(scope, run)
            if observed.status == "running":
                self.observations.append(
                    {"attempt_id": run.handle.attempt_id, "deadline_termination": "unconfirmed"}
                )
                return self._unknown(
                    scope,
                    run.handle,
                    "execution deadline exceeded; termination was not confirmed",
                )
            return observed
        deadline = time.monotonic() + self.cancel_timeout
        while time.monotonic() < deadline:
            observed = self._poll_process(scope, run)
            if observed.status != "running":
                return self._timeout_result(run, scope, observed)
            time.sleep(0.01)
        self.observations.append(
            {"attempt_id": run.handle.attempt_id, "deadline_termination": "exit_unconfirmed"}
        )
        return self._unknown(
            scope,
            run.handle,
            "execution deadline exceeded; process exit was not confirmed",
        )

    def _poll_process(self, scope, run):
        handle = run.handle
        windows = self._windows
        counts = windows.job.QueryInformationJobObject(
            run.job, windows.job.JobObjectBasicAccountingInformation
        )
        wait = windows.kernel.WaitForSingleObject(run.process, 0)
        if wait == 0xFFFFFFFF:
            return self._unknown(scope, handle, "process wait observation failed")
        if wait != 0 or counts["ActiveProcesses"] != 0:
            return ExecutionOutcome(
                handle, "running", scope.mode, usage_unknown_reason="worker has not terminated"
            )
        code = W.DWORD()
        if not windows.kernel.GetExitCodeProcess(run.process, C.byref(code)):
            return self._unknown(scope, handle, "process exit observation failed")
        run.outcome = self._terminal_outcome(run, scope.mode, counts, code.value)
        if run.timed_out and run.outcome.status != "unknown":
            run.outcome = self._timeout_result(run, scope, run.outcome)
        self._cleanup(run)
        return run.outcome

    @staticmethod
    def _timeout_result(run, scope, observed):
        if observed.status == "unknown":
            return observed
        outcome = ExecutionOutcome(
            run.handle,
            "failed",
            scope.mode,
            exit_code=observed.exit_code,
            usage_unknown_reason="execution deadline exceeded",
            duration_ms=int((time.monotonic() - run.started) * 1000),
            completeness="complete",
        )
        run.outcome = outcome
        return outcome

    def _terminal_outcome(self, run, mode, counts, exit_code):
        status = "completed" if exit_code == 0 else "failed"
        reason = "no model usage reported"
        if run.termination_code is not None:
            effect = self._termination_effect(run, counts, exit_code)
            if effect is True:
                status = "cancelled" if run.termination_api_succeeded else "unknown"
            elif effect is None:
                status = "unknown"
            if status == "unknown":
                reason = "process-tree termination outcome could not be attributed without guessing"
        return ExecutionOutcome(
            run.handle,
            status,
            mode,
            exit_code=exit_code,
            duration_ms=int((time.monotonic() - run.started) * 1000),
            usage_unknown_reason=reason,
            completeness="unknown" if status == "unknown" else "complete",
        )

    def _termination_effect(self, run, counts, root_exit_code):
        if root_exit_code == run.termination_code:
            return True
        complete = run.termination_observation_complete
        for process in run.termination_process_handles:
            try:
                exit_code = self._windows.process.GetExitCodeProcess(process)
            except Exception:
                complete = False
                continue
            if exit_code == run.termination_code:
                return True
        total = counts.get("TotalProcesses")
        if (
            run.termination_total_processes_before is None
            or total is None
            or total > run.termination_total_processes_before
        ):
            complete = False
        return False if complete else None

    @staticmethod
    def _close_termination_handles(run):
        for process in run.termination_process_handles:
            try:
                process.Close()
            except Exception:
                pass
        run.termination_process_handles.clear()

    def _cleanup(self, run):
        if run.cleaned:
            return
        run.job.Close()
        self._windows.kernel.CloseHandle(run.process)
        self._close_termination_handles(run)
        run.cleanup_hresult = self._windows.userenv.DeleteAppContainerProfile(run.profile)
        run.cleaned = True
        run.deadline_event.set()
        self.observations.append(
            {"attempt_id": run.handle.attempt_id, "profile_cleanup_hresult": run.cleanup_hresult}
        )

    def _terminate(self, run):
        if run.termination_api_succeeded:
            return True
        counts = self._windows.job.QueryInformationJobObject(
            run.job, self._windows.job.JobObjectBasicAccountingInformation
        )
        exited = self._windows.kernel.WaitForSingleObject(run.process, 0) == 0
        if exited and counts["ActiveProcesses"] == 0:
            return False
        self._close_termination_handles(run)
        termination_code = secrets.randbits(30) | 0x40000000
        run.termination_code = termination_code
        run.termination_api_succeeded = False
        run.termination_observation_complete = True
        run.termination_total_processes_before = counts.get("TotalProcesses")
        try:
            process_ids = tuple(
                self._windows.job.QueryInformationJobObject(
                    run.job, self._windows.job.JobObjectBasicProcessIdList
                )
            )
            if len(process_ids) < counts["ActiveProcesses"]:
                run.termination_observation_complete = False
            for pid in process_ids:
                if pid == run.pid:
                    continue
                try:
                    process = self._windows.api.OpenProcess(
                        self._windows.con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid
                    )
                except Exception:
                    run.termination_observation_complete = False
                else:
                    run.termination_process_handles.append(process)
        except Exception as exc:
            run.termination_observation_complete = False
            self.observations.append(
                {"attempt_id": run.handle.attempt_id, "termination_observation_error": repr(exc)}
            )
        try:
            result = self._windows.job.TerminateJobObject(run.job, termination_code)
        except Exception as exc:
            self.observations.append(
                {"attempt_id": run.handle.attempt_id, "termination_error": repr(exc)}
            )
            return False
        if result is not None and not bool(result):
            self.observations.append(
                {
                    "attempt_id": run.handle.attempt_id,
                    "termination_error": "TerminateJobObject returned false",
                }
            )
            return False
        run.termination_api_succeeded = True
        return True

    def cancel(self, scope, handle, reason):
        run = self._run(scope, handle)
        if run is None:
            return self._unknown(scope, handle, "unknown handle; cancellation not confirmed")
        with run.lock:
            prior = self._poll_process(scope, run)
            if prior.status != "running":
                return prior
            if not self._terminate(run):
                observed = self._poll_process(scope, run)
                if observed.status != "running":
                    return observed
                return self._unknown(scope, handle, "process tree cancellation request failed")
            deadline = time.monotonic() + self.cancel_timeout
            while time.monotonic() < deadline:
                result = self._poll_process(scope, run)
                if result.status != "running":
                    return result
                time.sleep(0.01)
            return self._unknown(scope, handle, "process tree cancellation has not been confirmed")

    def reconcile(self, scope, handle):
        return self.poll(scope, handle)

    def close(self):
        self._closed = True
        for run in self._runs.values():
            with run.lock:
                if not run.cleaned:
                    # Root termination can be signalled before Job accounting drops
                    # its last process. Observe that bounded bookkeeping delay first.
                    if self._windows.kernel.WaitForSingleObject(run.process, 0) == 0:
                        grace = time.monotonic() + min(0.1, self.cancel_timeout)
                        while time.monotonic() < grace:
                            counts = self._windows.job.QueryInformationJobObject(
                                run.job, self._windows.job.JobObjectBasicAccountingInformation
                            )
                            if counts["ActiveProcesses"] == 0:
                                break
                            time.sleep(0.005)
                    counts = self._windows.job.QueryInformationJobObject(
                        run.job, self._windows.job.JobObjectBasicAccountingInformation
                    )
                    terminal = (
                        self._windows.kernel.WaitForSingleObject(run.process, 0) == 0
                        and counts["ActiveProcesses"] == 0
                    )
                    if not terminal and not run.termination_api_succeeded:
                        self._terminate(run)
                    self._windows.kernel.WaitForSingleObject(
                        run.process, int(self.cancel_timeout * 1000)
                    )
                    counts = self._windows.job.QueryInformationJobObject(
                        run.job, self._windows.job.JobObjectBasicAccountingInformation
                    )
                    if counts["ActiveProcesses"] == 0:
                        code = W.DWORD()
                        if self._windows.kernel.GetExitCodeProcess(run.process, C.byref(code)):
                            run.outcome = self._terminal_outcome(
                                run, run.scope_key[3], counts, code.value
                            )
                        self._cleanup(run)
                    else:
                        run.deadline_event.set()
        return {
            "status": "succeeded"
            if all(r.cleaned and r.cleanup_hresult == 0 for r in self._runs.values())
            else "unknown"
        }
