"""Delayed recheck of "Likely" exit matches.

An exit is matched the moment the person walks out, against the visitors inside at that moment. If it
went to the wrong visitor, that visitor's real exit arrives later and matches nobody (they are already
marked as gone), so it is stored as an UnmatchedExit. 30 and 60 minutes after a Likely exit
(EXIT_DELAYED_RECHECK_MINUTES), this job compares those later photos with the visitor's entry photo:

- A later unmatched photo fits clearly better (Re-ID ahead of the current exit photo by
  EXIT_DELAYED_RECHECK_MARGIN, clothing agreeing, no veto) and no other visitor inside at the time fits it
  within that margin: the visitor's exit is replaced by it. The exit it replaces is given to a visitor still
  inside if it clearly fits one of them, otherwise it becomes an unmatched exit itself.
- Otherwise the exit is kept and the stage is marked ("Recheck 30m: kept").

Only Likely exits are rechecked (the dashboard's getExitVerdict, mirrored by `exit_level` below). Best
guesses, confirmed exits and exits staff confirmed are never touched. An exit moved by the recheck carries
"Recheck" in its Exit Match note and "Needs Review", so staff see it, and it is not rechecked again.
"""
import json
import os
import re
import threading
from datetime import datetime, timedelta, timezone
from typing import List, Optional, Tuple

import cv2
import numpy as np
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.logging import logger
from app.db.models.person_identity import PersonIdentity
from app.db.models.unmatched_exit import UnmatchedExit
from app.db.session import SessionLocal
from app.services.visitor_service import (
    IST,
    UNMATCHED_EXIT_DIR,
    VisitorService,
    append_note,
    to_ist,
)

_EXIT_MATCH_RE = re.compile(r"Exit Match:\s*([0-9.]+)\s*%\s*(?:\(([^)]*)\))?")
VISITORS_DIR = os.path.join("static", "uploads", "visitors")


def exit_level(notes: Optional[str]) -> Optional[str]:
    """'confirmed' | 'likely' | 'guess' for the latest exit, as the dashboard labels it (getExitVerdict)."""
    n = notes or ""
    idx = n.rfind("Exit Match:")
    if n.rfind("Exit confirmed by staff") > idx:
        return "confirmed"
    if idx < 0:
        return "guess"
    latest = n[idx:]
    m = _EXIT_MATCH_RE.match(latest)
    score = float(m.group(1)) if m else 0.0
    breakdown = (m.group(2) or "") if m else ""
    flagged = "Needs Review" in latest
    if "Only Candidate" in breakdown:
        return "guess"
    if "Continuous Track" in breakdown:
        return "likely" if flagged else "confirmed"
    if "Face Sim" in breakdown:
        return "confirmed" if round(score) >= 52 and not flagged else "likely"
    return "likely"


def _delays() -> List[int]:
    raw = str(getattr(settings, "EXIT_DELAYED_RECHECK_MINUTES", "30,60"))
    return sorted({int(x) for x in raw.split(",") if x.strip().isdigit()})


def _read(url: Optional[str]) -> Optional[np.ndarray]:
    if not url:
        return None
    path = url.lstrip("/").split("?")[0]
    if not os.path.isfile(path):
        return None
    img = cv2.imread(path)
    return img if img is not None and img.size > 0 else None


def _move(url: str, new_name: str) -> str:
    """Moves a snapshot within the visitors folder; returns the new URL (the old one if the move fails)."""
    src = url.lstrip("/").split("?")[0]
    dst = os.path.join(VISITORS_DIR, new_name)
    try:
        os.makedirs(VISITORS_DIR, exist_ok=True)
        os.replace(src, dst)
        return f"/{VISITORS_DIR.replace(os.sep, '/')}/{new_name}"
    except Exception as e:
        logger.warning("Exit recheck: could not move %s to %s: %s", src, dst, e)
        return url


def _write_log(event: dict) -> None:
    if settings.APP_ENV == "testing":
        return
    try:
        os.makedirs("logs", exist_ok=True)
        with open(os.path.join("logs", "exit_recheck.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": datetime.now(IST).isoformat(timespec="seconds"), **event}, default=str) + "\n")
    except Exception:
        pass


