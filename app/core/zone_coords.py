"""Coordinates for drawn entry lines, department boxes and exit zones.

camera_config.json stores them as fractions of the frame (0..1), so a line drawn on a 1080p stream
still sits in the same place when the camera is switched to a 720p substream. Configs written before
this change hold absolute pixels; any value well outside 0..1 (beyond 1.25) marks a shape as pixels, and those are used as-is.
"""
from typing import Iterable, List, Optional, Sequence

_PRECISION = 4  # 0.0001 of a 4K frame is under half a pixel


# A shape dragged slightly past the frame edge is saved as e.g. 1.047. Without this slack such a line
# was read as legacy pixels and collapsed to a 1px dot at the top-left, so nobody ever crossed it.
_EDGE_SLACK = 0.25


def is_normalized(values: Iterable[float]) -> bool:
    """True when every value is a frame fraction (0..1, allowing a small overshoot past the edge).
    An all-zero box (not drawn yet) counts as normalized."""
    try:
        return all(-_EDGE_SLACK <= float(v) <= 1.0 + _EDGE_SLACK for v in values)
    except (TypeError, ValueError):
        return False


def point_to_pixels(pt: Sequence[float], width: int, height: int, normalized: bool) -> List[int]:
    if normalized:
        return [int(round(float(pt[0]) * width)), int(round(float(pt[1]) * height))]
    return [int(round(float(pt[0]))), int(round(float(pt[1])))]


def point_to_normalized(pt: Sequence[float], width: int, height: int) -> List[float]:
    return [round(float(pt[0]) / max(1, width), _PRECISION), round(float(pt[1]) / max(1, height), _PRECISION)]


def line_to_pixels(p1: Sequence[float], p2: Sequence[float], width: int, height: int) -> List[List[int]]:
    """Both points are converted together so a line is never half pixels, half fractions."""
    norm = is_normalized([*p1, *p2])
    return [point_to_pixels(p1, width, height, norm), point_to_pixels(p2, width, height, norm)]


def box_to_pixels(box: Optional[Sequence[float]], width: int, height: int) -> List[int]:
    """[x1, y1, x2, y2] in fractions or legacy pixels -> pixels. Anything malformed -> [0, 0, 0, 0]."""
    if not isinstance(box, (list, tuple)) or len(box) != 4:
        return [0, 0, 0, 0]
    try:
        vals = [float(v) for v in box]
    except (TypeError, ValueError):
        return [0, 0, 0, 0]
    if is_normalized(vals):
        return [
            int(round(vals[0] * width)), int(round(vals[1] * height)),
            int(round(vals[2] * width)), int(round(vals[3] * height)),
        ]
    return [int(round(v)) for v in vals]


def box_to_normalized(box: Sequence[float], width: int, height: int) -> List[float]:
    if not any(box):
        return [0, 0, 0, 0]
    w, h = max(1, width), max(1, height)
    return [
        round(float(box[0]) / w, _PRECISION), round(float(box[1]) / h, _PRECISION),
        round(float(box[2]) / w, _PRECISION), round(float(box[3]) / h, _PRECISION),
    ]
