# octroi

Short-lived GitHub App tokens for your GitHub Actions workflows, from a small Cloudflare Worker that you host yourself.

A workflow proves with its OIDC token which repository, workflow and branch it is. octroi checks that against your rules and returns a GitHub App token for that one repository. The token lasts an hour at most, and is revoked when the job ends. The app's private key is stored once, on your Worker, instead of in every repository.

> [!NOTE]
> octroi is new. Until 1.0, a release may change the rules file or the action's inputs. Its notes say what to do.

## Do you need it?

GitHub does not start workflows for what a job pushes with its built-in `GITHUB_TOKEN`. Pull requests that a workflow opens then have no CI, so people store an app's key or a personal access token in each repository.

- **Your repositories belong to an organization:** look at GitHub's own [workload federation for GitHub Apps](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/workload-federation-in-github-apps) first. It needs no private key and no Worker. It is a public preview, limited to 10 workflows for each app, and it can't limit which of the app's permissions a workflow takes.
- **Your repositories belong to a personal account:** GitHub's way doesn't cover you, and octroi does.
- **You have only one repository:** a key in a [deployment environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) is simpler.

## Use it in a workflow

```yaml
jobs:
  upgrade:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # lets the job prove who it is
    steps:
      - uses: jdx/octroi@COMMIT # pin a full commit SHA
        id: octroi
        with:
          url: https://octroi.example.com
          rule: upgrade
      - uses: jdx/mise-action/upgrade@v5
        with:
          token: ${{ steps.octroi.outputs.token }}
```

The outputs are `token` and `expires-at`. The step fails when it gets no token. It does not fall back to `GITHUB_TOKEN`, because that would only show later, as pull requests without CI.

## Set it up

