import os
from contextlib import asynccontextmanager
from typing import AsyncGenerator, Dict
from fastapi import FastAPI, Request, status
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from app.api.routes import HEALTH
from app.api.v1 import analytics, cameras, employees, identity, departments, settings as settings_api, visitors
from app.core.config import settings
from app.core.logging import logger, setup_logging
from app.db.base import Base
from app.db.session import SessionLocal, engine
from app.repositories.employee_repo import EmployeeRepository
from app.repositories.department_repo import DepartmentRepository
from app.services.employee_service import global_employee_recognizer
from app.services.retention_service import retention_scheduler
from app.services.exit_recheck_service import exit_recheck_scheduler
from app.workers.video_worker import worker_manager


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    """Manages application startup and shutdown lifecycle."""
    setup_logging()
    logger.info("Initializing %s...", settings.APP_NAME)

    # Ensure database tables exist (departments, etc.)
    try:
        Base.metadata.create_all(bind=engine)
        # Ensure new attendance snapshot columns exist on pre-existing tables
        from sqlalchemy import inspect, text
        insp = inspect(engine)
        alter_stmts = []
        if insp.has_table("employee_attendance_logs"):
            cols = {c["name"] for c in insp.get_columns("employee_attendance_logs")}
            if "snapshot_url" not in cols:
                alter_stmts.append("ALTER TABLE employee_attendance_logs ADD COLUMN snapshot_url VARCHAR(500)")
        if insp.has_table("employee_daily_attendance"):
            cols = {c["name"] for c in insp.get_columns("employee_daily_attendance")}
            if "check_in_image_url" not in cols:
                alter_stmts.append("ALTER TABLE employee_daily_attendance ADD COLUMN check_in_image_url VARCHAR(500)")
            if "check_out_image_url" not in cols:
                alter_stmts.append("ALTER TABLE employee_daily_attendance ADD COLUMN check_out_image_url VARCHAR(500)")
            if "first_seen_at" not in cols:
                ts_type = "TIMESTAMP WITH TIME ZONE" if engine.dialect.name == "postgresql" else "DATETIME"
                alter_stmts.append(f"ALTER TABLE employee_daily_attendance ADD COLUMN first_seen_at {ts_type}")
            if "first_seen_image_url" not in cols:
                alter_stmts.append("ALTER TABLE employee_daily_attendance ADD COLUMN first_seen_image_url VARCHAR(500)")
            if "entry_review" not in cols:
                alter_stmts.append("ALTER TABLE employee_daily_attendance ADD COLUMN entry_review VARCHAR(20)")
        if alter_stmts:
            with engine.begin() as conn:
                for stmt in alter_stmts:
                    conn.execute(text(stmt))
        db = SessionLocal()
        dept_repo = DepartmentRepository(db)
        dept_repo.seed_defaults_if_empty()
        db.close()
    except Exception as e:
        logger.warning("Could not auto-create/seed tables on startup: %s", str(e))

    # Load active registered employee face embeddings into vector store cache
    try:
        db = SessionLocal()
        emp_repo = EmployeeRepository(db)
        active_embs = emp_repo.get_all_active_embeddings()
        global_employee_recognizer.load_active_employees(active_embs)
        logger.info("Loaded %d active employee face embeddings into Employee vector store cache.", len(active_embs))
        db.close()
    except Exception as e:
        logger.warning("Could not pre-load employee face embeddings on startup: %s", str(e))

    if settings.APP_ENV != "testing" and settings.RETENTION_AUTO_CLEANUP_ENABLED:
        retention_scheduler.start()
    if settings.APP_ENV != "testing" and settings.EXIT_DELAYED_RECHECK_ENABLED:
        exit_recheck_scheduler.start()
    yield
    logger.info("Shutting down %s. Terminating all background video workers...", settings.APP_NAME)
    retention_scheduler.stop()
    exit_recheck_scheduler.stop()
    worker_manager.stop_all()


from fastapi.middleware.cors import CORSMiddleware

app = FastAPI(
    title=settings.APP_NAME,
    version="1.0.0",
    description="Phase 1: AI-Based Visitor Detection and Entry Counting for Showrooms",
    lifespan=lifespan,
)

# Enable CORS for dashboard local development and cross-origin access
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Mount static files directory for profile pictures and media assets (with zero-cache headers)
os.makedirs("static/uploads/employees", exist_ok=True)
os.makedirs("static/uploads/employee_attendance", exist_ok=True)
os.makedirs("static/uploads/visitors", exist_ok=True)


class NoCacheStaticFiles(StaticFiles):
    """StaticFiles provider with strict no-cache headers for live AI snapshot feeds."""
    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        return response


app.mount("/static", NoCacheStaticFiles(directory="static"), name="static")

# Centralized health check endpoint (using path constant from routes.py)
@app.get(HEALTH, tags=["Health"], summary="Check whether the API is running")
def health_check() -> Dict[str, str]:
    """Check whether the API is running."""
    return {"status": "ok", "service": "Showroom Visitor Intelligence - Phase 1"}


# Register Feature API Routers
app.include_router(cameras.router)
app.include_router(analytics.router)
app.include_router(identity.router)
app.include_router(employees.router)
app.include_router(departments.router)
app.include_router(visitors.router)
app.include_router(settings_api.router)


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    """Fallback exception handler ensuring consistent error responses."""
    logger.error("Unhandled server exception: %s", str(exc), exc_info=True)
    return JSONResponse(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        content={"detail": "An internal server error occurred. Please check server logs."},
    )
