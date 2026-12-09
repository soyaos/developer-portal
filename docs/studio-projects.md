# Studio workspaces and projects

Cloud Studio creates a personal workspace and default project when you first open
Studio or list projects from the CLI. The personal default project retains your
existing Moon pairings, drafts, runs and releases. Project links use stable IDs,
so renaming a workspace or project preserves existing links.

Use the Studio project selector to filter the runtime overview and open the
selected project's editor, runs and releases. The all-projects overview shows
only the Moons, deployments and events accessible to you. The editor continues
to open your personal default project when the URL has no project ID.

## Team access

In Project settings, create a workspace and add projects. Grant a teammate
access using their numeric GitHub user ID, then send them the project URL
(`/studio?project=<id>`). They can open the link after signing in. Grant access
separately for each project. Workspace owners can pair Moons, grant a project
access to a Moon in the workspace and allow it to use the provider configured on
that Moon. Configure provider credentials on the Moon.

Set an optional daily preview quota in Project settings. The quota counts
admitted preview requests for all projects in the workspace and resets at
midnight UTC. Existing Cloud API billing and quotas still apply to inference API
traffic. Project-scoped Moon commands require an updated Moon connector. An
older connector continues to accept personal default project commands.

## CLI draft creation

Create a Studio CLI key in Project settings and provide it as
`SOYA_STUDIO_KEY` to the CLI. Revoke it from the API Keys page if needed.

```sh
soya studio projects
soya studio save-draft --project <id> draft.json
```

Omit `--project` to save in your personal default project. The draft file contains
a JSON object with `draft.name`, `draft.description`, `draft.prompt`, and `sample`.
Use `--staging` with a staging Studio CLI key for the staging portal.

## Agent Chat

In the Agent editor, select a Moon and enter the published Agent ID or the
native schedule name bound to your project. Ask a question, read recent
runs, or view the latest report. Project owners can also start the native
schedule after confirming. Starting a schedule can deliver a report using
the Moon's existing configuration.

Project owners can create a Chat API key for a single project, Moon and Agent.
The caller must retain project access. Keys support questions, status and
reports. Revoke a key from the API Keys page.

```sh
curl -i -N https://developer.soyaos.ai/moon/v1/agent-chat?project=PROJECT_ID \
  -H "Authorization: Bearer $SOYA_CHAT_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"id":"MOON_ID","agent":"daily-report","mode":"report"}'
```

The response streams `delta` events containing `content`, followed by
`done`, or an `error` event with `status` and `error`. Keep the
`X-Soya-Chat-Session` header as `session` for subsequent requests to the
same Agent. For a model question, use `mode: "ask"` with `message` and
optionally supply alternating user and assistant messages in `history`.
The client holds the transcript. A session lasts 24 hours and belongs to
the browser user or issuing API key. Chat questions consume their own
daily count with the workspace's configured preview limit as the ceiling.
Status and report requests use no model calls.
