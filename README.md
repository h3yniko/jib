# jib

## Install

```sh
npm install -g deployjib
```

This installs the `jib` CLI.

## Update

**Version 4 of config.yml requires a manual migration.** The previous CLI cannot read the new file. Back up the config and app state, pause the watcher and any notification timer, and install the matching CLI and config together. `jib migrate` handles server setup. It does not convert older app definitions. Once the configuration is on version 4, use `jib update` for normal updates.

## Configuration

```yaml
config_version: 4
poll_interval: 5m
credentials:
  company:
    provider: github
    type: deploy-key
apps:
  website:
    repo: org/website
    credentials: company
    domains:
      - host: example.com
        service: web
  cache:
    image: redis:alpine
```

Choose exactly one of `repo` (a Git repository) or `image`. A repository can specify `branch` and one or more `compose` files. An image uses a managed single-service Compose project by default. Jib passes the app environment to that container. For a domain on a generated image service, set `port` to the container’s TCP port. Only Git repositories are polled. See the [examples](samples/config.yml).

```sh
jib credentials setup
jib credentials list --json
jib add website --repo org/website --credentials company --domain host=example.com,service=web
jib add cache --image redis:alpine --persist /data
jib status website --json
jib env list website --json
```

Use `jib credentials remove <name>` to delete unused credentials and their local files. GitHub credentials use `provider: github` with `type: deploy-key` or `type: app` and a numeric `app_id`. Use the GitHub owner/name shorthand for authenticated GitHub repositories. For private images, use `provider: docker` and a matching registry hostname in `registry`. Setup stores the login in a separate access-controlled Docker configuration under the Jib secrets directory. Removing local credentials does not revoke access at the provider.

Run `jib status [app]`, `jib env list [app]`, `jib credentials list`, `jib cloudflared status`, `jib notifications status`, `jib init --check` or `jib update --check` with `--json` for machine-readable output. These commands return one JSON value on stdout or an error object on stderr with a nonzero exit code. App health is reported in the payload. Environment values stay masked.

### Migrating from v3

- Replace `sources` and each app's `source` with `credentials`, `driver` with `provider`, and GitHub `key` with `deploy-key`. An image no longer needs `repo: local` or a branch. Move local-only projects into Git or use a container image.
- Move `modules.cloudflared` to `cloudflared`. Use `notifications: false` to opt out, or an object with `provider: telegram`, `chat_id`, `daily_at` and `timezone`. Keep the bot token separate. Omission leaves optional setup pending.
- Move HTTP probes into Compose `healthcheck` definitions and remove `health`. Remove `services` after checking the default Compose selection and its dependencies. Use Compose profiles for optional services. Jib runs Compose with `--wait --wait-timeout 180`. A service with a health check must become healthy. Other long-running services must be running. A completed migration must exit successfully and be declared with `condition: service_completed_successfully`.
- Replace each domain's old `port` with its former `container_port`. Omit `port` when Compose declares exactly one distinct TCP target via `ports` or `expose`. Specify the target service when several are active. Check legacy host-only routes manually. Jib allocates loopback host ports and shares bindings for aliases targeting the same app, service and container port.
- To preserve existing host bindings, merge `routes` (entries with `host`, `service`, `port` and `host_port`) and the active Compose `services` list into each app's existing state JSON before cutover. Preserve revision history and fingerprints. Once deployed, Jib records the active service names from the resolved Compose model for status checks.
- Set `config_version: 4`. Verify the new CLI with `jib status --json` before starting the watcher. To roll back, restore the previous CLI, config and state together.

Jib checks the merged Compose configuration before starting or rebuilding. Use named volumes for persistent data. Host bind mounts, ambiguous routes and conflicting image tags stop the operation. Each hostname must belong to a single route. Jib-managed backend ports bind to `127.0.0.1` for direct and tunnel routes on the next recreation. Ports on services without managed mappings follow the app's Compose files.

## Docker build cache

