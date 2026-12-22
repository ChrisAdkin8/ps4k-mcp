# ps4k-mcp

Ask an AI assistant about the cost, waste and health of your Kubernetes clusters.

This is an MCP server for the [PerfectScale for Kubernetes](https://www.perfectscale.io/) public API. MCP, the Model Context Protocol, is the standard way to give an assistant such as Claude new tools. The server can list clusters, find wasteful or risky workloads, read node group and unevictable pod recommendations, review automation and realized savings, and read alerts.

It is read-only unless you [turn on the delete tool](#deleting-a-cluster).

- **Use it on your own computer:** follow the quick start below.
- **Host it for a team:** see [docs/hosting.md](docs/hosting.md).
- **Change the code:** see [CONTRIBUTING.md](CONTRIBUTING.md).

## Quick start with Claude Code

You need [Claude Code](https://code.claude.com/docs), Git, and a PerfectScale account with access to the Public API. It needs Node.js 22 or later. In PerfectScale, the Public API is part of the EXPERT package.

### 1. Create a PerfectScale API token

1. In PerfectScale, open **More**, then **Settings**, then **API Tokens**, and select **Create Token**.
2. Select the **Read Only** role.
3. Copy the **Token ID** and the **Token Secret**. PerfectScale shows the secret only once.

Give this server its own token. PerfectScale limits requests per token, so a shared one can run out.

### 2. Build the server

```sh
git clone https://github.com/ChrisAdkin8/ps4k-mcp.git
cd ps4k-mcp
npm ci
npm run build
```

### 3. Add it to Claude Code

Run this in the same folder, in bash or zsh. Copy the whole block, including the braces, which make the shell read all of it before it asks you anything.

If you use a self-hosted edition of PerfectScale, first add this line directly above the one that starts with `-- node`, with the API address of your edition: `--env PERFECTSCALE_BASE_URL=https://YOUR_API_ADDRESS \`

```sh
{
  printf 'Token ID: '; read -r PS_ID
  printf 'Token Secret: '; read -rs PS_SECRET; echo
  claude mcp add perfectscale --scope user \
    --env PERFECTSCALE_CLIENT_ID="$PS_ID" \
    --env PERFECTSCALE_CLIENT_SECRET="$PS_SECRET" \
    -- node "$PWD/dist/main.js"
  unset PS_ID PS_SECRET
}
```

Paste the ID and the secret when it asks, so that neither ends up in your shell history. The secret stays invisible.

`--scope user` makes the server available in all your projects. Without it, Claude Code adds the server to the current folder only. If you move the `ps4k-mcp` folder later, remove the server and add it again.

### 4. Check that it works

Open a folder other than `ps4k-mcp`, which has [its own entry](#working-inside-this-repository). Start `claude` there and accept the question about trusting the folder, if it asks. Then type:

> List my PerfectScale clusters.

If you see your clusters, you are done. If not, leave Claude Code and run this in the same folder:

```sh
claude mcp get perfectscale
```

`Connected` means that the server starts, so the token is the likely problem. For anything else, see [Troubleshooting](#troubleshooting).

## What to ask

- Which workloads in `prod` waste the most money?
- What CPU and memory does PerfectScale recommend for `checkout`, and how does that compare with its peak usage?
- Which pods stop nodes in `prod` from scaling down, and why?
- How much did automation save last month, by cluster?
- Which high-severity alerts are active?

## Other MCP clients

First do steps 1 and 2 of the quick start. Then add this entry to your client's configuration file. Replace all three values in capitals. To get the path, run `echo "$PWD/dist/main.js"` in the `ps4k-mcp` folder. On Windows, write it with forward slashes, for example `C:/Users/you/ps4k-mcp/dist/main.js`, because a backslash breaks the file. For a self-hosted edition of PerfectScale, also add `PERFECTSCALE_BASE_URL` to `env`, with its API address.

```json
{
  "mcpServers": {
    "perfectscale": {
      "command": "node",
      "args": ["REPLACE_WITH_FULL_PATH/dist/main.js"],
      "env": {
        "PERFECTSCALE_CLIENT_ID": "REPLACE_WITH_TOKEN_ID",
        "PERFECTSCALE_CLIENT_SECRET": "REPLACE_WITH_TOKEN_SECRET"
      }
    }
  }
}
```

| Client | Configuration file |
| --- | --- |
| Claude Desktop on macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop on Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Cursor, one project | `.cursor/mcp.json` in the project |
| Cursor, every project | `~/.cursor/mcp.json` |

If the file already has an `mcpServers` object, add only the `perfectscale` part to it. Restart the client after you save the file, then ask it to list your PerfectScale clusters. If the client cannot find `node`, replace `"node"` with the full path that `command -v node` prints (`where node` on Windows).

## Privacy and security

- **Results go to your assistant's AI model.** They include cluster, namespace and workload names, labels, annotations and costs. They also include the names of people who created alert rules or muted findings, and notification settings. Check that your organization allows this.
- **Your token secret is stored as plain text** in your client's configuration. Claude Code uses `~/.claude.json`. Do not commit or share that file.
- **The server hides its own credentials.** It removes the token secret and its access tokens from results and logs. It does not remove anything else, such as a password that somebody put in a label.
- **The server contacts only the PerfectScale API**, at the address in `PERFECTSCALE_BASE_URL`. It sends no usage data anywhere else.
- **Text in your cluster can try to mislead the model**, for example a label that contains instructions. Use a Read Only token, so that a misled model cannot change anything in PerfectScale.

If a secret leaks, delete that token in PerfectScale and create a new one.

## Troubleshooting

| What you see | Likely cause | What to do |
| --- | --- | --- |
| `Connection closed` or `Failed to connect` | The path to `dist/main.js` is wrong, the server is not built, or a setting is missing. | Run `claude mcp get perfectscale` and check the path. If it is wrong, remove the server and repeat step 3 of the quick start in the right folder. If it is right, [start the server by hand](#start-the-server-by-hand). |
| `Not checked (folder not trusted)` | Claude Code does not trust this folder yet. | Run `claude` in the folder, accept the question, and check again. |
| `PerfectScale refused the API credentials` | The token ID or secret is wrong, or was deleted. Inside this repository, the two variables may not be set. | Remove the server and add it again with a valid token. Inside this repository, see [below](#working-inside-this-repository). |
| `PerfectScale denied access (403)` | Your PerfectScale package may lack the Public API, or the token's role is too low. | Ask your PerfectScale administrator. |
| `rate limit reached` or `HTTP 429` | The token has used its requests for this minute. | Wait for the number of seconds in the message. |
| `reached its time limit` | PerfectScale was slow, or the call had to wait for the rate limit. | Try again later. |
| `The call to PerfectScale failed or timed out` | A network problem, a proxy or firewall, or a PerfectScale outage. | Check that this computer can reach the API address, then try again. |
| `a shape this server does not understand` | PerfectScale changed its API, or this server has a bug. | Update the server. If the message remains, open an issue and include it. |
| `Not found`, with a list of cluster names | The cluster name is misspelled, or the token cannot see that cluster. | Use a name from the list. |

To remove the server from Claude Code, run `claude mcp remove perfectscale --scope user`.

### Update the server

Run this in the `ps4k-mcp` folder, then reconnect with `/mcp` in Claude Code or restart your client:

```sh
git pull
npm ci
npm run build
```

### Start the server by hand

Run this in the `ps4k-mcp` folder. The dummy values are enough to start it:

```sh
PERFECTSCALE_CLIENT_ID=x PERFECTSCALE_CLIENT_SECRET=x node dist/main.js
```

A healthy server prints a line that contains `serving_stdio`, then waits. Press Ctrl+C to stop it. `Cannot find module` means that you need to build it. Any other problem is named in the output.

### Working inside this repository

The repository has its own `.mcp.json`, which also defines a server called `perfectscale`. When you start `claude` in this folder, it asks you to approve that entry. If you decline, your own entry stays in use. If you approve, the repository's entry replaces the one you added with `--scope user`, in this folder only.

The repository's entry reads the token from your shell, so build the server and set both variables before you start Claude Code here:

```sh
{
  printf 'Token ID: '; read -r PERFECTSCALE_CLIENT_ID
  printf 'Token Secret: '; read -rs PERFECTSCALE_CLIENT_SECRET; echo
  export PERFECTSCALE_CLIENT_ID PERFECTSCALE_CLIENT_SECRET
  claude
}
```

An entry added without `--scope user` while you were in this folder overrides both. To remove it, run `claude mcp remove perfectscale --scope local`.

## Tools

You do not need to learn these. The assistant picks a tool from your question.

<!-- tool-table:start -->
| Tool | What it answers | Arguments (`?` optional) |
| --- | --- | --- |
| `ps_list_clusters` | List the Kubernetes clusters PerfectScale monitors, with UID, name, cloud, region and last data time. | `name_contains?`, `limit?`, `cursor?` |
| `ps_get_cluster` | One cluster's details and its carbon emission figures. | `cluster`, `period?` |
| `ps_delete_cluster` (only with `PS4K_MCP_ALLOW_DELETE=true`) | Remove a cluster from PerfectScale. | `cluster_uid`, `confirm_name` |
| `ps_list_workloads` | Workloads of one cluster ranked by waste, cost or risk, with filters. | `cluster`, `period?`, `expand_ephemeral?`, `namespace?`, `name_contains?`, `type?`, `issue?`, `min_severity?`, `indicator?`, `automation?`, `labels?`, `sort_by?`, `order?`, `view?`, `limit?`, `cursor?` |
| `ps_summarize_workloads` | Roll one cluster's workloads up by namespace, type, automation status, indicator or a label, with cost, waste and savings per group. | `cluster`, `period?`, `expand_ephemeral?`, `group_by?`, `namespace?`, `name_contains?`, `type?`, `issue?`, `min_severity?`, `indicator?`, `automation?`, `labels?`, `sort_by?`, `order?`, `limit?`, `cursor?` |
| `ps_get_workload` | Everything about one workload: per-container usage percentiles, current and recommended requests and limits, indicators, labels and cost. | `cluster`, `workload_id`, `period?`, `expand_ephemeral?` |
| `ps_list_node_groups` | InfraFit node groups of a cluster with utilization, cost and a compact view of the node-type or Karpenter recommendations. | `cluster`, `period?`, `has_recommendations?`, `autoscaler?`, `include_muted?`, `recommendation_limit?`, `limit?`, `cursor?` |
| `ps_get_node_group` | One node group in full, including recommended node types or the Karpenter change list and patched NodePool. | `cluster`, `node_group`, `period?`, `recommendation_limit?` |
| `ps_list_unevictable_pods` | Pods that block node scale-down in a cluster. | `cluster`, `namespace?`, `reason?`, `node_group?`, `min_blocked_cost_hourly?`, `labels?`, `muted?`, `order?`, `limit?`, `cursor?` |
| `ps_get_unevictable_pod` | One unevictable pod in full: every reason with its remediation, the nodes it blocks, and its scheduling spec. | `cluster`, `pod_id` |
| `ps_list_unevictable_mutes` | Workloads whose unevictable findings are muted in a cluster, with who muted them and the note. | `cluster`, `limit?`, `cursor?` |
| `ps_list_automation_events` | Audit log of what PerfectScale automation did (in-place resizes, evictions, pod recreation) in the last 30 days, with the resource change of each action. | `from?`, `to?`, `cluster?`, `namespace?`, `limit?`, `cursor?` |
| `ps_realized_savings_summary` | Cost that PerfectScale automation saved over a date range, for the whole tenant or narrowed to a cluster, namespace or workload. | `start_date?`, `end_date?`, `cluster?`, `namespace?`, `workload_id?` |
| `ps_realized_savings_breakdown` | Realized savings per cluster, per namespace of a cluster, or per workload of a namespace, sorted. | `start_date?`, `end_date?`, `group_by`, `cluster?`, `namespace?`, `only?`, `pricing_source?`, `workload_type?`, `sort_by?`, `order?`, `limit?`, `cursor?` |
| `ps_list_alerts` | Resilience, cost and waste alerts with filters and sorting. | `filters?`, `exclude?`, `sort_by?`, `order?`, `limit?`, `cursor?` |
| `ps_alert_summary` | Number of active alerts by type: resilience, cost and waste. | none |
| `ps_list_alert_filter_values` | Distinct values present in alerts for one filter field, for example which namespaces or indicators currently have alerts. | `field`, `search?`, `filters?`, `limit?`, `cursor?` |
| `ps_list_alert_rules` | Alert rules of the tenant: name, level, scope, granularity and thresholds. | `limit?`, `cursor?` |
| `ps_get_alert_rule` | Full configuration of one alert rule: targets, period, threshold and notification channels. | `rule_id` |
<!-- tool-table:end -->

### How the tools behave

- **Clusters:** `cluster` takes a name or a UID. An unknown one is refused, and the message lists the known clusters.
- **Long lists:** a list with more rows returns `next_cursor`. Pass it back as `cursor` and keep every other argument the same.
- **Fresh or cached:** each result says when its data was fetched (`meta.as_of`) and how many requests are left (`meta.api_budget`).
- **Large results:** a result over the size limit is cut. A list returns fewer rows and a `next_cursor`. A single record drops its largest parts and names them under `omitted`.
- **Money** is in US dollars.

Two details apply only to `ps_realized_savings_breakdown`:

- It can report deleted clusters. With `group_by: cluster`, `only` therefore accepts a cluster that is not in the list, treats it as a UID, and names it under `unresolved_clusters`.
- If you give no dates, a `cursor` stops working at midnight UTC, when the default date range moves.

### Rate limit and cache

PerfectScale documents a default limit of 10 requests per minute for each token. The server starts from that number and follows the limit that PerfectScale reports.

- **Fewer requests:** the server reuses each response for up to 5 minutes. Listing, summarizing and opening the workloads of one cluster costs one workloads request.
- **When the requests run out:** a call waits up to 30 seconds for more. If the wait would be longer, it fails at once and says how long to wait.
- **After an HTTP 429:** the server sends nothing until the time PerfectScale gives, or for 60 seconds if it gives none.
- **Time limit:** a call ends after 50 seconds at most, because many MCP clients give up after 60.

You can change the cache time, the wait and the time limit in the [configuration](#configuration).

## Configuration

Set these as environment variables, in the same place as the token:

- **Claude Code:** run `claude mcp remove perfectscale --scope user`. Then repeat [step 3](#3-add-it-to-claude-code) with one more line for each setting, directly above the line that starts with `-- node`. For example: `--env PS4K_MCP_CACHE_TTL_SECONDS=60 \`
- **Other clients:** add the setting to `env` in the configuration file, and restart the client.

Only the first two variables in the table are required. "Mode" says whether a variable applies to a local server (`stdio`), a [hosted one](docs/hosting.md) (`http`), or both.

<!-- config-table:start -->
| Variable | Mode | Default | Meaning |
| --- | --- | --- | --- |
| `PERFECTSCALE_CLIENT_ID` | both | required | API token ID. |
| `PERFECTSCALE_CLIENT_SECRET` | both | required | API token secret. Never logged or returned. |
| `PERFECTSCALE_BASE_URL` | both | `https://api.app.perfectscale.io/public/v1` | Set for a self-hosted edition. Must be `https`, or `http` to a loopback host only, with no query string, fragment or user name and password. The server follows no redirect from it. |
| `PS4K_MCP_ALLOW_DELETE` | both | `false` | `true` registers `ps_delete_cluster`. The token then needs a role above Read Only. |
| `PS4K_MCP_CACHE_TTL_SECONDS` | both | `300` | How long a fetched result is reused. |
| `PS4K_MCP_MAX_WAIT_SECONDS` | both | `30` | Longest one tool call waits for the rate limit, in total. A call that would wait longer fails with the reset time. |
| `PS4K_MCP_CALL_TIMEOUT_SECONDS` | both | `50` | Longest one tool call runs, in total: rate limit waits, requests and retries together. A call that reaches it fails and says so. Keep it below the tool timeout of your MCP client, which is often 60 seconds. |
| `PS4K_MCP_MAX_RESULT_CHARS` | both | `24000` | Size budget of one tool result. |
| `PS4K_MCP_HTTP_HOST` | http | `127.0.0.1` | Bind address in `http` mode. |
| `PS4K_MCP_HTTP_PORT` | http | `3000` | Port in `http` mode. |
| `PORT` | http | none | Port in `http` mode when `PS4K_MCP_HTTP_PORT` is unset. Cloud Run sets it. |
| `PS4K_MCP_HTTP_TOKEN` | http | none | Bearer token MCP clients must send. At least 16 visible ASCII characters, with no space and no comma. Required on a non-loopback host unless `PS4K_MCP_HTTP_BEHIND_PROXY=true`. |
| `PS4K_MCP_HTTP_BEHIND_PROXY` | http | `false` | `true` lets a non-loopback host start without a token, for platforms whose proxy authenticates callers and owns the `Authorization` header (for example Cloud Run with IAM). It cannot be combined with `PS4K_MCP_HTTP_TOKEN`. |
<!-- config-table:end -->

## Deleting a cluster

`ps_delete_cluster` removes a cluster from PerfectScale. It does not touch the Kubernetes cluster itself. The tool does not exist unless you set `PS4K_MCP_ALLOW_DELETE=true`, and it needs a token with a role above Read Only.

> [!WARNING]
> The call must repeat the cluster's exact name. That catches a wrong UID, but it does not stop a misled model, because the model can look the name up. Text in labels or notes can tell a model to delete a cluster.

To stay safe:

- Leave the tool off unless you need it, and turn it off again afterwards.
- Use a client that asks before it runs a tool marked as destructive. This tool carries that mark (`destructiveHint: true`).

Every delete is logged before it runs and again with its outcome. If a delete is cut off by the time limit, the message says that it may still have happened. Check with `ps_list_clusters` before you try again.

## License

No license is granted. `package.json` marks this project `UNLICENSED`, so ask the owner before you use, copy or share the code.