You need Node.js 24 or newer, [aube](https://aube.sh/installation), a Cloudflare account, and a browser on the same computer.

1. Get octroi and log in to Cloudflare:

   ```bash
   git clone https://github.com/jdx/octroi && cd octroi && aube ci && aube exec wrangler login
   ```

2. Create the GitHub App and the Worker. `../my-octroi` is a new folder for your settings, and `YOU` is the account that has the repositories:

   ```bash
   aubr setup ../my-octroi --owner YOU
   ```

   Run this on a computer that you trust with the key, because it passes through. Your browser opens GitHub with the app filled in, and you confirm it there. GitHub sends the key back to this command, which passes it on to the Worker without writing it to disk.

   The app may write contents and pull requests. For other permissions, repeat `--permission`, such as `--permission contents=write --permission issues=write`. Add `--permission workflows=write` if your workflows change files in `.github/workflows`. `--domain octroi.example.com` uses a domain that you have on Cloudflare, instead of a `workers.dev` address.

3. Install the app on your repositories, with the link that the command prints.

4. Add a rule to `../my-octroi/octroi.json`, as described below, and deploy:

   ```bash
   aubr deploy ../my-octroi
   ```

Keep `my-octroi` in a private repository. It has no secrets in it, but it says which workflows can do what.

## Rules

Without a matching rule nobody gets a token. A workflow names its rule, and can't ask for anything beyond it.

```json
{
  "worker": "octroi",
  "client_id": "Iv23...",
  "owners": { "YOU": 1234 },
  "rules": {
    "upgrade": {
      "repositories": { "YOU/app": 5678, "YOU/site": 9012 },
      "workflow": ".github/workflows/upgrade.yml",
      "events": ["schedule", "workflow_dispatch"],
      "permissions": { "contents": "write", "pull_requests": "write" }
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `repositories` | Who may use the rule, with GitHub's ID for each: `gh api repos/YOU/app --jq .id`. The ID decides, so a new repository under an old name gets nothing. Each token is only for the repository that asks. |
| `workflow` | The workflow file that started the run. |
| `ref` | The branch or tag of the run, `refs/heads/main` by default. It may end in `*`, such as `refs/tags/v*`. |
| `events` | What may have started the run. |
| `permissions` | What the token may do, with the [names of GitHub's API](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app). The app needs them too. |
| `environment` | Optional. The job's deployment environment, for example one that waits for an approval. |
| `job_workflow_ref` | Optional. The reusable workflow that the job is defined in, such as `YOU/shared/.github/workflows/upgrade.yml@refs/heads/main`. |

All conditions must match. `owners` lists the accounts that may appear, so a repository that is transferred to someone else stops working. `aubr validate ../my-octroi` checks the file, and deploying checks it too. A field that octroi doesn't know is an error, so a misspelled condition can't go unnoticed.

Be careful with these:

- **`pull_request_target`, `issue_comment` and `workflow_run`** run on the default branch and can be started by people without write access. List them only if the workflow handles that.
- **Another job with `id-token: write` in the same workflow** can use the rule too, also one that calls a reusable workflow. GitHub's OIDC token doesn't say the job's name. If the workflow has such a job, give the one that needs the token an `environment`, and name it in the rule. An environment without any settings is enough, as long as no other job uses it. Change the workflow first and the rule after it, once no older branch or run still needs a token: those keep the workflow that they started with.
- **A `ref` that ends in `*`** trusts everybody who can create such a branch or tag, with the workflow file they put there. Protect those names with a ruleset.

## What it protects, and what it doesn't

- Someone who copies a token can use it for one repository, until the job ends or for an hour at most.
- Someone who can change a workflow on a trusted branch gets what its rule allows, in that repository. They can't widen the rule.
- **Every step of the job can ask octroi for a token,** also a dependency's install script, because GitHub gives OIDC access to the whole job. Give the job only the steps it needs. A token that such a step gets for itself isn't revoked with the job, and works for an hour.
- **A token that may write contents and pull requests can change the default branch,** unless a ruleset on that branch asks for an approval of the most recent push and doesn't let the app bypass it. Whatever that branch deploys or publishes by itself is then in reach too.
- **Whoever can deploy to your Cloudflare account can take the app's key,** and with it reach every repository that the app is installed on. Cloudflare doesn't show the key again, but a changed Worker could send it out.
- An OIDC token that leaks can be used again until it expires, which is a matter of minutes, and only for the same repository, under any rule that the run fits.

## Operating it

**When a workflow is refused,** its log has a reference number. The reason stands under that number in the Worker's log, in the Cloudflare dashboard or with `aube exec wrangler tail octroi`. The log has the time and result of every request, and never a token. Once the OIDC token is checked, it also has the repository ID, the run ID and, if GitHub sent it, the job ID, and the rule if it exists. `gh api repos/YOU/app/check-runs/JOB_ID --jq .name` names the job. Two different jobs in one run, where only one needs a token, are a reason to look closer.

**When the Worker or GitHub is down,** the action tries four times and then fails. Run the job again later.

**To replace the app's key,** make a new one in the app's settings on GitHub. An app can have several, so nothing stops working in between. Store it, run a workflow, then delete the old key on GitHub and the downloaded file:

```bash
aubr key ../my-octroi < downloaded.pem
```

If a key has leaked, delete it on GitHub first. Workflows fail until the new one is stored.

**To update the Worker,** pull the newest octroi and deploy again. A new release never changes your Worker by itself. Its notes say when you should deploy.

**Limits:** 60 requests a minute from one address, and 60 from one repository. Cloudflare counts approximately and for each of its locations.

## Development

```bash
aube ci && aubr check && aube test
```

The tests use made-up keys and a fake GitHub. One of them runs the Worker in Cloudflare's own runtime. CI also runs the action with a real OIDC token.

## License

MIT

### Releases

octroi releases with [communique](https://communique.jdx.dev/guide/release-branches), but takes no token from octroi for it. Such a token could change `main`, and whatever is on `main` is deployed next to the app's key. So a maintainer starts and finishes a release by hand:

1. Start it. This takes the newest commit of `main` that passed CI, and puts it on `release/VERSION`:

   ```bash
   GITHUB_TOKEN=$(gh auth token) mise x communique@1.14.3 -- communique release start
   ```

   `--replace` starts an unpublished release again from a newer commit. Don't use it while the `publish` job of the old one runs.

2. The `release` workflow tests that branch, writes the notes and publishes. It deploys no Worker: that is always done by hand, with `aubr deploy ../my-octroi`.

3. Merge it back once the workflow has passed. `COMMIT` is the full hash of the commit that it tested:

   ```bash
   GITHUB_TOKEN=$(gh auth token) mise x communique@1.14.3 -- communique release finish --tested-commit COMMIT
   ```

No key is stored for this. The repository needs:

- the secrets `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and `ANTHROPIC_WORKSPACE_ID`, for [signing in to Anthropic without a key](https://communique.jdx.dev/guide/github-actions#anthropic-workload-identity-federation). They are IDs, not keys, and are secrets only to keep them out of the logs. The rule's subject must end in `:ref:refs/heads/release/*`
- merge commits allowed in its settings, because the tag has to stay in the history of `main`
- a ruleset for `release/**`, once more people can push here, that only lets the maintainers create and change those branches. Whoever pushes one brings their own `release.yml`, and could publish with it

### Rules for releases of other repositories

A repository that isn't deployed next to a key can let octroi start its releases and merge them back. These rules fit communique's [actions](https://communique.jdx.dev/guide/release-branches), with a `finish` job in the environment `octroi`:

```json
"release-start": {
  "repositories": { "YOU/app": ID },
  "workflow": ".github/workflows/start-release.yml",
  "events": ["schedule", "workflow_dispatch"],
  "permissions": { "contents": "write", "pull_requests": "write", "checks": "read", "statuses": "read" }
},
"release-finish": {
  "repositories": { "YOU/app": ID },
  "workflow": ".github/workflows/release.yml",
  "ref": "refs/heads/release/*",
  "events": ["push"],
  "environment": "octroi",
  "permissions": { "contents": "write", "pull_requests": "write" }
}
```
