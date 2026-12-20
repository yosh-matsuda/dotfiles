import { joinSession } from "@github/copilot-sdk/extension";
import { createAutoCompact } from "./compaction.mjs";

const autoCompact = createAutoCompact(() => session);
const session = await joinSession({ tools: [autoCompact.tool] });
session.on(autoCompact.handleEvent);
void autoCompact.refreshWindows();
