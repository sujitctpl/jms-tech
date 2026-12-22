"""Automated daily showroom report generator and closing-hour scheduler.

Generates three files per day under `exports/YYYY-MM-DD/`:
- Showroom_Visitors_YYYY-MM-DD.xlsx  (with embedded entry/exit photos)
- Showroom_Attendance_YYYY-MM-DD.csv
- Showroom_Summary_YYYY-MM-DD.csv
"""
import csv
import io
import os
import re
import statistics
import threading
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from openpyxl import Workbook
from openpyxl.drawing.image import Image as XLImage
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from PIL import Image as PILImage

from app.core.logging import logger
from app.core.showroom_hours import get_showroom_hours
from app.db.session import SessionLocal
from app.services.employee_service import EmployeeService
from app.services.visitor_service import VisitorService

IST = timezone(timedelta(hours=5, minutes=30))
EXPORTS_DIR = Path("exports")
BUFFER_MINUTES_AFTER_CLOSE = 5


def _sanitize_csv_cell(value: Any) -> str:
    if value is None:
        return ""
    s = str(value)
    if s.startswith(("=", "+", "@", "\t", "\r")):
        return f"'{s}"
    if s.startswith("-") and not re.match(r"^-\d+(\.\d+)?$", s):
        return f"'{s}"
    return s


def _write_csv(path: Path, headers: List[str], rows: List[List[Any]]) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(headers)
        for row in rows:
            writer.writerow([_sanitize_csv_cell(c) for c in row])
    os.replace(tmp, path)


def _resolve_local_image(url_or_path: Optional[str]) -> Optional[Path]:
    """Map `/static/uploads/...` or `http://.../static/uploads/...` to a local Path if it exists."""
    if not url_or_path:
        return None
    marker = "/static/"
    rel = url_or_path
    if marker in url_or_path:
        rel = "static/" + url_or_path.split(marker, 1)[1]
    rel = rel.split("?", 1)[0].lstrip("/")
    p = Path(rel)
    return p if p.is_file() else None


def _load_xl_image(path: Optional[Path], size: int = 72) -> Optional[XLImage]:
    if not path:
        return None
    try:
        with PILImage.open(path) as im:
            rgb = im.convert("RGB")
            rgb.thumbnail((180, 180))
            buf = io.BytesIO()
            rgb.save(buf, format="JPEG", quality=85)
            buf.seek(0)
        xl_img = XLImage(buf)
        xl_img.width = size
        xl_img.height = size
        return xl_img
    except Exception as e:
        logger.debug("Could not embed image %s: %s", path, e)
        return None


def _fmt_ist_time(dt: Optional[datetime], fallback: str) -> str:
    if not dt:
        return fallback
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(IST).strftime("%I:%M %p")


