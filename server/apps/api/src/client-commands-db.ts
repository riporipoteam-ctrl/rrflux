/**
 * The client-command queue lives in @repo/domain now: the `match` worker
 * drains it on the presence heartbeat for clients that opt in with the
 * `x-flux-commands` header (piggybacking commands on a request the client
 * already makes, instead of a separate 120s poll), and this worker still
 * owns enqueue + the poll fallback + the screenshot sink. One shared D1,
 * one implementation. Re-exported here so existing imports keep working.
 */
export {
	CLIENT_COMMAND_ACTIONS,
	MAX_SCREENSHOT_BASE64_CHARS,
	enqueueClientCommand,
	ensureClientCommandTables,
	getClientScreenshot,
	pollClientCommands,
	storeClientScreenshot,
} from '@repo/domain'
export type { ClientCommand, ClientCommandAction } from '@repo/domain'
