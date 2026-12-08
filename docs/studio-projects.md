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
