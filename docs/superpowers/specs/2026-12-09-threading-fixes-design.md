# Threading fixes (edge detector + backend) — short design

**Why:** make the existing thread layout reliable — no lost exits, no mixed-up track IDs, no backend
freezes — without changing detection/recognition accuracy or any matching threshold. Speed is not a goal.

**Non-goals:** TensorRT / FP16 (rejected by the user), restructuring into a central GPU process,
the ID-minting race, the cross-camera file race, the RTSP shutdown race (noted for later).

**Anti-goals:** any change to which visitor an exit matches, to entry gating, or to event order.

## Approaches considered

For #1 (sync thread writing detector state): (a) a lock around every shared structure — rejected, the
state is spread across five objects and the main loop touches it in dozens of places; (b) a mailbox
the main loop drains once per frame — **chosen**, it is the pattern `BiometricIndexReloader` already
uses, and it keeps every state change on the main thread.

For #2 (queue overflow drops events): (a) a bigger queue — rejected, only delays the loss; (b) spill to
disk on overflow and while the backend is known down — **chosen**, the spill/replay file already exists.

## The fixes

1. **Registration mailbox** (`local_detector.py`). `DashboardSyncClient` puts `(tracker_id, person_id)`
   on a thread-safe `queue.Queue` instead of calling `on_visitor_registered` itself. The main loop
   drains it once per frame, next to `biometric_reloader.take_result()`, and calls the existing
   callback there. Delay: at most one frame (~50 ms).
2. **No silent drops** (`local_detector.py`). As built:
   - The queue is unbounded for retryable events (entries, detections, punches, zone updates, exits,
     deletes); heartbeats are refused past 1000 queued. A hard cap of 5000 (backend answering but
     hanging) drops with a log line, never silently.
   - Once an event exhausts its retry window it is spilled, and while anything is on disk every
     further retryable event is appended behind it with no retry wait ("offline"). The worker probes
     every 5 s; on success it sends the spilled events directly, oldest first, before anything queued.
     If the backend drops again mid-replay, the rest go back to disk in order.
   - Spill writes append instead of rewriting the file. Past `SPILL_MAX_EVENTS` the oldest dwell-only
     zone updates are trimmed first (each is superseded by the visitor's next one); entries and
     exits only go if the file is full of them, and that is logged and printed.
   - Only the worker thread touches the spill file, so no lock is needed (deviation from the first
     draft, which spilled overflow from the main thread).
3. **Non-blocking uploads** (`app/api/v1/employees.py`). `upload_employee_face_image` and
   `add_employee_photos` read the uploads asynchronously, then run the service call with
   `run_in_threadpool`, so face work happens on a worker thread and the event loop stays free.
4. **CPU thread cap per camera process** (`local_detector.py`). New `--cpu-threads` arg (default 2,
   `0` = library defaults). Sets `OMP_NUM_THREADS` / `MKL_NUM_THREADS` before numpy/torch/cv2 import,
   then `torch.set_num_threads` and `cv2.setNumThreads`. Face and body models run on CUDA, so the cap
   only affects CPU-side work; if a model falls back to CPU, `--cpu-threads 0` restores old behaviour.

## Tests

- Mailbox: callback is not invoked on the worker thread; it fires from the drain call.
- Overflow: filling the queue spills retryable events to the spill file and replays them in order.
- Offline mode: after one exhausted retry, the next event is spilled immediately; a successful probe
  replays everything.
- Uploads: endpoints still enroll correctly (existing employee tests).
- Full suite `pytest tests -q` passes.

## Left to the builder

Exact placement of the drain call inside the main loop; log wording.
