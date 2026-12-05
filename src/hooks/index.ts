export {
  detectLinkedWorktreeFast,
  type FastWorktreeCheck,
  type FastWorktreeKind,
  isLinkedWorktreeGitFileContent,
} from "./detect.js";
export {
  type HookCommandMatch,
  type HookCommandSeverity,
  matchRiskyUnwrappedCommand,
  type RiskyCommandCategory,
  splitShellSegments,
  tokenizeSegment,
} from "./matcher.js";
export {
  HOOK_EVENTS,
  type HookEvent,
  isCursorClaudeDedupContext,
  isHookBypassedByEnv,
  type RunHookOptions,
  type RunHookResult,
  runHook,
} from "./runner.js";
export {
  CLAUDE_WORKTREE_CREATE_CMD,
  CLAUDE_WORKTREE_REMOVE_CMD,
  type ClaudeLocalWorktreeHooksOptions,
  type ClaudeLocalWorktreeHooksResult,
  type ClaudeWorktreeBridgeOptions,
  type ClaudeWorktreeBridgeResult,
  mergeClaudeLocalWorktreeHooks,
  runClaudeWorktreeCreate,
  runClaudeWorktreeRemove,
  validateSafeWorktreeName,
} from "./worktree-bridge.js";
