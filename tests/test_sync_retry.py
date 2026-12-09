"""Edge -> backend sync must survive a backend restart (uvicorn --reload, crash) without losing visitors.

At 13:00-13:02 on 2026-11-25 every send failed with "connection refused" during a backend reload and the
detector dropped those entries for good (a visitor's entry never appeared on the dashboard).
"""
import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import local_detector
from local_detector import DashboardSyncClient


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start_backend(port: int, status: int, received: list) -> HTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            received.append((self.path, json.loads(body)))
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"person_id": "VIS-2026-1099"}).encode())

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _wait(cond, timeout=15.0):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.05)
    return False


def test_entry_is_held_and_delivered_in_order_after_backend_restart(monkeypatch):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    port = _free_port()
    registered = []
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test",
                                 on_visitor_registered=lambda t, p: registered.append((t, p)))
    try:
        client.send_visitor_detect(tracker_id="81", appearance="Black / Dark Attire")
        client.send_visitor_zone_update({"tracker_id": "81", "exit_time": "2026-11-25T07:32:00Z"})
        time.sleep(1.5)  # backend is down: first attempts are refused
        received: list = []
        server = _start_backend(port, 200, received)
        try:
            assert _wait(lambda: len(received) == 2)
            assert [path for path, _ in received] == ["/api/v1/visitors/detect", "/api/v1/visitors/update-zone"]
            # The worker only queues the returned ID; the main loop applies it via drain_registrations().
            assert _wait(lambda: client.drain_registrations() >= 0 and registered == [("81", "VIS-2026-1099")])
        finally:
            server.shutdown()
            server.server_close()
    finally:
        client.stop()


def test_backend_answer_is_not_retried(monkeypatch):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    port = _free_port()
    received: list = []
    server = _start_backend(port, 404, received)  # e.g. "no matching visitor" for an exit
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test")
    try:
        client.send_visitor_zone_update({"tracker_id": "12", "exit_time": "2026-11-25T07:25:37Z"})
        assert _wait(lambda: len(received) == 1)
        time.sleep(2.0)
        assert len(received) == 1
    finally:
        client.stop()
        server.shutdown()
        server.server_close()


def test_heartbeats_are_not_held_while_backend_is_down():
    port = _free_port()
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test")
    try:
        client.send_heartbeat(fps=10.0, frames_processed=1, current_persons=0, total_entries=0)
        assert _wait(lambda: client.queue.unfinished_tasks == 0, timeout=5.0)
    finally:
        client.stop()


def test_unreachable_classification():
    import urllib.error

    assert local_detector._is_unreachable_error(urllib.error.URLError(ConnectionRefusedError(10061, "refused")))
    assert local_detector._is_unreachable_error(urllib.error.URLError(
        "[WinError 10061] No connection could be made because the target machine actively refused it"))
    assert not local_detector._is_unreachable_error(TimeoutError("timed out"))  # may have been processed


def test_registration_is_applied_on_the_draining_thread_not_the_worker(monkeypatch):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    port = _free_port()
    received: list = []
    server = _start_backend(port, 200, received)
    calls = []
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test",
                                 on_visitor_registered=lambda t, p: calls.append((t, p, threading.current_thread())))
    try:
        client.send_visitor_detect(tracker_id="7")
        assert _wait(lambda: client.registrations.qsize() == 1)
        assert calls == []  # the worker never touches tracking state itself
        assert client.drain_registrations() == 1
        assert calls == [("7", "VIS-2026-1099", threading.current_thread())]
        assert client.drain_registrations() == 0
    finally:
        client.stop()
        server.shutdown()
        server.server_close()


def _spilled(client) -> list:
    try:
        with open(client.spill_path, encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]
    except FileNotFoundError:
        return []


