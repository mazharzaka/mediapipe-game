---
description: Strict E2E Proof Requirement for AI Tools & Fast-Path
---

# Strict E2E Proof Rule

1. **No Isolated Function-Only Claims:** It is strictly forbidden to declare any AI tool or Fast-Path route as passing based solely on calling the tool function directly in isolation.
2. **Real Entry-Point Execution:** Every verification test must pass through the actual conversation entry point in `server/ai/agent.js` (the same path used by the live chat).
3. **Mandatory Database & OS Proof:** The test must query and print the actual resulting record from `server/data/zaza.db` (`tokens`, `route`/`fastPath`, `toolCalls`, `toolResult`) AND verify the real Windows OS state after execution.
