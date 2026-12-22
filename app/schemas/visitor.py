import re
from typing import Dict, List, Literal, Optional
from pydantic import BaseModel, Field, field_validator

# Sales result of a visit. "" in a request clears a recorded outcome.
VisitOutcome = Literal["Booked", "Follow-up", "Not interested"]

_PHONE_CHARS = re.compile(r"^\+?[0-9 ()\-.]+$")


def _clean_customer_name(v: Optional[str]) -> Optional[str]:
    """None keeps the stored name; '' (or blank) clears it."""
    if v is None:
        return None
    return " ".join(v.split())


def _clean_customer_phone(v: Optional[str]) -> Optional[str]:
    """None keeps the stored phone; '' (or blank) clears it. Stored as typed, trimmed."""
    if v is None:
        return None
    v = v.strip()
    if not v:
        return ""
    digits = sum(ch.isdigit() for ch in v)
    if not _PHONE_CHARS.match(v) or not 7 <= digits <= 15:
        raise ValueError("Enter a valid phone number (7 to 15 digits, optional leading +).")
    return v


class CustomerContactFields(BaseModel):
    """Optional customer contact typed by staff, so a tagged visit can be followed up as a lead."""
    customer_name: Optional[str] = Field(
        None, max_length=100, description="Customer name; omit to keep the stored value, '' to clear it"
    )
    customer_phone: Optional[str] = Field(
        None, max_length=20, description="Customer phone; omit to keep the stored value, '' to clear it"
    )

    @field_validator("customer_name")
    @classmethod
    def _name(cls, v: Optional[str]) -> Optional[str]:
        return _clean_customer_name(v)

    @field_validator("customer_phone")
    @classmethod
    def _phone(cls, v: Optional[str]) -> Optional[str]:
        return _clean_customer_phone(v)


class VisitLogEntry(BaseModel):
    entryTime: str
    exitTime: Optional[str] = None
    entryImage: Optional[str] = None
    exitImage: Optional[str] = None


class VisitorResponse(BaseModel):
    id: str
    visitorId: str
    avatarUrl: Optional[str] = None
    exitAvatarUrl: Optional[str] = None
    firstSeenTime: str
    lastSeenTime: Optional[str] = None
    exitTime: Optional[str] = None
    visitorType: str = "New"
    visitPurpose: Optional[str] = None
    visitOutcome: Optional[str] = None
    assignedSalesperson: Optional[str] = None
    durationMinutes: int = 1
    notes: str = ""  # system notes (appearance, tracker tokens, exit-match evidence)
    staffNotes: Optional[str] = None
    customerName: Optional[str] = None
    customerPhone: Optional[str] = None
    taggingStatus: str = "Untagged"
    date: str
    genderEstimated: Optional[str] = "Unspecified"
    ageGroupEstimated: Optional[str] = "26-35"
    zoneEntered: Optional[str] = "Main Showroom"
    confidenceScore: Optional[float] = None  # Entry re-ID score; None for brand-new visitors (nothing to match against)
    exitMatchConfidence: Optional[float] = None
    cameraSource: Optional[str] = "Entrance Camera"
    zoneDwell: Optional[Dict[str, str]] = None
    waitingSeconds: int = 0
    isWaiting: bool = False
    waitingBreach: bool = False
    waitingFormatted: Optional[str] = None
    visitLog: List[VisitLogEntry] = Field(default_factory=list)
    # ISO time of the most recent entry (the latest re-entry, else the first entry). The dashboard sorts on it.
    latestEntryAt: Optional[str] = None


class VisitorListResponse(BaseModel):
    visitors: List[VisitorResponse]
    total: int
    tagged_count: int
    untagged_count: int


class VisitorTagRequest(CustomerContactFields):
    # max_length mirrors the String(50) visit_purpose column (purposes are free-text, set in Settings)
    visit_purpose: str = Field(
        ..., min_length=1, max_length=50, description="E.g. Test Ride, Vehicle Enquiry, Booking, Service, etc."
    )
    assigned_salesperson: Optional[str] = Field(None, description="Assigned staff name")
    notes: Optional[str] = Field(
        None, max_length=500,
        description="Staff notes on the visit; omit to keep, '' to clear. System notes are never changed here.",
    )
    visit_outcome: Optional[VisitOutcome | Literal[""]] = Field(
        None, description="Booked / Follow-up / Not interested; omit to keep the current value, '' to clear it"
    )


