"""Background 15 s biometric reload: the DB work runs off the main loop, and the stores are
swapped whole so a search never sees a half-rebuilt gallery."""
import time

import numpy as np

from app.repositories.employee_repo import EmployeeRepository
from app.vision.vector_store import PgVectorStoreManager
from local_detector import BiometricIndexReloader


def _wait_for_result(reloader: BiometricIndexReloader, timeout: float = 3.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        result = reloader.take_result()
        if result is not None:
            return result
        time.sleep(0.02)
    return None


def test_build_gallery_matches_rebuild_from_records():
    rng = np.random.default_rng(0)
    records = [("EMP-1", rng.normal(size=512)), ("EMP-1", rng.normal(size=512)), ("EMP-2", rng.normal(size=512))]

    rebuilt = PgVectorStoreManager(db=None)
    rebuilt.rebuild_from_records(records)

    swapped = PgVectorStoreManager(db=None)
    swapped.add("STALE", rng.normal(size=512))
    swapped.swap_gallery(PgVectorStoreManager.build_gallery(records))

    assert swapped.get_embedding("STALE") is None
    assert swapped.ntotal == rebuilt.ntotal == 3
    for eid in ("EMP-1", "EMP-2"):
        assert len(swapped._in_memory_vectors[eid]) == len(rebuilt._in_memory_vectors[eid])
        for a, b in zip(swapped._in_memory_vectors[eid], rebuilt._in_memory_vectors[eid]):
            assert np.allclose(a, b)
            assert abs(float(np.linalg.norm(a)) - 1.0) < 1e-5


def test_reloader_loads_employees_on_background_thread(db_session):
    emb = np.random.default_rng(1).normal(size=512).astype(np.float32)
    EmployeeRepository(db_session).create(employee_id="EMP-RELOAD-1", name="Reload Tester", embedding=emb)

    reloader = BiometricIndexReloader(session_factory=lambda: db_session, interval_s=0.05)
    try:
        result = _wait_for_result(reloader)
    finally:
        reloader.stop()

    assert result is not None, "background reload produced no result"
    assert result["employee_names"].get("EMP-RELOAD-1") == "Reload Tester"
    assert "EMP-RELOAD-1" in result["employee_gallery"]
    assert result["employee_count"] >= 1
    assert isinstance(result["visitor_gallery"], dict)
    assert result["load_ms"] >= 0.0
    # Taking a result consumes it; nothing is applied twice
    assert reloader.take_result() is None


def test_reloader_survives_db_errors(capsys):
    calls = {"n": 0}

    def broken_factory():
        calls["n"] += 1
        raise RuntimeError("db down")

    reloader = BiometricIndexReloader(session_factory=broken_factory, interval_s=0.02)
    try:
        deadline = time.time() + 2.0
        while calls["n"] < 3 and time.time() < deadline:
            time.sleep(0.02)
        assert reloader.thread.is_alive()
        assert reloader.take_result() is None
    finally:
        reloader.stop()

    assert calls["n"] >= 3
    # The same failure is reported once, not every cycle
    assert capsys.readouterr().out.count("Background biometric reload failed") == 1
