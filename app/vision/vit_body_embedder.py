import os
import threading
from typing import Optional, Tuple
import cv2
import numpy as np

from app.core.config import settings
from app.core.logging import logger
from app.vision.body_embedder import BodyEmbedder


def _ensure_cuda_dlls() -> None:
    """Ensures PyTorch CUDA/cuDNN DLLs are discoverable by ONNX Runtime on Windows."""
    if os.name == "nt":
        try:
            import torch
            torch_lib = os.path.join(os.path.dirname(torch.__file__), "lib")
            if os.path.exists(torch_lib):
                if hasattr(os, "add_dll_directory"):
                    os.add_dll_directory(torch_lib)
                os.environ["PATH"] = torch_lib + os.pathsep + os.environ.get("PATH", "")
        except Exception:
            pass


_ensure_cuda_dlls()

try:
    import onnxruntime as ort
except ImportError:
    ort = None


# Standard CLIP normalization vs ImageNet normalization
_NORM_PRESETS = {
    "clip": (
        np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32),
        np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32),
    ),
    "imagenet": (
        np.array([0.485, 0.456, 0.406], dtype=np.float32),
        np.array([0.229, 0.224, 0.225], dtype=np.float32),
    ),
    # Official CLIP-ReID person configs (vit_clipreid.yml): PIXEL_MEAN/PIXEL_STD = 0.5.
    "clipreid": (
        np.array([0.5, 0.5, 0.5], dtype=np.float32),
        np.array([0.5, 0.5, 0.5], dtype=np.float32),
    ),
}