`sudo jib migrate` configures Docker's default builder GC target to 10% of the **total filesystem capacity** containing Docker's data directory, capped at 20 GB. It does not use current free space, which fluctuates, or override existing GC targets, disabled GC, or custom policies. This is a one-time setting; resize the disk or move Docker's data directory and you may need to adjust it manually.

The migration preserves other `/etc/docker/daemon.json` settings and does **not** prune cache or restart Docker. Schedule `sudo systemctl restart docker` to activate a new setting; this may interrupt running containers. GC is not a hard quota and cannot remove cache still marked in use. Journald retention is configured separately.

## Applying configuration changes

`jib add` deploys the inspected revision. If the checkout moves, inspect it again by rerunning add. Failed registration preserves existing checkouts. Move any conflicting `.env` file aside first. Explicit `jib remove` still removes the app checkout.

`jib env set` stores a literal single-line value. Use shell quoting to pass dollar signs and spaces unchanged. Use repeatable `jib add --env KEY=VALUE` for both runtime and build inputs. For user-supplied Compose files, Compose controls where values are used. Existing hand-written expressions remain intact when you edit a different key.

Edit `/opt/jib/config.yml`, then run `jib restart <app>` (or `jib start <app>`). Both recreate containers using current Compose and managed env inputs, run configured health checks, and reconcile nginx routes and global ingress settings. Changing a hostname removes its old route; an empty `domains` list removes all routes for the app. Missing or manually edited generated nginx files are repaired. Unchanged nginx files do not trigger a reload.

`jib pull <app>` syncs the Git checkout without building or restarting containers. Use `--ref` to select a branch, tag or commit. Pulling does not mark a revision as deployed. The watcher continues to follow the configured branch.

`jib rebuild <app>` builds from the local checkout and recreates containers without syncing source. After a successful rebuild, Jib records the checked-out commit or configured image as deployed. To apply the latest source manually, run `jib pull <app> && jib rebuild <app>`.

For one-off migrations, define a Compose dependency with `condition: service_completed_successfully` as shown in [the sample](samples/hookapp/docker-compose.yml). Compose starts dependencies in the declared order.

Start and restart do not build. If resolved build inputs changed, they apply runtime and routing changes, then exit with a message requiring a rebuild. Existing installations have no recorded build baseline until their first successful build, so build-backed apps may receive that message once after upgrading.

Config and managed input files remain authoritative. State files store fingerprints of successfully applied build, runtime, and ingress stages, without storing resolved env values. Failures return an error and leave incomplete stages pending for the next command. Changing a runtime-only env value does not require rebuilding; a value used in Compose build arguments does.

Config-only edits take effect on the next start, restart, rebuild, or automatic deployment. The watcher continues to deploy on source revisions; it does not automatically start stopped apps after config edits. Source code and Dockerfile changes require a rebuild. DNS, certificates, and Cloudflare-managed tunnel hostnames must be configured separately.

The watcher remembers the latest automatic attempt and skips that revision across polls and watcher restarts. It records the SHA before starting deployment, so failed or interrupted attempts are not automatically retried. A different revision is attempted on the next poll unless it is currently deployed. Use `jib pull <app> --ref <sha> && jib rebuild <app>` to retry the same revision manually. Only the latest automatic attempt is remembered, so an older revision can be attempted again after another revision has been attempted.

## Releases

<!-- Preset v9 is intentional: v10 needs a newer writer than semantic-release currently ships. -->

Pushes to `main` release automatically after lint, typecheck, tests, and build pass. Version bumps use Conventional Commits:

- `fix:` or `perf:` → patch
- `feat:` → minor
- `!` after the type/scope (e.g. `feat!:` or `fix(cli)!:`), or a `BREAKING CHANGE:` footer → major

The highest bump among commits since the last release wins. Other commits, such as `docs:`, `chore:`, or `ci:`, do not trigger a release unless they declare a breaking change.

semantic-release publishes to npm using the existing trusted publisher for `release.yml`, then creates a matching GitHub release. Version tags are created automatically; pushing a tag does not publish anything. The package version is set only in CI, and `prepack` rebuilds the CLI with that version.
