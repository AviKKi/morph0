# `run_command` is a typed broker over the system Toybox; the broker, not Toybox, is the boundary

`run_command` runs Android's own `/system/bin/toybox` as a child of the app, with the app's UID and SELinux domain (`untrusted_app`), so the child could reach anything the app can: Toybox is not a security boundary. The Kotlin broker is. It takes logical paths only, resolves them without following links and checks the opened file, and hands the file to Toybox on stdin; Toybox never gets a path. Each applet gets a fixed argv from a flag allowlist, with patterns behind `-e` and operands after `--`; `ls`, `stat`, `find`, `cat` and `diff` are done in Kotlin. The child gets `LC_ALL` as its only environment, `/` as its cwd, output caps and a deadline. Each adapter is switched on per device by a probe of golden cases, since Toybox varies between Android builds.

## Considered Options

- **A raw shell or free-form argv**: rejected; no allowlist can make a shell safe.
- **An `isolatedProcess` service**: feasible on API 36, deferred while no applet needs a path operand. It is required before one is added.
- **Shipping our own Toybox**: more APK for no isolation gain, since it would run in the same domain.

## Consequences

- Commands and Python runs take shared claims on a workspace, so a command is refused while Python runs in the same scope and the other way round.
