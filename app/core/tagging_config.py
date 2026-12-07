"""Visitor tagging configuration (visit-purpose categories and tag-form labels).

Set from the dashboard Settings page and stored in tagging_config.json next to camera_config.json,
so every dashboard browser shows the same purposes. Returns None until Settings has been saved
once; the dashboard then uses its built-in default preset.
"""
import json
import os
from typing import Any, Dict, Optional

from app.core.logging import logger

TAGGING_CONFIG_PATH = "tagging_config.json"


def get_tagging_config() -> Optional[Dict[str, Any]]:
    if not os.path.exists(TAGGING_CONFIG_PATH):
        return None
    try:
        with open(TAGGING_CONFIG_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError) as e:
        logger.warning("Failed to read %s: %s", TAGGING_CONFIG_PATH, e)
        return None


def save_tagging_config(config: Dict[str, Any]) -> None:
    tmp = TAGGING_CONFIG_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(config, f, indent=2, ensure_ascii=False)
    os.replace(tmp, TAGGING_CONFIG_PATH)
