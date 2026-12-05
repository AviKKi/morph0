# AGENTS.md

## Agent skills

### Issue tracker

GitHub Issues on `AviKKi/morph0`, accessed through the Composio CLI (`--account avikki`), not `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Android development

For Android UI changes, emulator testing, or slow development loops, follow [AGENTIC_ANDROID_DEV_GUIDE.md](AGENTIC_ANDROID_DEV_GUIDE.md). Start with the existing headless TypeScript and JVM tests, scripted fixtures, and `scripts/e2e-*.sh` flows; use the installed Android SDK and emulator for native rendering and platform behavior. Reuse cached NSH and compiler artifacts and Gradle's incremental build. Measure a repeated flow before adding tooling or a new fixture. Compose previews do not directly render Morph0's NSH UI, and hot reload for the embedded Host needs verification.
