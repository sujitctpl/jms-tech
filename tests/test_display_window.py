"""The preview window runs on its own thread so the detection loop never waits on imshow/waitKey.

All GUI calls must happen on that one thread (OpenCV on Windows), and keys / mouse events must only be
collected there: the main loop applies them, so zone and tracker state is still changed on one thread.
"""
import threading
import time

import numpy as np

import local_detector
from local_detector import DisplayWindow


class _FakeGui:
    def __init__(self, keys):
        self.keys = list(keys)
        self.shown = []
        self.threads = set()
        self.mouse_cb = None
        self.destroyed = False

    def _t(self):
        self.threads.add(threading.current_thread().name)

    def namedWindow(self, *a):
        self._t()

    def resizeWindow(self, *a):
        self._t()

    def setMouseCallback(self, name, cb):
        self._t()
        self.mouse_cb = cb

    def imshow(self, name, frame):
        self._t()
        self.shown.append(frame)

    def waitKey(self, ms):
        self._t()
        time.sleep(ms / 1000.0)
        return self.keys.pop(0) if self.keys else 255

    def destroyWindow(self, name):
        self._t()
        self.destroyed = True


def _patch(monkeypatch, gui):
    for name in ("namedWindow", "resizeWindow", "setMouseCallback", "imshow", "waitKey", "destroyWindow"):
        monkeypatch.setattr(local_detector.cv2, name, getattr(gui, name))


def _wait(cond, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.01)
    return False


def test_gui_calls_stay_on_the_window_thread_and_show_the_newest_frame(monkeypatch):
    gui = _FakeGui(keys=[])
    _patch(monkeypatch, gui)
    win = DisplayWindow("test")
    try:
        old, new = np.zeros((2, 2, 3), np.uint8), np.ones((2, 2, 3), np.uint8)
        # Two frames handed over faster than the window shows them: only the newest is kept.
        with win._lock:
            win._frame = old
        win.show(new)
        assert _wait(lambda: len(gui.shown) >= 1)
        assert gui.shown[0] is new
    finally:
        win.stop()
    assert gui.destroyed
    assert gui.threads == {"display-window"}


def test_keys_and_mouse_are_collected_not_applied(monkeypatch):
    gui = _FakeGui(keys=[ord('1'), ord('d')])
    _patch(monkeypatch, gui)
    win = DisplayWindow("test")
    try:
        assert _wait(lambda: gui.mouse_cb is not None)
        gui.mouse_cb(1, 10, 20, 0, None)  # EVENT_LBUTTONDOWN at (10, 20)
        assert _wait(lambda: not gui.keys)
        time.sleep(0.05)
        assert win.take_keys() == [ord('1'), ord('d')]
        assert win.take_mouse_events() == [(1, 10, 20, 0)]
        assert win.take_keys() == [] and win.take_mouse_events() == []
        assert not win.quit_event.is_set()
    finally:
        win.stop()


def test_quit_key_sets_quit_and_is_not_queued(monkeypatch):
    gui = _FakeGui(keys=[27])
    _patch(monkeypatch, gui)
    win = DisplayWindow("test")
    try:
        assert _wait(win.quit_event.is_set)
        assert win.take_keys() == []
    finally:
        win.stop()
