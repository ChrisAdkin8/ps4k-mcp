# Host ps4k-mcp for a team

This guide runs the server as an HTTP endpoint in Docker. To use it only on your own computer, follow the [quick start](../README.md#quick-start-with-claude-code) instead.

**Know this first:** everyone who connects shares one PerfectScale token. They see the same data, and they share one request limit and one cache. If you turn on the delete tool, it is on for everyone.

## 1. Build the image

You need Git, Docker, `openssl`, and a [PerfectScale API token](../README.md#1-create-a-perfectscale-api-token). Run every command in this guide in bash or zsh.

```sh
git clone https://github.com/ChrisAdkin8/ps4k-mcp.git
cd ps4k-mcp
docker build -t ps4k-mcp .
```

## 2. Create a server token

This is the password that MCP clients must send. It is not your PerfectScale token.

```sh
openssl rand -hex 32
```

Save the result in your secret manager. You need it in steps 3 and 6, and each time you replace the container.

## 3. Start the server

Copy the whole block, including the braces. It asks for the three values and does not keep them in your shell.

If you use a self-hosted edition of PerfectScale, first add `-e PERFECTSCALE_BASE_URL=https://YOUR_API_ADDRESS` before the image name on the last line of `docker run`.

```sh
{
  printf 'PerfectScale Token ID: '; read -r PERFECTSCALE_CLIENT_ID
  printf 'PerfectScale Token Secret: '; read -rs PERFECTSCALE_CLIENT_SECRET; echo
  printf 'Server token: '; read -rs PS4K_MCP_HTTP_TOKEN; echo
  export PERFECTSCALE_CLIENT_ID PERFECTSCALE_CLIENT_SECRET PS4K_MCP_HTTP_TOKEN
  docker run -d --name ps4k-mcp --restart unless-stopped -p 127.0.0.1:3000:3000 \
    -e PERFECTSCALE_CLIENT_ID -e PERFECTSCALE_CLIENT_SECRET -e PS4K_MCP_HTTP_TOKEN \
    ps4k-mcp
  unset PERFECTSCALE_CLIENT_ID PERFECTSCALE_CLIENT_SECRET PS4K_MCP_HTTP_TOKEN
}
```

`127.0.0.1` keeps the port private to this machine until HTTPS is in place. Anyone who can run Docker commands on this machine can read the secrets with `docker inspect`.

## 4. Check that it works

```sh
curl -i http://127.0.0.1:3000/healthz
curl -i -X POST http://127.0.0.1:3000/mcp
```

The first command should answer `200`. The second should answer `401`, which proves that a caller without the token is refused. If either does not, run `docker logs ps4k-mcp` to see why. Fix the problem, run `docker rm -f ps4k-mcp`, and repeat step 3.

## 5. Put HTTPS in front

The server speaks plain HTTP. Put a reverse proxy or load balancer with a TLS certificate in front of it. Otherwise the token and the results cross the network unencrypted.

- Forward `/mcp` to port 3000, and pass the `Authorization` header through.
- If the proxy runs on another machine or in another container, it cannot reach `127.0.0.1`. Replace `127.0.0.1` in step 3 with this machine's private address, on a network that only the proxy can reach. Then run `docker rm -f ps4k-mcp` and repeat step 3. In step 4, use the new address. Do not open port 3000 to the internet.
- Allow at least 60 seconds for a response, because a tool call can take 50.

## 6. Connect Claude Code

Each person who already has a server called `perfectscale` first removes it with `claude mcp remove perfectscale --scope user`.

Replace `YOUR_ADDRESS` in this block, then give it to each person, with the server token from step 2:

```sh
{
  printf 'Server token: '; read -rs PS4K_TOKEN; echo
  claude mcp add perfectscale https://YOUR_ADDRESS/mcp --transport http --scope user \
    --header "Authorization: Bearer $PS4K_TOKEN"
  unset PS4K_TOKEN
}
```

Claude Code stores the server token as plain text in `~/.claude.json`. Then ask Claude to list your PerfectScale clusters.

## Run it day to day

### Health checks

Neither address needs a token, and neither uses up PerfectScale requests.

| Address | Answers `200` | Use it for |
| --- | --- | --- |
| `GET /healthz` | While the process is running. | Readiness checks. |
| `GET /readyz` | Until PerfectScale refuses the credentials. Then it answers `503`. | Alerts. A restart does not fix a refused token. |

Do not use `/readyz` as a Kubernetes readiness probe. It recovers only after a tool call logs in successfully, and a pod marked "not ready" receives no calls, so it would never recover. The Docker image uses `/readyz` for its own health check.

### Logs

`docker logs ps4k-mcp` shows one JSON object per line. The server removes its own secrets from them. A read is logged with the tool, the outcome and the time taken, but not with who made it. Only a delete records its caller, as one of these:

| Caller | Meaning |
| --- | --- |
| `operator` | Someone with the HTTP token. Everyone with it looks the same. |
| `proxy` | Someone your proxy let in. |
| `loopback` | Someone on the same machine, with no token set. |
| `stdio` | A local process, not HTTP. |

If you need to know which person connected, record that in your proxy.

Each delete writes two lines at level `warn`: `destructive_call` before it runs, and `tool_call` with the outcome. Both include the caller and the arguments.

### Update the server

Run this in the repository folder, then repeat step 3 with the same three values. Nobody has to reconnect.

```sh
git pull
docker build -t ps4k-mcp .
docker rm -f ps4k-mcp
```

### Change a token

Run `docker rm -f ps4k-mcp`, then repeat step 3 with the new value. If you changed the server token, everyone must also repeat step 6.

## Let a platform check callers instead

Some platforms, such as Cloud Run with IAM, check callers in their own proxy and use the `Authorization` header themselves. There, set `PS4K_MCP_HTTP_BEHIND_PROXY=true` and do not set `PS4K_MCP_HTTP_TOKEN`.

> [!WARNING]
> With this setting the server checks nobody. Anyone who can reach it without going through the proxy can use it.

## Settings

To add a setting, add `-e NAME=value` to `docker run` in step 3, before the image name on the last line. The README lists [every setting](../README.md#configuration).

To use another port on your machine, change the first `3000` in `-p 127.0.0.1:3000:3000`. Inside the container the server listens on port 3000, unless `PS4K_MCP_HTTP_PORT` or `PORT` is set. Cloud Run sets `PORT` for you.

The server refuses to start on a network address unless you set either a token or `PS4K_MCP_HTTP_BEHIND_PROXY=true`, and it refuses both together. A token needs at least 16 visible ASCII characters, with no spaces or commas.

To run it without Docker, [build the server](../README.md#2-build-the-server), set the same variables, and run `node dist/main.js http`. It then listens on `127.0.0.1` and accepts only requests addressed to this machine, such as `localhost`. If your proxy passes on the public host name, the server answers `403 Invalid Host`. Either make the proxy send `Host: localhost`, or set `PS4K_MCP_HTTP_HOST=0.0.0.0` and block port 3000 from the network with a firewall.
