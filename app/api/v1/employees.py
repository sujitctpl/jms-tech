from datetime import date, datetime
from typing import Any, List, Optional
from fastapi import APIRouter, Body, Depends, File, HTTPException, Query, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session
from app.db.session import get_db
from app.schemas.employee import (
    AttendanceEntryReviewRequest,
    AttendanceOverrideRequest,
    AttendancePunchRequest,
    AttendancePunchResponse,
    DailyAttendanceItem,
    DailyAttendanceReportResponse,
    EmployeeCreate,
    EmployeeResponse,
    EmployeeUpdate,
    FaceEnrollmentRequest,
    ShowroomHours,
)
from app.repositories.employee_attendance_repo import IST
from app.services.employee_service import EmployeeService

router = APIRouter(tags=["Employee Management & Attendance"])


@router.post(
    "/api/v1/employees",
    response_model=EmployeeResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Register a new showroom employee",
)
def register_employee(
    employee_in: EmployeeCreate,
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.register_employee(employee_in)


@router.get(
    "/api/v1/employees",
    response_model=List[EmployeeResponse],
    summary="List registered employees",
)
def list_employees(
    department: Optional[str] = Query(None, description="Filter by department"),
    is_active: Optional[bool] = Query(None, description="Filter by active status"),
    skip: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=500),
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.list_employees(department=department, is_active=is_active, skip=skip, limit=limit)


@router.get(
    "/api/v1/employees/{employee_id}",
    response_model=EmployeeResponse,
    summary="Get employee profile",
)
def get_employee(
    employee_id: str,
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.get_employee(employee_id)


@router.patch(
    "/api/v1/employees/{employee_id}",
    response_model=EmployeeResponse,
    summary="Update employee profile or active status",
)
def update_employee(
    employee_id: str,
    employee_in: EmployeeUpdate,
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.update_employee(employee_id, employee_in)


@router.post(
    "/api/v1/employees/{employee_id}/face",
    response_model=EmployeeResponse,
    summary="Enroll or update employee biometric face embedding via Base64 or vector",
)
def enroll_employee_face(
    employee_id: str,
    req: FaceEnrollmentRequest = Body(...),
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    emb = req.embedding_vector if req.embedding_vector is not None else req.embedding
    return service.enroll_face(
        employee_id=employee_id,
        face_image_base64=req.face_image_base64,
        face_images_base64=req.face_images_base64,
        embedding_vector=emb,
        append=req.append,
    )


@router.post(
    "/api/v1/employees/{employee_id}/face/upload",
    response_model=EmployeeResponse,
    summary="Enroll employee face by uploading one or more photo files (JPG/PNG). The 1st photo is kept as profile picture.",
)
async def upload_employee_face_image(
    employee_id: str,
    files: Optional[List[UploadFile]] = File(None, description="One or more employee portrait images"),
    file: Optional[UploadFile] = File(None, description="Single employee portrait image (legacy support)"),
    append: bool = Query(False, description="If True, append photos to existing gallery instead of replacing"),
    set_as_profile: bool = Query(False, description="Set 1st uploaded photo as primary profile picture"),
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    upload_list: List[UploadFile] = []
    if files:
        upload_list.extend([f for f in files if f and f.filename])
    if file and file.filename:
        upload_list.append(file)

    if not upload_list:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one valid image file must be uploaded.",
        )

    contents_list = [await f.read() for f in upload_list]
    # Face detection + ArcFace take seconds: run them on a worker thread so the event loop keeps
    # answering the edge detectors (exits time out otherwise) while photos are enrolled.
    return await run_in_threadpool(
        service.enroll_faces_from_bytes,
        employee_id=employee_id,
        images_bytes=contents_list,
        append=append,
        set_as_primary=set_as_profile,
    )


@router.post(
    "/api/v1/employees/{employee_id}/photos",
    response_model=EmployeeResponse,
    summary="Add more photos of an employee after registration to strengthen multi-angle biometric recognition",
)
async def add_employee_photos(
    employee_id: str,
    files: Optional[List[UploadFile]] = File(None, description="One or more employee portrait images to add"),
    file: Optional[UploadFile] = File(None, description="Single employee portrait image to add"),
    set_as_profile: bool = Query(False, description="Set 1st uploaded photo as new primary profile picture"),
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    upload_list: List[UploadFile] = []
    if files:
        upload_list.extend([f for f in files if f and f.filename])
    if file and file.filename:
        upload_list.append(file)

    if not upload_list:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one valid image file must be uploaded.",
        )

    contents_list = [await f.read() for f in upload_list]
    return await run_in_threadpool(
        service.add_photos_from_bytes,
        employee_id=employee_id,
        images_bytes=contents_list,
        set_as_primary=set_as_profile,
    )


@router.post(
    "/api/v1/attendance/punch",
    response_model=AttendancePunchResponse,
    status_code=status.HTTP_200_OK,
    summary="Record employee check-in or check-out",
)
def record_attendance_punch(
    punch: AttendancePunchRequest,
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.record_punch(punch)


@router.get(
    "/api/v1/attendance/daily",
    response_model=DailyAttendanceReportResponse,
    summary="Get daily showroom employee attendance report",
)
def get_daily_attendance_report(
    attendance_date: Optional[date] = Query(None, description="Report date (defaults to today)"),
    start_date: Optional[date] = Query(None, description="Inclusive start date for range queries"),
    end_date: Optional[date] = Query(None, description="Inclusive end date for range queries"),
    department: Optional[str] = Query(None, description="Filter by department"),
    auto_mark_absent: bool = Query(True, description="Automatically mark absent for employees with no punch"),
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    if start_date is not None or end_date is not None:
        if start_date is not None and end_date is not None and start_date == end_date:
            return service.get_daily_report(
                report_date=start_date,
                department=department,
                auto_mark_absent=auto_mark_absent,
            )
        return service.get_attendance_range_report(
            start_date=start_date,
            end_date=end_date,
            department=department,
        )
    target_date = attendance_date or datetime.now(IST).date()
    return service.get_daily_report(
        report_date=target_date,
        department=department,
        auto_mark_absent=auto_mark_absent,
    )


@router.post(
    "/api/v1/attendance/override",
    response_model=DailyAttendanceItem,
    status_code=status.HTTP_200_OK,
    summary="Manually override employee daily attendance status and timestamps",
)
def override_daily_attendance(
    payload: AttendanceOverrideRequest,
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.override_attendance(payload)


@router.get(
    "/api/v1/showroom/hours",
    response_model=ShowroomHours,
    summary="Showroom operating hours (also every employee's shift)",
)
def get_showroom_hours() -> Any:
    return EmployeeService.get_showroom_hours()


@router.put(
    "/api/v1/showroom/hours",
    response_model=ShowroomHours,
    summary="Save showroom operating hours and re-evaluate today's late arrivals against the new opening time",
)
def set_showroom_hours(
    payload: ShowroomHours,
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.set_showroom_hours(payload)


@router.post(
    "/api/v1/attendance/review-entry",
    response_model=DailyAttendanceItem,
    status_code=status.HTTP_200_OK,
    summary="Confirm or reject a day where the employee was seen inside without an entry-line crossing",
)
def review_attendance_entry(
    payload: AttendanceEntryReviewRequest,
    db: Session = Depends(get_db),
) -> Any:
    service = EmployeeService(db)
    return service.review_entry(payload)
