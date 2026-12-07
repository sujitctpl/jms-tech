from typing import List, Optional

from pydantic import BaseModel, Field, field_validator, model_validator


class VisitPurposeOption(BaseModel):
    id: str = Field(..., min_length=1, max_length=80)
    # Same 50-char ceiling as the person_identities.visit_purpose column the label is stored in.
    label: str = Field(..., min_length=1, max_length=50)
    color: str = Field(..., pattern=r"^#[0-9a-fA-F]{6}$")
    isActive: bool = True
    # Counts toward walk-in to booking conversion (a sales prospect). None = not set yet; the dashboard
    # then treats Service / Spare Parts / Delivery style purposes as after-sales and the rest as sales.
    isSales: Optional[bool] = None

    @field_validator("label")
    @classmethod
    def _strip_label(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Purpose label must not be blank.")
        return v


class StoreProfile(BaseModel):
    """A user-defined store type with its own visit-purpose categories."""

    id: str = Field(..., min_length=1, max_length=80)
    name: str = Field(..., min_length=1, max_length=60)
    purposes: List[VisitPurposeOption] = Field(default_factory=list, max_length=50)

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Store name must not be blank.")
        return v


class VisitorTaggingConfig(BaseModel):
    """Visit-purpose categories and tag-form labels, edited in dashboard Settings > Visitor Tagging."""

    # Id of the active store profile. Older saves used fixed ids such as "automobile".
    presetId: str = Field(..., min_length=1, max_length=80)
    # Store types the user created; `purposes` mirrors the active one.
    storeProfiles: List[StoreProfile] = Field(default_factory=list, max_length=30)
    purposes: List[VisitPurposeOption] = Field(..., min_length=1, max_length=50)
    staffFieldLabel: str = Field(..., min_length=1, max_length=80)
    notesFieldLabel: str = Field(..., min_length=1, max_length=80)
    notesPlaceholder: str = Field(..., max_length=200)
    requireManualPurpose: bool = True

    @model_validator(mode="after")
    def _check_purposes(self) -> "VisitorTaggingConfig":
        if not any(p.isActive for p in self.purposes):
            raise ValueError("At least one visit purpose must be active.")
        seen = set()
        for p in self.purposes:
            key = p.label.lower()
            if key in seen:
                raise ValueError(f"Duplicate visit purpose '{p.label}'.")
            seen.add(key)
        names = set()
        for profile in self.storeProfiles:
            key = profile.name.lower()
            if key in names:
                raise ValueError(f"Duplicate store type '{profile.name}'.")
            names.add(key)
        return self
