# Security Policy

## Supported Versions

Security fixes are released for the latest version only. Please check that the problem still occurs there before reporting it.

## Reporting a Vulnerability

Please do not open a public issue, discussion or pull request for a security problem.

Report it privately through GitHub: [**Report a vulnerability**](https://github.com/anypost/emailmd/security/advisories/new).

It helps to include:

- the emailmd version, and the options you passed to `render()` or `lint()`
- the shortest Markdown input that shows the problem
- what an attacker could do with it

We will discuss the report with you there, and credit you in the published advisory unless you ask us not to.

## Scope

This policy covers the code in this repository: the `emailmd` and `@emailmd/react` packages, the CLI, the MCP server and [emailmd.dev](https://www.emailmd.dev).

These are in scope:

- Markdown that gets HTML, scripts or unsafe URLs into the output with `allowHtml: false`
- Markdown that makes rendering hang or take far longer than its size explains, with any options

This is expected behavior and not a vulnerability:

- Raw HTML passing through with `allowHtml: true`, the default. Use `allowHtml: false` for untrusted input. See [Raw HTML](https://www.emailmd.dev/docs/api-reference#raw-html).

Please do not run denial of service tests against emailmd.dev. Test against a local copy instead.