class VisitorMergeRequest(BaseModel):
    merge_with: str = Field(..., description="Visitor ID of the other record that is the SAME person")


class VisitorMarkEmployeeRequest(BaseModel):
    employee_id: str = Field(..., description="Employee ID (e.g. EMP-102) this visitor record actually is")


class VisitorDetectRequest(BaseModel):
    face_image_base64: Optional[str] = Field(None, description="Base64 encoded JPEG crop of the face")
    face_embedding: Optional[List[float]] = Field(None, description="512-dim ArcFace embedding vector")
    body_embedding: Optional[List[float]] = Field(None, description="512-dim OSNet body ReID embedding vector")
    person_id: Optional[str] = Field(None, description="Persistent visitor ID if already resolved")
    camera_id: Optional[str] = None
    camera_name: Optional[str] = "Main Entrance"
    tracker_id: Optional[str] = None
    confidence: Optional[float] = 0.95
    zone: Optional[str] = "Main Showroom"
    appearance: Optional[str] = Field(None, description="Estimated clothing appearance e.g. Blue Top")
    zone_dwell: Optional[Dict[str, str]] = Field(None, description="Dwell times per detection zone")
    exit_time: Optional[str] = Field(None, description="Departure time formatted string")
    is_entrance: Optional[bool] = Field(None, description="Whether this camera is a store entrance camera")
    in_exit_area: Optional[bool] = Field(
        None, description="Seen on an exit camera or inside the drawn exit box: an employee match is never a check-in"
    )
    waiting_seconds: Optional[int] = Field(None, description="Accumulated unattended waiting time in seconds")
    is_waiting: Optional[bool] = Field(None, description="Whether visitor is currently waiting unattended")
    waiting_breach: Optional[bool] = Field(None, description="Whether waiting time exceeded cutoff (15 mins)")
    same_track_as_last_exit: Optional[bool] = Field(
        None,
        description="Edge: this entry is the same unbroken track that crossed out moments ago; resume the visitor "
                    "that exit was given to",
    )


class VisitorZoneUpdateRequest(BaseModel):
    person_id: Optional[str] = None
    tracker_id: Optional[str] = None
    camera_name: Optional[str] = Field(None, description="Edge camera that sent this update (tracker numbers are per camera)")
    current_zone: Optional[str] = None
    zone_dwell: Optional[Dict[str, str]] = None
    exit_time: Optional[str] = None
    notes_append: Optional[str] = None
    waiting_seconds: Optional[int] = None
    is_waiting: Optional[bool] = None
    waiting_breach: Optional[bool] = None
    face_image_base64: Optional[str] = Field(None, description="Optional Base64 encoded snapshot captured on SLA breach or zone update")
    exit_image_base64: Optional[str] = Field(None, description="Optional Base64 encoded snapshot captured when visitor departs through entrance")
    exit_extra_images_base64: Optional[List[str]] = Field(None, description="Optional additional Base64 snapshots from the exiting track for multi-frame verification")
    body_embedding: Optional[List[float]] = Field(None, description="Optional 512-dim OSNet body ReID embedding vector")
    exclude_person_id: Optional[str] = Field(None, description="Visitor the edge already ruled out for this exit (face contradiction); never attach the exit to it")
    same_track_as_entry: Optional[bool] = Field(None, description="Edge: the exiting track is the same unbroken track that crossed in (tracker numbers get reused after a reset, so a matching number alone is not proof). None from older edges")



class VisitorDetectResponse(BaseModel):
    status: str = Field(..., description="VISITOR_CREATED | VISITOR_REIDENTIFIED | EMPLOYEE_DETECTED")
    is_employee: bool = False
    employee_id: Optional[str] = None
    employee_name: Optional[str] = None
    person_id: Optional[str] = None
    is_new: bool = False
    visitor: Optional[VisitorResponse] = None
    message: str


class WalkInCreateRequest(CustomerContactFields):
    visit_purpose: Optional[str] = Field(None, max_length=50)
    visit_outcome: Optional[VisitOutcome] = None
    assigned_salesperson: Optional[str] = None
    notes: Optional[str] = Field(None, max_length=500, description="Staff notes typed at reception")
    zone_entered: Optional[str] = "Main Showroom"
    visitor_type: Optional[str] = "New"

