# Project goal

Build a system where an LLM chief directs Minecraft bots to work together and build civilizations inside Minecraft. The chief sets goals and directs the bots' work. The bots carry out tasks in the world and share enough information to coordinate their actions.

Use small experiments to learn how the bots can work together. The current experiment gives two bots a shared table where they can claim blocks before mining. Success means one bot can see the other's claim and choose a different block.

The chief needs a view of the civilization and the ability to delegate tasks. The MCP adapter presents that view and reports task outcomes. The bot service handles execution details and coordination. The chief can assign work to one bot or split it across several, then use task reports to decide what remains to do.

# Workspace instruction

When using the Salesforce `sf` CLI, execute it outside the sandbox.
