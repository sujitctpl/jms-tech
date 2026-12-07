from typing import Optional

from fastapi import APIRouter, HTTPException, status
from pydantic import ValidationError

from app.core.logging import logger
from app.core.tagging_config import get_tagging_config, save_tagging_config
from app.schemas.settings import VisitorTaggingConfig

router = APIRouter(prefix="/api/v1/settings", tags=["Dashboard Settings"])


@router.get(
    "/tagging",
    response_model=Optional[VisitorTaggingConfig],
    summary="Visitor tagging configuration (null until saved once; the dashboard then uses its default preset)",
)
def read_tagging_config() -> Optional[VisitorTaggingConfig]:
    data = get_tagging_config()
    if data is None:
        return None
    try:
        return VisitorTaggingConfig.model_validate(data)
    except ValidationError as e:
        logger.warning("Ignoring invalid tagging_config.json: %s", e)
        return None


@router.put(
    "/tagging",
    response_model=VisitorTaggingConfig,
    summary="Save the visitor tagging configuration shared by every dashboard",
)
def write_tagging_config(payload: VisitorTaggingConfig) -> VisitorTaggingConfig:
    try:
        save_tagging_config(payload.model_dump())
    except OSError as e:
        logger.error("Failed to write tagging config: %s", e)
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Failed to save tagging config.")
    return payload
