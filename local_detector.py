"""
Local AI Edge Video Processor & Person Detection Engine
Showroom Intelligence & CCTV Footfall Analytics

Processes video locally using YOLOv11 and sends real-time counting events
to the central FastAPI dashboard without streaming video over the network.
"""

import argparse
import base64
import json
import math
import os
import queue
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone, timedelta
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

# CPU thread cap per camera process (--cpu-threads, default 2; 0 = library defaults). Every detector
# process otherwise lets OpenMP/MKL/OpenBLAS/torch/OpenCV each assume all cores, so 7 cameras put ~84
# busy threads on 12 cores. Thread pools read these variables once at import, so this runs before
# numpy/torch/cv2 load. Only when run as the detector: importing this module (tests) changes nothing.
DEFAULT_CPU_THREADS = 2


def _early_cpu_threads(argv: List[str]) -> int:
    for i, arg in enumerate(argv):
        value = None
        if arg == "--cpu-threads" and i + 1 < len(argv):
            value = argv[i + 1]
        elif arg.startswith("--cpu-threads="):
            value = arg.split("=", 1)[1]
        if value is not None:
            try:
                return max(0, int(value))
            except ValueError:
                return DEFAULT_CPU_THREADS
    return DEFAULT_CPU_THREADS


if __name__ == "__main__":
    _cpu_threads = _early_cpu_threads(sys.argv[1:])
    if _cpu_threads > 0:
        for _var in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
            os.environ.setdefault(_var, str(_cpu_threads))  # an explicit environment value still wins


def apply_cpu_thread_cap(cpu_threads: int) -> None:
    """Caps torch and OpenCV CPU thread pools (the env vars above cover OpenMP/BLAS)."""
    if cpu_threads <= 0:
        return
    try:
        import torch
        torch.set_num_threads(cpu_threads)
    except Exception:
        pass
    try:
        import cv2 as _cv2
        _cv2.setNumThreads(cpu_threads)
    except Exception:
        pass
    print(f"[*] CPU threads    : capped at {cpu_threads} per pool (--cpu-threads 0 to disable)")

from app.core.config import settings
from app.core.config_file import locked_json
from app.core.zone_coords import box_to_normalized, box_to_pixels, is_normalized, line_to_pixels, point_to_normalized, point_to_pixels
from app.vision.cross_camera_tracker import CrossCameraTracker
from app.vision.clothing_color import TagVoter

# Indian Standard Time (UTC+05:30)
IST = timezone(timedelta(hours=5, minutes=30))

# Force TCP transport for RTSP streams globally to prevent packet loss & H264 macroblock decode corruption
os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp"
os.environ["OPENCV_LOG_LEVEL"] = "ERROR"

# Ensure CUDA & cuDNN DLLs from PyTorch are discoverable by ONNX Runtime on Windows
if os.name == "nt":
    try:
        import torch
        _torch_lib = os.path.join(os.path.dirname(torch.__file__), "lib")
        if os.path.exists(_torch_lib):
            if hasattr(os, "add_dll_directory"):
                os.add_dll_directory(_torch_lib)
            os.environ["PATH"] = _torch_lib + os.pathsep + os.environ.get("PATH", "")
    except Exception:
        pass

import cv2
import numpy as np

try:
    from ultralytics.trackers.utils.matching import linear_assignment
except Exception:
    linear_assignment = None

# Handle PyInstaller onefile directory resolution
def get_resource_path(relative_path: Optional[str]) -> str:
    """Get absolute path to resource, works for dev, models folder, and PyInstaller."""
    if not relative_path:
        return ""
    base_path = getattr(sys, '_MEIPASS', os.path.abspath(os.path.dirname(__file__)))
    target = os.path.join(base_path, relative_path)
    if os.path.exists(target):
        return target
    # Fallback to local cwd
    cwd_target = os.path.join(os.getcwd(), relative_path)
    if os.path.exists(cwd_target):
        return cwd_target
    # Check inside models/ directory
    filename = os.path.basename(relative_path)
    models_target = os.path.join(base_path, "models", filename)
    if os.path.exists(models_target):
        return models_target
    cwd_models = os.path.join(os.getcwd(), "models", filename)
    if os.path.exists(cwd_models):
        return cwd_models
    return relative_path


def mask_credentials(url: Any) -> str:
    """Mask credentials (username:password) in stream URLs for safe console/log printing."""
    if not isinstance(url, str):
        return str(url)
    return re.sub(r"://([^:@\s]+):([^@\s]+)@", r"://***:***@", url)



EXIT_DEBUG_LOG = os.path.join("logs", "exit_debug_edge.jsonl")
# Events the backend never received (it was down past the in-memory retry window) are spilled here and
# replayed once it is reachable again, so a backend restart cannot lose an entry or an exit.
SPILL_DIR = os.path.join("logs", "pending_events")
SPILL_MAX_EVENTS = 500
# An exit send makes the backend run body re-ID against every active visitor; 2.5s timed out ~half the time.
EXIT_POST_TIMEOUT_S = 25.0
# Narrow doorway cameras lose sight of walking visitors in 2-4s; 3.5s filters door
# bounces and gives employee recognition extra time before confirming walk-ins.
ENTRY_CONFIRM_SECONDS = 3.5
# A track that walks out and back in within this window, never lost in between, is the same person.
# The backend resumes the visitor that exit was given to (2026-12-14 15:15: VIS-2026-1472 left on #39 and
# came straight back on #39 holding a phone to his face; face and body Re-ID both missed, minting 1474).
SAME_TRACK_REENTRY_WINDOW_S = 60.0
# Entry photo framing: a person cut off by the frame edge (walking up close to the camera) gives a
# half-body photo that body Re-ID scores 0.15-0.25 lower against full-body exit photos.
FULL_BODY_EDGE_MARGIN = 0.02   # box within 2% of the top/bottom frame edge counts as cut off
FULL_BODY_MAX_ASPECT = 0.65    # width/height above this is a waist-up or occluded box, not a standing body


def log_exit_debug(event: dict) -> None:
    """Appends one JSON line per entry/exit decision so failed departures can be diagnosed after a test."""
    try:
        os.makedirs(os.path.dirname(EXIT_DEBUG_LOG), exist_ok=True)
        event = {"ts": datetime.now(IST).strftime("%H:%M:%S"), **event}
        with open(EXIT_DEBUG_LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps(event, default=str) + "\n")
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Background HTTP Sync Client (Non-blocking Queue)
# ---------------------------------------------------------------------------
def _is_unreachable_error(exc: Exception) -> bool:
    """True only when the request certainly never reached the backend (connection refused / no route),
    so a retry cannot duplicate it. Timeouts are excluded: the backend may already have processed them."""
    reason = getattr(exc, "reason", exc)
    if isinstance(reason, (ConnectionRefusedError, ConnectionAbortedError)):
        return True
    text = str(reason).lower()
    return any(t in text for t in ("actively refused", "connection refused", "10061", "no route to host",
                                   "network is unreachable", "getaddrinfo failed"))


class PendingJpeg:
    """
    A snapshot handed to the sync worker still un-encoded, so the JPEG + base64 work happens on the
    worker thread (cv2.imencode releases the GIL) instead of stalling the main detection loop.

    Put it where a base64 string would go (face_image_base64 / exit_image_base64 / snapshot_base64).
    The worker turns it into that string before sending or spilling the event. The image is copied
    on creation, so the caller may keep using or overwriting its own array.
    """

    __slots__ = ("image", "quality", "_b64")

    def __init__(self, image: np.ndarray, quality: int = 95):
        self.image: Optional[np.ndarray] = image.copy()
        self.quality = int(quality)
        self._b64: Optional[str] = None

    def to_base64(self) -> Optional[str]:
        """Encodes once and caches the result; the raw image is released after encoding."""
        if self._b64 is None and self.image is not None:
            try:
                ok, buf = cv2.imencode(".jpg", self.image, [cv2.IMWRITE_JPEG_QUALITY, self.quality])
                self._b64 = base64.b64encode(buf).decode("ascii") if ok else ""
            except Exception as enc_err:
                print(f"[!] Snapshot JPEG encode error: {enc_err}")
                self._b64 = ""
            self.image = None
        return self._b64 or None


# Payload fields that may carry a PendingJpeg instead of a base64 string
_IMAGE_PAYLOAD_FIELDS = ("face_image_base64", "exit_image_base64", "snapshot_base64")


def resolve_pending_images(payload: dict) -> dict:
    """Replaces every PendingJpeg in `payload` with its base64 string (in place)."""
    for key in _IMAGE_PAYLOAD_FIELDS:
        value = payload.get(key)
        if isinstance(value, PendingJpeg):
            payload[key] = value.to_base64()
    return payload


class DashboardSyncClient:
    """Non-blocking background client sending footfall events & telemetry to FastAPI."""

    def __init__(
        self,
        base_url: str,
        camera_id: str,
        camera_name: str = "Entrance Camera",
        is_entrance: bool = True,
        on_visitor_registered: Optional[Callable[[str, str], None]] = None,
    ):
        self.base_url = base_url.rstrip("/")
        self.camera_id = camera_id
        self.camera_name = camera_name
        self.is_entrance = is_entrance
        # Called by drain_registrations() on the thread that owns the tracking state (the main loop),
        # never on the worker thread: the callback mutates tracker/zone/identity state.
        self.on_visitor_registered = on_visitor_registered
        self.registrations: "queue.SimpleQueue[Tuple[str, str]]" = queue.SimpleQueue()
        # Unbounded: an event the backend must receive is never discarded in memory. Droppable events
        # (heartbeats) are refused past _DROPPABLE_BACKLOG. While the backend is down the worker spills
        # to disk instead of waiting, so the backlog stays short.
        self.queue: queue.Queue = queue.Queue()
        self.stop_event = threading.Event()
        # True after an event exhausted its retry window: retryable events then go straight to the
        # spill file (in order) until a probe sees the backend again.
        self._offline = False
        self._last_probe = 0.0
        self._spill_count: Optional[int] = None
        self._last_backlog_warn = 0.0
        self.is_connected = False
        self.last_heartbeat_time = 0.0
        self.total_synced_entries = 0
        self.last_error = ""
        self.last_unreachable = False
        self._dropped = False
        self.spill_path = os.path.join(SPILL_DIR, f"{re.sub(r'[^A-Za-z0-9_-]', '_', str(camera_id))}.jsonl")
        # Set by the main loop: track_id -> True on an exit camera / inside the drawn exit box.
        self.exit_area_checker: Optional[Callable[[Any], bool]] = None

        self.worker_thread = threading.Thread(target=self._worker_loop, daemon=True)
        self.worker_thread.start()

    # Images normally travel through the queue raw (PendingJpeg) and are encoded by the worker.
    # A raw crop is several times larger than its JPEG, so once this many events are waiting
    # (backend down and the worker stuck retrying) images are encoded on enqueue instead.
    _ENCODE_INLINE_BACKLOG = 25
    # Heartbeats are dropped past this backlog; they are superseded by the next one anyway.
    _DROPPABLE_BACKLOG = 1000
    # Memory guard for a backend that answers but hangs (timeouts are not "offline"). Reaching it is
    # logged, never silent. At ~100 KB per encoded event this is ~0.5 GB.
    _HARD_BACKLOG = 5000
    _OFFLINE_PROBE_S = 5.0

    def _enqueue(self, event_type: str, payload: dict) -> None:
        backlog = self.queue.qsize()
        if event_type not in self._RETRY_EVENTS:
            if backlog >= self._DROPPABLE_BACKLOG:
                return
        elif backlog >= self._HARD_BACKLOG:
            now = time.time()
            if now - self._last_backlog_warn > 30.0:
                self._last_backlog_warn = now
                print(f"[!] Sync backlog at {backlog} events (backend slow); dropping {event_type}.")
            log_exit_debug({"stage": "edge_backlog_dropped", "event": event_type, "backlog": backlog,
                            "tracker_id": payload.get("tracker_id"), "has_exit": bool(payload.get("exit_time"))})
            return
        if backlog >= self._ENCODE_INLINE_BACKLOG:
            resolve_pending_images(payload)
        self.queue.put_nowait((event_type, payload))

    def drain_registrations(self) -> int:
        """Applies visitor IDs the backend returned, on the caller's thread. Call once per frame from the
        main loop; returns how many were applied."""
        applied = 0
        while True:
            try:
                t_id, p_id = self.registrations.get_nowait()
            except queue.Empty:
                return applied
            applied += 1
            if self.on_visitor_registered:
                try:
                    self.on_visitor_registered(t_id, p_id)
                except Exception as cb_err:
                    print(f"[!] Visitor registration apply error: {cb_err}")

    def _in_exit_area(self, tracker_id: Any) -> bool:
        if self.exit_area_checker is None or tracker_id is None:
            return False
        try:
            return bool(self.exit_area_checker(tracker_id))
        except Exception:
            return False

    def send_entry_event(self, tracker_id: str, confidence: float = 0.92, section_id: Optional[str] = None, section_name: Optional[str] = None, person_id: Optional[str] = None) -> None:
        """Enqueue an entry event detected locally. Only store entrance cameras count walk-in footfall."""
        if not self.is_entrance:
            return
        payload = {
            "tracker_id": str(tracker_id),
            "confidence": float(confidence),
            "section_id": section_id,
            "section_name": section_name,
            "person_id": str(person_id) if person_id else None,
            "occurred_at": datetime.now(timezone.utc).isoformat(),
        }
        self._enqueue("entry", payload)

    def send_section_entry_event(self, tracker_id: str, section_id: str, section_name: str) -> None:
        """Enqueue a section visit event detected locally."""
        payload = {
            "tracker_id": str(tracker_id),
            "confidence": 0.95,
            "section_id": str(section_id),
            "section_name": str(section_name),
            "occurred_at": datetime.now(timezone.utc).isoformat(),
        }
        self._enqueue("section_entry", payload)

    def send_employee_punch_event(
        self,
        employee_id: str,
        event_type: str = "CHECK_IN",
        confidence: float = 0.95,
        snapshot_base64: "Optional[str | PendingJpeg]" = None,
    ) -> None:
        """Enqueue an employee check-in/out punch event detected locally."""
        payload = {
            "employee_id": str(employee_id),
            "camera_id": self.camera_id if self.camera_id and len(self.camera_id) == 36 else None,
            "event_type": event_type,
            "confidence": float(confidence),
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "snapshot_base64": snapshot_base64,
        }
        self._enqueue("employee_punch", payload)

    def send_visitor_detect(
        self,
        face_image_base64: "Optional[str | PendingJpeg]" = None,
        tracker_id: Optional[str] = None,
        person_id: Optional[str] = None,
        confidence: float = 0.95,
        zone: Optional[str] = None,
        appearance: Optional[str] = None,
        face_embedding: Optional[List[float]] = None,
        body_embedding: Optional[List[float]] = None,
        is_waiting: Optional[bool] = None,
        waiting_seconds: Optional[int] = None,
        same_track_as_last_exit: Optional[bool] = None,
    ) -> None:
        """Enqueue a visitor face detection event with snapshot and biometric vector.

        `same_track_as_last_exit`: this entry is the same unbroken track that crossed out moments ago
        (within SAME_TRACK_REENTRY_WINDOW_S); the backend resumes whoever that exit was given to."""
        payload = {
            "face_image_base64": face_image_base64,
            "face_embedding": face_embedding,
            "body_embedding": body_embedding,
            "camera_id": self.camera_id if self.camera_id and len(self.camera_id) == 36 else None,
            "camera_name": self.camera_name,
            "tracker_id": str(tracker_id) if tracker_id else None,
            "person_id": str(person_id) if person_id else None,
            "confidence": float(confidence),
            "zone": zone or "Main Showroom",
            "appearance": appearance,
            "is_entrance": self.is_entrance,
            "is_waiting": is_waiting,
            "waiting_seconds": waiting_seconds,
            "in_exit_area": self._in_exit_area(tracker_id),
        }
        if same_track_as_last_exit:
            payload["same_track_as_last_exit"] = True
        self._enqueue("visitor_detect", payload)

    def send_visitor_zone_update(self, payload: dict) -> None:
        """Enqueue live visitor zone dwell update or departure."""
        # Tracker numbers are per camera process: the backend stores the camera with an exit so a same-track
        # re-entry is only tied to an exit from this camera.
        payload.setdefault("camera_name", self.camera_name)
        self._enqueue("visitor_zone_update", payload)

    def send_delete_visitor(self, person_id: str) -> None:
        """Enqueue cancellation/deletion of a bounced visitor who departed under 7s."""
        if person_id:
            self._enqueue("delete_visitor", {"person_id": person_id})


    def send_heartbeat(
        self,
        fps: float,
        frames_processed: int,
        current_persons: int,
        total_entries: int,
        section_counts: Optional[dict] = None,
        section_occupancy: Optional[dict] = None,
        staff_dwell: Optional[dict] = None,
    ) -> None:
        """Enqueue periodic heartbeat telemetry with multi-zone stats."""
        payload = {
            "is_processing": True,
            "fps": round(fps, 1),
            "frames_processed": frames_processed,
            "current_persons": current_persons,
            "total_entries": total_entries,
            "section_counts": section_counts or {},
            "section_occupancy": section_occupancy or {},
            "staff_dwell": staff_dwell or {},
        }
        self._enqueue("heartbeat", payload)

    def _post_json(self, endpoint: str, data: dict, timeout: float = 3.5) -> Tuple[bool, Optional[dict]]:
        url = f"{self.base_url}{endpoint}"
        body = json.dumps(data).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json", "User-Agent": "Capermint-Local-Edge/1.0"},
            method="POST",
        )
        self.last_unreachable = False
        try:
            with urllib.request.urlopen(req, timeout=timeout) as response:
                if response.status in (200, 201):
                    self.is_connected = True
                    raw = response.read().decode("utf-8")
                    try:
                        resp_json = json.loads(raw)
                    except Exception:
                        resp_json = {}
                    return True, resp_json
        except urllib.error.HTTPError as e:
            # The backend answered (e.g. 404 "no matching visitor"): a real result, never retried.
            self.is_connected = True
            self.last_error = str(e)
            return False, None
        except Exception as e:
            self.is_connected = False
            self.last_error = str(e)
            self.last_unreachable = _is_unreachable_error(e)
            return False, None
        return False, None

    # Events that must survive a backend restart (uvicorn --reload, crash, network blip).
    _RETRY_EVENTS = ("entry", "section_entry", "employee_punch", "visitor_detect", "visitor_zone_update", "delete_visitor")
    _RETRY_MAX_WAIT_S = 180.0

    def _send_with_retry(self, event_type: str, send: Callable[[], Tuple[bool, Optional[dict]]]) -> Tuple[bool, Optional[dict]]:
        """Send once; if the backend was unreachable (request never delivered), keep retrying the SAME event
        with backoff so event order is preserved (entry before exit), for up to _RETRY_MAX_WAIT_S."""
        ok, resp = send()
        if ok or event_type not in self._RETRY_EVENTS or not self.last_unreachable:
            return ok, resp
        started = time.time()
        delay = 1.0
        attempts = 1
        print(f"[!] Backend unreachable ({self.last_error}); holding {event_type} and retrying...")
        while not self.stop_event.is_set() and time.time() - started < self._RETRY_MAX_WAIT_S:
            self.stop_event.wait(delay)
            delay = min(delay * 2.0, 10.0)
            attempts += 1
            ok, resp = send()
            if ok or not self.last_unreachable:
                if ok:
                    print(f"[+] Backend reachable again; {event_type} delivered after {attempts} attempts.")
                return ok, resp
        self._dropped = True
        log_exit_debug({"stage": "edge_send_dropped", "event": event_type, "attempts": attempts,
                        "waited_s": round(time.time() - started, 1), "error": self.last_error})
        print(f"[!] Dropped {event_type} after {attempts} attempts: backend unreachable for {self._RETRY_MAX_WAIT_S:.0f}s.")
        return ok, resp

    def _post(self, endpoint: str, data: dict, timeout: float = 2.5, event_type: str = "") -> bool:
        ok, _ = self._send_with_retry(event_type, lambda: self._post_json(endpoint, data, timeout=timeout))
        return ok

    @staticmethod
    def _is_superseded_kind(event_type: str, payload: dict) -> bool:
        """A dwell/zone update without an exit is replaced by the visitor's next one, so it is the first
        thing given up when the spill file is full. Entries, detections, punches and exits are kept."""
        return event_type == "visitor_zone_update" and not payload.get("exit_time")

    def _init_spill_count(self) -> None:
        try:
            with open(self.spill_path, "r", encoding="utf-8") as f:
                self._spill_count = sum(1 for line in f if line.strip())
        except FileNotFoundError:
            self._spill_count = 0
        except Exception:
            self._spill_count = 0

    def _spill(self, event_type: str, payload: dict) -> None:
        """Appends an undeliverable event to the spill file for in-order replay. Worker thread only.
        Past SPILL_MAX_EVENTS the oldest dwell-only updates are trimmed first (logged, never silent)."""
        if self._spill_count is None:
            self._init_spill_count()
        try:
            os.makedirs(SPILL_DIR, exist_ok=True)
            with open(self.spill_path, "a", encoding="utf-8") as f:
                f.write(json.dumps({"event": event_type, "payload": payload}, default=str) + "\n")
            self._spill_count = (self._spill_count or 0) + 1
            log_exit_debug({"stage": "edge_event_spilled", "event": event_type, "pending": self._spill_count,
                            "has_exit": bool(payload.get("exit_time"))})
            if self._spill_count > SPILL_MAX_EVENTS:
                self._trim_spill()
        except Exception as e:
            print(f"[!] Could not spill {event_type} to disk: {e}")
            log_exit_debug({"stage": "edge_spill_failed", "event": event_type, "error": str(e),
                            "has_exit": bool(payload.get("exit_time"))})

    def _trim_spill(self) -> None:
        with open(self.spill_path, "r", encoding="utf-8") as f:
            lines = [line for line in f.read().splitlines() if line.strip()]
        excess = len(lines) - SPILL_MAX_EVENTS
        if excess <= 0:
            self._spill_count = len(lines)
            return
        drop: Set[int] = set()
        for i, line in enumerate(lines):  # oldest dwell-only updates first
            if len(drop) >= excess:
                break
            try:
                item = json.loads(line)
                if self._is_superseded_kind(item.get("event", ""), item.get("payload") or {}):
                    drop.add(i)
            except Exception:
                drop.add(i)  # unreadable line
        dropped_important = 0
        for i in range(len(lines)):  # still too many: oldest of anything
            if len(drop) >= excess:
                break
            if i not in drop:
                drop.add(i)
                dropped_important += 1
        kept = [line for i, line in enumerate(lines) if i not in drop]
        tmp = self.spill_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write("\n".join(kept) + "\n")
        os.replace(tmp, self.spill_path)
        self._spill_count = len(kept)
        log_exit_debug({"stage": "edge_spill_trimmed", "dropped": len(drop), "dropped_important": dropped_important})
        if dropped_important:
            print(f"[!] Spill file full ({SPILL_MAX_EVENTS}); discarded {dropped_important} oldest undelivered event(s).")

    def _probe_backend(self) -> bool:
        """True when the backend answers at all (an HTTP error status still means it is up)."""
        ok, _ = self._post_json(f"/api/v1/cameras/{self.camera_id}/heartbeat", {}, timeout=2.0)
        return ok or self.is_connected

    def _replay_spilled(self) -> None:
        """Sends spilled events directly, oldest first, before anything still in the queue (which is newer).
        If the backend drops again mid-replay, the failed event and the rest go back to the file in order."""
        if not os.path.isfile(self.spill_path):
            self._spill_count = 0
            return
        try:
            with open(self.spill_path, "r", encoding="utf-8") as f:
                lines = [line for line in f.read().splitlines() if line.strip()]
            os.remove(self.spill_path)
        except Exception:
            return
        self._spill_count = 0
        items: List[Tuple[str, dict]] = []
        for line in lines:
            try:
                item = json.loads(line)
                items.append((item["event"], item["payload"]))
            except Exception:
                continue
        if not items:
            return
        print(f"[+] Backend reachable; replaying {len(items)} spilled event(s).")
        log_exit_debug({"stage": "edge_events_replayed", "count": len(items)})
        for i, (event_type, payload) in enumerate(items):
            if self.stop_event.is_set() or self._spill_count:
                # Stopping, or the backend went away again (the failed event was spilled): keep order.
                for rest_type, rest_payload in items[i:]:
                    self._spill(rest_type, rest_payload)
                return
            self._dispatch(event_type, payload)

    def _dispatch(self, event_type: str, payload: dict) -> None:
        """Sends one event (with the in-memory retry); spills it if the backend stayed unreachable."""
        self._dropped = False
        # JPEG-encode snapshots here, off the main loop, before the event is sent or spilled
        resolve_pending_images(payload)

        if event_type in ("entry", "section_entry"):
            endpoint = f"/api/v1/cameras/{self.camera_id}/footfall"
            ok = self._post(endpoint, payload, event_type=event_type)
            if ok:
                self.total_synced_entries += 1
        elif event_type == "employee_punch":
            endpoint = "/api/v1/attendance/punch"
            self._post(endpoint, payload, event_type=event_type)
        elif event_type == "visitor_detect":
            endpoint = "/api/v1/visitors/detect"
            ok, resp = self._send_with_retry(event_type, lambda: self._post_json(endpoint, payload))
            if ok and resp and isinstance(resp, dict):
                returned_pid = resp.get("person_id")
                t_id = payload.get("tracker_id")
                if returned_pid and t_id:
                    # Applied later by the main loop (drain_registrations), which owns the tracking state.
                    self.registrations.put((str(t_id), str(returned_pid)))
        elif event_type == "visitor_zone_update":
            endpoint = "/api/v1/visitors/update-zone"
            ok = self._post(endpoint, payload, timeout=EXIT_POST_TIMEOUT_S if payload.get("exit_time") else 2.5,
                            event_type=event_type)
            if payload.get("exit_time"):
                log_exit_debug({
                    "stage": "edge_exit_sent",
                    "person_id": payload.get("person_id"),
                    "tracker_id": payload.get("tracker_id"),
                    "has_exit_image": bool(payload.get("exit_image_base64")),
                    "backend_accepted": ok,
                    "error": None if ok else self.last_error,
                })
        elif event_type == "delete_visitor":
            pid = payload.get("person_id")
            if pid:
                url = f"{self.base_url}/api/v1/visitors/{pid}"

                def _delete(url: str = url) -> Tuple[bool, Optional[dict]]:
                    self.last_unreachable = False
                    req = urllib.request.Request(url, headers={"User-Agent": "Capermint-Local-Edge/1.0"}, method="DELETE")
                    try:
                        with urllib.request.urlopen(req, timeout=2.5):
                            return True, None
                    except urllib.error.HTTPError:
                        return False, None
                    except Exception as e:
                        self.last_error = str(e)
                        self.last_unreachable = _is_unreachable_error(e)
                        return False, None

                self._send_with_retry(event_type, _delete)
        elif event_type == "heartbeat":
            endpoint = f"/api/v1/cameras/{self.camera_id}/heartbeat"
            self._post(endpoint, payload)

        if self._dropped and event_type in self._RETRY_EVENTS:
            self._spill(event_type, payload)
            self._dropped = False
            self._last_probe = time.time()  # it just failed: the next probe can wait a full interval

    def _worker_loop(self) -> None:
        self._init_spill_count()
        while not self.stop_event.is_set():
            # Offline (events waiting on disk): probe every few seconds, replay in order once it answers.
            if self._spill_count:
                now = time.time()
                if now - self._last_probe >= self._OFFLINE_PROBE_S:
                    self._last_probe = now
                    if self._probe_backend():
                        self._replay_spilled()
            try:
                event_type, payload = self.queue.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                if self._spill_count and event_type in self._RETRY_EVENTS:
                    # Older events are still on disk: this one goes behind them, without a retry wait.
                    resolve_pending_images(payload)
                    self._spill(event_type, payload)
                else:
                    self._dispatch(event_type, payload)
            except Exception as e:
                print(f"[!] Sync worker error on {event_type}: {e}")
            finally:
                self.queue.task_done()

    def stop(self, timeout: float = 5.0) -> None:
        """Stops the worker and spills events still queued, so a detector restart replays them."""
        self.stop_event.set()
        if self.worker_thread.is_alive() and self.worker_thread is not threading.current_thread():
            self.worker_thread.join(timeout)
        if self.worker_thread.is_alive():
            return  # mid-send: never touch the spill file concurrently with the worker
        spilled = 0
        while True:
            try:
                event_type, payload = self.queue.get_nowait()
            except queue.Empty:
                break
            if event_type in self._RETRY_EVENTS:
                resolve_pending_images(payload)
                self._spill(event_type, payload)
                spilled += 1
            self.queue.task_done()
        if spilled:
            print(f"[*] Saved {spilled} unsent event(s) to {self.spill_path} for replay on next start.")


# ---------------------------------------------------------------------------
# High-Accuracy Multi-Object Tracking Fallback Engine
# ---------------------------------------------------------------------------
def solve_linear_assignment(
    cost_matrix: np.ndarray, thresh: float = 0.70
) -> Tuple[List[Tuple[int, int]], List[int], List[int]]:
    """
    Optimal bipartite matching on cost matrix with distance/gating threshold.
    Returns (matches, unmatched_a, unmatched_b).
    """
    if cost_matrix.size == 0:
        return [], list(range(cost_matrix.shape[0])), list(range(cost_matrix.shape[1]))

    if linear_assignment is not None:
        try:
            matched_indices, unmatched_a, unmatched_b = linear_assignment(cost_matrix, thresh=thresh)
            matches = [(int(r), int(c)) for r, c in matched_indices]
            return matches, [int(i) for i in unmatched_a], [int(i) for i in unmatched_b]
        except Exception:
            pass

    # High-accuracy bipartite matching with gating fallback
    num_rows, num_cols = cost_matrix.shape
    used_rows: Set[int] = set()
    used_cols: Set[int] = set()
    matches: List[Tuple[int, int]] = []

    pairs = []
    for r in range(num_rows):
        for c in range(num_cols):
            val = float(cost_matrix[r, c])
            if val <= thresh:
                pairs.append((val, r, c))
    pairs.sort(key=lambda x: x[0])

    for val, r, c in pairs:
        if r not in used_rows and c not in used_cols:
            used_rows.add(r)
            used_cols.add(c)
            matches.append((r, c))

    unmatched_a = [r for r in range(num_rows) if r not in used_rows]
    unmatched_b = [c for c in range(num_cols) if c not in used_cols]
    return matches, unmatched_a, unmatched_b


class RobustFallbackTracker:
    """
    Advanced multi-object tracking fallback engine.
    Addresses key multi-object tracking failure modes:
    1. Object Velocity & Linear Motion Prediction: Projects tracks along their velocity vector (vx, vy),
       eliminating ID swaps when two persons cross paths.
    2. Visual Appearance Embeddings: Multi-region normalized HSV color histograms provide appearance
       signatures across frames, preventing identity switches when bounding boxes overlap.
    3. Optimal Bipartite Matching: Global cost matrix optimization with spatial distance, IoU overlap,
       and appearance cosine distance gating.
    4. Seamless Primary Tracker Sync: Continuously learns track velocities and appearance
       signatures from ByteTrack / BoT-SORT, ensuring instant, zero-drop recovery if the primary tracker drops.
    """

    def __init__(self, max_disappeared: int = 26, max_distance: float = 120.0, iou_thresh: float = 0.20):
        self.next_id = 10001
        self.objects: Dict[int, Tuple[float, float, float, float]] = {}  # id -> (x1, y1, x2, y2)
        self.disappeared: Dict[int, int] = {}
        self.velocities: Dict[int, Tuple[float, float]] = {}  # id -> (vx, vy)
        self.prev_centroids: Dict[int, Tuple[float, float]] = {}  # id -> (cx, cy)
        self.appearances: Dict[int, np.ndarray] = {}  # id -> 32-dim normalized HSV embedding
        self.max_disappeared = max_disappeared
        self.max_distance = max_distance
        self.iou_thresh = iou_thresh

    @staticmethod
    def _compute_iou(
        boxA: Tuple[float, float, float, float], boxB: Tuple[float, float, float, float]
    ) -> float:
        xA = max(boxA[0], boxB[0])
        yA = max(boxA[1], boxB[1])
        xB = min(boxA[2], boxB[2])
        yB = min(boxA[3], boxB[3])
        interArea = max(0.0, xB - xA) * max(0.0, yB - yA)
        boxAArea = max(0.0, boxA[2] - boxA[0]) * max(0.0, boxA[3] - boxA[1])
        boxBArea = max(0.0, boxB[2] - boxB[0]) * max(0.0, boxB[3] - boxB[1])
        denom = float(boxAArea + boxBArea - interArea)
        return (interArea / denom) if denom > 0.0 else 0.0

    @staticmethod
    def extract_appearance(
        frame: Optional[np.ndarray], box: Tuple[float, float, float, float]
    ) -> Optional[np.ndarray]:
        """Extracts a normalized spatial HSV color appearance signature of the person crop (upper & lower body)."""
        if frame is None or frame.size == 0:
            return None
        h, w = frame.shape[:2]
        x1, y1, x2, y2 = [int(v) for v in box]
        x1 = max(0, min(w - 1, x1))
        y1 = max(0, min(h - 1, y1))
        x2 = max(x1 + 1, min(w, x2))
        y2 = max(y1 + 1, min(h, y2))
        crop = frame[y1:y2, x1:x2]
        if crop.size == 0 or (x2 - x1) < 8 or (y2 - y1) < 16:
            return None
        try:
            hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
            mid_y = max(1, hsv.shape[0] // 2)
            upper = hsv[:mid_y, :]
            lower = hsv[mid_y:, :]
            hist_upper = cv2.calcHist([upper], [0, 1], None, [8, 2], [0, 180, 0, 256]).flatten()
            hist_lower = cv2.calcHist([lower], [0, 1], None, [8, 2], [0, 180, 0, 256]).flatten()
            feat = np.concatenate([hist_upper, hist_lower])
            norm = np.linalg.norm(feat)
            if norm > 1e-6:
                return (feat / norm).astype(np.float32)
        except Exception:
            pass
        return None

    def predict_box(self, oid: int) -> Tuple[float, float, float, float]:
        """Projects bounding box position along velocity vector."""
        box = self.objects[oid]
        vx, vy = self.velocities.get(oid, (0.0, 0.0))
        return (box[0] + vx, box[1] + vy, box[2] + vx, box[3] + vy)

    def sync_active_tracks(
        self,
        active_objects: Dict[int, Tuple[float, float, float, float]],
        frame: Optional[np.ndarray] = None,
    ) -> None:
        """
        Continuously synchronizes tracked objects from ByteTrack / BoT-SORT,
        estimating velocities and extracting appearance signatures for zero-lag fallback.
        """
        now_tids = set(active_objects.keys())
        for oid, box in active_objects.items():
            cx = (box[0] + box[2]) * 0.5
            cy = box[3]  # bottom-center ground contact point
            if oid in self.prev_centroids:
                old_cx, old_cy = self.prev_centroids[oid]
                vx = cx - old_cx
                vy = cy - old_cy
                prev_vx, prev_vy = self.velocities.get(oid, (0.0, 0.0))
                self.velocities[oid] = (0.7 * vx + 0.3 * prev_vx, 0.7 * vy + 0.3 * prev_vy)
            else:
                self.velocities[oid] = (0.0, 0.0)

            self.prev_centroids[oid] = (cx, cy)
            self.objects[oid] = box
            self.disappeared[oid] = 0

            if frame is not None:
                emb = self.extract_appearance(frame, box)
                if emb is not None:
                    if oid in self.appearances:
                        self.appearances[oid] = 0.85 * self.appearances[oid] + 0.15 * emb
                    else:
                        self.appearances[oid] = emb

        # Age and prune tracks no longer in active_objects
        for oid in list(self.objects.keys()):
            if oid not in now_tids:
                self.disappeared[oid] = self.disappeared.get(oid, 0) + 1
                if self.disappeared[oid] > self.max_disappeared:
                    self.objects.pop(oid, None)
                    self.disappeared.pop(oid, None)
                    self.velocities.pop(oid, None)
                    self.prev_centroids.pop(oid, None)
                    self.appearances.pop(oid, None)

        max_id = max(active_objects.keys(), default=0)
        if max_id >= self.next_id:
            self.next_id = max_id + 1

    def coast_tracks(self) -> Dict[int, Tuple[float, float, float, float]]:
        """Coasts active tracks forward along velocity vectors on cadence-skipped frames without aging disappeared counter."""
        for oid in list(self.objects.keys()):
            if self.disappeared.get(oid, 0) == 0:
                self.objects[oid] = self.predict_box(oid)
        return {oid: box for oid, box in self.objects.items() if self.disappeared.get(oid, 0) == 0}

    def update(
        self,
        detections: List[Tuple[float, float, float, float]],
        frame: Optional[np.ndarray] = None,
        only_active: bool = True,
    ) -> Dict[int, Tuple[float, float, float, float]]:
        """
        Updates tracks using object velocity prediction, appearance embeddings,
        and optimal bipartite matching.
        """
        if len(detections) == 0:
            for oid in list(self.disappeared.keys()):
                self.disappeared[oid] += 1
                if self.disappeared[oid] <= self.max_disappeared and oid in self.objects:
                    # Coast box along velocity trajectory
                    self.objects[oid] = self.predict_box(oid)
                elif self.disappeared[oid] > self.max_disappeared:
                    self.objects.pop(oid, None)
                    self.disappeared.pop(oid, None)
                    self.velocities.pop(oid, None)
                    self.prev_centroids.pop(oid, None)
                    self.appearances.pop(oid, None)
            return {oid: box for oid, box in self.objects.items() if self.disappeared.get(oid, 0) == 0} if only_active else self.objects

        if len(self.objects) == 0:
            for box in detections:
                self.objects[self.next_id] = box
                self.disappeared[self.next_id] = 0
                cx = (box[0] + box[2]) * 0.5
                cy = box[3]
                self.prev_centroids[self.next_id] = (cx, cy)
                self.velocities[self.next_id] = (0.0, 0.0)
                if frame is not None:
                    emb = self.extract_appearance(frame, box)
                    if emb is not None:
                        self.appearances[self.next_id] = emb
                self.next_id += 1
            return self.objects

        # 1. Predict track positions along velocity vectors
        object_ids = list(self.objects.keys())
        pred_boxes = [self.predict_box(oid) for oid in object_ids]
        pred_centroids = [(((b[0] + b[2]) / 2.0), b[3]) for b in pred_boxes]

        det_centroids = [(((b[0] + b[2]) / 2.0), b[3]) for b in detections]
        det_appearances = [self.extract_appearance(frame, b) if frame is not None else None for b in detections]

        # 2. Build cost matrix combining predicted spatial distance, IoU, and appearance cosine distance
        num_tracks = len(object_ids)
        num_dets = len(detections)
        cost_matrix = np.zeros((num_tracks, num_dets), dtype=np.float32)

        for i, oid in enumerate(object_ids):
            pred_b = pred_boxes[i]
            pcx, pcy = pred_centroids[i]
            track_app = self.appearances.get(oid)

            for j, det_b in enumerate(detections):
                dcx, dcy = det_centroids[j]
                spatial_dist = math.hypot(pcx - dcx, pcy - dcy)
                norm_dist = min(1.0, spatial_dist / self.max_distance)
                iou = self._compute_iou(pred_b, det_b)
                iou_cost = 1.0 - iou

                det_app = det_appearances[j]
                if track_app is not None and det_app is not None:
                    sim = max(0.0, float(np.dot(track_app, det_app)))
                    app_cost = 1.0 - sim
                    cost = 0.40 * norm_dist + 0.35 * iou_cost + 0.25 * app_cost
                else:
                    cost = 0.55 * norm_dist + 0.45 * iou_cost

                # Hard gating: reject if both distance exceeds max and IoU is negligible
                if spatial_dist > self.max_distance and iou < 0.10:
                    cost = 1.0

                cost_matrix[i, j] = cost

        # 3. Solve optimal bipartite matching
        matches, unmatched_tracks, unmatched_dets = solve_linear_assignment(cost_matrix, thresh=0.68)

        # 4. Update matched tracks
        for row, col in matches:
            oid = object_ids[row]
            det_box = detections[col]
            cx = (det_box[0] + det_box[2]) * 0.5
            cy = det_box[3]
            old_cx, old_cy = self.prev_centroids.get(oid, (cx, cy))
            vx = cx - old_cx
            vy = cy - old_cy
            prev_vx, prev_vy = self.velocities.get(oid, (0.0, 0.0))
            self.velocities[oid] = (0.7 * vx + 0.3 * prev_vx, 0.7 * vy + 0.3 * prev_vy)
            self.prev_centroids[oid] = (cx, cy)
            self.objects[oid] = det_box
            self.disappeared[oid] = 0

            det_app = det_appearances[col]
            if det_app is not None:
                if oid in self.appearances:
                    self.appearances[oid] = 0.85 * self.appearances[oid] + 0.15 * det_app
                else:
                    self.appearances[oid] = det_app

        # 5. Handle unmatched tracks
        for row in unmatched_tracks:
            oid = object_ids[row]
            self.disappeared[oid] += 1
            if self.disappeared[oid] <= self.max_disappeared:
                self.objects[oid] = self.predict_box(oid)
            else:
                self.objects.pop(oid, None)
                self.disappeared.pop(oid, None)
                self.velocities.pop(oid, None)
                self.prev_centroids.pop(oid, None)
                self.appearances.pop(oid, None)

        # 6. Handle unmatched detections (spawn new track)
        for col in unmatched_dets:
            det_box = detections[col]
            new_id = self.next_id
            self.next_id += 1
            self.objects[new_id] = det_box
            self.disappeared[new_id] = 0
            cx = (det_box[0] + det_box[2]) * 0.5
            cy = det_box[3]
            self.prev_centroids[new_id] = (cx, cy)
            self.velocities[new_id] = (0.0, 0.0)
            det_app = det_appearances[col]
            if det_app is not None:
                self.appearances[new_id] = det_app

        return {oid: box for oid, box in self.objects.items() if self.disappeared.get(oid, 0) == 0} if only_active else self.objects


# Backward compatibility alias
LocalTracker = RobustFallbackTracker


# The frame-counted track-memory settings (ByteTrack/BoT-SORT track_buffer, body_persistence,
# max_visual_coast, face_persistence) are read as "frames at this speed": entrance camera 101's
# measured processing rate when exits were validated on real snapshots (2026-12). They are converted to
# seconds once and back to frames at each camera's measured rate, so a faster or slower camera keeps
# people in memory for the same time instead of forgetting them sooner (new tracker IDs at the door,
# exits then matched by clothing instead of by track).
TRACK_MEMORY_REFERENCE_FPS = 19.0


class TrackMemoryScaler:
    """Keeps track memory constant in seconds by rescaling frame counts to the measured frame rate.

    Fed the interval between processed frames while someone is tracked (idle-throttled gaps and stalls
    are ignored). Every `apply_interval_s` it re-derives the scale (measured fps / reference fps) and
    applies it only when it moved by at least `min_change`, so frame counts do not jitter.
    Until the first measurement the scale is 1.0: identical to the configured frames.
    """

    MIN_FRAMES = {"face": 2, "body": 4, "coast": 2, "primary": 10}

    def __init__(
        self,
        face_persistence: int,
        body_persistence: int,
        max_visual_coast: int,
        reference_fps: float = TRACK_MEMORY_REFERENCE_FPS,
        apply_interval_s: float = 5.0,
        min_change: float = 0.10,
        fps_bounds: Tuple[float, float] = (3.0, 60.0),
        ema_alpha: float = 0.05,
    ):
        self.base = {"face": int(face_persistence), "body": int(body_persistence), "coast": int(max_visual_coast)}
        self.reference_fps = float(reference_fps)
        self.apply_interval_s = float(apply_interval_s)
        self.min_change = float(min_change)
        self.fps_bounds = fps_bounds
        self.ema_alpha = float(ema_alpha)
        self.scale = 1.0
        self._dt_ema: Optional[float] = None
        self._last_check = 0.0
        self._primary_done: Set[int] = set()  # id() of Ultralytics trackers already set at this scale

    def observe_frame_interval(self, dt: float) -> None:
        """Seconds between two consecutive processed frames while the scene is active."""
        if not (1.0 / (2.0 * self.fps_bounds[1]) <= dt <= 1.0):
            return  # sub-60fps noise or a stall/idle gap: not the tracking rate
        self._dt_ema = dt if self._dt_ema is None else self._dt_ema + self.ema_alpha * (dt - self._dt_ema)

    def measured_fps(self) -> Optional[float]:
        if not self._dt_ema:
            return None
        lo, hi = self.fps_bounds
        return min(hi, max(lo, 1.0 / self._dt_ema))

    def frames(self, key: str, base: Optional[int] = None) -> int:
        b = self.base[key] if base is None else int(base)
        return max(self.MIN_FRAMES[key], int(round(b * self.scale)))

    def seconds(self, key: str, base: Optional[int] = None) -> float:
        b = self.base[key] if base is None else int(base)
        return b / self.reference_fps

    def maybe_rescale(self, now: float) -> bool:
        """Returns True when the scale changed (callers then re-apply the local settings)."""
        if now - self._last_check < self.apply_interval_s:
            return False
        self._last_check = now
        fps = self.measured_fps()
        if fps is None:
            return False
        new_scale = fps / self.reference_fps
        if abs(new_scale / self.scale - 1.0) < self.min_change:
            return False
        self.scale = new_scale
        self._primary_done.clear()
        return True

    def apply_local(self, local_tracker: Any, smoother: Any) -> None:
        body = self.frames("body")
        if local_tracker is not None:
            local_tracker.max_disappeared = body
        if smoother is not None:
            smoother.face_persistence = self.frames("face")
            smoother.body_persistence = body
            smoother.max_visual_coast = self.frames("coast")

    def apply_primary(self, trackers: Any) -> None:
        """Sets ByteTrack/BoT-SORT max_frames_lost from each tracker's own track_buffer. Cheap per frame:
        a tracker is only touched once per scale (and again if Ultralytics recreates it)."""
        for trk in trackers or ():
            if id(trk) in self._primary_done:
                continue
            base = getattr(getattr(trk, "args", None), "track_buffer", None)
            if base is None:
                base = getattr(trk, "max_frames_lost", None)
            if base is None:
                continue
            trk.max_frames_lost = self.frames("primary", base)
            self._primary_done.add(id(trk))

    def describe(self, primary_base: Optional[int] = None) -> str:
        parts = []
        if primary_base:
            parts.append(f"track buffer {self.frames('primary', primary_base)}f/{self.seconds('primary', primary_base):.1f}s")
        parts += [f"body {self.frames('body')}f/{self.seconds('body'):.2f}s",
                  f"coast {self.frames('coast')}f/{self.seconds('coast'):.2f}s",
                  f"face {self.frames('face')}f/{self.seconds('face'):.2f}s"]
        return ", ".join(parts)


# ---------------------------------------------------------------------------
# Anti-Jitter EMA Track Smoother & Face Hysteresis Filter
# ---------------------------------------------------------------------------
class TrackSmoother:
    """
    Temporal filter & hysteresis manager for tracked persons and facial features.
    1. Anti-jitter Exponential Moving Average (EMA) with velocity deadband filter.
       Freezes bounding boxes when centroid movement < deadband (default 3.5px),
       eliminating sub-pixel micro-jitter on seated employees or stationary individuals.
    2. Face State Hysteresis & Track Memory Buffer:
       Retains neural face detections across momentary drops (up to N frames)
       to eliminate rapid color-flashing between Magenta 'Face' and Lavender 'Head (Away)'.
    3. Facial Landmark EMA smoothing (stabilizes the 5 landmark points).
    4. Head Fallback Box smoothing.
    """

    def __init__(
        self,
        alpha: float = 0.35,
        deadband_px: float = 6.0,
        face_persistence: int = 8,
        body_persistence: int = 26,
        max_visual_coast: int = 20,
        enabled: bool = True,
    ):
        self.alpha = float(alpha)
        self.deadband_px = float(deadband_px)
        self.face_persistence = int(face_persistence)
        self.body_persistence = int(body_persistence)
        self.max_visual_coast = int(max_visual_coast)
        self.enabled = enabled

        # Person body boxes: obj_id -> (x1, y1, x2, y2)
        self.body_boxes: Dict[int, Tuple[float, float, float, float]] = {}
        # Person previous centroids: obj_id -> (cx, cy)
        self.prev_centroids: Dict[int, Tuple[float, float]] = {}

        # Face state: obj_id -> dict
        self.face_tracks: Dict[int, dict] = {}

        # Head fallback boxes: obj_id -> (fx1, fy1, fx2, fy2)
        self.head_boxes: Dict[int, Tuple[float, float, float, float]] = {}

        # Track disappeared counter for GC
        self.disappeared: Dict[int, int] = {}
        # Track velocity vector: obj_id -> (vx, vy)
        self.velocities: Dict[int, Tuple[float, float]] = {}
        # Persistent ID alias mapping to maintain consistent IDs across frames
        self.id_aliases: Dict[int, int] = {}

    @staticmethod
    def _compute_iou(
        boxA: Tuple[float, float, float, float], boxB: Tuple[float, float, float, float]
    ) -> float:
        """Calculates Intersection-over-Union (IoU) between two bounding boxes."""
        xA = max(boxA[0], boxB[0])
        yA = max(boxA[1], boxB[1])
        xB = min(boxA[2], boxB[2])
        yB = min(boxA[3], boxB[3])
        interArea = max(0.0, xB - xA) * max(0.0, yB - yA)
        boxAArea = max(0.0, boxA[2] - boxA[0]) * max(0.0, boxA[3] - boxA[1])
        boxBArea = max(0.0, boxB[2] - boxB[0]) * max(0.0, boxB[3] - boxB[1])
        denom = float(boxAArea + boxBArea - interArea)
        return (interArea / denom) if denom > 0.0 else 0.0

    def recover_missing_tracks(
        self,
        unmatched_boxes: List[Tuple[float, float, float, float]],
        max_dist: float = 110.0,
        min_iou: float = 0.20,
    ) -> Dict[int, Tuple[float, float, float, float]]:
        """
        Attempts to associate detections without IDs to recently missing tracks
        in the smoother persistence buffer, preventing duplicate tracks and identity switches.
        """
        recovered: Dict[int, Tuple[float, float, float, float]] = {}
        if not self.enabled or not unmatched_boxes:
            return recovered

        missing_ids = [
            tid
            for tid, count in self.disappeared.items()
            if 0 < count <= self.body_persistence and tid in self.body_boxes
        ]
        if not missing_ids:
            return recovered

        used_missing: Set[int] = set()
        for box in unmatched_boxes:
            ncx = (box[0] + box[2]) * 0.5
            ncy = (box[1] + box[3]) * 0.5
            best_mid = None
            best_score = float("inf")

            for mid in missing_ids:
                if mid in used_missing:
                    continue
                pbox = self.body_boxes[mid]
                count = self.disappeared.get(mid, 1)
                vx, vy = self.velocities.get(mid, (0.0, 0.0))
                mcx, mcy = self.prev_centroids.get(mid, ((pbox[0] + pbox[2]) * 0.5, (pbox[1] + pbox[3]) * 0.5))
                pred_mcx = mcx + vx * count
                pred_mcy = mcy + vy * count
                pred_pbox = (pbox[0] + vx * count, pbox[1] + vy * count, pbox[2] + vx * count, pbox[3] + vy * count)

                iou = self._compute_iou(box, pred_pbox)
                dist = math.hypot(ncx - pred_mcx, ncy - pred_mcy)

                if iou >= min_iou or dist < max_dist:
                    score = dist - (iou * 100.0)
                    if score < best_score:
                        best_score = score
                        best_mid = mid

            if best_mid is not None:
                recovered[best_mid] = box
                used_missing.add(best_mid)
                self.disappeared[best_mid] = 0

        return recovered

    def smooth_body_boxes(
        self,
        tracked_objects: Dict[int, Tuple[float, float, float, float]],
        frame_shape: Optional[Tuple[int, int]] = None,
    ) -> Dict[int, Tuple[float, float, float, float]]:
        """Applies EMA smoothing, ultra-low-latency persistence coasting across drops, and velocity deadband to person body boxes."""
        if not self.enabled:
            return tracked_objects

        fw, fh = frame_shape if frame_shape is not None else (None, None)

        def _is_near_edge(box: Tuple[float, float, float, float], margin: float = 25.0) -> bool:
            if fw is None or fh is None:
                return False
            return (
                box[0] <= margin
                or box[1] <= margin
                or box[2] >= (fw - margin)
                or box[3] >= (fh - margin)
            )

        # 0. Apply persistent ID aliases to maintain consistent IDs across frames
        if self.id_aliases:
            remapped_tracked = {}
            for tid, box in tracked_objects.items():
                target_id = self.id_aliases.get(tid, tid)
                remapped_tracked[target_id] = box
            tracked_objects = remapped_tracked

        # 1. Re-associate new ByteTrack IDs to recently missing/active tracks not in incoming tracked_objects
        missing_ids = [
            tid
            for tid in list(self.body_boxes.keys())
            if tid not in tracked_objects and self.disappeared.get(tid, 0) <= self.body_persistence
        ]
        remap: Dict[int, int] = {}
        if missing_ids:
            for new_id, box in tracked_objects.items():
                if new_id not in self.body_boxes and new_id not in self.id_aliases:
                    ncx = (box[0] + box[2]) * 0.5
                    ncy = (box[1] + box[3]) * 0.5
                    best_match = None
                    best_dist = 110.0  # max re-association pixel distance
                    for mid in missing_ids:
                        mcx, mcy = self.prev_centroids.get(mid, (0.0, 0.0))
                        d = math.hypot(ncx - mcx, ncy - mcy)
                        if d < best_dist:
                            best_dist = d
                            best_match = mid
                    if best_match is not None:
                        remap[new_id] = best_match
                        self.id_aliases[new_id] = best_match
                        missing_ids.remove(best_match)

        if remap:
            remapped_tracked = {}
            for tid, box in tracked_objects.items():
                target_id = remap.get(tid, tid)
                remapped_tracked[target_id] = box
            tracked_objects = remapped_tracked

        active_ids = set(tracked_objects.keys())

        # 2. Update disappearance counters & purge tracks exceeding cutoff or exiting image edge
        for old_id in list(self.body_boxes.keys()):
            if old_id not in active_ids:
                self.disappeared[old_id] = self.disappeared.get(old_id, 0) + 1
                old_box = self.body_boxes[old_id]
                # If person was near the frame boundary when detection dropped, they exited the camera!
                # Purge immediately so the green box disappears with ZERO delay.
                if _is_near_edge(old_box) or self.disappeared[old_id] > self.body_persistence:
                    self.body_boxes.pop(old_id, None)
                    self.prev_centroids.pop(old_id, None)
                    self.face_tracks.pop(old_id, None)
                    self.head_boxes.pop(old_id, None)
                    self.disappeared.pop(old_id, None)
                    self.velocities.pop(old_id, None)
                    self.id_aliases = {k: v for k, v in self.id_aliases.items() if v != old_id and k != old_id}
            else:
                self.disappeared[old_id] = 0

        smoothed_dict: Dict[int, Tuple[float, float, float, float]] = {}

        # 3. Smooth active detections with EMA and velocity deadband
        for obj_id, raw_box in tracked_objects.items():
            rx1, ry1, rx2, ry2 = raw_box
            rcx = (rx1 + rx2) * 0.5
            rcy = (ry1 + ry2) * 0.5

            if obj_id not in self.body_boxes:
                self.body_boxes[obj_id] = raw_box
                self.prev_centroids[obj_id] = (rcx, rcy)
                self.velocities[obj_id] = (0.0, 0.0)
                smoothed_dict[obj_id] = raw_box
                continue

            px1, py1, px2, py2 = self.body_boxes[obj_id]
            pcx, pcy = self.prev_centroids[obj_id]

            vx = rcx - pcx
            vy = rcy - pcy
            prev_vx, prev_vy = self.velocities.get(obj_id, (0.0, 0.0))
            self.velocities[obj_id] = (0.7 * vx + 0.3 * prev_vx, 0.7 * vy + 0.3 * prev_vy)

            dist = math.hypot(rcx - pcx, rcy - pcy)
            dw = abs((rx2 - rx1) - (px2 - px1))
            dh = abs((ry2 - ry1) - (py2 - py1))

            # Stationary velocity deadband: if motion is negligible, freeze the box completely
            if dist < self.deadband_px and dw < 4.0 and dh < 4.0:
                smoothed_dict[obj_id] = self.body_boxes[obj_id]
                continue

            # Exponential Moving Average for fluid, lag-free motion
            sx1 = self.alpha * rx1 + (1.0 - self.alpha) * px1
            sy1 = self.alpha * ry1 + (1.0 - self.alpha) * py1
            sx2 = self.alpha * rx2 + (1.0 - self.alpha) * px2
            sy2 = self.alpha * ry2 + (1.0 - self.alpha) * py2

            smoothed_box = (sx1, sy1, sx2, sy2)
            self.body_boxes[obj_id] = smoothed_box
            self.prev_centroids[obj_id] = ((sx1 + sx2) * 0.5, (sy1 + sy2) * 0.5)
            smoothed_dict[obj_id] = smoothed_box

        # 4. Ultra-responsive Persistence Coasting: Retain momentarily missed detections within a tight visual window (max 1-2 frames / ~60-90ms)
        # to smooth out single-frame detector blips, but NEVER display ghost boxes for 2-3 seconds when someone leaves!
        for old_id, miss_count in list(self.disappeared.items()):
            if 0 < miss_count <= self.max_visual_coast and old_id in self.body_boxes and old_id not in smoothed_dict:
                old_box = self.body_boxes[old_id]
                if not _is_near_edge(old_box):
                    vx, vy = self.velocities.get(old_id, (0.0, 0.0))
                    coasted_box = (old_box[0] + vx, old_box[1] + vy, old_box[2] + vx, old_box[3] + vy)
                    # Never coast a missing track if an active box already covers the same physical space
                    is_covered = any(
                        self._compute_iou(coasted_box, abox) > 0.30 for abox in smoothed_dict.values()
                    )
                    if not is_covered:
                        smoothed_dict[old_id] = coasted_box

        # 5. Overlap De-duplication (Track NMS): eliminate duplicate / ghost bounding boxes on the same individual
        deduped_dict: Dict[int, Tuple[float, float, float, float]] = {}
        sorted_candidates = sorted(
            smoothed_dict.items(),
            key=lambda item: (self.disappeared.get(item[0], 0), item[0]),
        )
        for tid, box in sorted_candidates:
            has_duplicate = False
            for kept_id, kept_box in deduped_dict.items():
                if self._compute_iou(box, kept_box) > 0.38:
                    has_duplicate = True
                    break
            if not has_duplicate:
                deduped_dict[tid] = box

        return deduped_dict

    def update_face(
        self,
        obj_id: int,
        matched_face: Optional[dict],
        person_box: Tuple[float, float, float, float],
        face_scale: float,
        frame_w: int,
        frame_h: int,
    ) -> Optional[dict]:
        """
        Updates face state for obj_id with EMA coordinate smoothing, landmark smoothing,
        and temporal persistence buffer to eliminate flicker.
        """
        if not self.enabled:
            if matched_face is not None:
                mfx, mfy, mfw, mfh = matched_face["box"]
                pad_w = int(mfw * 0.05 * face_scale)
                pad_h = int(mfh * 0.05 * face_scale)
                bx1 = max(0, int(mfx - pad_w))
                by1 = max(0, int(mfy - pad_h))
                bx2 = min(frame_w, int(mfx + mfw + pad_w))
                by2 = min(frame_h, int(mfy + mfh + pad_h))
                return {
                    "box": (bx1, by1, bx2, by2),
                    "conf": matched_face["conf"],
                    "landmarks": matched_face.get("landmarks", []),
                    "is_buffered": False,
                }
            return None

        px1, py1, px2, py2 = person_box
        curr_body_cx = (px1 + px2) * 0.5
        curr_body_cy = (py1 + py2) * 0.5

        if matched_face is not None:
            # Fresh detection from SCRFD or YuNet
            mfx, mfy, mfw, mfh = matched_face["box"]
            pad_w = int(mfw * 0.05 * face_scale)
            pad_h = int(mfh * 0.05 * face_scale)
            raw_bx1 = max(0.0, float(mfx - pad_w))
            raw_by1 = max(0.0, float(mfy - pad_h))
            raw_bx2 = min(float(frame_w), float(mfx + mfw + pad_w))
            raw_by2 = min(float(frame_h), float(mfy + mfh + pad_h))
            raw_conf = float(matched_face["conf"])
            raw_landmarks = matched_face.get("landmarks", [])

            prev_state = self.face_tracks.get(obj_id)
            if prev_state is not None and prev_state.get("active", False):
                # Apply smoothing to face box coordinates
                pbx1, pby1, pbx2, pby2 = prev_state["box"]
                pfcx = (pbx1 + pbx2) * 0.5
                pfcy = (pby1 + pby2) * 0.5
                nfcx = (raw_bx1 + raw_bx2) * 0.5
                nfcy = (raw_by1 + raw_by2) * 0.5
                fdist = math.hypot(nfcx - pfcx, nfcy - pfcy)

                if fdist < 2.5:
                    # Deadband: hold face box coordinates steady
                    sbx1, sby1, sbx2, sby2 = pbx1, pby1, pbx2, pby2
                else:
                    sbx1 = self.alpha * raw_bx1 + (1.0 - self.alpha) * pbx1
                    sby1 = self.alpha * raw_by1 + (1.0 - self.alpha) * pby1
                    sbx2 = self.alpha * raw_bx2 + (1.0 - self.alpha) * pbx2
                    sby2 = self.alpha * raw_by2 + (1.0 - self.alpha) * pby2
                    sbx2 = max(sbx1 + 10.0, sbx2)
                    sby2 = max(sby1 + 10.0, sby2)

                # Smooth facial landmarks
                prev_lms = prev_state.get("landmarks", [])
                if len(prev_lms) == len(raw_landmarks) and len(raw_landmarks) > 0:
                    smoothed_lms = []
                    for (rx, ry), (px, py) in zip(raw_landmarks, prev_lms):
                        slx = int(round(self.alpha * rx + (1.0 - self.alpha) * px))
                        sly = int(round(self.alpha * ry + (1.0 - self.alpha) * py))
                        smoothed_lms.append((slx, sly))
                else:
                    smoothed_lms = raw_landmarks

                s_conf = 0.75 * raw_conf + 0.10 * prev_state.get("conf", raw_conf)
                hit_count = prev_state.get("hit_count", 0) + 1
            else:
                sbx1, sby1, sbx2, sby2 = raw_bx1, raw_by1, raw_bx2, raw_by2
                smoothed_lms = raw_landmarks
                s_conf = raw_conf
                hit_count = 1

            face_res = {
                "box": (int(round(sbx1)), int(round(sby1)), int(round(sbx2)), int(round(sby2))),
                "conf": s_conf,
                "landmarks": smoothed_lms,
                "is_buffered": False,
                "active": True,
                "miss_count": 0,
                "hit_count": hit_count,
                "last_body_cx": curr_body_cx,
                "last_body_cy": curr_body_cy,
            }
            self.face_tracks[obj_id] = face_res
            return face_res

        # If no face was detected in this frame by SCRFD
        prev_state = self.face_tracks.get(obj_id)
        if prev_state is not None and prev_state.get("active", False):
            miss_count = prev_state.get("miss_count", 0) + 1
            prev_state["miss_count"] = miss_count

            if miss_count <= self.face_persistence:
                # Retain face via track memory buffer!
                # Translate with person's body movement if body shifted
                last_bcx = prev_state.get("last_body_cx", curr_body_cx)
                last_bcy = prev_state.get("last_body_cy", curr_body_cy)
                dx = curr_body_cx - last_bcx
                dy = curr_body_cy - last_bcy

                pbx1, pby1, pbx2, pby2 = prev_state["box"]
                nbx1 = int(round(max(0, min(frame_w - 1, pbx1 + dx))))
                nby1 = int(round(max(0, min(frame_h - 1, pby1 + dy))))
                nbx2 = int(round(max(0, min(frame_w, pbx2 + dx))))
                nby2 = int(round(max(0, min(frame_h, pby2 + dy))))

                # Shift landmarks along with body movement
                shifted_lms = [(int(lx + dx), int(ly + dy)) for (lx, ly) in prev_state.get("landmarks", [])]

                prev_state["box"] = (nbx1, nby1, nbx2, nby2)
                prev_state["landmarks"] = shifted_lms
                prev_state["last_body_cx"] = curr_body_cx
                prev_state["last_body_cy"] = curr_body_cy
                prev_state["is_buffered"] = True
                return prev_state
            else:
                # Persistent window expired, deactivate face so head fallback takes over cleanly
                prev_state["active"] = False

        return None

    def smooth_head_box(
        self,
        obj_id: int,
        raw_head_box: Tuple[int, int, int, int],
    ) -> Tuple[int, int, int, int]:
        """Smooths anatomical head fallback box to eliminate jitter when looking away."""
        if not self.enabled:
            return raw_head_box

        rx1, ry1, rx2, ry2 = raw_head_box
        if obj_id not in self.head_boxes:
            self.head_boxes[obj_id] = (float(rx1), float(ry1), float(rx2), float(ry2))
            return raw_head_box

        px1, py1, px2, py2 = self.head_boxes[obj_id]
        hcx = (rx1 + rx2) * 0.5
        hcy = (ry1 + ry2) * 0.5
        phcx = (px1 + px2) * 0.5
        phcy = (py1 + py2) * 0.5

        if math.hypot(hcx - phcx, hcy - phcy) < 2.5:
            return (int(round(px1)), int(round(py1)), int(round(px2)), int(round(py2)))

        sx1 = self.alpha * rx1 + (1.0 - self.alpha) * px1
        sy1 = self.alpha * ry1 + (1.0 - self.alpha) * py1
        sx2 = self.alpha * rx2 + (1.0 - self.alpha) * px2
        sy2 = self.alpha * ry2 + (1.0 - self.alpha) * py2

        self.head_boxes[obj_id] = (sx1, sy1, sx2, sy2)
        return (int(round(sx1)), int(round(sy1)), int(round(sx2)), int(round(sy2)))


# ---------------------------------------------------------------------------
# Employee Department Dwell & Presence Tracker
# ---------------------------------------------------------------------------
class EmployeeDepartmentTracker:
    """
    Real-Time Employee Department & Section Dwell Time Tracker.
    - Accurately tracks when recognized showroom staff enter a department, how much continuous
      time they spend inside, and when they exit.
    - Emits high-visibility, formatted console logs:
      * Entry:
        [--> EMPLOYEE ENTERED DEPARTMENT] Staff {name} ({emp_id}) entered '{dept_name}' at {time_str}
      * Active Dwell Updates (default every 10s):
        [⏱️ EMPLOYEE IN DEPARTMENT] Staff {name} ({emp_id}) in '{dept_name}' | Time spent: {dwell_str} ({seconds}s) | Total today: {cumul_str}
      * Exit:
        [<-- EMPLOYEE LEFT DEPARTMENT] Staff {name} ({emp_id}) left '{dept_name}' | Total time spent: {dwell_str} ({seconds}s) | Total today: {cumul_str} (Visits: {visits})
    - Keyed by persistent employee_id, ensuring zero timer resets or losses on ByteTrack ID flips.
    - Seamlessly transfers pre-recognition candidate track dwell time once biometric verification succeeds.
    - Debounces exits by 2.0s to prevent false exits due to momentary edge crossings or occlusions.
    - Formats digital timers (MM:SS) for bounding box badges & HUD telemetry.
    """

    def __init__(self, log_interval: float = 10.0, exit_debounce: float = 2.0):
        self.log_interval = float(log_interval)
        self.exit_debounce = float(exit_debounce)

        # Active employee department sessions: emp_id -> dict
        self.active_sessions: Dict[str, dict] = {}

        # Pending exit timestamps: emp_id -> timestamp when first not seen in dept
        self.pending_exits: Dict[str, float] = {}

        # Cumulative time spent per employee per department: emp_id -> { dept_id: total_seconds }
        self.cumulative_dwell: Dict[str, Dict[str, float]] = {}

        # Visit counts per employee per department: emp_id -> { dept_id: count }
        self.visit_counts: Dict[str, Dict[str, int]] = {}

        # Unconfirmed track history before biometric confirmation:
        # track_id (str) -> { "dept_id": str, "dept_name": str, "entry_time": float, "last_seen_time": float }
        self.unconfirmed_tracks: Dict[str, dict] = {}

    @staticmethod
    def format_duration(seconds: float) -> str:
        """Formats duration into human-readable representation: e.g. '45s', '2m 15s', '1h 05m 20s'."""
        secs = int(max(0, round(seconds)))
        if secs < 60:
            return f"{secs}s"
        mins = secs // 60
        rem_secs = secs % 60
        if mins < 60:
            return f"{mins}m {rem_secs:02d}s"
        hrs = mins // 60
        rem_mins = mins % 60
        return f"{hrs}h {rem_mins:02d}m {rem_secs:02d}s"

    @staticmethod
    def format_digital(seconds: float) -> str:
        """Formats duration into digital clock format: MM:SS or HH:MM:SS."""
        secs = int(max(0, round(seconds)))
        mins = secs // 60
        rem_secs = secs % 60
        if mins < 60:
            return f"{mins:02d}:{rem_secs:02d}"
        hrs = mins // 60
        rem_mins = mins % 60
        return f"{hrs:02d}:{rem_mins:02d}:{rem_secs:02d}"

    def update_employee_presence(
        self,
        emp_id: str,
        emp_name: str,
        current_dept: Optional[Tuple[str, str]],
        now_ts: float,
        track_id: Optional[str] = None,
    ) -> None:
        """
        Updates employee presence in a department.
        current_dept: (dept_id, dept_name) or None if outside all departments.
        """
        emp_id = str(emp_id)
        if not emp_name:
            emp_name = emp_id

        if current_dept is not None:
            dept_id, dept_name = current_dept
            # Employee confirmed inside department: cancel any pending exit timer
            self.pending_exits.pop(emp_id, None)

            if emp_id in self.active_sessions:
                session = self.active_sessions[emp_id]
                if session["dept_id"] == dept_id:
                    # Ongoing dwell in same department
                    session["last_seen_time"] = now_ts
                    session["emp_name"] = emp_name
                    if track_id:
                        session["track_id"] = str(track_id)

                    time_spent = max(0.0, now_ts - session["entry_time"])
                    if now_ts - session["last_log_time"] >= self.log_interval:
                        session["last_log_time"] = now_ts
                        dur_str = self.format_duration(time_spent)
                        cumul_so_far = self.cumulative_dwell.get(emp_id, {}).get(dept_id, 0.0) + time_spent
                        cumul_str = self.format_duration(cumul_so_far)
                        print(
                            f"[⏱️ EMPLOYEE IN DEPARTMENT] Staff {emp_name} ({emp_id}) in '{dept_name}' | "
                            f"Time spent: {dur_str} ({time_spent:.1f}s) | Total today: {cumul_str}"
                        )
                else:
                    # Transitioned directly into a different department
                    old_dept_id = session["dept_id"]
                    old_dept_name = session["dept_name"]
                    spent = session["last_seen_time"] - session["entry_time"]
                    self._finalize_exit(emp_id, session["emp_name"], old_dept_id, old_dept_name, spent)

                    # Start new department session
                    self._start_session(emp_id, emp_name, dept_id, dept_name, now_ts, track_id)
            else:
                # New entry into department
                entry_time = now_ts
                if track_id and str(track_id) in self.unconfirmed_tracks:
                    cand = self.unconfirmed_tracks.pop(str(track_id))
                    if cand.get("dept_id") == dept_id:
                        entry_time = cand.get("entry_time", now_ts)

                self._start_session(emp_id, emp_name, dept_id, dept_name, entry_time, track_id, current_ts=now_ts)

        else:
            # Employee is not inside any department zone in this frame
            if emp_id in self.active_sessions:
                if emp_id not in self.pending_exits:
                    self.pending_exits[emp_id] = now_ts
                else:
                    outside_dur = now_ts - self.pending_exits[emp_id]
                    if outside_dur >= self.exit_debounce:
                        session = self.active_sessions.pop(emp_id)
                        self.pending_exits.pop(emp_id, None)
                        spent = session["last_seen_time"] - session["entry_time"]
                        self._finalize_exit(emp_id, session["emp_name"], session["dept_id"], session["dept_name"], spent)

    def _start_session(
        self,
        emp_id: str,
        emp_name: str,
        dept_id: str,
        dept_name: str,
        entry_time: float,
        track_id: Optional[str] = None,
        current_ts: Optional[float] = None,
    ) -> None:
        now_ts = current_ts or entry_time
        self.active_sessions[emp_id] = {
            "emp_id": emp_id,
            "emp_name": emp_name,
            "dept_id": dept_id,
            "dept_name": dept_name,
            "entry_time": entry_time,
            "last_seen_time": now_ts,
            "last_log_time": now_ts,
            "track_id": str(track_id) if track_id else None,
        }
        time_str = datetime.now().strftime("%H:%M:%S")
        tid_tag = f" [Track #{track_id}]" if track_id else ""
        dwell_prior = now_ts - entry_time
        if dwell_prior > 1.5:
            dwell_str = self.format_duration(dwell_prior)
            print(
                f"[--> EMPLOYEE DETECTED IN DEPARTMENT] Staff {emp_name} ({emp_id}){tid_tag} "
                f"detected inside '{dept_name}' at {time_str} (Dwell so far: {dwell_str})"
            )
        else:
            print(
                f"[--> EMPLOYEE ENTERED DEPARTMENT] Staff {emp_name} ({emp_id}){tid_tag} "
                f"entered '{dept_name}' at {time_str}"
            )

    def _finalize_exit(self, emp_id: str, emp_name: str, dept_id: str, dept_name: str, time_spent: float) -> None:
        if time_spent < 1.0:
            return
        emp_cumul = self.cumulative_dwell.setdefault(emp_id, {})
        emp_cumul[dept_id] = emp_cumul.get(dept_id, 0.0) + time_spent

        emp_visits = self.visit_counts.setdefault(emp_id, {})
        emp_visits[dept_id] = emp_visits.get(dept_id, 0) + 1

        dur_str = self.format_duration(time_spent)
        tot_cumul_str = self.format_duration(emp_cumul[dept_id])
        num_visits = emp_visits[dept_id]
        print(
            f"[<-- EMPLOYEE LEFT DEPARTMENT] Staff {emp_name} ({emp_id}) left '{dept_name}' | "
            f"Total time spent: {dur_str} ({time_spent:.1f}s) | "
            f"Total today: {tot_cumul_str} (Visits: {num_visits})"
        )

    def update_unconfirmed_track(self, track_id: str, dept: Optional[Tuple[str, str]], now_ts: float) -> None:
        """Tracks department presence for candidate tracks before facial recognition confirms identity."""
        tid = str(track_id)
        if dept is not None:
            dept_id, dept_name = dept
            if tid in self.unconfirmed_tracks and self.unconfirmed_tracks[tid]["dept_id"] == dept_id:
                self.unconfirmed_tracks[tid]["last_seen_time"] = now_ts
            else:
                self.unconfirmed_tracks[tid] = {
                    "dept_id": dept_id,
                    "dept_name": dept_name,
                    "entry_time": now_ts,
                    "last_seen_time": now_ts,
                }
        else:
            if tid in self.unconfirmed_tracks:
                if now_ts - self.unconfirmed_tracks[tid]["last_seen_time"] >= self.exit_debounce:
                    self.unconfirmed_tracks.pop(tid, None)

    def promote_track_to_employee(self, track_id: str, emp_id: str, emp_name: str, now_ts: float) -> None:
        """Promotes a track to an identified employee, transferring active department dwell if applicable."""
        tid = str(track_id)
        emp_id = str(emp_id)
        if tid in self.unconfirmed_tracks:
            cand = self.unconfirmed_tracks.pop(tid)
            if emp_id not in self.active_sessions:
                self._start_session(
                    emp_id=emp_id,
                    emp_name=emp_name,
                    dept_id=cand["dept_id"],
                    dept_name=cand["dept_name"],
                    entry_time=cand["entry_time"],
                    track_id=tid,
                    current_ts=now_ts,
                )

    def tick_inactive_employees(self, visible_staff_ids: Set[str], now_ts: float) -> None:
        """Checks for employees in active sessions who were not seen in this frame."""
        for emp_id in list(self.active_sessions.keys()):
            if emp_id not in visible_staff_ids:
                if emp_id not in self.pending_exits:
                    self.pending_exits[emp_id] = now_ts
                else:
                    if (now_ts - self.pending_exits[emp_id]) >= self.exit_debounce:
                        session = self.active_sessions.pop(emp_id)
                        self.pending_exits.pop(emp_id, None)
                        spent = session["last_seen_time"] - session["entry_time"]
                        self._finalize_exit(emp_id, session["emp_name"], session["dept_id"], session["dept_name"], spent)

    def on_employee_lost(self, emp_id: str, now_ts: float) -> None:
        """Immediate cleanup when an employee track expires or is explicitly lost."""
        emp_id = str(emp_id)
        self.pending_exits.pop(emp_id, None)
        if emp_id in self.active_sessions:
            session = self.active_sessions.pop(emp_id)
            spent = session["last_seen_time"] - session["entry_time"]
            self._finalize_exit(emp_id, session["emp_name"], session["dept_id"], session["dept_name"], spent)

    def get_active_dwell_info(self, emp_id: str, now_ts: float) -> Optional[Tuple[str, str, str]]:
        """Returns (dept_name, digital_str, duration_str) or None."""
        session = self.active_sessions.get(str(emp_id))
        if not session:
            return None
        time_spent = max(0.0, now_ts - session["entry_time"])
        return session["dept_name"], self.format_digital(time_spent), self.format_duration(time_spent)

    def get_staff_in_dept(self, dept_id: str, now_ts: float) -> List[Tuple[str, str]]:
        """Returns list of (emp_name, digital_timer_str) for staff currently active in dept_id."""
        res = []
        for emp_id, s in self.active_sessions.items():
            if s["dept_id"] == dept_id:
                dur = self.format_digital(max(0.0, now_ts - s["entry_time"]))
                res.append((s["emp_name"], dur))
        return res

    def get_all_active_summary(self, now_ts: float) -> str:
        """Returns a concise summary string of all staff currently inside departments for HUD ribbon."""
        items = []
        for emp_id, s in self.active_sessions.items():
            dur = self.format_digital(max(0.0, now_ts - s["entry_time"]))
            short_dept = s["dept_name"].split()[0]
            short_name = s["emp_name"].split()[0]
            items.append(f"{short_name} ({short_dept} {dur})")
        return "  |  ".join(items)

    def get_all_active_sessions_payload(self, now_ts: float) -> Dict[str, dict]:
        """Returns JSON-serializable dictionary of active and cumulative employee dwell for heartbeat telemetry."""
        payload = {}
        all_emp_ids = set(self.active_sessions.keys()).union(self.cumulative_dwell.keys())
        for emp_id in all_emp_ids:
            is_active = emp_id in self.active_sessions
            session = self.active_sessions.get(emp_id)
            spent = max(0.0, now_ts - session["entry_time"]) if session else 0.0

            if session:
                dept_id = session["dept_id"]
                dept_name = session["dept_name"]
                emp_name = session["emp_name"]
            else:
                emp_depts = self.cumulative_dwell.get(emp_id, {})
                dept_id = max(emp_depts.keys(), key=lambda d: emp_depts[d]) if emp_depts else "ai_department"
                dept_name = dept_id.replace("_", " ").title()
                emp_name = emp_id

            cumul_total = self.cumulative_dwell.get(emp_id, {}).get(dept_id, 0.0) + spent

            payload[emp_id] = {
                "name": emp_name,
                "department_id": dept_id,
                "department_name": dept_name,
                "is_active": is_active,
                "dwell_seconds": int(round(spent)),
                "dwell_formatted": self.format_digital(spent),
                "total_seconds": int(round(cumul_total)),
                "total_formatted": self.format_duration(cumul_total),
                "visits": self.visit_counts.get(emp_id, {}).get(dept_id, 1 if is_active else 0),
            }
        return payload

    def finalize_all(self, now_ts: float) -> None:
        """Finalizes all active sessions on shutdown and prints a comprehensive summary table."""
        for emp_id in list(self.active_sessions.keys()):
            session = self.active_sessions.pop(emp_id)
            spent = session["last_seen_time"] - session["entry_time"]
            self._finalize_exit(emp_id, session["emp_name"], session["dept_id"], session["dept_name"], spent)
        self.pending_exits.clear()

        # Print summary if any dwell was recorded
        if self.cumulative_dwell:
            print("\n" + "=" * 65)
            print("  SHOWROOM EMPLOYEE DEPARTMENT DWELL TIME SUMMARY")
            print("=" * 65)
            for emp_id, depts in self.cumulative_dwell.items():
                print(f"[*] Employee: {emp_id}")
                for d_id, total_secs in depts.items():
                    v_count = self.visit_counts.get(emp_id, {}).get(d_id, 0)
                    print(f"    - {d_id}: {self.format_duration(total_secs)} ({total_secs:.1f}s) across {v_count} visit(s)")
            print("=" * 65 + "\n")


# ---------------------------------------------------------------------------
# Visitor Detection Zone Dwell & Journey Tracker
# ---------------------------------------------------------------------------
class VisitorZoneTracker:
    """
    Real-Time Visitor Detection Zone Dwell & Journey Tracker.
    - Accurately tracks time spent by showroom customers inside detection zones (Sales Section, AI, etc.)
      as well as general showroom floor ('Main Showroom').
    - Calculates cumulative dwell per zone, formats durations, and synchronizes real-time stats
      with the backend CRM and Tag Visitor modal card.
    - Automatically marks departure time and zone breakdown when visitors leave the camera view.
    """
    # Seconds of continuous staff contact / department engagement that ends a waiting streak.
    ATTENDED_RESET_SECONDS = 10.0

    def __init__(
        self,
        sync_client: Optional[Any] = None,
        sync_interval: float = 4.0,
        waiting_cutoff_seconds: float = 900.0,
        tracks_waiting: bool = True,
    ):
        self.sync_client = sync_client
        self.sync_interval = float(sync_interval)
        self.waiting_cutoff_seconds = float(waiting_cutoff_seconds)
        # Door (entry/exit) cameras see a visitor for a few seconds only and rarely recognise staff
        # there, so they never judge waiting: no streak, and the waiting fields are left out of the
        # backend sync so they cannot overwrite what a floor camera reported.
        self.tracks_waiting = bool(tracks_waiting)
        # track_key -> session dict
        self.sessions: Dict[str, dict] = {}
        self.track_to_pid: Dict[int, str] = {}
        self.last_sync_times: Dict[str, float] = {}
        self.pid_history: Dict[str, dict] = {}
        self.identity_manager: Optional[Any] = None

    @staticmethod
    def format_duration(seconds: float) -> str:
        secs = int(max(0, round(seconds)))
        mins = secs // 60
        rem_secs = secs % 60
        if mins == 0:
            return f"{rem_secs}s"
        elif rem_secs == 0:
            return f"{mins} mins"
        return f"{mins}m {rem_secs:02d}s"

    def link_track_pid(self, track_id: int, person_id: str, now_ts: Optional[float] = None) -> None:
        if not person_id:
            return
        pid_str = str(person_id)
        self.track_to_pid[track_id] = pid_str
        tid_str = str(track_id)
        if tid_str in self.sessions:
            sess = self.sessions[tid_str]
            sess["person_id"] = pid_str
            cur_now = now_ts or sess.get("last_seen_ts") or time.time()
            # Carry over accumulated waiting seconds & zone dwell if known from recent previous session (< 5 mins)
            if pid_str in self.pid_history:
                hist = self.pid_history[pid_str]
                if (cur_now - hist.get("last_seen_ts", cur_now)) <= 300.0:
                    if "first_seen_ts" in hist:
                        sess["first_seen_ts"] = min(sess.get("first_seen_ts", hist["first_seen_ts"]), hist["first_seen_ts"])
                    max_hist_dwell = max(0.0, cur_now - sess.get("first_seen_ts", cur_now))
                    sess["waiting_seconds"] = min(max(sess.get("waiting_seconds", 0.0), hist.get("waiting_seconds", 0.0)), max_hist_dwell)
                    sess["waiting_breach"] = bool(sess.get("waiting_breach", False) or (hist.get("waiting_breach", False) and max_hist_dwell >= self.waiting_cutoff_seconds))
                for z, secs in hist.get("zone_dwell", {}).items():
                    sess["zone_dwell"][z] = max(sess["zone_dwell"].get(z, 0.0), secs)

    def update_visitor_zone(
        self,
        track_id: int,
        current_dept: Optional[Tuple[str, str]],
        now_ts: float,
        person_id: Optional[str] = None,
        is_employee_nearby: bool = False,
    ) -> None:
        if person_id:
            self.track_to_pid[track_id] = str(person_id)
        pid = person_id or self.track_to_pid.get(track_id)

        tid_str = str(track_id)
        is_in_dept_raw = (current_dept is not None)

        # -------------------------------------------------------------------
        # Anti-Passerby Dwell Verification:
        # Require sustained presence of >= 3.0 seconds inside a department box
        # before switching the visitor's active location from 'Main Showroom'
        # to that department (prevents walking past a doorway from triggering 'Inside Dept').
        # -------------------------------------------------------------------
        if tid_str not in self.sessions:
            init_w_sec = 0.0
            init_breach = False
            init_first_ts = now_ts
            if pid and str(pid) in self.pid_history:
                hist = self.pid_history[str(pid)]
                if (now_ts - hist.get("last_seen_ts", now_ts)) <= 300.0:
                    init_first_ts = hist.get("first_seen_ts", now_ts)
                    max_hist_dwell = max(0.0, now_ts - init_first_ts)
                    init_w_sec = min(float(hist.get("waiting_seconds", 0.0)), max_hist_dwell)
                    init_breach = bool(hist.get("waiting_breach", False) and max_hist_dwell >= self.waiting_cutoff_seconds)

            self.sessions[tid_str] = {
                "track_id": track_id,
                "person_id": pid,
                "first_seen_ts": init_first_ts,
                "last_seen_ts": now_ts,
                "current_zone": "Main Showroom",
                "current_dept_streak": 0.0,
                "zone_dwell": {"Main Showroom": 0.0},
                "last_log_ts": now_ts,
                "waiting_seconds": init_w_sec if self.tracks_waiting else 0.0,
                "is_waiting": self.tracks_waiting and not is_employee_nearby and not is_in_dept_raw,
                "waiting_breach": init_breach,
            }

        session = self.sessions[tid_str]
        delta = max(0.0, min(2.0, now_ts - session["last_seen_ts"]))
        session["last_seen_ts"] = now_ts
        if pid and not session.get("person_id"):
            session["person_id"] = pid

        if is_in_dept_raw:
            session["current_dept_streak"] = session.get("current_dept_streak", 0.0) + delta
        else:
            session["current_dept_streak"] = 0.0

        # Genuinely inside department only if sustained >= 3.0 seconds
        is_in_dept_confirmed = is_in_dept_raw and (session.get("current_dept_streak", 0.0) >= 3.0)
        zone_name = current_dept[1] if is_in_dept_confirmed else "Main Showroom"

        cur_z = session["current_zone"]
        session["zone_dwell"][cur_z] = session["zone_dwell"].get(cur_z, 0.0) + delta

        if cur_z != zone_name:
            session["current_zone"] = zone_name
            if zone_name not in session["zone_dwell"]:
                session["zone_dwell"][zone_name] = 0.0

        # Waiting time is CONTINUOUS: `waiting_seconds` is the length of the current
        # unassisted streak (no employee nearby and not engaged in a department).
        # Once the visitor has been attended for >= ATTENDED_RESET_SECONDS in a row the
        # streak restarts from zero. The short grace avoids resetting on a staff
        # detection flicker. `waiting_breach` stays sticky once a streak hit the cutoff.
        is_waiting_now = self.tracks_waiting and (not is_employee_nearby) and (not is_in_dept_raw)
        session["is_waiting"] = is_waiting_now

        if is_waiting_now:
            session["attended_streak"] = 0.0
        else:
            session["attended_streak"] = session.get("attended_streak", 0.0) + delta
            if session["attended_streak"] >= self.ATTENDED_RESET_SECONDS:
                session["waiting_seconds"] = 0.0

        max_dwell = max(0.0, now_ts - session.get("first_seen_ts", now_ts))
        session["waiting_seconds"] = min(session.get("waiting_seconds", 0.0), max_dwell)

        if is_waiting_now:
            session["waiting_seconds"] = min(session.get("waiting_seconds", 0.0) + delta, max_dwell)
            if session["waiting_seconds"] >= self.waiting_cutoff_seconds and max_dwell >= self.waiting_cutoff_seconds:
                if not session.get("waiting_breach"):
                    session["waiting_breach"] = True
                    disp_id = pid or f"#{track_id}"
                    print(
                        f"[🚨 UNATTENDED SLA BREACH > 15m] Visitor {disp_id} has been waiting unassisted for "
                        f"{self.format_duration(session['waiting_seconds'])}! Immediate staff assistance needed!"
                    )

            # Log dwell every 10 seconds
            if now_ts - session.get("last_log_ts", 0.0) >= 10.0:
                session["last_log_ts"] = now_ts
                z_time = session["zone_dwell"].get(zone_name, 0.0)
                disp_id = pid or f"#{track_id}"
                w_sec = session.get("waiting_seconds", 0.0)
                w_status = (
                    f" | ⏱️ WAITING: {self.format_duration(w_sec)}"
                    if is_waiting_now
                    else f" | [ATTENDED - Waited: {self.format_duration(w_sec)}]"
                )
                print(
                    f"[⏱️ VISITOR IN ZONE] Visitor {disp_id} in '{zone_name}' | "
                    f"Time spent in zone: {self.format_duration(z_time)}{w_status}"
                )

        # Sync to backend periodically
        last_sync = self.last_sync_times.get(tid_str, 0.0)
        if (now_ts - last_sync) >= self.sync_interval:
            self.last_sync_times[tid_str] = now_ts
            self._sync_session(self.sessions[tid_str], now_ts, is_departure=False)

    def get_waiting_info(self, track_id: int) -> Tuple[int, bool, bool, str]:
        """Returns (waiting_seconds, is_waiting, waiting_breach, formatted_str)."""
        tid_str = str(track_id)
        session = self.sessions.get(tid_str)
        if not session:
            return (0, False, False, "0s")
        now_ts = time.time()
        max_dwell = max(0.0, now_ts - session.get("first_seen_ts", now_ts))
        w_sec = int(round(min(session.get("waiting_seconds", 0.0), max_dwell)))
        is_w = bool(session.get("is_waiting", False))
        is_breach = bool(session.get("waiting_breach", False) or (w_sec >= self.waiting_cutoff_seconds and max_dwell >= self.waiting_cutoff_seconds))
        return (w_sec, is_w, is_breach, self.format_duration(w_sec))

    def on_visitor_lost(self, track_id: int, now_ts: float) -> None:
        tid_str = str(track_id)
        if tid_str in self.sessions:
            session = self.sessions.pop(tid_str)
            self.last_sync_times.pop(tid_str, None)
            pid = session.get("person_id")
            if pid:
                self.pid_history[str(pid)] = {
                    "first_seen_ts": session.get("first_seen_ts", now_ts),
                    "waiting_seconds": session.get("waiting_seconds", 0.0),
                    "waiting_breach": session.get("waiting_breach", False),
                    "zone_dwell": dict(session.get("zone_dwell", {})),
                    "last_seen_ts": now_ts,
                }
            # Sync final zone dwell, but do NOT prematurely mark departed from showroom
            # because the customer is still inside browsing other zones or camera views!
            self._sync_session(session, now_ts, is_departure=False)

    def forget_track(self, track_id: int) -> None:
        """Drops the tracker_id -> visitor link once the track is gone for good. Tracker numbers are reused
        after a tracker reset, and a kept link sent a stranger's exit as that visitor's (VIS-2026-1075)."""
        self.track_to_pid.pop(track_id, None)
        self.last_sync_times.pop(str(track_id), None)

    def record_visitor_exit(
        self,
        track_id: int,
        now_ts: float,
        exit_image: Optional[np.ndarray] = None,
        same_track_as_entry: Optional[bool] = None,
    ) -> None:
        """Triggered when a visitor physically walks out through the entrance door in reverse.

        `same_track_as_entry`: this track is the unbroken one that crossed in. The backend only treats a
        matching tracker number as proof of identity when this is not False.
        """
        tid_str = str(track_id)
        session = self.sessions.get(tid_str)

        # Extract exit image crop & face embedding if available
        exit_b64: Optional[PendingJpeg] = None  # JPEG-encoded later by the sync worker
        exit_face_emb = None
        if exit_image is not None and exit_image.size > 0:
            try:
                exit_b64 = PendingJpeg(exit_image, quality=95)
            except Exception as img_err:
                print(f"[!] Exit snapshot capture error: {img_err}")
            try:
                if hasattr(self, "identity_manager") and self.identity_manager and getattr(self.identity_manager, "embedder", None):
                    c_face, c_lms, raw_lms = self.identity_manager.embedder.detect_and_crop_face(exit_image)
                    if c_face is not None and c_face.size > 0 and c_lms is not None:
                        eye_d = (
                            float(np.linalg.norm(np.array(raw_lms[0], dtype=np.float32) - np.array(raw_lms[1], dtype=np.float32)))
                            if (raw_lms is not None and len(raw_lms) >= 2)
                            else 0.0
                        )
                        if eye_d >= 16.0 and c_face.shape[1] >= 42:
                            exit_face_emb = self.identity_manager.embedder.extract_embedding(
                                c_face, c_lms, full_image=exit_image, raw_landmarks=raw_lms
                            )
            except Exception as emb_err:
                print(f"[!] Exit face embedding error: {emb_err}")

        matched_cand_tid = None
        # Biometric verification for unmapped turnaround tracks
        if not session and self.sessions:
            if exit_face_emb is not None and hasattr(self, "identity_manager") and self.identity_manager:
                # 1. Match against active sessions using biometric face embeddings (>= 0.65)
                best_tid = None
                best_sim = 0.0
                track_embs = getattr(self.identity_manager, "track_embeddings", {})
                for cand_tid, cand_sess in self.sessions.items():
                    cand_emb = track_embs.get(cand_tid)
                    if cand_emb is None and cand_tid.isdigit():
                        cand_emb = track_embs.get(int(cand_tid))
                    if cand_emb is not None:
                        sim = float(np.dot(exit_face_emb, cand_emb))
                        if sim >= 0.65 and sim > best_sim:
                            best_sim = sim
                            best_tid = cand_tid
                if best_tid:
                    session = self.sessions[best_tid]
                    matched_cand_tid = best_tid
                    print(f"[*] Biometric face match on exit: track #{track_id} matches session #{best_tid} (sim={best_sim:.3f})")
            # If no continuous track and no verified face match, do NOT blindly guess based on recency.
            # Delegate exit matching to the backend Dual-Factor Person Re-ID & Clothing verification engine.

        # Absolute biometric face consistency check: if continuous track has a known face and exit has a face, ensure they match!
        contradicted_pid = None
        if session and exit_face_emb is not None and hasattr(self, "identity_manager") and self.identity_manager:
            track_embs = getattr(self.identity_manager, "track_embeddings", {})
            s_tid = session.get("track_id", tid_str)
            s_emb = track_embs.get(str(s_tid))
            if s_emb is None and str(s_tid).isdigit():
                s_emb = track_embs.get(int(s_tid))
            if s_emb is not None:
                sim = float(np.dot(exit_face_emb, s_emb))
                if sim < 0.40:
                    print(f"[*] Suppressing exit match for track #{track_id}: face similarity {sim:.3f} contradicts session #{s_tid}.")
                    contradicted_pid = session.get("person_id") or self.track_to_pid.get(track_id)
                    session = None

        if session:
            dwell_total = max(0.0, now_ts - session.get("first_seen_ts", now_ts))
            has_assigned_pid = bool(session.get("person_id") or self.track_to_pid.get(track_id))
            if dwell_total < 4.0:
                if has_assigned_pid or matched_cand_tid:
                    # Confirmed visitor (already past ENTRY_CONFIRM_SECONDS, so real bounces were cancelled
                    # earlier). Dropping this exit left the record "inside" forever, so it is logged and
                    # processed as a normal departure.
                    log_exit_debug({"stage": "edge_exit_short_dwell", "track": track_id,
                                    "dwell_s": round(dwell_total, 1), "person_id": session.get("person_id")})
                else:
                    # Unregistered tracklet newly assigned on turnaround (< 4s) without a known visitor ID:
                    # forward to backend appearance engine so active showroom visitors who entered earlier can be matched!
                    print(f"[*] Turnaround track #{track_id} (active {dwell_total:.1f}s) crossed exit line. Forwarding to backend appearance matcher.")
                    session = None

        log_exit_debug({
            "stage": "edge_exit_resolved", "track": track_id,
            "path": "local_session" if session else "forwarded_to_backend",
            "person_id": (session or {}).get("person_id") if session else None,
            "exit_face_found": exit_face_emb is not None,
            "matched_other_session": matched_cand_tid, "contradicted_pid": contradicted_pid,
        })
        if session:
            # Confirmed genuine departure (stayed >= 4.0s): remove session and sync exit
            self.sessions.pop(tid_str, None)
            if matched_cand_tid:
                self.sessions.pop(matched_cand_tid, None)
            self.last_sync_times.pop(str(session.get("track_id", tid_str)), None)
            if exit_b64:
                session["exit_image_base64"] = exit_b64
            if same_track_as_entry is not None:
                # A session borrowed from another track by face match is not this track's own entry.
                session["same_track_as_entry"] = bool(same_track_as_entry) and not matched_cand_tid
            self._sync_session(session, now_ts, is_departure=True)
        else:
            pid = None
            # Skip the track's own mapping when its face just contradicted that visitor;
            # otherwise the rejected visitor would be departed anyway via track_to_pid.
            if not contradicted_pid:
                pid = self.track_to_pid.get(track_id)
                if not pid and hasattr(self, "identity_manager") and self.identity_manager:
                    pid = self.identity_manager.get_person_id(track_id)
            if not pid and exit_face_emb is not None and hasattr(self, "identity_manager") and self.identity_manager:
                vs = getattr(self.identity_manager, "vector_store", None)
                if vs and hasattr(vs, "find_best_visitor_match"):
                    m_pid, m_sim = vs.find_best_visitor_match(exit_face_emb, similarity_threshold=0.65)
                    if m_pid and m_sim >= 0.65 and m_pid != contradicted_pid:
                        pid = m_pid
                        print(f"[*] Biometric face match in vector store: exit track #{track_id} -> {m_pid} (sim={m_sim:.3f})")

            # Check if this verified pid has a history record
            if pid and pid in self.pid_history:
                self.pid_history.pop(pid, None)

            exit_time = datetime.fromtimestamp(now_ts, tz=IST).strftime("%I:%M %p")
            disp_id = pid or f"#{track_id}"
            print(f"[<-- VISITOR DEPARTED STORE] Visitor {disp_id} exited store at {exit_time} IST")
            if self.sync_client:
                exit_payload = {
                    "person_id": pid,
                    "tracker_id": tid_str,
                    "exit_time": exit_time,
                }
                if exit_b64:
                    exit_payload["exit_image_base64"] = exit_b64
                if contradicted_pid:
                    exit_payload["exclude_person_id"] = str(contradicted_pid)
                if same_track_as_entry is not None:
                    exit_payload["same_track_as_entry"] = bool(same_track_as_entry)
                self.sync_client.send_visitor_zone_update(exit_payload)

    def _sync_session(self, session: dict, now_ts: float, is_departure: bool = False) -> None:
        if not self.sync_client:
            return
        pid = session.get("person_id")
        tid_str = str(session["track_id"])

        formatted_dwell = {}
        for z_name, secs in session["zone_dwell"].items():
            if secs >= 0.5 or z_name == session["current_zone"]:
                formatted_dwell[z_name] = self.format_duration(secs)

        top_zone = session["current_zone"]
        if is_departure and session["zone_dwell"]:
            top_zone = max(session["zone_dwell"].items(), key=lambda x: x[1])[0]

        exit_time = None
        if is_departure:
            exit_time = datetime.fromtimestamp(now_ts, tz=IST).strftime("%I:%M %p")
            disp_id = pid or f"#{session['track_id']}"
            dwell_desc = ", ".join([f"{z}: {t}" for z, t in formatted_dwell.items()])
            print(
                f"[<-- VISITOR DEPARTED STORE] Visitor {disp_id} departed at {exit_time} IST | "
                f"Zone dwell breakdown: {dwell_desc}"
            )

        w_sec = int(round(session.get("waiting_seconds", 0.0)))
        is_w = bool(session.get("is_waiting", False))
        is_breach = bool(session.get("waiting_breach", False) or (w_sec >= self.waiting_cutoff_seconds))

        payload = {
            "person_id": pid,
            "tracker_id": tid_str,
            "current_zone": top_zone,
            "zone_dwell": formatted_dwell,
            "exit_time": exit_time,
        }
        if self.tracks_waiting:
            payload["waiting_seconds"] = w_sec
            payload["is_waiting"] = is_w
            payload["waiting_breach"] = is_breach
        if "face_image_base64" in session:
            payload["face_image_base64"] = session.pop("face_image_base64")
        if "exit_image_base64" in session:
            payload["exit_image_base64"] = session.pop("exit_image_base64")
        if is_departure and "same_track_as_entry" in session:
            payload["same_track_as_entry"] = session.pop("same_track_as_entry")
        self.sync_client.send_visitor_zone_update(payload)


# ---------------------------------------------------------------------------
# Interactive Multi-Zone & Dynamic User-Drawn Entry Line Manager
# ---------------------------------------------------------------------------
class ZoneManager:
    """
    Optimized Dynamic User-Drawn Entry Line and Department Manager.
    - True Vector Normal Directional Crossing: calculates 2D cross product against line normal vector,
      supporting angled, horizontal, vertical, and diagonal entrances accurately.
    - Flip Direction [D]: Instantly reverses entry/exit orientation with live perpendicular arrow.
    - Multi-Department Coverage: Sales, Service, and Accounts with anti-jitter dwell-time verification.
    - Zero-Lag In-Place ROI Blending: eliminates full-frame memory clones for high FPS.
    - Interactive Clickable Toolbar & Keyboard Shortcuts (1: Line, 2: Sales, 3: Service, 4: Accounts, D: Flip, R: Clear).
    - Persistent Identity Linking: prevents multi-counting visitors across ByteTrack ID switches.
    """

    def __init__(
        self,
        config_path: str = "camera_config.json",
        camera_channel: str = "201",
        entry_line_cfg: Optional[dict] = None,
        sections_cfg: Optional[list] = None,
        frame_width: int = 1280,
        frame_height: int = 720,
        line_y_ratio: float = 0.35,
        direction: str = "forward",
        api_url: str = "http://127.0.0.1:8000",
        is_entrance: bool = False,
        is_exit: bool = False,
        exit_zone_cfg: Optional[list] = None,
    ):
        self.config_path = config_path
        self.camera_channel = str(camera_channel)
        self.frame_w = frame_width
        self.frame_h = frame_height
        self.api_url = str(api_url).rstrip("/")
        self.is_entrance = is_entrance
        self.is_exit = is_exit
        # Shapes are kept in frame pixels here; camera_config.json holds them as 0..1 fractions
        # (legacy pixel configs still load). See app/core/zone_coords.py.
        self.exit_zone: List[int] = box_to_pixels(exit_zone_cfg, self.frame_w, self.frame_h)
        self.exit_zone_flash_timer: int = 0

        # Load entry line if explicitly saved by user, or initialize default entry line ONLY for entrance cameras
        self.entry_line = None
        parsed_line = self._parse_entry_line(entry_line_cfg, default_direction=direction)
        if parsed_line and parsed_line["enabled"]:
            self.entry_line = parsed_line

        # ONLY synthesize a default entry line if this camera is a designated Store Entrance Camera
        if self.entry_line is None and self.is_entrance:
            # Fallback default entry line across the frame at line_y_ratio
            y_pos = int(self.frame_h * line_y_ratio)
            self.entry_line = {
                "enabled": True,
                "is_default": True,
                "p1": [int(self.frame_w * 0.05), y_pos],
                "p2": [int(self.frame_w * 0.95), y_pos],
                "direction": direction if direction in ("forward", "backward", "top_to_bottom", "bottom_to_top", "both") else "forward",
            }

        # Load sections only if explicitly saved by user previously
        self.sections: List[dict] = self._parse_sections(sections_cfg)

        # Multi-Zone Counters
        self.attendance_total = 0
        self.section_totals: Dict[str, int] = {s["id"]: 0 for s in self.sections}
        self.live_occupancy: Dict[str, int] = {s["id"]: 0 for s in self.sections}

        # Track history & persistent identity linking
        self.counted_attendance_ids: Set[int] = set()
        self.counted_person_ids: Set[str] = set()
        self.counted_person_times: Dict[str, float] = {}
        self.track_identities: Dict[int, str] = {}
        self.person_visited_sections: Dict[int, Set[str]] = {}
        self.counted_person_sections: Dict[str, Set[str]] = {}
        # Which tracker ID counted each (person, section): pid -> {sid: obj_id}
        self.person_section_owner: Dict[str, Dict[str, int]] = {}
        # Sections each tracker ID incremented section_totals for: obj_id -> {sid}
        self.track_counted_sections: Dict[int, Set[str]] = {}
        self.person_section_dwell: Dict[Tuple[int, str], int] = {}
        self.track_positions: Dict[int, Tuple[float, float]] = {}  # obj_id -> prev feet (x, y)
        self.section_occupants: Dict[str, list] = {s["id"]: [] for s in self.sections}
        self.active_visitor_visited_depts: Set[str] = set()

        # Visual Flash Timers
        self.line_flash_timer = 0
        self.exit_flash_timer = 0
        self.section_flash_timers: Dict[str, int] = {s["id"]: 0 for s in self.sections}

        # Interactive Drawing State
        self.active_tool = "entry_line"
        self.is_mouse_down = False
        self.mouse_start = (0, 0)
        self.mouse_current = (0, 0)
        self._edit_op: Optional[tuple] = None  # (mode, kind, target_id, handle, orig_box, start_xy)
        self.status_msg = "CLICK & DRAG TO DRAW ENTRY LINE OR SELECT A DEPARTMENT TOOL ABOVE"
        self.status_timer = 250
        self.dept_tracker: Optional[Any] = None
        self.show_boxes: bool = True

        # Dynamic Toolbar button layout (computes dynamic department buttons)
        self.btn_sections: List[Tuple[int, int, int, int, dict]] = []
        self.btn_edit: Tuple[int, int, int, int] = (0, 0, 0, 0)
        self.btn_clear_one: Tuple[int, int, int, int] = (0, 0, 0, 0)
        self._close_targets: List[Tuple[str, str, Tuple[int, int, int, int]]] = []
        resolved_cfg = get_resource_path(self.config_path)
        self._last_config_mtime = os.path.getmtime(resolved_cfg) if os.path.exists(resolved_cfg) else 0.0
        self._compute_toolbar_layout()

    def _compute_toolbar_layout(self):
        """Dynamically computes top toolbar button boundaries, wrapping to a second row if needed."""
        max_w = max(320, int(getattr(self, "frame_w", 1280) or 1280))
        pad_x = 10
        btn_h = 34
        btn_gap = 8
        row_gap = 6
        curr_x = pad_x
        curr_y = 8

        def place(btn_w: int) -> Tuple[int, int, int, int]:
            nonlocal curr_x, curr_y
            if curr_x + btn_w > max_w - pad_x and curr_x > pad_x:
                curr_x = pad_x
                curr_y += btn_h + row_gap
            box = (curr_x, curr_y, curr_x + btn_w, curr_y + btn_h)
            curr_x += btn_w + btn_gap
            return box

        self.btn_line = place(120)
        self.btn_sections = []
        for s in self.sections:
            short_name = s["name"].split()[0][:8]
            btn_w = max(84, min(124, len(short_name) * 9 + 46))
            bx1, by1, bx2, by2 = place(btn_w)
            self.btn_sections.append((bx1, by1, bx2, by2, s))

        self.btn_exit = place(95)
        self.btn_edit = place(126)
        self.btn_clear_one = place(92)
        self.btn_flip = place(120)
        self.btn_reset = place(95)
        self.toolbar_h = curr_y + btn_h + 8

    # --- camera_config.json <-> in-memory shapes -------------------------------------------------
    # Config stores 0..1 fractions of the frame; in memory everything is frame pixels.

    def _parse_entry_line(self, cfg: Any, default_direction: str = "forward") -> Optional[dict]:
        """A config `entry_line` (fractions or legacy pixels) -> pixel dict, or None if unusable."""
        if not isinstance(cfg, dict):
            return None
        p1, p2 = cfg.get("p1"), cfg.get("p2")
        if not (isinstance(p1, (list, tuple)) and isinstance(p2, (list, tuple)) and len(p1) == 2 and len(p2) == 2):
            return None
        try:
            px1, px2 = line_to_pixels(p1, p2, self.frame_w, self.frame_h)
        except (TypeError, ValueError):
            return None
        line = {
            "enabled": bool(cfg.get("enabled", True)),
            "p1": px1,
            "p2": px2,
            "direction": str(cfg.get("direction", default_direction)),
        }
        if cfg.get("is_default"):
            line["is_default"] = True
        return line

    @staticmethod
    def _poly_from_box(box: List[int]) -> List[List[int]]:
        x1, y1, x2, y2 = box
        return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]

    @staticmethod
    def _box_from_poly(poly: List[List[int]]) -> List[int]:
        xs = [p[0] for p in poly]
        ys = [p[1] for p in poly]
        return [min(xs), min(ys), max(xs), max(ys)]

    def _parse_poly(self, poly_cfg: Any, fallback_box: List[int]) -> List[List[int]]:
        if isinstance(poly_cfg, (list, tuple)) and len(poly_cfg) == 4:
            try:
                flat = [float(c) for pt in poly_cfg for c in pt]
                if len(flat) == 8:
                    norm = is_normalized(flat)
                    return [point_to_pixels(pt, self.frame_w, self.frame_h, norm) for pt in poly_cfg]
            except (TypeError, ValueError):
                pass
        return self._poly_from_box(fallback_box)

    def _parse_sections(self, sections_cfg: Any) -> List[dict]:
        sections: List[dict] = []
        if not isinstance(sections_cfg, list):
            return sections
        for s in sections_cfg:
            if isinstance(s, dict):
                box = box_to_pixels(s.get("box"), self.frame_w, self.frame_h)
                poly = self._parse_poly(s.get("poly"), box)
                if any(c for pt in poly for c in pt):
                    box = self._box_from_poly(poly)
                sections.append({
                    "id": str(s.get("id", "section")),
                    "name": str(s.get("name", "Section")),
                    "color": tuple(s.get("color", [0, 215, 255])),
                    "box": box,
                    "poly": poly,
                })
        return sections

    def _entry_line_for_config(self) -> Optional[dict]:
        if not self.entry_line:
            return None
        out = dict(self.entry_line)
        out["p1"] = point_to_normalized(self.entry_line["p1"], self.frame_w, self.frame_h)
        out["p2"] = point_to_normalized(self.entry_line["p2"], self.frame_w, self.frame_h)
        return out

    def _section_for_config(self, s: dict) -> dict:
        poly = s.get("poly") or self._poly_from_box(s["box"])
        has_poly = any(c for pt in poly for c in pt)
        out = {
            "id": s["id"],
            "name": s["name"],
            "color": list(s["color"]),
            "box": box_to_normalized(s["box"], self.frame_w, self.frame_h),
        }
        if has_poly:
            out["poly"] = [point_to_normalized(pt, self.frame_w, self.frame_h) for pt in poly]
        else:
            out["poly"] = [[0, 0], [0, 0], [0, 0], [0, 0]]
        return out

    def find_section_for_box(self, box: Tuple[float, float, float, float]) -> Optional[Tuple[str, str]]:
        """
        Returns (section_id, section_name) if the person's feet, torso center, or body area is inside a department.
        Handles seated employees, visitors standing at desks/counters, and walking visitors.
        """
        x1, y1, x2, y2 = box
        feet_x = (x1 + x2) * 0.5
        feet_y = y2
        cx = (x1 + x2) * 0.5
        cy = (y1 + y2) * 0.5
        person_area = max(1.0, (x2 - x1) * (y2 - y1))

        best_match = None
        max_overlap = 0.0

        for s in self.sections:
            bx1, by1, bx2, by2 = s["box"]
            if (bx2 - bx1) <= 15 or (by2 - by1) <= 15:
                continue

            poly = s.get("poly") or self._poly_from_box(s["box"])
            pts = np.array(poly, dtype=np.int32)

            # Fast bounding-box reject before polygon check
            if x2 < bx1 or x1 > bx2 or y2 < by1 or y1 > by2:
                continue

            # Ground-plane contact, torso center, and lower-body checks inside polygon
            feet_inside = cv2.pointPolygonTest(pts, (float(feet_x), float(feet_y)), False) >= 0
            center_inside = cv2.pointPolygonTest(pts, (float(cx), float(cy)), False) >= 0
            lower_body_y = y2 - 0.30 * (y2 - y1)
            lower_inside = cv2.pointPolygonTest(pts, (float(feet_x), float(lower_body_y)), False) >= 0

            # Sample a 3x3 grid inside person box to estimate polygon overlap ratio
            overlap_hits = 0
            for gx in (0.25, 0.5, 0.75):
                px = float(x1 + (x2 - x1) * gx)
                for gy in (0.25, 0.5, 0.75):
                    py = float(y1 + (y2 - y1) * gy)
                    if cv2.pointPolygonTest(pts, (px, py), False) >= 0:
                        overlap_hits += 1
            overlap_ratio = overlap_hits / 9.0

            if feet_inside or center_inside or lower_inside or overlap_ratio >= 0.20:
                score = 1.0 if feet_inside else (0.9 if center_inside else (0.8 if lower_inside else overlap_ratio))
                if score > max_overlap:
                    max_overlap = score
                    best_match = (s["id"], s["name"])

        return best_match

    def is_box_in_exit_zone(self, box: Tuple[float, float, float, float]) -> bool:
        """Returns True if the person's feet, torso center, lower body, or >=20% area is inside the drawn Exit Zone."""
        bx1, by1, bx2, by2 = self.exit_zone
        if (bx2 - bx1) <= 15 or (by2 - by1) <= 15:
            return False
        x1, y1, x2, y2 = box
        feet_x = (x1 + x2) * 0.5
        feet_y = y2
        cx = (x1 + x2) * 0.5
        cy = (y1 + y2) * 0.5
        lower_body_y = y2 - 0.30 * (y2 - y1)
        person_area = max(1.0, (x2 - x1) * (y2 - y1))

        feet_inside = (bx1 <= feet_x <= bx2) and (by1 <= feet_y <= by2)
        center_inside = (bx1 <= cx <= bx2) and (by1 <= cy <= by2)
        lower_inside = (bx1 <= feet_x <= bx2) and (by1 <= lower_body_y <= by2)
        inter_w = max(0.0, min(x2, bx2) - max(x1, bx1))
        inter_h = max(0.0, min(y2, by2) - max(y1, by1))
        overlap_ratio = (inter_w * inter_h) / person_area
        return feet_inside or center_inside or lower_inside or overlap_ratio >= 0.20

    def find_section_for_point(self, pt: Tuple[float, float]) -> Optional[Tuple[str, str]]:
        """
        Returns (section_id, section_name) if the point (x, y) is inside a valid drawn department.
        """
        px, py = pt
        for s in self.sections:
            bx1, by1, bx2, by2 = s["box"]
            if (bx2 - bx1) <= 15 or (by2 - by1) <= 15:
                continue
            poly = s.get("poly") or self._poly_from_box(s["box"])
            pts = np.array(poly, dtype=np.int32)
            if cv2.pointPolygonTest(pts, (float(px), float(py)), False) >= 0:
                return s["id"], s["name"]
        return None

    def check_and_reload_config(self) -> bool:
        """Reloads departments, entry line, exit zone and camera role when camera_config.json changes.

        Returns True if any drawn shape changed. The file's mtime is only recorded after a successful
        parse, so a version caught mid-write (or briefly invalid) is retried on the next check instead
        of being skipped for good.
        """
        try:
            resolved = get_resource_path(self.config_path)
            if not os.path.exists(resolved):
                return False
            mtime = os.path.getmtime(resolved)
            if mtime <= self._last_config_mtime:
                return False
            with open(resolved, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return False
        self._last_config_mtime = mtime
        try:
            return self._apply_config(data)
        except Exception as e:
            print(f"[!] Warning: could not apply {self.config_path}: {e}")
            return False

    def _apply_config(self, data: dict) -> bool:
        cams = data.get("cameras", {}) if isinstance(data, dict) else {}
        cam_data = cams.get(self.camera_channel, {}) if isinstance(cams, dict) else {}
        if not isinstance(cam_data, dict):
            cam_data = {}

        # Dynamic SLA Cutoff Reload from camera_config.json (camera-specific or global)
        new_cutoff = None
        if cam_data.get("waiting_cutoff_seconds"):
            new_cutoff = float(cam_data["waiting_cutoff_seconds"])
        elif data.get("waiting_cutoff_seconds"):
            new_cutoff = float(data["waiting_cutoff_seconds"])
        if new_cutoff is not None and new_cutoff > 0 and getattr(self, "visitor_tracker", None):
            if getattr(self.visitor_tracker, "waiting_cutoff_seconds", 900.0) != new_cutoff:
                self.visitor_tracker.waiting_cutoff_seconds = new_cutoff
                print(f"[*] Dynamically reloaded SLA Cutoff limit: {new_cutoff/60:.1f} mins ({int(new_cutoff)}s) from {self.config_path}")

        if "is_exit" in cam_data:
            new_is_exit = bool(cam_data.get("is_exit", False))
            if new_is_exit != self.is_exit:
                self.is_exit = new_is_exit
                print(f"[*] Dynamically reloaded camera role: is_exit={self.is_exit} from {self.config_path}")

        changes: List[str] = []

        if "exit_zone" in cam_data:
            new_ez = box_to_pixels(cam_data.get("exit_zone"), self.frame_w, self.frame_h)
            if new_ez != self.exit_zone:
                self.exit_zone = new_ez
                changes.append("exit zone")
                print(f"[*] Dynamically reloaded employee exit zone: {self.exit_zone} from {self.config_path}")

        # Departments: compare everything that is drawn or shown, so a rename or recolour also lands.
        sections_cfg = cam_data.get("sections")
        if isinstance(sections_cfg, list):
            new_sections = self._parse_sections(sections_cfg)
            def _sig(secs):
                return [(s["id"], s["name"], tuple(s["color"]), list(s["box"]), [list(p) for p in s.get("poly", [])]) for s in secs]
            if _sig(new_sections) != _sig(self.sections):
                self.sections = new_sections
                for s in self.sections:
                    self.section_totals.setdefault(s["id"], 0)
                    self.live_occupancy.setdefault(s["id"], 0)
                    self.section_flash_timers.setdefault(s["id"], 0)
                    self.section_occupants.setdefault(s["id"], [])
                self._compute_toolbar_layout()
                changes.append(f"{len(self.sections)} departments")
                print(f"[*] Dynamically reloaded {len(self.sections)} departments from {self.config_path}")

        # Entry line. Checked independently of departments: a save that changes both must apply both.
        if "entry_line" in cam_data:
            line_cfg = cam_data.get("entry_line")
            new_line = self._parse_entry_line(line_cfg)
            if new_line is None:
                # Removed in Settings. A built-in default line on an entrance camera is kept, since
                # the config never held it in the first place.
                if line_cfg is None and self.entry_line and not self.entry_line.get("is_default"):
                    self.entry_line = None
                    changes.append("entry line removed")
                    print(f"[*] Entry line removed via {self.config_path}")
            elif new_line != self.entry_line:
                self.entry_line = new_line
                changes.append("entry line")
                print(f"[*] Dynamically reloaded entry line from {self.config_path}")

        if changes:
            self.status_msg = "[+] Synced from Settings: " + ", ".join(changes)
            self.status_timer = 140
            return True
        return False

    def reset_counts(self):
        """Clears and resets Entry count and section visits to 0 without clearing drawn zones."""
        self.attendance_total = 0
        self.counted_attendance_ids.clear()
        self.counted_person_ids.clear()
        self.active_visitor_visited_depts.clear()
        self.person_visited_sections.clear()
        self.counted_person_sections.clear()
        self.person_section_owner.clear()
        self.track_counted_sections.clear()
        self.person_section_dwell.clear()
        for sid in self.section_occupants:
            self.section_occupants[sid].clear()
        for sid in self.section_totals:
            self.section_totals[sid] = 0
        self.status_msg = "[+] Entry count cleared and reset to 0!"
        self.status_timer = 150
        print("[+] Entry count cleared and reset to 0.")

    def set_identity(self, obj_id: int, person_id: Optional[str]) -> None:
        """Links temporary ByteTrack ID to persistent person ID to prevent duplicate entry counts."""
        if person_id:
            pid = str(person_id)
            self.track_identities[obj_id] = pid
            if obj_id in self.counted_attendance_ids:
                self.counted_person_ids.add(pid)
                self.counted_person_times[pid] = time.time()
            # Late identification: this track may have counted a section while anonymous that the
            # same person already counted under an earlier tracker ID. Take the duplicate back.
            owners = self.person_section_owner.setdefault(pid, {})
            for sid in list(self.track_counted_sections.get(obj_id, ())):
                owner = owners.get(sid)
                if owner is None:
                    owners[sid] = obj_id
                    self.counted_person_sections.setdefault(pid, set()).add(sid)
                elif owner != obj_id:
                    self.section_totals[sid] = max(0, self.section_totals.get(sid, 0) - 1)
                    self.track_counted_sections[obj_id].discard(sid)
            if pid in self.counted_person_sections:
                self.person_visited_sections.setdefault(obj_id, set()).update(self.counted_person_sections[pid])
            for sid, occupants in self.section_occupants.items():
                for occ in occupants:
                    if occ.get("track_id") == obj_id:
                        occ["pid"] = pid

    def mark_employee_crossing(self, obj_id: int):
        """Marks track as counted across entry line without incrementing visitor attendance."""
        self.counted_attendance_ids.add(obj_id)
        self.line_flash_timer = 20

    def record_visitor_entry(self, obj_id: int, pid: Optional[str] = None):
        """Records a genuine visitor entry crossing: increments visitor attendance count."""
        self.counted_attendance_ids.add(obj_id)
        if pid:
            self.counted_person_ids.add(pid)
            self.counted_person_times[pid] = time.time()
        self.attendance_total += 1
        self.line_flash_timer = 35

    def flip_direction(self):
        """Cycles entry line crossing direction between forward, backward, and bidirectional (both)."""
        if not self.entry_line:
            self.status_msg = "[!] No Entry Line drawn yet. Draw one first!"
            self.status_timer = 120
            return
        curr_dir = self.entry_line.get("direction", "forward")
        if curr_dir == "forward":
            new_dir = "backward"
            dir_label = "BACKWARD (➔ Inward)"
        elif curr_dir == "backward":
            new_dir = "both"
            dir_label = "BOTH WAYS (◄➔ Bidirectional)"
        else:
            new_dir = "forward"
            dir_label = "FORWARD (➔ Inward)"
        self.entry_line["direction"] = new_dir
        self.status_msg = f"[+] Entry Direction switched to: {dir_label}"
        self.status_timer = 160
        print(f"[+] Entry Line direction switched to: {new_dir} ({dir_label})")
        self.save_to_config()

    @staticmethod
    def _draw_entry_arrow(frame: np.ndarray, p1: Tuple[int, int], p2: Tuple[int, int], direction: str, is_flashing: bool, count: int = 0):
        """Draws high-visibility, user-friendly directional arrows and badge along the entry line."""
        dx = p2[0] - p1[0]
        dy = p2[1] - p1[1]
        length = math.hypot(dx, dy)
        if length <= 0:
            return

        # Direction vector u pointing in the exact entry crossing direction:
        # Cross product cp(p1, p2, p) < 0 side is reached when moving along (dy/length, -dx/length).
        # Forward check: cp_prev >= 0 and cp_curr < 0 -> moves towards cp < 0.
        # Backward check: cp_prev <= 0 and cp_curr > 0 -> moves towards cp > 0.
        ux = dy / length
        uy = -dx / length

        if direction == "backward":
            ux, uy = -ux, -uy
        elif direction == "top_to_bottom":
            if uy < 0:
                ux, uy = -ux, -uy
        elif direction == "bottom_to_top":
            if uy > 0:
                ux, uy = -ux, -uy

        arrow_color = (0, 255, 128) if is_flashing else (0, 215, 255)
        bg_outline = (15, 23, 42)

        # Draw crisp, anti-aliased directional arrows at 24% and 76% (leaving center clear for the pill badge)
        fractions = [0.24, 0.76] if length > 160 else [0.25]
        arrow_len = 28 if length > 160 else 20

        for frac in fractions:
            mx = int(p1[0] + dx * frac)
            my = int(p1[1] + dy * frac)

            if direction == "both":
                p_fwd = (int(mx + ux * arrow_len), int(my + uy * arrow_len))
                p_bwd = (int(mx - ux * arrow_len), int(my - uy * arrow_len))
                cv2.arrowedLine(frame, (mx, my), p_fwd, bg_outline, 5, cv2.LINE_AA, tipLength=0.38)
                cv2.arrowedLine(frame, (mx, my), p_bwd, bg_outline, 5, cv2.LINE_AA, tipLength=0.38)
                cv2.arrowedLine(frame, (mx, my), p_fwd, arrow_color, 2, cv2.LINE_AA, tipLength=0.38)
                cv2.arrowedLine(frame, (mx, my), p_bwd, arrow_color, 2, cv2.LINE_AA, tipLength=0.38)
            else:
                start_pt = (int(mx - ux * 4), int(my - uy * 4))
                end_pt = (int(mx + ux * arrow_len), int(my + uy * arrow_len))
                cv2.arrowedLine(frame, start_pt, end_pt, bg_outline, 5, cv2.LINE_AA, tipLength=0.40)
                cv2.arrowedLine(frame, start_pt, end_pt, arrow_color, 2, cv2.LINE_AA, tipLength=0.40)

    @staticmethod
    def _cross_product(A, B, C):
        """2D Cross product of vector AB and AC."""
        return (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])

    @staticmethod
    def _segments_intersect(A, B, C, D):
        cp1 = ZoneManager._cross_product(A, B, C)
        cp2 = ZoneManager._cross_product(A, B, D)
        cp3 = ZoneManager._cross_product(C, D, A)
        cp4 = ZoneManager._cross_product(C, D, B)
        return (cp1 * cp2 <= 0) and (cp3 * cp4 <= 0)

    def is_outside_entry_line(self, pos: Tuple[float, float]) -> Optional[bool]:
        """True if `pos` (feet point) is on the outside of the entry line (the side people enter from).

        None when there is no usable entry line or the direction is bidirectional ("both"), i.e. the
        side cannot be determined. Mirrors the crossing logic in `process()`.
        """
        el = self.entry_line
        if not (el and el.get("enabled", True) and "p1" in el and "p2" in el):
            return None
        p1, p2 = tuple(el["p1"]), tuple(el["p2"])
        direction = el.get("direction", "forward")
        if direction in ("forward", "backward"):
            cp = self._cross_product(p1, p2, pos)
            if abs(cp) < 1e-6:
                return None
            return cp > 0 if direction == "forward" else cp < 0
        if direction in ("top_to_bottom", "bottom_to_top"):
            if abs(p2[0] - p1[0]) < 1e-6:
                line_y = (p1[1] + p2[1]) * 0.5
            else:
                t = (pos[0] - p1[0]) / (p2[0] - p1[0])
                line_y = p1[1] + t * (p2[1] - p1[1])
            return pos[1] < line_y if direction == "top_to_bottom" else pos[1] > line_y
        return None

    def process(
        self, tracked_objects: Dict[int, Tuple[float, float, float, float]]
    ) -> Tuple[List[int], List[Tuple[int, str, str]], List[int]]:
        new_attendance_crossings: List[int] = []
        new_section_entries: List[Tuple[int, str, str]] = []
        new_exit_crossings: List[int] = []

        # Reset live occupancy in each frame
        for s in self.sections:
            self.live_occupancy[s["id"]] = 0

        has_entry_line = (
            self.entry_line is not None
            and self.entry_line.get("enabled", True)
            and "p1" in self.entry_line
            and "p2" in self.entry_line
        )

        p1 = tuple(self.entry_line["p1"]) if has_entry_line else None
        p2 = tuple(self.entry_line["p2"]) if has_entry_line else None
        direction = self.entry_line.get("direction", "forward") if has_entry_line else "forward"

        for obj_id, box in tracked_objects.items():
            feet_x = (box[0] + box[2]) * 0.5
            feet_y = box[3]
            curr_pos = (feet_x, feet_y)

            # 1. Check Entry Line Crossing
            pid = self.track_identities.get(obj_id)
            now_cur = time.time()
            is_already_counted = (obj_id in self.counted_attendance_ids) or (
                pid and (now_cur - self.counted_person_times.get(pid, 0.0)) < 25.0
            )
            if has_entry_line:
                prev_pos = self.track_positions.get(obj_id)
                if prev_pos is not None:
                    # Displacement filter of >= 3.5px filters bounding box jitter while reliably capturing slow and fast crossings
                    disp = math.hypot(curr_pos[0] - prev_pos[0], curr_pos[1] - prev_pos[1])
                    if disp >= 3.5 and self._segments_intersect(p1, p2, prev_pos, curr_pos):
                        cp_prev = self._cross_product(p1, p2, prev_pos)
                        cp_curr = self._cross_product(p1, p2, curr_pos)

                        crossed = False
                        rev_crossed = False
                        if direction == "forward":
                            crossed = (cp_prev >= 0 and cp_curr < 0) or (cp_prev > 0 and cp_curr <= 0)
                            rev_crossed = (cp_prev <= 0 and cp_curr > 0) or (cp_prev < 0 and cp_curr >= 0)
                        elif direction == "backward":
                            crossed = (cp_prev <= 0 and cp_curr > 0) or (cp_prev < 0 and cp_curr >= 0)
                            rev_crossed = (cp_prev >= 0 and cp_curr < 0) or (cp_prev > 0 and cp_curr <= 0)
                        elif direction == "top_to_bottom":
                            crossed = (curr_pos[1] >= prev_pos[1]) or (cp_prev >= 0 and cp_curr < 0)
                            rev_crossed = (curr_pos[1] <= prev_pos[1]) or (cp_prev <= 0 and cp_curr > 0)
                        elif direction == "bottom_to_top":
                            crossed = (curr_pos[1] <= prev_pos[1]) or (cp_prev <= 0 and cp_curr > 0)
                            rev_crossed = (curr_pos[1] >= prev_pos[1]) or (cp_prev >= 0 and cp_curr < 0)
                        else:  # "both" (bidirectional entry)
                            crossed = True
                            rev_crossed = False

                        if crossed and not is_already_counted:
                            self.line_flash_timer = 25
                            new_attendance_crossings.append(obj_id)
                        elif rev_crossed:
                            self.exit_flash_timer = 25
                            self.active_visitor_visited_depts.clear()
                            self.counted_attendance_ids.discard(obj_id)
                            if pid:
                                self.counted_person_ids.discard(pid)
                                self.counted_person_times.pop(pid, None)
                            new_exit_crossings.append(obj_id)

            self.track_positions[obj_id] = curr_pos

            # 2. Check Sections (AI Dept, BDE, Marketing, etc.) with Torso-Anchored Dwell Verification
            if self.sections:
                visited = self.person_visited_sections.setdefault(obj_id, set())
                matched_sec = self.find_section_for_box(box)
                for s in self.sections:
                    sid = s["id"]
                    dwell_key = (obj_id, sid)
                    is_in_this_sec = (matched_sec is not None and matched_sec[0] == sid)

                    if is_in_this_sec:
                        self.live_occupancy[sid] = self.live_occupancy.get(sid, 0) + 1
                        # Track frames inside department zone
                        self.person_section_dwell[dwell_key] = self.person_section_dwell.get(dwell_key, 0) + 1
                        # Require 10 frames (~0.7-1.0s) of presence to register genuine department visit
                        if self.person_section_dwell[dwell_key] >= 10:
                            # 1 visit per person during their showroom visit:
                            already_visited = (
                                (sid in visited)
                                or (pid and sid in self.counted_person_sections.get(pid, set()))
                            )
                            if not already_visited:
                                visited.add(sid)
                                self.track_counted_sections.setdefault(obj_id, set()).add(sid)
                                if pid:
                                    self.counted_person_sections.setdefault(pid, set()).add(sid)
                                    self.person_section_owner.setdefault(pid, {}).setdefault(sid, obj_id)
                                self.section_totals[sid] = self.section_totals.get(sid, 0) + 1
                                self.section_flash_timers[sid] = 25
                                new_section_entries.append((obj_id, sid, s["name"]))
                    else:
                        if dwell_key in self.person_section_dwell:
                            # Gentle decay: don't wipe out dwell counter on a single dropped frame
                            self.person_section_dwell[dwell_key] = max(0, self.person_section_dwell[dwell_key] - 2)

        # Decrement flash timers
        if self.line_flash_timer > 0:
            self.line_flash_timer -= 1
        if self.exit_zone_flash_timer > 0:
            self.exit_zone_flash_timer -= 1
        if getattr(self, "exit_flash_timer", 0) > 0:
            self.exit_flash_timer -= 1
        for sid in list(self.section_flash_timers.keys()):
            if self.section_flash_timers[sid] > 0:
                self.section_flash_timers[sid] -= 1
        if self.status_timer > 0:
            self.status_timer -= 1

        return new_attendance_crossings, new_section_entries, new_exit_crossings

    @staticmethod
    def _hit_btn(box: Tuple[int, int, int, int], x: int, y: int) -> bool:
        return box[0] <= x <= box[2] and box[1] <= y <= box[3]

    @staticmethod
    def _box_handles(box: List[int]) -> List[Tuple[str, int, int]]:
        x1, y1, x2, y2 = box
        mx, my = (x1 + x2) // 2, (y1 + y2) // 2
        return [
            ("nw", x1, y1), ("n", mx, y1), ("ne", x2, y1),
            ("w", x1, my),                 ("e", x2, my),
            ("sw", x1, y2), ("s", mx, y2), ("se", x2, y2),
        ]

    def toggle_edit_mode(self):
        self._edit_op = None
        if self.active_tool == "edit_boxes":
            self.active_tool = "entry_line"
            self.status_msg = "Exited Move/Resize mode -> [1. DRAW ENTRY LINE]"
            self.status_timer = 150
            print("[*] Move/Resize mode: OFF")
        else:
            self.active_tool = "edit_boxes"
            self.show_boxes = True
            self.status_msg = "[M] MOVE/RESIZE MODE: Drag inside a box to move, or drag corner/edge handles to resize"
            self.status_timer = 220
            print("[*] Move/Resize mode: ON (drag inside box to move, handles to resize)")

    def _pick_edit_target(self, x: int, y: int) -> Optional[tuple]:
        """Finds a corner handle (within 12px) or zone interior to move/reshape."""
        sec_targets: List[Tuple[str, List[List[int]]]] = []
        for s in reversed(self.sections):
            bx1, by1, bx2, by2 = s["box"]
            if (bx2 - bx1) > 15 and (by2 - by1) > 15:
                poly = s.get("poly") or self._poly_from_box(s["box"])
                sec_targets.append((s["id"], [list(pt) for pt in poly]))

        # 1. Check 4 corner handles on department polygons first (allows perspective tilt)
        for tid, poly in sec_targets:
            for idx, (hx, hy) in enumerate(poly):
                if abs(x - hx) <= 12 and abs(y - hy) <= 12:
                    return ("corner", "section", tid, idx, poly, (x, y))

        # 2. Check exit zone 8 handles
        ex1, ey1, ex2, ey2 = self.exit_zone
        if (ex2 - ex1) > 15 and (ey2 - ey1) > 15:
            for hname, hx, hy in self._box_handles(self.exit_zone):
                if abs(x - hx) <= 10 and abs(y - hy) <= 10:
                    return ("resize", "exit_zone", "employee_exit", hname, list(self.exit_zone), (x, y))

        # 3. Check interior of department polygon for move
        for tid, poly in sec_targets:
            pts = np.array(poly, dtype=np.int32)
            if cv2.pointPolygonTest(pts, (float(x), float(y)), False) >= 0:
                return ("move", "section", tid, "move", poly, (x, y))

        # 4. Check interior of exit zone for move
        if (ex2 - ex1) > 15 and (ey2 - ey1) > 15:
            if ex1 <= x <= ex2 and ey1 <= y <= ey2:
                return ("move", "exit_zone", "employee_exit", "move", list(self.exit_zone), (x, y))

        return None

    def _apply_edit_drag(self, x: int, y: int) -> Optional[List[int]]:
        if not self._edit_op:
            return None
        mode, kind, tid, handle, orig, (sx, sy) = self._edit_op
        dx = x - sx
        dy = y - sy
        fw = max(100, int(self.frame_w or 1280))
        fh = max(100, int(self.frame_h or 720))

        if kind == "section":
            found_sec = next((s for s in self.sections if s["id"] == tid), None)
            if not found_sec:
                return None
            if mode == "move":
                xs = [p[0] for p in orig]
                ys = [p[1] for p in orig]
                dx_c = max(-min(xs), min(fw - max(xs), dx))
                dy_c = max(-min(ys), min(fh - max(ys), dy))
                new_poly = [[int(p[0] + dx_c), int(p[1] + dy_c)] for p in orig]
            else:
                new_poly = [list(p) for p in orig]
                c_idx = int(handle)
                nx = max(0, min(fw, int(orig[c_idx][0] + dx)))
                ny = max(0, min(fh, int(orig[c_idx][1] + dy)))
                new_poly[c_idx] = [nx, ny]
            new_box = self._box_from_poly(new_poly)
            found_sec["poly"] = new_poly
            found_sec["box"] = new_box
            return new_box

        ox1, oy1, ox2, oy2 = orig
        min_sz = 24
        if mode == "move":
            bw = ox2 - ox1
            bh = oy2 - oy1
            nx1 = max(0, min(fw - bw, ox1 + dx))
            ny1 = max(0, min(fh - bh, oy1 + dy))
            new_box = [int(nx1), int(ny1), int(nx1 + bw), int(ny1 + bh)]
        else:
            nx1, ny1, nx2, ny2 = ox1, oy1, ox2, oy2
            if "w" in str(handle):
                nx1 = max(0, min(nx2 - min_sz, ox1 + dx))
            if "e" in str(handle):
                nx2 = min(fw, max(nx1 + min_sz, ox2 + dx))
            if "n" in str(handle):
                ny1 = max(0, min(ny2 - min_sz, oy1 + dy))
            if "s" in str(handle):
                ny2 = min(fh, max(ny1 + min_sz, oy2 + dy))
            new_box = [int(nx1), int(ny1), int(nx2), int(ny2)]

        self.exit_zone = new_box
        return new_box

    def handle_mouse(self, event, x, y, flags, param):
        # OpenCV keeps reporting coordinates while a drag leaves the window; keep shapes inside the frame.
        if self.frame_w and self.frame_h:
            x = max(0, min(int(self.frame_w) - 1, int(x)))
            y = max(0, min(int(self.frame_h) - 1, int(y)))
        tb_h = getattr(self, "toolbar_h", 52)
        if event == cv2.EVENT_LBUTTONDOWN:
            # Check Toolbar Button Clicks (Top Bar, supports wrapped rows)
            if y <= tb_h:
                if self._hit_btn(self.btn_line, x, y):
                    self._edit_op = None
                    self.active_tool = "entry_line"
                    self.status_msg = "Selected: [1. DRAW ENTRY LINE] - Click & Drag across entrance"
                    self.status_timer = 150
                    print("[*] Tool selected: [Entry Line]")
                    return
                for i, (bx1, by1, bx2, by2, sec) in enumerate(self.btn_sections):
                    if bx1 <= x <= bx2 and by1 <= y <= by2:
                        self._edit_op = None
                        self.active_tool = sec["id"]
                        self.status_msg = f"Selected: [{i+2}. DRAW {sec['name'].upper()}] - Click & Drag box over area"
                        self.status_timer = 150
                        print(f"[*] Tool selected: [{sec['name']}]")
                        return
                if self._hit_btn(self.btn_exit, x, y):
                    self._edit_op = None
                    self.active_tool = "employee_exit"
                    self.status_msg = "Selected: [E. DRAW EMPLOYEE EXIT ZONE] - Click & Drag box (employees inside auto-checkout)"
                    self.status_timer = 150
                    print("[*] Tool selected: [Employee Exit Zone]")
                    return
                if self._hit_btn(self.btn_edit, x, y):
                    self.toggle_edit_mode()
                    return
                if self._hit_btn(self.btn_clear_one, x, y):
                    self.toggle_clear_one_mode()
                    return
                if self._hit_btn(self.btn_flip, x, y):
                    self.flip_direction()
                    return
                elif self._hit_btn(self.btn_reset, x, y):
                    self.reset_counts()
                    return
                return  # Click inside toolbar background doesn't start drawing

            # Check on-screen [x] close buttons on any drawn element (works in any mode)
            for kind, tid, cbox in getattr(self, "_close_targets", []):
                if self._hit_btn(cbox, x, y):
                    self.clear_single(kind, tid)
                    return

            if self.active_tool == "clear_one":
                if self._clear_at_point(x, y):
                    return
                self.status_msg = "Click inside a drawn box or on the entry line to clear it"
                self.status_timer = 120
                return

            if self.active_tool == "edit_boxes":
                picked = self._pick_edit_target(x, y)
                if picked:
                    self._edit_op = picked
                    self.is_mouse_down = True
                    self.mouse_start = (x, y)
                    self.mouse_current = (x, y)
                else:
                    self.status_msg = "Click inside a drawn box to move, or drag its corner/edge handles to resize"
                    self.status_timer = 120
                return

            # Clicked on video area: start drawing with left mouse button
            self.is_mouse_down = True
            self.mouse_start = (x, y)
            self.mouse_current = (x, y)

        elif event == cv2.EVENT_RBUTTONDOWN:
            # Right-click a department button on top bar to clear only that department's box
            if y <= tb_h:
                for i, (bx1, by1, bx2, by2, sec) in enumerate(self.btn_sections):
                    if bx1 <= x <= bx2 and by1 <= y <= by2:
                        sec_id = sec["id"]
                        found_sec = next((s for s in self.sections if s["id"] == sec_id), None)
                        if found_sec:
                            found_sec["box"] = [0, 0, 0, 0]
                            found_sec["poly"] = [[0, 0], [0, 0], [0, 0], [0, 0]]
                        self.status_msg = f"[*] Cleared box for {sec['name']}"
                        self.status_timer = 150
                        print(f"[*] Cleared box for {sec['name']}")
                        self.save_to_config()
                        self._sync_box_to_backend(sec_id, [0, 0, 0, 0])
                        return
                if self._hit_btn(self.btn_exit, x, y):
                    self.exit_zone = [0, 0, 0, 0]
                    self.status_msg = "[*] Cleared Employee Exit Zone"
                    self.status_timer = 150
                    print("[*] Cleared Employee Exit Zone")
                    self.save_to_config()
                    return

        elif event == cv2.EVENT_MOUSEMOVE and self.is_mouse_down:
            self.mouse_current = (x, y)
            if self.active_tool == "edit_boxes" and self._edit_op:
                self._apply_edit_drag(x, y)

        elif event == cv2.EVENT_LBUTTONUP and self.is_mouse_down:
            self.is_mouse_down = False
            self.mouse_current = (x, y)
            if self.active_tool == "edit_boxes" and self._edit_op:
                mode, kind, tid, _, _, _ = self._edit_op
                new_box = self._apply_edit_drag(x, y)
                self._edit_op = None
                if new_box:
                    self.save_to_config()
                    if kind == "exit_zone":
                        label = "Employee Exit Zone"
                    else:
                        found_sec = next((s for s in self.sections if s["id"] == tid), None)
                        label = found_sec["name"] if found_sec else tid
                        self._sync_box_to_backend(tid, new_box)
                    action = "moved" if mode == "move" else "resized"
                    self.status_msg = f"[+] {label} {action}: {new_box}"
                    self.status_timer = 150
                    print(f"[+] {label} {action} and saved: {new_box}")
                return
            sx, sy = self.mouse_start
            ex, ey = x, y

            if self.active_tool == "entry_line":
                if math.hypot(ex - sx, ey - sy) > 20:
                    curr_dir = self.entry_line.get("direction", "forward") if self.entry_line else "forward"
                    self.entry_line = {
                        "enabled": True,
                        "p1": [int(sx), int(sy)],
                        "p2": [int(ex), int(ey)],
                        "direction": curr_dir,
                    }
                    self.status_msg = f"[+] Entry Line saved: ({sx},{sy}) -> ({ex},{ey})!"
                    self.status_timer = 150
                    print(f"[+] Entry Line drawn and saved: [{sx}, {sy}] -> [{ex}, {ey}]")
                    self.save_to_config()
            elif self.active_tool == "employee_exit":
                x1, x2 = min(sx, ex), max(sx, ex)
                y1, y2 = min(sy, ey), max(sy, ey)
                if (x2 - x1) > 20 and (y2 - y1) > 20:
                    self.exit_zone = [int(x1), int(y1), int(x2), int(y2)]
                    self.status_msg = f"[+] Employee Exit Zone saved: [{x1},{y1},{x2},{y2}]!"
                    self.status_timer = 150
                    print(f"[+] Employee Exit Zone drawn and saved: [{x1}, {y1}, {x2}, {y2}]")
                    self.save_to_config()
            else:
                x1, x2 = min(sx, ex), max(sx, ex)
                y1, y2 = min(sy, ey), max(sy, ey)
                if (x2 - x1) > 20 and (y2 - y1) > 20:
                    sec_id = self.active_tool
                    found_sec = next((s for s in self.sections if s["id"] == sec_id), None)
                    sec_name = found_sec["name"] if found_sec else sec_id.replace("_", " ").title()
                    color = found_sec["color"] if found_sec else (0, 215, 255)

                    new_box = [int(x1), int(y1), int(x2), int(y2)]
                    new_poly = self._poly_from_box(new_box)
                    if found_sec:
                        found_sec["box"] = new_box
                        found_sec["poly"] = new_poly
                    else:
                        self.sections.append({
                            "id": sec_id,
                            "name": sec_name,
                            "color": color,
                            "box": new_box,
                            "poly": new_poly,
                        })
                        self._compute_toolbar_layout()

                    if sec_id not in self.section_totals:
                        self.section_totals[sec_id] = 0
                    if sec_id not in self.live_occupancy:
                        self.live_occupancy[sec_id] = 0

                    self.status_msg = f"[+] {sec_name} box saved: [{x1},{y1},{x2},{y2}]!"
                    self.status_timer = 150
                    print(f"[+] {sec_name} drawn and saved: [{x1}, {y1}, {x2}, {y2}]")
                    self.save_to_config()
                    self._sync_box_to_backend(sec_id, [int(x1), int(y1), int(x2), int(y2)])

    def toggle_clear_one_mode(self):
        self._edit_op = None
        if self.active_tool == "clear_one":
            self.active_tool = "entry_line"
            self.status_msg = "Exited Clear mode -> [1. DRAW ENTRY LINE]"
            self.status_timer = 150
            print("[*] Clear mode: OFF")
        else:
            self.active_tool = "clear_one"
            self.show_boxes = True
            self.status_msg = "[X] CLEAR MODE: Click any drawn box or entry line to remove only that item"
            self.status_timer = 220
            print("[*] Clear mode: ON (click any drawn box or line to clear it)")

    def clear_single(self, kind: str, tid: str) -> None:
        if kind == "entry_line":
            self.entry_line = None
            self.status_msg = "[*] Cleared Entry Line"
            self.status_timer = 150
            print("[*] Cleared Entry Line")
            self.save_to_config()
        elif kind == "exit_zone":
            self.exit_zone = [0, 0, 0, 0]
            self.status_msg = "[*] Cleared Employee Exit Zone"
            self.status_timer = 150
            print("[*] Cleared Employee Exit Zone")
            self.save_to_config()
        elif kind == "section":
            found_sec = next((s for s in self.sections if s["id"] == tid), None)
            if found_sec:
                found_sec["box"] = [0, 0, 0, 0]
                found_sec["poly"] = [[0, 0], [0, 0], [0, 0], [0, 0]]
                name = found_sec["name"]
            else:
                name = tid
            self.status_msg = f"[*] Cleared box for {name}"
            self.status_timer = 150
            print(f"[*] Cleared box for {name}")
            self.save_to_config()
            self._sync_box_to_backend(tid, [0, 0, 0, 0])

    @staticmethod
    def _point_to_seg_dist(px: float, py: float, p1: Tuple[int, int], p2: Tuple[int, int]) -> float:
        x1, y1 = p1
        x2, y2 = p2
        dx, dy = x2 - x1, y2 - y1
        if dx == 0 and dy == 0:
            return math.hypot(px - x1, py - y1)
        t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
        return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))

    def _clear_at_point(self, x: int, y: int) -> bool:
        for s in reversed(self.sections):
            bx1, by1, bx2, by2 = s["box"]
            if (bx2 - bx1) > 15 and (by2 - by1) > 15:
                poly = s.get("poly") or self._poly_from_box(s["box"])
                pts = np.array(poly, dtype=np.int32)
                if cv2.pointPolygonTest(pts, (float(x), float(y)), False) >= 0:
                    self.clear_single("section", s["id"])
                    return True

        ex1, ey1, ex2, ey2 = self.exit_zone
        if (ex2 - ex1) > 15 and (ey2 - ey1) > 15 and ex1 <= x <= ex2 and ey1 <= y <= ey2:
            self.clear_single("exit_zone", "employee_exit")
            return True

        if self.entry_line and self.entry_line.get("enabled", True):
            p1 = tuple(self.entry_line["p1"])
            p2 = tuple(self.entry_line["p2"])
            if self._point_to_seg_dist(x, y, p1, p2) <= 18.0:
                self.clear_single("entry_line", "entry_line")
                return True

        return False

    def clear_all(self):
        self.entry_line = None
        self.exit_zone = [0, 0, 0, 0]
        for s in self.sections:
            s["box"] = [0, 0, 0, 0]
            s["poly"] = [[0, 0], [0, 0], [0, 0], [0, 0]]
            self._sync_box_to_backend(s["id"], [0, 0, 0, 0])
        self.attendance_total = 0
        self.counted_attendance_ids.clear()
        self.counted_person_ids.clear()
        self.active_visitor_visited_depts.clear()
        self.person_visited_sections.clear()
        self.counted_person_sections.clear()
        self.person_section_owner.clear()
        self.track_counted_sections.clear()
        self.person_section_dwell.clear()
        for sid in self.section_totals:
            self.section_totals[sid] = 0
        self.live_occupancy.clear()
        self.status_msg = "[*] All drawn lines & section boxes cleared! Draw new ones anytime."
        self.status_timer = 150
        print("[*] Cleared drawn entry lines and department boxes.")
        self.save_to_config()

    def _sync_box_to_backend(self, sec_id: str, box: list):
        """Sends updated department bounding box (as 0..1 fractions) to the backend so Dashboard stays in sync."""
        norm_box = box_to_normalized(box, self.frame_w, self.frame_h)

        def _bg_patch():
            try:
                import urllib.request
                req_data = json.dumps({"box": norm_box}).encode("utf-8")
                req = urllib.request.Request(
                    f"{self.api_url}/api/v1/departments/{sec_id}",
                    data=req_data,
                    headers={"Content-Type": "application/json"},
                    method="PATCH",
                )
                urllib.request.urlopen(req, timeout=1.5)
            except Exception as sync_err:
                print(f"[!] Department box sync error: {sync_err}")
        import threading
        threading.Thread(target=_bg_patch, daemon=True).start()

    def save_to_config(self) -> bool:
        """Writes this camera's shapes (as 0..1 fractions) under a cross-process lock, atomically."""
        try:
            resolved = get_resource_path(self.config_path)
            extra_sections: List[dict] = []
            with locked_json(resolved) as data:
                cams = data.setdefault("cameras", {})
                cam_data = cams.setdefault(self.camera_channel, {})
                cam_data["entry_line"] = self._entry_line_for_config()
                cam_data["exit_zone"] = box_to_normalized(self.exit_zone, self.frame_w, self.frame_h)

                # Safely merge: keep departments added elsewhere (e.g. the dashboard) since we loaded
                merged = [self._section_for_config(s) for s in self.sections]
                seen_ids = {s["id"] for s in self.sections}
                existing_sections = cam_data.get("sections", [])
                if isinstance(existing_sections, list):
                    for es in existing_sections:
                        if isinstance(es, dict) and es.get("id") not in seen_ids:
                            merged.append(es)
                            extra_sections.append(es)
                            seen_ids.add(es.get("id"))
                cam_data["sections"] = merged

            if extra_sections:
                self.sections.extend(self._parse_sections(extra_sections))
            self._compute_toolbar_layout()
            self._last_config_mtime = os.path.getmtime(resolved)
            return True
        except Exception as e:
            print(f"[!] Warning: Failed to save config: {e}")
            return False

    @staticmethod
    def _truncate_text_to_width(text: str, max_w: int, scale: float) -> str:
        """Truncates text with '..' so it fits within max_w pixels."""
        if max_w <= 12:
            return ""
        (tw, _), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, scale, 1)
        if tw <= max_w:
            return text
        lo, hi = 0, len(text)
        best = ""
        while lo <= hi:
            mid = (lo + hi) // 2
            cand = text[:mid].rstrip() + ".."
            (cw, _), _ = cv2.getTextSize(cand, cv2.FONT_HERSHEY_SIMPLEX, scale, 1)
            if cw <= max_w:
                best = cand
                lo = mid + 1
            else:
                hi = mid - 1
        return best

    _badge_pos_cache: Dict[Tuple, Tuple[int, int]] = {}

    @classmethod
    def _badge_origin_in_poly(cls, poly, badge_w: int, badge_h: int, frame_w: int, frame_h: int) -> Tuple[int, int]:
        """Top-left origin for a badge_w x badge_h badge lying fully inside the polygon.

        Scans from the top of the polygon down so the badge sits near the zone's upper edge.
        Falls back to centring on the polygon's centroid when nothing fits.
        """
        key = (tuple(tuple(int(v) for v in pt) for pt in poly), badge_w, badge_h, frame_w, frame_h)
        cached = cls._badge_pos_cache.get(key)
        if cached is not None:
            return cached
        pts = np.array(poly, dtype=np.int32)
        xs, ys = pts[:, 0], pts[:, 1]
        px1, px2 = max(0, int(xs.min())), min(frame_w, int(xs.max()))
        py1, py2 = max(0, int(ys.min())), min(frame_h, int(ys.max()))
        contour = pts.reshape(-1, 1, 2).astype(np.float32)
        inset = 3
        step_y = max(3, (py2 - py1) // 80)
        step_x = max(3, (px2 - px1) // 80)
        found = None
        for y in range(py1 + inset, py2 - badge_h - inset + 1, step_y):
            for x in range(px1 + inset, px2 - badge_w - inset + 1, step_x):
                if all(
                    cv2.pointPolygonTest(contour, (float(cx), float(cy)), True) >= inset
                    for cx, cy in ((x, y), (x + badge_w, y), (x, y + badge_h), (x + badge_w, y + badge_h))
                ):
                    found = (x, y)
                    break
            if found:
                break
        if found is None:
            m = cv2.moments(contour)
            if m["m00"]:
                ccx, ccy = int(m["m10"] / m["m00"]), int(m["m01"] / m["m00"])
            else:
                ccx, ccy = (px1 + px2) // 2, (py1 + py2) // 2
            found = (
                max(0, min(frame_w - badge_w, ccx - badge_w // 2)),
                max(0, min(frame_h - badge_h, ccy - badge_h // 2)),
            )
        if len(cls._badge_pos_cache) > 256:
            cls._badge_pos_cache.clear()
        cls._badge_pos_cache[key] = found
        return found

    @classmethod
    def _draw_zone_badge(
        cls,
        frame: np.ndarray,
        x1: int,
        y1: int,
        x2: int,
        y2: int,
        title: str,
        stats: Optional[str],
        border_color: Tuple[int, int, int],
        poly=None,
    ) -> Optional[Tuple[int, int, int, int]]:
        """Draws a zone badge that fits cleanly inside the zone and returns its rect.

        With ``poly`` the badge is placed inside the polygon (not at the bounding box's
        top-left corner, which lies outside slanted/perspective zones).
        """
        h, w = frame.shape[:2]
        bx1 = max(0, x1)
        by1 = max(0, y1)
        bx2 = min(w, x2)
        box_w = max(24, bx2 - bx1)
        pad_x = 8
        scale = 0.44

        single = f"{title} | {stats}" if stats else title
        (tw, _), _ = cv2.getTextSize(single, cv2.FONT_HERSHEY_SIMPLEX, scale, 1)

        if tw + pad_x * 2 <= box_w:
            lines = [single]
            text_scale = scale
            badge_w = tw + pad_x * 2
            badge_h = 24
            baselines = [17]
        else:
            # Narrow box: wrap into 2 compact lines (or shrink/truncate) so it stays inside the section
            avail_w = max(20, box_w - pad_x * 2)
            text_scale = 0.38
            if stats and (y2 - by1) >= 40:
                line1 = cls._truncate_text_to_width(title, avail_w, text_scale)
                line2 = cls._truncate_text_to_width(stats, avail_w, text_scale)
                lines = [ln for ln in (line1, line2) if ln]
            else:
                line1 = cls._truncate_text_to_width(single, avail_w, text_scale)
                lines = [line1] if line1 else []
            if not lines:
                return None
            max_lw = max(cv2.getTextSize(ln, cv2.FONT_HERSHEY_SIMPLEX, text_scale, 1)[0][0] for ln in lines)
            badge_w = min(box_w, max_lw + pad_x * 2)
            badge_h = 20 if len(lines) == 1 else 36
            baselines = [14, 30]

        if poly is not None and len(poly) >= 3:
            bx1, by1 = cls._badge_origin_in_poly(poly, badge_w, badge_h, w, h)

        cv2.rectangle(frame, (bx1, by1), (bx1 + badge_w, by1 + badge_h), (15, 23, 42), -1)
        cv2.rectangle(frame, (bx1, by1), (bx1 + badge_w, by1 + badge_h), border_color, 1)
        for idx, ln in enumerate(lines):
            cv2.putText(frame, ln, (bx1 + pad_x, by1 + baselines[idx]), cv2.FONT_HERSHEY_SIMPLEX, text_scale, (255, 255, 255), 1, cv2.LINE_AA)
        return (bx1, by1, bx1 + badge_w, by1 + badge_h)

    def _draw_close_chip(self, frame: np.ndarray, anchor_rect: Optional[Tuple[int, int, int, int]], kind: str, tid: str) -> None:
        """Draws a clickable [x] button beside an overlay badge to clear that individual element."""
        if not anchor_rect:
            return
        h, w = frame.shape[:2]
        ax1, ay1, ax2, ay2 = anchor_rect
        sz = 18
        cx1 = ax2 + 4 if ax2 + 4 + sz <= w else max(0, ax1 - sz - 4)
        cy1 = max(0, min(h - sz, ay1))
        cx2, cy2 = cx1 + sz, cy1 + sz
        cv2.rectangle(frame, (cx1, cy1), (cx2, cy2), (45, 20, 30), -1)
        cv2.rectangle(frame, (cx1, cy1), (cx2, cy2), (113, 113, 248), 1)
        cv2.line(frame, (cx1 + 5, cy1 + 5), (cx2 - 5, cy2 - 5), (200, 200, 255), 1, cv2.LINE_AA)
        cv2.line(frame, (cx2 - 5, cy1 + 5), (cx1 + 5, cy2 - 5), (200, 200, 255), 1, cv2.LINE_AA)
        self._close_targets.append((kind, tid, (cx1, cy1, cx2, cy2)))

    def render_overlay(self, frame: np.ndarray) -> np.ndarray:
        h, w = frame.shape[:2]
        self._close_targets = []
        if w != self.frame_w:
            self.frame_w = w
            self.frame_h = h
            self._compute_toolbar_layout()

        # 1. Zero-Lag In-Place ROI Blending for User-Drawn Departments
        if self.sections and getattr(self, "show_boxes", True):
            for s in self.sections:
                x1, y1, x2, y2 = s["box"]
                if (x2 - x1) <= 15 or (y2 - y1) <= 15:
                    continue  # Undrawn zone, skip rendering on floor
                x1_c, y1_c = max(0, x1), max(0, y1)
                x2_c, y2_c = min(w, x2), min(h, y2)
                if x2_c > x1_c and y2_c > y1_c:
                    roi = frame[y1_c:y2_c, x1_c:x2_c]
                    poly = s.get("poly") or self._poly_from_box(s["box"])
                    local_pts = np.array([[px - x1_c, py - y1_c] for px, py in poly], dtype=np.int32)
                    mask = np.zeros((y2_c - y1_c, x2_c - x1_c), dtype=np.uint8)
                    cv2.fillPoly(mask, [local_pts], 255)
                    blended = cv2.addWeighted(np.full_like(roi, s["color"], dtype=np.uint8), 0.18, roi, 0.82, 0)
                    roi[mask > 0] = blended[mask > 0]

            for s in self.sections:
                x1, y1, x2, y2 = s["box"]
                if (x2 - x1) <= 15 or (y2 - y1) <= 15:
                    continue  # Undrawn zone, badge not displayed until drawn
                color = s["color"]
                is_flashing = self.section_flash_timers.get(s["id"], 0) > 0
                border_color = (0, 255, 128) if is_flashing else color
                thickness = 3 if is_flashing else 2
                poly = s.get("poly") or self._poly_from_box(s["box"])
                pts = np.array(poly, dtype=np.int32)
                cv2.polylines(frame, [pts], True, border_color, thickness, cv2.LINE_AA)

                # Department Badge fitted cleanly inside the drawn section box
                occ = self.live_occupancy.get(s["id"], 0)
                tot = self.section_totals.get(s["id"], 0)
                badge_rect = self._draw_zone_badge(
                    frame,
                    x1,
                    y1,
                    x2,
                    y2,
                    s["name"].upper(),
                    f"Act: {occ} | Vis: {tot}",
                    border_color,
                    poly=poly,
                )
                self._draw_close_chip(frame, badge_rect, "section", s["id"])

                if self.active_tool == "edit_boxes":
                    for hx, hy in poly:
                        cv2.rectangle(frame, (hx - 6, hy - 6), (hx + 6, hy + 6), (15, 23, 42), -1)
                        cv2.rectangle(frame, (hx - 6, hy - 6), (hx + 6, hy + 6), (255, 255, 255), 1)

        # 1b. Render User-Drawn Employee Exit Zone (Auto Checkout)
        if getattr(self, "show_boxes", True):
            ex1, ey1, ex2, ey2 = self.exit_zone
            if (ex2 - ex1) > 15 and (ey2 - ey1) > 15:
                ex1_c, ey1_c = max(0, ex1), max(0, ey1)
                ex2_c, ey2_c = min(w, ex2), min(h, ey2)
                if ex2_c > ex1_c and ey2_c > ey1_c:
                    eroi = frame[ey1_c:ey2_c, ex1_c:ex2_c]
                    ecolor_block = np.full_like(eroi, (0, 110, 255), dtype=np.uint8)
                    cv2.addWeighted(ecolor_block, 0.18, eroi, 0.82, 0, eroi)
                is_ez_flash = getattr(self, "exit_zone_flash_timer", 0) > 0
                ez_border = (0, 255, 128) if is_ez_flash else (0, 140, 255)
                cv2.rectangle(frame, (ex1, ey1), (ex2, ey2), ez_border, 3 if is_ez_flash else 2)
                ez_rect = self._draw_zone_badge(
                    frame,
                    ex1,
                    ey1,
                    ex2,
                    ey2,
                    "EMPLOYEE CHECKOUT" if is_ez_flash else "EXIT ZONE",
                    None if is_ez_flash else "STAFF AUTO-CHECKOUT",
                    ez_border,
                )
                self._draw_close_chip(frame, ez_rect, "exit_zone", "employee_exit")
                if self.active_tool == "edit_boxes":
                    for _, hx, hy in self._box_handles([ex1, ey1, ex2, ey2]):
                        cv2.rectangle(frame, (hx - 5, hy - 5), (hx + 5, hy + 5), (15, 23, 42), -1)
                        cv2.rectangle(frame, (hx - 5, hy - 5), (hx + 5, hy + 5), (255, 255, 255), 1)

        # 2. Render User-Drawn Entry Line with Anti-Aliased Line, Handles & Single Unified Pill
        if self.entry_line and self.entry_line.get("enabled", True):
            p1 = tuple(self.entry_line["p1"])
            p2 = tuple(self.entry_line["p2"])
            direction = self.entry_line.get("direction", "forward")
            is_flashing = self.line_flash_timer > 0
            is_exit_flashing = getattr(self, "exit_flash_timer", 0) > 0
            if is_exit_flashing:
                line_color = (0, 165, 255)  # Orange for Exit
                line_thickness = 4
            elif is_flashing:
                line_color = (0, 255, 128)  # Bright Green for Entry
                line_thickness = 4
            else:
                line_color = (0, 215, 255)  # Gold/Amber default
                line_thickness = 2

            # Anti-aliased drop-shadow + main line + clean endpoint handles
            cv2.line(frame, p1, p2, (15, 23, 42), line_thickness + 3, cv2.LINE_AA)
            cv2.line(frame, p1, p2, line_color, line_thickness, cv2.LINE_AA)
            for pt in (p1, p2):
                cv2.circle(frame, pt, 6, (15, 23, 42), -1, cv2.LINE_AA)
                cv2.circle(frame, pt, 4, line_color, -1, cv2.LINE_AA)

            # Draw True Perpendicular Direction Arrows
            ZoneManager._draw_entry_arrow(frame, p1, p2, direction, is_flashing or is_exit_flashing, self.attendance_total)

            # Single centered pill badge (ASCII-safe, never overlaps arrows)
            dir_display = "BOTH" if direction == "both" else direction.upper()
            if is_exit_flashing:
                line_label = "VISITOR EXITED"
            elif is_flashing:
                line_label = f"+1 ENTRY | Total: {self.attendance_total}"
            else:
                line_label = f"ENTRY [{dir_display}] | {self.attendance_total}"
            (lw, lh), _ = cv2.getTextSize(line_label, cv2.FONT_HERSHEY_SIMPLEX, 0.45, 1)
            mid_x = (p1[0] + p2[0]) // 2
            mid_y = (p1[1] + p2[1]) // 2
            tb_h = getattr(self, "toolbar_h", 52)
            lx = max(10, min(w - lw - 18, mid_x - lw // 2))
            ly = max(tb_h + lh + 10, min(h - 46, mid_y + lh // 2))
            pill_rect = (lx - 8, ly - lh - 5, lx + lw + 8, ly + 6)
            cv2.rectangle(frame, (pill_rect[0], pill_rect[1]), (pill_rect[2], pill_rect[3]), (15, 23, 42), -1)
            cv2.rectangle(frame, (pill_rect[0], pill_rect[1]), (pill_rect[2], pill_rect[3]), line_color, 1)
            cv2.putText(frame, line_label, (lx, ly), cv2.FONT_HERSHEY_SIMPLEX, 0.45, line_color, 1, cv2.LINE_AA)
            self._draw_close_chip(frame, pill_rect, "entry_line", "entry_line")

        # 3. Live Rubber-Band Feedback While Mouse Dragging
        if self.is_mouse_down and self.active_tool not in ("edit_boxes", "clear_one"):
            sx, sy = self.mouse_start
            cx, cy = self.mouse_current
            if self.active_tool == "entry_line":
                cv2.line(frame, (sx, sy), (cx, cy), (0, 255, 255), 2)
                cv2.circle(frame, (sx, sy), 5, (0, 255, 0), -1)
                cv2.circle(frame, (cx, cy), 5, (0, 0, 255), -1)
                dist = int(math.hypot(cx - sx, cy - sy))
                curr_dir = self.entry_line.get("direction", "forward") if self.entry_line else "forward"
                if dist > 20:
                    ZoneManager._draw_entry_arrow(frame, (sx, sy), (cx, cy), curr_dir, False)
                cv2.putText(frame, f"Release to set Entry Line ({dist}px) - Press [D] to flip direction", (cx + 10, cy + 10), cv2.FONT_HERSHEY_SIMPLEX, 0.48, (0, 255, 255), 1, cv2.LINE_AA)
            elif self.active_tool == "employee_exit":
                x1, x2 = min(sx, cx), max(sx, cx)
                y1, y2 = min(sy, cy), max(sy, cy)
                w_box = x2 - x1
                h_box = y2 - y1
                cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 140, 255), 2)
                cv2.putText(frame, f"Release to set Employee Exit Zone ({w_box}x{h_box}px)", (x1 + 8, y1 + 22), cv2.FONT_HERSHEY_SIMPLEX, 0.48, (0, 140, 255), 1, cv2.LINE_AA)
            else:
                x1, x2 = min(sx, cx), max(sx, cx)
                y1, y2 = min(sy, cy), max(sy, cy)
                w_box = x2 - x1
                h_box = y2 - y1
                found_sec = next((s for s in self.sections if s["id"] == self.active_tool), None)
                sec_name = found_sec["name"] if found_sec else self.active_tool.replace("_", " ").title()
                color = found_sec["color"] if found_sec else (0, 215, 255)
                cv2.rectangle(frame, (x1, y1), (x2, y2), color, 2)
                cv2.putText(frame, f"Release to set {sec_name} ({w_box}x{h_box}px)", (x1 + 8, y1 + 22), cv2.FONT_HERSHEY_SIMPLEX, 0.48, color, 1, cv2.LINE_AA)

        # 4. Zero-Lag Fast ROI Header Toolbar (supports wrapped rows)
        tb_h = min(h, getattr(self, "toolbar_h", 50))
        if tb_h > 0:
            tb_roi = frame[0:tb_h, 0:w]
            tb_bg = np.full_like(tb_roi, (12, 18, 30), dtype=np.uint8)
            cv2.addWeighted(tb_bg, 0.88, tb_roi, 0.12, 0, tb_roi)

        def draw_btn(box: Tuple[int, int, int, int], border_col: Tuple[int, int, int], text: str, text_col: Tuple[int, int, int], active: bool = False, scale: float = 0.42, pad_l: int = 8) -> None:
            bx1, by1, bx2, by2 = box
            cv2.rectangle(frame, (bx1, by1), (bx2, by2), (25, 35, 55), -1)
            cv2.rectangle(frame, (bx1, by1), (bx2, by2), border_col, 2 if active else 1)
            cv2.putText(frame, text, (bx1 + pad_l, by1 + 22), cv2.FONT_HERSHEY_SIMPLEX, scale, text_col, 1, cv2.LINE_AA)

        # Button 1: Draw Entry Line
        b1_active = self.active_tool == "entry_line"
        b1_col = (0, 255, 255) if b1_active else (70, 85, 105)
        draw_btn(
            self.btn_line,
            b1_col,
            "-> [1] Line" if b1_active else "[1] Line",
            (0, 255, 255) if b1_active else (180, 195, 215),
            active=b1_active,
            scale=0.44,
            pad_l=10,
        )

        # Dynamic Department Buttons (from Database & camera_config.json)
        for i, (bx1, by1, bx2, by2, sec) in enumerate(self.btn_sections):
            b_active = self.active_tool == sec["id"]
            sec_col = sec["color"] if b_active else (70, 85, 105)
            short_name = sec["name"].split()[0][:8]
            b_txt = f"-> [{i+2}] {short_name}" if b_active else f"[{i+2}] {short_name}"
            draw_btn(
                (bx1, by1, bx2, by2),
                sec_col,
                b_txt,
                sec["color"] if b_active else (180, 195, 215),
                active=b_active,
            )

        # Employee Exit Zone Button (available on every camera)
        be_active = self.active_tool == "employee_exit"
        ez_drawn = (self.exit_zone[2] - self.exit_zone[0]) > 15 and (self.exit_zone[3] - self.exit_zone[1]) > 15
        be_col = (0, 140, 255) if (be_active or ez_drawn) else (70, 85, 105)
        draw_btn(
            self.btn_exit,
            be_col,
            "-> [E] Exit" if be_active else "[E] Exit",
            (0, 165, 255) if be_active else ((0, 140, 255) if ez_drawn else (180, 195, 215)),
            active=be_active,
        )

        # Move / Resize Boxes Button
        bm_active = self.active_tool == "edit_boxes"
        bm_col = (56, 189, 248) if bm_active else (70, 85, 105)
        draw_btn(
            self.btn_edit,
            bm_col,
            "-> [M] Move/Size" if bm_active else "[M] Move/Size",
            (125, 211, 252) if bm_active else (180, 195, 215),
            active=bm_active,
            pad_l=6,
        )

        # Clear Individual Item Button
        bx_active = self.active_tool == "clear_one"
        bx_col = (113, 113, 248) if bx_active else (70, 85, 105)
        draw_btn(
            self.btn_clear_one,
            bx_col,
            "-> [X] Clear" if bx_active else "[X] Clear",
            (165, 180, 252) if bx_active else (180, 195, 215),
            active=bx_active,
            pad_l=8,
        )

        # Button 5: Flip Entry Line Direction
        curr_dir = self.entry_line.get("direction", "forward") if self.entry_line else "forward"
        dir_short = "FWD" if curr_dir == "forward" else ("BWD" if curr_dir == "backward" else "BOTH")
        b5_col = (0, 215, 255) if self.entry_line else (70, 85, 105)
        draw_btn(self.btn_flip, b5_col, f"[D] Dir: {dir_short}", b5_col, pad_l=6)

        # Button 6: Reset Entry Count
        draw_btn(self.btn_reset, (0, 200, 255), "[C] Reset", (0, 200, 255))

        # Guidance status message ribbon right below toolbar
        if self.status_timer > 0 and self.status_msg:
            sy = tb_h + 4
            status_txt = self._truncate_text_to_width(self.status_msg, max(40, w - 30), 0.42)
            if status_txt:
                (smw, _), _ = cv2.getTextSize(status_txt, cv2.FONT_HERSHEY_SIMPLEX, 0.42, 1)
                cv2.rectangle(frame, (10, sy), (20 + smw, sy + 22), (10, 15, 26), -1)
                cv2.putText(frame, status_txt, (15, sy + 16), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (0, 255, 255), 1, cv2.LINE_AA)

        return frame


# ---------------------------------------------------------------------------
# Asynchronous Threaded RTSP Frame Grabber (Zero-Lag & TCP Transport)
# ---------------------------------------------------------------------------
class BiometricIndexReloader:
    """
    Re-reads employee and today's visitor face embeddings from the database every `interval_s`
    on a daemon thread, so the main loop never blocks on the queries.

    The thread only reads: it uses its own short-lived DB session (the main loop's session is not
    thread-safe) and builds fresh galleries with PgVectorStoreManager.build_gallery(). The main loop
    calls take_result() once per frame and, when a result is ready, swaps it in itself. Every store
    mutation therefore stays on the main thread, and a search never sees a half-rebuilt gallery.
    """

    def __init__(self, session_factory: Callable[[], Any], interval_s: float = 15.0):
        self.session_factory = session_factory
        self.interval_s = float(interval_s)
        self.stop_event = threading.Event()
        self._lock = threading.Lock()
        self._result: Optional[Dict[str, Any]] = None
        self._last_error = ""
        self.thread = threading.Thread(target=self._loop, name="biometric-reload", daemon=True)
        self.thread.start()

    def _loop(self) -> None:
        while not self.stop_event.wait(self.interval_s):
            started = time.perf_counter()
            try:
                result = self._load()
            except Exception as e:
                msg = f"{type(e).__name__}: {e}"
                if msg != self._last_error:  # print each distinct failure once, not every 15 s
                    print(f"[!] Background biometric reload failed: {msg}")
                    self._last_error = msg
                continue
            if self._last_error:
                print("[+] Background biometric reload recovered.")
                self._last_error = ""
            result["load_ms"] = 1000.0 * (time.perf_counter() - started)
            with self._lock:
                self._result = result  # an unconsumed older result is simply replaced

    def _load(self) -> Dict[str, Any]:
        from app.repositories.employee_repo import EmployeeRepository
        from app.repositories.person_identity_repo import PersonIdentityRepository
        from app.vision.vector_store import PgVectorStoreManager

        session = self.session_factory()
        try:
            emp_repo = EmployeeRepository(session)
            emp_records = emp_repo.get_all_active_embeddings()
            names = {ae.employee_id: ae.name for ae in emp_repo.list_employees(is_active=True)}
            vis_records = PersonIdentityRepository(session).get_active_embeddings(only_today=True)
        finally:
            session.close()
        return {
            "employee_gallery": PgVectorStoreManager.build_gallery(emp_records),
            "employee_count": len(emp_records),
            "employee_names": names,
            "visitor_gallery": PgVectorStoreManager.build_gallery(vis_records),
        }

    def take_result(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            result, self._result = self._result, None
        return result

    def stop(self) -> None:
        self.stop_event.set()


class LoopStageProfiler:
    """
    Per-stage wall-clock timing for the main detection loop.

    Usage per frame: begin() once a frame is in hand, mark("stage") at the end of each stage
    (the time since the previous mark is charged to that stage), end() at the bottom of the loop.
    A frame left open by a `continue` is closed by the next begin(), with the rest charged to
    "untimed". The gap between end() and the next begin() is "camera_wait" (no new frame yet).
    Every `interval_s` it prints one summary line and appends a JSON line to `log_path`.
    perf_counter() costs well under a microsecond, so leaving this on is safe.
    """

    def __init__(self, label: str, interval_s: float = 30.0, log_path: Optional[str] = None):
        self.label = label
        self.interval_s = float(interval_s)
        self.enabled = self.interval_s > 0
        self.log_path = log_path
        self._order: List[str] = []
        self._reset_window(time.perf_counter())
        self._frame_open = False
        self._frame_start = 0.0
        self._last_mark = 0.0
        self._last_end: Optional[float] = None

    def _reset_window(self, now: float) -> None:
        self._window_start = now
        self._sum: Dict[str, float] = {}
        self._max: Dict[str, float] = {}
        self._frame_totals: List[float] = []
        self._wait_total = 0.0

    def _charge(self, name: str, dt: float) -> None:
        if name not in self._sum:
            self._sum[name] = 0.0
            self._max[name] = 0.0
            if name not in self._order:
                self._order.append(name)
        self._sum[name] += dt
        if dt > self._max[name]:
            self._max[name] = dt

    def begin(self) -> None:
        if not self.enabled:
            return
        now = time.perf_counter()
        if self._frame_open:
            self._charge("untimed", now - self._last_mark)
            self._frame_totals.append(now - self._frame_start)
        elif self._last_end is not None:
            self._wait_total += now - self._last_end
        self._frame_open = True
        self._frame_start = now
        self._last_mark = now

    def mark(self, name: str) -> None:
        if not self.enabled or not self._frame_open:
            return
        now = time.perf_counter()
        self._charge(name, now - self._last_mark)
        self._last_mark = now

    def end(self) -> None:
        if not self.enabled or not self._frame_open:
            return
        now = time.perf_counter()
        if now - self._last_mark > 0.0:
            self._charge("loop_tail", now - self._last_mark)
        self._frame_totals.append(now - self._frame_start)
        self._frame_open = False
        self._last_end = now
        if now - self._window_start >= self.interval_s:
            self._report(now)

    def _report(self, now: float) -> None:
        window = max(1e-6, now - self._window_start)
        frames = len(self._frame_totals)
        if frames == 0:
            self._reset_window(now)
            return
        totals = sorted(self._frame_totals)
        avg_ms = 1000.0 * sum(totals) / frames
        p95_ms = 1000.0 * totals[min(frames - 1, int(0.95 * frames))]
        max_ms = 1000.0 * totals[-1]
        stages = {
            name: {
                "avg_ms": round(1000.0 * self._sum[name] / frames, 2),
                "max_ms": round(1000.0 * self._max[name], 1),
                "share": round(self._sum[name] / max(1e-9, sum(totals)), 3),
            }
            for name in self._order if name in self._sum
        }
        ranked = sorted(stages.items(), key=lambda kv: kv[1]["avg_ms"], reverse=True)
        parts = " | ".join(f"{n} {s['avg_ms']:.1f}ms (max {s['max_ms']:.0f})" for n, s in ranked if s["avg_ms"] >= 0.05)
        print(
            f"[PROFILE {self.label}] {window:.0f}s: {frames} frames = {frames / window:.1f} fps | "
            f"frame avg {avg_ms:.1f}ms p95 {p95_ms:.1f}ms max {max_ms:.0f}ms | "
            f"camera_wait {100.0 * self._wait_total / window:.0f}% of time"
        )
        print(f"[PROFILE {self.label}]   {parts}")
        if self.log_path:
            try:
                os.makedirs(os.path.dirname(self.log_path), exist_ok=True)
                with open(self.log_path, "a", encoding="utf-8") as fh:
                    fh.write(json.dumps({
                        "ts": datetime.now(timezone.utc).isoformat(),
                        "camera": self.label,
                        "window_s": round(window, 1),
                        "frames": frames,
                        "fps": round(frames / window, 2),
                        "frame_avg_ms": round(avg_ms, 2),
                        "frame_p95_ms": round(p95_ms, 2),
                        "frame_max_ms": round(max_ms, 1),
                        "camera_wait_share": round(self._wait_total / window, 3),
                        "stages": stages,
                    }) + "\n")
            except Exception as log_err:
                print(f"[!] Stage timing log write failed: {log_err}")
        self._reset_window(now)


class DisplayWindow:
    """
    Owns the OpenCV preview window on its own thread, so the detection loop never waits on
    imshow/waitKey (2-12 ms per frame, more while the window is moved or captured).

    The main loop hands over each finished frame with show() and goes straight to the next one; the
    window thread always displays the newest frame (older ones are skipped, never queued). Keys and mouse
    events are only collected here and applied by the main loop (take_keys / take_mouse_events), so all
    zone and tracker state is still changed on the main thread alone. OpenCV on Windows needs a window
    created, shown and pumped by one thread, so everything GUI happens in _run.
    """

    QUIT_KEYS = (ord('q'), ord('Q'), 27)

    def __init__(self, window_name: str, size: Tuple[int, int] = (1024, 576)):
        self.window_name = window_name
        self.size = size
        self._lock = threading.Lock()
        self._frame: Optional[np.ndarray] = None
        self._keys: "queue.SimpleQueue[int]" = queue.SimpleQueue()
        self._mouse: "queue.SimpleQueue[Tuple[int, int, int, int]]" = queue.SimpleQueue()
        self.quit_event = threading.Event()
        self.stop_event = threading.Event()
        self._ready = threading.Event()
        self.thread = threading.Thread(target=self._run, name="display-window", daemon=True)
        self.thread.start()
        self._ready.wait(5.0)

    def _on_mouse(self, event, x, y, flags, param) -> None:
        self._mouse.put((int(event), int(x), int(y), int(flags)))

    def _run(self) -> None:
        try:
            cv2.namedWindow(self.window_name, cv2.WINDOW_NORMAL)
            cv2.resizeWindow(self.window_name, int(self.size[0]), int(self.size[1]))
            cv2.setMouseCallback(self.window_name, self._on_mouse)
        finally:
            self._ready.set()
        try:
            while not self.stop_event.is_set():
                with self._lock:
                    frame, self._frame = self._frame, None
                if frame is not None:
                    cv2.imshow(self.window_name, frame)
                    key = cv2.waitKey(1) & 0xFF
                else:
                    key = cv2.waitKey(10) & 0xFF  # keep pumping events: no "Not Responding"
                if key == 255:
                    continue
                if key in self.QUIT_KEYS:
                    self.quit_event.set()
                else:
                    self._keys.put(key)
        finally:
            try:
                cv2.destroyWindow(self.window_name)
            except Exception:
                pass

    def show(self, frame: np.ndarray) -> None:
        """Hands over a finished frame. The caller must not draw on it afterwards."""
        with self._lock:
            self._frame = frame

    def take_keys(self) -> List[int]:
        keys = []
        while True:
            try:
                keys.append(self._keys.get_nowait())
            except queue.Empty:
                return keys

    def take_mouse_events(self) -> List[Tuple[int, int, int, int]]:
        events = []
        while True:
            try:
                events.append(self._mouse.get_nowait())
            except queue.Empty:
                return events

    def stop(self, timeout: float = 2.0) -> None:
        self.stop_event.set()
        if self.thread.is_alive() and self.thread is not threading.current_thread():
            self.thread.join(timeout)


class ThreadedRTSPReader:
    """
    Background frame grabber with TCP transport.
    Forces TCP transport for RTSP to prevent H264 macroblock decode corruption,
    and continuously drains the buffer to eliminate lag completely.
    """

    def __init__(self, source):
        self.source = int(source) if str(source).isdigit() else str(source)
        self.cap = None
        self.latest_frame = None
        self.lock = threading.Lock()
        self.stop_event = threading.Event()
        self.width = 1280
        self.height = 720
        self.is_opened = False
        self._connect()

        self.thread = threading.Thread(target=self._grab_loop, daemon=True)
        self.thread.start()

    def _connect(self):
        # Force TCP transport for RTSP (eliminates UDP packet loss & H264 decode errors)
        if isinstance(self.source, str) and self.source.startswith("rtsp://"):
            os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp"
            # Decode on the GPU's video decoder (D3D11/NVDEC) to take H.264/H.265 decoding off the CPU.
            # Falls back to software decoding if this OpenCV build or GPU can't do it.
            self.cap = None
            try:
                self.cap = cv2.VideoCapture(
                    self.source, cv2.CAP_FFMPEG,
                    [cv2.CAP_PROP_HW_ACCELERATION, cv2.VIDEO_ACCELERATION_ANY],
                )
            except Exception:
                self.cap = None
            if self.cap is not None and self.cap.isOpened():
                accel = int(self.cap.get(cv2.CAP_PROP_HW_ACCELERATION))
                print(f"[*] RTSP decode: {'GPU hardware' if accel else 'CPU software'} (accel={accel})")
            else:
                self.cap = cv2.VideoCapture(self.source, cv2.CAP_FFMPEG)
                print("[*] RTSP decode: CPU software (GPU decode unavailable)")
        else:
            self.cap = cv2.VideoCapture(self.source)
            if not self.cap.isOpened() and isinstance(self.source, int):
                self.cap = cv2.VideoCapture(self.source, cv2.CAP_DSHOW)

        if self.cap and self.cap.isOpened():
            self.cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            self.width = int(self.cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 1280
            self.height = int(self.cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 720
            self.is_opened = True

    def _grab_loop(self):
        try:
            self._grab_frames()
        finally:
            # Released here, on the only thread that reads it: releasing from another thread while
            # cap.read() is in progress can crash OpenCV/FFmpeg.
            self._release_cap()

    def _release_cap(self) -> None:
        cap, self.cap = self.cap, None
        if cap is not None:
            try:
                cap.release()
            except Exception:
                pass

    def _grab_frames(self):
        failed_count = 0
        while not self.stop_event.is_set():
            if not self.cap or not self.cap.isOpened():
                time.sleep(0.5)
                continue
            try:
                ret, frame = self.cap.read()
            except Exception:
                ret, frame = False, None
            if self.stop_event.is_set():
                break
            if not ret or frame is None:
                failed_count += 1
                # Video file loop
                if isinstance(self.source, str) and not self.source.startswith("rtsp://"):
                    try:
                        self.cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                    except Exception:
                        pass
                elif isinstance(self.source, str) and self.source.startswith("rtsp://"):
                    # Auto-reconnect after ~1.5s of consecutive dropped frames
                    if failed_count > 100:
                        failed_count = 0
                        try:
                            self.cap.release()
                        except Exception:
                            pass
                        time.sleep(0.3)
                        self._connect()
                time.sleep(0.01)
                continue
            failed_count = 0
            with self.lock:
                self.latest_frame = frame

    def read_latest(self) -> Tuple[bool, Optional[np.ndarray]]:
        with self.lock:
            if self.latest_frame is not None:
                # Hand over frame reference directly (cap.read allocates a new ndarray for every frame)
                f = self.latest_frame
                self.latest_frame = None
                return True, f
            return False, None

    def release(self, timeout: float = 3.0):
        """Stops the grab thread; it releases the capture itself on its way out. A read stuck on a dead
        RTSP stream can outlast `timeout`; the (daemon) thread then releases it when the read returns."""
        self.stop_event.set()
        if self.thread.is_alive() and self.thread is not threading.current_thread():
            self.thread.join(timeout)
        if self.thread.is_alive():
            print("[!] Camera reader still finishing a read; it will close the stream when that returns.")


# ---------------------------------------------------------------------------
# SCRFD Neural Face Detector (InsightFace - High Accuracy & Small Faces)
# ---------------------------------------------------------------------------
class SCRFDDetector:
    """
    High-accuracy InsightFace SCRFD face detector running natively on NVIDIA GPU.
    Uses PyTorch CUDA on cuda:0 (10ms inference) with ONNX Runtime & OpenCV DNN fallbacks.
    """

    def __init__(self, model_path: str = "models/scrfd_10g_bnkps.onnx", conf_thresh: float = 0.35, nms_thresh: float = 0.40):
        import torch
        self.conf_thresh = conf_thresh
        self.nms_thresh = nms_thresh
        self._feat_stride_fpn = [8, 16, 32]
        self._num_anchors = 2
        self.use_torch = False
        self.use_ort = False
        self.device = "cuda:0" if torch.cuda.is_available() else "cpu"

        # Check for Native PyTorch GPU Model (.pt)
        resolved_path = get_resource_path(model_path)
        if resolved_path.endswith(".pt") and os.path.exists(resolved_path) and torch.cuda.is_available():
            try:
                self.torch_model = torch.load(resolved_path, weights_only=False).to(self.device).eval()
                self.use_torch = True
                self.engine_name = f"GPU ({self.device.upper()})"
                print(f"[+] SCRFD Neural Face Detector loaded natively on {self.engine_name}!")
                return
            except Exception as e:
                self.use_torch = False

        # Resolve ONNX file
        resolved_onnx = resolved_path if resolved_path.endswith(".onnx") else resolved_path.replace(".pt", ".onnx")
        if not os.path.exists(resolved_onnx):
            for cand in ["models/scrfd_10g_bnkps.onnx", "models/scrfd_2.5g_bnkps.onnx"]:
                r_cand = get_resource_path(cand)
                if os.path.exists(r_cand):
                    resolved_onnx = r_cand
                    break
        try:
            import onnxruntime as ort
            providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
            available = ort.get_available_providers()
            active = [p for p in providers if p in available]
            self.session = ort.InferenceSession(resolved_onnx, providers=active)
            self.input_name = self.session.get_inputs()[0].name
            self.out_names = [o.name for o in self.session.get_outputs()]
            self.use_ort = True
            self.engine_name = "GPU (CUDA)" if "CUDAExecutionProvider" in self.session.get_providers() else "CPU (ORT)"
            print(f"[+] SCRFD 10G loaded via ONNX Runtime on {self.engine_name} ({os.path.basename(resolved_onnx)})!")
            return
        except Exception:
            self.use_ort = False

        # Fallback to OpenCV DNN
        self.net = cv2.dnn.readNet(resolved_onnx)
        self.out_names = self.net.getUnconnectedOutLayersNames()
        self.engine_name = "CPU (DNN)"
        print("[+] SCRFD loaded via OpenCV DNN engine.")

    def detect(self, img: np.ndarray, input_size=(640, 640)) -> List[dict]:
        import torch
        im_ratio = float(img.shape[0]) / img.shape[1]
        model_ratio = float(input_size[1]) / input_size[0]
        if im_ratio > model_ratio:
            new_height = input_size[1]
            new_width = int(new_height / im_ratio)
        else:
            new_width = input_size[0]
            new_height = int(new_width * im_ratio)
        det_scale = float(new_height) / img.shape[0]
        resized_img = cv2.resize(img, (new_width, new_height))
        det_img = np.zeros((input_size[1], input_size[0], 3), dtype=np.uint8)
        det_img[:new_height, :new_width, :] = resized_img

        if self.use_torch:
            tensor = torch.from_numpy(det_img).to(self.device).permute(2, 0, 1).unsqueeze(0).float()
            tensor = (tensor - 127.5) / 128.0
            with torch.no_grad():
                net_outs_torch = self.torch_model(tensor)
            net_outs = [o.detach().cpu().numpy() for o in net_outs_torch]
        elif self.use_ort:
            blob = cv2.dnn.blobFromImage(det_img, 1.0 / 128.0, input_size, (127.5, 127.5, 127.5), swapRB=True)
            net_outs = self.session.run(self.out_names, {self.input_name: blob})
        else:
            blob = cv2.dnn.blobFromImage(det_img, 1.0 / 128.0, input_size, (127.5, 127.5, 127.5), swapRB=True)
            self.net.setInput(blob)
            net_outs = self.net.forward(self.out_names)

        stride_outs = {}
        for out in net_outs:
            dim = out.shape[1]
            n_rows = out.shape[0]
            stride = None
            for s in self._feat_stride_fpn:
                expected_n = (input_size[1] // s) * (input_size[0] // s) * self._num_anchors
                if n_rows == expected_n:
                    stride = s
                    break
            if stride not in stride_outs:
                stride_outs[stride] = {}
            if dim == 1:
                stride_outs[stride]["score"] = out
            elif dim == 4:
                stride_outs[stride]["bbox"] = out
            elif dim == 10:
                stride_outs[stride]["kps"] = out

        scores_list, bboxes_list, kpss_list = [], [], []
        for stride in self._feat_stride_fpn:
            s_dict = stride_outs.get(stride)
            if not s_dict or "score" not in s_dict or "bbox" not in s_dict:
                continue
            scores = s_dict["score"]
            bboxes = s_dict["bbox"]
            kpss = s_dict.get("kps")

            feat_h = input_size[1] // stride
            feat_w = input_size[0] // stride
            grid_y, grid_x = np.mgrid[:feat_h, :feat_w]
            grid_x = grid_x.reshape(-1) * stride
            grid_y = grid_y.reshape(-1) * stride
            anchor_centers = np.stack([grid_x, grid_y], axis=-1)
            anchor_centers = np.repeat(anchor_centers, self._num_anchors, axis=0)

            pos_inds = np.where(scores >= self.conf_thresh)[0]
            if len(pos_inds) == 0:
                continue

            pos_scores = scores[pos_inds]
            pos_bboxes = bboxes[pos_inds]
            pos_anchors = anchor_centers[pos_inds]

            x1 = (pos_anchors[:, 0] - pos_bboxes[:, 0] * stride) / det_scale
            y1 = (pos_anchors[:, 1] - pos_bboxes[:, 1] * stride) / det_scale
            x2 = (pos_anchors[:, 0] + pos_bboxes[:, 2] * stride) / det_scale
            y2 = (pos_anchors[:, 1] + pos_bboxes[:, 3] * stride) / det_scale
            decoded_boxes = np.stack([x1, y1, x2 - x1, y2 - y1], axis=-1)

            scores_list.append(pos_scores.ravel())
            bboxes_list.append(decoded_boxes)

            if kpss is not None:
                pos_kpss = kpss[pos_inds]
                decoded_kps = np.zeros((len(pos_inds), 5, 2), dtype=np.float32)
                for i in range(5):
                    decoded_kps[:, i, 0] = (pos_anchors[:, 0] + pos_kpss[:, 2 * i] * stride) / det_scale
                    decoded_kps[:, i, 1] = (pos_anchors[:, 1] + pos_kpss[:, 2 * i + 1] * stride) / det_scale
                kpss_list.append(decoded_kps)

        if len(scores_list) == 0:
            return []

        all_scores = np.concatenate(scores_list, axis=0)
        all_bboxes = np.concatenate(bboxes_list, axis=0)
        all_kpss = np.concatenate(kpss_list, axis=0) if kpss_list else None

        indices = cv2.dnn.NMSBoxes(
            bboxes=all_bboxes.tolist(),
            scores=all_scores.tolist(),
            score_threshold=self.conf_thresh,
            nms_threshold=self.nms_thresh,
        )

        results = []
        for idx in indices:
            i = idx if isinstance(idx, (int, np.integer)) else idx[0]
            bx, by, bw, bh = all_bboxes[i]
            conf = float(all_scores[i])
            landmarks = [(int(pt[0]), int(pt[1])) for pt in all_kpss[i]] if all_kpss is not None else []
            results.append({
                "box": (float(bx), float(by), float(bw), float(bh)),
                "conf": conf,
                "landmarks": landmarks,
                "center": (float(bx + bw / 2.0), float(by + bh / 2.0)),
                "matched": False,
            })
        return results


# ---------------------------------------------------------------------------
# YuNet Deep Learning Neural Face Detector (OpenCV Model Zoo)
# ---------------------------------------------------------------------------
def load_yunet_face_detector(model_path: str = "face_detection_yunet_2023mar.onnx", score_threshold: float = 0.35):
    """Loads OpenCV YuNet deep learning face detector (auto-downloads if missing)."""
    resolved = get_resource_path(model_path)
    if not os.path.exists(resolved):
        url = "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"
        print(f"[*] Downloading YuNet neural face model from {url}...")
        try:
            urllib.request.urlretrieve(url, resolved)
            print("[+] YuNet face detector model downloaded successfully!")
        except Exception as e:
            print(f"[!] Warning: Failed to download YuNet face model: {e}")
            return None

    try:
        detector = cv2.FaceDetectorYN_create(
            resolved,
            "",
            (320, 320),
            score_threshold=score_threshold,
            nms_threshold=0.3,
            top_k=5000,
        )
        return detector
    except Exception as e:
        print(f"[!] Warning: Could not initialize YuNet face detector: {e}")
        return None


def load_face_detector(face_model_path: str, face_confidence: float):
    """Loads SCRFD (InsightFace) or YuNet based on model configuration."""
    model_name = os.path.basename(face_model_path).lower()
    if "scrfd" in model_name:
        try:
            print(f"[*] Loading InsightFace SCRFD Neural Face Detector: {face_model_path}...")
            detector = SCRFDDetector(face_model_path, conf_thresh=face_confidence)
            print("[+] InsightFace SCRFD Face Detector loaded successfully!")
            return ("scrfd", detector)
        except Exception as e:
            print(f"[!] Warning: Could not initialize SCRFD: {e}, falling back to YuNet.")
    print(f"[*] Loading YuNet Neural Face Detector: {face_model_path}...")
    detector = load_yunet_face_detector(face_model_path, score_threshold=face_confidence)
    if detector is not None:
        print("[+] YuNet Neural Face Detector loaded successfully!")
        return ("yunet", detector)
    return (None, None)


def is_valid_facial_geometry(landmarks: List[Tuple[int, int]], min_eye_dist: float = 7.0) -> bool:
    """
    Validates that 5 facial landmarks form a physically valid human face.
    Strictly filters out bags, backpacks, cushions, clothing textures, and reflections.
    Landmarks order: [left_eye, right_eye, nose, left_mouth, right_mouth].
    """
    if not landmarks or len(landmarks) < 5:
        return False
    lx, ly = landmarks[0]
    rx, ry = landmarks[1]
    nx, ny = landmarks[2]
    mx1, my1 = landmarks[3]
    mx2, my2 = landmarks[4]

    # 1. Eye-to-eye distance check
    eye_dist = math.hypot(rx - lx, ry - ly)
    if eye_dist < min_eye_dist:
        return False

    # 2. Eye horizontal alignment (eyes cannot be stacked vertically like bag folds)
    eye_dx = abs(rx - lx)
    eye_dy = abs(ry - ly)
    if eye_dx < eye_dy * 1.15:
        return False

    # 3. Nose position: below eyes, above mouth
    avg_eye_y = (ly + ry) * 0.5
    avg_mouth_y = (my1 + my2) * 0.5
    if ny <= avg_eye_y - 2.0 or ny >= avg_mouth_y + 4.0:
        return False

    # 4. Nose horizontal centering: between left and right eyes (with modest margin)
    min_eye_x = min(lx, rx) - eye_dist * 0.45
    max_eye_x = max(lx, rx) + eye_dist * 0.45
    if not (min_eye_x <= nx <= max_eye_x):
        return False

    # 5. Mouth span below eyes
    if avg_mouth_y <= avg_eye_y + 3.0:
        return False

    return True


def compute_face_photo_quality(
    face_crop: Optional[np.ndarray],
    face_conf: float = 0.90,
    landmarks: Optional[List[Tuple[int, int]]] = None,
) -> float:
    """
    Evaluates composite photo capture quality (0.0 to 1.0) across:
    1. Sharpness / Blur (Laplacian variance)
    2. Resolution / Size (Area in pixels)
    3. Head Pose / Frontality (Eye alignment and nose centering)
    4. Illumination (Contrast and exposure avoiding silhouettes)
    5. Face detector confidence
    """
    if face_crop is None or face_crop.size == 0:
        return 0.0

    fh, fw = face_crop.shape[:2]
    if fh < 30 or fw < 30:
        return 0.05

    # 1. Resolution / Scale score (120x120 is ideal for 1080p entrance camera)
    res_score = min(1.0, float(fw * fh) / (120.0 * 120.0))

    # 2. Sharpness score via Laplacian variance
    gray = cv2.cvtColor(face_crop, cv2.COLOR_BGR2GRAY) if len(face_crop.shape) == 3 else face_crop
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    sharpness_score = min(1.0, max(0.0, lap_var / 220.0))

    # 3. Illumination score (prevent dark silhouettes from showroom glass doors)
    mean_lum = float(np.mean(gray))
    if 85.0 <= mean_lum <= 175.0:
        illum_score = 1.0
    elif mean_lum < 85.0:
        illum_score = max(0.10, mean_lum / 85.0)
    else:
        illum_score = max(0.10, (255.0 - mean_lum) / 80.0)

    # 4. Frontality / Pose score
    pose_score = 0.60
    if landmarks and len(landmarks) >= 5:
        try:
            lx, ly = landmarks[0]
            rx, ry = landmarks[1]
            eye_dx = float(rx - lx)
            eye_dy = float(ry - ly)
            angle = abs(math.degrees(math.atan2(eye_dy, eye_dx)))
            roll_score = max(0.0, 1.0 - (angle / 25.0))

            nx, ny = landmarks[2]
            eye_cx = (lx + rx) * 0.5
            eye_dist = max(1.0, float(math.hypot(eye_dx, eye_dy)))
            yaw_offset = abs(nx - eye_cx) / eye_dist
            yaw_score = max(0.0, 1.0 - (yaw_offset / 0.45))
            pose_score = roll_score * 0.40 + yaw_score * 0.60
        except Exception:
            pose_score = 0.50

    composite = (
        sharpness_score * 0.35 +
        res_score * 0.25 +
        pose_score * 0.20 +
        illum_score * 0.10 +
        min(1.0, float(face_conf)) * 0.10
    )
    return float(composite)


def enhance_visitor_portrait(crop_bgr: Optional[np.ndarray]) -> np.ndarray:
    """
    Applies CLAHE (Contrast Limited Adaptive Histogram Equalization) on luminance
    channel to lift shadows caused by bright showroom entrance backlighting.
    """
    if crop_bgr is None or crop_bgr.size == 0:
        return crop_bgr
    try:
        lab = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2LAB)
        l_chan, a_chan, b_chan = cv2.split(lab)
        clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
        l_eq = clahe.apply(l_chan)
        enhanced = cv2.cvtColor(cv2.merge([l_eq, a_chan, b_chan]), cv2.COLOR_LAB2BGR)
        return enhanced
    except Exception:
        return crop_bgr


def is_full_body_box(
    box: Optional[Tuple[float, float, float, float]],
    frame_hw: Tuple[int, int],
) -> bool:
    """Whether a person box shows the whole body: not cut by the top/bottom frame edge, standing proportions.

    Entry photos are compared with full-body exit photos, so a sharp close-up cut at the waist matches the
    same person worse than a smaller full-body frame (2026-12-14: VIS-2026-1474 and 1475 were the waist-up
    close-ups of VIS-2026-1472 and scored 0.53-0.74 against his own photos)."""
    if box is None:
        return False
    fh = int(frame_hw[0])
    if fh <= 0:
        return False
    x1, y1, x2, y2 = (float(v) for v in box)
    bw, bh = max(1.0, x2 - x1), max(1.0, y2 - y1)
    margin = fh * FULL_BODY_EDGE_MARGIN
    if y2 >= fh - margin or y1 <= margin:
        return False
    return (bw / bh) <= FULL_BODY_MAX_ASPECT


def extract_visitor_body_crop(
    clean_frame: Optional[np.ndarray],
    person_box: Tuple[float, float, float, float],
    target_w: int = 360,
    target_h: int = 480,
) -> Optional[np.ndarray]:
    """
    Extracts a high-clarity, full-body portrait crop of a showroom visitor directly
    from the clean unannotated camera frame (before any HUD bounding boxes or text are rendered).
    Preserves natural 3:4 portrait aspect ratio without distortion or hazy micro-face zooming.
    """
    if clean_frame is None or clean_frame.size == 0:
        return None
    try:
        fh, fw = clean_frame.shape[:2]
        x1, y1, x2, y2 = [int(v) for v in person_box]
        bw = max(1, x2 - x1)
        bh = max(1, y2 - y1)

        # Generous full-body portrait framing: 18% horizontal padding, 12% top padding (head/hair), 6% bottom (shoes)
        pad_x = int(bw * 0.18)
        pad_top = int(bh * 0.12)
        pad_bot = int(bh * 0.06)

        px1 = max(0, x1 - pad_x)
        py1 = max(0, y1 - pad_top)
        px2 = min(fw, x2 + pad_x)
        py2 = min(fh, y2 + pad_bot)

        crop = clean_frame[py1:py2, px1:px2]
        if crop.size == 0 or crop.shape[0] < 40 or crop.shape[1] < 20:
            return None

        # Light contrast and shadow balancing for showroom lighting
        enhanced = enhance_visitor_portrait(crop)

        # Scale proportionally to fit cleanly inside (target_w, target_h)
        ch, cw = enhanced.shape[:2]
        scale = min(target_w / max(1, cw), target_h / max(1, ch))
        new_w = max(1, int(cw * scale))
        new_h = max(1, int(ch * scale))
        interp = cv2.INTER_LANCZOS4 if scale >= 1.0 else cv2.INTER_AREA
        resized = cv2.resize(enhanced, (new_w, new_h), interpolation=interp)

        # Center on a dark neutral canvas of target_w x target_h
        canvas = np.zeros((target_h, target_w, 3), dtype=np.uint8)
        canvas[:] = (20, 24, 33)  # Dark slate backdrop (#211814 BGR)
        ox = (target_w - new_w) // 2
        oy = (target_h - new_h) // 2
        canvas[oy:oy + new_h, ox:ox + new_w] = resized
        return canvas
    except Exception:
        return None


def resolve_staff_body_box(
    face_box: Optional[Tuple[float, float, float, float]],
    preferred_box: Optional[Tuple[float, float, float, float]],
    candidate_boxes: Optional[List[Tuple[float, float, float, float]]],
    frame_shape: Tuple[int, ...],
) -> Optional[Tuple[float, float, float, float]]:
    """
    Picks the tracked body box (x1, y1, x2, y2) that actually belongs to a recognized face.

    Face-to-track association in the main loop is greedy, so a wide seated/desk box can claim a
    neighbour's face at its corner. For attendance photos we want the box the face sits in: face
    horizontally near the box centre and in the box's upper part. Falls back to a body region
    synthesized from the face when no tracked box fits.
    """
    if face_box is None:
        return preferred_box
    fx1, fy1, fx2, fy2 = [float(v) for v in face_box]
    f_w = max(1.0, fx2 - fx1)
    f_h = max(1.0, fy2 - fy1)
    fcx, fcy = (fx1 + fx2) / 2.0, (fy1 + fy2) / 2.0

    def offset(b: Tuple[float, float, float, float]) -> Optional[float]:
        x1, y1, x2, y2 = [float(v) for v in b]
        bw, bh = max(1.0, x2 - x1), max(1.0, y2 - y1)
        if bw < f_w or not (y1 - f_h <= fcy <= y1 + 0.6 * bh):
            return None
        off = abs(fcx - (x1 + x2) / 2.0) / bw
        return off if off <= 0.35 else None

    if preferred_box is not None and offset(preferred_box) is not None:
        return preferred_box
    best, best_off = None, None
    for b in candidate_boxes or []:
        off = offset(b)
        if off is not None and (best_off is None or off < best_off):
            best, best_off = b, off
    if best is not None:
        return best

    # No tracked body fits: build a head-and-torso region around the face.
    fh_img, fw_img = frame_shape[:2]
    half_w = f_w * 1.8
    return (
        max(0.0, fcx - half_w),
        max(0.0, fy1 - 0.6 * f_h),
        min(float(fw_img), fcx + half_w),
        min(float(fh_img), fy1 + 6.0 * f_h),
    )


def crop_person_box(
    clean_frame: Optional[np.ndarray],
    box: Tuple[float, float, float, float],
    min_height: int = 360,
) -> Optional[np.ndarray]:
    """Crops exactly the person's bounding box (small margin, natural aspect, no letterbox canvas)."""
    if clean_frame is None or clean_frame.size == 0:
        return None
    fh, fw = clean_frame.shape[:2]
    x1, y1, x2, y2 = [int(round(v)) for v in box]
    pad_x = int((x2 - x1) * 0.06)
    pad_y = int((y2 - y1) * 0.04)
    x1, y1 = max(0, x1 - pad_x), max(0, y1 - pad_y)
    x2, y2 = min(fw, x2 + pad_x), min(fh, y2 + pad_y)
    if x2 - x1 < 16 or y2 - y1 < 16:
        return None
    crop = clean_frame[y1:y2, x1:x2]
    ch, cw = crop.shape[:2]
    if ch < min_height:
        scale = min_height / float(ch)
        crop = cv2.resize(crop, (int(cw * scale), min_height), interpolation=cv2.INTER_CUBIC)
    return crop


def estimate_torso_appearance(
    frame: Optional[np.ndarray], person_box: Tuple[float, float, float, float]
) -> str:
    """
    Extracts central upper-body torso patch to identify clothing color tag.
    Assists showroom floor staff and reception with fast visual identification.
    Uses BodyEmbedder.estimate_clothing_appearance for unified clothing tags.
    """
    if frame is None or frame.size == 0:
        return "Casual Attire"
    try:
        x1, y1, x2, y2 = [int(v) for v in person_box]
        h = y2 - y1
        w = x2 - x1
        if h < 20 or w < 10:
            return "Casual Attire"

        crop = frame[max(0, y1):min(frame.shape[0], y2), max(0, x1):min(frame.shape[1], x2)]
        if crop.size == 0:
            return "Casual Attire"

        from app.vision.body_embedder import BodyEmbedder
        return BodyEmbedder.estimate_clothing_appearance(crop)
    except Exception:
        return "Casual Attire"


def extract_upper_torso_histogram(
    frame: Optional[np.ndarray], person_box: Tuple[float, float, float, float]
) -> Optional[np.ndarray]:
    """
    Extracts a normalized 2D HSV color histogram of the upper torso patch (20% - 58% height).
    Counter-proof: excludes legs, waist, and lower body to avoid counter-top occlusions.
    Uses salient torso extraction to eliminate doorway background and wall reflections.
    """
    if frame is None or frame.size == 0:
        return None
    try:
        x1, y1, x2, y2 = [int(v) for v in person_box]
        h = y2 - y1
        w = x2 - x1
        if h < 20 or w < 10:
            return None

        crop = frame[max(0, y1):min(frame.shape[0], y2), max(0, x1):min(frame.shape[1], x2)]
        if crop.size == 0:
            return None

        from app.vision.body_embedder import BodyEmbedder
        torso = BodyEmbedder.extract_salient_torso_patch(crop)
        if torso is None or torso.size == 0:
            ty1 = max(0, min(frame.shape[0] - 1, y1 + int(h * 0.20)))
            ty2 = max(ty1 + 5, min(frame.shape[0], y1 + int(h * 0.58)))
            tx1 = max(0, min(frame.shape[1] - 1, x1 + int(w * 0.15)))
            tx2 = max(tx1 + 5, min(frame.shape[1], x2 - int(w * 0.15)))
            torso = frame[ty1:ty2, tx1:tx2]
            if torso.size == 0:
                return None

        hsv = cv2.cvtColor(torso, cv2.COLOR_BGR2HSV)
        # 16 Hue bins, 8 Saturation bins
        hist = cv2.calcHist([hsv], [0, 1], None, [16, 8], [0, 180, 0, 256])
        cv2.normalize(hist, hist, alpha=0, beta=1, norm_type=cv2.NORM_MINMAX)
        return hist.flatten().astype(np.float32)
    except Exception:
        return None


class SpatialTemporalHandoffTracker:
    """
    Continuous Multi-Cue Spatial-Temporal & Upper-Torso Appearance Coasting Engine.
    Maintains unbroken visitor identification and waiting timers across:
    - 180-degree turnarounds (back turned to camera, no face visible)
    - Jewelry counter and display glass occlusions (upper torso is always visible)
    - ByteTrack ID flips and temporary tracking drops (up to 25s grace period)
    Zero deep-learning GPU overhead (< 0.1ms OpenCV HSV histogram correlation).
    """
    def __init__(self, max_coasting_sec: float = 25.0, match_corr_thresh: float = 0.55):
        self.max_coasting_sec = max_coasting_sec
        self.match_corr_thresh = match_corr_thresh
        # pool of coasting tracks: old_track_id -> dict
        self.coasting_tracks: Dict[int, dict] = {}
        # active track signatures: track_id -> dict
        self.active_signatures: Dict[int, dict] = {}

    def register_active_track(
        self,
        track_id: int,
        box: Tuple[float, float, float, float],
        frame: Optional[np.ndarray],
        now_ts: float,
        person_id: Optional[str] = None,
        display_id: Optional[Any] = None,
        first_seen_ts: Optional[float] = None,
        waiting_seconds: float = 0.0,
        waiting_breach: bool = False,
        zone_dwell: Optional[dict] = None,
        is_staff: bool = False,
    ) -> None:
        """Continuously updates spatial position and throttled torso histogram for active tracks."""
        # If ByteTrack re-acquired the same track_id on its own, it is no longer coasting.
        self.coasting_tracks.pop(track_id, None)
        x1, y1, x2, y2 = box
        cx = (x1 + x2) * 0.5
        feet_y = y2
        h = max(15.0, y2 - y1)

        sig = self.active_signatures.get(track_id)
        hist = None
        # Extract/update torso histogram at most once every 0.5s per track to keep CPU usage negligible
        if sig and sig.get("torso_hist") is not None and (now_ts - sig.get("hist_ts", 0.0)) < 0.50:
            hist = sig["torso_hist"]
        else:
            hist = extract_upper_torso_histogram(frame, box)

        if sig is None:
            self.active_signatures[track_id] = {
                "track_id": track_id,
                "display_id": display_id or track_id,
                "person_id": person_id,
                "first_seen_ts": first_seen_ts or now_ts,
                "last_seen_ts": now_ts,
                "last_pos": (cx, feet_y),
                "height": h,
                "torso_hist": hist,
                "hist_ts": now_ts,
                "waiting_seconds": float(waiting_seconds),
                "waiting_breach": bool(waiting_breach),
                "zone_dwell": dict(zone_dwell or {}),
                "is_staff": bool(is_staff),
            }
        else:
            sig["last_seen_ts"] = now_ts
            sig["last_pos"] = (cx, feet_y)
            sig["height"] = h
            if hist is not None:
                sig["torso_hist"] = hist
                sig["hist_ts"] = now_ts
            if person_id:
                sig["person_id"] = person_id
            if display_id is not None:
                sig["display_id"] = display_id
            if first_seen_ts is not None:
                sig["first_seen_ts"] = min(sig.get("first_seen_ts", first_seen_ts), first_seen_ts)
            # Latest value wins: waiting is a continuous streak that can reset.
            sig["waiting_seconds"] = float(waiting_seconds)
            if waiting_breach:
                sig["waiting_breach"] = True
            if zone_dwell:
                sig["zone_dwell"] = dict(zone_dwell)
            sig["is_staff"] = bool(is_staff)

    def on_track_missing(self, track_id: int, now_ts: float) -> None:
        """Called when a track is not present in the current frame; moves it to coasting pool."""
        if track_id in self.active_signatures:
            sig = self.active_signatures.pop(track_id)
            sig["coasting_start_ts"] = now_ts
            self.coasting_tracks[track_id] = sig

    def forget_track(self, track_id: Any) -> None:
        """Drop a track entirely (no coasting) so nothing can inherit its identity (e.g. static decor)."""
        self.active_signatures.pop(track_id, None)
        self.coasting_tracks.pop(track_id, None)

    def purge_expired(self, now_ts: float) -> None:
        """Purge coasting tracks exceeding max_coasting_sec."""
        expired = [
            tid for tid, sig in self.coasting_tracks.items()
            if (now_ts - sig.get("coasting_start_ts", now_ts)) > self.max_coasting_sec
        ]
        for tid in expired:
            self.coasting_tracks.pop(tid, None)

    def find_handoff_match(
        self,
        new_track_id: int,
        box: Tuple[float, float, float, float],
        frame: Optional[np.ndarray],
        now_ts: float,
        frame_shape: Tuple[int, int],
        is_staff: bool = False,
        other_tracks: Optional[Dict[int, Tuple[float, float, float, float]]] = None,
        newborn_ids: Optional[Set[int]] = None,
    ) -> Optional[dict]:
        """
        Evaluates whether a new track matches a recently lost track using
        Spatial-Temporal walking speed gating + Upper-Torso HSV histogram correlation.

        Ambiguity guard: `other_tracks` are all currently visible tracks and `newborn_ids` the ones that
        appeared this frame. A coasting candidate is skipped when another visible track could equally be
        that person (a competing new track within reach, or an established lookalike within 1 m); a missed
        handoff only costs a fresh identity, a wrong one swaps two people's IDs.
        """
        self.purge_expired(now_ts)
        if not self.coasting_tracks:
            return None

        x1, y1, x2, y2 = box
        ncx = (x1 + x2) * 0.5
        n_feet_y = y2
        nh = max(15.0, y2 - y1)
        new_hist = extract_upper_torso_histogram(frame, box)

        best_match_tid = None
        best_match_score = -1.0
        best_match_data = None

        for old_tid, sig in list(self.coasting_tracks.items()):
            # Never hand off a visitor track to a staff member or vice-versa
            if sig.get("is_staff", False) != is_staff:
                continue

            dt = max(0.01, now_ts - sig.get("coasting_start_ts", now_ts))
            if dt > self.max_coasting_sec:
                continue

            ocx, o_feet_y = sig["last_pos"]
            oh = sig["height"]

            # Height consistency check (should be within 35% height ratio)
            if abs(nh - oh) / max(nh, oh) > 0.35:
                continue

            # Perspective distance calculation based on human height scaling
            avg_h = (nh + oh) * 0.5
            px_per_m = max(1.0, avg_h / 1.70)
            dx = ncx - ocx
            dy = n_feet_y - o_feet_y
            dist_m = math.hypot(dx, dy) / px_per_m

            # Max allowed human travel distance: base radius (1.5m) + max walking speed (1.8m/s * dt)
            max_allowed_dist_m = max(1.5, 1.8 * dt)
            if dist_m > max_allowed_dist_m:
                continue

            # Upper-Torso HSV Histogram correlation
            old_hist = sig.get("torso_hist")
            color_corr = 0.50
            if new_hist is not None and old_hist is not None:
                try:
                    color_corr = float(cv2.compareHist(new_hist, old_hist, cv2.HISTCMP_CORREL))
                except Exception:
                    color_corr = 0.50

            # If both torso histograms exist, require minimum color correlation
            if (new_hist is not None and old_hist is not None) and color_corr < self.match_corr_thresh:
                continue

            # Ambiguity guard: is another visible track a plausible continuation of this person too?
            ambiguous_with = None
            for other_id, ob in (other_tracks or {}).items():
                if other_id == new_track_id:
                    continue
                o_h = max(15.0, ob[3] - ob[1])
                if abs(o_h - oh) / max(o_h, oh) > 0.35:
                    continue
                o_dist_m = math.hypot((ob[0] + ob[2]) * 0.5 - ocx, ob[3] - o_feet_y) / max(1.0, (o_h + oh) * 0.5 / 1.70)
                if newborn_ids and other_id in newborn_ids:
                    if o_dist_m <= max_allowed_dist_m:
                        ambiguous_with = other_id
                        break
                elif o_dist_m <= 1.0:
                    o_hist = extract_upper_torso_histogram(frame, ob)
                    if o_hist is None or old_hist is None:
                        continue
                    try:
                        if float(cv2.compareHist(o_hist, old_hist, cv2.HISTCMP_CORREL)) >= self.match_corr_thresh:
                            ambiguous_with = other_id
                            break
                    except Exception:
                        pass
            if ambiguous_with is not None:
                print(f"[*] Handoff skipped: track #{new_track_id} vs coasting #{old_tid} is ambiguous "
                      f"(track #{ambiguous_with} is an equally plausible match).")
                continue

            # Proximity score (closer in distance and time yields higher score)
            prox_score = max(0.0, 1.0 - (dist_m / max_allowed_dist_m))
            combined_score = 0.65 * max(0.0, color_corr) + 0.35 * prox_score

            if combined_score > best_match_score:
                best_match_score = combined_score
                best_match_tid = old_tid
                best_match_data = sig
                best_match_meta = (dt, color_corr, dist_m)

        if best_match_data is not None and best_match_score >= 0.52:
            matched = self.coasting_tracks.pop(best_match_tid)
            matched["handoff_dt"] = best_match_meta[0]
            matched["handoff_color_corr"] = best_match_meta[1]
            matched["handoff_dist_m"] = best_match_meta[2]
            return matched

        return None


def transfer_track_handoff_state(
    old_id: int,
    new_id: int,
    matched_cand: dict,
    current_box: Tuple[float, float, float, float],
    now_ts: float,
    is_entrance: bool,
    track_start_times: Dict[int, float],
    track_display_aliases: Dict[int, Any],
    pending_line_crossings: Dict[int, dict],
    confirmed_visitor_tracks: Set[int],
    notified_track_ids: Set[int],
    track_best_snapshots: Dict[int, Dict[str, Any]],
    zone_manager: Any,
    visitor_zone_tracker: Any,
    identity_manager: Any,
) -> Optional[str]:
    """Transfer entry status, timers, snapshots, and safe identity across a ByteTrack ID flip.

    Returns the transferred `person_id` (or None if biometric/flicker verification withheld it).
    """
    track_start_times[new_id] = float(matched_cand.get("first_seen_ts", now_ts))
    track_display_aliases[new_id] = matched_cand.get("display_id", matched_cand["track_id"])

    # Preserve pending/confirmed entry status across ID flips so the new track keeps tracking.
    if old_id in pending_line_crossings:
        pending_entry = pending_line_crossings.pop(old_id)
        pending_entry["box"] = current_box
        pending_line_crossings[new_id] = pending_entry

    if old_id in confirmed_visitor_tracks:
        confirmed_visitor_tracks.discard(old_id)
        confirmed_visitor_tracks.add(new_id)

    if old_id in zone_manager.counted_attendance_ids:
        zone_manager.counted_attendance_ids.discard(old_id)
        zone_manager.counted_attendance_ids.add(new_id)

    if old_id in notified_track_ids:
        notified_track_ids.discard(old_id)
        notified_track_ids.add(new_id)

    if old_id in track_best_snapshots and new_id not in track_best_snapshots:
        track_best_snapshots[new_id] = track_best_snapshots.pop(old_id)

    m_pid = matched_cand.get("person_id")
    if m_pid:
        transferred = False
        if not is_entrance:
            transferred = True
        else:
            # On entrance cameras, guard against linking unrelated people crossing paths:
            # allow either biometric face confirmation or a tight ByteTrack flicker (<2s, <=0.8m, strong torso match).
            track_emb = None
            if hasattr(identity_manager, "track_embeddings"):
                track_emb = identity_manager.track_embeddings.get(str(new_id))
                if track_emb is None:
                    track_emb = identity_manager.track_embeddings.get(new_id)
            if track_emb is not None and getattr(identity_manager, "vector_store", None):
                v_pid, v_sim = identity_manager.vector_store.find_best_visitor_match(
                    track_emb, similarity_threshold=0.65
                )
                if v_pid == m_pid and v_sim >= 0.65:
                    transferred = True
            if not transferred:
                dt = float(matched_cand.get("handoff_dt", 99.0))
                corr = float(matched_cand.get("handoff_color_corr", 0.0))
                dist_m = float(matched_cand.get("handoff_dist_m", 99.0))
                if dt <= 2.0 and corr >= 0.75 and dist_m <= 0.8:
                    transferred = True

        if transferred:
            identity_manager.associate_identity(str(new_id), m_pid)
            zone_manager.set_identity(new_id, m_pid)
            visitor_zone_tracker.link_track_pid(new_id, m_pid)
        else:
            m_pid = None

    old_tid_str, new_tid_str = str(old_id), str(new_id)
    if old_tid_str in visitor_zone_tracker.sessions and new_tid_str not in visitor_zone_tracker.sessions:
        sess = visitor_zone_tracker.sessions.pop(old_tid_str)
        sess["track_id"] = new_id
        sess["last_seen_ts"] = now_ts
        if m_pid:
            sess["person_id"] = m_pid
        visitor_zone_tracker.sessions[new_tid_str] = sess
        if old_tid_str in visitor_zone_tracker.last_sync_times:
            visitor_zone_tracker.last_sync_times[new_tid_str] = visitor_zone_tracker.last_sync_times.pop(old_tid_str)
    else:
        cand_max_dwell = max(0.0, now_ts - track_start_times[new_id])
        w_inherited = min(float(matched_cand.get("waiting_seconds", 0.0)), cand_max_dwell)
        br_inherited = bool(
            matched_cand.get("waiting_breach", False)
            and cand_max_dwell >= visitor_zone_tracker.waiting_cutoff_seconds
        )
        if w_inherited > 0.0 or br_inherited:
            if new_tid_str not in visitor_zone_tracker.sessions:
                visitor_zone_tracker.sessions[new_tid_str] = {
                    "track_id": new_id,
                    "person_id": m_pid,
                    "first_seen_ts": track_start_times[new_id],
                    "last_seen_ts": now_ts,
                    "current_zone": "Main Showroom",
                    "zone_dwell": dict(matched_cand.get("zone_dwell", {"Main Showroom": 0.0})),
                    "last_log_ts": now_ts,
                    "waiting_seconds": w_inherited,
                    "is_waiting": visitor_zone_tracker.tracks_waiting,
                    "waiting_breach": br_inherited,
                }
            else:
                sess = visitor_zone_tracker.sessions[new_tid_str]
                sess["waiting_seconds"] = max(sess.get("waiting_seconds", 0.0), w_inherited)
                sess["waiting_breach"] = sess.get("waiting_breach", False) or br_inherited

    return m_pid


class StaticDecorTracker:
    """
    Learns "people" that never move -- posters, standees, mannequins, people on a TV -- and marks
    them as static decor so they are dropped from the visitor/staff pipeline.

    Fully dynamic (no configured boxes): a track becomes static decor once BOTH its raw detector box
    and the pixels inside it stay unchanged for `static_seconds`. A real seated person breathes,
    turns their head or moves a hand, which changes the pixels even when the smoothed box is frozen.
    Any later movement inside the box re-activates the track immediately.

    Learned decor regions are remembered, so when the tracker re-issues a new ID for the same poster
    it is recognised as decor straight away instead of waiting another `static_seconds`. With a
    `state_path` the regions are persisted per camera, so after a detector restart the poster is
    matched on its very first frame (pixels must still match; a lighting change just re-learns).
    """

    SIG_W, SIG_H = 32, 64

    def __init__(
        self,
        static_seconds: float = 35.0,
        sample_interval: float = 0.5,
        pixel_delta: int = 28,
        motion_frac: float = 0.03,
        box_shift_ratio: float = 0.06,
        box_scale_ratio: float = 0.12,
        region_iou: float = 0.60,
        region_ttl: float = 7 * 24 * 3600.0,
        inherit_ttl: float = 30.0,
        state_path: Optional[str] = None,
        max_regions: int = 24,
    ):
        self.static_seconds = float(static_seconds)
        self.sample_interval = sample_interval
        self.pixel_delta = pixel_delta
        self.motion_frac = motion_frac
        self.box_shift_ratio = box_shift_ratio
        self.box_scale_ratio = box_scale_ratio
        self.region_iou = region_iou
        self.region_ttl = region_ttl
        self.inherit_ttl = inherit_ttl
        self.tracks: Dict[Any, dict] = {}
        self.regions: List[dict] = []
        self.state_path = state_path
        self.max_regions = max_regions
        self._last_save_ts = 0.0
        self._load()

    @property
    def enabled(self) -> bool:
        return self.static_seconds > 0

    def _load(self) -> None:
        if not self.state_path or not os.path.exists(self.state_path):
            return
        try:
            with open(self.state_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            print(f"[*] Static Decor: reading saved decor from {self.state_path}")
            now_ts = time.time()
            for r in data.get("regions", []):
                sig = np.asarray(r["sig"], dtype=np.int16)
                if sig.size != self.SIG_W * self.SIG_H or (now_ts - float(r["last_seen"])) > self.region_ttl:
                    continue
                self.regions.append({
                    "box": tuple(float(v) for v in r["box"]),
                    "sig": sig.reshape(self.SIG_H, self.SIG_W),
                    "last_seen": float(r["last_seen"]),
                })
            if self.regions:
                print(f"[*] Static Decor: loaded {len(self.regions)} learned decor region(s) from {self.state_path}")
        except Exception as e:
            print(f"[!] Static Decor: could not load {self.state_path}: {e}")

    def _save(self, now_ts: float) -> None:
        if not self.state_path:
            return
        self._last_save_ts = now_ts
        try:
            payload = {"regions": [
                {"box": [round(float(v), 1) for v in r["box"]], "sig": r["sig"].astype(int).ravel().tolist(), "last_seen": r["last_seen"]}
                for r in self.regions
            ]}
            tmp = self.state_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
            os.replace(tmp, self.state_path)
            print(f"[*] Static Decor: saved {len(self.regions)} decor region(s) to {self.state_path}")
        except Exception as e:
            print(f"[!] Static Decor: could not save {self.state_path}: {e}")

    @staticmethod
    def _iou(a, b) -> float:
        ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
        ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
        inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
        area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
        area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
        denom = area_a + area_b - inter
        return inter / denom if denom > 0 else 0.0

    def _signature(self, frame: np.ndarray, box) -> Optional[np.ndarray]:
        fh, fw = frame.shape[:2]
        x1, y1 = max(0, int(box[0])), max(0, int(box[1]))
        x2, y2 = min(fw, int(box[2])), min(fh, int(box[3]))
        if x2 - x1 < 8 or y2 - y1 < 8:
            return None
        gray = cv2.cvtColor(frame[y1:y2, x1:x2], cv2.COLOR_BGR2GRAY)
        gray = cv2.resize(gray, (self.SIG_W, self.SIG_H), interpolation=cv2.INTER_AREA)
        gray = cv2.GaussianBlur(gray, (3, 3), 0).astype(np.int16)
        # Remove the mean so slow global lighting drift does not count as motion.
        return gray - int(gray.mean())

    def _changed(self, sig_a: Optional[np.ndarray], sig_b: Optional[np.ndarray]) -> bool:
        if sig_a is None or sig_b is None:
            return True
        return float(np.mean(np.abs(sig_a - sig_b) > self.pixel_delta)) > self.motion_frac

    def _box_moved(self, ref, box) -> bool:
        rw, rh = max(1.0, ref[2] - ref[0]), max(1.0, ref[3] - ref[1])
        bw, bh = max(1.0, box[2] - box[0]), max(1.0, box[3] - box[1])
        shift = math.hypot((box[0] + box[2] - ref[0] - ref[2]) * 0.5, (box[1] + box[3] - ref[1] - ref[3]) * 0.5)
        if shift > self.box_shift_ratio * rh:
            return True
        return abs(bw - rw) > self.box_scale_ratio * rw or abs(bh - rh) > self.box_scale_ratio * rh

    def _match_region(self, box, frame: np.ndarray) -> Optional[dict]:
        # Pixels are compared inside the region's own box, so detector jitter cannot fake a change.
        for reg in self.regions:
            if self._iou(reg["box"], box) >= self.region_iou and not self._changed(reg["sig"], self._signature(frame, reg["box"])):
                return reg
        return None

    def _mark_static(self, tid: Any, st: dict, now_ts: float, reason: str, frame: np.ndarray) -> None:
        st["static"] = True
        reg = self._match_region(st["box"], frame)
        if reg is None:
            reg = {"box": tuple(st["box"]), "sig": st["sig"], "last_seen": now_ts}
            self.regions.append(reg)
            if len(self.regions) > self.max_regions:
                self.regions.sort(key=lambda r: r["last_seen"])
                self.regions = self.regions[-self.max_regions:]
            self._save(now_ts)
        st["region"] = reg
        bx = [int(v) for v in st["box"]]
        print(f"[*] Static Decor: Track #{tid} at {bx} marked as static decor ({reason}). Excluded from visitor/staff pipeline.")

    def update(self, active_boxes: Dict[Any, tuple], frame: np.ndarray, now_ts: float, protected_ids: Set[Any]) -> Tuple[Set[Any], Set[Any]]:
        """
        Feed this frame's RAW (unsmoothed) track boxes. Returns (static_ids, newly_static_ids).
        `protected_ids` (confirmed visitors, pending crossings, recognised staff) are never marked.
        """
        static_ids: Set[Any] = set()
        newly_static: Set[Any] = set()
        if not self.enabled or frame is None:
            return static_ids, newly_static

        for tid, box in active_boxes.items():
            st = self.tracks.get(tid)
            if st is None:
                sig = self._signature(frame, box)
                if sig is None:
                    continue
                st = {"box": tuple(box), "sig": sig, "since": now_ts, "last_sample": now_ts,
                      "static": False, "region": None, "last_seen": now_ts}
                # Tracker issued a new ID for a stationary candidate: inherit its stillness timer.
                for old_tid, old in list(self.tracks.items()):
                    if old_tid in active_boxes or old["sig"] is None:
                        continue
                    if self._iou(old["box"], box) >= 0.70 and not self._changed(old["sig"], self._signature(frame, old["box"])):
                        st["since"] = old["since"]
                        self.tracks.pop(old_tid, None)
                        break
                self.tracks[tid] = st
                if tid not in protected_ids and self._match_region(box, frame) is not None:
                    self._mark_static(tid, st, now_ts, "matches learned decor region", frame)
                    newly_static.add(tid)

            st["last_seen"] = now_ts

            if tid in protected_ids:
                st.update(box=tuple(box), sig=None, since=now_ts, static=False, region=None)
                continue

            if now_ts - st["last_sample"] >= self.sample_interval:
                st["last_sample"] = now_ts
                # Compare the SAME pixels (anchor box) each sample, so box jitter on a textured
                # poster is not mistaken for motion; real box movement is caught by _box_moved.
                anchor_sig = self._signature(frame, st["box"]) if st["sig"] is not None else None
                if st["sig"] is None or anchor_sig is None or self._box_moved(st["box"], box) or self._changed(st["sig"], anchor_sig):
                    sig = self._signature(frame, box)
                    if sig is not None:
                        if st["static"]:
                            print(f"[*] Static Decor: Track #{tid} moved -> re-activated as a person.")
                        st.update(box=tuple(box), sig=sig, since=now_ts, static=False, region=None)
                        # Occluder gone and the poster is back exactly as learned -> decor again at once.
                        if self._match_region(box, frame) is not None:
                            self._mark_static(tid, st, now_ts, "matches learned decor region", frame)
                            newly_static.add(tid)
                elif not st["static"] and self.regions and self._match_region(st["box"], frame) is not None:
                    # Keep checking learned regions (not only on a track's first frame): the detector's
                    # first box after a restart / stream warm-up can be off and miss the match.
                    self._mark_static(tid, st, now_ts, "matches learned decor region", frame)
                    newly_static.add(tid)
                elif not st["static"] and (now_ts - st["since"]) >= self.static_seconds:
                    self._mark_static(tid, st, now_ts, f"no movement for {int(now_ts - st['since'])}s", frame)
                    newly_static.add(tid)

            if st["static"]:
                static_ids.add(tid)
                if st.get("region") is not None:
                    st["region"]["last_seen"] = now_ts

        for tid in list(self.tracks.keys()):
            if tid not in active_boxes and (now_ts - self.tracks[tid]["last_seen"]) > self.inherit_ttl:
                self.tracks.pop(tid, None)
        self.regions = [r for r in self.regions if (now_ts - r["last_seen"]) <= self.region_ttl]
        # Persist refreshed last_seen occasionally so in-use regions do not age out across restarts
        if static_ids and (now_ts - self._last_save_ts) > 300.0:
            self._save(now_ts)
        return static_ids, newly_static


# ---------------------------------------------------------------------------
# Main Local Detection Engine
# ---------------------------------------------------------------------------
def run_local_detector(
    source: str,
    camera_id: str,
    api_url: str,
    line_ratio: float,
    direction: str,
    confidence_thresh: float,
    model_path: str,
    headless: bool,
    show_entry_line: bool = True,
    face_scale: float = 1.05,
    face_model_path: str = "models/scrfd_2.5g_bnkps.pt",
    face_confidence: float = 0.30,
    show_head_fallback: bool = False,
    allow_standalone_faces: bool = False,
    imgsz: int = 960,
    box_smoothing: bool = True,
    smoothing_alpha: float = 0.35,
    face_persistence: int = 8,
    body_persistence: int = 26,
    max_visual_coast: int = 20,
    deadband_px: float = 6.0,
    min_feet_y: float = 0.24,
    camera_channel: str = "201",
    similarity_thresh: Optional[float] = None,
    entry_line_cfg: Optional[dict] = None,
    sections_cfg: Optional[list] = None,
    exclusion_zones: Optional[list] = None,
    tracker_name: Optional[str] = None,
    model_type: str = "auto",
    rf_detr_variant: str = "medium",
    is_entrance: bool = False,
    is_exit: bool = False,
    exit_zone_cfg: Optional[list] = None,
    camera_name: str = "Showroom Camera",
    waiting_cutoff_seconds: float = 900.0,
    static_decor_seconds: float = 35.0,
    profile_interval: float = 30.0,
    max_fps: float = 0.0,
    idle_fps: float = 0.0,
):
    print("=" * 70)
    print("  CAPERMINT SHOWROOM INTELLIGENCE - LOCAL AI EDGE DETECTOR")
    print("=" * 70)
    print(f"[*] Camera ID      : {camera_id}")
    print(f"[*] Camera Name    : {camera_name}")
    role_label = (
        "[EXIT CAMERA - Auto Employee Checkout]"
        if is_exit
        else ("[STORE ENTRANCE - Counts Walk-Ins]" if is_entrance else "[INTERIOR ZONE - Dwell Time Only]")
    )
    print(f"[*] Camera Role    : {role_label}")
    print(f"[*] Video Source   : {mask_credentials(source)}")
    print(f"[*] Backend API    : {api_url}")
    print(f"[*] Model Type     : {model_type}")
    model_label = model_path if model_path else f"Pretrained COCO ({rf_detr_variant})"
    print(f"[*] Detection Model: {model_label} (imgsz={imgsz})")
    print(f"[*] Face AI Model  : {face_model_path} (threshold: {face_confidence:.2f})")
    print(f"[*] Confidence     : {confidence_thresh:.2f}")
    from app.core.config import settings
    effective_sim_thresh = similarity_thresh if similarity_thresh is not None else settings.FACE_SIMILARITY_THRESHOLD
    effective_tracker = tracker_name or settings.TRACKER_TYPE
    print(f"[*] Biometric Sim  : {effective_sim_thresh:.2f} (ceiling calibrated)")
    print(f"[*] MOT Tracker    : {effective_tracker} (primary + RobustFallbackTracker)")
    print(f"[*] Face Box Scale : {face_scale:.2f}x (adjust live with +/-)")
    print(f"[*] Anti-Jitter    : {'ON (EMA alpha=' + str(smoothing_alpha) + ', deadband=' + str(deadband_px) + 'px)' if box_smoothing else 'OFF'}")
    print(f"[*] Face Hysteresis: {'ON (' + str(face_persistence) + ' frames buffer)' if box_smoothing else 'OFF'}")
    print(f"[*] Track Persistence: {'ON (buffer=' + str(body_persistence) + ' frames, visual coast=' + str(max_visual_coast) + ' frames / ~0.75s)' if box_smoothing else 'OFF'}")
    print(f"[*] Show Entry Line: {show_entry_line}")
    print(f"[*] Standalone Face: {allow_standalone_faces} (strict screen filtering)")
    print(f"[*] Headless Mode  : {headless}")

    # Detect compute device (NVIDIA CUDA GPU vs CPU)
    import torch
    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    device_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU"
    if torch.cuda.is_available():
        torch.backends.cudnn.benchmark = True
        try:
            # Reserve max 42% VRAM (~1.7GB on 4GB GTX 1650) to allow concurrent camera processes without OOM
            torch.cuda.set_per_process_memory_fraction(0.42, 0)
        except Exception:
            pass
    print(f"[*] Compute Device : {device.upper()} ({device_name})")

    def is_in_exclusion(bx1: float, by1: float, bx2: float, by2: float) -> bool:
        if not exclusion_zones:
            return False
        bcx = (bx1 + bx2) * 0.5
        bcy = (by1 + by2) * 0.5
        barea = max(1.0, (bx2 - bx1) * (by2 - by1))
        for ez in exclusion_zones:
            ebox = ez if isinstance(ez, (list, tuple)) else ez.get("box", [0, 0, 0, 0])
            ex1, ey1, ex2, ey2 = float(ebox[0]), float(ebox[1]), float(ebox[2]), float(ebox[3])
            if ex1 <= bcx <= ex2 and ey1 <= bcy <= ey2:
                return True
            ix1, iy1 = max(bx1, ex1), max(by1, ey1)
            ix2, iy2 = min(bx2, ex2), min(by2, ey2)
            if ix2 > ix1 and iy2 > iy1:
                iarea = (ix2 - ix1) * (iy2 - iy1)
                if (iarea / barea) > 0.25:
                    return True
        return False

    model_type_str = str(model_type or "rtmdet").lower()
    model_path_str = str(model_path or "").lower()

    if model_type_str in ("rf-detr", "rfdetr") or ("rf-detr" in model_path_str or "rfdetr" in model_path_str):
        resolved_family = "rf-detr"
    elif model_type_str in ("rtmdet", "rtm-det", "rtm_det") or "rtmdet" in model_path_str:
        resolved_family = "rtmdet"
    elif model_type_str in ("rtdetr", "rt-detr", "rt_detr") or "rtdetr" in model_path_str:
        resolved_family = "rtdetr"
    elif model_type_str in ("yolo",) or "yolo" in model_path_str:
        resolved_family = "yolo"
    else:
        resolved_family = "rtmdet"

    custom_detector = None
    model = None

    if resolved_family == "rtmdet":
        resolved_model = get_resource_path(model_path) if model_path else None
        if not resolved_model or not os.path.exists(resolved_model):
            for cand in [
                model_path,
                os.path.join("models", model_path) if model_path else None,
                "models/rtmdet-m-person.onnx",
                "models/rtmdet-s-coco.onnx",
                "rtmdet-m-person.onnx",
            ]:
                if cand and os.path.exists(cand):
                    resolved_model = cand
                    break
            if not resolved_model:
                resolved_model = "models/rtmdet-m-person.onnx"

        print(f"[*] Loading OpenMMLab RTMDet model: {resolved_model} on {device.upper()}...")
        from app.vision.detector import create_detector
        custom_detector = create_detector(
            model_type="rtmdet",
            model_path=resolved_model,
            confidence_threshold=confidence_thresh,
            device=device,
        )
        _ = custom_detector.model
        print(f"[+] RTMDet model loaded successfully on {device_name}!")

    elif resolved_family == "rf-detr":
        custom_weights = get_resource_path(model_path) if (model_path and os.path.exists(model_path) and "yolo" not in os.path.basename(model_path).lower()) else None
        print(f"[*] Loading Roboflow RF-DETR model ({rf_detr_variant}) on {device.upper()}...")
        from app.vision.detector import create_detector
        custom_detector = create_detector(
            model_type="rf-detr",
            model_path=custom_weights,
            rf_detr_variant=rf_detr_variant,
            confidence_threshold=confidence_thresh,
            device=device,
        )
        _ = custom_detector.model
        print(f"[+] RF-DETR model loaded successfully on {device_name}!")

    elif resolved_family == "rtdetr":
        resolved_model = get_resource_path(model_path) if model_path else "models/rtdetr-l.pt"
        if not os.path.exists(resolved_model) and os.path.exists("models/rtdetr-l.pt"):
            resolved_model = "models/rtdetr-l.pt"
        print(f"[*] Loading Ultralytics RT-DETR model: {resolved_model} on {device.upper()}...")
        from app.vision.detector import create_detector
        custom_detector = create_detector(
            model_type="rtdetr",
            model_path=resolved_model,
            confidence_threshold=confidence_thresh,
            device=device,
        )
        _ = custom_detector.model
        print(f"[+] RT-DETR model loaded successfully on {device_name}!")

    else:
        # Resolve YOLO model weights file
        resolved_model = get_resource_path(model_path) if model_path else None
        if not resolved_model or not os.path.exists(resolved_model):
            if model_path and os.path.exists(os.path.join("models", model_path)):
                resolved_model = os.path.join("models", model_path)
            elif os.path.exists("models/yolo26m.pt"):
                resolved_model = "models/yolo26m.pt"
            elif os.path.exists("models/yolo26s.pt"):
                resolved_model = "models/yolo26s.pt"
            elif os.path.exists("models/yolo11s.pt"):
                resolved_model = "models/yolo11s.pt"
            elif os.path.exists("models/yolo11n.pt"):
                resolved_model = "models/yolo11n.pt"
            elif os.path.exists("models/yolo11m.pt"):
                resolved_model = "models/yolo11m.pt"
            else:
                resolved_model = model_path or "models/yolo26m.pt"

        print(f"[*] Loading YOLO model: {resolved_model} on {device.upper()}...")
        from ultralytics import YOLO

        model = YOLO(resolved_model, task="detect")
        if str(resolved_model).lower().endswith(".pt"):
            model.to(device)
        # Exported formats (.engine TensorRT, .onnx) are bound to their device at load; .to() raises on them.
        print(f"[+] YOLO model loaded successfully on {device_name}!")

    # Load Face Detector (SCRFD or YuNet)
    face_detector_type, face_detector = load_face_detector(face_model_path, face_confidence)
    if face_detector is None:
        print("[!] Running with adaptive anatomical head estimation only.")

    # Open Video Source with Threaded TCP Reader
    print(f"[*] Connecting to video feed with zero-latency TCP stream reader...")
    reader = ThreadedRTSPReader(source)

    # Wait up to 3 seconds for initial frame
    t_wait = time.time()
    while not reader.is_opened and time.time() - t_wait < 3.0:
        time.sleep(0.1)

    if not reader.is_opened:
        print(f"\n[!] Error: Unable to open video source: {mask_credentials(source)}")
        if str(source).isdigit():
            print("    -> No physical or virtual webcam was detected at index " + str(source) + ".")
            print("    -> To use a CCTV stream, pass your RTSP URL with --source \"rtsp://...\"")
            print("    -> Or pass a video file path with --source \"path/to/video.mp4\"")
        sys.exit(1)

    width = reader.width
    height = reader.height
    line_y = int(height * line_ratio)

    # GPU budget. All camera processes share one GPU whose throughput is fixed (~25 frames/s in total
    # for yolo26s@1024 + SCRFD on a GTX 1650, see scripts/bench_gpu_pipeline.py), so every frame one
    # camera processes is taken from the others. max_fps caps this camera's processing rate (e.g. an
    # interior camera that only measures dwell time); idle_fps applies only while the camera has no
    # person and no lost track, and the full rate resumes on the next frame with a detection.
    # 0 = unlimited (original behaviour). The camera stream itself is still drained at full rate.
    max_fps = max(0.0, float(max_fps or 0.0))
    idle_fps = max(0.0, float(idle_fps or 0.0))
    if max_fps > 0 and idle_fps > 0:
        idle_fps = min(idle_fps, max_fps)
    # Track memory (frame counts) is kept constant in seconds by TrackMemoryScaler using the measured
    # processing rate, which already reflects a max_fps cap. idle_fps needs no handling: it only engages
    # once every track has expired, and idle gaps are not fed to the scaler.
    track_memory = TrackMemoryScaler(
        face_persistence=face_persistence,
        body_persistence=body_persistence,
        max_visual_coast=max_visual_coast,
    )
    print(f"[*] Track Memory   : time-based at {TRACK_MEMORY_REFERENCE_FPS:g} fps reference ({track_memory.describe()})")
    if max_fps > 0 or idle_fps > 0:
        print(
            f"[*] GPU Budget     : max {max_fps:g} fps" if max_fps > 0 else "[*] GPU Budget     : max unlimited",
            f"| idle {idle_fps:g} fps" if idle_fps > 0 else "| idle off",
        )

    tracker = LocalTracker(max_disappeared=body_persistence, max_distance=120.0)
    smoother = TrackSmoother(
        alpha=smoothing_alpha,
        deadband_px=deadband_px,
        face_persistence=face_persistence,
        body_persistence=body_persistence,
        max_visual_coast=max_visual_coast,
        enabled=box_smoothing,
    )
    zone_manager = ZoneManager(
        config_path="camera_config.json",
        camera_channel=camera_channel,
        entry_line_cfg=entry_line_cfg,
        sections_cfg=sections_cfg,
        frame_width=width,
        frame_height=height,
        line_y_ratio=line_ratio,
        direction=direction,
        api_url=api_url,
        is_entrance=is_entrance,
        is_exit=is_exit,
        exit_zone_cfg=exit_zone_cfg,
    )
    employee_dept_tracker = EmployeeDepartmentTracker(log_interval=10.0, exit_debounce=2.0)
    zone_manager.dept_tracker = employee_dept_tracker
    cross_cam_tracker = CrossCameraTracker()
    handoff_tracker = SpatialTemporalHandoffTracker(max_coasting_sec=25.0, match_corr_thresh=0.55)
    sync_client = DashboardSyncClient(
        base_url=api_url,
        camera_id=camera_id,
        camera_name=camera_name,
        is_entrance=is_entrance,
    )
    waiting_cutoff_sec = float(waiting_cutoff_seconds or 900.0)
    # Entry/exit cameras only record Inside / Left; waiting is judged by floor cameras.
    has_entry_line = isinstance(entry_line_cfg, dict) and bool(entry_line_cfg.get("enabled", True))
    is_door_camera = bool(is_entrance or is_exit or has_entry_line)
    visitor_zone_tracker = VisitorZoneTracker(
        sync_client=sync_client,
        sync_interval=4.0,
        waiting_cutoff_seconds=waiting_cutoff_sec,
        tracks_waiting=not is_door_camera,
    )
    if is_door_camera:
        print("[WAITING] Door camera: waiting time is not tracked here (floor cameras handle it).")
    zone_manager.visitor_tracker = visitor_zone_tracker

    # Face Embedding & Identity Recovery System (ArcFace + pgvector + 14-Day Retention)
    from app.vision.body_embedder import BodyEmbedder
    from app.vision.face_embedder import FaceEmbedder
    from app.vision.vector_store import PgVectorStoreManager
    from app.vision.identity_tracker import IdentityRecoveryManager
    from app.vision.employee_recognizer import EmployeeRecognitionManager

    try:
        edge_body_embedder = BodyEmbedder()
    except Exception as e_be:
        print(f"[!] Warning: Could not initialize edge BodyEmbedder: {e_be}")
        edge_body_embedder = None

    # Open database session if PostgreSQL is running locally
    db_session = None
    try:
        from app.db.session import SessionLocal
        db_session = SessionLocal()
    except Exception as e:
        print(f"[!] Warning: Could not create direct DB session in detector: {e}")

    from app.core.config import settings
    face_embedder = FaceEmbedder(
        min_size=settings.FACE_MIN_SIZE,
        min_confidence=min(face_confidence, settings.FACE_MIN_CONFIDENCE),
        blur_threshold=settings.FACE_BLUR_THRESHOLD,
    )
    sim_thresh = similarity_thresh if similarity_thresh is not None else settings.FACE_SIMILARITY_THRESHOLD
    # Employee recognition keeps sim_thresh (0.32) for high recall against enrolled staff
    # Visitor re-identification uses the calibrated ArcFace bar (0.65). It was 0.55, and some stored CCTV
    # faces score 0.6+ against strangers: on 2026-12-14 the edge labelled 49 different tracks VIS-2026-1388.
    visitor_sim_thresh = float(settings.FACE_SIMILARITY_THRESHOLD)
    visitor_vector_store = PgVectorStoreManager(db=db_session, similarity_threshold=visitor_sim_thresh, only_today=True)
    employee_vector_store = PgVectorStoreManager(db=db_session, similarity_threshold=sim_thresh)
    identity_manager = IdentityRecoveryManager(
        embedder=face_embedder,
        vector_store=visitor_vector_store,
        similarity_threshold=visitor_sim_thresh,
        max_attempts=5,
        cooldown_frames=6,
    )
    visitor_zone_tracker.identity_manager = identity_manager

    def on_visitor_registered_callback(t_id_str: str, p_id_str: str):
        try:
            tid_val = int(t_id_str) if t_id_str.isdigit() else None
        except Exception:
            tid_val = None
        identity_manager.associate_identity(t_id_str, p_id_str)
        if tid_val is not None:
            zone_manager.set_identity(tid_val, p_id_str)
            visitor_zone_tracker.link_track_pid(tid_val, p_id_str)
            if tid_val in track_best_snapshots:
                track_best_snapshots[tid_val]["person_id"] = p_id_str
        # Register immediately in cross-camera state so interior cameras track this visitor
        # even if they already stepped out of the entrance camera's narrow field of view.
        if p_id_str and not str(p_id_str).startswith("PID_"):
            start_ts = track_start_times.get(tid_val, time.time()) if tid_val is not None else time.time()
            cross_cam_tracker.get_or_register_visitor(
                person_id=p_id_str,
                local_track_id=tid_val if tid_val is not None else 0,
                local_start_ts=start_ts,
                camera_channel=camera_channel,
                now_ts=time.time(),
            )

    sync_client.on_visitor_registered = on_visitor_registered_callback
    employee_recognizer = EmployeeRecognitionManager(
        embedder=face_embedder,
        vector_store=employee_vector_store,
        similarity_threshold=sim_thresh,
        min_confirm_frames=settings.EMPLOYEE_MIN_CONFIRM_FRAMES,
        vote_window=settings.EMPLOYEE_VOTE_WINDOW,
    )

    # Cooldown buffer for employee check-in and check-out punches (punch at most once per 5 mins per staff)
    punched_employee_ids: Dict[str, float] = {}
    checked_out_employee_ids: Dict[str, float] = {}
    presence_employee_ids: Dict[str, float] = {}
    # Tracks that crossed the entry line while labelled staff only by position: their CHECK_IN is
    # held back until a face match on that same track confirms who it is.
    withheld_staff_crossings: Set[str] = set()

    def _capture_employee_snapshot(
        clean_frame: Optional[np.ndarray],
        box: Optional[Tuple[float, float, float, float]],
        face_box: Optional[Tuple[float, float, float, float]] = None,
    ) -> Optional[PendingJpeg]:
        """Crops the employee's body box for a punch; the sync worker JPEG-encodes it."""
        if clean_frame is None or clean_frame.size == 0:
            return None
        try:
            if face_box is not None:
                try:
                    candidates = list(tracked_objects.values())
                except NameError:
                    candidates = []
                box = resolve_staff_body_box(face_box, box, candidates, clean_frame.shape)
            crop = crop_person_box(clean_frame, box) if box is not None else None
            if crop is None:
                # No usable person box (e.g. track just switched IDs): keep a scene snapshot
                # rather than recording the punch with no image at all.
                fh, fw = clean_frame.shape[:2]
                scale = min(1.0, 960.0 / max(fw, 1))
                crop = cv2.resize(clean_frame, (int(fw * scale), int(fh * scale))) if scale < 1.0 else clean_frame
            if crop is None or crop.size == 0:
                return None
            return PendingJpeg(crop, quality=90)
        except Exception as e:
            print(f"[!] Employee snapshot capture error: {e}")
            return None

    def record_staff_face_punch(
        emp_id: str,
        emp_conf: float,
        now_ts: float,
        box: Optional[Tuple[float, float, float, float]] = None,
        face_box: Optional[Tuple[float, float, float, float]] = None,
        crossed_entry_line: bool = False,
        track_id: Any = None,
    ) -> None:
        """
        Records an attendance event for a recognized employee (cooldown 300 s per event kind):
          - exit camera or inside the drawn exit box -> CHECK_OUT (never a CHECK_IN)
          - entry-line crossing        -> CHECK_IN (attendance starts only here)
          - any other sighting         -> PRESENCE (last-seen only; never a new entry or MISSING exit)
        The backend's state guard additionally turns a CHECK_IN while already checked in into PRESENCE.

        When track_id is given, the track's employee label must come from a face match: a label
        inherited from position (spatial anchor) is a guess, and at a doorway it lands on whoever
        walks through next. Such punches are skipped (an entry crossing is remembered and punched
        once the face confirms the same track).
        """
        if track_id is not None and not employee_recognizer.is_track_face_verified(str(track_id)):
            if crossed_entry_line:
                withheld_staff_crossings.add(str(track_id))
            print(f"[*] Staff punch for {emp_id} on Track #{track_id} withheld: label not face-verified.")
            return
        exit_camera = bool(getattr(zone_manager, "is_exit", is_exit))
        in_exit_box = box is not None and zone_manager.is_box_in_exit_zone(box)
        effective_is_exit = exit_camera or in_exit_box
        if effective_is_exit:
            event_type, cooldown_map = "CHECK_OUT", checked_out_employee_ids
        elif crossed_entry_line:
            event_type, cooldown_map = "CHECK_IN", punched_employee_ids
        else:
            event_type, cooldown_map = "PRESENCE", presence_employee_ids
        last_punch = cooldown_map.get(emp_id, 0.0)
        if (now_ts - last_punch) <= 300.0:
            return
        cooldown_map[emp_id] = now_ts
        # PRESENCE carries a photo too: the backend keeps it only for the first sighting of a day
        # with no entry-line crossing (shown to the owner as "Entry not captured").
        b64_snap = _capture_employee_snapshot(get_clean_frame(), box, face_box)
        snap_desc = "x".join(str(d) for d in b64_snap.image.shape[:2]) if (b64_snap is not None and b64_snap.image is not None) else "none"
        print(f"[*] Staff Punch {emp_id} ({event_type}): box={box is not None}, face={face_box is not None}, snap={snap_desc}")
        # HTTP only (retried + spilled to disk while the backend is down). Writing the same punch
        # directly to the DB as well raced the HTTP copy: both passed the backend's state guard and
        # one exit became two CHECK_OUTs (the second shown as a "MISSING -> exit" segment).
        sync_client.send_employee_punch_event(
            emp_id, event_type=event_type, confidence=emp_conf, snapshot_base64=b64_snap
        )
        if effective_is_exit:
            emp_label = employee_names.get(emp_id, emp_id)
            where = "exit camera" if exit_camera else "exit box"
            print(f"[<-- STAFF EXIT] Staff member {emp_label} ({emp_id}) auto-checked out on {where} (conf: {emp_conf:.2f})")

    def track_in_exit_area(track_id: Any) -> bool:
        """True on an exit camera, or when the track's box is inside the drawn exit box.
        Sent with /visitors/detect so the backend never turns such a sighting into a CHECK_IN."""
        if bool(getattr(zone_manager, "is_exit", is_exit)):
            return True
        try:
            t_box = tracked_objects.get(int(track_id))
        except (NameError, TypeError, ValueError):
            return False
        return t_box is not None and zone_manager.is_box_in_exit_zone(t_box)

    sync_client.exit_area_checker = track_in_exit_area
    track_last_recognition_attempt: Dict[str, float] = {}
    announced_staff_tracks: Set[int] = set()
    notified_track_ids: Set[int] = set()
    notified_visitor_pids: Dict[str, float] = {}
    track_best_snapshots: Dict[int, Dict[str, Any]] = {}
    track_sla_snapshots_sent: Set[Any] = set()

    # Preload registered employees and names into recognizer
    employee_names: Dict[str, str] = {}
    if db_session:
        try:
            from app.repositories.employee_repo import EmployeeRepository
            emp_repo = EmployeeRepository(db_session)
            active_embs = emp_repo.get_all_active_embeddings()
            loaded = employee_recognizer.load_active_employees(active_embs)
            active_emps = emp_repo.list_employees(is_active=True)
            for ae in active_emps:
                employee_names[ae.employee_id] = ae.name
            print(f"[+] Biometric Pipeline: Loaded {loaded} registered employee face embeddings into index.")

            from app.repositories.person_identity_repo import PersonIdentityRepository
            vis_repo = PersonIdentityRepository(db_session)
            active_vis = vis_repo.get_active_embeddings(only_today=True)
            visitor_vector_store.rebuild_from_records(active_vis)
            print(f"[+] Biometric Pipeline: Loaded {len(active_vis)} active visitor face embeddings into index.")
        except Exception as e:
            print(f"[!] Warning: Could not load biometric embeddings from database: {e}")

    window_name = f"Capermint Edge AI Detector - Cam {camera_channel}"
    # The window lives on its own thread; mouse events and keys come back here to be applied.
    display: Optional[DisplayWindow] = None if headless else DisplayWindow(window_name, (1024, 576))

    def _apply_gui_mouse() -> None:
        if display is not None:
            for m_event, m_x, m_y, m_flags in display.take_mouse_events():
                zone_manager.handle_mouse(m_event, m_x, m_y, m_flags, None)

    frame_counter = 0
    fps = 0.0
    fps_timer = time.time()
    last_heartbeat_time = time.time()
    # Employee / visitor face galleries are re-read from the DB every 15 s off the main thread
    biometric_reloader: Optional[BiometricIndexReloader] = None
    if db_session:
        from app.db.session import SessionLocal as _ReloadSessionFactory
        biometric_reloader = BiometricIndexReloader(session_factory=_ReloadSessionFactory, interval_s=15.0)
    show_hud = True
    track_start_times: Dict[int, float] = {}
    track_last_seen: Dict[int, float] = {}
    track_display_aliases: Dict[int, Any] = {}
    seated_staff_tracks: Dict[str, dict] = {}
    staff_spatial_anchors: Dict[str, dict] = {}
    bytetrack_empty_streak = 0
    pending_line_crossings: Dict[int, dict] = {}
    confirmed_visitor_tracks: Set[int] = set()
    confirmed_staff_crossings: Set[int] = set()
    # Track id -> time it last crossed out as a visitor (same-track re-entry, SAME_TRACK_REENTRY_WINDOW_S)
    recent_track_exits: Dict[int, float] = {}
    # Posters / standees / mannequins: tracks with zero movement for static_decor_seconds (0 disables)
    static_decor_tracker = StaticDecorTracker(
        static_seconds=static_decor_seconds,
        state_path=os.path.join(os.path.dirname(os.path.abspath(__file__)), f".static_decor_{camera_channel}.json"),
    )
    if static_decor_tracker.enabled:
        print(f"[*] Static Decor Filter: ON (track unchanged for {static_decor_seconds:.0f}s -> static decor)")
        print(f"[*] Static Decor memory file: {static_decor_tracker.state_path} ({'found' if os.path.exists(static_decor_tracker.state_path) else 'none yet'})")

    # Resolve primary tracker configuration (ByteTrack or BoT-SORT)
    chosen_tracker = tracker_name or settings.TRACKER_TYPE
    if not chosen_tracker.endswith(".yaml"):
        chosen_tracker = f"{chosen_tracker}.yaml"

    tracker_config = os.path.join(os.path.dirname(os.path.abspath(__file__)), chosen_tracker)
    if not os.path.exists(tracker_config):
        tracker_config = os.path.join(os.getcwd(), chosen_tracker)
    if not os.path.exists(tracker_config):
        tracker_config = chosen_tracker

    print("\n[+] Edge Video Processor running. Press 'q' or 'ESC' in the window to quit.\n")

    profiler = LoopStageProfiler(
        label=f"cam {camera_channel}",
        interval_s=profile_interval,
        log_path=os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs", f"stage_timing_{camera_channel}.jsonl"),
    )
    if profiler.enabled:
        print(f"[*] Stage timing  : every {profile_interval:.0f}s -> logs/stage_timing_{camera_channel}.jsonl")

    last_process_ts = 0.0
    last_config_check_ts = time.time()
    # Time the scene became empty (no person, no lost track, no pending entry), None while anyone is tracked
    idle_since: Optional[float] = None
    IDLE_GRACE_S = 1.0
    prev_frame_ts: Optional[float] = None

    def _primary_tracker_has_tracks() -> bool:
        trk_list = getattr(getattr(model, "predictor", None), "trackers", None) if model is not None else None
        return bool(trk_list) and any(t.tracked_stracks or t.lost_stracks for t in trk_list)

    try:
        while True:
            # GPU budget throttle (no-op unless max_fps / idle_fps is set). Waiting here, before taking
            # the frame, means the frame processed is the newest one rather than one held while sleeping.
            target_fps = max_fps
            if idle_fps > 0 and idle_since is not None and (time.time() - idle_since) >= IDLE_GRACE_S:
                target_fps = idle_fps
            if target_fps > 0:
                wait_s = last_process_ts + (1.0 / target_fps) - time.perf_counter()
                if wait_s > 0:
                    # The window thread keeps the GUI responsive; apply any drawing done meanwhile.
                    _apply_gui_mouse()
                    if display is not None and display.quit_event.is_set():
                        break
                    time.sleep(min(wait_s, 0.05))
                    continue

            ret, frame = reader.read_latest()
            if not ret or frame is None:
                _apply_gui_mouse()
                if display is not None and display.quit_event.is_set():
                    break
                time.sleep(0.01)
                continue

            profiler.begin()
            last_process_ts = time.perf_counter()
            # Tracking rate for time-based track memory: only intervals while someone is tracked (the
            # previous frame was not idle), so idle throttling never shrinks the memory.
            if prev_frame_ts is not None and idle_since is None:
                track_memory.observe_frame_interval(last_process_ts - prev_frame_ts)
            prev_frame_ts = last_process_ts
            frame_counter += 1

            # Immediate clean frame copy BEFORE any annotations, bounding boxes, or HUD text
            clean_frame = frame.copy()

            def get_clean_frame() -> np.ndarray:
                return clean_frame

            # Periodic memory compaction every 150 frames (~5-6s) to prevent Windows heap fragmentation
            if frame_counter % 150 == 0:
                import gc
                gc.collect(1)
                try:
                    import torch
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                except Exception:
                    pass

            # Check for dynamic dashboard updates to camera_config.json every 3 s (time-based, so a
            # throttled camera picks up dashboard edits as quickly as a full-rate one)
            if time.time() - last_config_check_ts >= 3.0:
                last_config_check_ts = time.time()
                zone_manager.check_and_reload_config()

            # Apply visitor IDs the backend returned since the last frame. The sync worker only queues
            # them; the tracking state they update is touched on this thread alone.
            sync_client.drain_registrations()
            # Mouse drawing from the window thread (entry line, zone boxes, toolbar clicks).
            _apply_gui_mouse()

            # Calculate FPS every 15 frames
            if frame_counter % 15 == 0:
                elapsed = time.time() - fps_timer
                if elapsed > 0:
                    fps = 15.0 / elapsed
                fps_timer = time.time()

            h, w = frame.shape[:2]
            profiler.mark("prep")

            # YOLO tracking (class 0 = person) with ByteTrack primary & LocalTracker controlled fallback
            tracked_objects: Dict[int, Tuple[float, float, float, float]] = {}
            detections: List[Tuple[float, float, float, float]] = []
            unmatched_boxes: List[Tuple[float, float, float, float]] = []
            bytetrack_failed = False

            is_cadence_skip = False
            if custom_detector is not None:
                bytetrack_failed = True
                # 2-Frame Detection Cadence: Run RTMDet neural inference on alternate frames
                # or immediately if there are currently no tracked persons.
                run_detector_now = (frame_counter % 2 == 0) or (len(tracker.objects) == 0)
                if run_detector_now:
                    try:
                        res_dets = custom_detector.detect(frame)
                        for d in res_dets:
                            x1, y1, x2, y2 = d.box
                            bw = x2 - x1
                            bh = y2 - y1
                            if bw < 14 or bh < 18 or (bh / max(1.0, bw)) < 0.60 or (y2 / max(1.0, h)) < min_feet_y or is_in_exclusion(x1, y1, x2, y2):
                                continue
                            detections.append((x1, y1, x2, y2))
                            unmatched_boxes.append((x1, y1, x2, y2))
                    except Exception:
                        pass
                else:
                    is_cadence_skip = True
            else:
                try:
                    with torch.inference_mode():
                        results = model.track(
                            source=frame,
                            classes=[0],
                            conf=confidence_thresh,
                            imgsz=imgsz,
                            persist=True,
                            tracker=tracker_config,
                            verbose=False,
                        )
                    if results and len(results) > 0 and results[0].boxes is not None:
                        for box in results[0].boxes:
                            x1, y1, x2, y2 = box.xyxy[0].tolist()
                            bw = x2 - x1
                            bh = y2 - y1
                            if bw < 14 or bh < 18 or (bh / max(1.0, bw)) < 0.60 or (y2 / max(1.0, h)) < min_feet_y or is_in_exclusion(x1, y1, x2, y2):
                                continue
                            detections.append((x1, y1, x2, y2))
                            if box.id is not None:
                                try:
                                    track_id = int(box.id[0].item())
                                    tracked_objects[track_id] = (x1, y1, x2, y2)
                                except Exception:
                                    unmatched_boxes.append((x1, y1, x2, y2))
                            else:
                                unmatched_boxes.append((x1, y1, x2, y2))
                except Exception:
                    bytetrack_failed = True
                    try:
                        with torch.inference_mode():
                            results = model.predict(
                                source=frame,
                                classes=[0],
                                conf=confidence_thresh,
                                imgsz=imgsz,
                                verbose=False,
                            )
                        if results and len(results) > 0 and results[0].boxes is not None:
                            for box in results[0].boxes:
                                x1, y1, x2, y2 = box.xyxy[0].tolist()
                                bw = x2 - x1
                                bh = y2 - y1
                                if bw < 14 or bh < 18 or (bh / max(1.0, bw)) < 0.60 or (y2 / max(1.0, h)) < min_feet_y or is_in_exclusion(x1, y1, x2, y2):
                                    continue
                                detections.append((x1, y1, x2, y2))
                                unmatched_boxes.append((x1, y1, x2, y2))
                    except Exception:
                        pass

            profiler.mark("detect_track")

            # Keep track memory constant in seconds at this camera's measured rate.
            trk_list = getattr(getattr(model, "predictor", None), "trackers", None) if model is not None else None
            rescaled = track_memory.maybe_rescale(time.time())
            if rescaled:
                track_memory.apply_local(tracker, smoother)
            if trk_list:
                track_memory.apply_primary(trk_list)
            if rescaled:
                primary_base = getattr(getattr(trk_list[0], "args", None), "track_buffer", None) if trk_list else None
                print(f"[*] Track memory rescaled for {track_memory.measured_fps():.1f} fps "
                      f"(x{track_memory.scale:.2f}): {track_memory.describe(primary_base)}")

            # Controlled fallback & unmatched detection handling
            if bytetrack_failed:
                if is_cadence_skip:
                    # On cadence-skipped frames: project active tracks forward along velocity in 0.02ms!
                    tracked_objects = tracker.coast_tracks()
                elif detections:
                    # Active detection frame: update tracker positions and re-estimate velocity
                    tracked_objects = tracker.update(detections, frame=frame)
                else:
                    tracked_objects = tracker.update([], frame=frame)
            else:
                # Primary tracker (ByteTrack or BoT-SORT) is active
                if tracked_objects:
                    bytetrack_empty_streak = 0
                    # Handle unmatched detections without mixing IDs or creating duplicate identities
                    if unmatched_boxes:
                        # 1. Filter out duplicate / overlapping detections of already tracked persons
                        novel_unmatched = []
                        for ubox in unmatched_boxes:
                            is_dup = any(
                                smoother._compute_iou(ubox, tbox) > 0.45 for tbox in tracked_objects.values()
                            )
                            if not is_dup:
                                novel_unmatched.append(ubox)

                        # 2. Re-associate valid unmatched detections to recently lost tracks in persistence buffer
                        if novel_unmatched:
                            recovered = smoother.recover_missing_tracks(novel_unmatched)
                            tracked_objects.update(recovered)

                            # 3. Associate any remaining novel detections via RobustFallbackTracker
                            still_unmatched = [
                                ubox for ubox in novel_unmatched
                                if not any(smoother._compute_iou(ubox, tb) > 0.40 for tb in tracked_objects.values())
                            ]
                            if still_unmatched:
                                fb = tracker.update(still_unmatched, frame=frame)
                                for fid, fbox in fb.items():
                                    if not any(smoother._compute_iou(fbox, tb) > 0.40 for tb in tracked_objects.values()):
                                        tracked_objects[fid] = fbox

                    # Keep RobustFallbackTracker state synchronized with primary tracks (learning velocities and appearances)
                    tracker.sync_active_tracks(tracked_objects, frame=frame)

                elif detections:
                    # Primary tracker returned no tracks despite detections present in the frame
                    # 1. Recover recently lost tracks from smoother persistence buffer
                    recovered = smoother.recover_missing_tracks(unmatched_boxes)
                    if recovered:
                        tracked_objects.update(recovered)

                    # 2. Immediately track remaining detections via RobustFallbackTracker (no 5-frame silence gap!)
                    remaining_dets = [
                        b for b in detections
                        if not any(smoother._compute_iou(b, tb) > 0.40 for tb in tracked_objects.values())
                    ]
                    if remaining_dets:
                        fb = tracker.update(remaining_dets, frame=frame)
                        for fid, fbox in fb.items():
                            if not any(smoother._compute_iou(fbox, tb) > 0.40 for tb in tracked_objects.values()):
                                tracked_objects[fid] = fbox

                    bytetrack_empty_streak = 0
                    tracker.sync_active_tracks(tracked_objects, frame=frame)
                else:
                    # No detections in this frame
                    bytetrack_empty_streak = 0
                    tracker.update([], frame=frame)

            # Suppress duplicate overlapping person tracks (filters out duplicate boxes on the same seated person)
            if len(tracked_objects) > 1:
                deduped_tracked = {}
                sorted_tracks = sorted(tracked_objects.items(), key=lambda it: (it[1][2]-it[1][0])*(it[1][3]-it[1][1]), reverse=True)
                suppressed_tids = set()
                for i, (tid1, box1) in enumerate(sorted_tracks):
                    if tid1 in suppressed_tids:
                        continue
                    deduped_tracked[tid1] = box1
                    for j in range(i + 1, len(sorted_tracks)):
                        tid2, box2 = sorted_tracks[j]
                        if tid2 in suppressed_tids:
                            continue
                        if smoother._compute_iou(box1, box2) > 0.40:
                            suppressed_tids.add(tid2)
                tracked_objects = deduped_tracked

            # Filter out any tracks violating min_feet_y, abnormal aspect ratio, or located inside exclusion zones (e.g. ceiling lamp, wall decor, edge slivers)
            if tracked_objects:
                tracked_objects = {
                    tid: box for tid, box in tracked_objects.items()
                    if (box[3] / max(1.0, h)) >= min_feet_y
                    and ((box[3] - box[1]) / max(1.0, box[2] - box[0])) >= 0.60
                    and not is_in_exclusion(box[0], box[1], box[2], box[3])
                }

            # Raw boxes (pre-smoothing) feed the static-decor check: the smoother's deadband freezes
            # boxes of seated people, so only raw boxes + pixels can tell a person from a poster.
            raw_track_boxes = dict(tracked_objects)

            # Apply Anti-Jitter Smoothing & Deadband to Person Bounding Boxes
            tracked_objects = smoother.smooth_body_boxes(tracked_objects, frame_shape=(w, h))

            # Static decor (posters, standees, mannequins): drop tracks that never move from the pipeline
            if static_decor_tracker.enabled and tracked_objects:
                decor_protected = set(confirmed_visitor_tracks) | set(pending_line_crossings.keys()) | set(confirmed_staff_crossings)
                decor_protected |= {tid for tid in tracked_objects if employee_recognizer.is_track_employee(str(tid))}
                # Confirmed visitors seen via cross-camera identity (interior cameras confirm visitors this
                # way, not by a line crossing). Same test as is_confirmed_visitor below. A bare local
                # "PID_xxxx" face cluster is NOT protection: a poster's face gets one too.
                for tid in tracked_objects:
                    d_pid = identity_manager.get_person_id(str(tid))
                    if d_pid and cross_cam_tracker.has_active_visitor(d_pid):
                        decor_protected.add(tid)
                decor_input = {tid: raw_track_boxes.get(tid, box) for tid, box in tracked_objects.items()}
                decor_ids, newly_decor = static_decor_tracker.update(
                    decor_input, clean_frame, time.time(), decor_protected
                )
                for tid in newly_decor:
                    # Wipe per-track state so no real person can inherit the decor's ID/timer via handoff
                    handoff_tracker.forget_track(tid)
                    track_start_times.pop(tid, None)
                    track_last_seen.pop(tid, None)
                    track_display_aliases.pop(tid, None)
                    identity_manager.forget_track(str(tid))
                    visitor_zone_tracker.forget_track(tid)
                    track_best_snapshots.pop(tid, None)
                    notified_track_ids.discard(tid)
                    recent_track_exits.pop(tid, None)
                if decor_ids:
                    tracked_objects = {tid: box for tid, box in tracked_objects.items() if tid not in decor_ids}

            # Record track timestamps for on-screen live dwell timer & multi-cue spatial-temporal recovery
            now_ts = time.time()
            newborn_ids = {tid for tid in tracked_objects if tid not in track_start_times}
            for obj_id, (bx1, by1, bx2, by2) in tracked_objects.items():
                if obj_id not in track_start_times:
                    # Check if this new track matches a recently coasting track via Spatial-Temporal & Torso Color Handoff
                    is_staff_candidate = employee_recognizer.is_track_employee(str(obj_id))
                    # A track that first appears OUTSIDE the entry line is a fresh entrant: it cannot be a
                    # visitor who is already inside, so it must never inherit their ID/session.
                    spawned_outside = (
                        is_entrance
                        and zone_manager.is_outside_entry_line(((bx1 + bx2) * 0.5, by2)) is True
                    )
                    matched_cand = None if spawned_outside else handoff_tracker.find_handoff_match(
                        new_track_id=obj_id,
                        box=(bx1, by1, bx2, by2),
                        frame=frame,
                        now_ts=now_ts,
                        frame_shape=(w, h),
                        is_staff=is_staff_candidate,
                        other_tracks=tracked_objects,
                        newborn_ids=newborn_ids,
                    )
                    if matched_cand:
                        old_tid = matched_cand["track_id"]
                        m_pid = transfer_track_handoff_state(
                            old_id=old_tid,
                            new_id=obj_id,
                            matched_cand=matched_cand,
                            current_box=(bx1, by1, bx2, by2),
                            now_ts=now_ts,
                            is_entrance=is_entrance,
                            track_start_times=track_start_times,
                            track_display_aliases=track_display_aliases,
                            pending_line_crossings=pending_line_crossings,
                            confirmed_visitor_tracks=confirmed_visitor_tracks,
                            notified_track_ids=notified_track_ids,
                            track_best_snapshots=track_best_snapshots,
                            zone_manager=zone_manager,
                            visitor_zone_tracker=visitor_zone_tracker,
                            identity_manager=identity_manager,
                        )
                        disp_name = m_pid or f"#{track_display_aliases[obj_id]}"
                        print(f"[*] Seamless Multi-Cue Handoff: Track #{obj_id} reconnected to active visitor {disp_name} (Timer & Waiting unbroken!)")
                    else:
                        track_start_times[obj_id] = now_ts
                track_last_seen[obj_id] = now_ts

            # Expire track timers and release employee locks when tracks disappear (> 25s for biometrics across pauses, > 30s for full cleanup)
            for old_id in list(track_start_times.keys()):
                if old_id not in tracked_objects:
                    handoff_tracker.on_track_missing(old_id, now_ts)
                inactive_sec = now_ts - track_last_seen.get(old_id, 0.0)
                if inactive_sec > 25.0:
                    employee_recognizer.on_track_lost(str(old_id))
                    withheld_staff_crossings.discard(str(old_id))
                    visitor_zone_tracker.on_visitor_lost(old_id, now_ts)
                if inactive_sec > 30.0:
                    track_start_times.pop(old_id, None)
                    track_last_seen.pop(old_id, None)
                    track_display_aliases.pop(old_id, None)
                    # Forget (not just on_track_lost): the tracker can hand this number to someone else later.
                    identity_manager.forget_track(str(old_id))
                    visitor_zone_tracker.forget_track(old_id)
                    notified_track_ids.discard(old_id)
                    track_best_snapshots.pop(old_id, None)
                    recent_track_exits.pop(old_id, None)
                    track_sla_snapshots_sent.discard(old_id)
                    track_sla_snapshots_sent.discard(f"track_{old_id}")
                    track_last_recognition_attempt.pop(str(old_id), None)
                    employee_dept_tracker.unconfirmed_tracks.pop(str(old_id), None)
                    confirmed_visitor_tracks.discard(old_id)
                    confirmed_staff_crossings.discard(old_id)
                    pending_line_crossings.pop(old_id, None)

            if idle_fps > 0:
                scene_empty = (
                    not tracked_objects
                    and not pending_line_crossings
                    and len(tracker.objects) == 0
                    and len(smoother.body_boxes) == 0
                    and not _primary_tracker_has_tracks()
                )
                if not scene_empty:
                    idle_since = None
                elif idle_since is None:
                    idle_since = time.time()

            profiler.mark("track_post")

            # Evaluate Dynamic Entry Line Crossing & Multi-Zone Section Visits
            new_attendance, new_sections, new_exits = zone_manager.process(tracked_objects)
            for crossed_id in new_attendance:
                # 1. If this track is already recognized as a showroom employee:
                if employee_recognizer.is_track_employee(str(crossed_id)) or crossed_id in confirmed_staff_crossings:
                    emp_id = employee_recognizer.get_employee_id(str(crossed_id))
                    emp_label = employee_names.get(emp_id, emp_id) if emp_id else "Staff"
                    zone_manager.mark_employee_crossing(crossed_id)
                    confirmed_staff_crossings.add(crossed_id)
                    print(f"[*] Staff member {emp_label} (#{crossed_id}, EMP: {emp_id}) crossed Entry Line! Excluded from visitor footfall.")
                    if emp_id:
                        record_staff_face_punch(
                            emp_id, 0.95, now_ts, box=tracked_objects.get(crossed_id),
                            crossed_entry_line=True, track_id=crossed_id,
                        )
                else:
                    # Enqueue for identity resolution & minimum dwell confirmation
                    if crossed_id not in pending_line_crossings and crossed_id not in confirmed_visitor_tracks:
                        c_box = tracked_objects.get(crossed_id)
                        c_crop = extract_visitor_body_crop(get_clean_frame(), c_box) if c_box is not None else None
                        pending_line_crossings[crossed_id] = {
                            "crossed_ts": now_ts,
                            "box": c_box,
                            "crossing_crop": c_crop,
                        }

            for exit_id in new_exits:
                # Case 1: Showroom Employee crossing the entry line backwards -> NOT a check-out.
                # Staff check-out happens only on an exit camera or inside the drawn exit box
                # (record_staff_face_punch / the exit-zone loop below). Just keep staff out of
                # the visitor-departure path.
                if employee_recognizer.is_track_employee(str(exit_id)) or exit_id in confirmed_staff_crossings:
                    emp_id = employee_recognizer.get_employee_id(str(exit_id))
                    log_exit_debug({"stage": "edge_reverse_crossing", "track": exit_id, "branch": "staff_reverse_crossing_ignored", "employee": emp_id})
                    continue

                # Case 2: Exited within ENTRY_CONFIRM_SECONDS bounce window -> cancel immediately (entry & exit not logged)
                if exit_id in pending_line_crossings:
                    pending_age = now_ts - pending_line_crossings[exit_id].get("crossed_ts", now_ts)
                    pending_line_crossings.pop(exit_id, None)
                    zone_manager.counted_attendance_ids.discard(exit_id)
                    # No backend delete here: visitor records are only minted after ENTRY_CONFIRM_SECONDS
                    # (detect is gated on confirmed_visitor_tracks), so a pending bounce never owns a record.
                    # Any person_id resolved for this track is an EXISTING visitor re-identified by face,
                    # and deleting it would wipe that visitor's record, tags and photos.
                    print(f"[*] Track #{exit_id} entered and stepped back out within {ENTRY_CONFIRM_SECONDS:.1f}s. Cancelled (entry not logged).")
                    log_exit_debug({
                        "stage": "edge_reverse_crossing", "track": exit_id, "branch": "bounce_cancelled_pending_entry",
                        "pending_age_s": round(pending_age, 1),
                    })
                    continue

                # Case 3: Visitor departure across entrance line
                was_confirmed_track = exit_id in confirmed_visitor_tracks
                confirmed_visitor_tracks.discard(exit_id)
                if is_entrance:
                    recent_track_exits[exit_id] = now_ts
                if getattr(zone_manager, "visitor_tracker", None) and is_entrance:
                    exit_box = tracked_objects.get(exit_id)
                    exit_img = None
                    if exit_box is not None:
                        exit_img = extract_visitor_body_crop(get_clean_frame(), exit_box)
                    log_exit_debug({
                        "stage": "edge_reverse_crossing", "track": exit_id, "branch": "visitor_departure",
                        "same_track_as_entry": was_confirmed_track,
                        "has_session": str(exit_id) in zone_manager.visitor_tracker.sessions,
                        "active_sessions": len(zone_manager.visitor_tracker.sessions),
                        "exit_crop": None if exit_img is None else list(exit_img.shape[:2]),
                    })
                    zone_manager.visitor_tracker.record_visitor_exit(
                        exit_id, now_ts, exit_image=exit_img, same_track_as_entry=was_confirmed_track
                    )
                else:
                    log_exit_debug({"stage": "edge_reverse_crossing", "track": exit_id, "branch": "ignored_not_entrance_camera"})

            for (p_id, s_id, s_name) in new_sections:
                sec_tot = zone_manager.section_totals.get(s_id, 0)
                if employee_recognizer.is_track_employee(str(p_id)):
                    emp_id = employee_recognizer.get_employee_id(str(p_id))
                    emp_label = employee_names.get(emp_id, emp_id)
                    print(f"[--> STAFF VISIT] Staff member {emp_label} (#{p_id}) entered {s_name}! Total {s_name} Visitors: {sec_tot}")
                else:
                    print(f"[--> SECTION VISIT] Person #{p_id} entered {s_name}! Total {s_name} Visitors: {sec_tot}")
                sync_client.send_section_entry_event(tracker_id=str(p_id), section_id=s_id, section_name=s_name)

            # Employee-Only Exit Zone Check (works on every camera)
            if (zone_manager.exit_zone[2] - zone_manager.exit_zone[0]) > 15 and (zone_manager.exit_zone[3] - zone_manager.exit_zone[1]) > 15:
                for obj_id, ez_box in tracked_objects.items():
                    # Only a face-verified staff label may check someone out (a position-only
                    # label can belong to whoever is standing where the employee last was).
                    if not employee_recognizer.is_track_face_verified(str(obj_id)):
                        continue
                    if zone_manager.is_box_in_exit_zone(ez_box):
                        emp_id = employee_recognizer.get_employee_id(str(obj_id))
                        if emp_id:
                            last_co = checked_out_employee_ids.get(emp_id, 0.0)
                            if (now_ts - last_co) > 300.0:
                                checked_out_employee_ids[emp_id] = now_ts
                                b64_snap = _capture_employee_snapshot(get_clean_frame(), ez_box)
                                # HTTP only: a second direct-DB write duplicated this CHECK_OUT.
                                sync_client.send_employee_punch_event(
                                    emp_id, event_type="CHECK_OUT", confidence=0.95, snapshot_base64=b64_snap
                                )
                                zone_manager.exit_zone_flash_timer = 25
                                emp_label = employee_names.get(emp_id, emp_id)
                                print(f"[<-- STAFF EXIT ZONE] Staff member {emp_label} (#{obj_id}, EMP: {emp_id}) clocked CHECK_OUT in Exit Zone.")

            profiler.mark("zones_lines")

            # Send Telemetry Heartbeat every 2.5 seconds
            now = time.time()
            if now - last_heartbeat_time > 2.5:
                sync_client.send_heartbeat(
                    fps=fps,
                    frames_processed=frame_counter,
                    current_persons=len(tracked_objects),
                    total_entries=zone_manager.attendance_total,
                    section_counts=zone_manager.section_totals,
                    section_occupancy=zone_manager.live_occupancy,
                    staff_dwell=employee_dept_tracker.get_all_active_sessions_payload(now),
                )
                last_heartbeat_time = now

            profiler.mark("heartbeat")

            # Apply the latest employee/visitor face galleries loaded by the background reloader
            # (every 15 s). Only cheap reference swaps happen here; the DB queries run on its thread.
            reload_result = biometric_reloader.take_result() if biometric_reloader else None
            if reload_result is not None:
                employee_vector_store.swap_gallery(reload_result["employee_gallery"])
                visitor_vector_store.swap_gallery(reload_result["visitor_gallery"])
                employee_names.clear()
                employee_names.update(reload_result["employee_names"])

            profiler.mark("db_reload_apply")

            # Run Deep Learning Neural Face Detection (InsightFace SCRFD or OpenCV YuNet)
            # High-Performance Optimization: Execute face inference only when persons are actively tracked
            # AND cadence on every 2nd frame. TrackSmoother seamlessly coasts and translates faces on skipped frames.
            all_detected_faces = []
            should_detect_faces = (
                face_detector is not None
                and (len(tracked_objects) > 0 or allow_standalone_faces)
                and (frame_counter % 2 == 0)
            )
            if should_detect_faces:
                if face_detector_type == "scrfd":
                    # Same resize scale as the old square 640x640 input (longest side -> 640), but padded
                    # only up to the next multiple of 32 instead of to a square: a 16:9 frame runs at
                    # 640x384 instead of 640x640 (~27% less GPU time, identical detections).
                    det_scale = min(1.0, 640.0 / max(w, h))
                    det_w = int(np.ceil(w * det_scale / 32.0)) * 32
                    det_h = int(np.ceil(h * det_scale / 32.0)) * 32
                    all_detected_faces = face_detector.detect(frame, input_size=(det_w, det_h))
                elif face_detector_type == "yunet":
                    face_detector.setInputSize((w, h))
                    _, raw_faces = face_detector.detect(frame)
                    if raw_faces is not None and len(raw_faces) > 0:
                        for f in raw_faces:
                            fx, fy, fw, fh = float(f[0]), float(f[1]), float(f[2]), float(f[3])
                            conf = float(f[14])
                            landmarks = [(int(f[i]), int(f[i+1])) for i in range(4, 14, 2)]
                            all_detected_faces.append({
                                "box": (fx, fy, fw, fh),
                                "conf": conf,
                                "landmarks": landmarks,
                                "center": (fx + fw / 2.0, fy + fh / 2.0),
                                "matched": False,
                            })

            profiler.mark("face_detect")

            # Headless mode must run everything below (face matching, staff recognition, entry
            # confirmation, seated staff); only the final overlay/HUD/imshow step is GUI-only.
            # The small cv2 box drawings inside the per-track loop are kept in both modes so the
            # crops taken from `frame` there behave the same with or without a window.

            # ---------------------------------------------------------------
            # Visual GUI Overlay Rendering (OpenCV)
            # ---------------------------------------------------------------
            # 1. Draw Bounding Boxes for each Tracked Person (Body: Emerald Green, Face: Vivid Magenta)
            matched_faces_count = 0
            embeddings_extracted_this_frame = 0 
            visible_staff_this_frame: Set[str] = set()

            # Pre-collect active confirmed staff boxes for perspective-aware ground-plane proximity checks
            active_staff_boxes = []
            for tid, box in tracked_objects.items():
                if employee_recognizer.is_track_employee(str(tid)):
                    active_staff_boxes.append(box)

            def is_staff_near_box(v_box, staff_boxes, radius_m=2.2):
                if not staff_boxes:
                    return False
                vx1, vy1, vx2, vy2 = v_box
                v_feet_x = (vx1 + vx2) * 0.5
                v_feet_y = vy2
                v_h = max(15.0, vy2 - vy1)
                for (sx1, sy1, sx2, sy2) in staff_boxes:
                    s_feet_x = (sx1 + sx2) * 0.5
                    s_feet_y = sy2
                    s_h = max(15.0, sy2 - sy1)
                    avg_h = (v_h + s_h) * 0.5
                    px_per_m = max(1.0, avg_h / 1.70)
                    dx = v_feet_x - s_feet_x
                    dy = v_feet_y - s_feet_y
                    dist_m = math.hypot(dx, dy) / px_per_m
                    if dist_m <= radius_m:
                        return True
                return False

            for obj_id, (x1, y1, x2, y2) in tracked_objects.items():
                ix1, iy1, ix2, iy2 = int(round(x1)), int(round(y1)), int(round(x2)), int(round(y2))
                box_w = max(1, ix2 - ix1)
                box_h = max(1, iy2 - iy1)

                # Body box color default: High-visibility Neon Emerald Green
                body_color = (0, 240, 110)  # BGR Neon Green

                # Track duration / dwell timer calculation
                dwell_sec = max(0.0, now_ts - track_start_times.get(obj_id, now_ts))
                dwell_tot = int(dwell_sec)
                dwell_h = dwell_tot // 3600
                dwell_m = (dwell_tot % 3600) // 60
                dwell_s = dwell_tot % 60
                timer_str = f"{dwell_h}:{dwell_m:02d}:{dwell_s:02d}" if dwell_h > 0 else f"{dwell_m:02d}:{dwell_s:02d}"

                # 1. Match and process neural face or head fallback FIRST
                matched_face = None
                best_face_dist = 999999.0
                ar = box_h / max(1.0, box_w)
                # Adaptive vertical search window: standing persons (ar >= 2.0) have heads in top 45%;
                # seated/desk-occluded persons (ar < 2.0) have faces spanning up to 75% of the visible torso box.
                max_face_y_ratio = 0.45 if ar >= 2.0 else (0.62 if ar >= 1.4 else 0.75)
                expected_fcy = iy1 + box_h * (0.18 if ar >= 2.0 else 0.35)

                for face in all_detected_faces:
                    if face["matched"]:
                        continue
                    fcx, fcy = face["center"]
                    if (ix1 - 25 <= fcx <= ix2 + 25) and (iy1 - 25 <= fcy <= iy1 + box_h * max_face_y_ratio):
                        dist = math.hypot(fcx - (ix1 + ix2) / 2.0, fcy - expected_fcy)
                        if dist < best_face_dist:
                            best_face_dist = dist
                            matched_face = face

                # Fallback: Targeted upper-body face recovery (disabled by default to prevent hallucinating on back of heads & save 60% GPU latency)
                if False and matched_face is None and face_detector is not None:
                    ub_h = max(24, int(box_h * max_face_y_ratio))
                    uy1 = max(0, iy1 - 8)
                    uy2 = min(h, iy1 + ub_h)
                    ux1 = max(0, ix1 - 12)
                    ux2 = min(w, ix2 + 12)
                    crop_w, crop_h = ux2 - ux1, uy2 - uy1
                    if crop_w > 20 and crop_h > 20:
                        ub_crop = frame[uy1:uy2, ux1:ux2]
                        crop_faces = []
                        if face_detector_type == "scrfd":
                            crop_faces = face_detector.detect(ub_crop, input_size=(320, 320))
                        elif face_detector_type == "yunet":
                            face_detector.setInputSize((crop_w, crop_h))
                            _, cr_raw = face_detector.detect(ub_crop)
                            if cr_raw is not None and len(cr_raw) > 0:
                                for f in cr_raw:
                                    crop_faces.append({
                                        "box": (float(f[0]), float(f[1]), float(f[2]), float(f[3])),
                                        "conf": float(f[14]),
                                        "landmarks": [(int(f[i]), int(f[i+1])) for i in range(4, 14, 2)],
                                    })
                        crop_faces = [cf for cf in crop_faces if cf.get("conf", 0.0) >= 0.55]
                        if crop_faces:
                            best_crop_face = max(crop_faces, key=lambda f: f["conf"])
                            cf_box = best_crop_face["box"]
                            gx = float(cf_box[0] + ux1)
                            gy = float(cf_box[1] + uy1)
                            gw = float(cf_box[2])
                            gh = float(cf_box[3])
                            g_lms = [(int(lx + ux1), int(ly + uy1)) for (lx, ly) in best_crop_face.get("landmarks", [])]
                            matched_face = {
                                "box": (gx, gy, gw, gh),
                                "conf": best_crop_face["conf"],
                                "landmarks": g_lms,
                                "center": (gx + gw / 2.0, gy + gh / 2.0),
                                "matched": True,
                            }

                if matched_face is not None:
                    matched_face["matched"] = True
                    # Attempt Face-Based Recognition (Employees first, then Visitor Recovery)
                    try:
                        m_box = matched_face["box"]
                        cx1 = max(0, int(m_box[0]))
                        cy1 = max(0, int(m_box[1]))
                        cx2 = min(w, int(m_box[0] + m_box[2]))
                        cy2 = min(h, int(m_box[1] + m_box[3]))
                        fw = cx2 - cx1
                        fh = cy2 - cy1
                        # Require minimum face size of 24x24 so we capture real faces from typical CCTV distances
                        if fw >= 24 and fh >= 24:
                            face_crop = frame[cy1:cy2, cx1:cx2]
                            raw_lms = matched_face.get("landmarks")
                            crop_lms = None
                            if raw_lms:
                                crop_lms = [(int(lx - cx1), int(ly - cy1)) for (lx, ly) in raw_lms]

                            # 1. Check if recognized as Showroom Employee
                            tid = str(obj_id)
                            is_confirmed = employee_recognizer.is_track_employee(tid)
                            face_verified = employee_recognizer.is_track_face_verified(tid)
                            last_attempt = track_last_recognition_attempt.get(tid, 0.0)
                            emp_match = None
                            match_from_face = False

                            # Spatial Continuity Check: If track ID changed (e.g. #34 -> #73), check if this person is sitting at a known staff location.
                            # This is only a position guess: it labels the track (so it isn't counted as a visitor) but never
                            # punches attendance, and a track whose face already matched nobody on staff is never relabelled.
                            fcx, fcy = matched_face["center"]
                            if not is_confirmed and not employee_recognizer.face_rejected(tid):
                                active_track_ids_str = {str(k) for k in tracked_objects.keys()}
                                currently_active_staff = {
                                    employee_recognizer.get_employee_id(str(atid))
                                    for atid in tracked_objects.keys()
                                    if str(atid) != tid
                                }
                                for s_eid, anchor in list(staff_spatial_anchors.items()):
                                    if s_eid in currently_active_staff:
                                        continue
                                    last_tid = anchor.get("last_track_id")
                                    if last_tid and last_tid != tid and last_tid in active_track_ids_str:
                                        continue
                                    if (now_ts - anchor["last_seen"]) < 45.0:
                                        if math.hypot(fcx - anchor["center"][0], fcy - anchor["center"][1]) < 60.0:
                                            employee_recognizer.assign_track(tid, s_eid, face_verified=False)
                                            is_confirmed = True
                                            emp_match = (s_eid, 1.0)
                                            # At a doorway, refreshing the anchor from a guessed track lets the
                                            # label hop from person to person indefinitely; only a face match
                                            # (below) moves an entrance camera's anchor.
                                            if not is_entrance:
                                                anchor["last_seen"] = now_ts
                                                anchor["center"] = (fcx, fcy)
                                                anchor["body_center"] = ((ix1 + ix2) * 0.5, (iy1 + iy2) * 0.5)
                                                anchor["last_track_id"] = tid
                                            break

                            # Face check: for unlabelled tracks and for position-only labels (which a face confirms or rejects).
                            if not face_verified and (now_ts - last_attempt >= 0.45) and (embeddings_extracted_this_frame < 1):
                                embeddings_extracted_this_frame += 1
                                track_last_recognition_attempt[tid] = now_ts
                                face_res = employee_recognizer.evaluate_track_face(
                                    tracker_id=tid,
                                    face_crop=face_crop,
                                    face_conf=float(matched_face["conf"]),
                                    landmarks=crop_lms,
                                    full_image=frame,
                                    raw_landmarks=raw_lms,
                                )
                                if face_res:
                                    emp_match = face_res
                                    match_from_face = True
                                    is_confirmed = True
                                elif is_confirmed and employee_recognizer.face_rejected(tid):
                                    # A clear face that matches nobody on staff: the position-only label was wrong.
                                    print(f"[*] Track #{obj_id}: face matches no employee, dropping position-only staff label "
                                          f"({employee_recognizer.get_employee_id(tid)}).")
                                    employee_recognizer.release_track(tid)
                                    withheld_staff_crossings.discard(tid)
                                    is_confirmed = False
                                    emp_match = None

                            if emp_match:
                                emp_id, emp_conf = emp_match
                                if match_from_face:
                                    # Anchor physical location for spatial continuity across ByteTrack ID flips
                                    # (evaluate_track_face already mapped the track, face-verified).
                                    staff_spatial_anchors[emp_id] = {
                                        "center": (fcx, fcy),
                                        "body_center": ((ix1 + ix2) * 0.5, (iy1 + iy2) * 0.5),
                                        "last_seen": now_ts,
                                        "last_track_id": tid,
                                    }
                                is_confirmed = True

                                if obj_id not in announced_staff_tracks:
                                    announced_staff_tracks.add(obj_id)
                                    emp_label = employee_names.get(emp_id, emp_id)
                                    how = "Verified" if match_from_face else "Position-linked (unverified)"
                                    print(f"[+] Biometrics: {how} Staff {emp_label} ({emp_id}) on Track #{obj_id} (conf: {emp_conf:.2f})")
                                    employee_dept_tracker.promote_track_to_employee(tid, emp_id, emp_label, now_ts)
                                else:
                                    emp_label = employee_names.get(emp_id, emp_id)

                                # Did this track cross the entry line before its face was recognized?
                                crossed_now = False
                                if match_from_face and tid in withheld_staff_crossings:
                                    # Crossed earlier while only position-labelled; the face now confirms it.
                                    withheld_staff_crossings.discard(tid)
                                    crossed_now = True
                                if obj_id in pending_line_crossings:
                                    pending_line_crossings.pop(obj_id, None)
                                    zone_manager.mark_employee_crossing(obj_id)
                                    confirmed_staff_crossings.add(obj_id)
                                    crossed_now = True
                                    print(f"[*] Staff member {emp_label} (#{obj_id}, EMP: {emp_id}) crossed Entry Line! Excluded from visitor footfall.")
                                elif obj_id in confirmed_visitor_tracks:
                                    confirmed_visitor_tracks.discard(obj_id)
                                    confirmed_staff_crossings.add(obj_id)
                                    crossed_now = True
                                    if zone_manager.attendance_total > 0:
                                        zone_manager.attendance_total -= 1
                                    print(f"[*] Track #{obj_id} corrected to Staff {emp_label}. Visitor footfall adjusted.")
                                record_staff_face_punch(
                                    emp_id, emp_conf, now_ts,
                                    box=tracked_objects.get(obj_id), face_box=(cx1, cy1, cx2, cy2),
                                    crossed_entry_line=crossed_now, track_id=obj_id,
                                )
                            elif not is_confirmed and not employee_recognizer.is_track_employee(tid):
                                # 2. Process as customer visitor ONLY if definitively NOT a staff member
                                match_res = identity_manager.process_track_face(
                                    tracker_id=str(obj_id),
                                    face_crop=face_crop,
                                    face_conf=float(matched_face["conf"]),
                                    landmarks=crop_lms,
                                    timestamp=now_ts,
                                )
                                pid_val_track = match_res.person_id or identity_manager.get_person_id(obj_id)
                                if pid_val_track:
                                    zone_manager.set_identity(obj_id, pid_val_track)
                                    visitor_zone_tracker.link_track_pid(obj_id, pid_val_track)

                                # Full-body high-clarity visitor snapshot extraction from pristine clean frame
                                try:
                                    body_crop = extract_visitor_body_crop(get_clean_frame(), (x1, y1, x2, y2))
                                    if body_crop is not None and body_crop.size > 0:
                                        q_score = compute_face_photo_quality(
                                            face_crop=face_crop,
                                            face_conf=float(matched_face["conf"]),
                                            landmarks=crop_lms,
                                        )
                                        snap_info = track_best_snapshots.get(obj_id)
                                        should_send = False
                                        bw_curr = max(1, x2 - x1)
                                        bh_curr = max(1, y2 - y1)
                                        ar_curr = float(bw_curr) / float(bh_curr)
                                        is_box_unoccluded = False
                                        # Full-body framing outranks face sharpness: a close-up cut at the waist
                                        # (sharpest face) must not replace a full-body photo, see is_full_body_box.
                                        new_full = is_full_body_box((x1, y1, x2, y2), (h, w))
                                        portrait_changed = False
                                        completeness_upgrade = False

                                        if snap_info is None:
                                            snap_info = {
                                                "best_score": q_score,
                                                "last_sent_ts": 0.0,
                                                "sent_count": 0,
                                                "first_seen_ts": now_ts,
                                                "person_id": pid_val_track,
                                                "portrait": body_crop,
                                                "conf": float(matched_face["conf"]),
                                                "box_aspect": ar_curr,
                                                "full_body": new_full,
                                                # Clothing tag voted over the track's portraits, not taken from one frame.
                                                "tag_voter": TagVoter(),
                                            }
                                            track_best_snapshots[obj_id] = snap_info
                                            snap_info["tag_voter"].add(body_crop)
                                            portrait_changed = True
                                        else:
                                            is_box_unoccluded = (snap_info.get("box_aspect", 0.5) < 0.30 and ar_curr >= 0.32 and bw_curr >= 50)
                                            if "tag_voter" not in snap_info:
                                                # Snapshot state created by another path: seed with its portrait.
                                                snap_info["tag_voter"] = TagVoter()
                                                if snap_info.get("portrait") is not None and snap_info["portrait"].size > 0:
                                                    snap_info["tag_voter"].add(snap_info["portrait"])
                                            old_full = snap_info.get("full_body")
                                            if old_full and not new_full:
                                                take = False
                                            elif new_full and old_full is False:
                                                take = completeness_upgrade = True
                                            else:
                                                take = q_score > snap_info["best_score"] or is_box_unoccluded
                                            if take:
                                                # On a completeness upgrade the face score restarts from this frame, so
                                                # later full-body frames compete on face quality among themselves.
                                                snap_info["best_score"] = q_score if completeness_upgrade else max(snap_info["best_score"], q_score)
                                                snap_info["portrait"] = body_crop
                                                snap_info["conf"] = float(matched_face["conf"])
                                                snap_info["box_aspect"] = ar_curr
                                                snap_info["full_body"] = new_full
                                                snap_info["tag_voter"].add(body_crop)
                                                portrait_changed = True

                                        # Only dispatch photo to backend visitor registry if this person crossed the entry line
                                        if obj_id in confirmed_visitor_tracks:
                                            if snap_info["sent_count"] == 0:
                                                should_send = True
                                                snap_info["sent_count"] = 1
                                                snap_info["last_sent_ts"] = now_ts
                                                notified_track_ids.add(obj_id)
                                            else:
                                                track_age = now_ts - snap_info["first_seen_ts"]
                                                time_since_send = now_ts - snap_info["last_sent_ts"]
                                                # Only re-send when the stored portrait changed this frame: re-sending
                                                # replaces the backend's entry photo.
                                                is_quality_upgrade = portrait_changed and (
                                                    (q_score >= snap_info["best_score"] * 1.25) or (q_score >= snap_info["best_score"] + 0.15)
                                                    or is_box_unoccluded or completeness_upgrade
                                                )
                                                if track_age <= 4.0 and is_quality_upgrade and time_since_send >= 0.40 and snap_info["sent_count"] < 4:
                                                    should_send = True
                                                    snap_info["best_score"] = max(snap_info["best_score"], q_score)
                                                    snap_info["last_sent_ts"] = now_ts
                                                    snap_info["sent_count"] += 1

                                        if should_send:
                                            b64_crop = PendingJpeg(snap_info["portrait"], quality=95)  # sync worker encodes
                                            if b64_crop is not None:
                                                voter = snap_info.get("tag_voter")
                                                clothing_color = voter.best() if voter is not None else None
                                                if not clothing_color:
                                                    clothing_color = estimate_torso_appearance(snap_info["portrait"], (0, 0, snap_info["portrait"].shape[1], snap_info["portrait"].shape[0])) if (snap_info.get("portrait") is not None and snap_info["portrait"].size > 0) else estimate_torso_appearance(get_clean_frame(), (x1, y1, x2, y2))
                                                cur_sec_match = zone_manager.find_section_for_box((x1, y1, x2, y2))
                                                cur_sec_zone = cur_sec_match[1] if cur_sec_match else "Main Showroom"
                                                track_emb = identity_manager.track_embeddings.get(str(obj_id))
                                                if track_emb is None and isinstance(obj_id, int):
                                                    track_emb = identity_manager.track_embeddings.get(obj_id)
                                                emb_list = track_emb.tolist() if (track_emb is not None and hasattr(track_emb, "tolist")) else None
                                                sync_client.send_visitor_detect(
                                                    face_image_base64=b64_crop,
                                                    tracker_id=str(obj_id),
                                                    person_id=pid_val_track,
                                                    confidence=float(matched_face["conf"]),
                                                    appearance=clothing_color,
                                                    zone=cur_sec_zone,
                                                    face_embedding=emb_list,
                                                )
                                except Exception:
                                    pass
                                except Exception:
                                    pass
                    except Exception as e:
                        pass

                # Process face state through Smoother & Hysteresis buffer
                face_info = smoother.update_face(
                    obj_id=obj_id,
                    matched_face=matched_face,
                    person_box=(x1, y1, x2, y2),
                    face_scale=face_scale,
                    frame_w=w,
                    frame_h=h,
                )

                face_tag = ""
                if face_info is not None:
                    matched_faces_count += 1
                    bx1, by1, bx2, by2 = face_info["box"]
                    mconf = face_info["conf"]
                    face_tag = f"Face {int(mconf * 100)}%"

                    # Draw Solid Neural Face Bounding Box & 5 Cyan Landmarks
                    cv2.rectangle(frame, (bx1, by1), (bx2, by2), (255, 30, 220), 2)
                    for (lx, ly) in face_info.get("landmarks", []):
                        if 0 <= lx < w and 0 <= ly < h:
                            cv2.circle(frame, (lx, ly), 2, (0, 255, 255), -1)

                elif show_head_fallback:
                    # Adaptive Anatomical Head Estimation when person faces away / occluded
                    ar = box_h / max(1.0, box_w)
                    if ar >= 2.0:
                        face_w_ratio = 0.42 * face_scale
                        face_h_ratio = 0.16 * face_scale
                        top_offset_ratio = 0.015
                    elif ar >= 1.4:
                        face_w_ratio = 0.46 * face_scale
                        face_h_ratio = 0.22 * face_scale
                        top_offset_ratio = 0.02
                    else:
                        face_w_ratio = 0.50 * face_scale
                        face_h_ratio = 0.28 * face_scale
                        top_offset_ratio = 0.02

                    face_w = min(box_w, max(24, int(box_w * face_w_ratio)))
                    face_h = min(box_h, max(26, int(box_h * face_h_ratio)))
                    fx1 = max(0, int(ix1 + (box_w - face_w) / 2))
                    fx2 = min(w, fx1 + face_w)
                    fy1 = max(0, iy1 + max(2, int(box_h * top_offset_ratio)))
                    fy2 = min(iy2, fy1 + face_h)

                    # Smooth anatomical head fallback box (subtle lavender, NO overlapping text badge)
                    fx1, fy1, fx2, fy2 = smoother.smooth_head_box(obj_id, (fx1, fy1, fx2, fy2))
                    cv2.rectangle(frame, (fx1, fy1), (fx2, fy2), (190, 100, 190), 1)

                # 2. Render Single Unified Header Badge (Person ID + Persistent ID + Timer + Face Status)
                is_staff = employee_recognizer.is_track_employee(str(obj_id))
                emp_id = employee_recognizer.get_employee_id(str(obj_id)) if is_staff else None
                # Enforce single physical body: ensure this emp_id isn't duplicated on another active track in this frame
                if is_staff and emp_id:
                    for atid in tracked_objects.keys():
                        if atid != obj_id and employee_recognizer.get_employee_id(str(atid)) == emp_id:
                            # If another active track has this employee, demote the non-face track
                            if not face_tag:
                                is_staff = False
                                emp_id = None
                                employee_recognizer.release_track(str(obj_id))
                                break

                if not is_staff and not employee_recognizer.face_rejected(str(obj_id)):
                    # Spatial Continuity Fallback: Check if this body box is seated at an active staff anchor
                    bcx, bcy = (ix1 + ix2) * 0.5, (iy1 + iy2) * 0.5
                    active_track_ids_str = {str(k) for k in tracked_objects.keys()}
                    currently_active_staff = {
                        employee_recognizer.get_employee_id(str(atid))
                        for atid in tracked_objects.keys()
                        if atid != obj_id
                    }
                    for s_eid, anchor in list(staff_spatial_anchors.items()):
                        # 1. Never assign if employee is already actively present on another visible track
                        if s_eid in currently_active_staff:
                            continue
                        # 2. Never steal if the anchor's original track is still present in the camera frame
                        last_tid = anchor.get("last_track_id")
                        if last_tid and last_tid != str(obj_id) and last_tid in active_track_ids_str:
                            continue
                        if (now_ts - anchor["last_seen"]) < 45.0:
                            anchor_pos = anchor.get("body_center", anchor["center"])
                            if math.hypot(bcx - anchor_pos[0], bcy - anchor_pos[1]) < 50.0:
                                # Position-only label: excluded from visitor counts, but never punches attendance.
                                is_staff = True
                                emp_id = s_eid
                                employee_recognizer.assign_track(str(obj_id), s_eid, face_verified=False)
                                # Don't let a guessed track keep the anchor alive at a doorway (label hopping).
                                if not is_entrance:
                                    anchor["last_seen"] = now_ts
                                    anchor["last_track_id"] = str(obj_id)
                                emp_label = employee_names.get(s_eid, s_eid)
                                employee_dept_tracker.promote_track_to_employee(str(obj_id), s_eid, emp_label, now_ts)
                                break

                if is_staff and emp_id:
                    if emp_id not in employee_names and db_session:
                        try:
                            from app.repositories.employee_repo import EmployeeRepository
                            e_rec = EmployeeRepository(db_session).get_by_employee_id(emp_id)
                            if e_rec and e_rec.name:
                                employee_names[emp_id] = e_rec.name
                        except Exception:
                            pass
                    emp_display = employee_names.get(emp_id, emp_id)
                    visible_staff_this_frame.add(emp_id)

                    # Cross-camera synchronization: Maintain unified track ID & continuous arrival timer
                    global_track_id, global_first_ts = cross_cam_tracker.get_or_register_staff(
                        emp_id=emp_id,
                        emp_name=emp_display,
                        local_track_id=obj_id,
                        local_start_ts=track_start_times.get(obj_id, now_ts),
                        camera_channel=camera_channel,
                        now_ts=now_ts,
                    )
                    display_id = global_track_id if global_track_id is not None else obj_id
                    staff_timer_str = timer_str
                    if global_first_ts is not None:
                        s_dwell = max(0.0, now_ts - global_first_ts)
                        s_tot = int(s_dwell)
                        s_h = s_tot // 3600
                        s_m = (s_tot % 3600) // 60
                        s_s = s_tot % 60
                        staff_timer_str = f"{s_h}:{s_m:02d}:{s_s:02d}" if s_h > 0 else f"{s_m:02d}:{s_s:02d}"

                    # Update employee department dwell and live timer
                    staff_dept = zone_manager.find_section_for_box((x1, y1, x2, y2))
                    employee_dept_tracker.update_employee_presence(emp_id, emp_display, staff_dept, now_ts, track_id=str(display_id))

                    dwell_info = employee_dept_tracker.get_active_dwell_info(emp_id, now_ts)
                    if dwell_info:
                        d_name, d_dig, _ = dwell_info
                        main_label = f"STAFF [{emp_display}] #{display_id} | In {d_name}: {d_dig} | {staff_timer_str}"
                    else:
                        main_label = f"STAFF [{emp_display}] #{display_id} | {staff_timer_str}"
                    body_color = (0, 215, 255)  # Vivid Golden Yellow for verified showroom staff
                    badge_bg = (15, 23, 42)
                    badge_border = (0, 215, 255)
                    is_breach = False
                    cv2.rectangle(frame, (ix1, iy1), (ix2, iy2), body_color, 2)
                    handoff_tracker.register_active_track(
                        track_id=obj_id,
                        box=(x1, y1, x2, y2),
                        frame=frame,
                        now_ts=now_ts,
                        person_id=emp_id,
                        display_id=display_id,
                        first_seen_ts=track_start_times.get(obj_id, now_ts),
                        waiting_seconds=0.0,
                        waiting_breach=False,
                        is_staff=True,
                    )
                else:
                    cand_dept = zone_manager.find_section_for_box((x1, y1, x2, y2))
                    employee_dept_tracker.update_unconfirmed_track(str(obj_id), cand_dept, now_ts)
                    pid_val = identity_manager.get_person_id(obj_id)

                    # Only track visitor waiting SLA and sync to dashboard if this person crossed the Entry Line,
                    # or was previously confirmed as an active entered visitor across cameras.
                    is_confirmed_visitor = bool(
                        obj_id in confirmed_visitor_tracks
                        or (pid_val is not None and cross_cam_tracker.has_active_visitor(pid_val))
                    )

                    if is_confirmed_visitor:
                        # Ground-plane perspective proximity to nearest staff
                        is_emp_near = is_staff_near_box((x1, y1, x2, y2), active_staff_boxes, radius_m=2.2)
                        visitor_zone_tracker.update_visitor_zone(
                            obj_id, cand_dept, now_ts, person_id=pid_val, is_employee_nearby=is_emp_near
                        )
                        w_sec, is_waiting, is_breach, w_fmt = visitor_zone_tracker.get_waiting_info(obj_id)

                        display_id = track_display_aliases.get(obj_id, obj_id)
                        vis_timer_str = timer_str
                        if pid_val:
                            v_global_id, v_first_ts = cross_cam_tracker.get_or_register_visitor(
                                person_id=pid_val,
                                local_track_id=obj_id,
                                local_start_ts=track_start_times.get(obj_id, now_ts),
                                camera_channel=camera_channel,
                                now_ts=now_ts,
                            )
                            if v_global_id is not None:
                                display_id = v_global_id
                            if v_first_ts is not None:
                                v_dwell = max(0.0, now_ts - v_first_ts)
                                v_tot = int(v_dwell)
                                v_h = v_tot // 3600
                                v_m = (v_tot % 3600) // 60
                                v_s = v_tot % 60
                                vis_timer_str = f"{v_h}:{v_m:02d}:{v_s:02d}" if v_h > 0 else f"{v_m:02d}:{v_s:02d}"

                            # Cross-camera waiting metrics check & sync
                            # Seed a fresh local session from the cross-camera streak ONCE, so a
                            # handoff continues the streak; afterwards the local session is
                            # authoritative (otherwise a reset would be undone by the stale max).
                            tid_str = str(obj_id)
                            sess_xc = visitor_zone_tracker.sessions.get(tid_str)
                            # Door cameras neither read nor write the shared waiting streak.
                            if visitor_zone_tracker.tracks_waiting:
                                if sess_xc is not None and not sess_xc.get("xc_seeded"):
                                    sess_xc["xc_seeded"] = True
                                    xc_sec, xc_breach = cross_cam_tracker.get_visitor_waiting(pid_val)
                                    if xc_sec > w_sec or (xc_breach and not is_breach):
                                        sess_xc["waiting_seconds"] = max(w_sec, xc_sec)
                                        sess_xc["waiting_breach"] = is_breach or xc_breach
                                        w_sec, is_waiting, is_breach, w_fmt = visitor_zone_tracker.get_waiting_info(obj_id)

                                cross_cam_tracker.update_visitor_waiting(
                                    person_id=pid_val,
                                    waiting_seconds=w_sec,
                                    waiting_breach=is_breach,
                                    now_ts=now_ts,
                                )
                    else:
                        is_emp_near = False
                        w_sec = 0
                        is_waiting = False
                        is_breach = False
                        w_fmt = "0s"
                        display_id = track_display_aliases.get(obj_id, obj_id)
                        vis_timer_str = timer_str

                    # Continuously register active track with handoff tracker
                    handoff_tracker.register_active_track(
                        track_id=obj_id,
                        box=(x1, y1, x2, y2),
                        frame=frame,
                        now_ts=now_ts,
                        person_id=pid_val,
                        display_id=display_id,
                        first_seen_ts=track_start_times.get(obj_id, now_ts),
                        waiting_seconds=w_sec,
                        waiting_breach=is_breach,
                        zone_dwell=visitor_zone_tracker.sessions.get(str(obj_id), {}).get("zone_dwell"),
                        is_staff=False,
                    )

                    pid_desc = f" | {pid_val}" if pid_val else " | PID: Unresolved"
                    zone_desc = f" | {cand_dept[1]}" if cand_dept else ""

                    sess_entry = visitor_zone_tracker.sessions.get(str(obj_id))
                    sess_first_ts = sess_entry.get("first_seen_ts") if sess_entry else track_start_times.get(obj_id, now_ts)
                    phys_dwell = max(0.0, now_ts - sess_first_ts)
                    cutoff_limit = visitor_zone_tracker.waiting_cutoff_seconds
                    warn_limit = max(30.0, cutoff_limit * 0.5)

                    # Critical SLA breach condition:
                    # ONLY triggered when:
                    # 1. Person is a confirmed visitor who entered through the Entry Line (is_confirmed_visitor)
                    # 2. Unattended by an employee for >= Critical SLA Cutoff Limit (not is_emp_near)
                    # 3. Not in any department (cand_dept is None)
                    # AND accumulated waiting time and physical dwell time >= cutoff_limit
                    is_active_breach = bool(
                        is_confirmed_visitor
                        and is_breach
                        and is_waiting
                        and (not is_emp_near)
                        and (cand_dept is None)
                        and w_sec >= cutoff_limit
                        and phys_dwell >= cutoff_limit
                    )
                    cutoff_m_str = f"{cutoff_limit / 60:.1f}".rstrip('0').rstrip('.')
                    if not is_confirmed_visitor:
                        # Person has not crossed an entry line (unconfirmed camera presence)
                        body_color = (180, 180, 180)  # Neutral slate/silver border
                        badge_bg = (15, 23, 42)
                        badge_border = (100, 116, 139)
                        main_label = f"Person #{display_id}{pid_desc}{zone_desc} | {vis_timer_str}"
                    elif is_active_breach:
                        body_color = (0, 0, 255)  # 🚨 BRIGHT RED BOX (Cutoff Breached & Still Unattended!)
                        badge_bg = (0, 0, 180)    # Red header badge
                        badge_border = (0, 0, 255)
                        main_label = f"🚨 UNATTENDED > {cutoff_m_str}m [{w_fmt}] #{display_id}{pid_desc}"
                    elif is_waiting and w_sec >= warn_limit:
                        body_color = (0, 140, 255)  # Amber warning (approaching cutoff)
                        badge_bg = (15, 23, 42)
                        badge_border = (0, 140, 255)
                        main_label = f"⚠️ WAITING [{w_fmt}] #{display_id}{pid_desc}"
                    elif is_waiting:
                        body_color = (0, 240, 110)  # Emerald Green
                        badge_bg = (15, 23, 42)
                        badge_border = (0, 240, 110)
                        main_label = f"⏱️ WAITING [{w_fmt}] #{display_id}{pid_desc}"
                    elif is_breach or w_sec >= cutoff_limit:
                        # Attended by staff, but had breached waiting threshold earlier in visit
                        body_color = (0, 240, 110)
                        badge_bg = (15, 23, 42)
                        badge_border = (0, 240, 110)
                        main_label = f"Person #{display_id}{pid_desc} | Waited {w_fmt} (SLA Breach) | {vis_timer_str}"
                    elif w_sec > 10:
                        body_color = (0, 240, 110)
                        badge_bg = (15, 23, 42)
                        badge_border = (0, 240, 110)
                        main_label = f"Person #{display_id}{pid_desc} | Waited {w_fmt} | {vis_timer_str}"
                    else:
                        body_color = (0, 240, 110)
                        badge_bg = (15, 23, 42)
                        badge_border = (0, 240, 110)
                        main_label = f"Person #{display_id}{pid_desc}{zone_desc} | {vis_timer_str}"

                    cv2.rectangle(frame, (ix1, iy1), (ix2, iy2), body_color, 3 if is_active_breach else 2)

                    # -------------------------------------------------------------
                    # 🚨 Condition 1: Critical SLA Breach Snapshot Capture
                    # When customer waiting time exceeds the SLA Cutoff Limit,
                    # capture exactly 1 high-resolution CCTV snapshot and save it
                    # on the dashboard for manager intervention.
                    # -------------------------------------------------------------
                    breach_key = pid_val or f"track_{obj_id}"
                    if is_confirmed_visitor and is_active_breach and breach_key not in track_sla_snapshots_sent:
                        track_sla_snapshots_sent.add(breach_key)
                        try:
                            clean_f = get_clean_frame()
                            sla_portrait = extract_visitor_body_crop(clean_f, (x1, y1, x2, y2))
                            if sla_portrait is not None and sla_portrait.size > 0:
                                b64_s = PendingJpeg(sla_portrait, quality=95)  # sync worker encodes
                                if b64_s is not None:
                                    clothing = estimate_torso_appearance(sla_portrait, (0, 0, sla_portrait.shape[1], sla_portrait.shape[0])) if (sla_portrait is not None and sla_portrait.size > 0) else estimate_torso_appearance(clean_f, (x1, y1, x2, y2))
                                    z_name = cand_dept[1] if cand_dept else "Main Showroom"
                                    track_emb = identity_manager.track_embeddings.get(str(obj_id))
                                    if track_emb is None and isinstance(obj_id, int):
                                        track_emb = identity_manager.track_embeddings.get(obj_id)
                                    emb_list = track_emb.tolist() if (track_emb is not None and hasattr(track_emb, "tolist")) else None

                                    print(f"[🚨 SLA BREACH SNAPSHOT] Customer {display_id} exceeded SLA limit ({w_fmt} unattended). Saving snapshot to dashboard...")
                                    sync_client.send_visitor_detect(
                                        face_image_base64=b64_s,
                                        tracker_id=str(obj_id),
                                        person_id=pid_val,
                                        confidence=0.98,
                                        appearance=clothing,
                                        zone=z_name,
                                        face_embedding=emb_list,
                                    )
                                    if str(obj_id) in visitor_zone_tracker.sessions:
                                        sess = visitor_zone_tracker.sessions[str(obj_id)]
                                        sess["face_image_base64"] = b64_s
                                        visitor_zone_tracker._sync_session(sess, now_ts, is_departure=False)
                        except Exception as e:
                            print(f"[!] Error saving SLA breach snapshot: {e}")

                    # Guaranteed Photo Capture: ONLY for confirmed visitors who crossed the entry line
                    if obj_id in confirmed_visitor_tracks and obj_id not in notified_track_ids and (now_ts - track_start_times.get(obj_id, now_ts)) >= 0.25:
                        notified_track_ids.add(obj_id)
                        try:
                            body_portrait = extract_visitor_body_crop(get_clean_frame(), (x1, y1, x2, y2))
                            if body_portrait is not None and body_portrait.size > 0:
                                b64_b = PendingJpeg(body_portrait, quality=95)  # sync worker encodes
                                if b64_b is not None:
                                    clothing = estimate_torso_appearance(body_portrait, (0, 0, body_portrait.shape[1], body_portrait.shape[0])) if (body_portrait is not None and body_portrait.size > 0) else estimate_torso_appearance(get_clean_frame(), (x1, y1, x2, y2))
                                    z_name = cand_dept[1] if cand_dept else "Main Showroom"
                                    track_emb = identity_manager.track_embeddings.get(str(obj_id))
                                    if track_emb is None and isinstance(obj_id, int):
                                        track_emb = identity_manager.track_embeddings.get(obj_id)
                                    emb_list = track_emb.tolist() if (track_emb is not None and hasattr(track_emb, "tolist")) else None

                                    body_emb_list = None
                                    if edge_body_embedder is not None and body_portrait is not None:
                                        try:
                                            b_emb = edge_body_embedder.extract_embedding(body_portrait)
                                            if b_emb is not None:
                                                body_emb_list = b_emb.tolist()
                                        except Exception:
                                            pass

                                    sync_client.send_visitor_detect(
                                        face_image_base64=b64_b,
                                        tracker_id=str(obj_id),
                                        person_id=pid_val,
                                        confidence=0.88,
                                        appearance=clothing,
                                        zone=z_name,
                                        face_embedding=emb_list,
                                        body_embedding=body_emb_list,
                                    )
                                    track_best_snapshots[obj_id] = {
                                        "best_score": 0.35,
                                        "last_sent_ts": now_ts,
                                        "sent_count": 1,
                                        "first_seen_ts": now_ts,
                                        "person_id": pid_val,
                                        "portrait": body_portrait,
                                        "full_body": is_full_body_box((x1, y1, x2, y2), (h, w)),
                                    }
                        except Exception:
                            pass
                (w_main, _), _ = cv2.getTextSize(main_label, cv2.FONT_HERSHEY_SIMPLEX, 0.44, 1)

                w_face = 0
                face_label = ""
                if face_tag:
                    face_label = f"  [{face_tag}]"
                    (w_face, _), _ = cv2.getTextSize(face_label, cv2.FONT_HERSHEY_SIMPLEX, 0.40, 1)

                badge_w = w_main + w_face + 10
                badge_h = 20

                # Prevent badge clipping if box is at the very top edge of the frame
                if iy1 >= 22:
                    by_top = iy1 - badge_h
                    by_bot = iy1
                    text_y = iy1 - 5
                else:
                    by_top = iy1
                    by_bot = iy1 + badge_h
                    text_y = iy1 + 15

                # Draw high-contrast sleek dark badge (or RED badge if SLA breach)
                badge_border_final = (255, 30, 220) if face_tag else badge_border
                cv2.rectangle(frame, (ix1, by_top), (ix1 + badge_w, by_bot), badge_bg, -1)
                cv2.rectangle(frame, (ix1, by_top), (ix1 + badge_w, by_bot), badge_border_final, 2 if (not is_staff and is_breach) else 1)

                # Draw ID and Timer (white)
                cv2.putText(
                    frame,
                    main_label,
                    (ix1 + 5, text_y),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.44,
                    (255, 255, 255),
                    1,
                    cv2.LINE_AA,
                )

                # Draw Face confidence (electric magenta) if face is detected
                if face_tag:
                    cv2.putText(
                        frame,
                        face_label,
                        (ix1 + 5 + w_main, text_y),
                        cv2.FONT_HERSHEY_SIMPLEX,
                        0.40,
                        (255, 60, 220),
                        1,
                        cv2.LINE_AA,
                    )

                # Feet anchor point (only drawn when entry line is enabled)
                if show_entry_line:
                    cx = int((ix1 + ix2) / 2)
                    cv2.circle(frame, (cx, iy2), 4, (0, 0, 255), -1)

            profiler.mark("per_track")

            # ---------------------------------------------------------------
            # Resolve Pending Entry Line Crossings (Staff vs Visitor Classification)
            # Evaluates whether the person crossing the entry line is an Employee or Visitor
            # ---------------------------------------------------------------
            for cid in list(pending_line_crossings.keys()):
                cdata = pending_line_crossings[cid]
                # Check A: Is this track recognized as a showroom employee?
                if employee_recognizer.is_track_employee(str(cid)) or cid in confirmed_staff_crossings:
                    emp_id = employee_recognizer.get_employee_id(str(cid))
                    emp_label = employee_names.get(emp_id, emp_id) if emp_id else "Staff"
                    zone_manager.mark_employee_crossing(cid)
                    confirmed_staff_crossings.add(cid)
                    pending_line_crossings.pop(cid, None)
                    print(f"[*] Staff member {emp_label} (#{cid}, EMP: {emp_id}) crossed Entry Line! Excluded from visitor footfall.")
                    if emp_id:
                        record_staff_face_punch(
                            emp_id, 0.95, now_ts, box=tracked_objects.get(cid),
                            crossed_entry_line=True, track_id=cid,
                        )
                    continue

                # Keep the largest full-body frame seen while the entry is pending: walking in, people get close
                # to the camera and the sharpest frames cut them off at the waist (see is_full_body_box).
                p_box = tracked_objects.get(cid)
                if p_box is not None and is_full_body_box(p_box, (h, w)):
                    p_h = float(p_box[3]) - float(p_box[1])
                    if p_h > cdata.get("full_body_h", 0.0) * 1.05:
                        fb_crop = extract_visitor_body_crop(get_clean_frame(), p_box)
                        if fb_crop is not None and fb_crop.size > 0:
                            cdata["full_body_crop"] = fb_crop
                            cdata["full_body_h"] = p_h

                # Check B: Has the person sustained presence for >= ENTRY_CONFIRM_SECONDS? (Filtered bounce if exited sooner)
                elapsed = now_ts - cdata["crossed_ts"]
                if elapsed >= ENTRY_CONFIRM_SECONDS:
                    # Person crossed entry line and did not bounce back out -> Confirmed VISITOR!
                    pending_line_crossings.pop(cid, None)
                    pid = identity_manager.get_person_id(cid)
                    log_exit_debug({
                        "stage": "edge_entry_confirmed", "track": cid, "person_id": pid,
                        "visible_at_confirmation": cid in tracked_objects,
                        "seconds_since_last_seen": round(now_ts - track_last_seen.get(cid, now_ts), 1),
                    })
                    zone_manager.record_visitor_entry(cid, pid)
                    confirmed_visitor_tracks.add(cid)
                    if pid and not str(pid).startswith("PID_"):
                        cross_cam_tracker.get_or_register_visitor(
                            person_id=pid,
                            local_track_id=cid,
                            local_start_ts=track_start_times.get(cid, cdata.get("crossed_ts", now_ts)),
                            camera_channel=camera_channel,
                            now_ts=now_ts,
                        )
                    pid_desc = f" (PID: {pid})" if pid else " (PID: Unresolved)"
                    print(f"[--> VISITOR ENTRY DETECTED] Customer #{cid}{pid_desc} sustained presence for >= {ENTRY_CONFIRM_SECONDS:.1f}s! Confirmed Footfall: {zone_manager.attendance_total}")
                    sync_client.send_entry_event(tracker_id=str(cid), confidence=0.94, person_id=pid)

                    # Same unbroken track that crossed out moments ago (never lost since, so the number
                    # was not handed to someone else): the backend resumes that exit's visitor.
                    exit_ts = recent_track_exits.pop(cid, None)
                    same_track_bounce = bool(
                        exit_ts is not None
                        and 0.0 <= now_ts - exit_ts <= SAME_TRACK_REENTRY_WINDOW_S
                        and track_start_times.get(cid, now_ts) <= exit_ts
                    )

                    # Extract best full-body portrait snapshot to send to visitor registry
                    snap_info = track_best_snapshots.get(cid)
                    port_img = snap_info.get("portrait") if snap_info else None
                    port_full = bool(snap_info.get("full_body")) if snap_info else False
                    if not port_full and cdata.get("full_body_crop") is not None:
                        # A cut-off close-up loses to the best full-body frame of the confirmation window.
                        port_img, port_full = cdata["full_body_crop"], True
                    if port_img is None:
                        c_box = tracked_objects.get(cid)
                        if c_box is not None:
                            port_img = extract_visitor_body_crop(get_clean_frame(), c_box)
                            port_full = is_full_body_box(c_box, (h, w))
                        else:
                            port_img = cdata.get("crossing_crop")
                            port_full = is_full_body_box(cdata.get("box"), (h, w))

                    b64_v: Optional[PendingJpeg] = None  # JPEG-encoded later by the sync worker
                    if port_img is not None and port_img.size > 0:
                        try:
                            b64_v = PendingJpeg(port_img, quality=95)
                        except Exception as e:
                            print(f"[!] Warning: Failed to capture portrait crop: {e}")

                    c_box_now = tracked_objects.get(cid, cdata.get("box"))
                    if port_img is not None and port_img.size > 0:
                        clothing = estimate_torso_appearance(port_img, (0, 0, port_img.shape[1], port_img.shape[0]))
                    elif c_box_now:
                        clothing = estimate_torso_appearance(get_clean_frame(), c_box_now)
                    else:
                        clothing = "Walk-in Visitor"
                    sec_m = zone_manager.find_section_for_box(c_box_now) if c_box_now else None
                    z_name = sec_m[1] if sec_m else "Main Showroom"
                    track_emb = identity_manager.track_embeddings.get(str(cid))
                    if track_emb is None and isinstance(cid, int):
                        track_emb = identity_manager.track_embeddings.get(cid)
                    emb_list = track_emb.tolist() if (track_emb is not None and hasattr(track_emb, "tolist")) else None

                    # ALWAYS dispatch visitor detection to backend to guarantee the visitor is logged
                    sync_client.send_visitor_detect(
                        face_image_base64=b64_v,
                        tracker_id=str(cid),
                        person_id=pid,
                        confidence=0.92,
                        appearance=clothing,
                        zone=z_name,
                        face_embedding=emb_list,
                        same_track_as_last_exit=same_track_bounce,
                    )
                    if same_track_bounce:
                        log_exit_debug({"stage": "edge_same_track_reentry", "track": cid, "person_id": pid,
                                        "since_exit_s": round(now_ts - exit_ts, 1)})
                    notified_track_ids.add(cid)
                    if port_img is not None and port_img.size > 0:
                        track_best_snapshots[cid] = {
                            "best_score": 0.40,
                            "last_sent_ts": now_ts,
                            "sent_count": 1,
                            "first_seen_ts": now_ts,
                            "person_id": pid,
                            "portrait": port_img,
                            "full_body": port_full,
                        }

            profiler.mark("entry_confirm")

            # ---------------------------------------------------------------
            # Standalone Seated Staff Tracking & Verification
            # Detects and persistently locks onto seated employees behind partitions
            # Strictly filters out bags, backpacks, cushions, clothing textures, and cups
            # ---------------------------------------------------------------
            if allow_standalone_faces:
                # 0. Suppress any detected face that falls within or near ANY active YOLO tracked person
                active_person_boxes = list(tracked_objects.values())
                currently_active_staff = {
                    employee_recognizer.get_employee_id(str(atid))
                    for atid in tracked_objects.keys()
                }

                for face in all_detected_faces:
                    if face.get("matched", False):
                        continue
                    fcx, fcy = face["center"]
                    # If this face is inside or around any active YOLO person box, mark matched to prevent duplicate tracking
                    for pbox in active_person_boxes:
                        px1, py1, px2, py2 = pbox
                        if (px1 - 25 <= fcx <= px2 + 25) and (py1 - 25 <= fcy <= py2 + 25):
                            face["matched"] = True
                            break

                for face in all_detected_faces:
                    if face.get("matched", False):
                        continue

                    sfx, sfy, sfw, sfh = face["box"]
                    lms = face.get("landmarks", [])

                    # 1. Strict facial geometry validation: Rejects non-face objects (bags, cushions, screen reflections)
                    # Standalone faces require stricter eye distance to reject glossy screen glare
                    if not is_valid_facial_geometry(lms, min_eye_dist=12.0):
                        continue

                    # 2. Strict human face dimension & confidence checks (standalone faces must be >= 65% conf to eliminate screen glare)
                    min_standalone_conf = max(0.65, face_confidence)
                    if face["conf"] < min_standalone_conf or sfw < 26 or sfh < 26 or not (0.50 <= sfw / max(1.0, sfh) <= 1.8):
                        continue

                    sbx1 = max(0, int(sfx))
                    sby1 = max(0, int(sfy))
                    sbx2 = min(w, int(sfx + sfw))
                    sby2 = min(h, int(sfy + sfh))
                    if sbx2 <= sbx1 + 10 or sby2 <= sby1 + 10:
                        continue

                    fcx, fcy = (sbx1 + sbx2) * 0.5, (sby1 + sby2) * 0.5

                    # 3. Check if this face matches an existing actively tracked seated employee
                    matched_seated_id = None
                    for eid, s_track in seated_staff_tracks.items():
                        # If this employee is now actively tracked by YOLO person tracker, drop from seated_staff_tracks
                        if eid in currently_active_staff:
                            continue
                        obx1, oby1, obx2, oby2 = s_track["box"]
                        ocx, ocy = (obx1 + obx2) * 0.5, (oby1 + oby2) * 0.5
                        if math.hypot(fcx - ocx, fcy - ocy) < 75.0:
                            matched_seated_id = eid
                            break

                    if matched_seated_id:
                        # Smooth coordinates with EMA and refresh persistence timer
                        old_box = seated_staff_tracks[matched_seated_id]["box"]
                        sm_bx1 = int(0.70 * sbx1 + 0.30 * old_box[0])
                        sm_by1 = int(0.70 * sby1 + 0.30 * old_box[1])
                        sm_bx2 = int(0.70 * sbx2 + 0.30 * old_box[2])
                        sm_by2 = int(0.70 * sby2 + 0.30 * old_box[3])
                        seated_staff_tracks[matched_seated_id]["box"] = (sm_bx1, sm_by1, sm_bx2, sm_by2)
                        seated_staff_tracks[matched_seated_id]["last_seen"] = now_ts
                        seated_staff_tracks[matched_seated_id]["conf"] = face["conf"]
                        if lms:
                            seated_staff_tracks[matched_seated_id]["landmarks"] = lms
                        face["matched"] = True
                        continue

                    # 4. If not yet tracked, run biometric identification against employee database
                    s_crop = frame[sby1:sby2, sbx1:sbx2]
                    s_crop_lms = [(int(lx - sbx1), int(ly - sby1)) for (lx, ly) in lms] if lms else None
                    temp_tid = f"seated_spot_{int(fcx // 40)}_{int(fcy // 40)}"
                    s_last_att = track_last_recognition_attempt.get(temp_tid, 0.0)

                    if now_ts - s_last_att >= 0.40:
                        track_last_recognition_attempt[temp_tid] = now_ts
                        s_match = employee_recognizer.evaluate_track_face(
                            tracker_id=temp_tid,
                            face_crop=s_crop,
                            face_conf=float(face["conf"]),
                            landmarks=s_crop_lms,
                            full_image=frame,
                            raw_landmarks=lms,
                        )

                        if s_match:
                            s_emp_id, s_emp_conf = s_match
                            # NEVER assign if this employee is ALREADY actively tracked by the primary YOLO tracker!
                            if s_emp_id in currently_active_staff:
                                face["matched"] = True
                                continue
                            emp_name = employee_names.get(s_emp_id, s_emp_id)
                            seated_staff_tracks[s_emp_id] = {
                                "box": (sbx1, sby1, sbx2, sby2),
                                "landmarks": lms,
                                "emp_id": s_emp_id,
                                "emp_name": emp_name,
                                "last_seen": now_ts,
                                "conf": face["conf"],
                                "tracker_id": temp_tid,
                            }
                            face["matched"] = True
                            record_staff_face_punch(s_emp_id, s_emp_conf, now_ts, face_box=(sbx1, sby1, sbx2, sby2))
                        elif face["conf"] >= 0.65:
                            # Draw visitor face bounding box and landmarks
                            cv2.rectangle(frame, (sbx1, sby1), (sbx2, sby2), (255, 30, 220), 2)
                            for (lx, ly) in lms:
                                if 0 <= lx < w and 0 <= ly < h:
                                    cv2.circle(frame, (lx, ly), 2, (0, 255, 255), -1)
                            slabel = f"Visitor Face {int(face['conf'] * 100)}%"
                            (slw, slh), _ = cv2.getTextSize(slabel, cv2.FONT_HERSHEY_SIMPLEX, 0.40, 1)
                            cv2.rectangle(frame, (sbx1, max(0, sby1 - 18)), (sbx1 + slw + 8, sby1), (15, 23, 42), -1)
                            cv2.putText(frame, slabel, (sbx1 + 4, max(12, sby1 - 5)), cv2.FONT_HERSHEY_SIMPLEX, 0.40, (255, 30, 220), 1, cv2.LINE_AA)

                            # Standalone face detected - visualized on HUD (entry line crossing required to register walk-in)
                            pass

                # 5. Render & Persist all confirmed Seated Staff across blinks/head-tilts for up to 3.5s
                for eid in list(seated_staff_tracks.keys()):
                    s_track = seated_staff_tracks[eid]
                    time_since_seen = now_ts - s_track["last_seen"]
                    # If this employee is now tracked by the primary YOLO tracker or timed out, cleanly remove
                    if eid in currently_active_staff or time_since_seen > 3.5:
                        employee_recognizer.on_track_lost(s_track.get("tracker_id", f"seated_{eid}"))
                        employee_recognizer.on_track_lost(str(eid))
                        employee_dept_tracker.on_employee_lost(str(eid), now_ts)
                        del seated_staff_tracks[eid]
                        continue

                    bx1, by1, bx2, by2 = s_track["box"]
                    ename = s_track["emp_name"]
                    econf = s_track["conf"]
                    visible_staff_this_frame.add(eid)

                    # Update seated employee department presence & dwell
                    s_dept = zone_manager.find_section_for_box((bx1, by1, bx2, by2))
                    employee_dept_tracker.update_employee_presence(eid, ename, s_dept, now_ts, track_id=s_track.get("tracker_id"))
                    if s_dept:
                        s_sid = s_dept[0]
                        if zone_manager.live_occupancy.get(s_sid, 0) == 0:
                            zone_manager.live_occupancy[s_sid] = 1

                    # Golden Yellow Bounding Box for Staff
                    cv2.rectangle(frame, (bx1, by1), (bx2, by2), (0, 215, 255), 2)
                    for (lx, ly) in s_track.get("landmarks", []):
                        if 0 <= lx < w and 0 <= ly < h:
                            cv2.circle(frame, (lx, ly), 2, (0, 255, 255), -1)

                    s_dwell = employee_dept_tracker.get_active_dwell_info(eid, now_ts)
                    if s_dwell:
                        s_dname, s_ddig, _ = s_dwell
                        slabel = f"STAFF [{ename}] | In {s_dname}: {s_ddig} | Face {int(econf * 100)}%"
                    else:
                        slabel = f"STAFF [{ename}] | Face {int(econf * 100)}%"
                    (slw, slh), _ = cv2.getTextSize(slabel, cv2.FONT_HERSHEY_SIMPLEX, 0.40, 1)
                    cv2.rectangle(frame, (bx1, max(0, by1 - 18)), (bx1 + slw + 8, by1), (15, 23, 42), -1)
                    cv2.putText(frame, slabel, (bx1 + 4, max(12, by1 - 5)), cv2.FONT_HERSHEY_SIMPLEX, 0.40, (0, 215, 255), 1, cv2.LINE_AA)

            # Check for inactive staff who left camera view
            employee_dept_tracker.tick_inactive_employees(visible_staff_this_frame, now_ts)
            profiler.mark("seated_staff")

            if headless:
                # render_overlay() keeps the zone geometry's frame size current in GUI mode
                if w != zone_manager.frame_w:
                    zone_manager.frame_w = w
                    zone_manager.frame_h = h
                profiler.end()
                continue

            # 3. Render User-Drawn Sections, Entry Line, and Interactive Clickable Top Toolbar
            frame = zone_manager.render_overlay(frame)

            # 4. Zero-Lag Bottom Status & Telemetry Ribbon (auto-wraps to 2 lines when needed)
            if show_hud:
                hw_tag = f"[{device.upper()}]"
                sec_badges = "  |  ".join([f"{s['name'].split()[0]}: {zone_manager.section_totals.get(s['id'], 0)}" for s in zone_manager.sections])
                sec_str = f"  |  {sec_badges}" if sec_badges else ""
                staff_hud = employee_dept_tracker.get_all_active_summary(now_ts)
                staff_hud_str = f"  |  Staff: {staff_hud}" if staff_hud else ""
                telemetry_line = f"{hw_tag} FPS: {fps:.1f}  |  Visitors: {zone_manager.attendance_total}{sec_str}{staff_hud_str}"
                keys_line = "Keys: [1] Line  [2-9] Zones  [E] Exit  [M] Move/Size  [X] Clear  [D] Flip Dir  [B] Boxes  [C] Reset  [Q] Quit"
                combined_line = f"{telemetry_line}  |  {keys_line}"
                (cw, _), _ = cv2.getTextSize(combined_line, cv2.FONT_HERSHEY_SIMPLEX, 0.40, 1)
                if cw <= w - 30:
                    hud_lines = [combined_line]
                else:
                    hud_lines = [
                        ZoneManager._truncate_text_to_width(telemetry_line, max(60, w - 30), 0.40),
                        ZoneManager._truncate_text_to_width(keys_line, max(60, w - 30), 0.40),
                    ]

                bot_h = 28 if len(hud_lines) == 1 else 46
                if h > bot_h:
                    bot_roi = frame[h - bot_h:h, 0:w]
                    bot_bg = np.full_like(bot_roi, (10, 15, 26), dtype=np.uint8)
                    cv2.addWeighted(bot_bg, 0.85, bot_roi, 0.15, 0, bot_roi)

                if len(hud_lines) == 1:
                    cv2.putText(frame, hud_lines[0], (15, h - 9), cv2.FONT_HERSHEY_SIMPLEX, 0.40, (200, 225, 255), 1, cv2.LINE_AA)
                else:
                    cv2.putText(frame, hud_lines[0], (15, h - 27), cv2.FONT_HERSHEY_SIMPLEX, 0.40, (200, 225, 255), 1, cv2.LINE_AA)
                    cv2.putText(frame, hud_lines[1], (15, h - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.38, (148, 163, 184), 1, cv2.LINE_AA)

            # Hand the finished frame to the window thread and move straight on to the next one.
            display.show(frame)
            profiler.mark("render")
            profiler.end()
            if display.quit_event.is_set():  # 'q' or ESC
                break
            for key in display.take_keys():
                if key == ord('1'):
                    zone_manager.active_tool = "entry_line"
                    zone_manager.status_msg = "Selected: [1. DRAW ENTRY LINE] - Click & Drag across entrance"
                    zone_manager.status_timer = 150
                    print("[*] Tool switched to: [Entry Line]")
                elif ord('2') <= key <= ord('9'):
                    sec_idx = key - ord('2')
                    if sec_idx < len(zone_manager.sections):
                        s = zone_manager.sections[sec_idx]
                        zone_manager.active_tool = s["id"]
                        zone_manager.status_msg = f"Selected: [{sec_idx+2}. DRAW {s['name'].upper()}] - Click & Drag box over area"
                        zone_manager.status_timer = 150
                        print(f"[*] Tool switched to: [{s['name']}]")
                elif key in (ord('e'), ord('E')):
                    zone_manager._edit_op = None
                    zone_manager.active_tool = "employee_exit"
                    zone_manager.status_msg = "Selected: [E. DRAW EMPLOYEE EXIT ZONE] - Click & Drag box (employees inside auto-checkout)"
                    zone_manager.status_timer = 150
                    print("[*] Tool switched to: [Employee Exit Zone]")
                elif key in (ord('m'), ord('M')):
                    zone_manager.toggle_edit_mode()
                elif key in (ord('x'), ord('X')):
                    zone_manager.toggle_clear_one_mode()
                elif key in (ord('d'), ord('D')):
                    zone_manager.flip_direction()
                elif key in (ord('b'), ord('B')):
                    zone_manager.show_boxes = not getattr(zone_manager, "show_boxes", True)
                    state_str = "SHOWN" if zone_manager.show_boxes else "HIDDEN"
                    zone_manager.status_msg = f"[*] Department overlay boxes: {state_str} (Press [B] to toggle)"
                    zone_manager.status_timer = 140
                    print(f"[*] Department overlay boxes: {state_str}")
                elif key in (ord('c'), ord('C')):
                    zone_manager.reset_counts()
                elif key in (ord('r'), ord('R')):
                    zone_manager.clear_all()
                elif key in (ord('s'), ord('S')):
                    zone_manager.save_to_config()
                    zone_manager.status_msg = "[+] Configuration saved to camera_config.json!"
                    zone_manager.status_timer = 120
                    print("[*] Configuration saved to camera_config.json")
                elif key in (ord('+'), ord('='), ord(']')):  # Increase face box size
                    face_scale = round(min(2.5, face_scale + 0.10), 2)
                    print(f"[*] Face box scale adjusted: {face_scale:.2f}x")
                elif key in (ord('-'), ord('_'), ord('[')):  # Decrease face box size
                    face_scale = round(max(0.6, face_scale - 0.10), 2)
                    print(f"[*] Face box scale adjusted: {face_scale:.2f}x")
                elif key in (ord('m'), ord('M')):  # Toggle anti-jitter smoothing
                    smoother.enabled = not smoother.enabled
                    print(f"[*] Anti-jitter Box Smoothing: {'ON' if smoother.enabled else 'OFF'}")
                elif key in (ord('f'), ord('F')):  # Toggle head fallback
                    show_head_fallback = not show_head_fallback
                    print(f"[*] Head fallback when face is turned away: {'ON' if show_head_fallback else 'OFF (AI Faces Only)'}")
                elif key in (ord('h'), ord('H')):  # Toggle HUD
                    show_hud = not show_hud
                    print(f"[*] Virtual entry line & sections: {'ON' if show_entry_line else 'OFF'}")
                elif key in (ord('h'), ord('H')):  # Toggle HUD
                    show_hud = not show_hud

    except KeyboardInterrupt:
        print("\n[*] Exiting on user interrupt...")
    finally:
        reader.release()
        if biometric_reloader is not None:
            biometric_reloader.stop()
        if display is not None:
            display.stop()
        sync_client.stop()
        try:
            cross_cam_tracker.flush()
        except Exception as flush_err:
            print(f"[!] Cross-camera state flush failed: {flush_err}")
        employee_dept_tracker.finalize_all(time.time())
        print(f"\n[+] Local detection finished. Total Attendance: {zone_manager.attendance_total}, Section visits: {zone_manager.section_totals}")


# ---------------------------------------------------------------------------
# CLI Argument Parser
# ---------------------------------------------------------------------------
def load_camera_config() -> dict:
    """Loads camera_config.json (or camera_config.example.json fallback) if available in working directory or bundle."""
    config_path = get_resource_path("camera_config.json")
    if os.path.exists(config_path):
        try:
            with open(config_path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as e:
            print(f"[!] Warning: Failed to parse camera_config.json: {e}")
    # Fallback to example configuration if user config not yet created
    example_path = get_resource_path("camera_config.example.json")
    if os.path.exists(example_path):
        try:
            with open(example_path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {}


def _load_dotenv_vars(env_path: str = ".env") -> Dict[str, str]:
    """Read key=value pairs from .env without overriding existing process env vars."""
    vals: Dict[str, str] = {}
    if not os.path.exists(env_path):
        return vals
    try:
        with open(env_path, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                vals[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return vals


def resolve_server_api_url(config: Dict[str, Any]) -> str:
    """Resolve FastAPI URL using SERVER=LOCAL|PROD (process env first, then .env)."""
    dotenv_vals = _load_dotenv_vars()
    mode = (os.environ.get("SERVER") or dotenv_vals.get("SERVER") or "LOCAL").strip().upper()
    if mode == "PROD":
        return (
            os.environ.get("PROD_API_URL")
            or dotenv_vals.get("PROD_API_URL")
            or "https://your-domain.com"
        ).rstrip("/")
    return (
        os.environ.get("LOCAL_API_URL")
        or dotenv_vals.get("LOCAL_API_URL")
        or config.get("api_url")
        or "http://127.0.0.1:8000"
    ).rstrip("/")


def main():
    config = load_camera_config()
    cameras_map = config.get("cameras", {})
    default_ch = config.get("default_channel", "101")

    parser = argparse.ArgumentParser(
        description="Local AI Video Processor and Person Detection Engine"
    )
    parser.add_argument(
        "channel_args",
        nargs="*",
        default=[],
        help="Showroom camera channel (e.g. 101, 201) and/or optional version keyword ('v2' or 'v1')",
    )
    parser.add_argument(
        "--v2",
        action="store_true",
        help="Run in v2 mode using RF-DETR (Roboflow Detection Transformer)",
    )
    parser.add_argument(
        "--v1",
        action="store_true",
        help="Run in v1 mode using YOLO",
    )
    parser.add_argument(
        "--channel",
        "--cam",
        dest="channel_flag",
        type=str,
        default=None,
        help="Showroom camera channel number (e.g. 101, 201, 301, 401)",
    )
    parser.add_argument(
        "--source",
        type=str,
        default=None,
        help="Video source: RTSP stream URL, video file path, or webcam index (e.g. '0')",
    )
    parser.add_argument(
        "--camera-id",
        type=str,
        default=None,
        help="Camera UUID in backend database",
    )
    parser.add_argument(
        "--api-url",
        type=str,
        default=resolve_server_api_url(config),
        help="FastAPI backend URL for footfall synchronization (controlled by SERVER=LOCAL|PROD in .env)",
    )
    parser.add_argument(
        "--line-y",
        type=float,
        default=config.get("line_y", 0.55),
        help="Virtual entry line Y position as fraction of frame height (default: 0.55)",
    )
    parser.add_argument(
        "--direction",
        type=str,
        choices=["top_to_bottom", "bottom_to_top"],
        default=config.get("direction", "top_to_bottom"),
        help="Entry crossing direction (default: 'top_to_bottom')",
    )
    parser.add_argument(
        "--conf",
        type=float,
        default=float(config.get("confidence", 0.31)),
        help="Person detection confidence threshold (default: 0.31)",
    )
    parser.add_argument(
        "--imgsz",
        type=int,
        default=int(config.get("imgsz", 1024)),
        help="Inference input resolution in pixels (default: 1024)",
    )
    parser.add_argument(
        "--cpu-threads",
        type=int,
        default=DEFAULT_CPU_THREADS,
        help=f"CPU threads per library pool for this camera process (default: {DEFAULT_CPU_THREADS}; "
             "0 = library defaults, use it if a face/body model falls back to CPU)",
    )
    parser.add_argument(
        "--model-type",
        type=str,
        choices=["auto", "yolo", "rtmdet", "rf-detr", "rtdetr"],
        default=config.get("model_type", "yolo"),
        help="Detector model architecture: 'yolo' (default), 'rtmdet', 'rf-detr', 'rtdetr', or 'auto'",
    )
    parser.add_argument(
        "--rf-detr-variant",
        type=str,
        choices=["nano", "small", "medium", "base", "large"],
        default=config.get("rf_detr_variant", "small"),
        help="Roboflow RF-DETR model variant (default: 'small')",
    )
    parser.add_argument(
        "--model",
        type=str,
        default=config.get("model", "models/yolo26s.pt"),
        help="Path to detector weights checkpoint (default: 'models/yolo26s.pt')",
    )
    parser.add_argument(
        "--show-line",
        action="store_true",
        default=config.get("show_entry_line", False),
        help="Display and calculate virtual entry line crossings (default: False)",
    )
    parser.add_argument(
        "--face-scale",
        type=float,
        default=float(config.get("face_scale", 1.05)),
        help="Face bounding box scale multiplier (default: 1.05, adjust with +/- in window)",
    )
    parser.add_argument(
        "--face-model",
        type=str,
        default=config.get("face_model", "models/scrfd_2.5g_bnkps.pt"),
        help="Path to SCRFD or YuNet neural face model file (default: 'models/scrfd_2.5g_bnkps.pt')",
    )
    parser.add_argument(
        "--face-conf",
        type=float,
        default=float(config.get("face_confidence", 0.36)),
        help="Neural face detection confidence threshold (default: 0.36)",
    )
    parser.add_argument(
        "--sim-thresh",
        type=float,
        default=float(config.get("face_similarity_threshold", settings.FACE_SIMILARITY_THRESHOLD)),
        help="Biometric face cosine similarity threshold for staff identification (default: 0.32)",
    )
    parser.add_argument(
        "--standalone-faces",
        action="store_true",
        default=config.get("allow_standalone_faces", False),
        help="Enable detection of standalone faces behind cubicle partitions (default: False)",
    )
    parser.add_argument(
        "--head-fallback",
        action="store_true",
        default=bool(config.get("show_head_fallback", False)),
        help="Enable synthetic anatomical head box fallback when face is turned away (default: False)",
    )
    parser.add_argument(
        "--no-head-fallback",
        action="store_true",
        help="Disable anatomical head fallback when face is turned away (shows AI faces only)",
    )
    parser.add_argument(
        "--no-smoothing",
        action="store_true",
        default=not bool(config.get("box_smoothing", True)),
        help="Disable anti-jitter bounding box smoothing and face hysteresis filter",
    )
    parser.add_argument(
        "--smoothing-alpha",
        type=float,
        default=float(config.get("smoothing_alpha", 0.35)),
        help="EMA smoothing alpha factor between 0.1 and 1.0 (default: 0.35)",
    )
    parser.add_argument(
        "--face-persistence",
        type=int,
        default=int(config.get("face_persistence", 8)),
        help="Number of frames to buffer face detections across drops (default: 8)",
    )
    parser.add_argument(
        "--body-persistence",
        type=int,
        default=int(config.get("body_persistence", 26)),
        help="Number of missing frames before an un-detected person track is purged (default: 6)",
    )
    parser.add_argument(
        "--max-visual-coast",
        type=int,
        default=int(config.get("max_visual_coast", 20)),
        help="Max frames to visually display coasted bounding boxes when detection is lost (default: 2)",
    )
    parser.add_argument(
        "--min-feet-y",
        type=float,
        default=float(config.get("min_feet_y", 0.20)),
        help="Minimum normalized ground/feet Y position (filters out hanging decorations/ceiling objects) (default: 0.20)",
    )
    parser.add_argument(
        "--deadband",
        type=float,
        default=float(config.get("deadband_px", 6.0)),
        help="Pixel displacement deadband below which stationary boxes freeze (default: 6.0)",
    )
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run without displaying local OpenCV window (service/background mode)",
    )
    parser.add_argument(
        "--profile-interval",
        type=float,
        default=30.0,
        help="Seconds between per-stage loop timing summaries (console + logs/stage_timing_<channel>.jsonl); 0 disables (default: 30)",
    )
    parser.add_argument(
        "--max-fps",
        type=float,
        default=None,
        help="Cap this camera's processing rate so the shared GPU goes to busier cameras; frame-counted "
             "track buffers are rescaled to keep their duration in seconds. 0 = unlimited "
             "(default: camera's 'max_fps' in camera_config.json, else global 'max_fps', else 0)",
    )
    parser.add_argument(
        "--idle-fps",
        type=float,
        default=None,
        help="Processing rate while the camera sees nobody (no person, no lost track, no pending entry); "
             "full rate resumes on the next detection. 0 = off "
             "(default: camera's 'idle_fps' in camera_config.json, else global 'idle_fps', else 0)",
    )
    parser.add_argument(
        "--tracker",
        type=str,
        default=config.get("tracker", settings.TRACKER_TYPE),
        help="Multi-object tracker configuration: 'bytetrack', 'botsort', or path to tracker YAML (default: bytetrack.yaml)",
    )

    args = parser.parse_args()
    apply_cpu_thread_cap(max(0, int(args.cpu_threads)))

    # Process positional arguments for channel and version keyword (e.g. '201', 'v2')
    raw_pos = [str(a).strip() for a in args.channel_args]
    has_v2_keyword = args.v2 or any(p.lower() == 'v2' for p in raw_pos)
    has_v1_keyword = args.v1 or any(p.lower() == 'v1' for p in raw_pos)

    # Extract channel from positional arguments (ignoring 'v1' / 'v2')
    channel_candidates = [p for p in raw_pos if p.lower() not in ('v1', 'v2')]
    target_channel = args.channel_flag or (channel_candidates[0] if channel_candidates else None)

    # Resolve model type: explicit keyword > CLI flag > settings default
    if has_v2_keyword:
        resolved_model_type = 'rf-detr'
    elif has_v1_keyword:
        resolved_model_type = 'yolo'
    elif args.model_type != 'auto':
        resolved_model_type = args.model_type
    else:
        resolved_model_type = getattr(settings, 'DETECTION_MODEL_TYPE', 'yolo')
    
    # If target channel is provided and matches config
    selected_cam = None
    if target_channel and str(target_channel) in cameras_map:
        selected_cam = cameras_map[str(target_channel)]
        print(f"[*] Selected camera channel: {target_channel} ({selected_cam.get('name', '')})")
    elif not target_channel and not args.source and default_ch in cameras_map:
        target_channel = default_ch
        selected_cam = cameras_map[default_ch]
        ch_name = selected_cam.get('name', default_ch)
        print(f"[*] Using default camera channel: {target_channel} ({ch_name})")

    resolved_source = args.source
    resolved_camera_id = args.camera_id

    entry_line_cfg = None
    sections_cfg = None
    exit_zone_cfg = None
    if selected_cam:
        if not resolved_source:
            resolved_source = selected_cam.get("source")
        if not resolved_camera_id:
            resolved_camera_id = selected_cam.get("camera_id")
        entry_line_cfg = selected_cam.get("entry_line")
        sections_cfg = selected_cam.get("sections")
        exclusion_zones_cfg = selected_cam.get("exclusion_zones")
        exit_zone_cfg = selected_cam.get("exit_zone")
    else:
        exclusion_zones_cfg = config.get("exclusion_zones")

    # Final fallbacks if no channel matched and no args given
    if not resolved_source:
        resolved_source = "0"
    if not resolved_camera_id:
        resolved_camera_id = "88970b31-d885-4fd5-a24a-bdc969c96240"

    resolved_channel = str(target_channel or "201")
    resolved_tracker = selected_cam.get("tracker") if selected_cam else None
    if not resolved_tracker:
        resolved_tracker = args.tracker

    resolved_min_feet_y = float(selected_cam.get("min_feet_y", args.min_feet_y)) if selected_cam and "min_feet_y" in selected_cam else args.min_feet_y
    resolved_conf = float(selected_cam.get("confidence", args.conf)) if selected_cam and "confidence" in selected_cam else args.conf
    resolved_standalone_faces = bool(selected_cam.get("allow_standalone_faces", args.standalone_faces)) if selected_cam and "allow_standalone_faces" in selected_cam else args.standalone_faces
    resolved_is_entrance = bool(selected_cam.get("is_entrance", resolved_channel == "101")) if selected_cam else (resolved_channel == "101")
    resolved_is_exit = bool(selected_cam.get("is_exit", False)) if selected_cam else False
    resolved_camera_name = selected_cam.get("name", f"Showroom Camera {resolved_channel}") if selected_cam else f"Showroom Camera {resolved_channel}"
    resolved_cutoff = (
        float(selected_cam.get("waiting_cutoff_seconds", config.get("waiting_cutoff_seconds", 900.0)))
        if selected_cam
        else float(config.get("waiting_cutoff_seconds", 900.0))
    )
    resolved_static_decor = (
        float(selected_cam.get("static_decor_seconds", config.get("static_decor_seconds", 35.0)))
        if selected_cam
        else float(config.get("static_decor_seconds", 35.0))
    )

    def _resolve_rate(cli_value: Optional[float], key: str) -> float:
        if cli_value is not None:
            return float(cli_value)
        if selected_cam and key in selected_cam:
            return float(selected_cam.get(key) or 0.0)
        return float(config.get(key, 0.0) or 0.0)

    resolved_max_fps = _resolve_rate(args.max_fps, "max_fps")
    resolved_idle_fps = _resolve_rate(args.idle_fps, "idle_fps")

    run_local_detector(
        source=resolved_source,
        camera_id=resolved_camera_id,
        api_url=args.api_url,
        line_ratio=args.line_y,
        direction=args.direction,
        confidence_thresh=resolved_conf,
        model_path=args.model,
        headless=args.headless,
        show_entry_line=args.show_line,
        face_scale=args.face_scale,
        face_model_path=args.face_model,
        face_confidence=args.face_conf,
        show_head_fallback=args.head_fallback and not args.no_head_fallback,
        allow_standalone_faces=resolved_standalone_faces,
        imgsz=args.imgsz,
        box_smoothing=not args.no_smoothing,
        smoothing_alpha=args.smoothing_alpha,
        face_persistence=args.face_persistence,
        body_persistence=args.body_persistence,
        max_visual_coast=args.max_visual_coast,
        deadband_px=args.deadband,
        min_feet_y=resolved_min_feet_y,
        camera_channel=resolved_channel,
        similarity_thresh=args.sim_thresh,
        entry_line_cfg=entry_line_cfg,
        sections_cfg=sections_cfg,
        exclusion_zones=exclusion_zones_cfg,
        tracker_name=resolved_tracker,
        model_type=resolved_model_type,
        rf_detr_variant=args.rf_detr_variant,
        is_entrance=resolved_is_entrance,
        is_exit=resolved_is_exit,
        exit_zone_cfg=exit_zone_cfg,
        camera_name=resolved_camera_name,
        waiting_cutoff_seconds=resolved_cutoff,
        static_decor_seconds=resolved_static_decor,
        profile_interval=args.profile_interval,
        max_fps=resolved_max_fps,
        idle_fps=resolved_idle_fps,
    )


if __name__ == "__main__":
    main()

