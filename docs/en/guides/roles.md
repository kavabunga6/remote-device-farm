# Roles and permissions

[Documentation](../README.md) · [Administration](administration.md)

Open **Administration → Roles and permissions**, click **New role**, give it a name and select the actions it should allow. Save it, then use the shield button under **Users** to assign it. Each user has one role, including people who sign in with LDAP or OIDC.

## Choose permissions

| Area | Actions you can grant separately |
| --- | --- |
| Sessions | View personal and shared sessions, start and queue requests, end personal sessions, send input, use the console, transfer files and install apps, connect external ADB, configure the environment, share links and read Logcat |
| All sessions | View, control or forcibly stop other users' sessions |
| Launch options | Change resources and settings. Overriding a profile's restrictions requires an additional permission. |
| Nodes | View capabilities, configure nodes, clean devices, remove nodes, connect agents and manage agent tokens |
| Profiles | View, create, edit, enable and remove profiles |
| Images | View the catalog, build, cancel, download to nodes and configure the builder and registry |
| Users | View, create, edit, reset passwords and delete accounts |
| Roles and permissions | View, create, edit, delete and assign roles |
| Teams | View teams and edit their members, quotas and allowed profiles |
| Usage history | See slot utilization and session statistics |
| Journal | Read audit events, startup and shutdown history, diagnostics and the service log |
| Tokens | Manage personal API tokens and webhooks, with separate control over system tokens |

A new role starts with no permissions. Enabling an action also enables the read permissions it needs. Removing a read permission clears dependent actions. The API checks the same permissions that determine which controls are visible.

The ability to see all sessions opens other users' screens in view-only mode. Controlling another user's device requires an additional permission. A shared link still restricts access according to its own mode.

## Built-in roles

- **Administrator** has every permission. You cannot edit or delete this role.
- **User** retains the standard actions for a person's own devices. You can edit its permissions, but its name and existence are fixed.
- **Custom roles** can be edited and removed. Assign another role to active users before deleting one. Deleted accounts retain their history.

During an upgrade, existing administrators and users receive their corresponding built-in roles. The last active administrator cannot be deleted or reassigned. The system account does not count toward that safeguard.

## Grant and revoke access

Changes to a role or its permissions apply to active sign-ins and personal API tokens. The farm closes screen and ADB connections, revokes temporary ADB access and cancels pending launch requests. Devices already running stay active. The audit log records the change.

The next LDAP or OIDC sign-in refreshes user details and preserves a manually assigned role. `ADMIN_SUBJECTS` determines the initial role for a new external account. The farm does not synchronize roles with directory groups. The first startup creates `LOCAL_ADMIN_USERNAME` as an administrator. A later manual role assignment survives server restarts.

## Review high-impact permissions

- **Advanced launch options** allow changes even when a profile prohibits overrides. Node limits still apply. The standard agent does not support privileged emulator containers.
- **Role management** can grant any permission, including administrator access.
- **System tokens** grant unrestricted API access regardless of the role of the person who created them.
- **Console and external ADB** give extensive access to Android. A user with these permissions can change files and settings even if an individual button is hidden.
- A user who can create accounts or reset passwords but cannot manage roles cannot use those actions to obtain a more powerful account.

Launch permissions still respect team limits, allowed profiles, node resources and permitted arguments. Only the built-in administrator role retains its exceptions to user quotas.

See the [permission catalog](../../../shared/permissions.json) for technical identifiers and [OpenAPI](../../api/openapi.yaml) for role endpoints. The shared dictionary and translations supply the labels shown in the interface.

## Self-registration

Open **Users → Self registration**. Choose the role new users will receive, review all its permissions and enable account creation. Registration is off by default. The sign-in page shows the registration link only when enabled.

The server accepts only a username and password from the registration request. It assigns the selected role, limits and team settings according to its current configuration. The built-in administrator role is unavailable here.

Changing this setting affects future accounts. To update existing users, reassign or edit their roles. Before removing the registration role, choose a replacement.

With LDAP or SSO, the identity provider handles account creation and local self-registration is unavailable.
