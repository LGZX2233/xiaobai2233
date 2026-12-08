"""Bounded, synchronous JSON-line transport to an explicitly launched process."""

from __future__ import annotations

import math
import os
import queue
import subprocess
import threading
import time
from collections.abc import Mapping, Sequence

from ..rpc.framing import MAX_FRAME_BYTES_DEFAULT, FrameError, decode_frame


class StdioTransport:
    """Keep response IDs aligned even when an earlier response arrives late.

    The launcher is trusted configuration, never a tool argument. Stderr is
    inherited and stdout is reserved for protocol. No command is retried here.
    """

    def __init__(
        self,
        command: Sequence[str],
        *,
        cwd=None,
        env: Mapping[str, str] | None = None,
        timeout: float = 30,
        close_timeout: float = 5,
        max_frame_bytes: int = MAX_FRAME_BYTES_DEFAULT,
    ):
        if (
            isinstance(command, (str, bytes))
            or not command
            or not all(isinstance(x, str) for x in command)
        ):
            raise ValueError("command must be an explicit argument sequence")
        if not all(math.isfinite(v) and v > 0 for v in (timeout, close_timeout)):
            raise ValueError("timeouts must be positive and finite")
        if max_frame_bytes < 1024:
            raise ValueError("max_frame_bytes must be at least 1024")
        self.timeout, self.close_timeout = timeout, close_timeout
        self.max_frame_bytes = max_frame_bytes
        self._request_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._pending = None
        self._failure = None
        self._closed = False
        self._outgoing = queue.Queue(maxsize=1)
        self.forced_shutdown = False
        process_env = dict(os.environ if env is None else env)
        process_env["PYTHONDONTWRITEBYTECODE"] = "1"
        self.process = subprocess.Popen(
            list(command),
            cwd=cwd,
            env=process_env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            shell=False,
        )
        self._reader = threading.Thread(target=self._read, name="kernel-stdio-reader", daemon=True)
        self._writer = threading.Thread(target=self._write, name="kernel-stdio-writer", daemon=True)
        self._reader.start()
        self._writer.start()

    def _fail(self, exc):
        with self._state_lock:
            self._failure = exc
            if self._pending is not None:
                try:
                    self._pending[1].put_nowait(exc)
                except queue.Full:
                    pass

    def _write(self):
        try:
            while (frame := self._outgoing.get()) is not None:
                self.process.stdin.write(frame)
                self.process.stdin.flush()
        except (OSError, ValueError) as exc:
            self._fail(exc)
        finally:
            try:
                self.process.stdin.close()
            except OSError:
                pass

    def _read(self):
        try:
            while True:
                frame = self.process.stdout.readline(self.max_frame_bytes + 1)
                if not frame:
                    raise EOFError("kernel process closed its protocol stream")
                if not frame.endswith(b"\n"):
                    raise FrameError("kernel response is oversized or incomplete")
                message = decode_frame(frame, self.max_frame_bytes)
                with self._state_lock:
                    if self._pending is not None and message.get("id") == self._pending[0]:
                        try:
                            self._pending[1].put_nowait(frame)
                        except queue.Full:
                            pass
                    # A response to a timed-out request is never the next response.
        except (OSError, ValueError, EOFError) as exc:
            self._fail(exc)

    def __call__(self, frame: bytes) -> bytes:
        request = decode_frame(frame, self.max_frame_bytes)
        if (
            not frame.endswith(b"\n")
            or frame.count(b"\n") != 1
            or not isinstance(request.get("id"), str)
        ):
            raise FrameError("transport requires exactly one request frame with a string ID")
        deadline = time.monotonic() + self.timeout
        if not self._request_lock.acquire(timeout=self.timeout):
            raise TimeoutError("kernel request deadline exceeded while waiting for transport slot")
        try:
            if deadline <= time.monotonic():
                raise TimeoutError("kernel request deadline exceeded before transport dispatch")
            response = queue.Queue(maxsize=1)
            with self._state_lock:
                if self._closed or self._failure is not None:
                    raise OSError("kernel transport is closed or unavailable") from self._failure
                self._pending = (request["id"], response)
            try:
                try:
                    self._outgoing.put_nowait(frame)
                except queue.Full as exc:
                    raise OSError("kernel process is not consuming requests") from exc
                try:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise queue.Empty
                    result = response.get(timeout=remaining)
                except queue.Empty as exc:
                    raise TimeoutError("kernel response deadline exceeded") from exc
                if isinstance(result, BaseException):
                    if isinstance(result, FrameError):
                        raise result
                    raise OSError("kernel process disconnected") from result
                return result
            finally:
                with self._state_lock:
                    self._pending = None
        finally:
            self._request_lock.release()

    def close(self) -> int:
        """Send EOF, wait for finalizers, then bound shutdown if necessary."""
        acquired = self._request_lock.acquire(timeout=self.close_timeout)
        if not acquired:
            self.forced_shutdown = True
            with self._state_lock:
                self._closed = True
                self._failure = OSError("transport shutdown deadline exceeded")
                if self._pending is not None:
                    try:
                        self._pending[1].put_nowait(self._failure)
                    except queue.Full:
                        pass
            return self._terminate_process()
        try:
            if self._closed:
                return self.process.returncode
            with self._state_lock:
                self._closed = True
            try:
                self._outgoing.put_nowait(None)
            except queue.Full:
                pass
            try:
                code = self.process.wait(timeout=self.close_timeout)
            except subprocess.TimeoutExpired:
                self.forced_shutdown = True
                code = self._terminate_process()
            self._reader.join(timeout=self.close_timeout)
            self._writer.join(timeout=self.close_timeout)
            if not self._reader.is_alive():
                self.process.stdout.close()
            else:
                self.forced_shutdown = True
            return code
        finally:
            self._request_lock.release()

    def _terminate_process(self) -> int:
        if self.process.poll() is None:
            self.process.terminate()
        try:
            return self.process.wait(timeout=self.close_timeout)
        except subprocess.TimeoutExpired:
            self.process.kill()
            return self.process.wait(timeout=self.close_timeout)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()
