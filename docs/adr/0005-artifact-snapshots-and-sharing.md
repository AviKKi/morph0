# Generated files are immutable snapshots, exported only by Save or Share, never opened

Every file a Python run publishes to `/outputs` is snapshotted as an `art-…` artifact (a hard link, or a copy where SELinux denies `link()`) with its metadata. Cards and `inspect_attachment` refer to the snapshot, so reopening a Conversation or regenerating a reply shows exactly what was made, even after a later run rewrites the file. The MIME type is decided in Kotlin from the extension and checked against magic bytes. Files leave only through Save… (`ACTION_CREATE_DOCUMENT`) or Share (`ACTION_SEND`) via a non-exported `ArtifactProvider` with read-only URI grants, under a MIME allowlist: HTML and SVG go as octet-stream, and APK, DEX and ELF are refused. Nothing generated is ever launched with `ACTION_VIEW`, because a file the Agent wrote must not run as or in another app with the user's trust.

## Consequences

- Snapshots count toward the Conversation's 100 MiB quota. Where they are copies, a current output and its snapshot both use disk but the quota counts them once, so real usage can reach about twice the outputs' size.
- Cutting or regenerating a Conversation prunes the snapshots its log no longer refers to.
