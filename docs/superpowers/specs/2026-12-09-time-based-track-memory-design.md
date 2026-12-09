# Time-based tracker memory — short design

**Why:** tracker memory is counted in frames, so a faster camera forgets people sooner in real time.
At the entrance that means new tracker IDs, exits matched by clothing instead of by track, and more
entry/exit mismatches. This is the likely cause of the mismatches seen when TensorRT was tried.
Goal: memory lasts the same number of seconds whatever the camera's frame rate.

**Non-goals:** changing which settings exist, re-tuning durations, sighting/vote counts
(`EMPLOYEE_VOTE_WINDOW`, `EMPLOYEE_MIN_CONFIRM_FRAMES`, identity `cooldown_frames`: evidence counts,
not time), face-detection cadence, TensorRT itself.

**Anti-goals:** any change to camera 101's behaviour at today's speed.

## Approaches

- **Seconds converted with measured fps** — chosen. Works for ByteTrack, whose buffer lives inside
  Ultralytics as a frame count (`max_frames_lost`) that we can only set, not make time-based.
- Rewrite the trackers on timestamps — rejected: ByteTrack is library code, and its Kalman filter
  steps per frame anyway.
- Keep today's rule (scale only when `max_fps` caps below 25) — rejected: never corrects a camera
  running faster, and assumes 25 fps when the cameras actually run ~19.

**Reference durations (user's pick, option A):** today's behaviour of entrance camera 101 at ~19 fps.

| Setting | Frames (unchanged in config) | Seconds it now means |
|---|---|---|
| ByteTrack / BoT-SORT `track_buffer` | 150 / 120 | 7.9 s / 6.3 s |
| `body_persistence` (also LocalTracker `max_disappeared`) | 26 | 1.37 s |
| `max_visual_coast` | 20 | 1.05 s |
| `face_persistence` | 8 | 0.42 s |

## Design

- New constant `TRACK_MEMORY_REFERENCE_FPS = 19.0` replaces `TRACK_BUFFER_DESIGN_FPS = 25.0`. The
  existing frame settings keep their names and config keys and are read as "frames at 19 fps", so
  no config migration. The startup log prints each one in seconds.
- A small `TrackMemoryScaler` holds those base values. Each frame it is fed the measured processing
  fps (the loop's existing 15-frame `fps`, clamped to 3–60). Every 5 s, if the scale
  (`fps / 19`) has moved ≥ 10 % since last applied, it sets new frame counts (minimums: face 2,
  body 4, coast 2, ByteTrack 10) on: the ByteTrack/BoT-SORT trackers' `max_frames_lost`,
  `LocalTracker.max_disappeared`, and the TrackSmoother's `face_persistence` / `body_persistence` /
  `max_visual_coast`. Until the first measurement it uses scale 1.0 (identical to today).
- The old `max_fps`-based scaling is removed: a capped camera's measured fps already reflects its
  cap. `idle_fps` needs nothing (it only engages with no live tracks).
- README / flow.md updated where they describe these buffers.

## Tests

- Scaler: 19 fps → unchanged frames; 30 fps → ~1.58× frames; 10 fps → ~0.53×; minimums hold;
  a < 10 % change is not applied; clamping of absurd fps.
- Applying to stub tracker/smoother objects sets the right attributes.
- Full suite passes.

## Left to the builder

Where the scaler is fed in the loop; log wording.
