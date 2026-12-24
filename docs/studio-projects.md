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

## Create a source Agent

For a production report, a project owner can select **Production report**
in **Agent → Source Agent** and describe the workload, report, and delivery
requirements in natural language. Send a follow-up in the same panel to
revise the current draft. Review the generated source and connection
grants before signing. Export the signed package and open the selected
Moon's local Studio from **Production source Agent**. Configure the local
connection files and schedule there, then run the no-delivery preflight.
Studio installs the schedule paused. Keep production secrets out of the
authoring form.

To load a source pack that was reviewed elsewhere, use **Import source
.spk** in the same form. The model is not called. The control keeps naming
the file it read, and the form says where its files came from and lists each
file with its line count, byte size and
SHA-256. Paste the digest of `main.go` that was noted during review and the
form says whether it holds that version. **Download SoyaPack** reports the
downloaded file with its size and SHA-256. A follow-up on a production draft
asks first, because the model replaces the current source. **Import prompt
Agent .spk** on **Drafts and imports** accepts single-prompt agents only.

Open **Agent → Source Agent**, choose an authorized Moon and describe the
program, or import a signed source SoyaPack. Review the generated Go program
and manifest, add an independent sample and expected output, then run the
offline trial. To sign in Studio, choose an already trusted PKCS#8 Ed25519 PEM
key. Signing happens in the browser. Alternatively, sign with
`soya studio sign-source --key KEY_FILE SOURCE_DIRECTORY` locally and import
the archive created by `soya agent build SOURCE_DIRECTORY`.

Moon verifies the signature with `SOYA_SOURCE_TRUSTED_KEY` and builds in the
preloaded digest selected by `SOYA_SOURCE_BUILDER_IMAGE`. Set both in the Moon
process environment. The trial uses the existing offline WASI profile.
The preview passes when the output matches the expected fixture after
trimming surrounding whitespace. Optional daily schedules use HH:MM and an
IANA time zone. A scheduled source Agent runs its approved compiled entry
with no model or delivery connection.

Use **Approve and publish** after reviewing the source changes, file
permissions, target and fixture output. Moon activates the exact tested
archive and preserves the same digest across restart. Editing text or
retrying a different candidate leaves the live release unchanged.
Source archives sent through Studio can be up to 320 KiB compressed.

The CLI uses the same request format as the Studio endpoints. Use
`soya studio source-generate --project ID request.json` for a generated draft
and `soya studio source-operation --project ID request.json` to validate,
try, review or export an archive. Source trials take a Moon `id`, `agent`,
`mode: "trial"`, Base64 `pack`, `sample` and `expected`. The owner opens
the browser review link to approve a package tried by a CLI client.

## Revise or roll back an Agent

In Agent Chat, select the Moon and Agent, choose **Repeated failure** or
**New request**, describe the change, and select **Propose source revision**.
A failure revision requires two consecutive matching failures. Moon still
uses its normal retry policy for transient failures. Chat sends the model
bounded run codes instead of raw logs, report contents or host paths.

For a source Agent, review the proposed files, sign the exact candidate,
and compare the offline fixture output before approving in Studio. The signed
manifest binds the revision to the release it was generated from. Moon
continues to use the active release while a candidate is generated, signed
or tested. **Roll back** restores the immediately preceding verified
source release after project-owner approval.

For a locally installed native Agent, supply one sanitized Go file in the
Agent Chat form. Chat returns the proposed Go file and fixture tests for
local review. Run those tests with synthetic inputs in an environment
without production credentials before an authorized operator deploys the
native program locally. Studio's publish and rollback operations apply
to signed source Agents.

When creating a Chat API key, a project owner can explicitly enable revision
proposals for that key. The bound key can call `source-operation` with
`mode: "revise"`, `id`, `agent`, `reason` and `message`. Native proposals
also take `nativeSource`. Approving a release or rollback requires a current
project-owner browser session.