class VitBodyEmbedder(BodyEmbedder):
    """
    ViT-B/16 (CLIP-ReID) Person Re-Identification engine running on GPU via ONNX Runtime.
    Inherits clothing-colour verification, canvas unpadding, and similarity helpers from BodyEmbedder
    without modifying the existing OSNet implementation.
    """

    allow_weak_band: bool = False
    model_name: str = "vit_b16"

    def __init__(
        self,
        model_path: Optional[str] = None,
        norm_mode: Optional[str] = None,
        reid_match_threshold: Optional[float] = None,
    ):
        self.model_path = model_path or settings.VIT_REID_MODEL_PATH
        mode = (norm_mode or settings.VIT_REID_NORM_MODE).lower()
        self._mean, self._std = _NORM_PRESETS.get(mode, _NORM_PRESETS["clip"])
        self._cache_tag = f"vit_b16:{self.model_path}:{mode}"  # embedding cache namespace
        self._input_hw: Tuple[int, int] = (256, 128)  # (H, W) fallback
        self.reid_match_threshold = float(
            reid_match_threshold
            if reid_match_threshold is not None
            else getattr(settings, "VIT_REID_MATCH_THRESHOLD", 0.86)
        )
        # Exit review band (see VIT_REVIEW_* in config): read by VisitorService exit matching.
        self.review_band = {
            "reid_min": float(getattr(settings, "VIT_REVIEW_REID_MIN", 0.78)),
            "reid_max": self.reid_match_threshold,
            "cloth_min": float(getattr(settings, "VIT_REVIEW_CLOTH_MIN", 0.80)),
            "margin": float(getattr(settings, "VIT_REVIEW_MARGIN", 0.06)),
            "rival_cloth_min": float(getattr(settings, "VIT_REVIEW_RIVAL_CLOTH_MIN", 0.60)),
        }
        self.session = None
        self._initialize_session()

    def _initialize_session(self) -> None:
        if ort is None:
            logger.error("onnxruntime is not installed. ViT-B/16 body embedding disabled.")
            return

        if not os.path.isfile(self.model_path):
            logger.error("ViT-B/16 ReID model file not found at: %s", self.model_path)
            return

        providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        try:
            self.session = ort.InferenceSession(self.model_path, providers=providers)
            active_prov = self.session.get_providers()
            self._detect_input_hw()
            logger.info(
                "Loaded ViT-B/16 Person ReID model from %s [input=%s, Active=%s]",
                self.model_path,
                self._input_hw,
                active_prov,
            )
        except Exception:
            try:
                self.session = ort.InferenceSession(self.model_path, providers=["CPUExecutionProvider"])
                self._detect_input_hw()
                logger.info(
                    "Loaded ViT-B/16 Person ReID model on CPU fallback from %s [input=%s]",
                    self.model_path,
                    self._input_hw,
                )
            except Exception as exc:
                logger.error("Failed to initialize ViT-B/16 session: %s", exc)
                self.session = None

    def _detect_input_hw(self) -> None:
        """Reads static (H, W) from the ONNX input tensor if defined (e.g. 256x128 or 224x224)."""
        try:
            shape = self.session.get_inputs()[0].shape
            if len(shape) == 4 and isinstance(shape[2], int) and isinstance(shape[3], int):
                self._input_hw = (shape[2], shape[3])
        except Exception:
            pass

    def _extract_embedding_uncached(self, body_crop: np.ndarray) -> Optional[np.ndarray]:
        """
        Extracts an L2-normalized ReID embedding vector from a full-body BGR crop using ViT-B/16.
        Callers use the inherited, cached extract_embedding().
        """
        body_crop = self.unpad_canvas(body_crop)
        if self.session is None or body_crop is None or body_crop.size == 0:
            return None

        h, w = body_crop.shape[:2]
        if h < 20 or w < 10:
            return None

        try:
            target_h, target_w = self._input_hw
            img_rgb = cv2.cvtColor(body_crop, cv2.COLOR_BGR2RGB)
            img_resized = cv2.resize(img_rgb, (target_w, target_h), interpolation=cv2.INTER_CUBIC)
            img_f = img_resized.astype(np.float32) / 255.0
            img_norm = (img_f - self._mean) / self._std
            tensor = np.expand_dims(np.transpose(img_norm, (2, 0, 1)), axis=0)

            input_name = self.session.get_inputs()[0].name
            outputs = self.session.run(None, {input_name: tensor})
            embedding = np.asarray(outputs[0][0], dtype=np.float32).flatten()

            norm = np.linalg.norm(embedding)
            if norm > 1e-6:
                embedding = embedding / norm

            return embedding
        except Exception as exc:
            logger.warning("Error extracting ViT-B/16 body ReID embedding: %s", exc)
            return None

    def verify_appearance(
        self,
        crop1: np.ndarray,
        crop2: np.ndarray,
        emb1: Optional[np.ndarray] = None,
        emb2: Optional[np.ndarray] = None,
        extra_crops1: Optional[list] = None,
    ) -> Tuple[float, float, float, bool]:
        """
        ViT-B/16-calibrated appearance verification.
        Uses stricter Re-ID thresholds than OSNet because CLIP-ReID ViT-B/16 produces higher
        baseline cosine similarities for different visitors in desaturated CCTV (median ~0.71, up to
        0.86 on Main Gate pairs; see VIT_REID_MATCH_THRESHOLD).
        """
        self.last_veto = None
        crop1 = self.unpad_canvas(crop1)
        crop2 = self.unpad_canvas(crop2)

        if emb1 is None and crop1 is not None:
            emb1 = self.extract_embedding(crop1)
        if emb2 is None and crop2 is not None:
            emb2 = self.extract_embedding(crop2)

        reid_sim = self.compute_similarity(emb1, emb2)

        # Biometric Face Conflict Veto
        if crop1 is not None and crop2 is not None:
            f_sim = self.face_conflict(crop1, crop2)
            if f_sim is not None and f_sim < 0.40:
                logger.warning("Biometric face conflict in ViT verify_appearance (sim=%.3f < 0.40).", f_sim)
                self.last_veto = f"face_conflict(sim={f_sim:.2f})"
                return reid_sim, 0.0, float(reid_sim * 0.15), False

        if crop1 is None or crop2 is None:
            return reid_sim, 0.0, float(reid_sim * 0.40), False

        from app.vision import clothing_color as cc

        d1 = cc.describe(crop1)
        d2 = cc.describe(crop2)
        frames = [d1] + [cc.describe(c) for c in (extra_crops1 or [])[:4] if c is not None]
        usable = [d for d in frames if d.torso is not None] or [d1]
        torso_sim = float(np.median([cc.hist_similarity(d.torso, d2.torso) for d in usable]))

        leg_frames = [
            d for d in usable
            if d.legs is not None and d2.legs is not None and d.legs_reliable and d2.legs_reliable
        ]
        both_have_legs = bool(leg_frames)
        legs_sim = (
            float(np.median([cc.hist_similarity(d.legs, d2.legs) for d in leg_frames]))
            if both_have_legs else 0.0
        )
        clothing_sim = float(0.65 * torso_sim + 0.35 * legs_sim) if both_have_legs else float(torso_sim)
        pose_frames = [d for d in usable if d.source == "pose"] if d2.source == "pose" else []

        # Veto bypass bars raised for ViT-B/16's higher cosine floor
        if reid_sim < 0.88 and cc.majority(not cc.tags_compatible(d.torso, d2.torso) for d in usable):
            self.last_veto = f"incompatible_torso(torso_sim={torso_sim:.2f},{d1.tag}|{d2.tag})"
            return reid_sim, min(clothing_sim, 0.20), float(reid_sim * 0.15), False

        strong_upper_match = reid_sim >= 0.84 and torso_sim >= 0.85
        if leg_frames and reid_sim < 0.88 and not strong_upper_match:
            if cc.majority(
                abs(d.legs.rel_l - d2.legs.rel_l) >= 0.40 and min(d.legs.rel_l, d2.legs.rel_l) <= 0.35
                for d in leg_frames
            ):
                self.last_veto = (
                    f"legs_contradict(rel_l={leg_frames[0].legs.rel_l:.2f}|{d2.legs.rel_l:.2f})"
                )
                return reid_sim, clothing_sim, float(reid_sim * 0.20), False

        if pose_frames and reid_sim < 0.86 and not strong_upper_match and cc.majority(
            cc.heads_contradict(d, d2) for d in pose_frames
        ):
            self.last_veto = "head_contradiction"
            return reid_sim, clothing_sim, float(reid_sim * 0.20), False

        if any(cc.heads_agree(d, d2) for d in pose_frames):
            clothing_sim = min(1.0, clothing_sim + 0.05)

        if reid_sim >= self.reid_match_threshold and torso_sim >= 0.40:
            is_match = True
            combined = float(0.60 * reid_sim + 0.40 * clothing_sim)
        else:
            is_match = False
            combined = min(0.45, float(0.40 * reid_sim + 0.60 * clothing_sim))

        return reid_sim, clothing_sim, combined, is_match


def create_body_embedder() -> BodyEmbedder:
    """
    Factory that returns either the default OSNet BodyEmbedder or VitBodyEmbedder
    based on settings.BODY_REID_MODEL_TYPE ('osnet' | 'vit_b16').
    """
    model_type = getattr(settings, "BODY_REID_MODEL_TYPE", "osnet").strip().lower()
    if model_type in ("vit", "vit_b16", "vit-b/16", "clip_reid", "clip-reid"):
        return VitBodyEmbedder()
    return BodyEmbedder()


_SHARED_LOCK = threading.Lock()
_SHARED: Optional[BodyEmbedder] = None


def get_shared_body_embedder() -> BodyEmbedder:
    """Process-wide body embedder. Loading CLIP-ReID takes ~650 ms, so request-scoped services
    (one VisitorService per HTTP request, including every dashboard poll) must not build their own."""
    global _SHARED
    if _SHARED is None:
        with _SHARED_LOCK:
            if _SHARED is None:
                _SHARED = create_body_embedder()
    return _SHARED