class ExitRecheckService:
    def __init__(self, db: Session):
        self.db = db
        self.vs = VisitorService(db)
        self.body = self.vs.body_embedder
        self.margin = float(getattr(settings, "EXIT_DELAYED_RECHECK_MARGIN", 0.06))
        band = getattr(self.body, "review_band", None)
        self.band = band
        self.rival_cloth_min = float(band.get("rival_cloth_min", 0.60)) if band else float(
            getattr(settings, "VIT_REVIEW_RIVAL_CLOTH_MIN", 0.60))

    # ------------------------------------------------------------------ scoring
    def _score(self, exit_crop: np.ndarray, entry_crop: np.ndarray) -> Tuple[float, float, bool, Optional[str]]:
        """(reid, cloth, fits, veto). `fits` is what the live search would accept: a full match, or the
        review band's strongly agreeing clothing just under the Re-ID bar."""
        reid, cloth, _, is_match = self.body.verify_appearance(crop1=exit_crop, crop2=entry_crop)
        veto = getattr(self.body, "last_veto", None)
        fits = not veto and (is_match or (
            self.band is not None and reid >= self.band["reid_min"] and cloth >= self.band["cloth_min"]))
        return float(reid), float(cloth), bool(fits), veto

    def _segment_out(self, rec: PersonIdentity) -> Optional[datetime]:
        segs = self.vs._load_visit_log(rec)
        if segs and segs[-1].get("out"):
            try:
                return to_ist(datetime.fromisoformat(segs[-1]["out"]))
            except Exception:
                return None
        return None

    def _today_visitors(self, now: datetime) -> List[PersonIdentity]:
        start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        rows = self.db.query(PersonIdentity).filter(PersonIdentity.is_expired.is_(False)).all()
        return [r for r in rows if r.created_at and to_ist(r.created_at) >= start]

    def _inside_at(self, rec: PersonIdentity, when: datetime) -> bool:
        created = to_ist(rec.created_at)
        if created is None or created > when:
            return False
        if rec.exit_time is None:
            return True
        out = self._segment_out(rec)
        return out is None or out >= when

    # ------------------------------------------------------------------ main loop
    def run_once(self, now: Optional[datetime] = None) -> List[dict]:
        now = to_ist(now) if now else datetime.now(IST)
        delays = _delays()
        if not delays:
            return []
        events = []
        for rec in self._today_visitors(now):
            if rec.exit_time is None or not rec.exit_avatar_url or not rec.avatar_url:
                continue
            if exit_level(rec.notes) != "likely":
                continue
            notes = rec.notes or ""
            latest = notes[notes.rfind("Exit Match:"):]
            m = _EXIT_MATCH_RE.match(latest)
            if m and "Recheck" in (m.group(2) or ""):
                continue  # already moved by a recheck: staff decide now
            t0 = self._segment_out(rec)
            if t0 is None:
                continue
            age_min = (now - t0).total_seconds() / 60.0
            due = [d for d in delays if age_min >= d and f"Recheck {d}m" not in latest]
            if not due:
                continue
            try:
                event = self._recheck(rec, t0, now)
                event.update({"stage": f"{max(due)}m", "visitor": rec.person_id})
                if not event.get("moved"):
                    for d in due:
                        rec.notes = append_note(rec.notes, f"Recheck {d}m: kept")
                    self.db.add(rec)
                self.db.commit()
                events.append(event)
                _write_log(event)
                logger.info("Exit recheck %s for %s: %s", event["stage"], rec.person_id, event.get("result"))
            except Exception as e:
                self.db.rollback()
                logger.error("Exit recheck failed for %s: %s", rec.person_id, e, exc_info=True)
        return events

    def _recheck(self, rec: PersonIdentity, t0: datetime, now: datetime) -> dict:
        entry = _read(rec.avatar_url)
        current = _read(rec.exit_avatar_url)
        if entry is None or current is None:
            return {"result": "kept: photo missing"}
        reid0, cloth0, _, _ = self._score(current, entry)
        event = {"current_exit": rec.exit_time, "current_reid": round(reid0, 3), "candidates": []}

        created = to_ist(rec.created_at)
        best = None  # (reid, cloth, unmatched row, crop)
        for u in self.db.query(UnmatchedExit).all():
            u_at = to_ist(u.exit_at)
            if u_at is None or created is None or u_at <= created or u_at.date() != now.date():
                continue
            if u.freed_from == rec.person_id:
                continue  # never take back the exit a recheck moved off this visitor
            crop = _read(u.image_url)
            if crop is None:
                continue
            reid, cloth, fits, veto = self._score(crop, entry)
            event["candidates"].append({"exit": u.exit_time, "reid": round(reid, 3), "cloth": round(cloth, 3),
                                        "fits": fits, "veto": veto})
            if fits and reid >= reid0 + self.margin and (best is None or reid > best[0]):
                best = (reid, cloth, u, crop)
        if best is None:
            event["result"] = "kept: no later exit fits better"
            return event

        reid, cloth, u, crop = best
        u_at = to_ist(u.exit_at)
        # The later photo must not fit another visitor who was inside then about as well.
        for other in self._today_visitors(now):
            if other.id == rec.id or not self._inside_at(other, u_at):
                continue
            o_entry = _read(other.avatar_url)
            if o_entry is None:
                continue
            o_reid, o_cloth, _, o_veto = self._score(crop, o_entry)
            if not o_veto and o_cloth >= self.rival_cloth_min and o_reid >= reid - self.margin:
                event["result"] = f"kept: {u.exit_time} exit also fits {other.person_id} ({o_reid:.3f})"
                return event

        old_time, old_url = rec.exit_time, rec.exit_avatar_url
        stamp = int(now.timestamp() * 1000)

        # 1. The visitor takes the later exit.
        new_url = _move(u.image_url, f"{rec.person_id}_exit_{stamp}.jpg")
        segs = self.vs._load_visit_log(rec)
        if segs:
            segs[-1]["out"] = max(u_at, datetime.fromisoformat(segs[-1]["in"])).isoformat()
            segs[-1]["out_img"] = new_url
            self.vs._save_visit_log(rec, segs)
        rec.exit_time = u.exit_time
        rec.exit_avatar_url = new_url
        score = 0.60 * reid + 0.40 * cloth
        rec.notes = append_note(rec.notes, f"Exit Match: {score*100:.1f}% (Re-ID: {reid*100:.0f}%, Cloth: {cloth*100:.0f}%, Recheck)")
        rec.notes = append_note(
            rec.notes, f"Needs Review: recheck moved the exit from {old_time} to {u.exit_time}, please confirm")
        self.db.add(rec)
        self.db.delete(u)

        # 2. The exit it replaced goes to a visitor still inside, or back to the unmatched pool.
        given_to = self._place_freed_exit(rec, current, old_url, old_time, t0, stamp)
        event.update({"moved": True, "new_exit": u.exit_time, "new_reid": round(reid, 3),
                      "freed_exit_given_to": given_to,
                      "result": f"moved {old_time} -> {u.exit_time}"
                                + (f"; {old_time} exit given to {given_to}" if given_to else "; old exit unmatched")})
        return event

    def _place_freed_exit(self, prev: PersonIdentity, crop: np.ndarray, url: str, exit_time: str,
                          t0: datetime, stamp: int) -> Optional[str]:
        scored = []  # (reid, cloth, fits, visitor)
        for w in self._today_visitors(t0):
            if w.id == prev.id or w.exit_time is not None or not self._inside_at(w, t0):
                continue
            last_seen = to_ist(w.last_seen_at)
            if last_seen is not None and last_seen > t0 + timedelta(minutes=2):
                continue  # seen inside after this exit: not them
            w_entry = _read(w.avatar_url)
            if w_entry is None:
                continue
            reid, cloth, fits, veto = self._score(crop, w_entry)
            if not veto and cloth >= self.rival_cloth_min:
                scored.append((reid, cloth, fits, w))
        winners = [s for s in scored if s[2]]
        if winners:
            reid, cloth, _, w = max(winners, key=lambda s: s[0])
            runner_up = max([s[0] for s in scored if s[3] is not w] + [0.50])
            if reid - runner_up >= self.margin:
                new_url = _move(url, f"{w.person_id}_exit_{stamp}.jpg")
                w.exit_time = exit_time
                self.vs._close_visit_segment(w, t0)
                self.vs._set_segment_image(w, "out_img", new_url)
                w.exit_avatar_url = new_url
                w.is_waiting = False
                score = 0.60 * reid + 0.40 * cloth
                w.notes = append_note(w.notes, f"Exit Match: {score*100:.1f}% (Re-ID: {reid*100:.0f}%, Cloth: {cloth*100:.0f}%, Recheck)")
                w.notes = append_note(
                    w.notes, f"Needs Review: recheck gave this visitor the {exit_time} exit "
                             f"(first matched to {prev.person_id}), please confirm")
                self.db.add(w)
                return w.person_id
        new_url = _move(url, f"UNMATCHED_{stamp}_from_{prev.person_id}.jpg")
        self.db.add(UnmatchedExit(exit_at=t0, exit_time=exit_time, tracker_id=None, image_url=new_url,
                                  source="recheck_freed", freed_from=prev.person_id))
        return None


