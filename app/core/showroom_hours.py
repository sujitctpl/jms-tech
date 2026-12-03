"""Showroom operating hours, set from the dashboard Settings page.

Every employee's shift is the showroom's operating hours: lateness is measured from the opening
time and early departure from the closing time. Stored in showroom_hours.json next to
camera_config.json so the backend and dashboard share one value.
"""
import json
import os
from datetime import time
from typing import Optional, Tuple

from app.core.logging import logger

SHOWROOM_HOURS_PATH = "showroom_hours.json"
DEFAULT_OPENING = time(9, 30)
DEFAULT_CLOSING = time(18, 30)


def _parse(value: Optional[str], fallback: time) -> time:
    try:
        hh, mm = str(value).split(":")[:2]
        return time(int(hh), int(mm))
    except (TypeError, ValueError):
        return fallback


def is_configured() -> bool:
    return os.path.exists(SHOWROOM_HOURS_PATH)


def get_showroom_hours() -> Tuple[time, time]:
    """Returns (opening, closing). Falls back to 09:30-18:30 until Settings has been saved once."""
    if not os.path.exists(SHOWROOM_HOURS_PATH):
        return DEFAULT_OPENING, DEFAULT_CLOSING
    try:
        with open(SHOWROOM_HOURS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return _parse(data.get("opening_time"), DEFAULT_OPENING), _parse(data.get("closing_time"), DEFAULT_CLOSING)
    except (OSError, ValueError) as e:
        logger.warning("Failed to read %s: %s", SHOWROOM_HOURS_PATH, e)
        return DEFAULT_OPENING, DEFAULT_CLOSING


def save_showroom_hours(opening: time, closing: time) -> None:
    tmp = SHOWROOM_HOURS_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"opening_time": opening.strftime("%H:%M"), "closing_time": closing.strftime("%H:%M")}, f, indent=2)
    os.replace(tmp, SHOWROOM_HOURS_PATH)