def test_offline_mode_spills_without_waiting_and_replays_in_order(monkeypatch, tmp_path):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    monkeypatch.setattr(local_detector, "SPILL_DIR", str(tmp_path))
    monkeypatch.setattr(DashboardSyncClient, "_RETRY_MAX_WAIT_S", 1.0)
    # A refused connection costs ~2 s on Windows, so keep probes out of the way while it is down.
    monkeypatch.setattr(DashboardSyncClient, "_OFFLINE_PROBE_S", 60.0)
    port = _free_port()
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test")
    try:
        started = time.time()
        client.send_visitor_detect(tracker_id="1")
        client.send_visitor_zone_update({"tracker_id": "1", "exit_time": "10:01 AM"})
        client.send_visitor_detect(tracker_id="2")
        # Only the first event waits out the retry window (~5 s here: each refused connect costs ~2 s on
        # Windows); the rest go straight behind it on disk instead of waiting a window each.
        assert _wait(lambda: len(_spilled(client)) >= 1, timeout=15.0)
        first_spilled = time.time()
        assert _wait(lambda: len(_spilled(client)) == 3, timeout=5.0)
        assert time.time() - first_spilled < 2.0
        assert time.time() - started < 15.0
        assert [(e["event"], e["payload"]["tracker_id"]) for e in _spilled(client)] == [
            ("visitor_detect", "1"), ("visitor_zone_update", "1"), ("visitor_detect", "2")]

        received: list = []
        server = _start_backend(port, 200, received)
        monkeypatch.setattr(DashboardSyncClient, "_OFFLINE_PROBE_S", 0.2)
        client._last_probe = 0.0
        try:
            client.send_visitor_zone_update({"tracker_id": "2", "exit_time": "10:05 AM"})
            assert _wait(lambda: len([r for r in received if "heartbeat" not in r[0]]) == 4)
            events = [(path.rsplit("/", 1)[-1], body.get("tracker_id")) for path, body in received
                      if "heartbeat" not in path]
            assert events == [("detect", "1"), ("update-zone", "1"), ("detect", "2"), ("update-zone", "2")]
            assert _spilled(client) == []
        finally:
            server.shutdown()
            server.server_close()
    finally:
        client.stop()


def _stopped_client(port: int) -> DashboardSyncClient:
    client = DashboardSyncClient(f"http://127.0.0.1:{port}", "cam-test")
    client.stop()
    client.worker_thread.join(timeout=5.0)
    assert not client.worker_thread.is_alive()
    return client


def test_backlog_drops_heartbeats_but_never_entries_or_exits(monkeypatch):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    monkeypatch.setattr(DashboardSyncClient, "_DROPPABLE_BACKLOG", 3)
    client = _stopped_client(_free_port())
    for _ in range(5):
        client.send_heartbeat(fps=10.0, frames_processed=1, current_persons=0, total_entries=0)
    for i in range(5):
        client.send_entry_event(tracker_id=str(i))
        client.send_visitor_zone_update({"tracker_id": str(i), "exit_time": "10:00 AM"})
    kinds = [item[0] for item in list(client.queue.queue)]
    assert kinds.count("heartbeat") == 3
    assert kinds.count("entry") == 5 and kinds.count("visitor_zone_update") == 5


def test_full_spill_file_gives_up_dwell_updates_before_exits(monkeypatch, tmp_path):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    monkeypatch.setattr(local_detector, "SPILL_DIR", str(tmp_path))
    monkeypatch.setattr(local_detector, "SPILL_MAX_EVENTS", 3)
    client = _stopped_client(_free_port())
    client._spill("visitor_zone_update", {"tracker_id": "a"})  # dwell-only
    client._spill("visitor_zone_update", {"tracker_id": "b", "exit_time": "10:00 AM"})
    client._spill("visitor_zone_update", {"tracker_id": "c"})  # dwell-only
    client._spill("entry", {"tracker_id": "d"})
    assert [e["payload"]["tracker_id"] for e in _spilled(client)] == ["b", "c", "d"]
    assert client._spill_count == 3


def test_cpu_threads_flag_is_read_before_imports():
    parse = local_detector._early_cpu_threads
    assert parse([]) == local_detector.DEFAULT_CPU_THREADS
    assert parse(["101", "--cpu-threads", "4"]) == 4
    assert parse(["--cpu-threads=0", "--headless"]) == 0
    assert parse(["--cpu-threads", "x"]) == local_detector.DEFAULT_CPU_THREADS