class ExitRecheckScheduler:
    """Background thread running ExitRecheckService.run_once every EXIT_DELAYED_RECHECK_POLL_SECONDS."""

    def __init__(self, interval_seconds: Optional[int] = None):
        self.interval_seconds = int(interval_seconds or getattr(settings, "EXIT_DELAYED_RECHECK_POLL_SECONDS", 300))
        self.stop_event = threading.Event()
        self.thread: Optional[threading.Thread] = None

    def start(self) -> None:
        if self.thread is not None and self.thread.is_alive():
            return
        self.stop_event.clear()
        self.thread = threading.Thread(target=self._run_loop, daemon=True, name="ExitRecheckScheduler")
        self.thread.start()
        logger.info("ExitRecheckScheduler started (every %ds, delays %s min).", self.interval_seconds, _delays())

    def stop(self) -> None:
        if self.thread:
            self.stop_event.set()
            self.thread.join(timeout=2.0)

    def _run_loop(self) -> None:
        while not self.stop_event.wait(self.interval_seconds):
            db = SessionLocal()
            try:
                ExitRecheckService(db).run_once()
            except Exception as e:
                logger.error("Exit recheck run failed: %s", e, exc_info=True)
            finally:
                db.close()


exit_recheck_scheduler = ExitRecheckScheduler()
