import json
import os
import re
import uuid
from typing import List, Optional
from sqlalchemy.orm import Session
from app.core.config_file import config_lock, write_json_atomic
from app.core.logging import logger
from app.db.models.department import Department
from app.schemas.department import DepartmentCreate, DepartmentUpdate


def hex_to_bgr(hex_color: str) -> List[int]:
    """Convert hex #RRGGBB to OpenCV [B, G, R]."""
    if not hex_color:
        return [0, 215, 255]
    h = hex_color.lstrip("#")
    if len(h) == 6:
        try:
            r = int(h[0:2], 16)
            g = int(h[2:4], 16)
            b = int(h[4:6], 16)
            return [b, g, r]
        except ValueError:
            pass
    return [0, 215, 255]


def bgr_to_hex(bgr: List[int]) -> str:
    """Convert OpenCV [B, G, R] to hex #RRGGBB."""
    if isinstance(bgr, (list, tuple)) and len(bgr) >= 3:
        b, g, r = int(bgr[0]), int(bgr[1]), int(bgr[2])
        return f"#{r:02x}{g:02x}{b:02x}".upper()
    return "#00D7FF"


def _is_drawn(box) -> bool:
    return isinstance(box, (list, tuple)) and len(box) == 4 and any(box)


def slugify(text: str) -> str:
    """Generate a clean slug identifier from name."""
    s = text.lower().strip()
    s = re.sub(r"[^\w\s-]", "", s)
    s = re.sub(r"[\s_-]+", "_", s)
    return s[:50] or "dept"


