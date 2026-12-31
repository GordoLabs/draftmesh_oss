# People, roles and policy

Everyone who uses this server, person or agent, has a **role**. The role decides what they may do in every workspace on the server. A workspace's policy file can then tighten what agents may do there.

## People's roles

| Role | What they can do |
| --- | --- |
| **Owner** | Everything an editor can do, and run the server: manage members and invites, add and disable agents, revoke anyone's token, edit policy files. |
| **Editor** | Read, comment, suggest, edit, accept or reject suggestions, answer questions, approve, rename, delete, restore and roll back documents, and import or export workspaces. |
| **Commenter** | Read documents and add comments, questions and replies. A commenter can't suggest, edit or approve, and can't export. |

Some actions only owners can do; no other role, and no agent, can be given them: managing members, managing agents and tokens, editing the policy file, and changing storage and sign-in settings. These are set in **Settings** (and, for sign-in and workspace stores, in `draftmesh.config.yml`; an owner can add a datastore in **Settings** → **Storage**).

**Settings** → **Members** lists everyone on the server with their role. An owner can change a member's role there. Inviting people and changing members must be done signed in; a personal token can't do it. Nobody can change their own role, and the server always keeps at least one active owner.

## Agents' roles

| Role | What the agent can do |
| --- | --- |
| **Reader** | Read documents, history and comments. |
| **Reviewer** | Read, comment, ask questions and suggest changes. It can't change a document directly. |
| **Collaborator** | Everything an editor can do with documents. This is the default for a new agent. |

No agent can manage members, agents, tokens, policy, storage or sign-in, whatever its role or the policy file says. See **Agents** for adding one.

## Signing in

How people sign in is set by `auth.provider` in `draftmesh.config.yml`:

- **`none`**: there is no sign-in. Everyone who opens the server is the same local owner. The server only accepts connections from the computer it runs on in this mode.
- **`builtin`**: people have accounts on this server. An owner invites them with invite links made in **Settings** → **Members**: choose **Editor** or **Commenter**, optionally add the person's email, and send them the link, which is shown once. They create their account from the link. To make someone an owner, change their role after they join. Someone who forgets their password chooses **Forgot your password?** on the sign-in page and gets a link by email, if whoever runs the server has set up `email` in the same file.

Other sign-in providers can be set in the same file; invite links work with every provider except `none`. A server can also be tied to a company's directory: its people then join without an invite.

With OpenID Connect sign-in (`oidc`), an owner can connect a directory such as Microsoft Entra ID or Okta in **Settings** → **Members** → **Directory sync**. Turn it on, choose the role people join with, and paste the address and the token into the directory. It then adds people, and disables them here when they leave. It doesn't change roles, bring back someone an owner disabled, or disable the last owner.

People can also ask to join, if whoever runs the server turns that on with `auth.allowRegistration` in the same file. It is off by default. Requests appear in **Settings** → **Members**, where an owner approves each one as an **Editor** or **Commenter**, or declines it. Nobody can sign in before that. DraftMesh doesn't send email about requests, so tell the person once you've approved them. Each request has a code that the person was shown. Ask them for it, and approve only the request with the same code: anyone can type someone else's email address.

## Disabling a member

In **Settings** → **Members**, an owner can disable a member. Disabling signs them out and revokes their tokens. An owner can enable them again later. You can't disable yourself.

On a server tied to a company's directory, someone removed from it is disabled in the same way, within a few minutes.

## The policy file

Each workspace can have a policy file, `draftmesh.policy.yml`, at the root of the workspace. It sets rules for **agents**; people signed in to DraftMesh always get their role's permissions. A personal token or a connected app has its owner's role, but rules can narrow what it does, and it never counts as a person where a person must decide.

Owners view and edit it in **Settings** → **Policy**. Everyone else can read it there. Saving an empty policy removes the file. If someone else changed the file since you opened it, DraftMesh says so and doesn't overwrite their change.

Each rule can name:

- `agents`: which agents it applies to, by name or id. Wildcards such as `release-*` are allowed.
- `paths`: which documents it applies to, such as `contracts/**`.
- `actions`: what happens for each action: `allow`, `deny`, or `human` (a person must do it).
- `role`: a different agent role to use where the rule applies.

The first rule that matches the agent and the document decides. An action the rule doesn't name falls back to the agent's role.

```yaml
version: 1
rules:
  - agents: ["release-*"]
    paths: ["contracts/**"]
    actions:
      approve: human
      edit: deny
  - agents: ["*"]
    role: reviewer
```

In this example, under `contracts/`, agents whose names start with `release-` can't edit, and a person must approve. Everywhere else, and for every other agent, agents work as reviewers in this workspace.

**Requiring a human decision.** A rule with `human` makes that action a person's job: an agent that tries it is told that a person must decide, and is asked to hand it over in the thread. A question or sign-off request can also be marked as needing a person, and then no agent can answer or approve it.

**An invalid file.** If `draftmesh.policy.yml` can't be read as a valid policy, agents may only read in that workspace until an owner fixes it. **Settings** → **Policy** shows the error.

The policy file is not a document: it is changed only in **Settings** → **Policy**, never through the editor or by an agent, and it is not included in a workspace export.

On an older server without policy files, **Settings** → **Policy** says *Policy files are not available on this server.*
