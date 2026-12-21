# ps4k-mcp

An MCP server for the [PerfectScale for Kubernetes](https://www.perfectscale.io/) public API. It lets an AI agent list clusters, find workload waste and risk, read node group and unevictable pod recommendations, review automation and realized savings, and read alerts.

The server is read-only by default. It runs locally over stdio, or as a hosted Streamable HTTP endpoint, from the same build.

## 1. Create a PerfectScale API token

1. In PerfectScale, open **More**, then **Settings**, then **API Tokens**, and select **Create Token**.
2. Select the **Read Only** role.
3. Copy the **Token ID** and the **Token Secret**. PerfectScale shows the secret only once.

PerfectScale allows 10 API requests per minute per token. Give this server its own token, so that other scripts do not spend its budget.

## 2. Run locally over stdio

Build the server once. It needs Node.js 22 or later.

```sh
git clone <this repository> ps4k-mcp
cd ps4k-mcp
npm ci
npm run build
```

### Claude Code

Register the server for your user:

```sh
claude mcp add perfectscale \
  --env PERFECTSCALE_CLIENT_ID=<token id> \
  --env PERFECTSCALE_CLIENT_SECRET=<token secret> \
  -- node /absolute/path/to/ps4k-mcp/dist/main.js
```

Inside this repository, the checked-in `.mcp.json` registers the same server for the project. It reads `PERFECTSCALE_CLIENT_ID` and `PERFECTSCALE_CLIENT_SECRET` from your shell environment, so export both before you start Claude Code.

### Claude Desktop

Add the server to `claude_desktop_config.json`. On macOS the file is in `~/Library/Application Support/Claude/`. On Windows it is in `%APPDATA%\Claude\`.

```json
{
  "mcpServers": {
    "perfectscale": {
      "command": "node",
      "args": ["/absolute/path/to/ps4k-mcp/dist/main.js"],
      "env": {
        "PERFECTSCALE_CLIENT_ID": "<token id>",
        "PERFECTSCALE_CLIENT_SECRET": "<token secret>"
      }
    }
  }
}
```

Restart Claude Desktop after you save the file.

### Cursor

Add the same `mcpServers` entry to `.cursor/mcp.json` in your project, or to `~/.cursor/mcp.json` for every project.

## 3. Run as a hosted HTTP endpoint with Docker

Build the image and run it with a bearer token that MCP clients must send:

```sh
docker build -t ps4k-mcp .
export PS4K_MCP_HTTP_TOKEN="$(openssl rand -hex 32)"
docker run --rm -p 3000:3000 \
  -e PERFECTSCALE_CLIENT_ID -e PERFECTSCALE_CLIENT_SECRET -e PS4K_MCP_HTTP_TOKEN \
  ps4k-mcp
```

The MCP endpoint is `POST /mcp`. `GET /healthz` answers `200` without authentication.

The server speaks plain HTTP. Terminate TLS in a proxy or a load balancer in front of it, so that the bearer token and the results do not cross the network in clear text.

Connect Claude Code to it:

```sh
claude mcp add --transport http perfectscale https://ps4k.example.internal/mcp \
  --header "Authorization: Bearer <PS4K_MCP_HTTP_TOKEN>"
```

The image binds to `0.0.0.0`. On any address other than loopback the server refuses to start without `PS4K_MCP_HTTP_TOKEN`. The token must be at least 16 visible ASCII characters with no space and no comma, which the `openssl` command above satisfies. One exception exists. Some platforms, such as Cloud Run with IAM, authenticate callers in a proxy and use the `Authorization` header for their own token. There, set `PS4K_MCP_HTTP_BEHIND_PROXY=true` instead of a token. The server then checks no token and logs a warning at startup. It refuses to start with both a token and that flag, because it could never check the token.

When `PS4K_MCP_HTTP_PORT` is unset, the server listens on `PORT` if the platform sets it, as Cloud Run does.

All HTTP callers share one PerfectScale token, one rate budget and one cache. The delete switch applies to every caller.

## Configuration

<!-- config-table:start -->
| Variable | Mode | Default | Meaning |
| --- | --- | --- | --- |
| `PERFECTSCALE_CLIENT_ID` | both | required | API token ID. |
| `PERFECTSCALE_CLIENT_SECRET` | both | required | API token secret. Never logged or returned. |
| `PERFECTSCALE_BASE_URL` | both | `https://api.app.perfectscale.io/public/v1` | Set for a self-hosted edition. Must be `https`, or `http` to a loopback host only, with no query string, fragment or user name and password. |
| `PS4K_MCP_ALLOW_DELETE` | both | `false` | `true` registers `ps_delete_cluster`. The token then needs a role above Read Only. |
| `PS4K_MCP_CACHE_TTL_SECONDS` | both | `300` | How long a fetched result is reused. |
| `PS4K_MCP_MAX_WAIT_SECONDS` | both | `30` | Longest one tool call waits for the rate limit, in total. A call that would wait longer fails with the reset time. |
| `PS4K_MCP_MAX_RESULT_CHARS` | both | `24000` | Size budget of one tool result. |
| `PS4K_MCP_HTTP_HOST` | http | `127.0.0.1` | Bind address in `http` mode. |
| `PS4K_MCP_HTTP_PORT` | http | `3000` | Port in `http` mode. |
| `PORT` | http | none | Port in `http` mode when `PS4K_MCP_HTTP_PORT` is unset. Cloud Run sets it. |
| `PS4K_MCP_HTTP_TOKEN` | http | none | Bearer token MCP clients must send. At least 16 visible ASCII characters, with no space and no comma. Required on a non-loopback host unless `PS4K_MCP_HTTP_BEHIND_PROXY=true`. |
| `PS4K_MCP_HTTP_BEHIND_PROXY` | http | `false` | `true` lets a non-loopback host start without a token, for platforms whose proxy authenticates callers and owns the `Authorization` header (for example Cloud Run with IAM). It cannot be combined with `PS4K_MCP_HTTP_TOKEN`. |
<!-- config-table:end -->

## Tools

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

Four conventions hold for every tool:

- `cluster` takes a cluster name or UID. The server resolves both from the cached cluster list, trying the UID first and the name second. A tool that reads one cluster, such as `ps_list_workloads`, refuses a reference the list does not know. The realized savings tools, the alert filters and the automation events send such a reference as a UID and name it under `unresolved_clusters`, so a deleted cluster that realized savings still reports can be queried.
- Every list tool takes `limit` and `cursor`. A result that has more rows carries `next_cursor`. Pass it as `cursor` and keep every other argument unchanged.
- Every result is one compact JSON document. It ends with `meta.as_of` (when the data was fetched) and `meta.api_budget` (requests left this minute, and seconds until the window resets).
- A result that would exceed `PS4K_MCP_MAX_RESULT_CHARS` is cut. A list returns fewer rows and a `next_cursor`. A single record drops its largest keys, names them under `omitted`, and always keeps the keys that identify it.

### Rate limit and cache

PerfectScale allows 10 requests per minute for the whole token. The server caches every response for `PS4K_MCP_CACHE_TTL_SECONDS`, and identical calls made at the same time share one request. Listing, summarizing and opening workloads of one cluster costs one workloads request. When the budget is spent, a call waits for the next window if it opens within `PS4K_MCP_MAX_WAIT_SECONDS`. Otherwise the call fails at once without sending that request, and says how many seconds to wait. One tool call waits at most that long in total, however many requests it makes. After PerfectScale answers `429`, the server sends nothing until the time that answer names, or for 60 seconds when it names none.

### Deleting a cluster

`ps_delete_cluster` removes a cluster from PerfectScale. It does not touch the Kubernetes cluster. The tool exists only when `PS4K_MCP_ALLOW_DELETE=true`, and it needs a token with a role above Read Only. The call must repeat the cluster's exact name in `confirm_name`.

## Adding an endpoint

Each file in `src/domains/` owns one part of the API: its wire schemas, its endpoints and its tools. To expose a new PerfectScale operation, edit only the domain file it belongs to.

1. Declare the endpoint in that file's `endpoints` object. Use `read` for a single response, `paged` for a paged list with its dialect (`SNAKE_BODY`, `CAMEL_QUERY` or `CAMEL_BODY`), or `write` for a change. The compiler checks the path parameters against the path string.
2. Declare a tool with `readTool` or `listTool`. A list tool gets `limit` and `cursor` from `listTool`. Call `ps.read` or `ps.readPage`, and build the result with `record` or `rows`. Pass `record` the `identity` keys, which the size budget never drops. A read tool cannot call a write endpoint. A write needs `destructiveTool`, which is registered only when the operator allows it.
3. For a new domain file, add one line to `src/domains/index.ts`.
4. Run `npm run docs` to regenerate the tables in this README, and `UPDATE_SNAPSHOT=1 npm test` to update the tool catalog snapshot.

`npm test` then checks the rest. The coverage test requires every operation in `spec/operations.json` to be an endpoint, the auth call, or an entry in `notExposed` with a reason. The fake API in the tests rejects any request whose path, query parameter or body key the spec does not declare. When PerfectScale publishes new operations, run `npm run spec:refresh` to regenerate `spec/operations.json` from the published docs.

## Development

```sh
npm ci
npm test        # type-check, build, and run every test against a fake PerfectScale API
npm run docs    # regenerate the README tables
```

The tests never call the real PerfectScale API.
