# /sting:module-mcp-intents

Teaches your app's own MCP server to say what people's AI assistants were trying to do.

**Run it:** once, in an app that exposes an MCP server. Every tool takes an optional `context`; a `report_missing_capability` tool records what the server could not do; Sting reads the aggregated intents ([signal contract](../signal-contract.md)). It proves the module with Sting's check before switching the source on.
**Privacy:** written to the contract's rules (store the least, no emails or names, retention limits). Review them on your own sensitive tools: Sting cannot judge those for you.
