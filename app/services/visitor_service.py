import base64
from datetime import date, datetime, timezone, timedelta
import json
import os
import re
from typing import Any, Dict, List, Optional, Tuple
import uuid
import cv2
import numpy as np
from fastapi import HTTPException, status
from sqlalchemy.orm import Session
from app.core.config import settings
from app.core.logging import logger
from app.db.models.person_identity import PersonIdentity
from app.db.models.footfall_event import FootfallEvent
from app.db.models.visitor_track import VisitorTrack
from app.db.models.processing_run import ProcessingRun
from app.db.models.unmatched_exit import UnmatchedExit
from app.repositories.employee_attendance_repo import EmployeeAttendanceRepository
from app.repositories.employee_repo import EmployeeRepository
from app.repositories.person_identity_repo import DuplicatePersonIdError, PersonIdentityRepository
from app.schemas.visitor import (
    VisitorDetectRequest,
    VisitorDetectResponse,
    VisitorListResponse,
    VisitorResponse,
    VisitorTagRequest,
    VisitorZoneUpdateRequest,
    WalkInCreateRequest,
)
from app.vision.face_embedder import FaceEmbedder, get_shared_face_embedder
from app.vision.body_embedder import BodyEmbedder
from app.vision.vit_body_embedder import get_shared_body_embedder
from app.vision import clothing_color

# Indian Standard Time (UTC+05:30)
IST = timezone(timedelta(hours=5, minutes=30))


def to_ist(dt: Optional[datetime]) -> Optional[datetime]:
    """Convert any naive or aware datetime to Indian Standard Time (IST)."""
    if not dt:
        return None
    if dt.tzinfo is None:
        # DB naive timestamps represent UTC
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(IST)


_DWELL_PART_RE = re.compile(r"(\d+)\s*(mins?|h|m|s)(?![a-z])")


def parse_dwell_seconds(text: Optional[str]) -> float:
    """Seconds in an edge duration string: '45s', '3m 20s', '2 mins', '1h 05m 20s'."""
    total = 0.0
    for num, unit in _DWELL_PART_RE.findall((text or "").lower()):
        total += int(num) * (3600 if unit == "h" else 60 if unit.startswith("m") else 1)
    return total


def exit_dwell_implausible(zone_dwell: Optional[Dict[str, str]], created_at: Optional[datetime],
                           now_utc: datetime) -> Optional[str]:
    """Reason an exiting track cannot be this visitor, or None.

    The exit payload's zone dwell is the exiting TRACK's time inside. A visitor registered 109 s ago
    cannot be the person who has been inside for 200 s (VIS-2026-1092: different people, scored 81%).
    """
    created = to_ist(created_at)
    if not zone_dwell or created is None:
        return None
    dwell = sum(parse_dwell_seconds(v) for v in zone_dwell.values())
    present = (now_utc.astimezone(IST) - created).total_seconds()
    tol = float(getattr(settings, "EXIT_DWELL_TOLERANCE_SECONDS", 30.0))
    if dwell > present + tol:
        return f"track inside {dwell:.0f}s but visitor registered {present:.0f}s ago"
    return None


EXIT_DEBUG_DIR = os.path.join("logs", "exit_debug")
# Exit photos that matched no visitor, kept for the delayed recheck. Inside the visitors folder so the
# retention job purges them by age like every other snapshot.
UNMATCHED_EXIT_DIR = os.path.join("static", "uploads", "visitors")


def exit_time_to_datetime(exit_time: Optional[str], now: Optional[datetime] = None) -> datetime:
    """The edge's "11:18 AM" exit time as an IST datetime on today's date (yesterday if that is in the future,
    i.e. an exit replayed after midnight). Falls back to now. Replayed events arrive late, so the edge's time
    is the real exit time, not the time the backend processed it."""
    now_ist = to_ist(now) if now else datetime.now(IST)
    try:
        t = datetime.strptime((exit_time or "").strip(), "%I:%M %p").time()
    except Exception:
        return now_ist
    dt = datetime.combine(now_ist.date(), t, tzinfo=IST)
    if dt > now_ist + timedelta(minutes=5):
        dt -= timedelta(days=1)
    return dt

# Exit attribution for a person_id/tracker supplied by the edge that is NOT the visitor's own registration
# track: the edge's face re-ID (single frame, cosine >= 0.55) labelled strangers with "hub" faces, and every
# such exit checked on 2026-11-26 was the wrong person. A reliable face at this level, or a body is_match,
# is required before trusting it.
DIRECT_EXIT_FACE_EVIDENCE = 0.52
# Body search: the combined score lets clothing outvote Re-ID. When another eligible visitor out-scores the
# score-winner on Re-ID by this much (and every other eligible one too), trust Re-ID. 2026-11-26 10:56: the
# true visitor had reid 0.827 vs 0.724, but the wrong one won on clothing (0.761 vs 0.749 combined).
REID_OVERRIDE_MARGIN = 0.08
# Disagreement guard: a smaller Re-ID lead (>= this, < REID_OVERRIDE_MARGIN) still beats the combined-score
# winner, but the exit is flagged for staff. 2026-12-07 14:21: VIS-2026-1068 (true, reid 0.927, cloth 0.698)
# lost to VIS-2026-1063 (reid 0.881, cloth 0.857: brown vs salmon shirt) by combined 0.871 vs 0.835.
REID_DISAGREE_MARGIN = 0.04

_TRACKER_TOKEN_RE = re.compile(r"Tracker #(\d+)")


def registration_tracker(notes: Optional[str]) -> Optional[str]:
    """The tracker that minted the visitor: the first 'Tracker #N' token, written at registration."""
    m = _TRACKER_TOKEN_RE.search(notes or "")
    return m.group(1) if m else None


NOTES_MAX_LEN = 500  # the model declares notes as String(500); older databases enforce it
NOTES_KEEP_RECENT_TRACKERS = 6
_PURE_TRACKER_PART_RE = re.compile(r"Tracker #\d+")


def has_tracker_token(notes: Optional[str], tracker_id: Any) -> bool:
    """Exact 'Tracker #N' token test ('Tracker #4' must not match inside 'Tracker #42')."""
    return bool(re.search(rf"Tracker #{re.escape(str(tracker_id))}(?!\d)", notes or ""))


def append_note(notes: Optional[str], part: str) -> str:
    """Appends one ' | '-separated part to system notes, always keeping it.

    Long visits collect one 'Tracker #N' token per tracker switch (2,334 characters on VIS-2026-1054), and the
    old callers skipped the write once notes passed 500 characters, silently dropping 'Needs Review' flags and
    'Re-entry' markers. Instead, old tracker tokens are dropped first (the registration token and the latest few
    stay), then, if still too long, the oldest middle parts; the first part and the newest parts always survive.
    """
    if not part:
        return notes or ""
    parts = [p for p in (notes or "").split(" | ") if p] + [part]
    text = " | ".join(parts)
    if len(text) <= NOTES_MAX_LEN:
        return text
    tracker_idx = [i for i, p in enumerate(parts) if _PURE_TRACKER_PART_RE.fullmatch(p)]
    drop = set(tracker_idx[1:-NOTES_KEEP_RECENT_TRACKERS]) if len(tracker_idx) > NOTES_KEEP_RECENT_TRACKERS + 1 else set()
    parts = [p for i, p in enumerate(parts) if i not in drop]
    text = " | ".join(parts)
    if len(text) <= NOTES_MAX_LEN:
        return text
    # Keep the first part (appearance / registration tracker) plus the newest parts that fit.
    head = [parts[0]]
    if len(parts) > 1 and registration_tracker(parts[0]) is None and _PURE_TRACKER_PART_RE.fullmatch(parts[1]):
        head.append(parts[1])
    tail: List[str] = []
    budget = NOTES_MAX_LEN - len(" | ".join(head))
    for p in reversed(parts[len(head):]):
        cost = len(p) + 3
        if cost > budget:
            break
        tail.insert(0, p)
        budget -= cost
    return " | ".join(head + tail)[:NOTES_MAX_LEN]


_REENTRY_TRACKER_RE = re.compile(r"Re-entry #\d+ \(Tracker #(\d+)\)")


def visit_start_tracker(notes: Optional[str]) -> Optional[str]:
    """The tracker that started the CURRENT visit: the latest re-entry's tracker, else the registration one.

    After a re-entry the registration tracker belongs to an earlier, finished visit, and tracker numbers are
    reused (2026-12-07 18:54: VIS-2026-1075 registered on #24 at 15:53, re-entered on #1363, and a different
    person exiting on a new #24 was trusted as the same continuous track at 45%).
    """
    found = _REENTRY_TRACKER_RE.findall(notes or "")
    return found[-1] if found else registration_tracker(notes)


def latest_exit_match_pct(notes: Optional[str]) -> Optional[float]:
    """Score of the most recent exit attached to this visitor (earlier exits may have been re-opened)."""
    found = re.findall(r"Exit Match:\s*([0-9.]+)\s*%", notes or "")
    try:
        return float(found[-1]) if found else None
    except ValueError:
        return None


def latest_entry_match_pct(notes: Optional[str]) -> Optional[float]:
    """Re-ID score of the most recent entry that matched a known visitor (None for brand-new visitors)."""
    found = re.findall(r"Entry Match:\s*([0-9.]+)\s*%", notes or "")
    try:
        return float(found[-1]) if found else None
    except ValueError:
        return None


