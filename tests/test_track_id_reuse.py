"""Tracker numbers are reused after a tracker reset: a forgotten track must not keep its visitor link.

2026-12-07 18:54: VIS-2026-1075 registered on tracker #24 at 15:53. Hours later a different person got #24
and the edge still mapped #24 -> VIS-2026-1075, so her exit departed him at a 45% match.
"""
from app.vision.identity_tracker import IdentityRecoveryManager


def test_forget_track_drops_identity_link():
    mgr = IdentityRecoveryManager(embedder=object(), vector_store=object())
    mgr.associate_identity("24", "VIS-2026-1075")
    mgr.associate_identity("35", "VIS-2026-1075")
    mgr.counted_tracks.add("24")

    mgr.forget_track("24")

    assert mgr.get_person_id("24") is None
    assert "24" not in mgr.counted_tracks
    assert mgr.person_to_tracks["VIS-2026-1075"] == {"35"}
    assert mgr.get_person_id("35") == "VIS-2026-1075"

    mgr.forget_track("35")
    assert "VIS-2026-1075" not in mgr.person_to_tracks
    mgr.forget_track("999")  # unknown track: no error
