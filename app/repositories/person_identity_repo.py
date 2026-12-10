import json
from datetime import date, datetime, time, timedelta, timezone
from typing import List, Optional, Tuple
import uuid
import numpy as np
from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from app.core.logging import logger
from app.db.models.person_identity import PersonIdentity
from app.vision.vector_store import PgVectorStoreManager, _ist_today_start_utc

_IST = timezone(timedelta(hours=5, minutes=30))


def _ist_day_start_utc(day: date) -> datetime:
    """Midnight of an IST calendar day, converted to UTC (same convention as _ist_today_start_utc)."""
    return datetime.combine(day, time.min, tzinfo=_IST).astimezone(timezone.utc)


class DuplicatePersonIdError(Exception):
    """The person_id is already taken (another request minted the same ID first)."""

    def __init__(self, person_id: str):
        super().__init__(f"person_id {person_id} already exists")
        self.person_id = person_id


class PersonIdentityRepository:
    def __init__(self, db: Session):
        self.db = db
        self.vector_manager = PgVectorStoreManager(db)

    def get_by_person_id(self, person_id: str) -> Optional[PersonIdentity]:
        rec = (
            self.db.query(PersonIdentity)
            .filter(PersonIdentity.person_id == str(person_id))
            .first()
        )
        if not rec:
            try:
                uid = uuid.UUID(str(person_id))
                rec = self.db.query(PersonIdentity).filter(PersonIdentity.id == uid).first()
            except (ValueError, TypeError, AttributeError):
                pass
        return rec

    def get_by_id(self, identity_id: uuid.UUID) -> Optional[PersonIdentity]:
        return (
            self.db.query(PersonIdentity)
            .filter(PersonIdentity.id == identity_id)
            .first()
        )

    def find_best_match(
        self,
        embedding: np.ndarray,
        similarity_threshold: Optional[float] = None,
        only_active: bool = False,
    ) -> Tuple[Optional[str], float]:
        """Queries pgvector with HNSW index for the most similar visitor face."""
        return self.vector_manager.find_best_visitor_match(
            embedding=embedding,
            similarity_threshold=similarity_threshold,
            db=self.db,
            only_active=only_active,
        )

    def find_best_body_match(
        self,
        embedding: np.ndarray,
        similarity_threshold: Optional[float] = None,
        only_active: bool = False,
    ) -> Tuple[Optional[str], float]:
        """Queries pgvector for the most similar visitor full-body ReID embedding."""
        return self.vector_manager.find_best_visitor_body_match(
            embedding=embedding,
            similarity_threshold=similarity_threshold,
            db=self.db,
            only_active=only_active,
        )

    def create_new(
        self,
        person_id: str,
        embedding: Optional[np.ndarray] = None,
        body_embedding: Optional[np.ndarray] = None,
        timestamp: Optional[datetime] = None,
        avatar_url: Optional[str] = None,
        camera_source: Optional[str] = None,
        zone_entered: Optional[str] = None,
        notes: Optional[str] = None,
        visit_purpose: Optional[str] = None,
        assigned_salesperson: Optional[str] = None,
    ) -> PersonIdentity:
        """Inserts a brand-new visitor and never touches an existing one.

        For freshly minted IDs. Unlike create_or_update, an ID that is already taken (two requests minted
        the same number at once) raises DuplicatePersonIdError instead of overwriting or merging into the
        other visitor's record; the caller mints the next number and retries. Relies on the unique
        constraint on person_id.
        """
        ts = timestamp or datetime.now(timezone.utc)
        record = PersonIdentity(
            person_id=str(person_id),
            face_embedding=embedding.astype(np.float32).tolist() if embedding is not None else None,
            body_embedding=(body_embedding.astype(np.float32).tolist()
                            if (body_embedding is not None and hasattr(body_embedding, "astype")) else None),
            created_at=ts,
            last_seen_at=ts,
            is_expired=False,
            avatar_url=avatar_url,
            camera_source=camera_source or "Entrance Camera",
            zone_entered=zone_entered or "Main Showroom",
            notes=notes or "Walk-in visitor tracked via CCTV AI Detection Line",
            visit_purpose=visit_purpose,
            assigned_salesperson=assigned_salesperson,
            tagging_status="Tagged" if visit_purpose else "Untagged",
            visitor_type="New",
        )
        # Insert inside a savepoint: a taken ID rolls back only this insert, not other pending work of the
        # request's session.
        try:
            with self.db.begin_nested():
                self.db.add(record)
        except IntegrityError:
            if self.get_by_person_id(person_id) is not None:
                raise DuplicatePersonIdError(str(person_id))
            raise
        self.db.commit()
        self.db.refresh(record)
        return record

    def create_or_update(
        self,
        person_id: str,
        embedding: Optional[np.ndarray] = None,
        body_embedding: Optional[np.ndarray] = None,
        timestamp: Optional[datetime] = None,
        avatar_url: Optional[str] = None,
        camera_source: Optional[str] = None,
        zone_entered: Optional[str] = None,
        notes: Optional[str] = None,
        visit_purpose: Optional[str] = None,
        assigned_salesperson: Optional[str] = None,
    ) -> PersonIdentity:
        # Backward compatibility if 3rd positional argument was timestamp
        if isinstance(body_embedding, datetime) and timestamp is None:
            timestamp = body_embedding
            body_embedding = None

        ts = timestamp or datetime.now(timezone.utc)
        vec_data = embedding.astype(np.float32).tolist() if embedding is not None else None
        body_vec_data = body_embedding.astype(np.float32).tolist() if (body_embedding is not None and hasattr(body_embedding, "astype")) else None

        try:
            record = self.get_by_person_id(person_id)
            if record:
                if vec_data is not None:
                    record.face_embedding = vec_data
                if body_vec_data is not None:
                    record.body_embedding = body_vec_data
                record.last_seen_at = ts
                record.is_expired = False
                record.expired_at = None
                if avatar_url and not record.avatar_url:
                    record.avatar_url = avatar_url
                if camera_source:
                    record.camera_source = camera_source
                if zone_entered:
                    record.zone_entered = zone_entered
                if visit_purpose:
                    record.visit_purpose = visit_purpose
                    record.tagging_status = "Tagged"
                if assigned_salesperson:
                    record.assigned_salesperson = assigned_salesperson
                if notes:
                    record.notes = notes
            else:
                tag_status = "Tagged" if visit_purpose else "Untagged"
                record = PersonIdentity(
                    person_id=str(person_id),
                    face_embedding=vec_data,
                    body_embedding=body_vec_data,
                    created_at=ts,
                    last_seen_at=ts,
                    is_expired=False,
                    avatar_url=avatar_url,
                    camera_source=camera_source or "Entrance Camera",
                    zone_entered=zone_entered or "Main Showroom",
                    notes=notes or "Walk-in visitor tracked via CCTV AI Detection Line",
                    visit_purpose=visit_purpose,
                    assigned_salesperson=assigned_salesperson,
                    tagging_status=tag_status,
                    visitor_type="New",
                )
                self.db.add(record)

            self.db.commit()
            self.db.refresh(record)
            return record
        except Exception:
            self.db.rollback()
            record = self.get_by_person_id(person_id)
            if record:
                if vec_data is not None:
                    record.face_embedding = vec_data
                if body_vec_data is not None:
                    record.body_embedding = body_vec_data
                record.last_seen_at = ts
                record.is_expired = False
                record.expired_at = None
                if avatar_url and not record.avatar_url:
                    record.avatar_url = avatar_url
                self.db.add(record)
                self.db.commit()
                self.db.refresh(record)
                return record
            raise

    def list_visitors(
        self,
        tagging_status: Optional[str] = None,
        visit_purpose: Optional[str] = None,
        limit: int = 200,
        date_from: Optional[date] = None,
        date_to: Optional[date] = None,
    ) -> List[PersonIdentity]:
        """Newest first. date_from / date_to are inclusive IST calendar days, matched on created_at
        (the same day the dashboard shows as the visit date)."""
        query = self.db.query(PersonIdentity)
        if date_from:
            query = query.filter(PersonIdentity.created_at >= _ist_day_start_utc(date_from))
        if date_to:
            query = query.filter(PersonIdentity.created_at < _ist_day_start_utc(date_to + timedelta(days=1)))
        if tagging_status and tagging_status.lower() != "all":
            query = query.filter(PersonIdentity.tagging_status == tagging_status)
        if visit_purpose and visit_purpose.lower() != "all":
            query = query.filter(PersonIdentity.visit_purpose == visit_purpose)
        return query.order_by(PersonIdentity.created_at.desc(), PersonIdentity.last_seen_at.desc()).limit(limit).all()

    def update_visitor_tag(
        self,
        person_id: str,
        visit_purpose: str,
        assigned_salesperson: Optional[str] = None,
        notes: Optional[str] = None,
        visit_outcome: Optional[str] = None,
        customer_name: Optional[str] = None,
        customer_phone: Optional[str] = None,
    ) -> Optional[PersonIdentity]:
        """visit_outcome, customer_name, customer_phone: None keeps the stored value, "" clears it."""
        record = self.get_by_person_id(person_id)
        if not record:
            return None
        record.visit_purpose = visit_purpose
        if assigned_salesperson is not None:
            record.assigned_salesperson = assigned_salesperson
        if notes is not None:
            # Staff notes only: the system notes hold the tracker tokens and exit-match scores that
            # exit attribution parses, so the tag form must never overwrite them.
            record.staff_notes = notes.strip() or None
        if visit_outcome is not None:
            record.visit_outcome = visit_outcome or None
        if customer_name is not None:
            record.customer_name = customer_name or None
        if customer_phone is not None:
            record.customer_phone = customer_phone or None
        record.tagging_status = "Tagged"
        self.db.add(record)
        self.db.commit()
        self.db.refresh(record)
        return record

    def update_last_seen(
        self,
        person_id: str,
        timestamp: Optional[datetime] = None,
    ) -> Optional[PersonIdentity]:
        """
        Updates last_seen_at for a reliably recognized visitor.
        Only reliable face matches should invoke this method.
        """
        ts = timestamp or datetime.now(timezone.utc)
        try:
            record = self.get_by_person_id(person_id)
            if record:
                record.last_seen_at = ts
                self.db.add(record)
                self.db.commit()
                self.db.refresh(record)
            return record
        except Exception:
            self.db.rollback()
            raise

    def get_active_embeddings(self, only_today: bool = False) -> List[Tuple[str, np.ndarray]]:
        """
        Retrieves all unexpired identities and their decoded float32 embeddings.
        When only_today=True, restricts results to identities created today (IST).
        """
        query = (
            self.db.query(PersonIdentity)
            .filter(
                PersonIdentity.is_expired.is_(False),
                PersonIdentity.exit_time.is_(None),
                PersonIdentity.face_embedding.isnot(None),
            )
        )
        if only_today:
            query = query.filter(PersonIdentity.created_at >= _ist_today_start_utc())
        records = query.all()

        results = []
        for r in records:
            arr = r.get_embedding_array()
            if arr is not None:
                results.append((r.person_id, arr))
        return results

    def get_expired_identities(self, cutoff: datetime) -> List[PersonIdentity]:
        """
        Returns identities whose last_seen_at is older than the cutoff timestamp
        and that still hold any biometric data (face vector, body Re-ID vector,
        or entry/exit snapshots). Body-only visitors (face never captured) must
        expire too, otherwise their OSNet vectors and photos are kept forever.
        """
        return (
            self.db.query(PersonIdentity)
            .filter(
                PersonIdentity.last_seen_at < cutoff,
                or_(
                    PersonIdentity.face_embedding.isnot(None),
                    PersonIdentity.body_embedding.isnot(None),
                    PersonIdentity.avatar_url.isnot(None),
                    PersonIdentity.exit_avatar_url.isnot(None),
                ),
            )
            .all()
        )

    def expire_identities(
        self,
        person_ids: List[str],
        expired_at: Optional[datetime] = None,
    ) -> int:
        """
        Permanently purges biometric data for specified person IDs.
        Nulls the face and body Re-ID vectors and both snapshot URLs, and sets
        is_expired = True, while preserving person records and associated
        historical tracking events.
        """
        if not person_ids:
            return 0

        ts = expired_at or datetime.now(timezone.utc)
        records = (
            self.db.query(PersonIdentity)
            .filter(PersonIdentity.person_id.in_(person_ids))
            .all()
        )

        count = 0
        for r in records:
            r.face_embedding = None
            r.body_embedding = None
            r.avatar_url = None
            r.exit_avatar_url = None
            if r.visit_log:  # per-visit snapshot URLs are biometric too
                try:
                    segs = json.loads(r.visit_log)
                    for s in segs:
                        if isinstance(s, dict):
                            s.pop("in_img", None)
                            s.pop("out_img", None)
                    r.visit_log = json.dumps(segs)
                except Exception:
                    pass
            r.is_expired = True
            r.expired_at = ts
            count += 1

        self.db.commit()
        return count

