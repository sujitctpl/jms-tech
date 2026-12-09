"""Snapshots travel through the sync queue raw (PendingJpeg) and are JPEG/base64-encoded on the sync
worker thread, not on the main detection loop. What reaches the backend (or the on-disk spill) must
still be a plain base64 JPEG string."""
import base64
import json
import time

import cv2
import numpy as np

import local_detector
from local_detector import DashboardSyncClient, PendingJpeg, resolve_pending_images
from tests.test_sync_retry import _free_port, _start_backend, _wait


def _image(h: int = 120, w: int = 60, value: int = 90) -> np.ndarray:
    img = np.full((h, w, 3), value, dtype=np.uint8)
    img[: h // 2] = 200  # some structure so the JPEG is not trivial
    return img


def _decode(b64: str) -> np.ndarray:
    buf = np.frombuffer(base64.b64decode(b64), dtype=np.uint8)
    img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
    assert img is not None, "payload is not a decodable JPEG"
    return img


def test_pending_jpeg_encodes_a_private_copy_once():
    src = _image()
    pending = PendingJpeg(src, quality=95)
    src[:] = 0  # the main loop reusing its buffer must not change the queued snapshot

    b64 = pending.to_base64()
    decoded = _decode(b64)
    assert decoded.shape == (120, 60, 3)
    assert decoded.mean() > 100
    assert pending.image is None  # raw pixels released after encoding
    assert pending.to_base64() == b64  # cached, not re-encoded


def test_resolve_only_touches_image_fields():
    payload = {
        "face_image_base64": PendingJpeg(_image()),
        "exit_image_base64": None,
        "snapshot_base64": "already-a-string",
        "tracker_id": "7",
    }
    resolve_pending_images(payload)
    assert isinstance(payload["face_image_base64"], str)
    _decode(payload["face_image_base64"])
    assert payload["exit_image_base64"] is None
    assert payload["snapshot_base64"] == "already-a-string"
    assert payload["tracker_id"] == "7"


def test_worker_sends_base64_jpegs_to_backend(monkeypatch):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    port = _free_port()
    received: list = []
    server = _start_backend(port, 200, received)
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test")
    try:
        client.send_visitor_detect(face_image_base64=PendingJpeg(_image()), tracker_id="5")
        client.send_employee_punch_event("EMP-1", snapshot_base64=PendingJpeg(_image(), quality=90))
        client.send_visitor_zone_update(
            {"tracker_id": "5", "exit_time": "11:00 AM", "exit_image_base64": PendingJpeg(_image())}
        )
        assert _wait(lambda: len(received) == 3)
    finally:
        client.stop()
        server.shutdown()
        server.server_close()

    by_path = {path: body for path, body in received}
    _decode(by_path["/api/v1/visitors/detect"]["face_image_base64"])
    _decode(by_path["/api/v1/attendance/punch"]["snapshot_base64"])
    _decode(by_path["/api/v1/visitors/update-zone"]["exit_image_base64"])


def test_spilled_event_holds_encoded_string(monkeypatch, tmp_path):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    monkeypatch.setattr(DashboardSyncClient, "_RETRY_MAX_WAIT_S", 0.3)
    port = _free_port()  # nothing listening: every attempt is refused
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test")
    client.spill_path = str(tmp_path / "spill.jsonl")
    try:
        client.send_visitor_zone_update(
            {"tracker_id": "9", "exit_time": "11:05 AM", "exit_image_base64": PendingJpeg(_image())}
        )
        assert _wait(lambda: (tmp_path / "spill.jsonl").exists(), timeout=10.0)
    finally:
        client.stop()

    line = (tmp_path / "spill.jsonl").read_text(encoding="utf-8").splitlines()[-1]
    spilled = json.loads(line)
    _decode(spilled["payload"]["exit_image_base64"])


def test_backlogged_queue_encodes_on_enqueue():
    client = DashboardSyncClient("http://127.0.0.1:9", "cam-test")
    client.stop()
    client.worker_thread.join(timeout=3.0)
    assert not client.worker_thread.is_alive()

    # Below the backlog limit the image waits raw for the worker
    client.send_visitor_detect(face_image_base64=PendingJpeg(_image()), tracker_id="1")
    _, first = client.queue.queue[-1]
    assert isinstance(first["face_image_base64"], PendingJpeg)

    while client.queue.qsize() < DashboardSyncClient._ENCODE_INLINE_BACKLOG:
        client.queue.put_nowait(("heartbeat", {}))

    # Backend stuck: encode now so the queue holds compact strings, not raw crops
    client.send_visitor_detect(face_image_base64=PendingJpeg(_image()), tracker_id="2")
    _, last = client.queue.queue[-1]
    assert isinstance(last["face_image_base64"], str)
    _decode(last["face_image_base64"])
