# Infomaniak MCP

This server supports a user’s kSuite workspace. Keep tenant administration
in the separate admin project. See [README.md](README.md) for supported tools,
service credentials and live verification limits. Check the current registrations
before declaring a capability missing.

## Implementation

- Use strict TypeScript, ESM and the MCP SDK’s stdio transport. Keep protocol
  output on stdout and diagnostics on stderr.
- Put provider logic in `src/services/` and tool registration in `src/tools/`.
  Start with the closest tool for that service. Use Zod input schemas and
  [the registration helpers](src/tools/register.ts) for structured tools.
- Keep handlers behind [safeHandler](src/tool-handler.ts). Preserve structured
  errors, output annotations, untrusted-content boundaries and resource links
  for large downloads. Never log private payloads or credentials.
- Wire new services through `src/index.ts` and `src/config.ts`. Respect the
  credential gates and `src/tool-filter.ts`. Preserve the exact confirmation
  checks for external sends and destructive operations, including kPaste reads
  that can consume a paste. Preserve preview and selection checks for bulk edits.
- Keep Swiss Transfer opt-in. Use TLS for mail and HTTPS for DAV. DAV uses
  the short service username. Contact groups use vCard categories.
- Preserve client-side encryption for kPaste. The decryption key stays in
  the URL fragment and must never be sent to the service.

## Checks

- Use the Node version specified in [package.json](package.json) and `npm ci`.
  Use `npm run typecheck` for types, `npm run build` for the distribution
  and `npm test` for the test suite, which includes the build.
- Check changed registrations through `npm run verify:mcp` with the documented
  configuration. Cover missing credentials, refusals and provider errors.
- Use fixtures by default. Live checks need the appropriate authorization
  and test data. Keep external sends and writes separate from read-only checks.