def _export_visitors_xlsx(path: Path, visitors: List[Any]) -> None:
    wb = Workbook()
    ws = wb.active
    ws.title = "Visitors"
    ws.views.sheetView[0].showGridLines = True
    ws.freeze_panes = "A2"

    columns = [
        ("Visitor ID", 18),
        ("Entry Photo", 13),
        ("Exit Photo", 13),
        ("Date", 13),
        ("First Seen Time", 15),
        ("Last Seen Time", 15),
        ("Exit Time", 14),
        ("Visit Purpose", 18),
        ("Outcome", 14),
        ("Assigned Salesperson", 20),
        ("Customer Name", 20),
        ("Customer Phone", 16),
        ("Duration (Mins)", 15),
        ("Wait Time", 13),
        ("Waiting SLA Status", 20),
        ("Tagging Status", 15),
        ("Zone", 18),
        ("Staff Notes", 28),
        ("System Notes", 28),
    ]

    header_font = Font(bold=True, color="FFFFFF", size=10)
    header_fill = PatternFill(start_color="1E40AF", end_color="1E40AF", fill_type="solid")
    header_align = Alignment(vertical="center", horizontal="left")

    ws.row_dimensions[1].height = 24
    for col_idx, (title, width) in enumerate(columns, start=1):
        cell = ws.cell(row=1, column=col_idx, value=title)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = header_align
        ws.column_dimensions[get_column_letter(col_idx)].width = width

    ws.auto_filter.ref = f"A1:{get_column_letter(len(columns))}1"

    body_align = Alignment(vertical="center", wrap_text=True)

    for idx, v in enumerate(visitors, start=2):
        entry_path = _resolve_local_image(getattr(v, "avatarUrl", None))
        exit_path = _resolve_local_image(getattr(v, "exitAvatarUrl", None))
        entry_img = _load_xl_image(entry_path)
        exit_img = _load_xl_image(exit_path)

        sla_status = (
            "SLA Breach"
            if getattr(v, "waitingBreach", False)
            else ("Currently Waiting" if getattr(v, "isWaiting", False) else "Attended")
        )
        row_values = [
            v.visitorId,
            "" if entry_img else ("Unavailable" if getattr(v, "avatarUrl", None) else ""),
            "" if exit_img else ("Unavailable" if getattr(v, "exitAvatarUrl", None) else ""),
            v.date,
            v.firstSeenTime,
            v.lastSeenTime or "In Showroom",
            v.exitTime or "Active",
            v.visitPurpose or "Untagged",
            v.visitOutcome or "",
            v.assignedSalesperson or "Unassigned",
            v.customerName or "",
            v.customerPhone or "",
            v.durationMinutes,
            v.waitingFormatted or f"{getattr(v, 'waitingSeconds', 0)}s",
            sla_status,
            v.taggingStatus,
            v.zoneEntered or "Showroom Floor",
            v.staffNotes or "",
            v.notes or "",
        ]

        for col_idx, val in enumerate(row_values, start=1):
            c = ws.cell(row=idx, column=col_idx, value=_sanitize_csv_cell(val) if isinstance(val, str) else val)
            c.alignment = body_align

        ws.row_dimensions[idx].height = 64 if (entry_img or exit_img) else 20

        if entry_img:
            ws.add_image(entry_img, f"B{idx}")
        if exit_img:
            ws.add_image(exit_img, f"C{idx}")

    tmp = path.with_suffix(".xlsx.tmp")
    wb.save(tmp)
    os.replace(tmp, path)


def generate_daily_reports(report_date: Optional[date] = None) -> Dict[str, Any]:
    """Generate Visitors (.xlsx), Attendance (.csv), and Summary (.csv) for `report_date` (IST)."""
    target_date = report_date or datetime.now(IST).date()
    date_str = target_date.isoformat()
    out_dir = EXPORTS_DIR / date_str
    out_dir.mkdir(parents=True, exist_ok=True)

    db = SessionLocal()
    try:
        vis_resp = VisitorService(db).list_visitors(date_from=target_date, date_to=target_date)
        visitors = vis_resp.visitors
        att_resp = EmployeeService(db).get_daily_report(report_date=target_date, auto_mark_absent=True)
        att_records = att_resp.records
    finally:
        db.close()

    visitors_path = out_dir / f"Showroom_Visitors_{date_str}.xlsx"
    attendance_path = out_dir / f"Showroom_Attendance_{date_str}.csv"
    summary_path = out_dir / f"Showroom_Summary_{date_str}.csv"

    _export_visitors_xlsx(visitors_path, visitors)

    att_headers = [
        "Employee ID",
        "Name",
        "Role",
        "Department",
        "Date",
        "Check-in Time",
        "Check-out Time",
        "Status",
        "Late (Mins)",
        "Work Hours",
    ]
    att_rows = [
        [
            r.employee_id,
            r.name,
            r.designation,
            r.department,
            r.date.isoformat(),
            _fmt_ist_time(r.first_check_in, "N/A"),
            _fmt_ist_time(r.last_check_out, "On Duty"),
            r.status,
            round(r.late_minutes or 0),
            round(r.total_work_hours or 0.0, 2),
        ]
        for r in att_records
    ]
    _write_csv(attendance_path, att_headers, att_rows)

    durations = [v.durationMinutes for v in visitors if v.exitTime]
    avg_dur = round(sum(durations) / len(durations)) if durations else 0
    med_dur = round(statistics.median(durations)) if durations else 0
    breaches = sum(1 for v in visitors if getattr(v, "waitingBreach", False))
    booked = sum(1 for v in visitors if (v.visitOutcome or "").lower() == "booked")

    sum_headers = ["Metric", "Value", "Context"]
    sum_rows = [
        ["Report date (IST)", date_str, "Automated closing-hour summary"],
        ["Total visitors", len(visitors), "Counted at entry line, staff excluded"],
        ["Tagged visits", vis_resp.tagged_count, f"{vis_resp.untagged_count} untagged"],
        ["Booked visits", booked, "Same-visit bookings"],
        ["Average visit (min)", avg_dur, "Completed visits"],
        ["Median visit (min)", med_dur, "Completed visits"],
        ["Waiting SLA breaches", breaches, "Visitors exceeding SLA cutoff"],
        ["Staff present", att_resp.present_count + att_resp.late_count, f"of {att_resp.total_employees} employees"],
        ["Staff late", att_resp.late_count, "Checked in after opening time"],
        ["Staff absent", att_resp.absent_count, "No punch recorded"],
    ]
    _write_csv(summary_path, sum_headers, sum_rows)

    logger.info(
        "Generated daily closing reports for %s (%d visitors, %d attendance records) -> %s",
        date_str,
        len(visitors),
        len(att_records),
        out_dir,
    )
    return {
        "date": date_str,
        "visitors_count": len(visitors),
        "attendance_count": len(att_records),
        "directory": str(out_dir),
    }


