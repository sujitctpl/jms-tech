"""Detector shutdown must not crash OpenCV or lose queued events.

ThreadedRTSPReader.release() used to call cap.release() from the main thread while the grab thread
could be inside cap.read(), which can crash OpenCV/FFmpeg. DashboardSyncClient.stop() discarded
whatever was still queued.
"""
import threading
import time

import local_detector
from local_detector import DashboardSyncClient, ThreadedRTSPReader


class _SlowCapture:
    """Fake cv2.VideoCapture whose read() takes a while; records a release during a read."""

    instances = []

    def __init__(self, *args, **kwargs):
        self.reading = False
        self.released = False
        self.released_during_read = False
        self.release_thread = None
        _SlowCapture.instances.append(self)

    def isOpened(self):
        return not self.released

    def set(self, *args):
        return True

    def get(self, prop):
        return 0

    def read(self):
        self.reading = True
        time.sleep(0.2)
        self.reading = False
        return True, object()

    def release(self):
        self.released_during_read = self.released_during_read or self.reading
        self.released = True
        self.release_thread = threading.current_thread()


def test_reader_release_never_closes_the_stream_mid_read(monkeypatch):
    _SlowCapture.instances.clear()
    monkeypatch.setattr(local_detector.cv2, "VideoCapture", _SlowCapture)
    reader = ThreadedRTSPReader("clip.mp4")
    time.sleep(0.1)  # grab thread is now inside read()
    reader.release()
    cap = _SlowCapture.instances[-1]
    assert not reader.thread.is_alive()
    assert cap.released
    assert not cap.released_during_read
    assert cap.release_thread is reader.thread  # closed by the thread that reads it


def test_stop_spills_events_still_queued(monkeypatch, tmp_path):
    monkeypatch.setattr(local_detector, "log_exit_debug", lambda event: None)
    monkeypatch.setattr(local_detector, "SPILL_DIR", str(tmp_path))
    client = DashboardSyncClient("http://127.0.0.1:9", "cam-test")
    client.stop()
    # Queued after the worker stopped (as at shutdown, when it was busy): must not be lost.
    client.send_entry_event(tracker_id="5")
    client.send_visitor_zone_update({"tracker_id": "5", "exit_time": "10:00 AM"})
    client.send_heartbeat(fps=10.0, frames_processed=1, current_persons=0, total_entries=0)
    client.stop()
    with open(client.spill_path, encoding="utf-8") as f:
        lines = [line for line in f if line.strip()]
    assert len(lines) == 2  # the heartbeat is not worth replaying
    assert client.queue.qsize() == 0