class DepartmentRepository:
    def __init__(self, db: Session):
        self.db = db

    def list_departments(self, camera_id: Optional[uuid.UUID] = None, only_active: bool = False) -> List[Department]:
        query = self.db.query(Department)
        if only_active:
            query = query.filter(Department.is_active.is_(True))
        if camera_id is not None:
            query = query.filter((Department.camera_id == camera_id) | (Department.camera_id.is_(None)))
        return query.order_by(Department.created_at.asc()).all()

    def get_department(self, dept_id: str) -> Optional[Department]:
        return self.db.query(Department).filter(Department.id == dept_id).first()

    def create_department(self, data: DepartmentCreate) -> Department:
        dept_id = data.id.strip() if data.id else slugify(data.name)
        # Check if ID already exists
        existing = self.get_department(dept_id)
        if existing:
            dept_id = f"{dept_id}_{int(uuid.uuid4().hex[:4], 16) % 1000}"

        dept = Department(
            id=dept_id,
            name=data.name.strip(),
            color=data.color.strip() if data.color else "#00D7FF",
            camera_id=data.camera_id,
            box=data.box,
            is_active=data.is_active,
        )
        self.db.add(dept)
        self.db.commit()
        self.db.refresh(dept)
        self.sync_to_camera_config()
        return dept

    def update_department(self, dept_id: str, data: DepartmentUpdate) -> Optional[Department]:
        dept = self.get_department(dept_id)
        if not dept:
            return None

        update_dict = data.model_dump(exclude_unset=True)
        for key, value in update_dict.items():
            setattr(dept, key, value)

        self.db.commit()
        self.db.refresh(dept)
        self.sync_to_camera_config()
        return dept

    def delete_department(self, dept_id: str) -> bool:
        dept = self.get_department(dept_id)
        if not dept:
            return False
        self.db.delete(dept)
        self.db.commit()
        self.sync_to_camera_config()

        # Purge deleted department from in-memory edge telemetry
        try:
            from app.services.camera_service import _edge_telemetry
            for cam_data in _edge_telemetry.values():
                if isinstance(cam_data, dict):
                    cam_data.get("section_counts", {}).pop(dept_id, None)
                    cam_data.get("section_occupancy", {}).pop(dept_id, None)
                    cam_data.get("section_counts", {}).pop(dept_id.lower(), None)
                    cam_data.get("section_occupancy", {}).pop(dept_id.lower(), None)
        except Exception:
            pass

        return True

    def sync_to_camera_config(self, config_path: str = "camera_config.json") -> bool:
        """Synchronizes database departments to camera_config.json sections, preserving existing drawn coordinates."""
        # Detectors write this file too; hold the shared lock for the read-modify-write.
        with config_lock(config_path):
            return self._sync_to_camera_config_locked(config_path)

    def _sync_to_camera_config_locked(self, config_path: str) -> bool:
        try:
            if not os.path.exists(config_path):
                return False

            with open(config_path, "r", encoding="utf-8") as f:
                config_data = json.load(f)

            all_depts = self.list_departments()
            active_depts = [d for d in all_depts if d.is_active]
            known_ids = {d.id for d in all_depts}

            # Each camera's drawn area lives in that camera's `sections` in this file: the detector
            # writes it there before it PATCHes the box here. The DB holds a single box per
            # department, so for a department shared by all cameras it is just whichever camera drew
            # last. Copying it over every camera erased or moved drawings on the other cameras, and a
            # PATCH that never arrived left a zero box that wiped the drawing on the next sync.
            cams = config_data.setdefault("cameras", {})
            for cam_data in cams.values():
                if not isinstance(cam_data, dict):
                    continue
                cam_id = cam_data.get("camera_id")
                drawn: dict = {}
                hidden = cam_data.get("hidden_sections")
                if isinstance(hidden, dict):
                    drawn.update({k: v for k, v in hidden.items() if isinstance(v, dict)})
                existing_sections = cam_data.get("sections")
                if isinstance(existing_sections, list):
                    for es in existing_sections:
                        if isinstance(es, dict) and es.get("id") is not None and "box" in es:
                            drawn[str(es["id"])] = es

                cam_sections = []
                for d in active_depts:
                    if not (d.camera_id is None or (cam_id and str(d.camera_id) == str(cam_id))):
                        continue
                    prev = drawn.get(d.id)
                    if prev is not None:
                        # This camera's own drawing, including a deliberate clear (zero box).
                        box_val = prev.get("box") or [0, 0, 0, 0]
                        poly = prev.get("poly")
                    elif d.camera_id is not None:
                        # Department dedicated to this camera: its DB box is this camera's box.
                        box_val, poly = d.box or [0, 0, 0, 0], None
                    else:
                        box_val, poly = [0, 0, 0, 0], None
                    sec_entry = {
                        "id": d.id,
                        "name": d.name,
                        "color": hex_to_bgr(d.color),
                        "box": box_val,
                    }
                    if _is_drawn(box_val) and isinstance(poly, list) and len(poly) == 4:
                        sec_entry["poly"] = poly
                    cam_sections.append(sec_entry)
                cam_data["sections"] = cam_sections

                # Keep the drawing of a department that is turned off (or no longer on this camera)
                # so turning it back on restores it. Deleted departments are dropped.
                shown = {s["id"] for s in cam_sections}
                kept = {
                    sid: {k: v for k, v in sec.items() if k in ("box", "poly")}
                    for sid, sec in drawn.items()
                    if sid not in shown and sid in known_ids and _is_drawn(sec.get("box"))
                }
                if kept:
                    cam_data["hidden_sections"] = kept
                else:
                    cam_data.pop("hidden_sections", None)

            write_json_atomic(config_path, config_data)

            logger.info("Synchronized %d departments to %s", len(active_depts), config_path)
            return True
        except Exception as e:
            logger.warning("Failed to sync departments to camera_config.json: %s", str(e))
            return False

    def seed_defaults_if_empty(self) -> None:
        """Seeds default showroom departments if table is empty."""
        count = self.db.query(Department).count()
        if count == 0:
            defaults = [
                DepartmentCreate(id="sales", name="Sales Section", color="#00D7FF", box=[0, 0, 0, 0]),
                DepartmentCreate(id="service", name="Service Section", color="#32E178", box=[0, 0, 0, 0]),
                DepartmentCreate(id="accounts", name="Accounts Section", color="#FF8C00", box=[0, 0, 0, 0]),
            ]
            for d in defaults:
                dept = Department(
                    id=d.id,
                    name=d.name,
                    color=d.color,
                    box=d.box,
                    is_active=True,
                )
                self.db.add(dept)
            self.db.commit()
            self.sync_to_camera_config()
            logger.info("Seeded 3 default departments: Sales, Service, Accounts (undrawn boxes)")