def list_archived_reports() -> List[Dict[str, Any]]:
    """Return archived daily report folders sorted newest-first."""
    if not EXPORTS_DIR.is_dir():
        return []
    archives: List[Dict[str, Any]] = []
    for entry in sorted(EXPORTS_DIR.iterdir(), key=lambda p: p.name, reverse=True):
        if not entry.is_dir() or not re.match(r"^\d{4}-\d{2}-\d{2}$", entry.name):
            continue
        files = []
        for f in sorted(entry.iterdir(), key=lambda p: p.name):
            if f.is_file() and f.suffix.lower() in {".xlsx", ".csv"}:
                kind = "visitors" if f.name.startswith("Showroom_Visitors_") else (
                    "attendance" if f.name.startswith("Showroom_Attendance_") else "summary"
                )
                files.append({
                    "name": f.name,
                    "kind": kind,
                    "size_bytes": f.stat().st_size,
                    "download_url": f"/api/v1/reports/archives/{entry.name}/{f.name}",
                })
        if files:
            archives.append({"date": entry.name, "files": files})
    return archives


class DailyReportScheduler:
    """Background daemon that generates daily reports once per day after showroom closing time (IST)."""

    def __init__(self, check_interval_seconds: int = 60):
        self.check_interval_seconds = check_interval_seconds
        self.stop_event = threading.Event()
        self.thread: Optional[threading.Thread] = None
        self._last_generated_date: Optional[date] = None

    def start(self) -> None:
        if self.thread is not None and self.thread.is_alive():
            return
        self.stop_event.clear()
        self.thread = threading.Thread(target=self._run_loop, daemon=True, name="DailyReportScheduler")
        self.thread.start()
        logger.info("DailyReportScheduler started (checks every %ds).", self.check_interval_seconds)

    def stop(self) -> None:
        if self.thread:
            self.stop_event.set()
            self.thread.join(timeout=2.0)
            logger.info("DailyReportScheduler stopped.")

    def _run_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                now_ist = datetime.now(IST)
                today = now_ist.date()
                if self._last_generated_date != today:
                    _, closing = get_showroom_hours()
                    trigger_dt = datetime.combine(today, closing, tzinfo=IST) + timedelta(
                        minutes=BUFFER_MINUTES_AFTER_CLOSE
                    )
                    expected_file = EXPORTS_DIR / today.isoformat() / f"Showroom_Visitors_{today.isoformat()}.xlsx"
                    if expected_file.is_file():
                        self._last_generated_date = today
                    elif now_ist >= trigger_dt:
                        generate_daily_reports(today)
                        self._last_generated_date = today
            except Exception as e:
                logger.error("Error in DailyReportScheduler: %s", str(e), exc_info=True)

            if self.stop_event.wait(self.check_interval_seconds):
                break


daily_report_scheduler = DailyReportScheduler()
