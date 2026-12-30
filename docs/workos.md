# Setting up WorkOS

[WorkOS](https://workos.com/docs/authkit) connects a company's own sign-in (SAML) and its directory (SCIM) to
DraftMesh. This page is for whoever deploys the server. It covers what to set up in the
[WorkOS dashboard](https://dashboard.workos.com/), and above all how to create and look after the API key.

[configuration.md](configuration.md#workos) describes the settings themselves, and how DraftMesh follows an
organization once it runs.

The Deployer below is the [GordoLabs Deployer](https://github.com/GordoLabs/gordolabs-deployer), an app that sets up a
DraftMesh server. The advice on environments and keys also holds for other products you set up with it.

## In short

- **Use the Production environment** for a server people work on, and Staging only for trying things out.
- **Make one key per server,** and name it after the server.
- **Take the key and the client ID from the same application.**
- **Keep DraftMesh in a WorkOS project of its own** if you also use WorkOS for another product.
- **Treat the key like an administrator's password.** It can read and change everything in its environment.

## 1. Choose the environment

A WorkOS project has a Staging and a Production environment. Keys, organizations, users and connections
belong to one of them and don't carry over, so choose before you set anything up.

- **Production** is for a server people work on. WorkOS turns it on once you add a payment method, and
  charges for SSO and directory connections there. Check [its prices](https://workos.com/pricing) first.
- **Staging** is free. WorkOS allows it for development and testing only.

An API key reaches everything in its environment, also what belongs to your other products. If you use
WorkOS for one, [create a project](https://workos.com/docs/authkit/projects) for DraftMesh. A second
application in the same environment is not enough: applications share the users, the organizations and what a
key can reach. A separate project has its own users and organizations, so you set up SSO there again.

## 2. Create the API key

1. In the dashboard, choose the project and environment from step 1.
2. Open [API keys](https://dashboard.workos.com/api-keys) and create a key. Name it after the server, such as
   `docs.example.com`, so that you know later which one you can delete.
3. If WorkOS asks for an **application**, choose the one DraftMesh signs in with. It asks only when the
   environment has more than one.
4. Copy the key, which starts with `sk_`. WorkOS shows a Production key only once. If you lose it, create
   another.
5. Copy the **client ID** of the same application, which starts with `client_`.

Don't use the key Staging starts with, or a key another service uses: you could not replace it without
breaking the other one.

## 3. Give the key to DraftMesh

**With the Deployer**, choose **WorkOS** in the sign-in step and paste the client ID and the key. When you
deploy, it uses the key to add the server's redirect addresses to WorkOS. The review shows them first, and
names any that the key may not add.

**Without it**, set the key as `DRAFTMESH_WORKOS_API_KEY` in the server's environment rather than in
`draftmesh.config.yml`, and add the addresses [by hand](configuration.md#workos).

The server keeps using the key, to finish each sign-in and to read who is in the organization. Don't
delete it in WorkOS while the server runs.

## 4. Choose who gets in

1. Open [Organizations](https://dashboard.workos.com/organizations), create one for your company and verify
   its email domain.
2. Set up its SSO connection, and its directory if people should come and go with it.
3. Copy the organization's ID, which starts with `org_`, into the Deployer or `organizationId`.

Before you move a server that already has people on it, check that its owner is in the organization with
the **same email address** they use in DraftMesh. Otherwise the owner can't get into their account.

Without an organization ID, people join by invite.

## 5. Let AI tools sign in (optional)

Enter the AuthKit domain, such as `example.authkit.app`. In WorkOS, also turn on client registration for MCP,
under **Connect** and then **Configuration**. The Deployer adds the address for AI tools; by hand, it is
`<publicOrigin>/mcp`, as a resource indicator.

A Deployer server has no AI tools, so it has no such field.

## Look after the key

**Who can read it.** The server holds the key in a file only its administrator can read. It is also in the
Terraform state, in the Deployer's [record of the deployment](https://github.com/GordoLabs/gordolabs-deployer/blob/main/docs/guide.md#where-it-keeps-its-records), and,
on a cloud, in the startup script, which people with access to your cloud account may be able to read. Keep it
out of chats, tickets and Git.

**Replace it** when somebody who knew it leaves, or when it may have leaked:

1. Create a second key for the same application.
2. In the Deployer, open **Change settings**, then the sign-in step. Enter the new key and deploy. On a cloud
   this replaces the server, so the site is offline for a few minutes; the documents stay. Without the
   Deployer, change `DRAFTMESH_WORKOS_API_KEY` and restart.
3. Check that you can sign in.
4. Delete the old key in WorkOS.

If the key has leaked, delete it first. Nobody can sign in until the new one is deployed, but nobody can
use the old one either.

## When something does not work

| What you see | What to check |
|---|---|
| The Deployer says WorkOS did not accept the API key | The key was deleted or not copied whole. Create another. |
| The review lists addresses to add by hand | The key may not read or add them. Add them in the application's **Redirects**, then deploy. |
| WorkOS says the redirect address is not valid | The client ID and the key belong to different applications, so the address was added to the other one. |
| Nobody can sign in after a key was deleted | Create a key and deploy it, as above. To get in without WorkOS, choose **Email and password** in the Deployer: passwords from before the switch still work. |
| Someone who should have access can't sign in | They must be an active member of the organization, in the same environment as the key. |
