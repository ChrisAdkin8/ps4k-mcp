# Contributing to ps4k-mcp

## Set up

You need Node.js 22 or later.

```sh
git clone https://github.com/ChrisAdkin8/ps4k-mcp.git
cd ps4k-mcp
npm ci
npm run check
```

If `npm run check` passes, your setup works. CI runs it on every pull request, and also builds the Docker image. To propose a change, open a pull request against `main`.

| Command | What it does |
| --- | --- |
| `npm test` | Type check, build, and test against a fake PerfectScale API. |
| `npm run check` | Lint, format check, then `npm test`. |
| `npm run format` | Format the code. |
| `npm run docs` | Regenerate the two tables in the README. |
| `npm run spec:refresh` | Fetch the list of API operations from the PerfectScale docs. |
| `npm run test:live` | Call every read tool on the real API. See [below](#the-live-test). |

## Where things are

| Path | What it holds |
| --- | --- |
| `src/main.ts` | Starts the process. The only file that uses `process`. |
| `src/config.ts` | Reads and checks the environment variables. |
| `src/app.ts` | Builds the MCP server and registers the tools. |
| `src/http.ts` | The HTTP endpoint and its access checks. |
| `src/failure.ts` | Every way a call can fail, and the text the model reads. |
| `src/perfectscale/` | The API client: login, rate limit, cache and retries. |
| `src/tooling/` | The helpers that define a tool and shape its result. |
| `src/domains/` | The tools, one file per part of the API. |
| `spec/operations.json` | The documented API operations. |
| `test/fake-perfectscale.ts` | The fake API. It rejects a request that the spec does not declare. |

A tool call goes from `app.ts` to a tool in `src/domains/`, then to the client in `src/perfectscale/`, and back as one JSON document.

## Rules to keep

- Never write to stdout in `src/`. In stdio mode, stdout carries the protocol.
- Keep a secret in the `Secret` type, which prints as `[redacted]`.
- A read tool cannot call a write endpoint. The compiler enforces this.
- Write failure text for the model: say what happened, and whether to retry.

## Add a tool

`src/domains/clusters.ts` is a good example to copy.

### 1. Find the operation

Check that `spec/operations.json` lists it. If not, run `npm run spec:refresh`.

### 2. Declare the endpoint

Add it to the `endpoints` object of a file in `src/domains/`.

| Use | For |
| --- | --- |
| `read` | A single response. |
| `paged` | A paged list. Give its style: `SNAKE_BODY`, `CAMEL_QUERY` or `CAMEL_BODY`. |
| `write` | A change. |

Then choose how to parse the response:

| Use | When the body is |
| --- | --- |
| `dataOf` | `{ "data": ... }` |
| `bodyOf` | The value itself. |
| `pageOf` | A page of rows. |

Keep the schema lenient, so that a new field upstream breaks nothing. To pass a document to the model unchanged, combine a `z.looseObject` of the fields you need with `jsonDocument`.

If a status means something special on this endpoint, declare it in `statuses`. For example, 202 means "still processing" for unevictable pods.

### 3. Declare the tool

Write it as a `const`, do not export it, and add it to the `tools` array at the end of the file. A tool that is missing from the array fails the type check.

| Use | For |
| --- | --- |
| `readTool` | One record. Return it with `record`, and list in `identity` the keys that must never be cut. |
| `listTool` | A list. Return it with `rows`. It adds `limit` and `cursor` for you. |
| `destructiveTool` | A change. It exists only when the operator allows it, and must say whether a repeat is `idempotent`. |

- Take shared arguments, such as the cluster, from `src/domains/shared.ts`.
- Look up a cluster with `resolveCluster`, or several with `resolveClusters`.
- Fetch with `ps.read` or `ps.readPage`. If the API does not page a list, use `unpaged`.

**If a default depends on today's date**, declare `clockDefaults` on the list tool. `resolve` fills in the default, and `cursorNote` explains why an old cursor stopped working. Use a date, never an exact time. A cursor works only while the arguments stay the same, so a default that changes every second would break every cursor.

### 4. Finish

- If you leave an operation out on purpose, add it to `notExposed` in the domain file with the reason.
- If you made a new domain file, register it in `src/domains/index.ts`. A helper file is named after its domain, such as `workloads.wire.ts`.
- Give the fake API data for the new endpoint, with one of the `seed` methods in `test/fake-perfectscale.ts`. Without data it answers 404.
- Add a test that calls the tool through `test/harness.ts`.
- Raise the expected number of tools in `test/catalog.test.ts`, `test/http.test.ts`, `test/main.test.ts` and `test/structure.test.ts`. A destructive tool changes only the last one.
- Add a call for each new read tool to `test/live.ts`.
- Run `npm run docs`, then `npm run check`.

The tests fail if an operation in the spec has neither an endpoint nor a reason, or if a domain file is not registered.

## The live test

`npm test` uses a fake API, so it cannot notice when the fake is wrong. The live test can. It starts the built server, calls every read tool on the real API, and checks the shape of each result.

Run it before each release, and after any change to an endpoint or to the login. Use a Read Only token that nothing else uses:

```sh
{
  printf 'Token ID: '; read -r PERFECTSCALE_CLIENT_ID
  printf 'Token Secret: '; read -rs PERFECTSCALE_CLIENT_SECRET; echo
  export PERFECTSCALE_CLIENT_ID PERFECTSCALE_CLIENT_SECRET
  npm run test:live
}
```

- It makes about 17 requests, so it can pause for up to a minute for the rate limit.
- It never turns on the delete tool.
- If the account has nothing to open, such as no alert rules, it skips that tool and says so.
- It does not run in CI.
