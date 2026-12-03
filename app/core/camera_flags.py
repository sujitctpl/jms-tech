"""Per-camera flags read from camera_config.json (shared by the backend and the video worker)."""
import json
import os
from typing import Any, Dict, Optional

CAMERA_CONFIG_PATH = "camera_config.json"


def is_exit_camera(camera_id: Any, entry_line_config: Optional[Dict[str, Any]] = None) -> bool:
    """True when the camera is configured as an exit camera (`is_exit`), in its entry-line config
    or in camera_config.json. Employees seen on an exit camera are never checked in."""
    if isinstance(entry_line_config, dict) and entry_line_config.get("is_exit"):
        return True
    if camera_id is None or not os.path.exists(CAMERA_CONFIG_PATH):
        return False
    try:
        with open(CAMERA_CONFIG_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return False
    cams = data.get("cameras", {})
    if not isinstance(cams, dict):
        return False
    cam_id_str = str(camera_id)
    for cam_cfg in cams.values():
        if isinstance(cam_cfg, dict) and str(cam_cfg.get("camera_id", "")) == cam_id_str:
            return bool(cam_cfg.get("is_exit", False))
    return False
