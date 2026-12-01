# Issue tracker: GitHub (via Composio CLI)

Issues and specs for this repo live as GitHub issues on `AviKKi/morph0`. Use the **Composio CLI** for all operations, not `gh`. Every call has this shape:

```sh
composio execute <TOOL_SLUG> --account avikki -d '<json>'
```

Every payload includes `"owner":"AviKKi","repo":"morph0"`; the payloads below leave it out for brevity. Run `composio execute <SLUG> --get-schema` to see a tool's full inputs. Responses are JSON: check `"successful": true`, then read the GitHub REST response from `.data`. Large responses aren't printed: the output has `"storedInFile": true` and an `outputFilePath`, so read the JSON from that file instead (`jq ... "$(… | jq -r .outputFilePath)"`).

Build payloads that contain free text (titles, bodies, comments) with `jq` so quotes and newlines are escaped:

```sh
composio execute GITHUB_CREATE_AN_ISSUE --account avikki \
  -d "$(jq -n --arg title "..." --arg body "$BODY" '{owner:"AviKKi",repo:"morph0",title:$title,body:$body}')"
```

## Conventions

- **Create an issue**: `GITHUB_CREATE_AN_ISSUE` with `{title, body, labels?}`.
- **Read an issue**: `GITHUB_GET_AN_ISSUE` with `{issue_number}`, then `GITHUB_LIST_ISSUE_COMMENTS` with `{issue_number}`.
- **List issues**: `GITHUB_LIST_REPOSITORY_ISSUES` with `{state: "open", labels: "a,b", per_page: 100}`. The result also contains pull requests: drop entries that have a `pull_request` key.
- **Issue ids**: GitHub has three. The `#number` is `issue_number`. The **database id** is `.data.id` from `GITHUB_GET_AN_ISSUE`. The **node id** (`I_kw...`) is `.data.node_id`. Each tool below says which one it takes.
- **Make an issue a sub-issue of a parent**: `GITHUB_ADD_SUB_ISSUE` with `{issue_id: <parent node id>, sub_issue_id: <child node id>}`. List children with `GITHUB_LIST_SUB_ISSUES` with `{issue_number: <parent>, per_page: 100}`; they're under `.data.sub_issues`. If sub-issues fail, put `Part of #<parent>` at the top of the child body.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `GITHUB_MANAGE_ISSUE_BLOCKING_DEPENDENCY` with `{issue_number: <child>, blocking_issue_id: <blocker database id>, operation: "add"}` (`"remove"` to undo). If dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Count open blockers**: `GITHUB_LIST_ISSUE_DEPENDENCIES_BLOCKED_BY` with `{issue_number}`, then count the entries whose `state` is `open` (0 means startable). `.data.issue_dependencies_summary.blocked_by` from `GITHUB_GET_AN_ISSUE` gives the same count.
- **Comment on an issue**: `GITHUB_CREATE_AN_ISSUE_COMMENT` with `{issue_number, body}`.
- **Apply / remove labels**: `GITHUB_ADD_LABELS_TO_AN_ISSUE` with `{issue_number, labels: ["..."]}` / `GITHUB_REMOVE_A_LABEL_FROM_AN_ISSUE` with `{issue_number, name}`. Adding a label that doesn't exist creates it, so use only the names in `docs/agents/triage-labels.md`.
- **Assign**: `GITHUB_ADD_ASSIGNEES_TO_AN_ISSUE` with `{issue_number, assignees: ["AviKKi"]}`.
- **Close**: post the explanation with `GITHUB_CREATE_AN_ISSUE_COMMENT`, then `GITHUB_UPDATE_AN_ISSUE` with `{issue_number, state: "closed"}`.

For anything not covered here, find the tool with `composio search "<what you need>" --toolkits github`.

File issues only into `AviKKi/morph0`. Never file into `mattpocock/skills` (the repo these skills come from).

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs go through the same labels and states as issues:

- **Read a PR**: `GITHUB_GET_A_PULL_REQUEST` with `{pull_number}`, plus `GITHUB_LIST_ISSUE_COMMENTS` with `{issue_number: <pr number>}` for the conversation.
- **List external PRs for triage**: `GITHUB_LIST_PULL_REQUESTS` with `{state: "open"}`, keeping entries whose `author_association` is not `OWNER`, `MEMBER` or `COLLABORATOR`.
- **Comment / label / close**: use the issue tools above with the PR number as `issue_number`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: `GITHUB_GET_AN_ISSUE` returns a `pull_request` key when it is a PR.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. Create it with `GITHUB_CREATE_AN_ISSUE` and `labels: ["wayfinder:map"]`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). If sub-issues aren't available, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: see **Blocking** under Conventions.
- **Frontier query**: `GITHUB_LIST_SUB_ISSUES` on the map, keep the open ones with no assignee and `issue_dependencies_summary.blocked_by == 0`, in map order. The first one is next. Without sub-issues, read the children from the map's task list instead, and drop any with an assignee or an open issue in its `Blocked by` line.
- **Claim**: `GITHUB_ADD_ASSIGNEES_TO_AN_ISSUE` with `assignees: ["AviKKi"]`. Make this the session's first write.
- **Resolve**: comment the answer with `GITHUB_CREATE_AN_ISSUE_COMMENT`, close with `GITHUB_UPDATE_AN_ISSUE` (`state: "closed"`), then add a context pointer (gist + link) to the map's Decisions-so-far.
