import { Platform } from 'obsidian';
import { MCPServerConfig, MCPConnectionStatus, MCP_TRANSPORT_STDIO, MCP_TRANSPORT_HTTP } from '../../src/mcp/types';
import { TimeoutError } from '../../src/utils/timeout';
import { MCP_CONNECT_TIMEOUT_MS, MCP_LIST_TOOLS_TIMEOUT_MS } from '../../src/mcp/mcp-constants';

// --- Mocks ---

// Mock the MCP SDK transports. vi.mock() is hoisted to the top of the module,
// so we use vi.hoisted() to ensure the shared mock fixtures exist before the
// factories run (uppercase identifiers don't match vitest's `mock`-prefix
// auto-hoist heuristic, which is why we hoist explicitly).
const {
	mockStdioTransportClose,
	MockStdioClientTransport,
	_mockHttpTransportClose,
	MockStreamableHTTPClientTransport,
	mockListTools,
	mockClientConnect,
	MockClient,
} = vi.hoisted(() => {
	const mockStdioTransportClose = vi.fn();
	const MockStdioClientTransport = vi.fn().mockImplementation(function () {
		return { close: mockStdioTransportClose };
	});

	const _mockHttpTransportClose = vi.fn();
	const MockStreamableHTTPClientTransport = vi.fn().mockImplementation(function () {
		return { close: _mockHttpTransportClose };
	});

	const mockListTools = vi.fn().mockResolvedValue({ tools: [] });
	const mockClientConnect = vi.fn();

	const MockClient = vi.fn().mockImplementation(function () {
		return { connect: mockClientConnect, listTools: mockListTools };
	});

	return {
		mockStdioTransportClose,
		MockStdioClientTransport,
		_mockHttpTransportClose,
		MockStreamableHTTPClientTransport,
		mockListTools,
		mockClientConnect,
		MockClient,
	};
});

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
	Client: MockClient,
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
	StdioClientTransport: MockStdioClientTransport,
}));

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
	StreamableHTTPClientTransport: MockStreamableHTTPClientTransport,
}));

// Mock the OAuth callback server to prevent actual HTTP server creation
vi.mock('../../src/mcp/mcp-oauth-callback', () => ({
	startOAuthCallbackServer: vi.fn().mockResolvedValue({
		waitForCode: new Promise(() => {}), // never resolves — tests don't exercise full OAuth
		close: vi.fn(),
	}),
}));

// Import after mocks
import { MCPManager } from '../../src/mcp/mcp-manager';

// Mock plugin
function createMockPlugin() {
	const secrets = new Map<string, string>();
	return {
		app: {
			secretStorage: {
				getSecret: vi.fn((id: string) => secrets.get(id) ?? null),
				setSecret: vi.fn((id: string, value: string) => secrets.set(id, value)),
				listSecrets: vi.fn(() => Array.from(secrets.keys())),
			},
		},
		manifest: { version: '1.0.0' },
		settings: {
			mcpServers: [] as MCPServerConfig[],
		},
		logger: {
			log: vi.fn(),
			debug: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		},
		toolRegistry: {
			registerTool: vi.fn(),
			unregisterTool: vi.fn(),
		},
	} as any;
}

function createStdioConfig(overrides?: Partial<MCPServerConfig>): MCPServerConfig {
	return {
		name: 'test-stdio',
		transport: MCP_TRANSPORT_STDIO,
		command: 'npx',
		args: ['-y', '@modelcontextprotocol/server-test'],
		enabled: true,
		trustedTools: [],
		...overrides,
	};
}

function createHttpConfig(overrides?: Partial<MCPServerConfig>): MCPServerConfig {
	return {
		name: 'test-http',
		transport: MCP_TRANSPORT_HTTP,
		command: '',
		args: [],
		url: 'http://localhost:3000/mcp',
		enabled: true,
		trustedTools: [],
		...overrides,
	};
}

