# DraftMesh Sync Daemon

The sync daemon keeps the files on disk in agreement with the workspace's
canonical history. It watches the working tree, captures snapshots when files
change, and pushes them through the merge engine before anything is written
back to disk.

## Why a daemon at all

Most editors assume they own the only copy of a file. DraftMesh assumes the
opposite: a human, an agent, and a teammate on another machine might all touch
the same paragraph within a minute of each other. The daemon exists to make
that assumption safe.

Two properties matter more than raw speed:

- **Never silently drop an edit.** A conflicting write always produces a
  merge marker, never a coin flip.
- **Never block on the network.** Every capture lands locally first; sync is
  a background concern.
- **Stay boring.** The files on disk are always plain, valid markdown — no
  proprietary format, no hidden index that has to match or everything breaks.

### Startup sequence

1. Read `.draftmesh/config.json` from the workspace root.
2. Open (or create) the local state directory and its git-backed capture
   history.
3. Attach a filesystem watcher to every tracked directory.
4. Announce readiness on the local control socket.

When step 2 fails — a corrupt state directory, usually from an unclean
shutdown — the daemon refuses to start rather than guess. That is a deliberate
trade-off documented in `ADR-004`.

## Known limitations

The nested list below tracks gaps we haven't closed yet:

- Watcher coverage
  - Network filesystems are not fully verified.
  - Very large trees (100k+ files) have not been load tested.
- Merge fidelity
  - Binary files never merge; last-write-wins with a warning.

> If you hit one of these, file it under the daemon component, not the
> storage service — they fail independently.

See the [architecture overview](../architecture/overview.md) for how this
fits into the rest of the system, and note that `capture.git` is *never*
inside the workspace's own `.git` directory.
