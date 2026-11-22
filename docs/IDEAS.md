# Ideas / deferred to v2

Seeded from SPEC.md §10. Add to this list rather than scope-creeping v1.

- Redis + horizontal scaling (multi-instance room state).
- WebRTC P2P transfer + TURN server (skip server relay for large files).
- PhotoDNA / hash-based CSAM content scanning (currently a documented gap —
  see spec §6, "CSAM — mandatory-reporting note").
- Optional room passwords.
- Larger group rooms (beyond the v1 cap of 8 participants).
- SMS / email share (send a room link without copy/paste).
- Quebec Law 25 review, if marketing expands there.
- `?demo` mode from the v2 prototype: a sample room for screenshots and
  layout checks, without a backend (ADR-0022). Use generic file names.
- Catch-up for late joiners (the v2 prototype replayed earlier items).
  Conflicts with "relay, never hold content"; only worth it as an opt-in
  peer-to-peer sync from someone already in the room.

## After the album/100 MB work (2026-11-22)

- **Parallel streams per sender.** The one-upload-at-a-time rule (spec §6)
  serializes an album. Two or three concurrent uploads would finish an album
  sooner but need a rule change and a per-room bandwidth share.
- **Stream received files to disk (File System Access / OPFS)** instead of
  holding up to 100 MB in memory until `file-end`; needed before going past
  100 MB or for low-memory phones.
- **WebRTC peer-to-peer for big files.** Skips the relay and its bandwidth
  cost entirely; the relay stays as the fallback when NAT traversal fails.
  The accept handshake and `transferId` model already fit it.
- **Resumable transfers** after a connection blip (resume from the last
  acknowledged sequence) instead of failing the file.
- **"Send to everyone" retry button** on a failed file row.
- **Zip an album on the sender's side** as an option, so a 20-song album is
  one item against the 200-item room cap.
- **Delivery receipts** ("received by Quiet Heron") per file, using the same
  accept/complete handshake.
- **Per-room live stats for the operator**: bytes relayed, slow-receiver
  drops, backpressure waits, as Sentry metrics or log counters (metadata
  only, no content).