def _write_exit_debug(event: dict, exit_crop: Optional[np.ndarray] = None) -> None:
    """Appends one JSON line per exit attempt (and saves the crop of unresolved exits) for diagnosis."""
    if settings.APP_ENV == "testing":
        return
    try:
        os.makedirs(EXIT_DEBUG_DIR, exist_ok=True)
        stamp = datetime.now(IST)
        event = {"ts": stamp.strftime("%H:%M:%S"), **event}
        if exit_crop is not None and exit_crop.size > 0 and not event.get("resolved_to"):
            crop_name = f"unresolved_{stamp.strftime('%H%M%S')}_t{event.get('tracker_id')}.jpg"
            cv2.imwrite(os.path.join(EXIT_DEBUG_DIR, crop_name), exit_crop)
            event["saved_crop"] = os.path.join(EXIT_DEBUG_DIR, crop_name)
        with open(os.path.join("logs", "exit_debug_backend.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps(event, default=str) + "\n")
    except Exception:
        pass


def get_waiting_cutoff_seconds() -> int:
    """Reads configured SLA breach cutoff seconds from camera_config.json, default 900s (15m)."""
    try:
        cfg_path = os.path.join(".", "camera_config.json")
        if os.path.exists(cfg_path):
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
                cutoff = int(cfg.get("waiting_cutoff_seconds", 900))
                if cutoff > 0:
                    return cutoff
    except Exception:
        pass
    return 900


class VisitorService:
    # Row ceiling for a date-bounded visitor listing (a 31-day window at a busy showroom fits comfortably).
    DATED_LIST_LIMIT = 5000

    def __init__(self, db: Session):
        self.db = db
        self.repo = PersonIdentityRepository(db)
        self.emp_repo = EmployeeRepository(db)
        self.attendance_repo = EmployeeAttendanceRepository(db)
        self.embedder = get_shared_face_embedder()
        self.body_embedder = get_shared_body_embedder()

    # ------------------------------------------------------------------
    # Visit log: one {"in", "out"} segment per showroom entry. A same-day re-entry reopens the
    # existing record (same ID) and appends a segment instead of minting a new visitor.
    # ------------------------------------------------------------------
    def _load_visit_log(self, record: PersonIdentity) -> List[dict]:
        raw = getattr(record, "visit_log", None)
        if raw:
            try:
                data = json.loads(raw)
                if isinstance(data, list):
                    segs = []
                    for s in data:
                        if isinstance(s, dict) and s.get("in"):
                            seg = {"in": s.get("in"), "out": s.get("out")}
                            for k in ("in_img", "out_img", "out_trk", "out_cam"):
                                if s.get(k):
                                    seg[k] = s[k]
                            segs.append(seg)
                    if segs:
                        return segs
            except Exception:
                pass
        # Legacy rows (no log yet): one segment from created_at to exit_time.
        created = to_ist(record.created_at)
        if not created:
            return []
        out_iso = None
        ev = getattr(record, "exit_time", None)
        if ev:
            out_dt = None
            try:
                t = datetime.strptime(ev.strip(), "%I:%M %p").time()
                out_dt = datetime.combine(created.date(), t, tzinfo=IST)
            except Exception:
                out_dt = to_ist(record.last_seen_at)
            out_iso = max(out_dt or created, created).isoformat()
        return [{"in": created.isoformat(), "out": out_iso}]

    def _save_visit_log(self, record: PersonIdentity, segs: List[dict]) -> None:
        record.visit_log = json.dumps(segs)

    def _close_visit_segment(
        self,
        record: PersonIdentity,
        when: Optional[datetime],
        tracker_id: Optional[str] = None,
        camera_name: Optional[str] = None,
    ) -> None:
        """Close the open segment (if any) at `when`. Safe to call repeatedly.

        `tracker_id` / `camera_name`: the track that walked out, kept as out_trk / out_cam so the same track
        walking straight back in resumes this visitor (_match_same_track_reentry)."""
        segs = self._load_visit_log(record)
        if not segs or segs[-1]["out"] is not None:
            return
        entry = datetime.fromisoformat(segs[-1]["in"])
        end = to_ist(when) or entry
        segs[-1]["out"] = max(end, entry).isoformat()
        if tracker_id:
            segs[-1]["out_trk"] = str(tracker_id)
            if camera_name:
                segs[-1]["out_cam"] = str(camera_name)
        self._save_visit_log(record, segs)

    def _set_segment_image(self, record: PersonIdentity, key: str, url: Optional[str], idx: int = -1) -> None:
        """Attach a snapshot URL ('in_img' / 'out_img') to a visit segment (default: the latest)."""
        segs = self._load_visit_log(record)
        if not segs or not url:
            return
        segs[idx][key] = url
        self._save_visit_log(record, segs)

    def _discard_replaced_snapshot(self, record: PersonIdentity, field: str) -> None:
        """Delete the file `record.<field>` points to before that field is replaced, unless something else
        still shows it: the visit log keeps per-visit photos (the first visit's in_img is the original
        avatar), and the other avatar field may share the file. 2026-12-11: SLA snapshots replaced
        VIS-2026-1302's avatar and deleted the file its first visit still showed (broken image)."""
        url = getattr(record, field, None)
        if not url:
            return
        other = "exit_avatar_url" if field == "avatar_url" else "avatar_url"
        referenced = {getattr(record, other, None)}
        for s in self._load_visit_log(record):
            referenced.update((s.get("in_img"), s.get("out_img")))
        norm = lambda u: os.path.abspath(u.lstrip("/").split("?")[0])
        path = norm(url)
        if any(u and norm(u) == path for u in referenced):
            return
        if os.path.isfile(path):
            try:
                os.remove(path)
            except Exception:
                pass

    def _may_replace_entry_photo(self, record: PersonIdentity, tracker_id: Optional[str]) -> bool:
        """The entry photo is fixed once set. The one exception is the edge refining it: the track that
        registered the visitor sends better portraits during its first seconds (local_detector, track_age
        <= 4 s), so allow replacement only from that tracker, within APPEARANCE_REFINE_SECONDS of
        registration, before any re-entry.
        2026-12-14: VIS-2026-1388's entry photo was replaced at 12:38, 14:29 and 14:42 by three different
        people the edge had mislabelled as her; each was checked only against the previous (already wrong)
        photo, and her real 10:43 photo was deleted."""
        if not getattr(record, "avatar_url", None):
            return True
        if not tracker_id or str(tracker_id) != str(registration_tracker(record.notes) or ""):
            return False
        if len(self._load_visit_log(record)) > 1:
            return False
        created = to_ist(record.created_at)
        if created is None:
            return False
        return (datetime.now(IST) - created).total_seconds() <= self.APPEARANCE_REFINE_SECONDS

    def _replace_entry_photo(self, record: PersonIdentity, crop: np.ndarray) -> Optional[str]:
        """Write `crop` as the visitor's entry photo (caller checked _may_replace_entry_photo). The first
        visit's log photo follows it, and the old file is removed when nothing else shows it."""
        os.makedirs("static/uploads/visitors", exist_ok=True)
        now_epoch = int(datetime.now(timezone.utc).timestamp())
        filename = f"{record.person_id}_{now_epoch}.jpg"
        filepath = os.path.join("static", "uploads", "visitors", filename)
        if not cv2.imwrite(filepath, crop, [cv2.IMWRITE_JPEG_QUALITY, 95]):
            return None
        new_url = f"/static/uploads/visitors/{filename}"
        old_url = getattr(record, "avatar_url", None)
        segs = self._load_visit_log(record)
        if len(segs) == 1 and segs[0].get("in_img") in (None, old_url):
            self._set_segment_image(record, "in_img", new_url, 0)
        if old_url != new_url:
            self._discard_replaced_snapshot(record, "avatar_url")
        record.avatar_url = new_url
        return new_url

    def _save_reentry_snapshot(self, record: PersonIdentity, crop: Optional[np.ndarray]) -> Optional[str]:
        """Write the crop taken at a re-entry; returns its URL. Kept per segment (purged by retention)."""
        if crop is None or getattr(crop, "size", 0) == 0:
            return None
        try:
            os.makedirs("static/uploads/visitors", exist_ok=True)
            filename = f"{record.person_id}_in_{int(datetime.now(timezone.utc).timestamp())}.jpg"
            cv2.imwrite(os.path.join("static", "uploads", "visitors", filename), crop, [cv2.IMWRITE_JPEG_QUALITY, 95])
            return f"/static/uploads/visitors/{filename}"
        except Exception as e:
            logger.error("Failed to write re-entry snapshot: %s", str(e))
            return None

    def _open_visit_segment(self, record: PersonIdentity, when: datetime, in_img: Optional[str] = None) -> int:
        """Append a new open segment. Returns the number of re-entries (segments - 1)."""
        segs = self._load_visit_log(record)
        if segs and segs[-1]["out"] is None:
            segs[-1]["out"] = (to_ist(record.last_seen_at) or to_ist(when)).isoformat()
        if segs and not segs[-1].get("out_img") and getattr(record, "exit_avatar_url", None):
            segs[-1]["out_img"] = record.exit_avatar_url  # backfill before the exit photo is cleared
        if segs and not segs[0].get("in_img") and getattr(record, "avatar_url", None):
            segs[0]["in_img"] = record.avatar_url
        new_seg = {"in": to_ist(when).isoformat(), "out": None}
        if in_img:
            new_seg["in_img"] = in_img
        segs.append(new_seg)
        self._save_visit_log(record, segs)
        return len(segs) - 1

    @staticmethod
    def _fmt_clock(iso: Optional[str]) -> Optional[str]:
        if not iso:
            return None
        try:
            return datetime.fromisoformat(iso).astimezone(IST).strftime("%I:%M:%S %p")
        except Exception:
            return None

    @staticmethod
    def _exit_photo_trusted(record: PersonIdentity) -> bool:
        """Whether the latest exit photo can stand for this visitor: confirmed, or a Likely match nobody
        flagged. Best guesses and exits marked Needs Review may show someone else."""
        from app.services.exit_recheck_service import exit_level  # imports this module; avoid a cycle

        if "Exit Match:" not in (record.notes or ""):
            return True  # no match note to judge by (legacy rows); nothing says it is someone else
        level = exit_level(record.notes)
        if level == "confirmed":
            return True
        if level == "guess":
            return False
        notes = record.notes or ""
        return "Needs Review" not in notes[notes.rfind("Exit Match:"):]

    def _duplicate_record_pair(
        self, rec_a: PersonIdentity, rec_b: PersonIdentity, crops: Dict[str, Optional[np.ndarray]]
    ) -> Optional[tuple]:
        """(newer, older, reid) when two open records are the same person registered twice, else None.

        Decided from the two ENTRY photos against each other: a full appearance match (no veto) at
        Re-ID >= EXIT_DUPLICATE_REID_MIN. Different look-alikes stay ambiguous. 2026-12-02 12:50: one man
        in a striped tee was VIS-2026-1041 (12:11, exit missed) and VIS-2026-1050 (12:46 re-entry).

        The visit times must fit that story too: once the newer record exists, the person is tracked under
        it, so the older record should not start new visits. If it re-entered after the newer one was
        created, two people were coming and going at once. 2026-12-14 13:15: VIS-2026-1413 (12:18, printed
        black tee) and VIS-2026-1408 (re-entered 12:22 and 13:12, black hoodie) scored 0.883 as one person,
        so the exit went to 1413 although it scored lower (0.908 vs 0.927) and was 1408 walking out.
        """
        crop_a, crop_b = crops.get(rec_a.person_id), crops.get(rec_b.person_id)
        if crop_a is None or crop_b is None:
            return None
        t_a, t_b = to_ist(rec_a.created_at), to_ist(rec_b.created_at)
        if t_a is None or t_b is None:
            return None
        newer, older = (rec_a, rec_b) if t_a >= t_b else (rec_b, rec_a)
        newer_created = max(t_a, t_b)
        slack = float(getattr(settings, "EXIT_DUPLICATE_OVERLAP_SLACK_S", 60.0))
        for seg in self._load_visit_log(older)[1:]:
            try:
                seg_in = datetime.fromisoformat(seg["in"]).astimezone(IST)
            except Exception:
                continue
            if (seg_in - newer_created).total_seconds() > slack:
                return None
        try:
            reid, _, _, same = self.body_embedder.verify_appearance(crop_a, crop_b)
        except Exception:
            return None
        if not same or reid < float(getattr(settings, "EXIT_DUPLICATE_REID_MIN", 0.86)):
            return None
        return (newer, older, float(reid))

    def _face_exit_clothing_veto(
        self,
        cand: PersonIdentity,
        exit_crop_img: Optional[np.ndarray],
        exit_body_emb: Optional[np.ndarray],
        extra_exit_crops: Optional[List[np.ndarray]],
    ) -> Optional[dict]:
        """Clothing check for an exit about to be attached by face alone.

        ArcFace on this CCTV is weak: some stored faces look like many people (2026-12-08: VIS-2026-1062's
        face scored 0.69 against a different man), so a cream-shirt visitor got a stranger's exit at face
        0.545 with no clothing comparison. The face match stands unless verify_appearance vetoes the pair
        (clearly different shirt, trousers or hair). Returns the body comparison when it vetoed, else None.
        With no entry photo there is no clothing evidence, so nothing is vetoed.
        """
        if exit_crop_img is None:
            return None
        c_path = (getattr(cand, "avatar_url", None) or "").lstrip("/").split("?")[0]
        cand_crop = cv2.imread(c_path) if c_path and os.path.isfile(c_path) else None
        if cand_crop is None:
            return None
        try:
            reid_s, cloth_s, _, _ = self.body_embedder.verify_appearance(
                crop1=exit_crop_img,
                crop2=cand_crop,
                emb1=exit_body_emb,
                emb2=None,
                extra_crops1=extra_exit_crops or None,
            )
        except Exception as e:
            logger.warning("Clothing check for face exit match %s failed: %s", cand.person_id, e)
            return None
        veto = getattr(self.body_embedder, "last_veto", None)
        # face_conflict re-runs a face comparison; the face decision was already made by the caller.
        if not veto or veto.startswith("face_conflict"):
            return None
        return {"pid": cand.person_id, "reid": round(float(reid_s), 3), "cloth": round(float(cloth_s), 3),
                "veto": veto}

    def _continuous_track_note(
        self, reid: float, cloth: float, score: float, is_match: bool, veto: Optional[str]
    ) -> Tuple[str, Optional[str]]:
        """Exit note for the visit's own unbroken track, plus a review reason when its photos disagree.

        verify_appearance caps non-matches at 0.45 (and penalises vetoes) so they never pass the search's
        0.48 bar. That cap is not a similarity: on a continuous track it showed a real match (Re-ID 82%,
        cloth 97%, VIS-2026-1065) as "45% low confidence". Report the uncapped photo score instead.
        The track stays the evidence, but when the photos clearly disagree (a veto, or Re-ID below the band
        where same-person front/back views fall) a tracker ID swap between two people is possible, so staff
        confirm it.
        """
        if veto:
            # The veto zeroed/clamped clothing; Re-ID is the only undistorted number.
            pct = reid
            note = f"Exit Match: {pct*100:.1f}% (Re-ID: {reid*100:.0f}%, Continuous Track)"
        else:
            pct = score if is_match else 0.60 * reid + 0.40 * cloth
            note = f"Exit Match: {pct*100:.1f}% (Re-ID: {reid*100:.0f}%, Cloth: {cloth*100:.0f}%, Continuous Track)"
        review_cfg = getattr(self.body_embedder, "review_band", None)
        weak_reid = float(review_cfg["reid_min"]) if review_cfg else clothing_color.WEAK_REID_MIN
        review = None
        if veto and veto.startswith("face_conflict"):
            review = f"continuous track {reid*100:.0f}% Re-ID, face angle differed, please confirm"
        elif veto:
            what = {"incompatible_torso": "shirt colour differs", "legs_contradict": "trousers differ",
                    "head_contradiction": "hair/headwear differs"}.get(veto.split("(")[0], "appearance differs")
            review = f"continuous track, but {what}, please confirm"
        elif not is_match and reid < weak_reid:
            review = f"continuous track, but appearance differs (Re-ID {reid*100:.0f}%), please confirm"
        return note, review

    def _recheck_exit_match(
        self, record: PersonIdentity, exit_crop: Optional[np.ndarray], trusted: bool = False
    ) -> Optional[str]:
        """Decides whether staff should confirm this exit (human-in-the-loop).

        Returns None when the match can stand on its own: face-based, the same continuous track that
        registered the visitor (`trusted`), or a body match scoring >= EXIT_CONFIDENT_SCORE.
        Otherwise a short reason the match should be reviewed by staff. Body Re-ID and clothing colour
        cannot reliably tell similar-looking people apart on this camera (labelled snapshots: 12 of 38
        automatic matches were wrong, with overlapping scores), so a person confirms the doubtful ones.
        """
        pct = latest_exit_match_pct(record.notes)
        if pct is None or trusted:
            return None
        # Face-based exit matches are scored on a different scale and are not reviewed here.
        last_note = (record.notes or "").rsplit("Exit Match:", 1)[-1]
        if "Face Sim" in last_note:
            return None
        confident = float(getattr(settings, "EXIT_CONFIDENT_SCORE", 0.85))
        uncertain = f"{pct:.0f}% match is not certain, please confirm" if pct / 100.0 < confident else None
        if exit_crop is None or exit_crop.size == 0:
            return uncertain
        low = float(getattr(settings, "EXIT_RECHECK_BAND_LOW", 0.60))
        high = float(getattr(settings, "EXIT_RECHECK_BAND_HIGH", 0.75))
        if not (low <= pct / 100.0 < high):
            return uncertain
        entry_crop = None
        if getattr(record, "avatar_url", None):
            c_path = record.avatar_url.lstrip("/").split("?")[0]
            if os.path.isfile(c_path):
                entry_crop = cv2.imread(c_path)
        if entry_crop is None:
            return uncertain
        try:
            d1 = clothing_color.describe(self.body_embedder.unpad_canvas(exit_crop))
            d2 = clothing_color.describe(self.body_embedder.unpad_canvas(entry_crop))
            if d1.torso is None or d2.torso is None:
                return f"{pct:.0f}% match, shirt not visible to confirm"
            torso_sim = clothing_color.hist_similarity(d1.torso, d2.torso)
            torso_min = float(getattr(settings, "EXIT_RECHECK_TORSO_MIN", 0.60))
            same_tag = (
                d1.torso.tag == d2.torso.tag
                or clothing_color.TAG_UNKNOWN in (d1.torso.tag, d2.torso.tag)
                or d1.torso.patterned
                or d2.torso.patterned
            )
            if torso_sim < torso_min or not same_tag:
                logger.info(
                    "Exit recheck FAILED for %s (score %.0f%%): torso_sim=%.2f (min %.2f), '%s' vs '%s'. Flagged for review.",
                    record.person_id, pct, torso_sim, torso_min, d2.tag, d1.tag,
                )
                return f"{pct:.0f}% match, shirt differs ({d2.torso.tag} vs {d1.torso.tag})"
        except Exception as ex:
            logger.debug("Exit recheck skipped: %s", ex)
        return uncertain

    def _reopen_visit(
        self,
        record: PersonIdentity,
        req: VisitorDetectRequest,
        now_utc: datetime,
        similarity: float,
        crop: Optional[np.ndarray] = None,
        note_extra: Optional[str] = None,
    ) -> VisitorDetectResponse:
        """Resume a same-day visitor who left and came back: same ID, new entry segment.
        `note_extra` says how the re-entry was matched when no similarity score applies."""
        n_reentries = self._open_visit_segment(record, now_utc, self._save_reentry_snapshot(record, crop))
        record.exit_time = None
        record.last_seen_at = now_utc
        if req.camera_name:
            record.camera_source = req.camera_name
        if req.zone:
            record.zone_entered = req.zone
        if not record.assigned_salesperson:
            record.is_waiting = bool(getattr(req, "is_waiting", False) or False)
        # The previous exit photo belongs to the closed segment (kept in its visit-log entry);
        # the next exit will save a fresh one.
        record.exit_avatar_url = None
        note = f"Re-entry #{n_reentries}"
        if req.tracker_id:
            note += f" (Tracker #{req.tracker_id})"
        if similarity and similarity > 0:
            note += f" | Entry Match: {similarity*100:.1f}%"
        if note_extra:
            note += f" | {note_extra}"
        record.notes = append_note(record.notes, note)
        self.db.add(record)
        self.db.commit()
        self.db.refresh(record)
        self._link_tracker_to_identity(req.tracker_id, req.camera_id, record)
        logger.info(
            "Visitor %s RE-ENTERED (re-entry #%d, similarity %.3f). Resumed same record.",
            record.person_id, n_reentries, similarity,
        )
        return VisitorDetectResponse(
            status="VISITOR_REIDENTIFIED",
            is_employee=False,
            person_id=record.person_id,
            is_new=False,
            visitor=self._to_visitor_response(record),
            message=f"Visitor {record.person_id} re-entered (visit #{n_reentries + 1}). Resumed existing record.",
        )

    def _match_departed_by_body(self, crop: np.ndarray, now_utc: datetime) -> Optional[tuple]:
        """Find today's visitor that `crop` (a person entering) is coming back as.

        Candidates are visitors who departed earlier today, and also today's records still OPEN whose exit
        was never seen (stricter bar, see OPEN_REENTRY_*): otherwise a missed exit turns the person's next
        entry into a second ID (2026-12-02: VIS-2026-1041 at 12:11, exit missed, re-minted as 1050 at 12:46).

        Each candidate is scored on its best photo: entry, latest exit, and up to two earlier segment photos.
        Someone walking back in looks most like their own exit photo from minutes ago.
        The winner must lead every other visitor by REENTRY_BODY_MARGIN, except rivals that are
          - the same person already split across rows (photos match each other at EXIT_DUPLICATE_REID_MIN),
            otherwise one missed re-entry blocks all later ones, and
          - not an appearance match themselves, when the winner matched its exit photo from within
            RECENT_REENTRY_WINDOW_S.
        2026-12-02: one woman became VIS-2026-1071, 1091, 1093 and 1110. 13:59 matched her 20 s old exit photo
        at 0.863 but a non-matching stranger scored 0.826; at 14:04 and 14:44 her own duplicate rows tied.
        Returns (record, combined_score, was_open) or None when there is no match or it is not clear-cut.
        """
        reid_min = float(getattr(settings, "REENTRY_BODY_REID_MIN", 0.74))
        margin = float(getattr(settings, "REENTRY_BODY_MARGIN", 0.04))
        open_reid_min = float(getattr(settings, "OPEN_REENTRY_REID_MIN", 0.86))
        open_cloth_min = float(getattr(settings, "OPEN_REENTRY_CLOTH_MIN", 0.80))
        open_min_absence = float(getattr(settings, "OPEN_REENTRY_MIN_ABSENCE_S", 60.0))
        recent_window = float(getattr(settings, "RECENT_REENTRY_WINDOW_S", 600.0))
        dup_reid_min = float(getattr(settings, "EXIT_DUPLICATE_REID_MIN", 0.86))
        now_ist = datetime.now(IST)
        today = now_ist.date()
        curr_emb = self.body_embedder.extract_embedding(crop)
        if curr_emb is None:
            return None
        # Only today's visitors can re-enter; bound the query in SQL instead of loading the whole
        # retention window (7 days). One hour of slack covers naive/aware timestamp handling on SQLite;
        # the exact IST-date check below still applies.
        day_start_utc = now_ist.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(timezone.utc)
        cands = (
            self.db.query(PersonIdentity)
            .filter(
                PersonIdentity.is_expired.is_(False),
                PersonIdentity.created_at >= day_start_utc - timedelta(hours=1),
            )
            .all()
        )

        def load(url: Optional[str]) -> Optional[np.ndarray]:
            if not url:
                return None
            path = url.lstrip("/").split("?")[0]
            img = cv2.imread(path) if os.path.isfile(path) else None
            return img if img is not None and img.size > 0 else None

        def seconds_since_exit(cand: PersonIdentity, segs: List[dict]) -> Optional[float]:
            out_dt = None
            if segs and segs[-1].get("out"):
                try:
                    out_dt = datetime.fromisoformat(segs[-1]["out"]).astimezone(IST)
                except Exception:
                    out_dt = None
            out_dt = out_dt or to_ist(cand.last_seen_at)
            return (now_ist - out_dt).total_seconds() if out_dt else None

        scored = []
        for cand in cands:
            created = to_ist(cand.created_at)
            if created is None or created.date() != today:
                continue
            departed = cand.exit_time is not None
            segs = self._load_visit_log(cand)
            latest_exit = getattr(cand, "exit_avatar_url", None) or (
                segs[-1].get("out_img") if departed and segs else None)
            untrusted_exit = None
            if latest_exit and not self._exit_photo_trusted(cand):
                # A flagged or best-guess exit photo may be someone else; matching a re-entry to it carries
                # the mistake forward. 2026-12-14 14:02: VIS-2026-1408's man re-entered and matched the
                # 13:15 exit wrongly given to VIS-2026-1413 (flagged for review), at 88%.
                untrusted_exit = latest_exit
                latest_exit = None
            earlier = []  # earlier segment photos, most recent first
            for s in reversed(segs):
                for k in ("out_img", "in_img"):
                    u = s.get(k)
                    if u and u not in earlier and u not in (latest_exit, untrusted_exit, cand.avatar_url):
                        earlier.append(u)
            refs = []  # (crop, emb, is_latest_exit)
            entry_crop = load(getattr(cand, "avatar_url", None))
            # Prefer the entry photo: a stored vector may come from another Re-ID model (edge OSNet).
            entry_emb = None if entry_crop is not None else cand.get_body_embedding_vector()
            if entry_crop is not None or entry_emb is not None:
                refs.append((entry_crop, entry_emb, False))
            exit_crop = load(latest_exit)
            if exit_crop is not None:
                refs.append((exit_crop, None, True))
            for u in earlier[:2]:
                c = load(u)
                if c is not None:
                    refs.append((c, None, False))
            if not refs:
                continue
            since_exit = seconds_since_exit(cand, segs) if departed else None
            best = None  # (reid, cloth, score, is_match)
            recent_exit = False
            for r_crop, r_emb, is_latest_exit in refs:
                res = tuple(self.body_embedder.verify_appearance(crop1=crop, crop2=r_crop, emb1=curr_emb, emb2=r_emb))
                res = (float(res[0]), float(res[1]), float(res[2]), bool(res[3]))
                # A photo that matches beats a higher-Re-ID photo that was vetoed (e.g. a jacket taken off
                # since the entry photo): otherwise the veto hides a genuine match on the latest exit photo.
                if best is None or (res[3], res[0]) > (best[3], best[0]):
                    best = res
                if is_latest_exit and res[3] and since_exit is not None and 0 <= since_exit <= recent_window:
                    recent_exit = True
            scored.append({
                "rec": cand, "reid": best[0], "cloth": best[1], "score": best[2], "match": best[3],
                "departed": departed, "recent_exit": recent_exit,
                "crops": [r[0] for r in refs if r[0] is not None],
            })

        def eligible_ok(s) -> bool:
            if s["departed"]:
                return (s["match"] and s["reid"] >= reid_min) or s["recent_exit"]
            # An open record is only "returning" when its person has been out of sight for a while (a record
            # seen moments ago is someone still inside) and the body match clears the auto-match bar.
            last = to_ist(s["rec"].last_seen_at) or to_ist(s["rec"].created_at)
            absent = (now_ist - last).total_seconds() if last else 0.0
            return (s["match"] and absent >= open_min_absence
                    and s["reid"] >= open_reid_min and s["cloth"] >= open_cloth_min)

        def same_person(a, b) -> bool:
            """Two rows of one person: any of their photos match each other at the duplicate bar."""
            for ca in a["crops"]:
                for cb in b["crops"]:
                    try:
                        reid, _, _, same = self.body_embedder.verify_appearance(ca, cb)
                    except Exception:
                        continue
                    if same and reid >= dup_reid_min:
                        return True
            return False

        eligible = [s for s in scored if eligible_ok(s)]
        if not eligible:
            return None
        best = max(eligible, key=lambda s: s["reid"])
        runner_up, dup_ids = 0.0, []
        for s in scored:
            if s is best:
                continue
            if best["reid"] - s["reid"] >= margin:
                runner_up = max(runner_up, s["reid"])
                continue
            if best["recent_exit"] and not s["match"]:
                continue  # fresh exit-photo match vs a rival that is not even an appearance match
            if same_person(best, s):
                dup_ids.append(s["rec"].person_id)
                continue
            logger.info("Body re-entry for %s suppressed: reid %.3f vs %s at %.3f (margin < %.2f).",
                        best["rec"].person_id, best["reid"], s["rec"].person_id, s["reid"], margin)
            return None
        was_open = not best["departed"]
        logger.info("Body re-entry matched %s visitor %s (reid %.3f, cloth %.3f, runner-up %.3f%s%s).",
                    "OPEN (exit missed)" if was_open else "departed", best["rec"].person_id, best["reid"],
                    best["cloth"], runner_up, ", via recent exit photo" if best["recent_exit"] else "",
                    f", same person as {', '.join(dup_ids)}" if dup_ids else "")
        return best["rec"], best["score"], was_open

    def _match_same_track_reentry(self, req: VisitorDetectRequest, now_utc: datetime) -> Optional[PersonIdentity]:
        """The visitor whose exit was on this same unbroken track moments ago (door bounce), or None.

        Only when the edge vouches for the track (same_track_as_last_exit: it never lost the track between the
        exit and this entry) and exactly one of today's departed visitors had their latest exit on this tracker
        and camera within SAME_TRACK_REENTRY_WINDOW_S. That exit must be one we trust (not a best guess or
        flagged for review), otherwise its mistake would carry into the next visit.
        2026-12-14 15:15: VIS-2026-1472 left on #39 and came back on #39 5 s later with a phone over his face
        (face 0.30, body 0.61 against his photos); without this he became VIS-2026-1474."""
        if not getattr(req, "same_track_as_last_exit", False) or not req.tracker_id or req.is_entrance is False:
            return None
        window = float(getattr(settings, "SAME_TRACK_REENTRY_WINDOW_S", 60.0))
        now_ist = to_ist(now_utc) or datetime.now(IST)
        cands = (
            self.db.query(PersonIdentity)
            .filter(
                PersonIdentity.is_expired.is_(False),
                PersonIdentity.exit_time.isnot(None),
                PersonIdentity.last_seen_at >= now_utc - timedelta(seconds=window + 3600),  # tz slack (SQLite)
            )
            .all()
        )
        hits = []
        for cand in cands:
            segs = self._load_visit_log(cand)
            last = segs[-1] if segs else None
            if not last or not last.get("out") or str(last.get("out_trk") or "") != str(req.tracker_id):
                continue
            if last.get("out_cam") and req.camera_name and last["out_cam"] != req.camera_name:
                continue
            try:
                since_exit = (now_ist - datetime.fromisoformat(last["out"]).astimezone(IST)).total_seconds()
            except Exception:
                continue
            if 0.0 <= since_exit <= window:
                hits.append((cand, since_exit))
        if len(hits) != 1:
            if hits:
                logger.info("Same-track re-entry on tracker #%s ambiguous (%s); using normal matching.",
                            req.tracker_id, ", ".join(c.person_id for c, _ in hits))
            return None
        cand, since_exit = hits[0]
        if not self._exit_photo_trusted(cand):
            logger.info("Same-track re-entry on tracker #%s: %s's exit is not trusted; using normal matching.",
                        req.tracker_id, cand.person_id)
            return None
        logger.info("Same-track re-entry: tracker #%s walked back in %.0f s after exiting as %s.",
                    req.tracker_id, since_exit, cand.person_id)
        return cand

    def _link_tracker_to_identity(
        self,
        tracker_id: Optional[str],
        camera_id: Optional[str],
        record: PersonIdentity,
    ) -> None:
        """Back-link an unattributed today VisitorTrack (created by /footfall before /detect) to `record`."""
        if not tracker_id or record is None:
            return
        today_start_utc = datetime.now(IST).replace(hour=0, minute=0, second=0, microsecond=0).astimezone(timezone.utc)
        q = self.db.query(VisitorTrack).filter(
            VisitorTrack.tracker_id == str(tracker_id),
            VisitorTrack.first_seen_at >= today_start_utc,
            VisitorTrack.person_id.is_(None),
        )
        if camera_id:
            try:
                q = q.filter(VisitorTrack.camera_id == uuid.UUID(str(camera_id)))
            except (ValueError, TypeError):
                pass
        tracks = q.all()
        if not tracks:
            return
        for vt in tracks:
            vt.person_id = record.person_id
            vt.person_identity_id = record.id
            self.db.add(vt)
        self.db.commit()

    def _to_visitor_response(self, record: PersonIdentity) -> VisitorResponse:
        # Convert created_at and last_seen_at to Indian Standard Time (IST) 12-hour AM/PM format
        created_ist = to_ist(record.created_at)
        last_seen_ist = to_ist(record.last_seen_at)
        now_ist = datetime.now(IST)

        first_seen_str = (
            created_ist.strftime("%I:%M %p")
            if created_ist
            else now_ist.strftime("%I:%M %p")
        )
        last_seen_str = (
            last_seen_ist.strftime("%I:%M %p")
            if last_seen_ist
            else None
        )

        date_str = (
            created_ist.strftime("%Y-%m-%d")
            if created_ist
            else now_ist.strftime("%Y-%m-%d")
        )

        # Resolve departure / exit time
        exit_time_val = getattr(record, "exit_time", None)

        if not exit_time_val and created_ist:
            # If the visit is from a previous calendar date (in IST), departure was when last seen
            if created_ist.date() < now_ist.date():
                exit_time_val = last_seen_str or first_seen_str
                record.exit_time = exit_time_val
                self._close_visit_segment(record, last_seen_ist or created_ist)
                record.is_waiting = False
                try:
                    self.db.add(record)
                    self.db.commit()
                except Exception:
                    pass
            elif last_seen_ist:
                # If visitor hasn't been seen in > 4 hours today, mark departed
                if (now_ist - last_seen_ist).total_seconds() > 14400:
                    exit_time_val = last_seen_str
                    record.exit_time = exit_time_val
                    self._close_visit_segment(record, last_seen_ist)
                    record.is_waiting = False
                    try:
                        self.db.add(record)
                        self.db.commit()
                    except Exception:
                        pass

        visit_segs = self._load_visit_log(record)
        latest_entry_at = None
        if visit_segs:
            try:
                latest_entry_at = datetime.fromisoformat(visit_segs[-1]["in"]).astimezone(IST).isoformat()
            except Exception:
                latest_entry_at = None
        if latest_entry_at is None and created_ist:
            latest_entry_at = created_ist.isoformat()
        visit_log_out = []
        for idx, seg in enumerate(visit_segs):
            out_str = self._fmt_clock(seg["out"])
            if out_str is None and idx == len(visit_segs) - 1 and exit_time_val:
                out_str = exit_time_val  # closed via legacy path without a stored out time
            is_last = idx == len(visit_segs) - 1
            in_img = seg.get("in_img") or (record.avatar_url if idx == 0 else None)
            out_img = seg.get("out_img") or (
                record.exit_avatar_url if is_last and out_str and getattr(record, "exit_avatar_url", None) else None
            )
            visit_log_out.append({
                "entryTime": self._fmt_clock(seg["in"]) or first_seen_str,
                "exitTime": out_str,
                "entryImage": in_img,
                "exitImage": out_img,
            })

        # Calculate duration in minutes (till exit if departed, or till now if active inside)
        duration = 0
        if created_ist:
            end_time = None
            if exit_time_val:
                try:
                    # Parse exit time string into today's datetime in IST
                    t_struct = datetime.strptime(exit_time_val.strip(), "%I:%M %p").time()
                    end_time = datetime.combine(created_ist.date(), t_struct, tzinfo=IST)
                    if end_time < created_ist:
                        # If exit was within the same minute as entry (e.g. 5 seconds later)
                        if exit_time_val == first_seen_str:
                            end_time = created_ist
                        elif last_seen_ist and last_seen_ist >= created_ist:
                            end_time = last_seen_ist
                except Exception:
                    end_time = last_seen_ist or now_ist
            elif last_seen_ist:
                # Active inside if seen within 4 hours, otherwise departed when last seen
                is_active = (now_ist - last_seen_ist).total_seconds() <= 14400
                end_time = now_ist if is_active else last_seen_ist
            else:
                end_time = now_ist

            delta_sec = max(0.0, (end_time - created_ist).total_seconds())
            # With re-entries, total time is the sum of the in-showroom segments (gaps excluded).
            if len(visit_segs) > 1:
                delta_sec = 0.0
                for idx, seg in enumerate(visit_segs):
                    s_in = datetime.fromisoformat(seg["in"])
                    if seg["out"]:
                        s_out = datetime.fromisoformat(seg["out"])
                    elif idx == len(visit_segs) - 1:
                        s_out = end_time
                    else:
                        s_out = s_in
                    delta_sec += max(0.0, (s_out - s_in).total_seconds())
            duration = int(round(delta_sec / 60.0))

        # Parse and resolve zone dwell breakdown
        zone_dwell_dict: Dict[str, str] = {}
        if getattr(record, "zone_dwell", None):
            try:
                if isinstance(record.zone_dwell, dict):
                    zone_dwell_dict = record.zone_dwell
                elif isinstance(record.zone_dwell, str):
                    zone_dwell_dict = json.loads(record.zone_dwell)
            except Exception:
                pass
        if not zone_dwell_dict:
            primary_z = record.zone_entered or "Main Showroom"
            zone_dwell_dict = {primary_z: f"{duration} mins"}

        # Dynamic cache-busting timestamp on avatarUrl (verify file exists on disk)
        avatar_url_res = record.avatar_url
        if avatar_url_res:
            mtime = 0
            try:
                clean_path = avatar_url_res.lstrip("/").split("?")[0]
                if os.path.isfile(clean_path):
                    mtime = int(os.path.getmtime(clean_path))
                else:
                    avatar_url_res = None
            except Exception:
                pass
            if avatar_url_res and mtime:
                base_url = avatar_url_res.split("?")[0]
                avatar_url_res = f"{base_url}?t={mtime}"

        # Dynamic cache-busting timestamp on exitAvatarUrl (verify file exists on disk)
        exit_avatar_url_res = getattr(record, "exit_avatar_url", None)
        if exit_avatar_url_res:
            mtime_e = 0
            try:
                clean_path_e = exit_avatar_url_res.lstrip("/").split("?")[0]
                if os.path.isfile(clean_path_e):
                    mtime_e = int(os.path.getmtime(clean_path_e))
                else:
                    exit_avatar_url_res = None
            except Exception:
                pass
            if exit_avatar_url_res and mtime_e:
                base_url_e = exit_avatar_url_res.split("?")[0]
                exit_avatar_url_res = f"{base_url_e}?t={mtime_e}"

        # Resolve waiting time metrics
        waiting_sec = int(getattr(record, "waiting_seconds", 0) or 0)
        is_waiting = bool(getattr(record, "is_waiting", False) or False)
        # If visitor has already departed or has an assigned salesperson, they are attended
        if record.exit_time or record.assigned_salesperson:
            is_waiting = False
        cutoff_sec = get_waiting_cutoff_seconds()
        waiting_breach = bool(getattr(record, "waiting_breach", False) or (waiting_sec >= cutoff_sec))
        w_mins = waiting_sec // 60
        w_secs = waiting_sec % 60
        waiting_formatted = f"{w_mins}m {w_secs:02d}s" if w_mins > 0 else f"{w_secs}s"

        # Resolve Entry-Exit matching confidence score for debugging and verification
        exit_match_conf = None
        if exit_avatar_url_res:
            latest_pct = latest_exit_match_pct(record.notes)
            if latest_pct is not None:
                exit_match_conf = round(latest_pct / 100.0, 3)
            elif avatar_url_res:
                try:
                    clean_c1 = avatar_url_res.lstrip("/").split("?")[0]
                    clean_c2 = exit_avatar_url_res.lstrip("/").split("?")[0]
                    if os.path.isfile(clean_c1) and os.path.isfile(clean_c2):
                        im1 = cv2.imread(clean_c1)
                        im2 = cv2.imread(clean_c2)
                        if im1 is not None and im2 is not None:
                            _, _, score, same = self.body_embedder.verify_appearance(im1, im2)
                            # A non-match score is capped at 0.45 and is not a similarity: show nothing.
                            exit_match_conf = round(score, 3) if same else None
                except Exception:
                    pass

        return VisitorResponse(
            id=str(record.id),
            visitorId=record.person_id,
            avatarUrl=avatar_url_res,
            exitAvatarUrl=exit_avatar_url_res,
            firstSeenTime=first_seen_str,
            lastSeenTime=last_seen_str,
            exitTime=exit_time_val,
            visitorType=record.visitor_type or "New",
            visitPurpose=record.visit_purpose,
            visitOutcome=getattr(record, "visit_outcome", None),
            assignedSalesperson=record.assigned_salesperson,
            durationMinutes=duration,
            notes=record.notes or "",
            staffNotes=getattr(record, "staff_notes", None),
            customerName=getattr(record, "customer_name", None),
            customerPhone=getattr(record, "customer_phone", None),
            taggingStatus=record.tagging_status or ("Tagged" if record.visit_purpose else "Untagged"),
            date=date_str,
            genderEstimated=record.gender_estimated or "Unspecified",
            ageGroupEstimated=record.age_group_estimated or "26-35",
            zoneEntered=record.zone_entered or "Main Showroom",
            confidenceScore=(
                round(latest_entry_match_pct(record.notes) / 100.0, 3)
                if latest_entry_match_pct(record.notes) is not None
                else None
            ),
            exitMatchConfidence=exit_match_conf,
            cameraSource=record.camera_source or "Entrance Camera",
            zoneDwell=zone_dwell_dict,
            waitingSeconds=waiting_sec,
            isWaiting=is_waiting,
            waitingBreach=waiting_breach,
            waitingFormatted=waiting_formatted,
            visitLog=visit_log_out,
            latestEntryAt=latest_entry_at,
        )

    def list_visitors(
        self,
        tagging_status: Optional[str] = None,
        visit_purpose: Optional[str] = None,
        date_from: Optional[date] = None,
        date_to: Optional[date] = None,
    ) -> VisitorListResponse:
        # A date-bounded request returns the whole range (the dashboard's Yesterday / 7-day / custom views
        # need complete days); an undated one keeps the newest-200 cap.
        limit = self.DATED_LIST_LIMIT if (date_from or date_to) else 200
        records = self.repo.list_visitors(
            tagging_status=tagging_status,
            visit_purpose=visit_purpose,
            limit=limit,
            date_from=date_from,
            date_to=date_to,
        )
        # The dashboard polls without filters every 2.5 s: then both queries are identical, so reuse it.
        unfiltered = all((not f) or f.lower() == "all" for f in (tagging_status, visit_purpose))
        all_records = records if unfiltered else self.repo.list_visitors(
            tagging_status=None, visit_purpose=None, limit=limit, date_from=date_from, date_to=date_to
        )

        tagged = sum(1 for r in all_records if r.tagging_status == "Tagged" or r.visit_purpose)
        untagged = sum(1 for r in all_records if (r.tagging_status == "Untagged" or not r.tagging_status) and not r.visit_purpose)

        items = [self._to_visitor_response(r) for r in records]
        return VisitorListResponse(
            visitors=items,
            total=len(all_records),
            tagged_count=tagged,
            untagged_count=untagged,
        )

    def tag_visitor(self, person_id: str, payload: VisitorTagRequest) -> VisitorResponse:
        record = self.repo.update_visitor_tag(
            person_id=person_id,
            visit_purpose=payload.visit_purpose,
            assigned_salesperson=payload.assigned_salesperson,
            notes=payload.notes,
            visit_outcome=payload.visit_outcome,
            customer_name=payload.customer_name,
            customer_phone=payload.customer_phone,
        )
        if not record:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Visitor with ID '{person_id}' not found.",
            )
        # If an employee is assigned, visitor is now attended -> not waiting
        if payload.assigned_salesperson:
            record.is_waiting = False
            self.db.add(record)
            self.db.commit()
            self.db.refresh(record)
        return self._to_visitor_response(record)

    @staticmethod
    def _log_exit_review(record: PersonIdentity, verdict: str) -> None:
        """Append staff's verdict on an exit match ('same' / 'different') for later model testing.

        Only file names and the score are stored, never images: snapshots follow the retention policy
        (FACE_RETENTION_DAYS) and must not be copied elsewhere. Join with static/uploads/visitors/ within
        the retention window, or export labels before it expires.
        """
        if settings.APP_ENV == "testing":
            return
        try:
            os.makedirs("logs", exist_ok=True)
            base = lambda u: os.path.basename((u or "").split("?")[0]) or None  # noqa: E731
            event = {
                "ts": datetime.now(IST).isoformat(timespec="seconds"),
                "person_id": record.person_id,
                "verdict": verdict,
                "entry": base(record.avatar_url),
                "exit": base(getattr(record, "exit_avatar_url", None)),
                "exit_match_pct": latest_exit_match_pct(record.notes),
            }
            with open(os.path.join("logs", "exit_review_labels.jsonl"), "a", encoding="utf-8") as f:
                f.write(json.dumps(event) + "\n")
        except Exception:
            pass

    def confirm_exit(self, person_id: str) -> VisitorResponse:
        """Staff confirmation: the recorded exit is the right person. Clears the review flag."""
        record = self.repo.get_by_person_id(person_id)
        if not record or record.is_expired:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Visitor with ID '{person_id}' not found.",
            )
        if not record.exit_time:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Visitor '{person_id}' has no recorded exit to confirm.",
            )
        self._log_exit_review(record, "same")
        parts = [p for p in (record.notes or "").split(" | ") if p and not p.startswith("Needs Review")]
        parts.append("Exit confirmed by staff")
        new_notes = " | ".join(parts)
        if len(new_notes) > 500:  # notes column is String(500): keep the newest part
            new_notes = new_notes[-500:]
        record.notes = new_notes
        self.db.add(record)
        self.db.commit()
        self.db.refresh(record)
        return self._to_visitor_response(record)

    def undo_exit(self, person_id: str) -> VisitorResponse:
        """Staff correction: the recorded exit was wrong, so the visitor is still inside.

        Reopens the visit (same segment, no re-entry), drops the exit photo and the review flag, and lets
        the real exit match this visitor again later.
        """
        record = self.repo.get_by_person_id(person_id)
        if not record or record.is_expired:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Visitor with ID '{person_id}' not found.",
            )
        if not record.exit_time:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Visitor '{person_id}' has no recorded exit to undo.",
            )
        self._log_exit_review(record, "different")
        # Reopen the last segment instead of appending one: the visitor never actually left.
        segs = self._load_visit_log(record)
        if segs and segs[-1]["out"] is not None:
            segs[-1]["out"] = None
            self._save_visit_log(record, segs)
        record.exit_time = None
        record.last_seen_at = datetime.now(timezone.utc)
        # Back to Inside; a floor camera will mark Waiting again if it sees them unattended.
        record.is_waiting = False
        if getattr(record, "exit_avatar_url", None):
            old_f = os.path.join(".", record.exit_avatar_url.lstrip("/").split("?")[0])
            entry_f = os.path.join(".", record.avatar_url.lstrip("/").split("?")[0]) if record.avatar_url else None
            if os.path.isfile(old_f) and (not entry_f or os.path.abspath(old_f) != os.path.abspath(entry_f)):
                try:
                    os.remove(old_f)
                except Exception:
                    pass
            record.exit_avatar_url = None
        parts = [p for p in (record.notes or "").split(" | ") if p and not p.startswith("Needs Review")]
        parts.append("Exit undone by staff")
        new_notes = " | ".join(parts)
        if len(new_notes) > 500:  # notes column is String(500): keep the newest part
            new_notes = new_notes[-500:]
        record.notes = new_notes
        self.db.add(record)
        self.db.commit()
        self.db.refresh(record)
        logger.info("Exit undone by staff for visitor %s.", record.person_id)
        return self._to_visitor_response(record)

    @staticmethod
    def _merge_zone_dwell(a: Optional[str], b: Optional[str]) -> Optional[str]:
        """Sum per-zone dwell ("22 mins") of two records; falls back to the first value if unparsable."""
        def parse(raw):
            try:
                d = json.loads(raw) if isinstance(raw, str) else (raw or {})
                return {z: int(re.search(r"\d+", str(t)).group()) for z, t in d.items()}
            except Exception:
                return None
        da, db_ = parse(a), parse(b)
        if da is None or db_ is None:
            return a or b
        for z, mins in db_.items():
            da[z] = da.get(z, 0) + mins
        return json.dumps({z: f"{m} mins" for z, m in da.items()}) if da else None

    def merge_visitors(self, person_id: str, merge_with: str) -> VisitorResponse:
        """Admin correction: two records are the SAME person (e.g. no face was captured, so the system minted
        a second ID on re-entry). The earlier record is kept and absorbs the later one's visits; the later
        record is removed. Both must be from the same day and their visits must not overlap in time.
        """
        if person_id == merge_with:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot merge a visitor with itself.")
        recs = []
        for pid in (person_id, merge_with):
            rec = self.repo.get_by_person_id(pid)
            if not rec or rec.is_expired:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Visitor with ID '{pid}' not found.")
            recs.append(rec)
        keep, absorb = sorted(recs, key=lambda r: to_ist(r.created_at))
        if to_ist(keep.created_at).date() != to_ist(absorb.created_at).date():
            raise HTTPException(status_code=status.HTTP_409_CONFLICT,
                                detail="Only visitors from the same day can be merged.")

        k_segs = self._load_visit_log(keep)
        a_segs = self._load_visit_log(absorb)
        if not k_segs or not a_segs:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="A visitor has no visit log to merge.")
        # The same person cannot be in two places: the earlier visit must be over before the later one starts.
        k_out = k_segs[-1]["out"]
        if k_out is None or datetime.fromisoformat(k_out) > datetime.fromisoformat(a_segs[0]["in"]):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"{keep.person_id} was still inside when {absorb.person_id} arrived, so they overlap and cannot be the same person.",
            )
        # Per-segment photos: backfill from each record's own entry/exit snapshots before they are combined.
        for segs, rec in ((k_segs, keep), (a_segs, absorb)):
            if not segs[0].get("in_img") and rec.avatar_url:
                segs[0]["in_img"] = rec.avatar_url
            if segs[-1].get("out") and not segs[-1].get("out_img") and getattr(rec, "exit_avatar_url", None):
                segs[-1]["out_img"] = rec.exit_avatar_url
        merged_segs = k_segs + a_segs

        # Keep the absorbed record's tracker tokens (so a later exit for a still-inside tracker resolves) and
        # its latest exit score; drop review flags, since an admin has now vouched for the identity.
        def clean(rec): return [p for p in (rec.notes or "").split(" | ") if p and not p.startswith("Needs Review")]
        k_parts, a_parts = clean(keep), clean(absorb)
        extra = [p for p in a_parts if p not in k_parts and (p.startswith("Tracker #") or p.startswith("Exit Match:"))]
        mark = f"Merged with {absorb.person_id} by admin"
        parts = k_parts + extra + [mark]
        while len(" | ".join(parts)) > 500 and len(parts) > 2:
            del parts[1]  # keep the leading "Appearance" part and the newest evidence
        keep_notes = " | ".join(parts)[:500]

        keep.visit_log = json.dumps(merged_segs)
        keep.exit_time = absorb.exit_time
        keep.exit_avatar_url = getattr(absorb, "exit_avatar_url", None)
        keep.last_seen_at = max(to_ist(keep.last_seen_at) or to_ist(keep.created_at),
                                to_ist(absorb.last_seen_at) or to_ist(absorb.created_at))
        keep.notes = keep_notes
        staff_parts = [n for n in (keep.staff_notes, absorb.staff_notes) if n]
        keep.staff_notes = " | ".join(dict.fromkeys(staff_parts))[:500] or None
        keep.zone_dwell = self._merge_zone_dwell(keep.zone_dwell, absorb.zone_dwell)
        keep.waiting_seconds = int(keep.waiting_seconds or 0) + int(absorb.waiting_seconds or 0)
        keep.waiting_breach = bool(keep.waiting_breach or absorb.waiting_breach)
        keep.is_waiting = bool(absorb.is_waiting) if absorb.exit_time is None else False
        for attr in ("face_embedding", "body_embedding", "visit_purpose", "visit_outcome", "assigned_salesperson",
                     "customer_name", "customer_phone", "gender_estimated", "age_group_estimated"):
            if getattr(keep, attr) is None and getattr(absorb, attr) is not None:
                setattr(keep, attr, getattr(absorb, attr))
        if keep.visit_purpose:
            keep.tagging_status = "Tagged"
        for track in self.db.query(VisitorTrack).filter(VisitorTrack.person_identity_id == absorb.id).all():
            track.person_identity_id = keep.id
            track.person_id = keep.person_id
        self._log_merge(keep, absorb)
        absorb_id = absorb.person_id
        self.db.delete(absorb)
        self.db.add(keep)
        self.db.commit()
        self.db.refresh(keep)
        logger.info("Admin merged visitor %s into %s (%d visit segments).", absorb_id, keep.person_id, len(merged_segs))
        return self._to_visitor_response(keep)

    @staticmethod
    def _log_merge(keep: PersonIdentity, absorb: PersonIdentity) -> None:
        """Record an admin-confirmed 'same person' pair (file names only) for later threshold calibration."""
        if settings.APP_ENV == "testing":
            return
        try:
            os.makedirs("logs", exist_ok=True)
            base = lambda u: os.path.basename((u or "").split("?")[0]) or None  # noqa: E731
            event = {
                "ts": datetime.now(IST).isoformat(timespec="seconds"),
                "kept": keep.person_id, "merged": absorb.person_id, "verdict": "same",
                "kept_entry": base(keep.avatar_url), "kept_exit": base(getattr(keep, "exit_avatar_url", None)),
                "merged_entry": base(absorb.avatar_url), "merged_exit": base(getattr(absorb, "exit_avatar_url", None)),
            }
            with open(os.path.join("logs", "merge_labels.jsonl"), "a", encoding="utf-8") as f:
                f.write(json.dumps(event) + "\n")
        except Exception:
            pass

    def _store_unmatched_exit(
        self, payload: VisitorZoneUpdateRequest, exit_crop: Optional[np.ndarray], now_utc: datetime
    ) -> bool:
        """Keep an exit that matched nobody, so the delayed recheck can give it to the right visitor later."""
        if exit_crop is None or exit_crop.size == 0:
            return False
        try:
            exit_at = exit_time_to_datetime(payload.exit_time, now_utc)
            os.makedirs(UNMATCHED_EXIT_DIR, exist_ok=True)
            filename = f"UNMATCHED_{int(now_utc.timestamp() * 1000)}_t{payload.tracker_id or 'x'}.jpg"
            cv2.imwrite(os.path.join(UNMATCHED_EXIT_DIR, filename), exit_crop, [cv2.IMWRITE_JPEG_QUALITY, 95])
            self.db.add(UnmatchedExit(
                exit_at=exit_at, exit_time=exit_at.strftime("%I:%M %p"), tracker_id=payload.tracker_id,
                image_url=f"/{UNMATCHED_EXIT_DIR.replace(os.sep, '/')}/{filename}", source="suppressed",
            ))
            self.db.commit()
            return True
        except Exception as e:
            self.db.rollback()
            logger.warning("Could not store unmatched exit for tracker %s: %s", payload.tracker_id, e)
            return False

    def update_visitor_zone(self, payload: VisitorZoneUpdateRequest) -> Optional[VisitorResponse]:
        """Updates real-time zone dwell durations, active zone, and departure time for a visitor."""
        record = None
        excluded_pid = getattr(payload, "exclude_person_id", None)
        if payload.person_id and payload.person_id != excluded_pid:
            record = self.repo.get_by_person_id(payload.person_id)
            # A routine (non-exit) update for a visitor who already left is stale: the edge re-linked a new
            # track to them (2026-12-08: VIS-2026-1041 picked up Tracker #58 after departing, and 1046 picked
            # up #121/#154, the tracks of other visitors). Applying it would add another person's tracker
            # token, zone dwell and waiting time, and could replace the entry photo. Re-entry goes through
            # /detect; here, fall back to the tracker lookup over visitors still inside.
            if record and not payload.exit_time and (record.exit_time is not None or record.is_expired):
                logger.info(
                    "Ignoring zone update for departed visitor %s from tracker %s.",
                    record.person_id, payload.tracker_id,
                )
                record = None
        now_utc = datetime.now(timezone.utc)
        if not record and payload.tracker_id:
            # LIKE alone is a substring match ("Tracker #4" also hits "Tracker #42"),
            # so confirm the exact tracker token before trusting the candidate.
            tracker_token = re.compile(rf"Tracker #{re.escape(str(payload.tracker_id))}(?!\d)")
            like_cands = (
                self.db.query(PersonIdentity)
                .filter(
                    PersonIdentity.notes.like(f"%Tracker #{payload.tracker_id}%"),
                    PersonIdentity.is_expired.is_(False),
                    PersonIdentity.exit_time.is_(None),
                )
                .order_by(PersonIdentity.last_seen_at.desc())
                .all()
            )
            for cand in like_cands:
                if cand.person_id != excluded_pid and tracker_token.search(cand.notes or ""):
                    record = cand
                    break

        # Extract exit image crop & embeddings (Face + Body Person Re-ID)
        exit_img_b64 = getattr(payload, "exit_image_base64", None)
        if not exit_img_b64 and payload.exit_time and getattr(payload, "face_image_base64", None):
            exit_img_b64 = payload.face_image_base64

        def _decode_b64_crop(raw_b64: Optional[str]) -> Optional[np.ndarray]:
            if not raw_b64:
                return None
            b64_str = raw_b64.split(",", 1)[1] if "," in raw_b64 else raw_b64
            b64_str = b64_str.strip()
            missing_padding = len(b64_str) % 4
            if missing_padding:
                b64_str += "=" * (4 - missing_padding)
            crop_bytes = base64.b64decode(b64_str)
            nparr = np.frombuffer(crop_bytes, np.uint8)
            img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
            return img if img is not None and img.size > 0 else None

        exit_crop_img = None
        extra_exit_crops: List[np.ndarray] = []
        exit_face_emb = None
        exit_body_emb = None
        is_reliable_exit_face = False
        if exit_img_b64:
            try:
                exit_crop_img = _decode_b64_crop(exit_img_b64)
                for extra_b64 in (getattr(payload, "exit_extra_images_base64", None) or [])[:4]:
                    try:
                        extra_img = _decode_b64_crop(extra_b64)
                        if extra_img is not None:
                            extra_exit_crops.append(extra_img)
                    except Exception:
                        continue
                if exit_crop_img is not None:
                    for face_candidate_img in [exit_crop_img] + list(reversed(extra_exit_crops)):
                        try:
                            c_face, c_lms, raw_lms = self.embedder.detect_and_crop_face(face_candidate_img)
                            if c_face is not None and c_face.size > 0 and c_lms is not None:
                                eye_d = 0.0
                                if raw_lms is not None and len(raw_lms) >= 2:
                                    pt1 = np.array(raw_lms[0], dtype=np.float32)
                                    pt2 = np.array(raw_lms[1], dtype=np.float32)
                                    eye_d = float(np.linalg.norm(pt1 - pt2))
                                face_w = c_face.shape[1]
                                # Both gates are required: a wide-but-blurry or side-profile face
                                # (tiny eye distance) must not veto or positively match an exit.
                                reliable = (face_w >= 28 and eye_d >= 16.0)
                                emb = self.embedder.extract_embedding(
                                    c_face, c_lms, full_image=face_candidate_img, raw_landmarks=raw_lms
                                )
                                if reliable:
                                    is_reliable_exit_face = True
                                    exit_face_emb = emb
                                    break
                                if exit_face_emb is None:
                                    exit_face_emb = emb
                        except Exception as e:
                            logger.warning("Could not extract exit face embedding: %s", e)
                    # Extract full-body OSNet Person Re-ID embedding from exit crop
                    exit_body_emb = self.body_embedder.extract_embedding(exit_crop_img)
            except Exception as e:
                logger.warning("Could not extract exit image embeddings: %s", e)

        vetoed_pids = {excluded_pid} if excluded_pid else set()
        exit_match_note = None
        forced_review_reason: Optional[str] = None  # set by the ViT review band: always ask staff
        dbg: Optional[dict] = None
        if payload.exit_time:
            dbg = {
                "stage": "backend_exit",
                "person_id_sent": payload.person_id,
                "tracker_id": payload.tracker_id,
                "exclude_person_id": excluded_pid,
                "direct_record": record.person_id if record else None,
                "has_exit_image": exit_crop_img is not None,
                "exit_face_found": exit_face_emb is not None,
                "exit_face_reliable": is_reliable_exit_face,
                "exit_body_emb": exit_body_emb is not None,
                "candidates": [],
            }

        # Only a visitor still inside the showroom today may receive an exit. A departed record, or one
        # from a previous day, picked by person_id would otherwise get its departure time and photo``
        # overwritten (observed: yesterday's visitors closed by today's strangers).
        direct_trusted = False
        if record and payload.exit_time:
            rec_created = to_ist(record.created_at)
            if (record.is_expired or record.exit_time is not None
                    or (rec_created is not None and rec_created.date() < datetime.now(IST).date())):
                dbg["direct_rejected"] = "visitor not inside today"
                record = None
            else:
                # Same continuous track that started this visit: the tracker itself is the evidence. A matching
                # number is not enough on its own (numbers are reused after a tracker reset), so the edge must
                # also confirm the track is unbroken since the entry; older edges send None.
                direct_trusted = (
                    bool(payload.tracker_id)
                    and visit_start_tracker(record.notes) == str(payload.tracker_id)
                    and payload.same_track_as_entry is not False
                )
                dbg["direct_trusted"] = direct_trusted
                dbg["same_track_as_entry"] = payload.same_track_as_entry

        direct_face_sim: Optional[float] = None
        direct_body_match = False
        # Verify biometric consistency if candidate record has a stored face embedding and exit photo has a reliable frontal face
        if record and payload.exit_time and exit_face_emb is not None and is_reliable_exit_face:
            cand_emb = record.get_embedding_vector()
            if cand_emb is not None:
                sim = FaceEmbedder.compute_similarity(exit_face_emb, cand_emb)
                direct_face_sim = float(sim)
                dbg["direct_face_sim"] = round(float(sim), 3)
                if sim < 0.40:
                    logger.warning(
                        "Biometric mismatch on exit for visitor %s: similarity %.3f < 0.40. Refusing to attach exit to this visitor.",
                        record.person_id,
                        sim,
                    )
                    vetoed_pids.add(record.person_id)
                    record = None
                elif sim >= DIRECT_EXIT_FACE_EVIDENCE and (clothing_veto := self._face_exit_clothing_veto(
                        record, exit_crop_img, exit_body_emb, extra_exit_crops)):
                    # Face alone would accept this ID, but the clothes clearly differ: not face evidence.
                    logger.warning(
                        "Face exit match for %s (sim %.3f) rejected: clothing contradicts (%s).",
                        record.person_id, sim, clothing_veto["veto"],
                    )
                    dbg["direct_face_clothing_veto"] = clothing_veto
                    direct_face_sim = None
                    vetoed_pids.add(record.person_id)
                    record = None
                else:
                    exit_match_note = f"Exit Match: {sim*100:.1f}% (Face Sim: {sim*100:.1f}%)"

        # Verify body appearance & clothing consistency only when face was not already verified
        direct_face_verified = direct_face_sim is not None and direct_face_sim >= DIRECT_EXIT_FACE_EVIDENCE
        if record and payload.exit_time and exit_body_emb is not None and not direct_face_verified:
            cand_crop = None
            if getattr(record, "avatar_url", None):
                c_path = record.avatar_url.lstrip("/").split("?")[0]
                if os.path.isfile(c_path):
                    cand_crop = cv2.imread(c_path)
            cand_b_emb = None
            if cand_crop is not None:
                cand_b_emb = self.body_embedder.extract_embedding(cand_crop)
            elif record:
                cand_b_emb = record.get_body_embedding_vector()
            if cand_b_emb is not None or cand_crop is not None:
                reid_s, clothing_s, app_score, is_match = self.body_embedder.verify_appearance(
                    crop1=exit_crop_img,
                    crop2=cand_crop,
                    emb1=exit_body_emb,
                    emb2=cand_b_emb,
                    extra_crops1=extra_exit_crops or None,
                )
                _direct_veto = getattr(self.body_embedder, "last_veto", None)
                dbg["direct_body"] = {"reid": round(reid_s, 3), "cloth": round(clothing_s, 3),
                                      "score": round(app_score, 3), "is_match": bool(is_match)}
                if _direct_veto:
                    dbg["direct_body"]["veto"] = _direct_veto
                direct_body_match = bool(is_match)
                # Direct continuous track verification: only veto if body/clothing is a proven contradiction (reid < 0.45 and cloth < 0.15)
                # Front-to-back turnarounds naturally reduce clothing match due to collars/lanyards.
                if not is_match and (reid_s < 0.45 and clothing_s < 0.15):
                    logger.warning(
                        "Body appearance contradiction on exit for visitor %s: reid=%.3f, clothing=%.3f. Vetoing continuous track.",
                        record.person_id,
                        reid_s,
                        clothing_s,
                    )
                    vetoed_pids.add(record.person_id)
                    record = None
                    exit_match_note = None
                elif direct_trusted:
                    # The unbroken track is the evidence; the photo comparison is reported alongside it.
                    exit_match_note, track_review = self._continuous_track_note(
                        reid_s, clothing_s, app_score, bool(is_match), _direct_veto)
                    forced_review_reason = forced_review_reason or track_review

        # An ID the edge supplied from anything other than the registering track (face re-ID, handoff,
        # a tracker token) is only a hint unless a reliable face backs it. Fall through to the normal search
        # over everyone still inside, where this visitor is scored by the same rules as the others (no veto)
        # and the ambiguity guard and Re-ID override apply. Accepting a lone body is_match here skipped both:
        # a similar-looking visitor who scored higher never got compared.
        if (record and payload.exit_time and not direct_trusted and exit_crop_img is not None
                and not (direct_face_sim is not None and direct_face_sim >= DIRECT_EXIT_FACE_EVIDENCE)):
            logger.info(
                "Edge-supplied exit ID %s (tracker %s) is not the visit's own track and has no face evidence; "
                "searching all active visitors (body match %s).",
                record.person_id,
                payload.tracker_id,
                direct_body_match,
            )
            dbg["direct_rejected"] = (
                "edge-supplied ID scored in the full search" if direct_body_match
                else "no matching evidence for edge-supplied ID"
            )
            record = None
            exit_match_note = None

        # Timeline check on an exit attributed without the registering track or a face: the exiting track
        # cannot have been inside longer than this visitor has existed.
        if record and payload.exit_time and not direct_trusted and not direct_face_verified:
            why = exit_dwell_implausible(payload.zone_dwell, record.created_at, now_utc)
            if why:
                logger.warning("Exit not attached to %s: %s.", record.person_id, why)
                dbg["direct_rejected"] = f"implausible dwell: {why}"
                vetoed_pids.add(record.person_id)
                record = None
                exit_match_note = None

        # Fallback for store exit: if tracker ID was reset on 180-deg turnaround (e.g. #2 became #6)
        if not record and payload.exit_time:
            now_ist = datetime.now(IST)
            today_start_ist = now_ist.replace(hour=0, minute=0, second=0, microsecond=0)
            today_start_utc = today_start_ist.astimezone(timezone.utc)

            # Auto-close prior day unclosed records so they never contaminate today's active exit matching
            stale_prior_day = (
                self.db.query(PersonIdentity)
                .filter(
                    PersonIdentity.is_expired.is_(False),
                    PersonIdentity.exit_time.is_(None),
                    PersonIdentity.created_at < today_start_utc,
                )
                .all()
            )
            for sr in stale_prior_day:
                sr.exit_time = "Timed out"
                sr.is_expired = True
                self.db.add(sr)
            if stale_prior_day:
                self.db.commit()

            # Only visitors still inside the showroom may receive an exit. Including already-departed
            # visitors (exit_time set but no exit photo) let a later stranger's exit overwrite their
            # departure time and photo.
            active_cands = (
                self.db.query(PersonIdentity)
                .filter(
                    PersonIdentity.is_expired.is_(False),
                    PersonIdentity.created_at >= today_start_utc,
                    PersonIdentity.exit_time.is_(None),
                )
                .order_by(PersonIdentity.last_seen_at.desc())
                .all()
            )

            # 1. If a RELIABLE exit face is available, search active candidates for a biometric face match
            # Calibrated threshold for CCTV face match: >= 0.52 with top-margin check to avoid ambiguous matches.
            # Unreliable (blurry / side-profile) faces give poorly separated ArcFace scores, so they are
            # left to the body Re-ID path below instead of positively matching at 0.52.
            if exit_face_emb is not None and is_reliable_exit_face:
                best_match = None
                best_sim = 0.0
                second_sim = 0.0
                for active_cand in active_cands:
                    if active_cand.person_id in vetoed_pids:
                        continue
                    cand_emb = active_cand.get_embedding_vector()
                    if cand_emb is not None:
                        sim = FaceEmbedder.compute_similarity(exit_face_emb, cand_emb)
                        dbg["candidates"].append({"pid": active_cand.person_id, "path": "face", "face_sim": round(float(sim), 3)})
                        if is_reliable_exit_face and sim < 0.40:
                            # Absolute face veto: ONLY for proven clear near-frontal face contradictions
                            vetoed_pids.add(active_cand.person_id)
                            continue
                        if sim > best_sim:
                            second_sim = best_sim
                            best_sim = sim
                            best_match = active_cand
                        elif sim > second_sim:
                            second_sim = sim
                if best_match and best_sim >= 0.52:
                    clothing_veto = self._face_exit_clothing_veto(
                        best_match, exit_crop_img, exit_body_emb, extra_exit_crops)
                    if clothing_veto:
                        # Left to the body search below, which applies the same veto to this visitor.
                        logger.warning(
                            "Face exit match for %s (sim %.3f) rejected: clothing contradicts (%s).",
                            best_match.person_id, best_sim, clothing_veto["veto"],
                        )
                        dbg["face_clothing_veto"] = {**clothing_veto, "face_sim": round(float(best_sim), 3)}
                    elif len(active_cands) == 1 or (best_sim - second_sim >= 0.035):
                        record = best_match
                        # Always written: readers take the latest score, so a repeat of an earlier exit's
                        # identical text must still mark THIS exit.
                        record.notes = append_note(
                            record.notes, f"Exit Match: {best_sim*100:.1f}% (Face Sim: {best_sim*100:.1f}%)")
                        logger.info(
                            "Resolved entrance exit event to active showroom visitor %s via biometric face match (sim=%.3f, margin=%.3f).",
                            record.person_id,
                            best_sim,
                            best_sim - second_sim,
                        )

            # 2. Dual-Factor Appearance Match: OSNet Person Re-ID + Multi-Part 3D Clothing Color Correlation
            # ABSOLUTE VETO: Never evaluate appearance if candidate face contradicts the exiting person's face!
            if not record and exit_body_emb is not None:
                best_body_match = None
                best_body_sim = 0.0
                best_reid_score = 0.0
                best_color_sim = 0.0
                second_body_sim = 0.0
                eligible = []  # (combined score, reid, clothing, candidate) passing is_match/dwell/score
                all_reids = {}  # person_id -> reid, every candidate scored (for the weak-band margin)
                weak_band = []  # (reid, clothing, candidate, why) with 0.60 <= reid < 0.70 and clothing backing
                # ViT review band: (reid, clothing, candidate) just under the match threshold, no veto
                review_cfg = getattr(self.body_embedder, "review_band", None)
                review_band = []
                rival_reids = {}  # person_id -> reid of plausible alternatives (no veto, clothing not contradicting)
                # Same rule for every match path: who else inside could have been the exiting person. With
                # nobody, the winner was picked by elimination (2026-12-08 11:08: a man whose entry was missed
                # left last and was attached to VIS-2026-1041, the only visitor still inside).
                plausible_pids = set()
                plausible_cloth_min = (float(review_cfg.get("rival_cloth_min", 0.60)) if review_cfg
                                       else float(getattr(settings, "VIT_REVIEW_RIVAL_CLOTH_MIN", 0.60)))
                cand_crops = {}  # person_id -> entry photo, for the duplicate-record check in the ambiguity guard
                cand_by_pid = {}  # person_id -> record, for the near-tie rival check
                # Clothing floor for a body match: Re-ID alone cannot separate people on this camera (strangers
                # reach 0.85-0.87 with CLIP-ReID). 2026-12-11 16:04: VIS-2026-1326 (green shirt, backpack) took a
                # stranger's exit at reid 0.869 with clothing 0.48. True matches that day all had clothing >= 0.64.
                exit_cloth_min = float(getattr(settings, "EXIT_BODY_CLOTH_MIN", 0.60))
                for active_cand in active_cands:
                    if active_cand.person_id in vetoed_pids:
                        continue
                    cand_emb = active_cand.get_embedding_vector()
                    cand_crop = None
                    if getattr(active_cand, "avatar_url", None):
                        c_path = active_cand.avatar_url.lstrip("/").split("?")[0]
                        if os.path.isfile(c_path):
                            cand_crop = cv2.imread(c_path)

                    # Extract face embedding from candidate crop if not stored in DB
                    if cand_emb is None and cand_crop is not None:
                        try:
                            c_cf, c_clms, raw_clms = self.embedder.detect_and_crop_face(cand_crop)
                            if c_cf is not None and c_cf.size > 0:
                                cand_emb = self.embedder.extract_embedding(c_cf, c_clms, full_image=cand_crop, raw_landmarks=raw_clms)
                        except Exception:
                            pass

                    # Only a RELIABLE exit face may veto. Side-profile / blurry exit faces score low even
                    # against the same person (observed: 0.358 for a true match), so they must not reject.
                    if exit_face_emb is not None and is_reliable_exit_face and cand_emb is not None:
                        f_sim = FaceEmbedder.compute_similarity(exit_face_emb, cand_emb)
                        if f_sim < 0.38:
                            # Hard biometric face rejection: proven different human beings
                            dbg["candidates"].append({"pid": active_cand.person_id, "path": "body",
                                                      "vetoed_by_face_sim": round(float(f_sim), 3)})
                            vetoed_pids.add(active_cand.person_id)
                            logger.info(
                                "Exit face veto: candidate %s face similarity %.3f < 0.38 contradicts exiting person.",
                                active_cand.person_id,
                                f_sim,
                            )
                            continue

                    why_dwell = exit_dwell_implausible(payload.zone_dwell, active_cand.created_at, now_utc)
                    if why_dwell:
                        dbg["candidates"].append({"pid": active_cand.person_id, "path": "body",
                                                  "rejected_dwell": why_dwell})
                        continue

                    cand_b_emb = None
                    if cand_crop is not None:
                        cand_b_emb = self.body_embedder.extract_embedding(cand_crop)
                    elif active_cand:
                        cand_b_emb = active_cand.get_body_embedding_vector()

                    if cand_b_emb is not None or cand_crop is not None:
                        cand_crops[active_cand.person_id] = cand_crop
                        reid_s, clothing_s, app_score, is_match = self.body_embedder.verify_appearance(
                            crop1=exit_crop_img,
                            crop2=cand_crop,
                            emb1=exit_body_emb,
                            emb2=cand_b_emb,
                            extra_crops1=extra_exit_crops or None,
                        )

                        # Genuine exit verification:
                        # 1. is_match enforces calibrated Re-ID + non-conflicting clothing
                        # 2. Minimum time in store >= 7.0 seconds (filters momentary edge bounces)
                        # 3. Minimum combined appearance score >= 0.48
                        time_in_store = (now_utc - to_ist(active_cand.created_at)).total_seconds() if active_cand.created_at else 30.0
                        dbg["candidates"].append({
                            "pid": active_cand.person_id, "path": "body", "reid": round(reid_s, 3),
                            "cloth": round(clothing_s, 3), "score": round(app_score, 3), "is_match": bool(is_match),
                            "in_store_s": int(time_in_store),
                            "eligible": bool(is_match and time_in_store >= 7.0 and app_score >= 0.48
                                             and clothing_s >= exit_cloth_min),
                        })
                        _veto = getattr(self.body_embedder, "last_veto", None)
                        if _veto:
                            dbg["candidates"][-1]["veto"] = _veto
                        all_reids[active_cand.person_id] = float(reid_s)
                        cand_by_pid[active_cand.person_id] = active_cand
                        if not _veto and clothing_s >= plausible_cloth_min:
                            plausible_pids.add(active_cand.person_id)
                        if (getattr(self.body_embedder, "allow_weak_band", True)
                                and not is_match and time_in_store >= 7.0 and cand_crop is not None
                                and clothing_color.WEAK_REID_MIN <= reid_s < 0.70):
                            ok_w, why_w = clothing_color.weak_reid_support(
                                clothing_color.describe(exit_crop_img), clothing_color.describe(cand_crop))
                            dbg["candidates"][-1]["weak_band"] = why_w if ok_w else f"rejected: {why_w}"
                            if ok_w:
                                weak_band.append((float(reid_s), float(clothing_s), active_cand, why_w))
                        if review_cfg and not _veto and clothing_s >= review_cfg.get("rival_cloth_min", 0.0):
                            rival_reids[active_cand.person_id] = float(reid_s)
                        if (review_cfg and not is_match and not _veto and time_in_store >= 7.0
                                and review_cfg["reid_min"] <= reid_s < review_cfg["reid_max"]
                                and clothing_s >= review_cfg["cloth_min"]):
                            review_band.append((float(reid_s), float(clothing_s), active_cand))
                            dbg["candidates"][-1]["review_band"] = True
                        if is_match and time_in_store >= 7.0 and app_score >= 0.48 and clothing_s >= exit_cloth_min:
                            eligible.append((float(app_score), float(reid_s), float(clothing_s), active_cand))

                reid_override = False
                if eligible:
                    best_body_sim, best_reid_score, best_color_sim, best_body_match = max(eligible, key=lambda e: e[0])
                    second_body_sim = max([e[0] for e in eligible if e[3] is not best_body_match] + [0.0])
                    # Re-ID override: clothing histograms are weak on this washed-out camera (cream vs olive
                    # scored 0.82), so a clear Re-ID winner beats a small combined-score lead.
                    by_reid = max(eligible, key=lambda e: e[1])
                    other_reids = [e[1] for e in eligible if e[3] is not by_reid[3]]
                    reid_lead = by_reid[1] - max(other_reids) if other_reids else 0.0
                    if by_reid[3] is not best_body_match and reid_lead >= REID_DISAGREE_MARGIN:
                        # Re-ID and the combined score disagree on who left. Re-ID sees the whole person;
                        # clothing is only colour histograms, so trust Re-ID. A lead below the full override
                        # margin is not decisive, so staff confirm it.
                        disagreement = reid_lead < REID_OVERRIDE_MARGIN
                        dbg["reid_override"] = {"from": best_body_match.person_id, "from_reid": round(best_reid_score, 3),
                                                "to": by_reid[3].person_id, "to_reid": round(by_reid[1], 3),
                                                "flagged": disagreement}
                        logger.info(
                            "Exit Re-ID override%s: %s (reid %.3f) chosen over combined-score winner %s (reid %.3f).",
                            " (flagged for review)" if disagreement else "",
                            by_reid[3].person_id, by_reid[1], best_body_match.person_id, best_reid_score,
                        )
                        if disagreement:
                            forced_review_reason = (
                                f"Re-ID picked {by_reid[3].person_id} ({by_reid[1]*100:.0f}%) but clothing "
                                f"favoured {best_body_match.person_id}, please confirm"
                            )
                        best_body_sim, best_reid_score, best_color_sim, best_body_match = by_reid
                        reid_override = True

                # Ambiguity guard: two similarly dressed visitors scoring within 0.03 of each other
                # cannot be told apart reliably. Leave the exit unattached rather than depart the wrong one.
                # A Re-ID override already proved a clear separation, so it skips this score-based guard.
                if (best_body_match and not reid_override and second_body_sim > 0.0
                        and (best_body_sim - second_body_sim) < 0.03):
                    runner = max((e for e in eligible if e[3] is not best_body_match), key=lambda e: e[0])
                    dup = self._duplicate_record_pair(best_body_match, runner[3], cand_crops)
                    if dup is not None:
                        # One person registered twice (a missed exit, then a re-entry minted a new ID): both
                        # records match the exit equally because they are the same person. Depart the newer
                        # visit and ask staff to merge the stale one.
                        newer, older, pair_reid = dup
                        if newer is not best_body_match:
                            best_body_sim, best_reid_score, best_color_sim, best_body_match = runner
                        forced_review_reason = f"possible duplicate of {older.person_id}, please merge"
                        dbg["duplicate_pair"] = {"departed": newer.person_id, "stale": older.person_id,
                                                 "entry_photos_reid": round(pair_reid, 3)}
                        logger.info(
                            "Exit tie between %s and %s resolved as one person registered twice (entry photos "
                            "reid %.3f): departed newer %s, flagged for merge.",
                            newer.person_id, older.person_id, pair_reid, newer.person_id,
                        )
                if (best_body_match and not reid_override and second_body_sim > 0.0
                        and (best_body_sim - second_body_sim) < 0.03 and "duplicate_pair" not in dbg):
                    logger.warning(
                        "Ambiguous body exit match for tracker %s: best %s=%.3f vs runner-up=%.3f (margin < 0.03). Suppressed.",
                        payload.tracker_id,
                        best_body_match.person_id,
                        best_body_sim,
                        second_body_sim,
                    )
                    dbg["ambiguous"] = {"best": best_body_match.person_id, "best_score": round(best_body_sim, 3),
                                        "runner_up_score": round(second_body_sim, 3)}
                    best_body_match = None

                # Weak-Re-ID fallback: front-in vs back/side-out views of the same person often score
                # reid 0.60-0.70. Accept only when clothing strongly agrees without contradiction (sleeves,
                # trousers, colour) AND the candidate clearly out-scores every other visitor in the store.
                # With a single visitor in the store, typical stranger reid (~0.50) is the comparison.
                if not best_body_match and weak_band and "ambiguous" not in dbg:
                    w_reid, w_cloth, w_cand, w_why = max(weak_band, key=lambda t: t[0])
                    runner_up = max([r for pid, r in all_reids.items() if pid != w_cand.person_id] + [0.50])
                    w_margin = w_reid - runner_up
                    dbg["weak_band"] = {"best": w_cand.person_id, "reid": round(w_reid, 3),
                                        "runner_up_reid": round(runner_up, 3), "margin": round(w_margin, 3)}
                    if w_margin >= 0.08:
                        best_body_match = w_cand
                        best_reid_score = w_reid
                        best_color_sim = w_cloth
                        best_body_sim = float(0.60 * w_reid + 0.40 * w_cloth)
                        logger.info(
                            "Exit resolved via weak Re-ID band: %s reid=%.3f (runner-up %.3f, margin %.3f), %s.",
                            w_cand.person_id, w_reid, runner_up, w_margin, w_why,
                        )

                # ViT review band: just under the match threshold, same-person and stranger scores overlap.
                # Record the exit only for a clear Re-ID leader with strongly agreeing clothing, and always
                # flag it for staff. Competition is every other plausible visitor (no veto, clothing not
                # contradicting); 0.50 (typical stranger Re-ID) when there is none.
                if not best_body_match and review_band and "ambiguous" not in dbg:
                    r_reid, r_cloth, r_cand = max(review_band, key=lambda t: t[0])
                    runner_up = max([r for pid, r in rival_reids.items() if pid != r_cand.person_id] + [0.50])
                    r_margin = r_reid - runner_up
                    dbg["review_band"] = {"best": r_cand.person_id, "reid": round(r_reid, 3), "cloth": round(r_cloth, 3),
                                          "runner_up_reid": round(runner_up, 3), "margin": round(r_margin, 3),
                                          "accepted": r_margin >= review_cfg["margin"]}
                    if r_margin >= review_cfg["margin"]:
                        best_body_match = r_cand
                        best_reid_score = r_reid
                        best_color_sim = r_cloth
                        best_body_sim = float(0.60 * r_reid + 0.40 * r_cloth)
                        forced_review_reason = (
                            f"{best_body_sim*100:.0f}% match (Re-ID {r_reid*100:.0f}% below the "
                            f"{review_cfg['reid_max']*100:.0f}% auto-match bar), please confirm"
                        )
                        logger.info(
                            "Exit resolved via ViT review band: %s reid=%.3f cloth=%.3f (runner-up %.3f, margin %.3f). Flagged for review.",
                            r_cand.person_id, r_reid, r_cloth, runner_up, r_margin,
                        )

                if best_body_match:
                    record = best_body_match
                    # Near-tie rival: another plausible visitor (no veto, clothing not contradicting) scored
                    # almost the same Re-ID but stayed under the match bar, so the ambiguity guard (eligible
                    # rivals only) never saw it. Keep the exit but have staff confirm it. 2026-12-11 13:16:
                    # VIS-2026-1321 got a stranger's exit at 0.868 with VIS-2026-1333 at 0.847.
                    rivals = [(all_reids[p], p) for p in plausible_pids
                              if p != record.person_id and p in all_reids]
                    if rivals and not forced_review_reason:
                        r_reid, r_pid = max(rivals)
                        tie_margin = float(getattr(settings, "EXIT_RIVAL_REVIEW_MARGIN", 0.03))
                        if best_reid_score - r_reid < tie_margin:
                            dup = self._duplicate_record_pair(record, cand_by_pid[r_pid], cand_crops)
                            if dup is not None:
                                forced_review_reason = f"possible duplicate of {r_pid}, please merge"
                            else:
                                forced_review_reason = (
                                    f"{r_pid} looked almost as similar (Re-ID {r_reid*100:.0f}% vs "
                                    f"{best_reid_score*100:.0f}%), please confirm"
                                )
                            dbg["near_tie_rival"] = {"pid": r_pid, "reid": round(r_reid, 3),
                                                     "duplicate": dup is not None}
                    # "Only Candidate": no other visitor inside was a plausible alternative, so the score was
                    # never compared against anyone. A person whose entry was missed would land here too.
                    only_candidate = not (plausible_pids - {record.person_id})
                    dbg["only_candidate"] = only_candidate
                    record.notes = append_note(
                        record.notes,
                        f"Exit Match: {best_body_sim*100:.1f}% (Re-ID: {best_reid_score*100:.0f}%, "
                        f"Cloth: {best_color_sim*100:.0f}%{', Only Candidate' if only_candidate else ''})",
                    )
                    if only_candidate and not forced_review_reason:
                        forced_review_reason = (
                            "no other visitor inside looked similar, so this match could not be compared, please confirm"
                        )
                    logger.info(
                        "Resolved entrance exit event to active showroom visitor %s via Dual-Factor Re-ID & Clothing Match (score=%.3f, reid=%.3f, color=%.3f).",
                        record.person_id,
                        best_body_sim,
                        best_reid_score,
                        best_color_sim,
                    )

            # 3. Strict Exit Suppression: If no active visitor matches biometrically (face >= 0.65 or verified clothing >= 0.38),
            # DO NOT guess or force-match onto existing visitors. Suppress the exit event to prevent record corruption.
            if not record:
                logger.warning(
                    "Unmapped exit event for tracker %s could not be verified against any active visitor. Suppressed exit attachment.",
                    payload.tracker_id,
                )
                dbg["active_candidates"] = len(active_cands)
                dbg["resolved_to"] = None
                dbg["stored_unmatched"] = self._store_unmatched_exit(payload, exit_crop_img, now_utc)
                _write_exit_debug(dbg, exit_crop_img)
                return None

        if not record:
            return None

        if dbg is not None:
            dbg["resolved_to"] = record.person_id
            _write_exit_debug(dbg)

        record.last_seen_at = now_utc
        if payload.tracker_id and not has_tracker_token(record.notes, payload.tracker_id):
            record.notes = append_note(record.notes, f"Tracker #{payload.tracker_id}")
        if payload.current_zone:
            record.zone_entered = payload.current_zone
        if payload.exit_time:
            record.exit_time = payload.exit_time
            self._close_visit_segment(record, now_utc, payload.tracker_id, getattr(payload, "camera_name", None))
            record.is_waiting = False
            # Persist the direct-path verification score so list_visitors can read it from notes
            # instead of re-running OSNet on both photos for every departed visitor on each poll.
            # Always record THIS exit's score: a visitor can carry an older one from an exit that was later
            # re-opened, and readers take the latest (latest_exit_match_pct / VisitorsView).
            if exit_match_note:
                record.notes = append_note(record.notes, exit_match_note)
            # Grey-zone recheck: a doubtful body match is re-verified with stricter clothing evidence.
            # The exit is still recorded, but a failed recheck is flagged so staff can confirm or undo it.
            review_reason = forced_review_reason or self._recheck_exit_match(record, exit_crop_img, trusted=direct_trusted)
            if review_reason:
                review_note = f"Needs Review: {review_reason}"
                # Dedupe only against flags written for THIS exit (after the latest score). A flag with identical
                # text from an earlier exit (re-entry, then a second exit at a similar score, VIS-2026-1077) must
                # not suppress it, or the dashboard shows the new exit as confirmed.
                current_exit_notes = (record.notes or "").rsplit("Exit Match:", 1)[-1]
                if "Needs Review" not in current_exit_notes:
                    record.notes = append_note(record.notes, review_note)
        if payload.zone_dwell:
            record.zone_dwell = json.dumps(payload.zone_dwell)

        # Handle saving exit snapshot
        if exit_crop_img is not None and exit_crop_img.size > 0:
            try:
                os.makedirs("static/uploads/visitors", exist_ok=True)
                now_epoch = int(datetime.now(timezone.utc).timestamp())
                filename = f"{record.person_id}_exit_{now_epoch}.jpg"
                self._discard_replaced_snapshot(record, "exit_avatar_url")
                filepath = os.path.join("static", "uploads", "visitors", filename)
                cv2.imwrite(filepath, exit_crop_img, [cv2.IMWRITE_JPEG_QUALITY, 95])
                record.exit_avatar_url = f"/static/uploads/visitors/{filename}"
                self._set_segment_image(record, "out_img", record.exit_avatar_url)
                logger.info("Saved exit snapshot for visitor %s to %s", record.person_id, filepath)
            except Exception as e:
                logger.error("Failed to write visitor exit snapshot: %s", str(e))
        elif getattr(payload, "face_image_base64", None) and not payload.exit_time:
            try:
                b64_str = payload.face_image_base64
                if "," in b64_str:
                    b64_str = b64_str.split(",", 1)[1]
                crop_bytes = base64.b64decode(b64_str)
                nparr = np.frombuffer(crop_bytes, np.uint8)
                crop_img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
                # SLA / zone snapshots come from any track later in the visit; they must not replace the
                # entry photo (it is what exits and re-entries are matched against).
                if (crop_img is not None and crop_img.size > 0
                        and self._may_replace_entry_photo(record, getattr(payload, "tracker_id", None))):
                    url = self._replace_entry_photo(record, crop_img)
                    logger.info("Saved snapshot for visitor %s on zone update to %s", record.person_id, url)
            except Exception as e:
                logger.error("Failed to write visitor SLA snapshot: %s", str(e))

        cutoff_sec = get_waiting_cutoff_seconds()

        # Enforce physical dwell limit: waiting_seconds cannot exceed total showroom presence
        if payload.waiting_seconds is not None:
            new_wait = int(payload.waiting_seconds)
            if record.created_at:
                phys_elapsed = max(0, int((now_utc - to_ist(record.created_at)).total_seconds()))
                # Allow a small 30s buffer for cross-camera handoff timing
                new_wait = min(new_wait, phys_elapsed + 30)
            record.waiting_seconds = max(int(record.waiting_seconds or 0), new_wait)
        elif record.created_at:
            phys_elapsed = max(0, int((now_utc - to_ist(record.created_at)).total_seconds()))
            record.waiting_seconds = min(int(record.waiting_seconds or 0), phys_elapsed + 30)

        if payload.is_waiting is not None:
            record.is_waiting = payload.is_waiting

        # Visitors who exited or have assigned staff are attended (not waiting)
        if record.exit_time or record.assigned_salesperson:
            record.is_waiting = False

        if payload.waiting_breach is not None:
            record.waiting_breach = bool(record.waiting_breach or payload.waiting_breach or ((record.waiting_seconds or 0) >= cutoff_sec))
        elif (record.waiting_seconds or 0) >= cutoff_sec:
            record.waiting_breach = True

        if payload.notes_append:
            if not record.notes:
                record.notes = payload.notes_append
            elif payload.notes_append not in record.notes:
                record.notes = append_note(record.notes, payload.notes_append)

        self.db.add(record)
        self.db.commit()
        self.db.refresh(record)
        return self._to_visitor_response(record)

    def clear_all_visitors(self) -> dict:
        """Deletes all visitor records, footfall events, tracks, and cleans up stored visitor snapshots on disk."""
        footfall_count = self.db.query(FootfallEvent).delete()
        track_count = self.db.query(VisitorTrack).delete()
        run_count = self.db.query(ProcessingRun).delete()
        count = self.db.query(PersonIdentity).delete()
        self.db.query(UnmatchedExit).delete()  # their photos are in vis_dir, removed below
        self.db.commit()

        # Clear edge telemetry in-memory cache
        try:
            from app.services.camera_service import _edge_telemetry
            _edge_telemetry.clear()
        except Exception:
            pass

        vis_dir = os.path.join("static", "uploads", "visitors")
        deleted_files = 0
        if os.path.exists(vis_dir):
            for f in os.listdir(vis_dir):
                fp = os.path.join(vis_dir, f)
                if os.path.isfile(fp):
                    try:
                        os.remove(fp)
                        deleted_files += 1
                    except Exception:
                        pass
        return {
            "status": "SUCCESS",
            "deleted_count": count,
            "deleted_tracks": track_count,
            "deleted_footfall": footfall_count,
            "deleted_files": deleted_files,
            "message": "All visitor records, footfall events, tracks, and face snapshots cleared successfully.",
        }

    def delete_visitors_by_date(self, day: date) -> dict:
        """Deletes the visitors whose visit started on `day` (IST calendar date), with their tracks,
        footfall events and snapshot files. Unlinked tracks/footfall from that day are removed too,
        so the day's footfall counts reset the same way "clear all" resets everything."""
        start_utc = datetime.combine(day, datetime.min.time(), tzinfo=IST).astimezone(timezone.utc)
        end_utc = start_utc + timedelta(days=1)
        # SQLite (tests) stores naive UTC; compare with naive bounds there.
        naive = self.db.bind is not None and self.db.bind.dialect.name == "sqlite"
        lo = start_utc.replace(tzinfo=None) if naive else start_utc
        hi = end_utc.replace(tzinfo=None) if naive else end_utc

        records = (
            self.db.query(PersonIdentity)
            .filter(PersonIdentity.created_at >= lo, PersonIdentity.created_at < hi)
            .all()
        )
        deleted_files = 0
        deleted_tracks = 0
        deleted_footfall = 0
        for record in records:
            for url in (record.avatar_url, record.exit_avatar_url):
                if not url:
                    continue
                try:
                    rel_path = url.lstrip("/").split("?")[0]
                    if os.path.exists(rel_path):
                        os.remove(rel_path)
                        deleted_files += 1
                except Exception:
                    pass
            for t in self.db.query(VisitorTrack).filter(VisitorTrack.person_identity_id == record.id).all():
                deleted_footfall += self.db.query(FootfallEvent).filter(FootfallEvent.visitor_track_id == t.id).delete()
                self.db.delete(t)
                deleted_tracks += 1
            self.db.delete(record)
        self.db.flush()

        # Footfall/tracks from that day that were never linked to a visitor record.
        deleted_footfall += (
            self.db.query(FootfallEvent)
            .filter(FootfallEvent.occurred_at >= lo, FootfallEvent.occurred_at < hi)
            .delete(synchronize_session=False)
        )
        orphan_tracks = (
            self.db.query(VisitorTrack)
            .filter(
                VisitorTrack.first_seen_at >= lo,
                VisitorTrack.first_seen_at < hi,
                VisitorTrack.person_identity_id.is_(None),
            )
            .all()
        )
        for t in orphan_tracks:
            deleted_footfall += self.db.query(FootfallEvent).filter(FootfallEvent.visitor_track_id == t.id).delete()
            self.db.delete(t)
            deleted_tracks += 1
        # Unmatched exit photos from that day (kept for the delayed recheck).
        for u in self.db.query(UnmatchedExit).filter(UnmatchedExit.exit_at >= lo, UnmatchedExit.exit_at < hi).all():
            try:
                rel_path = u.image_url.lstrip("/").split("?")[0]
                if os.path.exists(rel_path):
                    os.remove(rel_path)
                    deleted_files += 1
            except Exception:
                pass
            self.db.delete(u)
        self.db.commit()
        logger.info("Deleted %d visitor records for %s.", len(records), day.isoformat())
        return {
            "status": "SUCCESS",
            "date": day.isoformat(),
            "deleted_count": len(records),
            "deleted_tracks": deleted_tracks,
            "deleted_footfall": deleted_footfall,
            "deleted_files": deleted_files,
            "message": f"Deleted {len(records)} visitor record(s) from {day.isoformat()}.",
        }

    def delete_visitor(self, person_id: str) -> bool:
        """Deletes a single visitor record, its tracks, footfall events, and snapshot image (used for bounce cancellations)."""
        record = self.repo.get_by_person_id(person_id)
        if not record:
            return False
        for url in (record.avatar_url, record.exit_avatar_url):
            if not url:
                continue
            try:
                rel_path = url.lstrip("/").split("?")[0]
                if os.path.exists(rel_path):
                    os.remove(rel_path)
            except Exception:
                pass
        tracks =self.db.query(VisitorTrack).filter(VisitorTrack.person_identity_id == record.id).all()
        for t in tracks:
            self.db.query(FootfallEvent).filter(FootfallEvent.visitor_track_id == t.id).delete()
            self.db.delete(t)
        self.db.delete(record)
        self.db.commit()
        logger.info("Deleted bounced/cancelled visitor record %s and associated footfall events.", person_id)
        return True

    RECLASSIFIED_DIR = os.path.join("static", "uploads", "reclassified_staff")
    RECLASSIFIED_LOG = os.path.join("logs", "visitor_reclassified.jsonl")

    def mark_as_employee(self, person_id: str, employee_id: str) -> dict:
        """Staff correction: this "visitor" was really an employee whose face wasn't recognised.

        The visitor record, its tracks and footfall events are removed (same as delete_visitor), so the
        person drops out of every visitor count and report and can no longer be picked as an exit match.
        Before that, the photos are moved to static/uploads/reclassified_staff/ and the record is written to
        logs/visitor_reclassified.jsonl, so the correction can be audited or undone by hand. No attendance
        punch is created: the entry/exit line must never produce staff CHECK_IN/CHECK_OUT."""
        record = self.repo.get_by_person_id(person_id)
        if not record:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Visitor '{person_id}' not found.")
        emp = self.emp_repo.get_by_employee_id(employee_id)
        if not emp:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Employee '{employee_id}' not found.")

        os.makedirs(self.RECLASSIFIED_DIR, exist_ok=True)
        kept_photos: Dict[str, Optional[str]] = {}
        for key, url in (("entry_photo", record.avatar_url), ("exit_photo", record.exit_avatar_url)):
            kept_photos[key] = None
            if not url:
                continue
            src = url.lstrip("/").split("?")[0]
            if not os.path.exists(src):
                continue
            dst = os.path.join(self.RECLASSIFIED_DIR, f"{emp.employee_id}_{os.path.basename(src)}")
            try:
                os.replace(src, dst)
                kept_photos[key] = "/" + dst.replace(os.sep, "/")
            except OSError as e:
                logger.warning("Could not keep photo %s for reclassified visitor %s: %s", src, person_id, e)

        audit = {
            "ts": datetime.now(IST).isoformat(timespec="seconds"),
            "person_id": record.person_id,
            "employee_id": emp.employee_id,
            "employee_name": emp.name,
            "entered_at": to_ist(record.created_at).isoformat(timespec="seconds") if record.created_at else None,
            "exit_time": record.exit_time,
            "camera_source": record.camera_source,
            "notes": record.notes,
            "visit_log": record.visit_log,
            **kept_photos,
        }
        try:
            os.makedirs(os.path.dirname(self.RECLASSIFIED_LOG), exist_ok=True)
            with open(self.RECLASSIFIED_LOG, "a", encoding="utf-8") as f:
                f.write(json.dumps(audit, default=str) + "\n")
        except OSError as e:
            logger.warning("Could not write reclassification audit for %s: %s", person_id, e)

        self.delete_visitor(person_id)
        logger.info("Visitor %s marked as employee %s (%s) by staff; removed from visitor counts.",
                    person_id, emp.employee_id, emp.name)
        return {"success": True, "person_id": person_id, "employee_id": emp.employee_id, "employee_name": emp.name}

    APPEARANCE_REFINE_SECONDS = 60.0

    @staticmethod
    def _with_appearance(notes: Optional[str], appearance: str, tracker_id: Optional[str]) -> str:
        """Set the leading "Appearance: <tag>" part of visitor notes, keeping everything after it (tracker
        tokens, exit-match evidence). The edge refines the tag by voting over the first seconds of the track,
        so later snapshot upgrades carry a better tag than the first frame did."""
        head = f"Appearance: {appearance}"
        if not notes or "AI Face Detection" in notes:
            return f"{head} | Tracker #{tracker_id or 'auto'}"
        if notes.startswith("Appearance:"):
            parts = notes.split(" | ", 1)
            return head + (" | " + parts[1] if len(parts) > 1 else "")
        return notes

    def _mint_person_id(self) -> str:
        """Returns the next free VIS-2026-xxxx ID.

        Starts from the row count but skips any ID already in use: after a visitor
        is deleted the count drops, so the count alone can collide with a live ID
        (and create_or_update would then silently overwrite that visitor).
        """
        candidate_num = 1040 + self.db.query(PersonIdentity).count() + 1
        new_pid = f"VIS-2026-{candidate_num}"
        while self.repo.get_by_person_id(new_pid):
            candidate_num += 1
            new_pid = f"VIS-2026-{candidate_num}"
        return new_pid

    # Two requests minting at the same instant (two entrance cameras, or a camera plus a reception
    # walk-in) can pick the same number; the loser re-mints. More than a few rounds means something else.
    _MINT_ATTEMPTS = 5

    def _create_new_visitor(self, **fields: Any) -> PersonIdentity:
        """Mints an ID and inserts a new visitor with it, re-minting if another request took that ID first.
        Never updates or merges into an existing visitor (create_or_update would)."""
        for attempt in range(1, self._MINT_ATTEMPTS + 1):
            new_pid = self._mint_person_id()
            try:
                return self.repo.create_new(person_id=new_pid, **fields)
            except DuplicatePersonIdError:
                logger.warning("Visitor ID %s was taken concurrently; minting another (attempt %d/%d).",
                               new_pid, attempt, self._MINT_ATTEMPTS)
        raise RuntimeError(f"Could not mint a free visitor ID after {self._MINT_ATTEMPTS} attempts")

    def create_walk_in(self, payload: WalkInCreateRequest) -> VisitorResponse:
        record = self._create_new_visitor(
            embedding=None,
            avatar_url=None,
            camera_source="Reception Manual Walk-In",
            zone_entered=payload.zone_entered or "Main Showroom",
            notes="Manual walk-in registered at reception",
            visit_purpose=payload.visit_purpose,
            assigned_salesperson=payload.assigned_salesperson,
        )
        staff_notes = (payload.notes or "").strip() or None
        customer_name = payload.customer_name or None
        customer_phone = payload.customer_phone or None
        if payload.visit_outcome or staff_notes or customer_name or customer_phone:
            record.visit_outcome = payload.visit_outcome
            record.staff_notes = staff_notes
            record.customer_name = customer_name
            record.customer_phone = customer_phone
            self.db.add(record)
            self.db.commit()
            self.db.refresh(record)
        return self._to_visitor_response(record)

    def process_detection(self, req: VisitorDetectRequest) -> VisitorDetectResponse:
        """
        Processes real-time face detection from a camera:
        1. Decodes face image crop & extracts 512-d ArcFace embedding.
        2. Checks against Employee Recognition Vector Store:
           - If staff: Suppresses visitor count, updates attendance, does NOT add to Visit Purpose.
        3. Checks against Visitor Identity Vector Store (pgvector / HNSW):
           - If matched (similarity >= 0.60): Re-identifies visitor across camera views (SAME ID retained).
           - If new: Generates unique visitor ID, saves face photo snapshot, creates 'Untagged' visitor.
        """
        face_img = None
        face_crop_bytes = None

        if req.face_image_base64:
            try:
                b64_str = req.face_image_base64
                if "," in b64_str:
                    b64_str = b64_str.split(",", 1)[1]
                b64_str = b64_str.strip()
                missing_padding = len(b64_str) % 4
                if missing_padding:
                    b64_str += "=" * (4 - missing_padding)
                face_crop_bytes = base64.b64decode(b64_str)
                nparr = np.frombuffer(face_crop_bytes, np.uint8)
                face_img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
            except Exception as e:
                logger.warning("Failed to decode base64 face crop: %s", str(e))

        # Calibrated check: Accept faces with resolution >= 24x24 so typical CCTV distances are captured
        if face_img is not None:
            fh, fw = face_img.shape[:2]
            if fh < 24 or fw < 24:
                logger.info("Face rejected: resolution %dx%d is below minimum 24x24 required for clear identification.", fw, fh)
                return VisitorDetectResponse(
                    status="LOW_QUALITY_FACE",
                    is_employee=False,
                    is_new=False,
                    message=f"Face crop too small ({fw}x{fh}px). Waiting for closer frame.",
                )

        now_utc = datetime.now(timezone.utc)

        # If a portrait snapshot was provided, refine/validate appearance from the crop
        if face_img is not None and face_img.size > 0:
            fh, fw = face_img.shape[:2]
            if fh > fw * 1.1:
                refined_app = BodyEmbedder.estimate_clothing_appearance(face_img)
                if not getattr(req, "appearance", None) or req.appearance in ("Casual Attire", "Walk-in Visitor"):
                    req.appearance = refined_app

        # ---------------------------------------------------------------------
        # Pre-check: If edge detector already identified an existing person_id or tracker
        # ---------------------------------------------------------------------
        existing_rec = None
        if req.person_id:
            cand = self.repo.get_by_person_id(req.person_id)
            if cand and cand.exit_time is None and not cand.is_expired:
                existing_rec = cand
                # The edge links tracks to visitors at a loose face threshold (0.55). Verify the new crop
                # against the stored entry photo before trusting it: otherwise one false edge match
                # overwrites another visitor's entry photo and breaks their later exit matching.
                if face_img is not None and face_img.size > 0 and cand.avatar_url:
                    c_path = cand.avatar_url.lstrip("/").split("?")[0]
                    cand_crop = cv2.imread(c_path) if os.path.isfile(c_path) else None
                    if cand_crop is not None:
                        reid_s, cloth_s, _, same = self.body_embedder.verify_appearance(face_img, cand_crop)
                        if not same:
                            logger.warning(
                                "Edge-supplied person_id %s rejected: appearance mismatch (reid=%.3f, cloth=%.3f). "
                                "Treating tracker %s as a separate person.",
                                cand.person_id, reid_s, cloth_s, req.tracker_id,
                            )
                            existing_rec = None
                            req.person_id = None
        if not existing_rec and req.tracker_id:
            # Only match the exact same track if it was active within the last 30 seconds and hasn't departed.
            # LIKE is a substring match ("Tracker #4" hits "Tracker #42"), so confirm the exact token.
            tracker_token = re.compile(rf"Tracker #{re.escape(str(req.tracker_id))}(?!\d)")
            like_cands = (
                self.db.query(PersonIdentity)
                .filter(
                    PersonIdentity.notes.like(f"%Tracker #{req.tracker_id}%"),
                    PersonIdentity.is_expired.is_(False),
                    PersonIdentity.exit_time.is_(None),
                )
                .order_by(PersonIdentity.last_seen_at.desc())
                .all()
            )
            cand = next((c for c in like_cands if tracker_token.search(c.notes or "")), None)
            if cand and cand.last_seen_at:
                time_diff = (now_utc - to_ist(cand.last_seen_at)).total_seconds()
                if time_diff < 30.0:
                    existing_rec = cand

        if existing_rec:
            existing_rec.last_seen_at = now_utc
            if req.camera_name:
                existing_rec.camera_source = req.camera_name
            if req.zone:
                existing_rec.zone_entered = req.zone
            if getattr(req, "zone_dwell", None):
                existing_rec.zone_dwell = json.dumps(req.zone_dwell)
            if getattr(req, "exit_time", None):
                existing_rec.exit_time = req.exit_time
                self._close_visit_segment(existing_rec, now_utc)
            if face_img is not None and face_img.size > 0 and self._may_replace_entry_photo(existing_rec, req.tracker_id):
                try:
                    self._replace_entry_photo(existing_rec, face_img)
                except Exception as e:
                    logger.error("Failed to update visitor face snapshot: %s", str(e))
            if getattr(req, "appearance", None):
                # Accept the edge's voted tag while the arrival snapshots are still being refined (first
                # seconds of the track). Later sends (SLA snapshots, other cameras / lighting) keep the tag.
                created_ist = to_ist(existing_rec.created_at)
                refining = created_ist is None or (to_ist(now_utc) - created_ist).total_seconds() <= self.APPEARANCE_REFINE_SECONDS
                if refining or not existing_rec.notes or "AI Face Detection" in existing_rec.notes:
                    existing_rec.notes = self._with_appearance(existing_rec.notes, req.appearance, req.tracker_id)
            cutoff_sec = get_waiting_cutoff_seconds()
            if getattr(req, "waiting_seconds", None) is not None:
                existing_rec.waiting_seconds = max(int(existing_rec.waiting_seconds or 0), int(req.waiting_seconds))
            if getattr(req, "is_waiting", None) is not None:
                existing_rec.is_waiting = req.is_waiting
            if getattr(req, "waiting_breach", None) is not None:
                existing_rec.waiting_breach = bool(existing_rec.waiting_breach or req.waiting_breach or ((existing_rec.waiting_seconds or 0) >= cutoff_sec))
            self.db.add(existing_rec)
            self.db.commit()
            self.db.refresh(existing_rec)
            return VisitorDetectResponse(
                status="VISITOR_REIDENTIFIED",
                is_employee=False,
                person_id=existing_rec.person_id,
                is_new=False,
                visitor=self._to_visitor_response(existing_rec),
                message=f"Visitor {existing_rec.person_id} updated with enhanced photo.",
            )

        # Resolve 512-d ArcFace embedding
        embedding = None
        if req.face_embedding and len(req.face_embedding) == 512:
            embedding = np.array(req.face_embedding, dtype=np.float32)
        elif face_img is not None and face_img.size > 0:
            fh, fw = face_img.shape[:2]
            ar = float(fw) / float(fh) if fh > 0 else 0.0
            # If face_img is already a tight face crop
            if 0.55 <= ar <= 1.45 and fh <= 140 and fw <= 140:
                try:
                    c_face, c_lms, raw_lms = self.embedder.detect_and_crop_face(face_img)
                    if c_face is not None and c_lms is not None:
                        embedding = self.embedder.extract_embedding(c_face, c_lms, full_image=face_img, raw_landmarks=raw_lms)
                    else:
                        embedding = self.embedder.extract_embedding(face_img)
                except Exception as e:
                    logger.warning("Failed to extract embedding from face crop: %s", str(e))
            else:
                # If face_img is a full-body or half-body portrait, detect and crop the face first!
                try:
                    c_face, c_lms, raw_lms = self.embedder.detect_and_crop_face(face_img)
                    if c_face is not None and c_face.size > 0 and c_lms is not None:
                        embedding = self.embedder.extract_embedding(
                            c_face, c_lms, full_image=face_img, raw_landmarks=raw_lms
                        )
                except Exception as e:
                    logger.warning("Failed to detect/crop face from body snapshot: %s", str(e))

        # ---------------------------------------------------------------------
        # 1. Check against Showroom Employee Roster
        # ---------------------------------------------------------------------
        if embedding is not None:
            active_employees = self.emp_repo.get_all_active_embeddings()
            best_emp_id = None
            best_emp_sim = 0.0

            for emp_id, emp_emb in active_employees:
                sim = FaceEmbedder.compute_similarity(embedding, emp_emb)
                if sim > best_emp_sim:
                    best_emp_sim = sim
                    best_emp_id = emp_id

            threshold = max(0.55, float(getattr(settings, "FACE_SIMILARITY_THRESHOLD", 0.62)))
            if best_emp_id and best_emp_sim >= threshold:
                emp_obj = self.emp_repo.get_by_employee_id(best_emp_id)
                emp_name = emp_obj.name if emp_obj else best_emp_id
                logger.info(
                    "Employee recognized: %s (%s) with similarity %.3f. Suppressing from Visit Purpose.",
                    emp_name,
                    best_emp_id,
                    best_emp_sim,
                )
                try:
                    from app.services.employee_service import save_attendance_snapshot_bytes
                    # Entrance cameras only send /detect after a confirmed entry-line crossing, so that
                    # is an entry. Interior cameras are just sightings and must not create attendance.
                    if req.is_entrance is not None:
                        at_entrance = bool(req.is_entrance)
                    else:
                        cam_lc = (req.camera_name or "").lower()
                        at_entrance = any(k in cam_lc for k in ("entrance", "gate", "door", "entry"))
                    # Never a check-in on an exit camera or inside the drawn exit box (the edge's
                    # exit-box / exit-camera logic records the CHECK_OUT itself).
                    if req.in_exit_area:
                        at_entrance = False
                    emp_event = "CHECK_IN" if at_entrance else "PRESENCE"
                    keep_snap = bool(face_crop_bytes) and (
                        emp_event == "CHECK_IN"
                        or self.attendance_repo.wants_presence_snapshot(best_emp_id)
                    )
                    snap_url = (
                        save_attendance_snapshot_bytes(best_emp_id, emp_event, face_crop_bytes)
                        if keep_snap
                        else None
                    )
                    self.attendance_repo.record_attendance_event(
                        employee_id=best_emp_id,
                        camera_id=uuid.UUID(req.camera_id) if req.camera_id else None,
                        event_type=emp_event,
                        confidence=best_emp_sim,
                        snapshot_url=snap_url,
                    )
                except Exception as ex:
                    logger.debug("Could not record employee punch: %s", str(ex))

                return VisitorDetectResponse(
                    status="EMPLOYEE_DETECTED",
                    is_employee=True,
                    employee_id=best_emp_id,
                    employee_name=emp_name,
                    is_new=False,
                    message=f"Staff member {emp_name} recognized. Visitor registration suppressed.",
                )

        # 1b. Door bounce on one unbroken track: resume the visitor that track just walked out as. Runs before
        # face/body Re-ID, which miss exactly these cases (face covered, half-body close-up at the door).
        bounced = self._match_same_track_reentry(req, now_utc)
        if bounced is not None:
            return self._reopen_visit(bounced, req, now_utc, 0.0, face_img, note_extra="Same Track as Exit")

        # ---------------------------------------------------------------------
        # 2. Check Visitor Re-Identification (Across Cameras & Time)
        # ---------------------------------------------------------------------
        matched_person_id = None
        matched_similarity = 0.0
        is_active_session = False

        now_ist = datetime.now(IST)
        if req.is_entrance is not None:
            is_cam_entrance = bool(req.is_entrance)
        else:
            c_name = (req.camera_name or "").lower()
            is_cam_entrance = ("entrance" in c_name or "gate" in c_name or "door" in c_name or "entry" in c_name)

        if embedding is not None:
            visitor_reid_thresh = float(getattr(settings, "VISITOR_REID_THRESHOLD", 0.65))

            # Step 2A: Check for an ongoing active visit inside the showroom TODAY
            # On interior cameras: matches any ongoing active visitor.
            # On entrance cameras: matches active visitors who entered recently (< 15 mins)
            # to catch tracker ID flips near the door (e.g. #41 became #83).
            active_pid, active_sim = self.repo.find_best_match(
                embedding=embedding,
                similarity_threshold=0.55 if not is_cam_entrance else 0.60,
                only_active=True,
            )
            if active_pid:
                cand = self.repo.get_by_person_id(active_pid)
                if cand and not cand.is_expired and cand.exit_time is None:
                    cand_ist = to_ist(cand.created_at)
                    c_last_ist = to_ist(cand.last_seen_at) or cand_ist
                    if cand_ist and cand_ist.date() == now_ist.date():
                        time_since_creation = (now_ist - cand_ist).total_seconds()
                        if not is_cam_entrance or time_since_creation <= 14400.0:
                            # Unseen for > 2 hours on the SAME day: still the same visit.
                            # Entrance camera -> close the old segment and resume the same record (re-entry).
                            # Interior camera -> the person is simply still inside; resume as active.
                            if c_last_ist and (now_ist - c_last_ist).total_seconds() > 7200.0 and is_cam_entrance:
                                cand.exit_time = c_last_ist.strftime("%I:%M %p")
                                self._close_visit_segment(cand, c_last_ist)
                                cand.is_waiting = False
                                self.db.add(cand)
                                self.db.commit()
                                return self._reopen_visit(cand, req, now_utc, active_sim, face_img)
                            else:
                                # Customer is continuously active inside the showroom on their ongoing visit!
                                matched_person_id = active_pid
                                matched_similarity = active_sim
                                is_active_session = True
                        else:
                            # Stale visit from earlier today (> 15 mins on entrance): leave for Step 2B
                            pass
                    else:
                        # Stale visit from a previous calendar day: close it out
                        cand.exit_time = c_last_ist.strftime("%I:%M %p") if c_last_ist else "Exited"
                        self._close_visit_segment(cand, c_last_ist)
                        self.db.add(cand)
                        self.db.commit()

            # Step 2B: If not currently active today, check retained history for a SAME-DAY re-entry (previous-day matches are ignored)
            if not is_active_session:
                history_pid, history_sim = self.repo.find_best_match(
                    embedding=embedding,
                    similarity_threshold=visitor_reid_thresh,
                    only_active=False,
                )
                if history_pid:
                    history_cand = self.repo.get_by_person_id(history_pid)
                    if history_cand and not history_cand.is_expired:
                        hist_ist = to_ist(history_cand.created_at)
                        h_last_ist = to_ist(history_cand.last_seen_at) or hist_ist

                        # Appearance / Clothing verification for the same-day candidate:
                        # Prevent merging two completely different visitors who entered on the same day
                        # (e.g. Green Top vs Red/Maroon Top) just because overhead side-profile faces score high similarity
                        appearance_consistent = True
                        if hist_ist and hist_ist.date() == now_ist.date():
                            cand_crop = None
                            if getattr(history_cand, "avatar_url", None):
                                c_path = history_cand.avatar_url.lstrip("/").split("?")[0]
                                if os.path.isfile(c_path):
                                    cand_crop = cv2.imread(c_path)
                            cand_b_emb = None if cand_crop is not None else history_cand.get_body_embedding_vector()
                            is_body1 = bool(face_img is not None and face_img.shape[0] >= 160 and face_img.shape[1] >= 80)
                            is_body2 = bool(cand_crop is not None and cand_crop.shape[0] >= 160 and cand_crop.shape[1] >= 80)
                            if is_body1 and is_body2:
                                _, _, _, is_app_match = self.body_embedder.verify_appearance(
                                    crop1=face_img,
                                    crop2=cand_crop,
                                    emb1=None,
                                    emb2=cand_b_emb,
                                )
                                if not is_app_match:
                                    appearance_consistent = False
                                    logger.info(
                                        "Suppressed false same-day re-entry match %s: face sim %.3f matched but clothing/body appearance contradicted.",
                                        history_pid,
                                        history_sim,
                                    )

                        if appearance_consistent:
                            if hist_ist and hist_ist.date() < now_ist.date():
                                # Previous-day visit: cross-day identity is intentionally not tracked.
                                # Fall through so today's walk-in is minted as a fresh visitor.
                                pass
                            elif history_cand.exit_time is not None:
                                # Same day, already departed: a re-entry on the SAME record.
                                # Interior cameras do nothing here; they cannot start a visit.
                                if is_cam_entrance:
                                    return self._reopen_visit(history_cand, req, now_utc, history_sim, face_img)
                            else:
                                # Same day and not marked exited:
                                # Entrance + absent > 90s: previous segment ended when last seen; resume the same record.
                                # Interior: the person is still inside; keep the active visit.
                                if is_cam_entrance:
                                    if h_last_ist and (now_ist - h_last_ist).total_seconds() > 90.0:
                                        history_cand.exit_time = h_last_ist.strftime("%I:%M %p")
                                        self._close_visit_segment(history_cand, h_last_ist)
                                        history_cand.is_waiting = False
                                        self.db.add(history_cand)
                                        self.db.commit()
                                        return self._reopen_visit(history_cand, req, now_utc, history_sim, face_img)
                                else:
                                    matched_person_id = history_pid
                                    matched_similarity = history_sim
                                    is_active_session = True

        # Dual-Factor Body Re-ID check for active visitors who entered in the last 15 minutes
        # Runs for both entrance and interior cameras to catch tracker ID flips (e.g. #41 became #83)
        # even when face is tilted, looking down, or occluded on overhead CCTV
        if not is_active_session and face_img is not None and face_img.size > 0:
            recent_active = (
                self.db.query(PersonIdentity)
                .filter(
                    PersonIdentity.is_expired.is_(False),
                    PersonIdentity.exit_time.is_(None),
                    PersonIdentity.created_at >= now_utc - timedelta(minutes=15),
                )
                .order_by(PersonIdentity.created_at.desc())
                .all()
            )
            curr_body_emb = self.body_embedder.extract_embedding(face_img)
            if curr_body_emb is not None:
                for cand in recent_active:
                    cand_crop = None
                    if getattr(cand, "avatar_url", None):
                        c_path = cand.avatar_url.lstrip("/").split("?")[0]
                        if os.path.isfile(c_path):
                            cand_crop = cv2.imread(c_path)
                    # Prefer the entry photo: a stored vector may come from another Re-ID model (edge OSNet).
                    cand_b_emb = None if cand_crop is not None else cand.get_body_embedding_vector()
                    if cand_b_emb is not None or cand_crop is not None:
                        r_sim, c_sim, app_score, is_m = self.body_embedder.verify_appearance(
                            crop1=face_img,
                            crop2=cand_crop,
                            emb1=curr_body_emb,
                            emb2=cand_b_emb,
                        )
                        # High-confidence same-person check: Re-ID >= 0.65 and clothing >= 0.28 (or strong Re-ID >= 0.74)
                        if is_m and ((r_sim >= 0.65 and c_sim >= 0.28) or r_sim >= 0.74):
                            matched_person_id = cand.person_id
                            matched_similarity = app_score
                            is_active_session = True
                            logger.info(
                                "Re-identified active showroom visitor %s via Dual-Factor Re-ID (reid=%.3f, cloth=%.3f). Merged tracker #%s into active visit.",
                                cand.person_id,
                                r_sim,
                                c_sim,
                                req.tracker_id,
                            )
                            break

        # Body-only re-entry: a visitor who just LEFT and walks back in (back to camera, no usable face)
        # must resume the same record, otherwise every door bounce mints a new ID with its own row.
        # Strict: strong Re-ID, no face/clothing contradiction (is_match), and a clear lead over everyone else.
        if (not is_active_session and is_cam_entrance
                and face_img is not None and face_img.shape[0] >= 160 and face_img.shape[1] >= 80):
            reentry = self._match_departed_by_body(face_img, now_utc)
            if reentry is not None:
                rec, score, was_open = reentry
                if was_open:
                    # Exit was never seen: end the previous visit when the person was last seen, then
                    # resume the same record (_reopen_visit closes the open segment at last_seen_at).
                    last_seen_ist = to_ist(rec.last_seen_at) or to_ist(rec.created_at)
                    if last_seen_ist:
                        rec.exit_time = last_seen_ist.strftime("%I:%M %p")
                    note = "Exit not seen, closed at re-entry"
                    if note not in (rec.notes or ""):
                        rec.notes = append_note(rec.notes, note)
                    rec.is_waiting = False
                return self._reopen_visit(rec, req, now_utc, score, face_img)

        # Extended recency safety net: Match visitors active in the showroom today (within 2 hours)
        # ONLY on interior cameras and if biometric match is genuinely high (sim >= 0.65)
        if not is_active_session and embedding is not None and not is_cam_entrance:
            recent_identities = (
                self.db.query(PersonIdentity)
                .filter(
                    PersonIdentity.is_expired.is_(False),
                    PersonIdentity.face_embedding.isnot(None),
                )
                .order_by(PersonIdentity.last_seen_at.desc())
                .limit(20)
                .all()
            )
            norm_e = np.linalg.norm(embedding)
            norm_emb = (embedding / norm_e).astype(np.float32) if norm_e > 0 else embedding
            for rec in recent_identities:
                rec_emb = rec.get_embedding_array()
                if rec_emb is not None:
                    norm_r = np.linalg.norm(rec_emb)
                    rec_norm = (rec_emb / norm_r).astype(np.float32) if norm_r > 0 else rec_emb
                    sim = float(np.dot(norm_emb, rec_norm))
                    r_last = to_ist(rec.last_seen_at) or now_ist
                    time_diff = (now_ist - r_last).total_seconds()
                    if time_diff < 7200.0 and sim >= 0.65:
                        rec_ist = to_ist(rec.created_at)
                        r_last_ist = to_ist(rec.last_seen_at) or rec_ist
                        # Interior cameras only ever keep an existing same-day visit alive;
                        # they never create a visit.
                        if rec_ist and rec_ist.date() == now_ist.date() and rec.exit_time is None:
                            matched_person_id = rec.person_id
                            matched_similarity = sim
                            is_active_session = True
                        break

        # Interior Camera Safety Net: Interior cameras (Floor, Display Area, Service Desk)
        # should NEVER mint new store walk-ins without an entrance line crossing.
        if not is_active_session and not is_cam_entrance:
            logger.info("Interior camera %s: suppressed new visitor creation (no entrance line crossing).", req.camera_name)
            return VisitorDetectResponse(
                status="IGNORED_INTERIOR",
                is_employee=False,
                is_new=False,
                message="Interior camera does not create new walk-ins without entrance crossing.",
            )

        # Case A: Existing visitor recognized active in showroom (disappeared & reappeared on camera 1 or camera 2)
        if is_active_session and matched_person_id:
            record = self.repo.get_by_person_id(matched_person_id)
            if record and not record.is_expired:
                record.last_seen_at = now_utc
                if req.camera_name:
                    record.camera_source = req.camera_name
                if req.zone:
                    record.zone_entered = req.zone
                if req.tracker_id and not has_tracker_token(record.notes, req.tracker_id):
                    record.notes = append_note(record.notes, f"Tracker #{req.tracker_id}")
                # Only set avatar_url if the record doesn't have one yet (preserve original clean entrance portrait)
                if not record.avatar_url and face_img is not None and face_img.size > 0:
                    try:
                        os.makedirs("static/uploads/visitors", exist_ok=True)
                        now_epoch = int(datetime.now(timezone.utc).timestamp())
                        filename = f"{record.person_id}_{now_epoch}.jpg"
                        filepath = os.path.join("static", "uploads", "visitors", filename)
                        cv2.imwrite(filepath, face_img, [cv2.IMWRITE_JPEG_QUALITY, 95])
                        record.avatar_url = f"/static/uploads/visitors/{filename}"
                    except Exception as e:
                        logger.error("Failed to update visitor snapshot: %s", str(e))
                self.db.add(record)
                self.db.commit()
                self.db.refresh(record)
                self._link_tracker_to_identity(req.tracker_id, req.camera_id, record)

                logger.info(
                    "Visitor RE-IDENTIFIED (Active): %s across cameras (similarity %.3f). Maintained active visit.",
                    matched_person_id,
                    matched_similarity,
                )
                return VisitorDetectResponse(
                    status="VISITOR_REIDENTIFIED",
                    is_employee=False,
                    person_id=matched_person_id,
                    is_new=False,
                    visitor=self._to_visitor_response(record),
                    message=f"Visitor {matched_person_id} active in showroom. Presence updated.",
                )

        # ---------------------------------------------------------------------
        # 3. New Customer Arrival -> Mint ID, Save Crisp Snapshot, Add to Visit Purpose
        # ---------------------------------------------------------------------
        note_text = f"AI Face Detection walk-in (Tracker #{req.tracker_id or 'auto'})"
        if getattr(req, "appearance", None):
            note_text = f"Appearance: {req.appearance} | Tracker #{req.tracker_id or 'auto'}"

        # Body Re-ID embedding from the arrival snapshot. The edge always sends OSNet vectors, which are
        # meaningless to compare with CLIP-ReID ones (same 512 dims, different space): use them only
        # when the backend embedder is OSNet too, otherwise re-extract with the backend's model.
        body_embedding = None
        if getattr(req, "body_embedding", None) and getattr(self.body_embedder, "model_name", "osnet") == "osnet":
            body_embedding = np.array(req.body_embedding, dtype=np.float32)
        elif face_img is not None and face_img.size > 0:
            body_embedding = self.body_embedder.extract_embedding(face_img)

        # Insert first so the ID is final (it may be re-minted if another request took it), then name the
        # snapshot after it.
        new_record = self._create_new_visitor(
            embedding=embedding,
            body_embedding=body_embedding,
            timestamp=now_utc,
            avatar_url=None,
            camera_source=req.camera_name or "Entrance Camera",
            zone_entered=req.zone or "Main Showroom",
            notes=note_text,
        )
        new_person_id = new_record.person_id

        # Save full-body portrait snapshot to disk with high quality (quality 95). Without one, avatar_url
        # stays None so the frontend shows a clean placeholder.
        avatar_url = None
        if face_img is not None and face_img.size > 0:
            try:
                os.makedirs("static/uploads/visitors", exist_ok=True)
                now_epoch = int(datetime.now(timezone.utc).timestamp())
                filename = f"{new_person_id}_{now_epoch}.jpg"
                filepath = os.path.join("static", "uploads", "visitors", filename)
                cv2.imwrite(filepath, face_img, [cv2.IMWRITE_JPEG_QUALITY, 95])
                avatar_url = f"/static/uploads/visitors/{filename}"
            except Exception as e:
                logger.error("Failed to write visitor body snapshot: %s", str(e))
        new_record.avatar_url = avatar_url
        if avatar_url:
            # Pin the first visit's photo in the log so it survives any later avatar change.
            self._set_segment_image(new_record, "in_img", avatar_url, 0)
        new_record.visitor_type = "New"
        new_record.exit_time = None

        if getattr(req, "zone_dwell", None):
            new_record.zone_dwell = json.dumps(req.zone_dwell)
        if getattr(req, "exit_time", None):
            new_record.exit_time = req.exit_time
        if getattr(req, "waiting_seconds", None) is not None:
            new_record.waiting_seconds = int(req.waiting_seconds)
        else:
            new_record.waiting_seconds = 0

        # A new visitor starts as Inside; only a floor camera's zone updates mark them Waiting.
        if getattr(req, "is_waiting", None) is not None:
            new_record.is_waiting = req.is_waiting
        else:
            new_record.is_waiting = False

        if getattr(req, "waiting_breach", None) is not None:
            new_record.waiting_breach = bool(req.waiting_breach or ((new_record.waiting_seconds or 0) >= 900))
        if (
            avatar_url
            or getattr(req, "zone_dwell", None)
            or getattr(req, "exit_time", None)
            or getattr(req, "waiting_seconds", None) is not None
        ):
            self.db.add(new_record)
            self.db.commit()
            self.db.refresh(new_record)

        self._link_tracker_to_identity(req.tracker_id, req.camera_id, new_record)
        logger.info(
            "New Customer Registered: %s with face snapshot saved to %s.",
            new_person_id,
            avatar_url,
        )
        return VisitorDetectResponse(
            status="VISITOR_CREATED",
            is_employee=False,
            person_id=new_person_id,
            is_new=True,
            visitor=self._to_visitor_response(new_record),
            message=f"New visitor {new_person_id} registered and added to Visit Purpose queue.",
        )

