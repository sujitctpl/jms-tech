"""Safe read-modify-write for camera_config.json.

The file is written by the backend (dashboard settings, department sync) and by every detector process
(drawing on the detector window). Without coordination two writers can read the same version and the
second write silently drops the first one's change, and a reader can catch a half-written file.

`locked_json(path)` holds a cross-process lock file for the whole read-modify-write, and the new
content is written to a temp file and swapped in with os.replace, so readers always see a complete file.
"""
import json
import os
import threading
import time
from contextlib import contextmanager
from typing import Any, Dict, Iterator

from app.core.logging import logger

LOCK_WAIT_SECONDS = 10.0  # > several busy-file retry windows (write_json_atomic), so queued writers wait their turn
STALE_LOCK_SECONDS = 30.0


def _acquire(lock_path: str, wait_seconds: float = LOCK_WAIT_SECONDS) -> bool:
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            return True
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(lock_path) > STALE_LOCK_SECONDS:
                    os.remove(lock_path)  # holder crashed; take over
                    continue
            except OSError:
                pass  # lock vanished between checks; retry below
        except PermissionError:
            # Windows: the previous holder's lock file is still being deleted. Busy, not fatal.
            pass
        except OSError as e:
            logger.warning("Cannot create lock %s: %s", lock_path, e)
            return False
        if time.monotonic() >= deadline:
            return False
        time.sleep(min(0.02, max(0.002, wait_seconds / 10.0)))


def write_json_atomic(path: str, data: Dict[str, Any]) -> None:
    """Writes via a temp file + os.replace so readers never see a partial file.

    On Windows os.replace is refused while any process has the target open (detectors read it every
    few seconds), so it is retried for ~2 s. If the file is still busy after that, it is written in
    place rather than dropping the change; readers that catch it half-written just retry
    (ZoneManager.check_and_reload_config only records a version after it parses).
    """
    text = json.dumps(data, indent=2)
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    delay = 0.005
    deadline = time.monotonic() + 2.0
    while True:
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                break
            time.sleep(delay)
            delay = min(delay * 2, 0.1)
    try:
        os.remove(tmp)
    except OSError:
        pass
    logger.warning("%s stayed busy; writing it in place", path)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def read_json(path: str) -> Dict[str, Any]:
    if not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    return data if isinstance(data, dict) else {}


@contextmanager
def config_lock(path: str) -> Iterator[None]:
    """Holds the cross-process lock for `path`. Use around a read-modify-write of the file.

    If the lock cannot be taken in LOCK_WAIT_SECONDS the update still goes ahead (with a warning)
    rather than losing the user's change.
    """
    lock_path = f"{path}.lock"
    locked = _acquire(lock_path)
    if not locked:
        logger.warning("Timed out waiting for %s; writing without the lock", lock_path)
    try:
        yield
    finally:
        if locked:
            try:
                os.remove(lock_path)
            except OSError:
                pass


@contextmanager
def try_config_lock(path: str, wait_seconds: float) -> Iterator[bool]:
    """Like config_lock, but for writers that must not stall (a detector's frame loop): waits at most
    `wait_seconds` and yields False instead of proceeding unlocked. The caller then skips this write
    and retries later."""
    lock_path = f"{path}.lock"
    locked = _acquire(lock_path, wait_seconds)
    try:
        yield locked
    finally:
        if locked:
            try:
                os.remove(lock_path)
            except OSError:
                pass


@contextmanager
def locked_json(path: str) -> Iterator[Dict[str, Any]]:
    """Yields the parsed file; whatever the caller leaves in the dict is written back on a clean exit.

    Raises ValueError if the existing file is not valid JSON, so a corrupt file is never overwritten
    with a near-empty one.
    """
    with config_lock(path):
        data = read_json(path)
        yield data
        write_json_atomic(path, data)