describe('MCPManager', () => {
	let manager: MCPManager;
	let plugin: ReturnType<typeof createMockPlugin>;

	beforeEach(() => {
		vi.clearAllMocks();
		plugin = createMockPlugin();
		manager = new MCPManager(plugin);
	});

	describe('connectServer', () => {
		it('should create StdioClientTransport for stdio config', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'test_tool' }] });

			await manager.connectServer(createStdioConfig());

			expect(MockStdioClientTransport).toHaveBeenCalledWith({
				command: 'npx',
				args: ['-y', '@modelcontextprotocol/server-test'],
				env: undefined,
			});
			expect(MockStreamableHTTPClientTransport).not.toHaveBeenCalled();
			expect(mockClientConnect).toHaveBeenCalled();
		});

		it('should create StreamableHTTPClientTransport for http config', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'test_tool' }] });

			await manager.connectServer(createHttpConfig());

			expect(MockStreamableHTTPClientTransport).toHaveBeenCalledWith(
				new URL('http://localhost:3000/mcp'),
				expect.objectContaining({ authProvider: expect.any(Object) })
			);
			expect(MockStdioClientTransport).not.toHaveBeenCalled();
			expect(mockClientConnect).toHaveBeenCalled();
		});

		it('should default to stdio when transport is undefined', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [] });

			const config = createStdioConfig({ transport: undefined });
			await manager.connectServer(config);

			expect(MockStdioClientTransport).toHaveBeenCalled();
			expect(MockStreamableHTTPClientTransport).not.toHaveBeenCalled();
		});

		it('should throw when http config has no URL', async () => {
			const config = createHttpConfig({ url: undefined });

			await expect(manager.connectServer(config)).rejects.toThrow('HTTP transport requires a URL');
		});

		it('leaves window.setTimeout and window.clearTimeout untouched across connect cycles (#1416)', async () => {
			// Regression guard for the old patchSetTimeoutForElectron: it used to
			// replace the global timer functions on the first MCP connect and
			// never restore them, so every setTimeout in the app returned a
			// wrapper object instead of a numeric id for the rest of the
			// session. The patch is gone (#1416); these asserts pin that
			// connect/disconnect cycles leave the globals identity-unchanged.
			const setTimeoutBefore = window.setTimeout;
			const clearTimeoutBefore = window.clearTimeout;
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'test_tool' }] });

			await manager.connectServer(createHttpConfig());
			await manager.disconnectAll();
			mockListTools.mockResolvedValueOnce({ tools: [] });
			await manager.connectServer(createStdioConfig());

			expect(window.setTimeout).toBe(setTimeoutBefore);
			expect(window.clearTimeout).toBe(clearTimeoutBefore);
			// The timer globals still behave natively: the id they return
			// round-trips through clearTimeout. Deliberate real-timer use: the
			// subject under test IS the timer identity, not the timing — the
			// timer is cleared synchronously and never awaited. The id's type
			// (number in a browser, Node Timeout object in this jsdom/vitest
			// environment) is exactly what the old patch used to rewrite; the
			// guarantee being pinned is identity of the functions, not the id
			// representation.
			const id = window.setTimeout(() => {}, 0);
			window.clearTimeout(id);
		});

		it('should block stdio on mobile', async () => {
			const originalIsMobile = Platform.isMobile;
			try {
				(Platform as any).isMobile = true;
				const mobilePlugin = createMockPlugin();
				const mobileManager = new MCPManager(mobilePlugin);

				await mobileManager.connectServer(createStdioConfig());

				expect(MockStdioClientTransport).not.toHaveBeenCalled();
				expect(mobilePlugin.logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('Stdio server connections are not supported on mobile')
				);
			} finally {
				(Platform as any).isMobile = originalIsMobile;
			}
		});

		it('should allow HTTP on mobile', async () => {
			const originalIsMobile = Platform.isMobile;
			try {
				(Platform as any).isMobile = true;
				const mobilePlugin = createMockPlugin();
				const mobileManager = new MCPManager(mobilePlugin);
				mockListTools.mockResolvedValueOnce({ tools: [] });

				await mobileManager.connectServer(createHttpConfig());

				expect(MockStreamableHTTPClientTransport).toHaveBeenCalled();
				expect(mockClientConnect).toHaveBeenCalled();
			} finally {
				(Platform as any).isMobile = originalIsMobile;
			}
		});

		it('should register discovered tools', async () => {
			mockListTools.mockResolvedValueOnce({
				tools: [
					{ name: 'tool_a', description: 'Tool A' },
					{ name: 'tool_b', description: 'Tool B' },
				],
			});

			await manager.connectServer(createStdioConfig({ trustedTools: ['tool_a'] }));

			expect(plugin.toolRegistry.registerTool).toHaveBeenCalledTimes(2);

			const status = manager.getServerStatus('test-stdio');
			expect(status.status).toBe(MCPConnectionStatus.CONNECTED);
			expect(status.toolNames).toEqual(['tool_a', 'tool_b']);
		});

		it('should set error state on connection failure', async () => {
			mockClientConnect.mockRejectedValueOnce(new Error('Connection refused'));

			await expect(manager.connectServer(createStdioConfig())).rejects.toThrow('Connection refused');

			const status = manager.getServerStatus('test-stdio');
			expect(status.status).toBe(MCPConnectionStatus.ERROR);
			expect(status.error).toBe('Connection refused');
		});
	});

	describe('queryToolsForConfig', () => {
		it('should use StdioClientTransport for stdio config', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'tool1' }] });

			const tools = await manager.queryToolsForConfig(createStdioConfig());

			expect(tools).toEqual(['tool1']);
			expect(MockStdioClientTransport).toHaveBeenCalled();
			expect(MockStreamableHTTPClientTransport).not.toHaveBeenCalled();
		});

		it('should use StreamableHTTPClientTransport for http config', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'tool1' }] });

			const tools = await manager.queryToolsForConfig(createHttpConfig());

			expect(tools).toEqual(['tool1']);
			expect(MockStreamableHTTPClientTransport).toHaveBeenCalled();
			expect(MockStdioClientTransport).not.toHaveBeenCalled();
		});

		it('should throw for stdio on mobile', async () => {
			const originalIsMobile = Platform.isMobile;
			try {
				(Platform as any).isMobile = true;
				const mobilePlugin = createMockPlugin();
				const mobileManager = new MCPManager(mobilePlugin);

				await expect(mobileManager.queryToolsForConfig(createStdioConfig())).rejects.toThrow(
					'Stdio MCP server connections are not supported on mobile'
				);
			} finally {
				(Platform as any).isMobile = originalIsMobile;
			}
		});

		it('should allow HTTP queries on mobile', async () => {
			const originalIsMobile = Platform.isMobile;
			try {
				(Platform as any).isMobile = true;
				const mobilePlugin = createMockPlugin();
				const mobileManager = new MCPManager(mobilePlugin);
				mockListTools.mockResolvedValueOnce({ tools: [{ name: 'remote_tool' }] });

				const tools = await mobileManager.queryToolsForConfig(createHttpConfig());

				expect(tools).toEqual(['remote_tool']);
				expect(MockStreamableHTTPClientTransport).toHaveBeenCalled();
			} finally {
				(Platform as any).isMobile = originalIsMobile;
			}
		});

		it('should throw when http config has no URL', async () => {
			const config = createHttpConfig({ url: undefined });

			await expect(manager.queryToolsForConfig(config)).rejects.toThrow('HTTP transport requires a URL');
		});
	});

	describe('connectAllEnabled', () => {
		it('should connect only enabled servers', async () => {
			mockListTools.mockResolvedValue({ tools: [] });
			plugin.settings.mcpServers = [
				createStdioConfig({ name: 'enabled', enabled: true }),
				createStdioConfig({ name: 'disabled', enabled: false }),
			];

			await manager.connectAllEnabled();

			expect(MockStdioClientTransport).toHaveBeenCalledTimes(1);
		});

		it('should connect mix of stdio and http servers', async () => {
			mockListTools.mockResolvedValue({ tools: [] });
			plugin.settings.mcpServers = [createStdioConfig(), createHttpConfig()];

			await manager.connectAllEnabled();

			expect(MockStdioClientTransport).toHaveBeenCalledTimes(1);
			expect(MockStreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
		});
	});

	describe('disconnectServer', () => {
		it('should close transport and unregister tools', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'tool1' }] });
			await manager.connectServer(createStdioConfig());

			await manager.disconnectServer('test-stdio');

			expect(mockStdioTransportClose).toHaveBeenCalled();
			expect(plugin.toolRegistry.unregisterTool).toHaveBeenCalled();
			expect(manager.isConnected('test-stdio')).toBe(false);
		});
	});

	describe('getServerStatus', () => {
		it('should return disconnected for unknown servers', () => {
			const status = manager.getServerStatus('unknown');
			expect(status.status).toBe(MCPConnectionStatus.DISCONNECTED);
			expect(status.toolNames).toEqual([]);
		});
	});

	describe('timeouts', () => {
		// These tests use fake timers so a stuck connect/listTools rejects on a
		// schedule, not in real wall-clock time.
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('rejects with TimeoutError when client.connect() never settles', async () => {
			mockClientConnect.mockImplementationOnce(() => new Promise(() => {}));

			const settled = manager.connectServer(createHttpConfig());
			// Attach assertion BEFORE advancing time so the rejection has a handler.
			const assertion = expect(settled).rejects.toBeInstanceOf(TimeoutError);
			await vi.advanceTimersByTimeAsync(MCP_CONNECT_TIMEOUT_MS + 50);
			await assertion;

			const status = manager.getServerStatus('test-http');
			expect(status.status).toBe(MCPConnectionStatus.ERROR);
			expect(status.error).toMatch(/timed out/);
		});

		it('rejects with TimeoutError when listTools() never settles', async () => {
			mockClientConnect.mockResolvedValueOnce(undefined);
			mockListTools.mockImplementationOnce(() => new Promise(() => {}));

			const settled = manager.connectServer(createHttpConfig());
			const assertion = expect(settled).rejects.toBeInstanceOf(TimeoutError);
			await vi.advanceTimersByTimeAsync(MCP_LIST_TOOLS_TIMEOUT_MS + 50);
			await assertion;

			const status = manager.getServerStatus('test-http');
			expect(status.status).toBe(MCPConnectionStatus.ERROR);
		});

		it('queryToolsForConfig also times out a hung listTools()', async () => {
			mockClientConnect.mockResolvedValueOnce(undefined);
			mockListTools.mockImplementationOnce(() => new Promise(() => {}));

			const settled = manager.queryToolsForConfig(createHttpConfig());
			const assertion = expect(settled).rejects.toBeInstanceOf(TimeoutError);
			await vi.advanceTimersByTimeAsync(MCP_LIST_TOOLS_TIMEOUT_MS + 50);
			await assertion;
		});
	});

	describe('offline behaviour', () => {
		let originalOnLine: PropertyDescriptor | undefined;

		beforeEach(() => {
			originalOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
		});

		afterEach(() => {
			if (originalOnLine) {
				Object.defineProperty(navigator, 'onLine', originalOnLine);
			}
		});

		function setOnline(value: boolean): void {
			Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value });
		}

		it('marks HTTP servers as offline without attempting connect when navigator.onLine is false', async () => {
			setOnline(false);

			await manager.connectServer(createHttpConfig());

			expect(MockStreamableHTTPClientTransport).not.toHaveBeenCalled();
			expect(mockClientConnect).not.toHaveBeenCalled();

			const status = manager.getServerStatus('test-http');
			expect(status.status).toBe(MCPConnectionStatus.ERROR);
			expect(status.error).toContain('offline');
		});

		it('drops the stored connection when an HTTP reconnect is skipped because the machine is offline', async () => {
			mockListTools.mockResolvedValue({ tools: [{ name: 'tool1' }] });
			setOnline(true);
			await manager.connectServer(createHttpConfig());
			expect(manager.isConnected('test-http')).toBe(true);

			setOnline(false);
			await manager.connectServer(createHttpConfig());

			expect(_mockHttpTransportClose).toHaveBeenCalledTimes(1);
			expect(plugin.toolRegistry.unregisterTool).toHaveBeenCalledTimes(1);
			expect(manager.isConnected('test-http')).toBe(false);
			expect(manager.getServerStatus('test-http').error).toContain('offline');
		});

		it('still attempts stdio connections when navigator.onLine is false', async () => {
			setOnline(false);
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'tool1' }] });

			await manager.connectServer(createStdioConfig());

			expect(MockStdioClientTransport).toHaveBeenCalled();
			expect(mockClientConnect).toHaveBeenCalled();

			const status = manager.getServerStatus('test-stdio');
			expect(status.status).toBe(MCPConnectionStatus.CONNECTED);
		});

		it('queryToolsForConfig fails fast for HTTP when offline', async () => {
			setOnline(false);

			await expect(manager.queryToolsForConfig(createHttpConfig())).rejects.toThrow(/offline/);
			expect(MockStreamableHTTPClientTransport).not.toHaveBeenCalled();
		});

		it("reconnects offline-marked HTTP servers when the 'online' event fires", async () => {
			setOnline(false);
			plugin.settings.mcpServers = [createHttpConfig()];

			// connectAllEnabled registers the online listener and marks the server offline.
			await manager.connectAllEnabled();
			expect(manager.getServerStatus('test-http').status).toBe(MCPConnectionStatus.ERROR);
			expect(MockStreamableHTTPClientTransport).not.toHaveBeenCalled();

			// Network returns; the listener should reconnect.
			setOnline(true);
			mockClientConnect.mockResolvedValueOnce(undefined);
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'tool1' }] });

			window.dispatchEvent(new Event('online'));

			// Let microtasks drain so the async handler completes.
			await new Promise((r) => window.setTimeout(r, 0));

			expect(MockStreamableHTTPClientTransport).toHaveBeenCalled();
			expect(manager.getServerStatus('test-http').status).toBe(MCPConnectionStatus.CONNECTED);
		});

		it('disconnectAll removes the online listener', async () => {
			plugin.settings.mcpServers = [createHttpConfig()];
			setOnline(true);
			mockListTools.mockResolvedValueOnce({ tools: [] });

			await manager.connectAllEnabled();
			await manager.disconnectAll();

			// After disconnectAll, an online event should not trigger a reconnect.
			setOnline(false);
			setOnline(true);
			window.dispatchEvent(new Event('online'));
			await new Promise((r) => window.setTimeout(r, 0));

			// HTTP transport was created only once (during the initial connect).
			expect(MockStreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
		});
	});

	describe('connectAllEnabled - edge cases', () => {
		it('should log and return when no servers are configured', async () => {
			plugin.settings.mcpServers = [];

			await manager.connectAllEnabled();

			expect(plugin.logger.log).toHaveBeenCalledWith('MCP: No enabled servers to connect');
			expect(MockStdioClientTransport).not.toHaveBeenCalled();
			expect(MockStreamableHTTPClientTransport).not.toHaveBeenCalled();
		});

		it('should log and return when all servers are disabled', async () => {
			plugin.settings.mcpServers = [
				createStdioConfig({ name: 'disabled1', enabled: false }),
				createStdioConfig({ name: 'disabled2', enabled: false }),
			];

			await manager.connectAllEnabled();

			expect(plugin.logger.log).toHaveBeenCalledWith('MCP: No enabled servers to connect');
			expect(mockClientConnect).not.toHaveBeenCalled();
		});

		it('should continue connecting other servers when one fails', async () => {
			// First server connect fails, second succeeds
			mockClientConnect.mockRejectedValueOnce(new Error('Server 1 down')).mockResolvedValueOnce(undefined);
			mockListTools.mockResolvedValue({ tools: [] });

			plugin.settings.mcpServers = [
				createStdioConfig({ name: 'failing-server', enabled: true }),
				createStdioConfig({ name: 'working-server', enabled: true }),
			];

			await manager.connectAllEnabled();

			expect(plugin.logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('Failed to connect to server "failing-server"'),
				expect.any(String)
			);
			// Second server should still be connected
			expect(manager.isConnected('working-server')).toBe(true);
		});
	});

	describe('connectServer - reconnection', () => {
		it('should disconnect existing connection before reconnecting', async () => {
			mockListTools.mockResolvedValue({ tools: [{ name: 'tool1' }] });

			// First connection
			await manager.connectServer(createStdioConfig());
			expect(manager.isConnected('test-stdio')).toBe(true);

			// Reconnect — should disconnect first
			await manager.connectServer(createStdioConfig());

			// Transport close should have been called for the first connection
			expect(mockStdioTransportClose).toHaveBeenCalled();
			// Should still be connected after reconnection
			expect(manager.isConnected('test-stdio')).toBe(true);
		});
	});

	describe('connectServer - overlapping attempts (#1860)', () => {
		function deferred() {
			let resolve!: () => void;
			let reject!: (err: Error) => void;
			const promise = new Promise<void>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		}

		it('serializes two connects for one server so no client is left open and unreachable', async () => {
			mockListTools.mockResolvedValue({ tools: [{ name: 'tool1' }] });
			const firstConnect = deferred();
			mockClientConnect.mockReturnValueOnce(firstConnect.promise);

			const first = manager.connectServer(createStdioConfig());
			const second = manager.connectServer(createStdioConfig());
			await vi.waitFor(() => expect(mockClientConnect).toHaveBeenCalledTimes(1));

			// The second attempt waits: it has not created a transport while the first is mid-connect.
			expect(MockStdioClientTransport).toHaveBeenCalledTimes(1);

			firstConnect.resolve();
			await Promise.all([first, second]);

			expect(MockStdioClientTransport).toHaveBeenCalledTimes(2);
			// The first connection was closed when the second replaced it; the second stays open.
			expect(mockStdioTransportClose).toHaveBeenCalledTimes(1);
			expect(manager.isConnected('test-stdio')).toBe(true);
			// Every registration but the live connection's was undone.
			expect(plugin.toolRegistry.registerTool).toHaveBeenCalledTimes(2);
			expect(plugin.toolRegistry.unregisterTool).toHaveBeenCalledTimes(1);

			await manager.disconnectServer('test-stdio');
			expect(mockStdioTransportClose).toHaveBeenCalledTimes(2);
		});

		it('runs a queued connect after an earlier attempt for the same server fails', async () => {
			const firstConnect = deferred();
			mockClientConnect.mockReturnValueOnce(firstConnect.promise);

			const first = manager.connectServer(createStdioConfig());
			const second = manager.connectServer(createStdioConfig());
			await vi.waitFor(() => expect(mockClientConnect).toHaveBeenCalledTimes(1));

			firstConnect.reject(new Error('Connect failed'));
			await expect(first).rejects.toThrow('Connect failed');
			await second;

			expect(manager.isConnected('test-stdio')).toBe(true);
			expect(manager.getServerStatus('test-stdio').status).toBe(MCPConnectionStatus.CONNECTED);
		});

		it('connects the saved config when a server is edited while still queued at startup', async () => {
			const firstConnect = deferred();
			mockClientConnect.mockReturnValueOnce(firstConnect.promise);
			plugin.settings.mcpServers = [
				createStdioConfig({ name: 'server-a' }),
				createStdioConfig({ name: 'server-b', command: 'old-cmd' }),
				createStdioConfig({ name: 'server-c' }),
			];

			const startup = manager.connectAllEnabled();
			await vi.waitFor(() => expect(mockClientConnect).toHaveBeenCalledTimes(1));

			// While server-a is connecting, the user edits server-b and disables server-c.
			plugin.settings.mcpServers = [
				createStdioConfig({ name: 'server-a' }),
				createStdioConfig({ name: 'server-b', command: 'new-cmd' }),
				createStdioConfig({ name: 'server-c', enabled: false }),
			];
			firstConnect.resolve();
			await startup;

			expect(MockStdioClientTransport).toHaveBeenCalledTimes(2);
			expect(MockStdioClientTransport).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'new-cmd' }));
			expect(manager.isConnected('server-c')).toBe(false);
		});

		it('does not serialize connects for different servers', async () => {
			const firstConnect = deferred();
			mockClientConnect.mockReturnValueOnce(firstConnect.promise);

			const a = manager.connectServer(createStdioConfig({ name: 'server-a' }));
			const b = manager.connectServer(createStdioConfig({ name: 'server-b' }));
			await b;
			expect(manager.isConnected('server-b')).toBe(true);
			expect(manager.isConnected('server-a')).toBe(false);

			firstConnect.resolve();
			await a;
			expect(manager.isConnected('server-a')).toBe(true);
		});
	});

	describe('connectServer - error handling', () => {
		it('should log stack trace when error has stack property', async () => {
			const error = new Error('Connection timeout');
			mockClientConnect.mockRejectedValueOnce(error);

			await expect(manager.connectServer(createStdioConfig())).rejects.toThrow('Connection timeout');

			expect(plugin.logger.debug).toHaveBeenCalledWith(
				expect.stringContaining('Stack trace'),
				expect.stringContaining('Connection timeout')
			);
		});

		it('should set error state when client.connect fails', async () => {
			mockClientConnect.mockRejectedValueOnce(new Error('Connect failed'));

			await expect(manager.connectServer(createStdioConfig())).rejects.toThrow('Connect failed');

			// Error state should be recorded
			const status = manager.getServerStatus('test-stdio');
			expect(status.status).toBe(MCPConnectionStatus.ERROR);
			expect(status.error).toBe('Connect failed');
			expect(manager.isConnected('test-stdio')).toBe(false);
		});
	});

	describe('disconnectServer - edge cases', () => {
		it('should return without error for non-connected server', async () => {
			// Should not throw
			await expect(manager.disconnectServer('nonexistent')).resolves.toBeUndefined();
		});

		it('should complete disconnect even if transport.close throws', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [{ name: 'tool1' }] });
			await manager.connectServer(createStdioConfig());

			mockStdioTransportClose.mockRejectedValueOnce(new Error('Close failed'));

			await manager.disconnectServer('test-stdio');

			// Should still be disconnected despite close error
			expect(manager.isConnected('test-stdio')).toBe(false);
			expect(plugin.toolRegistry.unregisterTool).toHaveBeenCalled();
		});
	});

	describe('disconnectAll', () => {
		it('should disconnect all connected servers', async () => {
			// Ensure online so HTTP server connects (master added offline detection)
			Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
			mockListTools.mockResolvedValue({ tools: [] });

			// Connect two servers
			await manager.connectServer(createStdioConfig({ name: 'server-a' }));
			await manager.connectServer(createHttpConfig({ name: 'server-b' }));

			expect(manager.isConnected('server-a')).toBe(true);
			expect(manager.isConnected('server-b')).toBe(true);

			await manager.disconnectAll();

			expect(manager.isConnected('server-a')).toBe(false);
			expect(manager.isConnected('server-b')).toBe(false);
		});
	});

	describe('isConnected', () => {
		it('should return true when server is connected', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [] });
			await manager.connectServer(createStdioConfig());

			expect(manager.isConnected('test-stdio')).toBe(true);
		});

		it('should return false when server is not connected', () => {
			expect(manager.isConnected('unknown-server')).toBe(false);
		});

		it('should return false after server is disconnected', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [] });
			await manager.connectServer(createStdioConfig());

			await manager.disconnectServer('test-stdio');

			expect(manager.isConnected('test-stdio')).toBe(false);
		});
	});

	describe('connectServer - env vars', () => {
		it('should resolve env from SecretStorage and pass it to StdioClientTransport', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [] });

			plugin.app.secretStorage.setSecret('mcp-env-test', JSON.stringify({ MY_VAR: 'hello', ANOTHER: 'world' }));
			const config = createStdioConfig({ envSecretName: 'mcp-env-test' });

			await manager.connectServer(config);

			expect(MockStdioClientTransport).toHaveBeenCalledWith(
				expect.objectContaining({
					env: expect.objectContaining({
						MY_VAR: 'hello',
						ANOTHER: 'world',
					}),
				})
			);
		});

		it('should pass env: undefined when the server has no envSecretName', async () => {
			mockListTools.mockResolvedValueOnce({ tools: [] });

			await manager.connectServer(createStdioConfig());

			expect(MockStdioClientTransport).toHaveBeenCalledWith(expect.objectContaining({ env: undefined }));
		});
	});
});
