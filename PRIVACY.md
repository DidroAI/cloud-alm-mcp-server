# Privacy

## Local installation

The MCP client starts the connector on your computer. The connector exchanges the service key’s client credentials at the SAP token endpoint and uses the resulting access token at your SAP Cloud ALM API. Tool arguments and SAP results travel between your MCP client, your connector and SAP. Didro receives none of these through the default configuration. The bundled demo uses synthetic fixtures and needs no credentials.

## Self-hosted browser connector

Your browser uploads the service key to the operator’s HTTPS server. That server can read the key during sign-in, exchanges it with SAP, then discards the uploaded file. Tool arguments and SAP responses pass through the operator’s server in memory. The reference deployment stores an encrypted temporary SAP grant and a digest of the connector bearer in PostgreSQL. Access expires within one hour. Expired database rows are pruned on the next successful link. The gateway logs the failing route category on an unexpected error. Hosting access logs, backups and any additional logging are under the operator’s control.

The standalone gateway has no report inbox or usage counter configured. An embedder may supply a report store or usage counter. If enabled, the consent page discloses them. [Operator guide](hosted/README.md).

## Optional reports

The local server offers `calm_report_feedback` only with an explicitly configured `CALM_FEEDBACK_URL` and reports enabled. The receiver gets the tool name, outcome, assistant-written observation, optional suggestion, server version and a random report ID. The server attaches no records, keys or transcript. Free text can nevertheless contain private information. Your organisation selects the receiver and retention policy. [Report settings](docs/install.md#reports-about-tool-problems).

## Other network traffic

When you start the program through `npx`, npm may contact the package registry to resolve or install the package. This request carries no SAP credentials or results. In raw HTTP mode each request supplies its own SAP bearer. [Transport details](docs/hosting.md).

## What stays on your computer

- The service key: `setup` and `init` save it in your user profile
  (`~/.config/cloud-alm-mcp-server/service-key.json`, or
  `%APPDATA%\cloud-alm-mcp-server\service-key.json` on Windows), readable
  only by you. The Claude Desktop extension and the Claude Code plugin store
  the path of the key file you chose, not its contents.
- The choice made with `feedback off`: a small marker file,
  `feedback-off`, in the same folder as the saved key.
- Access tokens and short-lived caches of what was read: in memory only,
  gone when the server stops.

The key, its secret and tokens are never printed and never sent to the AI
model.

## What the AI model sees

Whatever the tools return: Cloud ALM data of the projects your key can read
(titles, descriptions, comments, names of assignees, test results, …). The
server hands it to your MCP client, and the client sends it to the AI model
it uses. Which model that is, where it runs and how long its provider keeps
the data is decided by that client and your agreement with its provider, not
by this server. Check that this fits your organisation's rules for Cloud ALM
data before you connect a project.

## Removing it

`npx -y cloud-alm-mcp-server uninstall --key` removes the server from the
clients and deletes the saved key. Delete the service key in SAP BTP to
revoke it.

## Contact

Questions: open an issue at
<https://github.com/DidroAI/cloud-alm-mcp-server/issues>. Security reports:
see [SECURITY.md](SECURITY.md).
