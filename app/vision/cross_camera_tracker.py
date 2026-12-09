import json
import os
import time
from typing import Dict, Optional, Set, Tuple

from app.core.config_file import try_config_lock

# A save waits at most this long for another camera process to finish its own (millisecond) write,
# so the detector's frame loop is never stalled; a skipped save is retried on the next call.
_LOCK_WAIT_S = 0.05
_REPLACE_RETRY_S = 0.1
_PURGE_AFTER_S = 86400.0


def _newer(a: Optional[dict], b: Optional[dict]) -> bool:
    """True when entry a should replace entry b (b missing, or a seen at the same time or later)."""
    if not b:
        return True
    if not a:
        return False
    return float(a.get("last_seen_ts", 0)) >= float(b.get("last_seen_ts", 0))


class CrossCameraTracker:
    """
    Maintains unified tracking identities and continuous timers across multiple camera channels.
    When a staff member or visitor moves between cameras (e.g. Camera 101 -> Camera 201):
    1. Preserves their initial global track ID (e.g. #7).
    2. Preserves their continuous arrival timer (e.g. 04:24 -> 04:30), preventing stopwatch resets to 00:00.
    Synchronizes across independent Python detector processes through one JSON file.

    Every save is a locked read-merge-write: it re-reads the file under a cross-process lock and writes
    back only the entries this process changed (newest last_seen_ts wins per entry), so one camera never
    erases another camera's update by writing a stale copy. Changed entries stay marked until a save
    succeeds: a busy lock or file (Windows refuses os.replace while another process reads it) delays
    the save instead of losing it.
    """

    def __init__(
        self,
        state_file: str = ".cross_camera_state.json",
        session_timeout: float = 900.0,  # 15 minutes of inactivity concludes visit/movement
        sync_interval: float = 0.5,      # Sync with disk every 500ms for sub-frame latency
    ):
        self.state_file = os.path.abspath(state_file)
        self.session_timeout = float(session_timeout)
        self.sync_interval = float(sync_interval)

        self._memory_state: Dict[str, dict] = {}
        self._last_disk_read: float = 0.0
        self._last_disk_write: float = 0.0
        self._dirty_keys: Set[str] = set()

        # Load initial state if file exists
        self._load_from_disk(force=True)

    @property
    def _dirty(self) -> bool:
        return bool(self._dirty_keys)

    def _mark(self, key: str) -> None:
        self._dirty_keys.add(key)

    def _read_disk(self) -> Optional[Dict[str, dict]]:
        """The file's entries, {} if it does not exist, None if it could not be read right now."""
        if not os.path.exists(self.state_file):
            return {}
        try:
            with open(self.state_file, "r", encoding="utf-8") as f:
                data = json.load(f)
        except ValueError:
            # Corrupt (every writer swaps in complete files, so this is not a half-written one):
            # start over rather than never saving again.
            return {}
        except OSError:
            return None  # momentarily locked by another camera process: retry later
        if not isinstance(data, dict):
            return {}
        return {k: v for k, v in data.items() if isinstance(v, dict)}

    def _load_from_disk(self, force: bool = False) -> None:
        now = time.time()
        if not force and (now - self._last_disk_read < self.sync_interval):
            return
        self._last_disk_read = now
        disk = self._read_disk()
        if not disk:
            return
        for key, val in disk.items():
            mem_val = self._memory_state.get(key)
            if key in self._dirty_keys:
                # Our unsaved change wins unless another camera saw this person strictly later.
                if mem_val and float(val.get("last_seen_ts", 0)) <= float(mem_val.get("last_seen_ts", 0)):
                    continue
            if _newer(val, mem_val):
                self._memory_state[key] = val

    def _write_atomic(self, data: Dict[str, dict]) -> bool:
        dirname = os.path.dirname(self.state_file) or "."
        os.makedirs(dirname, exist_ok=True)
        tmp_file = os.path.join(dirname, f".cross_cam_tmp_{os.getpid()}_{id(self)}.json")
        try:
            with open(tmp_file, "w", encoding="utf-8") as f:
                json.dump(data, f)
            deadline = time.monotonic() + _REPLACE_RETRY_S
            while True:
                try:
                    os.replace(tmp_file, self.state_file)
                    return True
                except PermissionError:
                    if time.monotonic() >= deadline:
                        return False
                    time.sleep(0.005)
        except Exception:
            return False
        finally:
            if os.path.exists(tmp_file):
                try:
                    os.remove(tmp_file)
                except OSError:
                    pass

    def _save_to_disk(self, force: bool = False) -> bool:
        """Merges this process's changed entries into the file. Returns True when nothing is left unsaved."""
        if not self._dirty_keys:
            return True
        now = time.time()
        if not force and (now - self._last_disk_write < self.sync_interval):
            return False
        self._last_disk_write = now

        with try_config_lock(self.state_file, _LOCK_WAIT_S) as locked:
            if not locked:
                return False
            disk = self._read_disk()
            if disk is None:
                return False  # unreadable right now: never overwrite other cameras' entries blindly
            saving = set(self._dirty_keys)
            for key in saving:
                mine = self._memory_state.get(key)
                theirs = disk.get(key)
                if mine is None:
                    continue
                if _newer(mine, theirs):
                    merged = dict(mine)
                    if theirs and key.startswith("visitor:"):
                        # A waiting-time breach is sticky across cameras.
                        merged["waiting_breach"] = bool(mine.get("waiting_breach") or theirs.get("waiting_breach"))
                    disk[key] = merged
            cutoff = now - _PURGE_AFTER_S  # keep the file tiny (< 10 KB)
            disk = {k: v for k, v in disk.items() if float(v.get("last_seen_ts", 0)) > cutoff}
            if not self._write_atomic(disk):
                return False
        # Saved: adopt the merged view (other cameras' entries included) and clear what was written,
        # keeping anything changed meanwhile.
        self._dirty_keys -= saving
        for key, val in disk.items():
            if key not in self._dirty_keys and _newer(val, self._memory_state.get(key)):
                self._memory_state[key] = val
        self._memory_state = {k: v for k, v in self._memory_state.items()
                              if float(v.get("last_seen_ts", 0)) > cutoff or k in self._dirty_keys}
        return True

    def flush(self) -> bool:
        """Saves pending changes now (e.g. at shutdown)."""
        return self._save_to_disk(force=True)

    def has_active_visitor(self, person_id: str) -> bool:
        """Checks if person_id is an active recognized visitor who entered via an entrance camera."""
        if not person_id:
            return False
        self._load_from_disk()
        key = f"visitor:{str(person_id).strip()}"
        existing = self._memory_state.get(key)
        now_ts = time.time()
        return bool(existing and (now_ts - existing.get("last_seen_ts", 0) <= self.session_timeout))

    def get_or_register_staff(
        self,
        emp_id: str,
        emp_name: str,
        local_track_id: int,
        local_start_ts: float,
        camera_channel: str,
        now_ts: float,
    ) -> Tuple[int, float]:
        """
        Returns (global_track_id, continuous_first_seen_ts) for a staff member.
        Carries over their original track ID and continuous timer from the first camera.
        """
        self._load_from_disk()

        key = f"staff:{str(emp_id).strip()}"
        existing = self._memory_state.get(key)

        if existing and (now_ts - existing.get("last_seen_ts", 0) <= self.session_timeout):
            # Ongoing active session across cameras: preserve original track ID and start time!
            existing["last_seen_ts"] = now_ts
            existing["last_camera"] = str(camera_channel)
            self._mark(key)
            self._save_to_disk()
            return int(existing.get("global_track_id", local_track_id)), float(existing.get("first_seen_ts", local_start_ts))

        # First observation today or returned after extended absence
        new_entry = {
            "entity_type": "staff",
            "entity_id": str(emp_id),
            "display_name": str(emp_name),
            "global_track_id": int(local_track_id),
            "first_seen_ts": float(local_start_ts),
            "last_seen_ts": float(now_ts),
            "first_camera": str(camera_channel),
            "last_camera": str(camera_channel),
        }
        self._memory_state[key] = new_entry
        self._mark(key)
        self._save_to_disk(force=True)

        return int(local_track_id), float(local_start_ts)

    def get_or_register_visitor(
        self,
        person_id: str,
        local_track_id: int,
        local_start_ts: float,
        camera_channel: str,
        now_ts: float,
    ) -> Tuple[int, float]:
        """
        Returns (global_track_id, continuous_first_seen_ts) for a recognized visitor.
        Carries over their original track ID and continuous visit timer from the entrance camera.
        """
        self._load_from_disk()

        key = f"visitor:{str(person_id).strip()}"
        existing = self._memory_state.get(key)

        if existing and (now_ts - existing.get("last_seen_ts", 0) <= self.session_timeout):
            # Ongoing active visit across cameras
            existing["last_seen_ts"] = now_ts
            existing["last_camera"] = str(camera_channel)
            self._mark(key)
            self._save_to_disk()
            return int(existing.get("global_track_id", local_track_id)), float(existing.get("first_seen_ts", local_start_ts))

        # First observation on entry camera
        new_entry = {
            "entity_type": "visitor",
            "entity_id": str(person_id),
            "global_track_id": int(local_track_id),
            "first_seen_ts": float(local_start_ts),
            "last_seen_ts": float(now_ts),
            "first_camera": str(camera_channel),
            "last_camera": str(camera_channel),
            "waiting_seconds": 0.0,
            "waiting_breach": False,
        }
        self._memory_state[key] = new_entry
        self._mark(key)
        self._save_to_disk(force=True)

        return int(local_track_id), float(local_start_ts)

    def update_visitor_waiting(
        self,
        person_id: str,
        waiting_seconds: float,
        waiting_breach: bool,
        now_ts: float,
    ) -> None:
        """Persists accumulated waiting metrics atomically across cameras."""
        if not person_id:
            return
        self._load_from_disk()
        key = f"visitor:{str(person_id).strip()}"
        existing = self._memory_state.get(key)
        if existing:
            # Waiting is a continuous streak that can reset, so the latest value wins
            # (breach stays sticky below).
            existing["waiting_seconds"] = float(waiting_seconds)
            existing["waiting_breach"] = bool(existing.get("waiting_breach", False) or waiting_breach)
            existing["last_seen_ts"] = float(now_ts)
            self._mark(key)
            self._save_to_disk()

    def get_visitor_waiting(self, person_id: str) -> Tuple[float, bool]:
        """Retrieves cross-camera continuous waiting metrics for a visitor."""
        if not person_id:
            return (0.0, False)
        self._load_from_disk()
        key = f"visitor:{str(person_id).strip()}"
        existing = self._memory_state.get(key)
        if existing:
            return (float(existing.get("waiting_seconds", 0.0)), bool(existing.get("waiting_breach", False)))
        return (0.0, False)
