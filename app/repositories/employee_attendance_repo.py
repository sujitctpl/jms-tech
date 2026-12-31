from datetime import date, datetime, time, timedelta, timezone
from typing import List, Optional, Tuple, Union
import os
import uuid
from sqlalchemy import desc
from sqlalchemy.orm import Session
from app.core.camera_flags import is_exit_camera
from app.core.showroom_hours import get_showroom_hours
from app.core.logging import logger
from app.db.models.employee import Employee
from app.db.models.employee_attendance import EmployeeAttendanceLog, EmployeeDailyAttendance

IST = timezone(timedelta(hours=5, minutes=30))


def ensure_tz_aware(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


class EmployeeAttendanceRepository:
    def __init__(self, db: Session):
        self.db = db

    def _resolve_employee(self, target: Optional[Union[Employee, str, uuid.UUID]]) -> Optional[Employee]:
        """Resolves an Employee from an instance, its UUID, or its employee_id string (e.g. EMP-101)."""
        if isinstance(target, Employee):
            return target
        if isinstance(target, uuid.UUID):
            return self.db.query(Employee).filter(Employee.id == target).first()
        if isinstance(target, str):
            emp_obj = None
            try:
                emp_obj = self.db.query(Employee).filter(Employee.id == uuid.UUID(target)).first()
            except (ValueError, AttributeError):
                pass
            return emp_obj or self.db.query(Employee).filter(Employee.employee_id == target).first()
        return None

    def _get_daily(self, employee_uuid: uuid.UUID, target_date: date) -> Optional[EmployeeDailyAttendance]:
        return (
            self.db.query(EmployeeDailyAttendance)
            .filter(
                EmployeeDailyAttendance.employee_id == employee_uuid,
                EmployeeDailyAttendance.date == target_date,
            )
            .first()
        )

    @staticmethod
    def _awaiting_entry_review(daily: Optional[EmployeeDailyAttendance]) -> bool:
        """True when a sighting (without an entry-line crossing) should flag / update this day for review."""
        if daily is None:
            return True
        return (
            daily.first_check_in is None
            and daily.last_check_out is None
            and daily.entry_review != "REJECTED"
            and daily.status in ("ABSENT", "ENTRY_NOT_CAPTURED")
        )

    def wants_first_seen_snapshot(
        self, employee: Optional[Union[Employee, str, uuid.UUID]], when: Optional[datetime] = None
    ) -> bool:
        """
        Whether a PRESENCE sighting at `when` should keep its photo: only the first sighting of a day
        with no entry-line crossing needs one (shown for owner review). Avoids saving a file per sighting.
        """
        emp_obj = self._resolve_employee(employee)
        if not emp_obj:
            return False
        day = ensure_tz_aware(when or datetime.now(timezone.utc)).astimezone(IST).date()
        daily = self._get_daily(emp_obj.id, day)
        return self._awaiting_entry_review(daily) and not (daily and daily.first_seen_image_url)

    def wants_presence_snapshot(
        self, employee: Optional[Union[Employee, str, uuid.UUID]], when: Optional[datetime] = None
    ) -> bool:
        """
        Whether a PRESENCE sighting at `when` should keep its photo: the first sighting of a day with
        no entry-line crossing (entry review), or any sighting while checked in (kept as the latest
        "last seen" photo, which becomes the checkout photo when a checkout arrives without one).
        """
        if self.wants_first_seen_snapshot(employee, when):
            return True
        emp_obj = self._resolve_employee(employee)
        if not emp_obj:
            return False
        day = ensure_tz_aware(when or datetime.now(timezone.utc)).astimezone(IST).date()
        segments = self.get_day_segments(emp_obj.id, day)
        last = segments[-1] if segments else None
        return bool(last and last["check_in"] is not None and last["check_out"] is None)

    def _discard_unreferenced_snapshot(self, daily: EmployeeDailyAttendance, url: Optional[str]) -> None:
        """Deletes a replaced last-seen photo from disk unless something else still points at it."""
        if not url or not url.startswith("/static/uploads/employee_attendance/"):
            return
        if url in (
            daily.check_in_image_url,
            daily.check_out_image_url,
            daily.first_seen_image_url,
            daily.last_seen_image_url,
        ):
            return
        punch_ref = (
            self.db.query(EmployeeAttendanceLog.id)
            .filter(
                EmployeeAttendanceLog.snapshot_url == url,
                EmployeeAttendanceLog.event_type != "PRESENCE",
            )
            .first()
        )
        if punch_ref:
            return
        # Sighting logs only point at the photo for reference; drop the link with the file.
        (
            self.db.query(EmployeeAttendanceLog)
            .filter(EmployeeAttendanceLog.snapshot_url == url)
            .update({EmployeeAttendanceLog.snapshot_url: None}, synchronize_session=False)
        )
        try:
            os.remove(url.lstrip("/").replace("/", os.sep))
        except OSError:
            pass

    def _set_last_seen(self, daily: EmployeeDailyAttendance, when: datetime, snapshot_url: Optional[str]) -> None:
        if not snapshot_url:
            return
        previous = daily.last_seen_image_url
        daily.last_seen_at = when
        daily.last_seen_image_url = snapshot_url
        if previous and previous != snapshot_url:
            self._discard_unreferenced_snapshot(daily, previous)

    def _reset_last_seen(self, daily: EmployeeDailyAttendance, when: datetime, snapshot_url: Optional[str]) -> None:
        """New visit (check-in): start last-seen from this check-in's photo, never the previous visit's."""
        previous = daily.last_seen_image_url
        daily.last_seen_at = None
        daily.last_seen_image_url = None
        self._set_last_seen(daily, when, snapshot_url)
        if previous and previous != snapshot_url:
            self._discard_unreferenced_snapshot(daily, previous)

    def record_attendance_event(
        self,
        employee: Optional[Union[Employee, str, uuid.UUID]] = None,
        camera_id: Optional[uuid.UUID] = None,
        event_type: str = "CHECK_IN",
        timestamp: Optional[datetime] = None,
        confidence: float = 0.95,
        debounce_seconds: int = 180,
        employee_id: Optional[str] = None,
        event_time: Optional[datetime] = None,
        snapshot_url: Optional[str] = None,
    ) -> Tuple[Optional[EmployeeAttendanceLog], Optional[EmployeeDailyAttendance]]:
        """
        Records an employee detection event from a CCTV camera, updates daily attendance,
        and calculates working hours, late arrivals, and early departures.
        Suppresses duplicate rapid logs within debounce_seconds.
        """
        now = event_time or timestamp or datetime.now(timezone.utc)
        now = ensure_tz_aware(now)
        now_ist = now.astimezone(IST)
        today = now_ist.date()

        target = employee if employee is not None else employee_id
        emp_obj = self._resolve_employee(target)
        if not emp_obj:
            raise ValueError(f"Could not resolve employee from identifier: {target}")

        # Serialize punches per employee (row lock until the commit below). Two punches arriving
        # together (two cameras, or a retried request) otherwise both read "checked in" and both
        # record a CHECK_OUT. No-op on SQLite.
        self.db.query(Employee.id).filter(Employee.id == emp_obj.id).with_for_update().first()

        # 0. State guard (applies to every caller: edge HTTP, edge direct-DB, backend, video worker).
        #    Entry happens once, when the employee crosses the entry line. While an entry is open,
        #    further CHECK_INs are just sightings (PRESENCE), so they never open a new segment or
        #    mark the previous one's exit as MISSING. Likewise a repeated CHECK_OUT after the
        #    employee has already checked out is only a sighting.
        # An exit camera never checks anyone in, whichever caller sent the punch: it's a sighting.
        if event_type == "CHECK_IN" and camera_id is not None and is_exit_camera(camera_id):
            event_type = "PRESENCE"

        day_segments = self.get_day_segments(emp_obj.id, today)
        last_seg = day_segments[-1] if day_segments else None
        is_open = bool(last_seg and last_seg["check_in"] is not None and last_seg["check_out"] is None)
        if event_type == "CHECK_IN" and is_open:
            event_type = "PRESENCE"
        elif event_type == "CHECK_OUT" and last_seg is not None and not is_open:
            event_type = "PRESENCE"

        # A checkout without its own photo (dashboard Check Out button, or a failed camera crop)
        # stays without one: an earlier sighting photo is not evidence of the exit.

        # 1. Debounce check: prevent duplicate logs of the same event_type within debounce_seconds
        recent_logs = (
            self.db.query(EmployeeAttendanceLog)
            .filter(
                EmployeeAttendanceLog.employee_id == emp_obj.id,
                EmployeeAttendanceLog.event_type == event_type,
            )
            .order_by(desc(EmployeeAttendanceLog.timestamp))
            .limit(10)
            .all()
        )
        last_log = None
        for cand in recent_logs:
            cand_ts = ensure_tz_aware(cand.timestamp)
            if cand_ts and cand_ts >= now - timedelta(seconds=debounce_seconds):
                last_log = cand
                break

        log = None
        if not last_log:
            log = EmployeeAttendanceLog(
                employee_id=emp_obj.id,
                camera_id=camera_id,
                event_type=event_type,
                confidence=float(confidence),
                snapshot_url=snapshot_url,
                timestamp=now,
            )
            self.db.add(log)

        # 2. Daily Attendance Roll aggregation
        daily = (
            self.db.query(EmployeeDailyAttendance)
            .filter(
                EmployeeDailyAttendance.employee_id == emp_obj.id,
                EmployeeDailyAttendance.date == today,
            )
            .first()
        )

        # Every employee's shift is the showroom operating hours (Settings), not a per-employee time.
        shift_start, shift_end = get_showroom_hours()
        late_grace = emp_obj.late_grace_minutes if emp_obj.late_grace_minutes is not None else 0
        early_grace = (
            emp_obj.early_departure_grace_minutes
            if emp_obj.early_departure_grace_minutes is not None
            else 15
        )

        shift_start_dt = datetime.combine(today, shift_start, tzinfo=IST)
        shift_end_dt = datetime.combine(today, shift_end, tzinfo=IST)
        late_cutoff = shift_start_dt + timedelta(minutes=late_grace)
        early_cutoff = shift_end_dt - timedelta(minutes=early_grace)

        if event_type == "CHECK_OUT" and (not daily or daily.first_check_in is None):
            # Checkout recorded without a prior check-in today
            is_early = now_ist < early_cutoff
            early_mins = round(max(0.0, (shift_end_dt - now_ist).total_seconds() / 60.0), 1) if is_early else 0.0
            if not daily:
                daily = EmployeeDailyAttendance(
                    employee_id=emp_obj.id,
                    date=today,
                    first_check_in=None,
                    last_check_out=now,
                    check_out_image_url=snapshot_url,
                    total_work_hours=0.0,
                    is_late=False,
                    late_minutes=0.0,
                    is_early_departure=is_early,
                    early_departure_minutes=early_mins,
                    status="PRESENT",
                )
            else:
                daily.last_check_out = now
                if snapshot_url:
                    daily.check_out_image_url = snapshot_url
                daily.is_early_departure = is_early
                daily.early_departure_minutes = early_mins
                if daily.status == "ABSENT":
                    daily.status = "PRESENT"
            self.db.add(daily)
            logger.info(
                "Recorded checkout (without prior check-in) for employee %s (%s) at %s",
                emp_obj.employee_id,
                emp_obj.name,
                now.isoformat(),
            )
        elif event_type != "CHECK_IN" and (not daily or daily.first_check_in is None):
            # Seen on camera but never crossed the entry line today. Attendance (check-in) is created
            # only by an entry-line crossing, so instead of leaving the employee ABSENT the day is
            # flagged ENTRY_NOT_CAPTURED with the first sighting's time and photo for owner review.
            if event_type == "PRESENCE" and self._awaiting_entry_review(daily):
                if not daily:
                    daily = EmployeeDailyAttendance(
                        employee_id=emp_obj.id,
                        date=today,
                        first_check_in=None,
                        last_check_out=None,
                        total_work_hours=0.0,
                        is_late=False,
                        late_minutes=0.0,
                        is_early_departure=False,
                        early_departure_minutes=0.0,
                        status="ENTRY_NOT_CAPTURED",
                    )
                daily.status = "ENTRY_NOT_CAPTURED"
                seen_before = ensure_tz_aware(daily.first_seen_at)
                if seen_before is None or now < seen_before:
                    daily.first_seen_at = now
                if snapshot_url and not daily.first_seen_image_url:
                    daily.first_seen_image_url = snapshot_url
                self.db.add(daily)
                logger.info(
                    "Employee %s (%s) seen at %s without an entry-line crossing -> ENTRY_NOT_CAPTURED",
                    emp_obj.employee_id,
                    emp_obj.name,
                    now.isoformat(),
                )
        elif event_type == "PRESENCE" and not is_open:
            # Sighting after the employee already checked out: keep the recorded exit and hours.
            pass
        elif not daily or daily.first_check_in is None:
            # Entry-line crossing, first of the day -> Check-In
            is_late = now_ist > late_cutoff
            late_mins = max(0.0, (now_ist - shift_start_dt).total_seconds() / 60.0) if is_late else 0.0
            status = "LATE" if is_late else "PRESENT"

            if not daily:
                daily = EmployeeDailyAttendance(
                    employee_id=emp_obj.id,
                    date=today,
                    first_check_in=now,
                    last_check_out=None,
                    check_in_image_url=snapshot_url,
                    total_work_hours=0.0,
                    is_late=is_late,
                    late_minutes=round(late_mins, 1),
                    is_early_departure=False,
                    early_departure_minutes=0.0,
                    status=status,
                )
            else:
                daily.first_check_in = now
                daily.last_check_out = None
                if snapshot_url:
                    daily.check_in_image_url = snapshot_url
                daily.check_out_image_url = None
                daily.is_late = is_late
                daily.late_minutes = round(late_mins, 1)
                daily.is_early_departure = False
                daily.early_departure_minutes = 0.0
                daily.status = status

            self._reset_last_seen(daily, now, snapshot_url)
            self.db.add(daily)
            logger.info(
                "Recorded first check-in for employee %s (%s) at %s [Status: %s]",
                emp_obj.employee_id,
                emp_obj.name,
                now.isoformat(),
                status,
            )
        else:
            # Subsequent sighting -> update work duration and only check-out if explicitly CHECK_OUT
            first_in = ensure_tz_aware(daily.first_check_in)
            if first_in and now >= first_in:
                work_seconds = (now - first_in).total_seconds()
                daily.total_work_hours = round(max(0.0, work_seconds / 3600.0), 2)

                # Check Early Departure
                if now_ist < early_cutoff:
                    daily.is_early_departure = True
                    daily.early_departure_minutes = round(
                        max(0.0, (shift_end_dt - now_ist).total_seconds() / 60.0), 1
                    )
                else:
                    daily.is_early_departure = False
                    daily.early_departure_minutes = 0.0

            if event_type == "CHECK_OUT":
                daily.last_check_out = now
                # Always replace: a photo-less checkout must not keep an earlier visit's exit photo.
                daily.check_out_image_url = snapshot_url
            elif snapshot_url and not daily.check_in_image_url:
                daily.check_in_image_url = snapshot_url

            if event_type == "CHECK_IN":
                # Re-entry later in the day: the previous visit's last photo must not
                # become this visit's checkout photo.
                self._reset_last_seen(daily, now, snapshot_url)
            elif event_type == "PRESENCE":
                self._set_last_seen(daily, now, snapshot_url)

            # Evaluate overall status
            if daily.total_work_hours >= 7.0:
                daily.status = "LATE" if daily.is_late else "PRESENT"
            elif daily.total_work_hours >= 4.0:
                daily.status = "HALF_DAY"
            else:
                daily.status = "LATE" if daily.is_late else "PRESENT"

            self.db.add(daily)

        self.db.commit()
        if log:
            self.db.refresh(log)
        if daily is not None:
            self.db.refresh(daily)
        return log, daily

    @staticmethod
    def _was_created_after(emp: Optional[Employee], target_date: date) -> bool:
        if emp is None or emp.created_at is None:
            return False
        created = ensure_tz_aware(emp.created_at)
        return created is not None and created.astimezone(IST).date() > target_date

    def get_daily_attendance(
        self,
        target_date: date,
        department: Optional[str] = None,
        status: Optional[str] = None,
    ) -> List[EmployeeDailyAttendance]:
        query = (
            self.db.query(EmployeeDailyAttendance)
            .join(Employee, EmployeeDailyAttendance.employee_id == Employee.id)
            .filter(EmployeeDailyAttendance.date == target_date)
        )
        if department:
            query = query.filter(Employee.department == department)
        if status:
            query = query.filter(EmployeeDailyAttendance.status == status)

        rows = query.order_by(Employee.employee_id.asc()).all()
        return [
            r for r in rows
            if not (r.status == "ABSENT" and self._was_created_after(r.employee, r.date))
        ]

    def get_daily_summary(
        self,
        target_date: date,
        department: Optional[str] = None,
        status: Optional[str] = None,
    ) -> List[EmployeeDailyAttendance]:
        return self.get_daily_attendance(target_date, department=department, status=status)

    def get_attendance_range(
        self,
        start_date: Optional[date] = None,
        end_date: Optional[date] = None,
        department: Optional[str] = None,
    ) -> List[EmployeeDailyAttendance]:
        """Fetch daily attendance rows across an inclusive date range."""
        query = (
            self.db.query(EmployeeDailyAttendance)
            .join(Employee, EmployeeDailyAttendance.employee_id == Employee.id)
        )
        if start_date:
            query = query.filter(EmployeeDailyAttendance.date >= start_date)
        if end_date:
            query = query.filter(EmployeeDailyAttendance.date <= end_date)
        if department:
            query = query.filter(Employee.department == department)

        rows = query.order_by(EmployeeDailyAttendance.date.desc(), Employee.employee_id.asc()).all()
        return [
            r for r in rows
            if not (r.status == "ABSENT" and self._was_created_after(r.employee, r.date))
        ]

    def get_employee_history(
        self,
        employee_uuid: uuid.UUID,
        start_date: Optional[date] = None,
        end_date: Optional[date] = None,
    ) -> List[EmployeeDailyAttendance]:
        query = self.db.query(EmployeeDailyAttendance).filter(
            EmployeeDailyAttendance.employee_id == employee_uuid
        )
        if start_date:
            query = query.filter(EmployeeDailyAttendance.date >= start_date)
        if end_date:
            query = query.filter(EmployeeDailyAttendance.date <= end_date)

        return query.order_by(EmployeeDailyAttendance.date.desc()).all()

    def get_employee_logs(
        self,
        employee_uuid: uuid.UUID,
        start_time: Optional[datetime] = None,
        end_time: Optional[datetime] = None,
        limit: int = 200,
    ) -> List[EmployeeAttendanceLog]:
        query = self.db.query(EmployeeAttendanceLog).filter(
            EmployeeAttendanceLog.employee_id == employee_uuid
        )
        if start_time:
            query = query.filter(EmployeeAttendanceLog.timestamp >= start_time)
        if end_time:
            query = query.filter(EmployeeAttendanceLog.timestamp <= end_time)

        return query.order_by(EmployeeAttendanceLog.timestamp.desc()).limit(limit).all()

    def get_day_segments(self, employee_uuid: uuid.UUID, target_date: date) -> List[dict]:
        """
        Pairs a day's CHECK_IN / CHECK_OUT logs into [{check_in, check_out}] segments.
        A check-in with no later check-out (or followed by another check-in) has check_out=None;
        a check-out with no open check-in has check_in=None. PRESENCE events are ignored.
        """
        window_start = datetime.combine(target_date, time.min, tzinfo=timezone.utc) - timedelta(days=1)
        window_end = window_start + timedelta(days=3)
        logs = (
            self.db.query(EmployeeAttendanceLog)
            .filter(
                EmployeeAttendanceLog.employee_id == employee_uuid,
                EmployeeAttendanceLog.timestamp >= window_start,
                EmployeeAttendanceLog.timestamp < window_end,
                EmployeeAttendanceLog.event_type.in_(["CHECK_IN", "CHECK_OUT"]),
            )
            .order_by(EmployeeAttendanceLog.timestamp.asc())
            .all()
        )

        segments: List[dict] = []
        open_seg: Optional[dict] = None
        for lg in logs:
            ts = ensure_tz_aware(lg.timestamp)
            if ts.astimezone(IST).date() != target_date:
                continue
            if lg.event_type == "CHECK_IN":
                # Back-to-back check-ins: the earlier visit never recorded an exit.
                open_seg = {
                    "check_in": ts,
                    "check_out": None,
                    "check_in_image_url": lg.snapshot_url,
                    "check_out_image_url": None,
                    "check_out_log_id": None,
                }
                segments.append(open_seg)
            elif open_seg is not None:
                open_seg["check_out"] = ts
                open_seg["check_out_image_url"] = lg.snapshot_url
                open_seg["check_out_log_id"] = lg.id
                open_seg = None
            else:
                segments.append({
                    "check_in": None,
                    "check_out": ts,
                    "check_in_image_url": None,
                    "check_out_image_url": lg.snapshot_url,
                    "check_out_log_id": lg.id,
                })
        return segments

    def mark_absences(self, target_date: date) -> int:
        """
        Creates ABSENT daily attendance records for all active employees
        who have not clocked in on the target_date. Idempotent.
        """
        active_employees = (
            self.db.query(Employee)
            .filter(Employee.is_active.is_(True))
            .all()
        )

        recorded_emp_ids = {
            r.employee_id
            for r in self.db.query(EmployeeDailyAttendance.employee_id)
            .filter(EmployeeDailyAttendance.date == target_date)
            .all()
        }

        absent_count = 0
        for emp in active_employees:
            if self._was_created_after(emp, target_date):
                continue
            if emp.id not in recorded_emp_ids:
                absent_record = EmployeeDailyAttendance(
                    employee_id=emp.id,
                    date=target_date,
                    first_check_in=None,
                    last_check_out=None,
                    total_work_hours=0.0,
                    is_late=False,
                    late_minutes=0.0,
                    is_early_departure=False,
                    early_departure_minutes=0.0,
                    status="ABSENT",
                )
                self.db.add(absent_record)
                absent_count += 1

        if absent_count > 0:
            self.db.commit()
            logger.info("Marked %d employees ABSENT for date %s", absent_count, target_date.isoformat())
        return absent_count

    def review_entry(
        self,
        employee_id: str,
        target_date: date,
        action: str,
        check_in_time: Optional[datetime] = None,
    ) -> EmployeeDailyAttendance:
        """
        Owner decision on an ENTRY_NOT_CAPTURED day.
        CONFIRM: records the check-in (default: first sighting time, with the first-seen photo) through
                 the normal CHECK_IN path, so lateness and segments are computed as for a line crossing.
        REJECT:  marks the day ABSENT; further sightings that day no longer re-flag it.
        """
        emp_obj = self._resolve_employee(employee_id)
        if not emp_obj:
            raise ValueError(f"Employee '{employee_id}' not found.")
        daily = self._get_daily(emp_obj.id, target_date)
        if not daily or daily.status != "ENTRY_NOT_CAPTURED":
            raise LookupError(f"No entry awaiting review for {employee_id} on {target_date.isoformat()}.")

        normalized = action.strip().upper()
        if normalized == "REJECT":
            daily.status = "ABSENT"
            daily.entry_review = "REJECTED"
            self.db.add(daily)
            self.db.commit()
            self.db.refresh(daily)
            return daily
        if normalized != "CONFIRM":
            raise ValueError(f"Invalid action '{action}'. Must be CONFIRM or REJECT.")

        first_seen = ensure_tz_aware(daily.first_seen_at)
        when = ensure_tz_aware(check_in_time) or first_seen
        if when is None:
            raise ValueError("No check-in time available to confirm.")
        if check_in_time is not None:
            # Owner-entered real entry time: same day, and not after they were already seen inside.
            if when.astimezone(IST).date() != target_date:
                raise ValueError("Check-in time must be on the attendance date.")
            if first_seen is not None and when > first_seen:
                raise ValueError("Check-in time can't be later than when the employee was first seen inside.")
        _, daily = self.record_attendance_event(
            employee=emp_obj,
            event_type="CHECK_IN",
            event_time=when,
            snapshot_url=daily.first_seen_image_url,
            debounce_seconds=0,
        )
        daily.entry_review = "CONFIRMED"
        self.db.add(daily)
        self.db.commit()
        self.db.refresh(daily)
        return daily

    def _sync_manual_checkout(
        self,
        emp_obj: Employee,
        daily: EmployeeDailyAttendance,
        target_date: date,
        new_out: Optional[datetime],
    ) -> None:
        """
        Makes the day's punch logs agree with an owner-edited check-out. The segments (and the
        punch state guard) are built from the logs, so editing only the daily row left the old
        camera CHECK_OUT, and its photo, in place: the dashboard kept showing that photo and a
        later Check Out press was treated as a repeat and ignored.

        Unchanged (same minute; the form only carries minutes) -> keep the camera checkout and photo.
        Cleared or moved -> drop the last visit's CHECK_OUT log and the checkout photo; a new time is
        logged as a photo-less manual CHECK_OUT.
        """
        segments = self.get_day_segments(emp_obj.id, target_date)
        last_seg = segments[-1] if segments else None
        logged_out = last_seg["check_out"] if last_seg else None

        unchanged = (
            (logged_out is None and new_out is None)
            or (
                logged_out is not None
                and new_out is not None
                and abs((ensure_tz_aware(logged_out) - new_out).total_seconds()) < 60
            )
        )
        if unchanged:
            if new_out is None and daily.check_out_image_url:
                # On duty: no checkout, so no checkout photo.
                old_img = daily.check_out_image_url
                daily.check_out_image_url = None
                self.db.flush()
                self._discard_unreferenced_snapshot(daily, old_img)
            return

        stale_photos = {daily.check_out_image_url}
        log_id = last_seg.get("check_out_log_id") if last_seg else None
        old_log = self.db.get(EmployeeAttendanceLog, log_id) if log_id is not None else None
        if old_log is not None:
            stale_photos.add(old_log.snapshot_url)
            self.db.delete(old_log)
        if new_out is not None:
            self.db.add(
                EmployeeAttendanceLog(
                    employee_id=emp_obj.id,
                    event_type="CHECK_OUT",
                    confidence=1.0,
                    timestamp=new_out,
                    snapshot_url=None,
                )
            )
        daily.check_out_image_url = None
        self.db.flush()
        for url in stale_photos - {None}:
            self._discard_unreferenced_snapshot(daily, url)

    def override_daily_attendance(
        self,
        employee_id: str,
        target_date: date,
        status: str,
        first_check_in: Optional[datetime] = None,
        last_check_out: Optional[datetime] = None,
    ) -> EmployeeDailyAttendance:
        """Manually overrides an employee's daily attendance status and timestamps."""
        emp_obj = self.db.query(Employee).filter(Employee.employee_id == employee_id).first()
        if not emp_obj:
            raise ValueError(f"Employee '{employee_id}' not found.")

        normalized_status = status.strip().upper()
        daily = (
            self.db.query(EmployeeDailyAttendance)
            .filter(
                EmployeeDailyAttendance.employee_id == emp_obj.id,
                EmployeeDailyAttendance.date == target_date,
            )
            .first()
        )
        if not daily:
            daily = EmployeeDailyAttendance(
                employee_id=emp_obj.id,
                date=target_date,
                status=normalized_status,
            )

        daily.status = normalized_status

        if normalized_status in ("ABSENT", "ON_LEAVE"):
            daily.first_check_in = None
            daily.last_check_out = None
            daily.check_in_image_url = None
            daily.check_out_image_url = None
            # A manual Absent / On Leave is a fresh start for the day (logs are cleared below), so a
            # later sighting can flag it again. Only the explicit Reject (review_entry) blocks re-flagging.
            daily.entry_review = None
            daily.first_seen_at = None
            daily.first_seen_image_url = None
            daily.total_work_hours = 0.0
            daily.is_late = False
            daily.late_minutes = 0.0
            daily.is_early_departure = False
            daily.early_departure_minutes = 0.0

            # Clear that day's punch/sighting logs so a subsequent camera check-in starts fresh
            window_start = datetime.combine(target_date, time.min, tzinfo=timezone.utc) - timedelta(days=1)
            window_end = window_start + timedelta(days=3)
            day_logs = (
                self.db.query(EmployeeAttendanceLog)
                .filter(
                    EmployeeAttendanceLog.employee_id == emp_obj.id,
                    EmployeeAttendanceLog.timestamp >= window_start,
                    EmployeeAttendanceLog.timestamp < window_end,
                )
                .all()
            )
            for lg in day_logs:
                ts = ensure_tz_aware(lg.timestamp)
                if ts and ts.astimezone(IST).date() == target_date:
                    self.db.delete(lg)
        else:
            if daily.first_seen_at is not None:
                daily.entry_review = "CONFIRMED"
            if first_check_in is not None:
                daily.first_check_in = ensure_tz_aware(first_check_in)
            new_out = ensure_tz_aware(last_check_out) if last_check_out is not None else None
            self._sync_manual_checkout(emp_obj, daily, target_date, new_out)
            daily.last_check_out = new_out
            daily.is_late = normalized_status == "LATE"

            first_in = ensure_tz_aware(daily.first_check_in)
            if not daily.is_late:
                daily.late_minutes = 0.0
            elif first_in:
                shift_start, _ = get_showroom_hours()
                local_in = first_in.astimezone(IST)
                shift_start_dt = datetime.combine(target_date, shift_start, tzinfo=IST)
                daily.late_minutes = round(max(0.0, (local_in - shift_start_dt).total_seconds() / 60.0), 1)
            last_out = ensure_tz_aware(daily.last_check_out)
            if first_in and last_out and last_out >= first_in:
                daily.total_work_hours = round((last_out - first_in).total_seconds() / 3600.0, 2)
            elif not first_in:
                daily.total_work_hours = 0.0

        self.db.add(daily)
        self.db.commit()
        self.db.refresh(daily)
        return daily

    def recompute_lateness(self, target_date: date) -> int:
        """Re-evaluates late status/minutes for every check-in on target_date against the current
        showroom opening time (called after the operating hours change). Returns rows updated."""
        opening, _ = get_showroom_hours()
        shift_start_dt = datetime.combine(target_date, opening, tzinfo=IST)
        rows = (
            self.db.query(EmployeeDailyAttendance, Employee)
            .join(Employee, Employee.id == EmployeeDailyAttendance.employee_id)
            .filter(EmployeeDailyAttendance.date == target_date)
            .all()
        )
        updated = 0
        for daily, emp in rows:
            first_in = ensure_tz_aware(daily.first_check_in)
            if first_in is None or daily.status not in ("PRESENT", "LATE"):
                continue
            grace = emp.late_grace_minutes if emp.late_grace_minutes is not None else 0
            local_in = first_in.astimezone(IST)
            is_late = local_in > shift_start_dt + timedelta(minutes=grace)
            daily.is_late = is_late
            daily.late_minutes = (
                round(max(0.0, (local_in - shift_start_dt).total_seconds() / 60.0), 1) if is_late else 0.0
            )
            daily.status = "LATE" if is_late else "PRESENT"
            updated += 1
        self.db.commit()
        return updated
