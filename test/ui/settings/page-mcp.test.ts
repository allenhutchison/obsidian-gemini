/**
 * Tests for the MCP servers settings sub-page, specifically the connection
 * reconciliation `editServer` performs after a save.
 *
 * `addServer` connects whenever the saved config is `enabled`. `editServer` used
 * to fold its connect inside an `isConnected(oldName)` branch, so enabling a
 * server that was disabled — or saving a fix to one that had failed to connect —
 * persisted the flag and left the server disconnected until the next plugin
 * load (nothing in `saveSettings` re-runs `connectAllEnabled()` for an
 * `mcpServers` edit). These walk the (was-connected × now-enabled) matrix and
 * cover which failure notice each half produces.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Notice } from 'obsidian';
import type { SettingDefinitionList, SettingDefinitionRender, SettingGroup } from 'obsidian';
import type { MCPServerConfig } from '../../../src/mcp/types';
import { buildPlugin, buildApp } from './fixtures';

const savedConfig = vi.hoisted(() => ({ value: null as MCPServerConfig | null }));

vi.mock('../../../src/ui/mcp-server-modal', () => ({
	MCPServerModal: vi.fn().mockImplementation(function (
		this: any,
		_app: unknown,
		_manager: unknown,
		_server: MCPServerConfig | null,
		onSave: (config: MCPServerConfig) => Promise<void>
	) {
		// The real modal calls onSave when the user clicks Save; drive that
		// directly with whatever the test staged.
		this.open = () => {
			void onSave(savedConfig.value as MCPServerConfig);
		};
	}),
}));

import { mcpPage } from '../../../src/ui/settings/page-mcp';
import type { SettingsContext } from '../../../src/ui/settings/context';

const STORED_SERVER = {
	name: 'srv',
	transport: 'stdio',
	command: 'node',
	args: ['server.js'],
	enabled: true,
} as MCPServerConfig;

function stdioServer(overrides: Partial<MCPServerConfig> = {}): MCPServerConfig {
	return { ...STORED_SERVER, ...overrides };
}

/**
 * `connected` is whether `MCPManager` currently holds a connection for the
 * stored server; the saved config each test stages supplies the other input.
 * The stored server's own `enabled` flag is deliberately fixed — `editServer`
 * never reads it.
 */
function makeCtx(connected: boolean) {
	const plugin = buildPlugin({ mcpServers: [stdioServer()] }) as any;
	plugin.mcpManager.isConnected.mockReturnValue(connected);
	const ctx = {
		plugin,
		app: buildApp(),
		tab: { update: vi.fn(), refreshDomState: vi.fn(), setControlValue: vi.fn(async () => {}) },
	} as unknown as SettingsContext;
	return { ctx, plugin, mcpManager: plugin.mcpManager };
}

/** Render the single server row, click its edit (pencil) button, and let the save settle. */
async function clickEdit(ctx: SettingsContext): Promise<void> {
	const page = mcpPage(ctx);
	const list = page.items?.[0] as SettingDefinitionList;
	const row = list.items?.[0] as SettingDefinitionRender;
	let onClick: (() => void) | undefined;
	const setting = {
		setName: vi.fn(),
		setDesc: vi.fn(),
		nameEl: {},
		addExtraButton: (cb: (b: any) => void) => {
			const button = {
				setIcon: vi.fn().mockReturnThis(),
				setTooltip: vi.fn().mockReturnThis(),
				onClick: (handler: () => void) => {
					onClick = handler;
					return button;
				},
			};
			cb(button);
			return setting;
		},
	};
	row.render?.(setting as any, {} as SettingGroup);
	expect(onClick).toBeDefined();
	onClick?.();
	// `ctx.tab.update()` is the save handler's last statement, so it is the
	// completion signal for the dynamic modal import and the reconcile that
	// follows it.
	await vi.waitFor(() => expect(ctx.tab.update).toHaveBeenCalled());
}

/** The text of every Notice raised so far. The mock's first arg is `string | DocumentFragment`. */
function noticeMessages(): string[] {
	return vi
		.mocked(Notice)
		.mock.calls.map((call) => call[0])
		.filter((message): message is string => typeof message === 'string');
}

beforeEach(() => {
	savedConfig.value = null;
	// `Notice` is a module-level mock shared by every test in this file, so the
	// notice assertions below (including the negative ones) only hold if the
	// calls from earlier tests are cleared.
	vi.mocked(Notice).mockClear();
});

describe('mcpPage editServer connection reconciliation', () => {
	it('connects a server that was disconnected and is saved enabled', async () => {
		const { ctx, mcpManager, plugin } = makeCtx(false);
		savedConfig.value = stdioServer({ enabled: true });

		await clickEdit(ctx);

		expect(plugin.saveSettings).toHaveBeenCalled();
		expect(mcpManager.disconnectServer).not.toHaveBeenCalled();
		expect(mcpManager.connectServer).toHaveBeenCalledWith(savedConfig.value);
	});

	it('reconnects a connected server that is saved still enabled', async () => {
		const { ctx, mcpManager } = makeCtx(true);
		savedConfig.value = stdioServer({ args: ['other.js'] });

		await clickEdit(ctx);

		expect(mcpManager.disconnectServer).toHaveBeenCalledWith('srv');
		expect(mcpManager.connectServer).toHaveBeenCalledWith(savedConfig.value);
	});

	it('disconnects without reconnecting when a connected server is saved disabled', async () => {
		const { ctx, mcpManager } = makeCtx(true);
		savedConfig.value = stdioServer({ enabled: false });

		await clickEdit(ctx);

		expect(mcpManager.disconnectServer).toHaveBeenCalledWith('srv');
		expect(mcpManager.connectServer).not.toHaveBeenCalled();
	});

	it('leaves a disconnected server alone when it is saved disabled', async () => {
		const { ctx, mcpManager } = makeCtx(false);
		savedConfig.value = stdioServer({ enabled: false });

		await clickEdit(ctx);

		expect(mcpManager.disconnectServer).not.toHaveBeenCalled();
		expect(mcpManager.connectServer).not.toHaveBeenCalled();
	});

	it('reports a first-connect failure as a connect failure, not a reconnect failure', async () => {
		const { ctx, mcpManager, plugin } = makeCtx(false);
		mcpManager.connectServer.mockRejectedValue(new Error('spawn failed'));
		savedConfig.value = stdioServer({ enabled: true });

		await clickEdit(ctx);

		expect(plugin.saveSettings).toHaveBeenCalled();
		const messages = noticeMessages();
		expect(messages.some((m) => m.includes('connecting to the server failed'))).toBe(true);
		expect(messages.some((m) => m.includes('reconnecting'))).toBe(false);
	});

	it('reports a failure to re-establish a live connection as a reconnect failure', async () => {
		const { ctx, mcpManager } = makeCtx(true);
		mcpManager.connectServer.mockRejectedValue(new Error('spawn failed'));
		savedConfig.value = stdioServer({ enabled: true });

		await clickEdit(ctx);

		const messages = noticeMessages();
		expect(messages.some((m) => m.includes('reconnecting to "srv" failed'))).toBe(true);
	});
});
